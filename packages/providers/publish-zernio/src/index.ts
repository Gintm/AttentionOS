import { stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  ProviderError,
  type AttentionOSConfig, type DmAutomation, type DmAutomationRequest, type Inbox, type InboxComment, type InboxMessage, type Logger,
  type MediaRef, type OwnAnalytics, type Platform, type PostMetricsSnapshot, type PublishRequest, type Publisher, type PublisherCapabilities,
  type SocialAccount, type WebhookCapable, type WebhookRequest, type WebhookRoute,
} from "@attentionos/core";
import { assertH264Aac, ffprobe, HttpClient, mimeFor, putFile, type FetchLike, type ProbeFn } from "@attentionos/provider-shared";
import {
  BASE_URL, PROVIDER, accountMetricsSchema, accountSchema, automationSchema, buildCommentAutomationBody, buildCreatePostBody, commentRef,
  describeError, errorBody, fromZernioPlatform, idempotencyUuid, isZernioId, joinRef, mapAccount, mapFollowerStats, mapPost, mapPostMetrics,
  postMetricsSchema, postSchema, retryAfterFromBody, splitRef, type ZernioAccountStat, type ZernioPublishResult,
} from "./mapping.ts";
import {
  EVENT_ID_HEADERS, WEBHOOK_SECRET_NAME, WebhookError, createWebhookHandler, header, normalizeEvent, verifyWebhook, webhookRoute, type WebhookHandler,
} from "./webhooks.ts";

export * from "./webhooks.ts";
export {
  BASE_URL, TO_ZERNIO, buildCommentAutomationBody, buildCreatePostBody, buildPlatformOptions, idempotencyUuid, joinRef, keywordVariants,
  mapAccount, mapFollowerStats, mapPost, mapPostMetrics, mapRetention, splitRef, type ZernioAccountStat, type ZernioPublishResult,
} from "./mapping.ts";
export type { ProbeFn, VideoProbe } from "@attentionos/provider-shared";

export const ZERNIO_SECRETS = {
  apiKey: "ZERNIO_API_KEY",
  webhookSecret: WEBHOOK_SECRET_NAME,
  /** Optional: limit this workspace to one Zernio profile (one brand), e.g. with a profile-scoped key. */
  profileId: "ZERNIO_PROFILE_ID",
} as const;

/** The account id own-sync passes before any accounts are synced: "whatever this key can see". */
const OWN_ACCOUNTS = "me";

/** Zernio's largest page. */
const PAGE_SIZE = 100;

/** Zernio's per-file limit for presigned uploads. Platform limits (e.g. Instagram 300 MB) still apply. */
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024;

export type ZernioCreateOptions = {
  secret(name: string): string | undefined;
  config: AttentionOSConfig;
  log: Logger;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  probe?: ProbeFn;
};

export type ZernioProvider = Publisher & Inbox & OwnAnalytics & Required<WebhookCapable> & {
  /** Zernio dedupes creates on the `Idempotency-Key` header for 24 h: resending after a crash is safe. */
  readonly supportsIdempotencyKeys: true;
  /** Core webhook contract: HMAC check over the raw body with ZERNIO_WEBHOOK_SECRET. */
  verifyWebhook(req: WebhookRequest): boolean;
  /** Core webhook contract: normalises the event and picks the job the worker queues (dedupe key = event id). */
  webhookJob(payload: unknown, req: WebhookRequest): WebhookRoute | null;
  /** Standalone handler (verify + normalise) for hosts other than the AttentionOS worker. */
  webhookHandler: WebhookHandler;
  /** Daily follower history for one account (GET /metrics/accounts; needs Zernio's analytics add-on). */
  listAccountStats(accountId: string, opts?: { since?: string }): Promise<ZernioAccountStat[]>;
};

const uploadResponse = z.looseObject({ id: z.string(), uploadUrl: z.string().url(), url: z.string().url() });
const conversationSchema = z.looseObject({
  id: z.string().nullish(),
  platformConversationId: z.string().nullish(),
  updatedTime: z.string().nullish(),
  participantId: z.string().nullish(),
  participantUsername: z.string().nullish(),
  participantName: z.string().nullish(),
});
const messageSchema = z.looseObject({
  id: z.string(),
  message: z.string().nullish(),
  direction: z.string().nullish(),
  createdAt: z.string().nullish(),
  platform: z.string().nullish(),
  senderId: z.string().nullish(),
  senderName: z.string().nullish(),
});
const commentSchema = z.looseObject({
  id: z.string(),
  message: z.string().nullish(),
  createdTime: z.string().nullish(),
  platform: z.string().nullish(),
  from: z.looseObject({ id: z.string().nullish(), username: z.string().nullish(), isOwner: z.boolean().nullish() }).nullish(),
});

export function create(opts: ZernioCreateOptions): ZernioProvider {
  const apiKey = opts.secret(ZERNIO_SECRETS.apiKey);
  const webhookSecret = opts.secret(ZERNIO_SECRETS.webhookSecret);
  const scopedProfileId = opts.secret(ZERNIO_SECRETS.profileId);
  const now = opts.now ?? (() => new Date());
  const probe = opts.probe ?? ffprobe;
  const http = new HttpClient({
    provider: PROVIDER,
    baseUrl: BASE_URL,
    headers: () => ({ authorization: `Bearer ${apiKey ?? ""}` }),
    log: opts.log,
    fetch: opts.fetch,
    sleep: opts.sleep,
    maxRetries: 4,
    describeError,
    retryAfterFromBody,
  });
  /** account id → profile id, filled by listAccounts (comment automations need the profile). */
  const accountProfiles = new Map<string, string>();

  const requireKey = () => {
    if (!apiKey) throw new ProviderError(PROVIDER, "auth", `add ${ZERNIO_SECRETS.apiKey} to your .env (Zernio dashboard → API keys)`);
  };

  /** Follows the cursor until `max` rows or the end. A page can be short, or empty, while more follow. */
  async function listRows<S extends z.ZodType>(path: string, query: Record<string, string | undefined>, row: S, max = Infinity): Promise<z.output<S>[]> {
    const page = z.looseObject({ data: z.array(row), pagination: z.looseObject({ nextCursor: z.string().nullish(), hasMore: z.boolean() }) });
    const limit = Math.min(max, PAGE_SIZE);
    const rows: z.output<S>[] = [];
    let cursor: string | undefined;
    do {
      const res = await http.request("GET", path, { query: { ...query, limit, cursor }, schema: page });
      rows.push(...res.data);
      cursor = res.pagination.hasMore ? res.pagination.nextCursor ?? undefined : undefined;
    } while (cursor && rows.length < max);
    return rows.slice(0, max);
  }

  async function rawAccounts() {
    requireKey();
    const accounts = await listRows("/accounts", { profileId: scopedProfileId }, accountSchema);
    for (const a of accounts) if (a.profileId) accountProfiles.set(a.id, a.profileId);
    return accounts;
  }

  async function profileFor(accountId: string): Promise<string> {
    if (scopedProfileId) return scopedProfileId;
    if (!accountProfiles.has(accountId)) await rawAccounts();
    const pid = accountProfiles.get(accountId);
    if (!pid) throw new ProviderError(PROVIDER, "not_found", "that account isn't connected in Zernio (or belongs to another profile)");
    return pid;
  }

  /**
   * With `retryKey`, uploading the same file again gets the same URL: a post sent again after a crash keeps the same
   * body, so Zernio recognises the retry.
   */
  async function upload(media: MediaRef, retryKey?: string): Promise<{ url: string }> {
    requireKey();
    if (media.url && !media.localPath) {
      if (!/^https:\/\//.test(media.url)) throw new ProviderError(PROVIDER, "invalid_request", "media URLs must be public https:// links that return the file itself");
      return { url: media.url };
    }
    if (!media.localPath) throw new ProviderError(PROVIDER, "invalid_request", "media needs a local file or a URL");
    await assertH264Aac(PROVIDER, media.localPath, probe);
    const filename = media.localPath.split(/[\\/]/).pop()!;
    const contentType = mimeFor(media.localPath, media.mimeType);
    // Zernio rejects application/octet-stream.
    if (contentType === "application/octet-stream") throw new ProviderError(PROVIDER, "invalid_request", `can't tell what kind of file ${filename} is; use .mp4, .mov, .jpg or .png`);
    const localPath = media.localPath;
    const { size, mtimeMs } = await stat(localPath);
    if (size > MAX_UPLOAD_BYTES) throw new ProviderError(PROVIDER, "invalid_request", `${filename} is larger than Zernio's 5 GB limit`);
    const start = (key: string) => http.request("POST", "/media/uploads", { body: { filename, contentType, size }, headers: { "idempotency-key": key }, schema: uploadResponse });
    const complete = (id: string) => http.request("POST", `/media/uploads/${encodeURIComponent(id)}/complete`);
    const send = async (to: z.output<typeof uploadResponse>) => {
      await putFile({ provider: PROVIDER, uploadUrl: to.uploadUrl, localPath, contentType, fetch: opts.fetch });
      await complete(to.id);
      return { url: to.url };
    };
    if (!retryKey) return send(await start(randomUUID()));
    const repeatable = await start(idempotencyUuid(`${retryKey}:${filename}:${size}:${mtimeMs}`));
    try {
      return await send(repeatable);
    } catch (err) {
      if (!(err instanceof ProviderError && err.details?.status)) throw err;
      // Zernio repeats the same answer for a day, but the upload link in it only works for an hour. On a late retry the
      // file is usually there already; if not, start again with a new link.
      const stored = await complete(repeatable.id).then(() => true, () => false);
      return stored ? { url: repeatable.url } : send(await start(randomUUID()));
    }
  }

  const fetchPost = (id: string) => http.request("GET", `/posts/${encodeURIComponent(id)}`, { schema: postSchema });

  /** Resolves a post reference to `{ accountId, postRef }` for the comments endpoints. */
  async function commentTarget(providerPostId: string): Promise<{ accountId: string; postRef: string }> {
    if (providerPostId.includes(":")) {
      const [accountId, postRef] = splitRef(providerPostId, 2);
      return { accountId, postRef };
    }
    if (!isZernioId(providerPostId)) throw new ProviderError(PROVIDER, "not_found", "that post wasn't published through Zernio; pass a Zernio post id or <accountId>:<platformPostId>");
    const entry = (await fetchPost(providerPostId)).platforms[0];
    if (!entry?.accountId) throw new ProviderError(PROVIDER, "not_found", "couldn't find which account published that post");
    return { accountId: entry.accountId, postRef: entry.platformPostId ?? providerPostId };
  }

  /** Comments stored from older webhooks name the post by its Zernio id; a reply needs the platform's id. */
  async function replyTarget(commentId: string): Promise<string> {
    const [accountId, postRef, comment] = splitRef(commentId, 3);
    if (!isZernioId(postRef)) return commentId;
    const post = await fetchPost(postRef);
    const platformPostId = post.platforms.find((p) => p.accountId === accountId)?.platformPostId;
    if (!platformPostId) throw new ProviderError(PROVIDER, "not_found", "that comment's post isn't live on the platform");
    return commentRef(accountId, platformPostId, comment);
  }

  const provider: ZernioProvider = {
    id: PROVIDER,
    supportsIdempotencyKeys: true,

    async health() {
      if (!apiKey) return { ok: false, detail: "No Zernio API key", fix: `Create an API key in the Zernio dashboard and add it as ${ZERNIO_SECRETS.apiKey} in your .env (the first 2 accounts are free)` };
      try {
        const accounts = (await rawAccounts()).map(mapAccount).filter((a): a is SocialAccount => Boolean(a));
        const broken = accounts.filter((a) => a.status !== "connected");
        if (accounts.length === 0) return { ok: false, detail: "Zernio works, but no social accounts are connected", fix: "Connect your accounts in the Zernio dashboard" };
        if (broken.length) return { ok: false, detail: `${broken.map((a) => `${a.platform} @${a.handle}`).join(", ")} need reconnecting`, fix: "Reconnect them in the Zernio dashboard" };
        const hooks = webhookSecret ? "" : ` (no ${ZERNIO_SECRETS.webhookSecret}: post updates arrive by polling only)`;
        return { ok: true, detail: `Connected to Zernio with ${accounts.length} account${accounts.length === 1 ? "" : "s"}${hooks}` };
      } catch (err) {
        return { ok: false, detail: err instanceof Error ? err.message : String(err), fix: "Check ZERNIO_API_KEY" };
      }
    },

    capabilities(): PublisherCapabilities {
      return {
        platforms: ["instagram", "tiktok", "youtube", "facebook", "linkedin", "x", "threads"],
        scheduling: true,
        instagramTrialReels: true,
        instagramCollaborators: true,
        // Documented for feed posts and carousels; Reels support is ambiguous in the docs (see docs/providers/zernio.md).
        firstComment: true,
        maxVideoBytes: MAX_UPLOAD_BYTES,
      };
    },

    async listAccounts() {
      return (await rawAccounts()).map(mapAccount).filter((a): a is SocialAccount => Boolean(a));
    },

    uploadMedia: (media) => upload(media),

    async publish(req: PublishRequest): Promise<ZernioPublishResult> {
      requireKey();
      const media = [];
      for (const [i, m] of req.media.entries()) {
        const { url } = await upload(m, `media:${req.idempotencyKey}:${i}`);
        media.push({ url, kind: m.kind, ...(m.mimeType ? { mimeType: m.mimeType } : {}) });
      }
      const body = buildCreatePostBody(req, media);
      try {
        const post = await http.request("POST", "/posts", {
          body,
          headers: { "idempotency-key": idempotencyUuid(req.idempotencyKey) },
          schema: postSchema,
        });
        const result = mapPost(post, req.platform);
        // "Publish now" is accepted first and goes out a moment later.
        return !req.scheduledAt && result.status === "scheduled" ? { ...result, status: "publishing" } : result;
      } catch (err) {
        // Same content to the same account within 24 h: Zernio answers 409 with the existing post. Treat as done.
        if (err instanceof ProviderError && err.details?.status === 409) {
          const parsed = errorBody.safeParse(err.details?.raw);
          const existing = parsed.success ? parsed.data.error.details?.existingPostId : undefined;
          if (existing) return provider.getPost(existing);
        }
        // An earlier try reached Zernio with a slightly different body (for example before its slot passed).
        if (err instanceof ProviderError && err.details?.vendorCode === "idempotency_key_reused") {
          const [sent] = await listRows("/posts", { externalId: req.idempotencyKey, sort: "created-desc" }, postSchema, 1);
          if (sent) return mapPost(sent, req.platform);
          throw new ProviderError(PROVIDER, "conflict", "Zernio already got this post once. Check your Zernio calendar before you schedule it again");
        }
        throw err;
      }
    },

    async getPost(providerPostId: string) {
      requireKey();
      return mapPost(await fetchPost(providerPostId));
    },

    async cancel(providerPostId: string) {
      requireKey();
      // Works for any status except published (it only removes Zernio's record, never the live post).
      await http.request("DELETE", `/posts/${encodeURIComponent(providerPostId)}`);
    },

    // --- Inbox -------------------------------------------------------------------------------------------------

    async createDmAutomation(req: DmAutomationRequest): Promise<DmAutomation> {
      requireKey();
      const profileId = await profileFor(req.accountId);
      const body = buildCommentAutomationBody(req, profileId);
      // A new key per call: retries of this call are safe, and turning a keyword off and on again still creates a new one.
      const a = await http.request("POST", "/automations", { body, headers: { "idempotency-key": randomUUID() }, schema: automationSchema });
      return { id: a.id, keyword: req.keyword, providerPostId: req.providerPostId, active: a.status === "active" };
    },

    async listDmAutomations(accountId: string) {
      requireKey();
      const rows = await listRows("/automations", { kind: "comment", accountId }, automationSchema);
      return rows.map((a) => ({
        id: a.id,
        keyword: a.trigger?.filter?.right?.keywords?.[0] ?? "",
        providerPostId: a.trigger?.postId ?? a.trigger?.platformPostId ?? null,
        active: a.status === "active",
      }));
    },

    async deleteDmAutomation(id: string) {
      requireKey();
      await http.request("DELETE", `/automations/${encodeURIComponent(id)}`);
    },

    async listConversations(accountId: string, o = {}) {
      requireKey();
      const rows = await listRows("/conversations", { accountId, sort: "last-message-desc" }, conversationSchema, o.limit ?? 50);
      return rows
        .map((c) => ({
          // The platform's id: triage already has conversations stored under it.
          id: joinRef(accountId, c.platformConversationId ?? c.id ?? ""),
          lastMessageAt: c.updatedTime ?? new Date(0).toISOString(),
          participant: c.participantUsername ?? c.participantName ?? c.participantId ?? "unknown",
        }))
        .filter((c) => !c.id.endsWith(":") && (!o.since || c.lastMessageAt >= o.since));
    },

    async listMessages(conversationId: string, o = {}) {
      requireKey();
      const [accountId, conv] = splitRef(conversationId, 2);
      const rows = await listRows(`/conversations/${encodeURIComponent(conv)}/messages`, { accountId, sort: "sent-desc" }, messageSchema, o.limit ?? 50);
      return rows
        .map((m): InboxMessage => ({
          id: m.id,
          conversationId,
          platform: fromZernioPlatform(m.platform) ?? "instagram",
          from: { id: m.senderId ?? "unknown", ...(m.senderName ? { name: m.senderName } : {}) },
          text: m.message ?? "",
          at: m.createdAt ?? new Date(0).toISOString(),
          direction: m.direction === "outgoing" ? "out" : "in",
        }))
        .filter((m) => !o.since || m.at >= o.since);
    },

    async listComments(providerPostId: string, o = {}) {
      requireKey();
      const { accountId, postRef } = await commentTarget(providerPostId);
      const rows = await listRows("/comments", { accountId, postId: postRef }, commentSchema, o.limit ?? 50);
      return rows
        .filter((c) => !c.from?.isOwner)
        .map((c): InboxComment => ({
          // Already `<accountId>:<platformPostId>:<commentId>`.
          id: c.id,
          providerPostId: postRef,
          platform: fromZernioPlatform(c.platform) ?? "instagram",
          from: { id: c.from?.id ?? "unknown", ...(c.from?.username ? { handle: c.from.username } : {}) },
          text: c.message ?? "",
          at: c.createdTime ?? new Date(0).toISOString(),
        }))
        .filter((c) => !o.since || c.at >= o.since);
    },

    async sendMessage(conversationId: string, text: string) {
      requireKey();
      const [accountId, conv] = splitRef(conversationId, 2);
      const key = idempotencyUuid(`dm:${conversationId}:${createHash("sha256").update(text).digest("hex")}`);
      const res = await http.request("POST", "/messages", {
        body: { conversationId: conv, accountId, message: text },
        headers: { "idempotency-key": key },
        schema: z.looseObject({ messageId: z.string().nullish() }),
      });
      return { id: res.messageId ?? "sent" };
    },

    async replyToComment(commentId: string, text: string) {
      requireKey();
      const target = await replyTarget(commentId);
      const key = idempotencyUuid(`reply:${commentId}:${createHash("sha256").update(text).digest("hex")}`);
      const res = await http.request("POST", `/comments/${encodeURIComponent(target)}/replies`, {
        body: { text },
        headers: { "idempotency-key": key },
        schema: z.looseObject({ id: z.string().nullish() }),
      });
      return { id: res.id ?? "sent" };
    },

    // --- Analytics ---------------------------------------------------------------------------------------------

    async listPostMetrics(accountId: string, o = {}): Promise<PostMetricsSnapshot[]> {
      requireKey();
      // "me" (no accounts synced into AttentionOS yet) reads every account the key can see, within ZERNIO_PROFILE_ID if set.
      const scope = accountId === OWN_ACCOUNTS ? { profileId: scopedProfileId } : { accountId };
      const rows = await listRows("/metrics/posts", {
        ...scope,
        syncStatus: "synced",
        sort: "published-desc",
        include: "post,retentionCurve",
        fromDate: o.since?.slice(0, 10),
      }, postMetricsSchema, Math.min(o.limit ?? 50, PAGE_SIZE));
      const capturedAt = now().toISOString();
      return rows.map((row) => mapPostMetrics(row, capturedAt)).filter((s): s is PostMetricsSnapshot => Boolean(s));
    },

    async listAccountStats(accountId: string, o = {}): Promise<ZernioAccountStat[]> {
      requireKey();
      const rows = await listRows("/metrics/accounts", { accountId, metrics: "followers", granularity: "day", fromDate: o.since?.slice(0, 10) }, accountMetricsSchema);
      return mapFollowerStats(rows, now().toISOString());
    },

    verifyWebhook: (req) => verifyWebhook(req.headers, req.body, webhookSecret ?? ""),
    webhookJob(payload, req) {
      try {
        return webhookRoute(normalizeEvent(payload, header(req.headers, EVENT_ID_HEADERS)));
      } catch (err) {
        if (err instanceof WebhookError) {
          opts.log.warn("zernio: ignored a webhook it couldn't read", { error: err.message });
          return null;
        }
        throw err;
      }
    },
    webhookHandler: createWebhookHandler(webhookSecret),
  };
  return provider;
}
