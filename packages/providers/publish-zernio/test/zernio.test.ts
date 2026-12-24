import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ProviderError, parseConfig, silentLogger, type PublishRequest } from "@attentionos/core";
import {
  create, createWebhookHandler, idempotencyUuid, keywordVariants, mapPostMetrics, mapRetention, normalizeEvent, verifyWebhook, WebhookError,
} from "../src/index.ts";
import { fakeFetch, fixture, noSleep, type Route } from "./fake-fetch.ts";

const FIX = join(import.meta.dirname, "fixtures");
const f = (name: string) => fixture(FIX, name);
const raw = (name: string) => readFileSync(join(FIX, name), "utf8").trim();

const IG = "6a0f1c2d3e4f5a6b7c8d9e01";
const TT = "6a0f1c2d3e4f5a6b7c8d9e02";
const SECRET = "whsec_demo_examplebrand_0123456789";

const lastPage = { nextCursor: null, hasMore: false };

function setup(routes: Route[], secrets: Record<string, string> = {}) {
  const ff = fakeFetch(routes);
  const s = noSleep();
  const provider = create({
    secret: (n) => ({ ZERNIO_API_KEY: "sk_" + "0".repeat(64), ZERNIO_WEBHOOK_SECRET: SECRET, ...secrets })[n],
    config: parseConfig({}),
    log: silentLogger,
    fetch: ff.fetch,
    sleep: s.sleep,
    now: () => new Date("2026-10-14T16:00:00Z"),
    probe: async () => ({ videoCodec: "h264", audioCodec: "aac" }),
  });
  return { provider, calls: ff.calls, sleeps: s.sleeps };
}

const reel: PublishRequest = {
  idempotencyKey: "post:0b9a3c55-8f0e-4d55-9d0f-2f7c9f6b1a01:instagram:1",
  accountId: IG,
  platform: "instagram",
  caption: "Three ways to make a hand-bound notebook last. Comment STITCH and I'll send the guide.",
  media: [{ kind: "video", url: "https://cdn.example.com/examplebrand/notebook-reel.mp4", mimeType: "video/mp4" }],
  scheduledAt: "2026-10-14T08:00:00-04:00",
  options: { instagram: { collaborators: ["@demo_reader_3"], firstComment: "Guide link in bio." } },
};

describe("zernio accounts", () => {
  it("maps accounts, platform names and reconnect status; skips platforms AttentionOS doesn't use", async () => {
    const { provider, calls } = setup([{ method: "GET", match: "/v2/accounts", respond: { body: f("accounts.json") } }], { ZERNIO_PROFILE_ID: "6a0f1c2d3e4f5a6b7c8d9e00" });
    const accounts = await provider.listAccounts();
    expect(accounts).toEqual([
      { providerAccountId: IG, platform: "instagram", handle: "examplebrand.studio", displayName: "Examplebrand Studio", status: "connected" },
      { providerAccountId: TT, platform: "tiktok", handle: "examplebrand.studio", status: "expired" },
      { providerAccountId: "6a0f1c2d3e4f5a6b7c8d9e03", platform: "x", handle: "examplebrandstudio", status: "connected" },
    ]);
    expect(calls[0]!.headers.authorization).toMatch(/^Bearer sk_0{64}$/);
    expect(new URL(calls[0]!.url).searchParams.get("profileId")).toBe("6a0f1c2d3e4f5a6b7c8d9e00");
  });

  it("follows the cursor to the last account, through a page that comes back empty", async () => {
    const [first, ...others] = (f("accounts.json") as { data: unknown[] }).data;
    const { provider, calls } = setup([{
      method: "GET", match: "/v2/accounts",
      respond: [
        { body: { data: [first], pagination: { nextCursor: "c1", hasMore: true } } },
        { body: { data: [], pagination: { nextCursor: "c2", hasMore: true } } },
        { body: { data: others, pagination: lastPage } },
      ],
    }]);
    expect(await provider.listAccounts()).toHaveLength(3);
    expect(calls.map((c) => new URL(c.url).searchParams.get("cursor"))).toEqual([null, "c1", "c2"]);
    expect(new URL(calls[0]!.url).searchParams.get("limit")).toBe("100");
  });

  it("health says when no social accounts are connected", async () => {
    const { provider } = setup([{ method: "GET", match: "/v2/accounts", respond: { body: { data: [], pagination: lastPage } } }]);
    expect((await provider.health()).detail).toContain("no social accounts are connected");
  });

  it("health reports accounts that need reconnecting, in plain language", async () => {
    const { provider } = setup([{ method: "GET", match: "/v2/accounts", respond: { body: f("accounts.json") } }]);
    const h = await provider.health();
    expect(h.ok).toBe(false);
    expect(h.detail).toContain("tiktok @examplebrand.studio need reconnecting");
  });

  it("health without a key explains where to get one, without calling the API", async () => {
    const ff = fakeFetch([]);
    const provider = create({ secret: () => undefined, config: parseConfig({}), log: silentLogger, fetch: ff.fetch });
    const h = await provider.health();
    expect(h.ok).toBe(false);
    expect(h.fix).toContain("ZERNIO_API_KEY");
    expect(ff.calls).toHaveLength(0);
  });
});

describe("zernio publishing", () => {
  it("creates a scheduled reel with the documented body and a stable idempotency key", async () => {
    const { provider, calls } = setup([{ method: "POST", match: "/v2/posts", respond: { status: 201, body: f("post-scheduled.json") } }]);
    const res = await provider.publish(reel);
    expect(res).toEqual({ providerPostId: "6a0f1c2d3e4f5a6b7c8d9f10", status: "scheduled", scheduledAt: "2026-10-14T12:00:00.000Z" });
    const call = calls[0]!;
    expect(call.headers["idempotency-key"]).toBe(idempotencyUuid(reel.idempotencyKey));
    expect(call.headers["idempotency-key"]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(call.body).toEqual({
      content: reel.caption,
      mediaItems: [{ type: "video", url: "https://cdn.example.com/examplebrand/notebook-reel.mp4", mimeType: "video/mp4" }],
      platforms: [{
        platform: "instagram",
        accountId: IG,
        platformOptions: { shareToFeed: true, collaborators: ["demo_reader_3"], firstComment: "Guide link in bio." },
      }],
      metadata: { attentionosKey: reel.idempotencyKey },
      externalId: reel.idempotencyKey,
      scheduledFor: "2026-10-14T12:00:00.000Z",
    });
  });

  it("trial reels use trialParams and are never shared to the feed", async () => {
    const { provider, calls } = setup([{ method: "POST", match: "/v2/posts", respond: { status: 201, body: f("post-scheduled.json") } }]);
    await provider.publish({ ...reel, options: { instagram: { trialReel: true, shareToFeed: true } } });
    const data = (calls[0]!.body as { platforms: { platformOptions: Record<string, unknown> }[] }).platforms[0]!.platformOptions;
    expect(data).toEqual({ shareToFeed: false, trialParams: { graduationStrategy: "MANUAL" } });
  });

  it("trial reels graduate automatically only when asked (SS_PERFORMANCE), and never from a stray value", async () => {
    const { provider, calls } = setup([
      { method: "POST", match: "/v2/posts", respond: { status: 201, body: f("post-scheduled.json") } },
      { method: "POST", match: "/v2/posts", respond: { status: 201, body: f("post-scheduled.json") } },
    ]);
    await provider.publish({ ...reel, options: { instagram: { trialReel: true, trialGraduation: "SS_PERFORMANCE" } } });
    await provider.publish({ ...reel, options: { instagram: { trialReel: true, trialGraduation: "AUTO" as never } } });
    const data = (i: number) => (calls[i]!.body as { platforms: { platformOptions: Record<string, unknown> }[] }).platforms[0]!.platformOptions;
    expect(data(0)).toEqual({ shareToFeed: false, trialParams: { graduationStrategy: "SS_PERFORMANCE" } });
    expect(data(1)).toEqual({ shareToFeed: false, trialParams: { graduationStrategy: "MANUAL" } });
  });

  it("puts TikTok privacy, AI label and consent flags in platformOptions and publishes now without a schedule", async () => {
    const { provider, calls } = setup([{ method: "POST", match: "/v2/posts", respond: { status: 201, body: f("post-scheduled.json") } }]);
    await provider.publish({ ...reel, platform: "tiktok", accountId: TT, scheduledAt: undefined, options: { tiktok: { privacy: "public", aiGenerated: false, allowDuet: false } } });
    const body = calls[0]!.body as Record<string, unknown>;
    expect(body.publishNow).toBe(true);
    expect(body.scheduledFor).toBeUndefined();
    expect((body.platforms as { platformOptions: unknown }[])[0]!.platformOptions).toEqual({
      privacyLevel: "PUBLIC_TO_EVERYONE", allowComment: true, allowDuet: false, allowStitch: true, videoMadeWithAi: false,
      contentPreviewConfirmed: true, expressConsentGiven: true,
    });
  });

  it("treats Zernio's duplicate-content 409 as the existing post (nothing is posted twice)", async () => {
    const { provider } = setup([
      { method: "POST", match: "/v2/posts", respond: { status: 409, body: f("error-duplicate.json") } },
      { method: "GET", match: "/v2/posts/6a0f1c2d3e4f5a6b7c8d9f10", respond: { body: f("post-published.json") } },
    ]);
    const res = await provider.publish(reel);
    expect(res).toMatchObject({ providerPostId: "6a0f1c2d3e4f5a6b7c8d9f10", status: "published", platformPostId: "18000000000000042" });
  });

  it("reports a post sent now as on its way, also when Zernio answers that it is scheduled", async () => {
    const { provider } = setup([{ method: "POST", match: "/v2/posts", respond: { status: 202, body: f("post-scheduled.json") } }]);
    expect((await provider.publish({ ...reel, scheduledAt: undefined })).status).toBe("publishing");
  });

  describe("when a retry no longer matches the first request", () => {
    const reused: Route = { method: "POST", match: "/v2/posts", respond: { status: 422, body: { error: { code: "idempotency_key_reused", type: "invalid_request_error", message: "This Idempotency-Key was already used with a different request." } } } };
    const found = (data: unknown[]): Route => ({ method: "GET", match: "/v2/posts", respond: { body: { data, pagination: lastPage } } });

    it("returns the post the first request made", async () => {
      const { provider, calls } = setup([reused, found([f("post-scheduled.json")])]);
      expect(await provider.publish({ ...reel, scheduledAt: undefined })).toMatchObject({ providerPostId: "6a0f1c2d3e4f5a6b7c8d9f10", status: "scheduled" });
      expect(new URL(calls[1]!.url).searchParams.get("externalId")).toBe(reel.idempotencyKey);
    });

    it("says to check the calendar when that post can't be found", async () => {
      const { provider } = setup([reused, found([])]);
      await expect(provider.publish(reel)).rejects.toThrow(/Check your Zernio calendar/);
    });
  });

  it("treats a request still in progress as one to retry", async () => {
    const { provider } = setup([{ method: "POST", match: "/v2/posts", respond: { status: 409, body: { error: { code: "idempotency_conflict", type: "invalid_request_error", message: "still in progress" } } } }]);
    await expect(provider.publish(reel)).rejects.toMatchObject({ code: "upstream" });
  });

  it("maps published and failed posts", async () => {
    const { provider } = setup([
      { method: "GET", match: "/v2/posts/6a0f1c2d3e4f5a6b7c8d9f10", respond: { body: f("post-published.json") } },
      { method: "GET", match: "/v2/posts/6a0f1c2d3e4f5a6b7c8d9f11", respond: { body: f("post-failed.json") } },
    ]);
    expect(await provider.getPost("6a0f1c2d3e4f5a6b7c8d9f10")).toEqual({
      providerPostId: "6a0f1c2d3e4f5a6b7c8d9f10", status: "published", url: "https://www.instagram.com/reel/QF0000demo/",
      platformPostId: "18000000000000042", scheduledAt: "2026-10-14T12:00:00.000Z",
    });
    expect(await provider.getPost("6a0f1c2d3e4f5a6b7c8d9f11")).toMatchObject({ status: "failed", error: "Video is shorter than 3 seconds", errorCategory: "user_content" });
  });

  it("retries 429s honoring Retry-After, then succeeds", async () => {
    const { provider, sleeps } = setup([{
      method: "GET", match: "/v2/posts/6a0f1c2d3e4f5a6b7c8d9f10",
      respond: [{ status: 429, body: f("error-rate.json"), headers: { "retry-after": "2" } }, { body: f("post-published.json") }],
    }]);
    await provider.getPost("6a0f1c2d3e4f5a6b7c8d9f10");
    expect(sleeps).toEqual([2000]);
  });

  it("uses details.retryAfterSeconds when the header is missing", async () => {
    const { provider, sleeps } = setup([{
      method: "GET", match: "/v2/posts/6a0f1c2d3e4f5a6b7c8d9f10",
      respond: [{ status: 429, body: f("error-rate.json") }, { body: f("post-published.json") }],
    }]);
    await provider.getPost("6a0f1c2d3e4f5a6b7c8d9f10");
    expect(sleeps).toEqual([3000]);
  });

  it("maps vendor errors to ProviderError codes", async () => {
    const { provider } = setup([{ method: "GET", match: /\/posts\//, respond: { status: 401, body: f("error-auth.json") } }]);
    await expect(provider.getPost("6a0f1c2d3e4f5a6b7c8d9f10")).rejects.toMatchObject({ code: "auth", provider: "zernio" });
    const { provider: p2 } = setup([{ method: "GET", match: /\/posts\//, respond: { status: 500, body: { error: { code: "internal_error", type: "api_error", message: "boom" } } } }]);
    const err = await p2.getPost("6a0f1c2d3e4f5a6b7c8d9f10").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe("upstream");
  });

  it("refuses VP9 uploads before calling the API", async () => {
    const ff = fakeFetch([]);
    const provider = create({
      secret: () => "sk_" + "1".repeat(64), config: parseConfig({}), log: silentLogger, fetch: ff.fetch,
      probe: async () => ({ videoCodec: "vp9", audioCodec: "opus" }),
    });
    await expect(provider.uploadMedia({ kind: "video", localPath: join(FIX, "..", "fake-fetch.ts").replace(/\.ts$/, ".mp4") })).rejects.toMatchObject({ code: "invalid_request" });
    expect(ff.calls).toHaveLength(0);
  });

  describe("uploads", () => {
    const localPath = join(mkdtempSync(join(tmpdir(), "zernio-")), "notebook-reel.mp4");
    writeFileSync(localPath, "demo");
    const local: PublishRequest = { ...reel, media: [{ kind: "video", localPath }] };
    const file = (n: number) => ({ id: `up_${n}`, uploadUrl: `https://uploads.example/up_${n}`, url: `https://media.example/up_${n}.mp4`, expiresIn: 3600 });
    const posts: Route = { method: "POST", match: "/v2/posts", respond: { status: 201, body: f("post-scheduled.json") } };
    const done = (n: number, respond: Route["respond"] = { body: { id: `up_${n}`, status: "completed" } }): Route => ({ method: "POST", match: `/v2/media/uploads/up_${n}/complete`, respond });
    const mediaUrl = (body: unknown) => (body as { mediaItems: { url: string }[] }).mediaItems[0]!.url;

    it("uploads a local file, confirms it and posts its URL", async () => {
      const { provider, calls } = setup([{ method: "POST", match: "/v2/media/uploads", respond: { status: 201, body: file(1) } }, { method: "PUT", match: "/up_1", respond: {} }, done(1), posts]);
      await provider.publish(local);
      expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /v2/media/uploads", "PUT /up_1", "POST /v2/media/uploads/up_1/complete", "POST /v2/posts"]);
      expect(calls[0]!.body).toEqual({ filename: "notebook-reel.mp4", contentType: "video/mp4", size: 4 });
      expect(calls[1]!.headers.authorization).toBeUndefined();
      expect(mediaUrl(calls[3]!.body)).toBe("https://media.example/up_1.mp4");
    });

    it("sends the same upload key when the same post is sent again, and a new one for a standalone upload", async () => {
      const { provider, calls } = setup([{ method: "POST", match: "/v2/media/uploads", respond: { status: 201, body: file(1) } }, { method: "PUT", match: "/up_1", respond: {} }, done(1), posts]);
      await provider.publish(local);
      await provider.publish(local);
      await provider.uploadMedia(local.media[0]!);
      const keys = calls.filter((c) => c.path === "/v2/media/uploads").map((c) => c.headers["idempotency-key"]);
      expect(keys[1]).toBe(keys[0]);
      expect(keys[2]).not.toBe(keys[0]);
    });

    it("keeps the stored file when the upload link of a late retry has expired", async () => {
      const { provider, calls } = setup([{ method: "POST", match: "/v2/media/uploads", respond: { status: 201, body: file(1) } }, { method: "PUT", match: "/up_1", respond: { status: 403 } }, done(1), posts]);
      await provider.publish(local);
      expect(mediaUrl(calls.at(-1)!.body)).toBe("https://media.example/up_1.mp4");
    });

    it("uploads again with a new link when the old one expired and the file never arrived", async () => {
      const { provider, calls } = setup([
        { method: "POST", match: "/v2/media/uploads", respond: [{ status: 201, body: file(1) }, { status: 201, body: file(2) }] },
        { method: "PUT", match: "/up_1", respond: { status: 403 } }, { method: "PUT", match: "/up_2", respond: {} },
        done(1, { status: 404, body: { error: { code: "invalid_field_value", type: "not_found", message: "No uploaded file for this upload id." } } }), done(2), posts,
      ]);
      await provider.publish(local);
      expect(mediaUrl(calls.at(-1)!.body)).toBe("https://media.example/up_2.mp4");
    });
  });
});

describe("zernio inbox", () => {
  it("creates a post-scoped comment-to-DM automation with case variants, word matching and a follow gate", async () => {
    const { provider, calls } = setup([
      { method: "GET", match: "/v2/accounts", respond: { body: f("accounts.json") } },
      { method: "POST", match: "/v2/automations", respond: { status: 201, body: f("automation-created.json") } },
    ]);
    const res = await provider.createDmAutomation({
      accountId: IG, platform: "instagram", providerPostId: "18000000000000042", keyword: "Stitch", matchMode: "exact_word",
      dmText: "Here's the stitching guide.", buttons: [{ label: "Get the guide", url: "https://examplebrand.example/guide/stitch?utm_content=stitch_12" }],
      requireFollow: true, replyComment: "Sent you a DM.",
    });
    expect(res).toEqual({ id: "6a0f1c2d3e4f5a6b7c8d9a01", keyword: "Stitch", providerPostId: "18000000000000042", active: true });
    const body = calls.find((c) => c.method === "POST")!.body as Record<string, unknown>;
    expect(body).toMatchObject({
      status: "active",
      trigger: {
        type: "comment.keyword", profileId: "6a0f1c2d3e4f5a6b7c8d9e00", accountId: IG, platformPostId: "18000000000000042", entry: ["audience"],
        filter: { left: { var: "comment.text" }, op: "matches_text", right: { keywords: ["stitch", "Stitch", "STITCH"], mode: "word" } },
      },
      limits: { repeat: { mode: "once" } },
    });
    const { nodes, edges } = body.graph as { nodes: { id: string; config: Record<string, unknown> }[]; edges: { source: string; target: string }[] };
    expect(nodes.map((n) => n.id)).toEqual(["audience", "gate", "decline", "gate_wait", "gate_check", "nudge", "dm", "reply"]);
    expect(nodes.find((n) => n.id === "dm")!.config).toEqual({
      via: "trigger", text: "Here's the stitching guide.",
      buttons: [{ type: "url", title: "Get the guide", url: "https://examplebrand.example/guide/stitch?utm_content=stitch_12" }],
    });
    expect(nodes.find((n) => n.id === "gate")!.config).toMatchObject({ unlock: "follow", confirmLabel: "I'm following" });
    expect(nodes.find((n) => n.id === "reply")!.config).toMatchObject({ text: "Sent you a DM.", publicReplyPolicy: "after_dm" });
    for (const e of edges) expect(nodes.map((n) => n.id)).toEqual(expect.arrayContaining([e.source, e.target]));
    expect((body.trigger as Record<string, unknown>).postId).toBeUndefined();
  });

  it("binds to a Zernio post id (works before the post is live) and refuses account-wide automations", async () => {
    const { provider, calls } = setup([
      { method: "POST", match: "/v2/automations", respond: { status: 201, body: f("automation-created.json") } },
    ], { ZERNIO_PROFILE_ID: "6a0f1c2d3e4f5a6b7c8d9e00" });
    await provider.createDmAutomation({ accountId: IG, platform: "instagram", providerPostId: "6a0f1c2d3e4f5a6b7c8d9f10", keyword: "stitch", matchMode: "contains", dmText: "Here you go." });
    expect(calls[0]!.body).toMatchObject({
      trigger: { postId: "6a0f1c2d3e4f5a6b7c8d9f10", entry: ["dm"], filter: { right: { mode: "contains" } } },
      graph: { nodes: [{ id: "dm" }], edges: [] },
    });
    await expect(provider.createDmAutomation({ accountId: IG, platform: "instagram", providerPostId: null, keyword: "stitch", matchMode: "contains", dmText: "x" }))
      .rejects.toMatchObject({ code: "invalid_request" });
    await expect(provider.createDmAutomation({ accountId: IG, platform: "facebook", providerPostId: "1", keyword: "stitch", matchMode: "contains", dmText: "x", requireFollow: true }))
      .rejects.toThrow(/follow gate only works on Instagram/);
  });

  it("uses a new key per call, so a keyword turned off and on again gets a new automation", async () => {
    const { provider, calls } = setup([{ method: "POST", match: "/v2/automations", respond: { status: 201, body: f("automation-created.json") } }], { ZERNIO_PROFILE_ID: "6a0f1c2d3e4f5a6b7c8d9e00" });
    const req = { accountId: IG, platform: "instagram", providerPostId: "18000000000000042", keyword: "stitch", matchMode: "exact_word", dmText: "Here you go." } as const;
    await provider.createDmAutomation(req);
    await provider.createDmAutomation(req);
    expect(calls[0]!.headers["idempotency-key"]).toBeDefined();
    expect(calls[1]!.headers["idempotency-key"]).not.toBe(calls[0]!.headers["idempotency-key"]);
  });

  it("lists automations for one account", async () => {
    const { provider, calls } = setup([{ method: "GET", match: "/v2/automations", respond: { body: f("automations.json") } }]);
    expect(await provider.listDmAutomations(IG)).toEqual([
      { id: "6a0f1c2d3e4f5a6b7c8d9a01", keyword: "stitch", providerPostId: "18000000000000042", active: true },
      { id: "6a0f1c2d3e4f5a6b7c8d9a02", keyword: "glue", providerPostId: "6a0f1c2d3e4f5a6b7c8d9f10", active: false },
    ]);
    const params = new URL(calls[0]!.url).searchParams;
    expect([params.get("kind"), params.get("accountId")]).toEqual(["comment", IG]);
  });

  it("lists conversations and messages with account-qualified ids", async () => {
    const { provider, calls } = setup([
      { method: "GET", match: "/v2/conversations", respond: { body: f("conversations.json") } },
      { method: "GET", match: /\/v2\/conversations\/[^/]+\/messages/, respond: { body: f("messages.json") } },
    ]);
    const convs = await provider.listConversations(IG, { since: "2026-10-05T00:00:00Z" });
    expect(convs).toEqual([{ id: `${IG}:aWdfZAG06MTpEXAMPLE1`, lastMessageAt: "2026-10-09T15:00:00.000Z", participant: "demo_reader_1" }]);
    const msgs = await provider.listMessages(convs[0]!.id);
    expect(msgs[0]).toEqual({
      id: "aWdfZAG1faXRlbTpEXAMPLE2", conversationId: convs[0]!.id, platform: "instagram",
      from: { id: "17841400000000777", name: "Demo Reader" }, text: "Thanks! Do you run workshops for teams?", at: "2026-10-09T15:00:00.000Z", direction: "in",
    });
    expect(msgs[1]!.direction).toBe("out");
    expect(new URL(calls[1]!.url).searchParams.get("accountId")).toBe(IG);
  });

  it("sends a DM with an idempotency key and maps thread-control conflicts", async () => {
    const { provider, calls } = setup([
      { method: "POST", match: "/v2/messages", respond: [{ body: { conversationId: "c1", messageId: "m-1", messageIds: ["m-1"] } }, { status: 409, body: f("error-thread-owner.json") }] },
    ]);
    expect(await provider.sendMessage(`${IG}:c1`, "Yes, every other Saturday.")).toEqual({ id: "m-1" });
    expect(calls[0]!.body).toEqual({ conversationId: "c1", accountId: IG, message: "Yes, every other Saturday." });
    expect(calls[0]!.headers["idempotency-key"]).toBeDefined();
    await expect(provider.sendMessage(`${IG}:c2`, "hi")).rejects.toMatchObject({ code: "conflict" });
  });

  it("lists other people's comments on a post, with ids replyToComment takes", async () => {
    const { provider, calls } = setup([
      { method: "GET", match: "/v2/posts/6a0f1c2d3e4f5a6b7c8d9f10", respond: { body: f("post-published.json") } },
      { method: "GET", match: "/v2/comments", respond: { body: f("comments.json") } },
    ]);
    expect(await provider.listComments("6a0f1c2d3e4f5a6b7c8d9f10")).toEqual([{
      id: `${IG}:18000000000000042:18050000000000001`, providerPostId: "18000000000000042", platform: "instagram",
      from: { id: "17841400000000888", handle: "demo_reader_3" }, text: "STITCH please!", at: "2026-10-14T12:30:00.000Z",
    }]);
    const params = new URL(calls[1]!.url).searchParams;
    expect([params.get("accountId"), params.get("postId")]).toEqual([IG, "18000000000000042"]);
  });

  it("answers not_found for a post published outside Zernio, so comment triage skips it", async () => {
    const { provider, calls } = setup([]);
    await expect(provider.listComments("18000000000000099")).rejects.toMatchObject({ code: "not_found" });
    expect(calls).toHaveLength(0);
  });

  it("replies to a comment using the composite comment id", async () => {
    const id = `${IG}:18000000000000042:18050000000000001`;
    const { provider, calls } = setup([{ method: "POST", match: `/v2/comments/${encodeURIComponent(id)}/replies`, respond: { status: 201, body: { id: "c-9", platformCommentId: "9" } } }]);
    expect(await provider.replyToComment(id, "Sent!")).toEqual({ id: "c-9" });
    expect(calls[0]!.body).toEqual({ text: "Sent!" });
    expect(calls[0]!.headers["idempotency-key"]).toBeDefined();
  });

  it("still replies to comments stored with the Zernio post id, from before this version", async () => {
    const { provider, calls } = setup([
      { method: "GET", match: "/v2/posts/6a0f1c2d3e4f5a6b7c8d9f10", respond: { body: f("post-published.json") } },
      { method: "POST", match: /\/replies$/, respond: { status: 201, body: { id: "c-9" } } },
    ]);
    await provider.replyToComment(`${IG}:6a0f1c2d3e4f5a6b7c8d9f10:18050000000000001`, "Sent!");
    expect(decodeURIComponent(calls[1]!.path)).toBe(`/v2/comments/${IG}:18000000000000042:18050000000000001/replies`);
  });
});

describe("zernio analytics", () => {
  it("maps per-post metrics, converting watch time to seconds and skip rate to 0–1", async () => {
    const { provider, calls } = setup([{ method: "GET", match: "/v2/metrics/posts", respond: { body: f("post-metrics.json") } }]);
    const [ig, tt, ...rest] = await provider.listPostMetrics(IG, { since: "2026-10-01T00:00:00Z" });
    expect(rest).toEqual([]);
    expect(ig).toMatchObject({
      platformPostId: "18000000000000042", providerPostId: "6a0f1c2d3e4f5a6b7c8d9f10", platform: "instagram", capturedAt: "2026-10-14T16:00:00.000Z",
      caption: "Three ways to make a hand-bound notebook last.", durationS: 18,
      views: 9100, reach: 4100, likes: 320, comments: 58, shares: 21, saves: 44, profileVisits: 37, avgWatchTimeS: 6.4, skipRate: 0.415,
    });
    expect(ig!.follows).toBeUndefined();
    expect((ig!.raw as { aos?: unknown }).aos).toEqual({ impressions: 5400 });
    expect(tt).toMatchObject({ platform: "tiktok", avgWatchTimeS: 7.5, completionRate: 0.21, follows: 12, profileVisits: 40 });
    expect((tt!.raw as { aos?: unknown }).aos).toEqual({ clicks: 9, reposts: 3, retention: [{ t: 0, pct: 100 }, { t: 2, pct: 80.4 }, { t: 10, pct: 50 }] });
    const params = Object.fromEntries(new URL(calls[0]!.url).searchParams);
    expect(params).toMatchObject({ accountId: IG, syncStatus: "synced", fromDate: "2026-10-01" });
  });

  it("reads every account the key can see for \"me\" (no accounts synced yet), scoped to the profile when set", async () => {
    const { provider, calls } = setup([{ method: "GET", match: "/v2/metrics/posts", respond: { body: f("post-metrics.json") } }], { ZERNIO_PROFILE_ID: "6a0f1c2d3e4f5a6b7c8d9e00" });
    expect((await provider.listPostMetrics("me")).map((r) => r.platform)).toEqual(["instagram", "tiktok"]);
    const params = new URL(calls[0]!.url).searchParams;
    expect(params.has("accountId")).toBe(false);
    expect(params.get("profileId")).toBe("6a0f1c2d3e4f5a6b7c8d9e00");
  });

  it("leaves out a watch time of 0 (the post isn't a video) and reads retention in percent or as a share", () => {
    const image = mapPostMetrics({ platform: "facebook", platformPostId: "1", metrics: { views: 12, averageWatchTime: 0 } }, "x");
    expect(image).toMatchObject({ views: 12 });
    expect(image!.avgWatchTimeS).toBeUndefined();
    expect(mapPostMetrics({ platform: "tiktok", platformPostId: "1", metrics: { completionRate: 21 } }, "x")!.completionRate).toBe(0.21);
    expect(mapRetention({ 0: 100, 1: 80, 2: 61 })).toEqual([{ t: 0, pct: 100 }, { t: 1, pct: 80 }, { t: 2, pct: 61 }]);
    expect(mapRetention({ 0: 1 })).toBeUndefined();
    expect(mapRetention(null)).toBeUndefined();
  });

  it("reads daily follower history for one account", async () => {
    const { provider, calls } = setup([{ method: "GET", match: "/v2/metrics/accounts", respond: { body: f("account-metrics.json") } }]);
    const rows = await provider.listAccountStats(IG, { since: "2026-10-01T00:00:00Z" });
    expect(rows).toEqual([
      { day: "2026-10-01", followers: 1204, platform: "instagram", capturedAt: "2026-10-14T16:00:00.000Z" },
      { day: "2026-10-02", followers: 1219, platform: "instagram", capturedAt: "2026-10-14T16:00:00.000Z" },
    ]);
    expect(Object.fromEntries(new URL(calls[0]!.url).searchParams)).toMatchObject({ accountId: IG, metrics: "followers", granularity: "day", fromDate: "2026-10-01" });
  });
});

describe("zernio webhooks", () => {
  const sign = (body: string, secret = SECRET) => createHmac("sha256", secret).update(body).digest("hex");

  it("verifies the HMAC over the raw body (and the legacy header), rejecting tampering", () => {
    const body = raw("webhook-post-published.json");
    expect(verifyWebhook({ "X-Zernio-Signature": sign(body) }, body, SECRET)).toBe(true);
    expect(verifyWebhook({ "x-late-signature": sign(body) }, body, SECRET)).toBe(true);
    expect(verifyWebhook({ "X-Zernio-Signature": sign(body) }, body.replace("published", "failed"), SECRET)).toBe(false);
    expect(verifyWebhook({ "X-Zernio-Signature": sign(body, "other-secret") }, body, SECRET)).toBe(false);
    expect(verifyWebhook({}, body, SECRET)).toBe(false);
    expect(verifyWebhook({ "X-Zernio-Signature": "not-hex" }, body, SECRET)).toBe(false);
    expect(verifyWebhook({ "X-Zernio-Signature": sign(body) }, body, "")).toBe(false);
  });

  it("normalises post.published with our idempotency key echoed from metadata", () => {
    const e = normalizeEvent(f("webhook-post-published.json"));
    expect(e).toEqual({
      eventId: "evt_qf_0001", at: "2026-10-14T12:00:05Z", provider: "zernio", type: "post.published",
      providerPostId: "6a0f1c2d3e4f5a6b7c8d9f10", status: "published",
      idempotencyKey: "post:0b9a3c55-8f0e-4d55-9d0f-2f7c9f6b1a01:instagram:1",
      platforms: [{ platform: "instagram", accountId: IG, status: "published", platformPostId: "18000000000000042", url: "https://www.instagram.com/reel/QF0000demo/" }],
    });
  });

  it("normalises message.received into an inbox message with an account-qualified conversation id", () => {
    const e = normalizeEvent(f("webhook-message-received.json"));
    expect(e.type).toBe("message.received");
    if (e.type !== "message.received") throw new Error("type");
    expect(e.conversationId).toBe(`${IG}:6a0f1c2d3e4f5a6b7c8d9c01`);
    expect(e.message).toEqual({
      id: "6a0f1c2d3e4f5a6b7c8d9d03", conversationId: `${IG}:6a0f1c2d3e4f5a6b7c8d9c01`, platform: "instagram",
      from: { id: "17841400000000777", handle: "demo_reader_1", name: "Demo Reader" },
      text: "How much is the bookbinding workshop?", at: "2026-10-14T13:00:00Z", direction: "in",
    });
  });

  it("normalises comment.received, conversation.started, analytics.synced and unknown events", () => {
    const c = normalizeEvent(f("webhook-comment-received.json"));
    expect(c).toMatchObject({ type: "comment.received", accountId: IG, platformPostId: "18000000000000042", comment: { id: `${IG}:18000000000000042:18050000000000001`, providerPostId: "6a0f1c2d3e4f5a6b7c8d9f10", text: "STITCH please!" } });
    expect(normalizeEvent(f("webhook-conversation-started.json"))).toMatchObject({ type: "conversation.started", conversationId: `${IG}:6a0f1c2d3e4f5a6b7c8d9c03`, participant: { handle: "demo_reader_4" } });
    expect(normalizeEvent(f("webhook-analytics-synced.json"))).toMatchObject({ type: "analytics.synced", accountId: IG, platform: "instagram" });
    expect(normalizeEvent({ id: "evt_x", event: "review.new", timestamp: "2026-10-14T00:00:00Z" })).toMatchObject({ type: "unknown", event: "review.new" });
  });

  it("the handler verifies, parses and returns events; bad signatures are 401", async () => {
    const handler = createWebhookHandler(SECRET);
    const body = raw("webhook-message-received.json");
    const { events } = await handler({ headers: { "x-zernio-signature": sign(body), "x-zernio-event-id": "evt_qf_0002" }, body });
    expect(events).toHaveLength(1);
    expect(events[0]!.eventId).toBe("evt_qf_0002");
    const err = await handler({ headers: { "x-zernio-signature": sign(body, "nope") }, body }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WebhookError);
    expect((err as WebhookError).status).toBe(401);
    await expect(createWebhookHandler(undefined)({ headers: {}, body })).rejects.toMatchObject({ status: 401 });
    await expect(handler({ headers: { "x-zernio-signature": sign("nope") }, body: "nope" })).rejects.toMatchObject({ status: 400 });
  });
});

describe("zernio v2 webhooks (Standard Webhooks)", () => {
  const at = 1_792_065_605;
  const nowMs = at * 1000;
  const made = `whsec_${Buffer.from("examplebrand-demo-signing-key-01").toString("base64")}`;
  const headers = (body: string, key: string | Buffer, timestamp = at) => ({
    "webhook-id": "evt_qf_0101", "webhook-timestamp": String(timestamp),
    "webhook-signature": `v1,${createHmac("sha256", key).update(`evt_qf_0101.${timestamp}.${body}`).digest("base64")}`,
  });
  const body = raw("webhook-v2-post-published.json");
  const keyBytes = Buffer.from("examplebrand-demo-signing-key-01");

  it("verifies with the decoded whsec_ secret Zernio makes, or with your own text", () => {
    expect(verifyWebhook(headers(body, keyBytes), body, made, nowMs)).toBe(true);
    expect(verifyWebhook(headers(body, SECRET), body, SECRET, nowMs)).toBe(true);
    const h = headers(body, keyBytes);
    expect(verifyWebhook({ ...h, "webhook-signature": `v1,AAAA ${h["webhook-signature"]}` }, body, made, nowMs)).toBe(true);
  });

  it("rejects a changed body, another secret, another event id, a missing header and an old timestamp", () => {
    const h = headers(body, keyBytes);
    expect(verifyWebhook(h, body + " ", made, nowMs)).toBe(false);
    expect(verifyWebhook(h, body, SECRET, nowMs)).toBe(false);
    expect(verifyWebhook({ ...h, "webhook-id": "evt_other" }, body, made, nowMs)).toBe(false);
    expect(verifyWebhook({ ...h, "webhook-timestamp": undefined }, body, made, nowMs)).toBe(false);
    expect(verifyWebhook({ ...h, "webhook-timestamp": "soon" }, body, made, nowMs)).toBe(false);
    expect(verifyWebhook(h, body, made, nowMs + 6 * 60_000)).toBe(false);
    expect(verifyWebhook(h, body, "", nowMs)).toBe(false);
  });

  it("gives the same post and comment as the older format, apart from the event id and time", () => {
    const same = (a: string, b: string) => {
      const [x, y] = [a, b].map((name) => normalizeEvent(f(name)));
      expect({ ...y, eventId: x!.eventId, at: x!.at }).toMatchObject(JSON.parse(JSON.stringify(x), (k, v: unknown) => (k === "at" ? undefined : v)) as object);
    };
    same("webhook-post-published.json", "webhook-v2-post-published.json");
    same("webhook-comment-received.json", "webhook-v2-comment-received.json");
  });

  it("uses the same message and conversation ids as polling", () => {
    expect(normalizeEvent(f("webhook-v2-message-received.json"))).toMatchObject({
      type: "message.received", eventId: "evt_qf_0102", conversationId: `${IG}:aWdfZAG06MTpEXAMPLE1`,
      message: { id: "aWdfZAG1faXRlbTpEXAMPLE3", from: { id: "17841400000000777", name: "Demo Reader" }, text: "How much is the bookbinding workshop?", at: "2026-10-14T12:59:58.000Z", direction: "in" },
    });
    expect(normalizeEvent(f("webhook-v2-conversation-started.json"))).toMatchObject({ type: "conversation.started", conversationId: `${IG}:aWdfZAG06MTpEXAMPLE3`, participant: { handle: "demo_reader_4" } });
    const older = f("webhook-message-received.json") as { message: object; conversation: object };
    expect(normalizeEvent({
      ...older, message: { ...older.message, platformMessageId: "aWdfZAG1faXRlbTpEXAMPLE3" }, conversation: { ...older.conversation, platformConversationId: "aWdfZAG06MTpEXAMPLE1" },
    })).toMatchObject({ conversationId: `${IG}:aWdfZAG06MTpEXAMPLE1`, message: { id: "aWdfZAG1faXRlbTpEXAMPLE3" } });
  });

  it("reads why a post failed from both webhook formats", () => {
    const entry = (error: unknown) => ({ platform: "instagram", accountId: IG, status: "failed", error });
    const post = { id: "6a0f1c2d3e4f5a6b7c8d9f10", status: "failed" };
    const expected = { type: "post.failed", platforms: [{ platform: "instagram", accountId: IG, status: "failed", error: "The video is too long" }] };
    expect(normalizeEvent({ id: "evt_d", event: "post.failed", timestamp: "2026-10-14T15:00:00.000Z", post: { ...post, platforms: [entry("The video is too long")] } })).toMatchObject(expected);
    expect(normalizeEvent({ id: "evt_e", type: "post.failed", apiVersion: 2, createdAt: "2026-10-14T15:00:00.000Z", data: { object: { ...post, platforms: [entry({ message: "The video is too long" })] } } })).toMatchObject(expected);
  });

  it("leaves an event Zernio cut down to its ids to the next check when it needs the full post or comment", () => {
    const { provider } = setup([]);
    const cut = (type: string, object: object) => provider.webhookJob({ id: "evt_c", type, apiVersion: 2, createdAt: "2026-10-14T15:00:00.000Z", data: { object }, dataTruncated: true }, { headers: {}, body: "" });
    const post = { id: "6a0f1c2d3e4f5a6b7c8d9f10", type: "post" };
    for (const type of ["post.published", "post.partial", "post.failed", "post.platform.published", "post.platform.failed"]) expect(cut(type, post)).toBeNull();
    expect(cut("comment.received", { id: `${IG}:1:2`, type: "comment" })).toBeNull();
    expect(cut("post.cancelled", post)).toMatchObject({ jobId: "publishing.post-event", input: { event: { providerPostId: post.id } } });
    expect(cut("message.received", { id: "m1", type: "message", conversationId: "c1", accountId: IG })).toMatchObject({ jobId: "community.inbox-event" });
  });

  it("routes events to jobs", () => {
    const { provider } = setup([]);
    const job = (type: string, data: object) => provider.webhookJob({ id: "evt_c", type, apiVersion: 2, createdAt: "2026-10-14T15:00:00.000Z", data }, { headers: {}, body: "" });
    expect(job("post.failed", { object: { id: "6a0f1c2d3e4f5a6b7c8d9f10" } })).toMatchObject({ jobId: "publishing.post-event", dedupeKey: "zernio:evt_c", input: { event: { providerPostId: "6a0f1c2d3e4f5a6b7c8d9f10" } } });
    expect(job("analytics.synced", { object: { accountId: IG } })).toEqual({ jobId: "research.own-sync", input: {}, dedupeKey: "zernio:own-sync:2026-10-14T15" });
    expect(job("post.external.created", { accountId: IG, object: { platformPostId: "1", platform: "instagram" } })).toMatchObject({ jobId: "research.own-sync" });
    expect(job("account.disconnected", { object: { id: IG, platform: "instagram" } })).toMatchObject({ jobId: "publishing.sync-accounts" });
    expect(job("review.new", { object: { id: "r1" } })).toBeNull();
  });
});

describe("zernio webhook contract (worker)", () => {
  const sign = (body: string) => createHmac("sha256", SECRET).update(body).digest("hex");

  it("verifies with the workspace secret and routes events to module jobs with event-id dedupe keys", () => {
    const { provider } = setup([]);
    const post = raw("webhook-post-published.json");
    expect(provider.verifyWebhook({ headers: { "x-zernio-signature": sign(post) }, body: post })).toBe(true);
    expect(provider.verifyWebhook({ headers: { "x-zernio-signature": sign(post) }, body: post + " " })).toBe(false);
    const route = (name: string) => provider.webhookJob(f(name), { headers: {}, body: raw(name) });
    expect(route("webhook-post-published.json")).toMatchObject({ jobId: "publishing.post-event", dedupeKey: "zernio:evt_qf_0001", input: { event: { type: "post.published", providerPostId: "6a0f1c2d3e4f5a6b7c8d9f10" } } });
    expect(route("webhook-message-received.json")).toMatchObject({ jobId: "community.inbox-event", dedupeKey: "zernio:evt_qf_0002" });
    expect(route("webhook-comment-received.json")).toMatchObject({ jobId: "community.inbox-event" });
    expect(route("webhook-conversation-started.json")).toMatchObject({ jobId: "community.inbox-event" });
    expect(route("webhook-analytics-synced.json")).toEqual({ jobId: "research.own-sync", input: {}, dedupeKey: "zernio:own-sync:2026-10-14T15" });
    expect(provider.webhookJob({ id: "evt_a", event: "account.disconnected", account: { id: IG, platform: "instagram" } }, { headers: {}, body: "" })).toMatchObject({ jobId: "publishing.sync-accounts" });
    expect(provider.webhookJob({ id: "evt_b", event: "message.read" }, { headers: {}, body: "" })).toBeNull();
    expect(provider.webhookJob("not json", { headers: {}, body: "not json" })).toBeNull();
  });
});

describe("helpers", () => {
  it("keyword variants cover lower, Title and UPPER and refuse empty keywords", () => {
    expect(keywordVariants("stitch")).toEqual(["stitch", "Stitch", "STITCH"]);
    expect(keywordVariants("StItCh")).toEqual(["stitch", "Stitch", "STITCH", "StItCh"]);
    expect(() => keywordVariants("  ")).toThrow(ProviderError);
  });
  it("idempotency UUIDs are stable and distinct per key", () => {
    expect(idempotencyUuid("a")).toBe(idempotencyUuid("a"));
    expect(idempotencyUuid("a")).not.toBe(idempotencyUuid("b"));
  });
});
