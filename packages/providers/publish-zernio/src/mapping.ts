import { createHash } from "node:crypto";
import { z } from "zod";
import {
  ProviderError, type DmAutomationRequest, type Platform, type PostMetricsSnapshot, type ProviderErrorCode, type PublishRequest,
  type PublishResult, type SocialAccount,
} from "@attentionos/core";

/**
 * Pure request/response mapping for the Zernio REST API v2 (https://docs.zernio.com, OpenAPI at
 * https://zernio.com/openapi-v2.json). Field names follow the spec; see docs/providers/zernio.md for the open questions.
 */

export const PROVIDER = "zernio";
export const BASE_URL = "https://api.zernio.com/v2";

/** Zernio calls X "twitter". Zernio supports more platforms than AttentionOS; the rest are skipped. */
export const TO_ZERNIO: Record<Platform, string> = {
  instagram: "instagram", tiktok: "tiktok", youtube: "youtube", facebook: "facebook", linkedin: "linkedin", x: "twitter", threads: "threads",
};
export function fromZernioPlatform(p: string | null | undefined): Platform | undefined {
  if (!p) return undefined;
  const entry = Object.entries(TO_ZERNIO).find(([, v]) => v === p);
  return entry?.[0] as Platform | undefined;
}

/** Zernio ids are 24-char hex (Mongo ObjectIds); native platform ids are not. */
export const isZernioId = (id: string) => /^[a-f0-9]{24}$/i.test(id);

/**
 * Inbox ids that need an account to be addressed are encoded as `<accountId>:<id>` (Zernio's message and comment
 * endpoints require `accountId`, the provider contract passes one opaque id).
 */
export function joinRef(...parts: string[]): string {
  return parts.join(":");
}
export function splitRef(ref: string, n: 2): [string, string];
export function splitRef(ref: string, n: 3): [string, string, string];
export function splitRef(ref: string, n: number): string[] {
  const parts = ref.split(":");
  if (parts.length < n || parts.some((p) => p.length === 0)) {
    throw new ProviderError(PROVIDER, "invalid_request", `expected an id from this adapter (got "${ref}")`);
  }
  // The last part may itself contain ':' (defensive): re-join the tail.
  return [...parts.slice(0, n - 1), parts.slice(n - 1).join(":")];
}

/** One of Zernio's own comment ids: three parts, each URL-encoded because native ids may contain ':'. */
export function commentRef(accountId: string, platformPostId: string, platformCommentId: string): string {
  return joinRef(...[accountId, platformPostId, platformCommentId].map(encodeURIComponent));
}

/** Zernio wants a UUID-shaped Idempotency-Key (≤255 chars). Derive a stable one from our key. */
export function idempotencyUuid(key: string): string {
  const h = createHash("sha256").update(key).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16)}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}

// --- Accounts -------------------------------------------------------------------------------------------------

export const accountSchema = z.looseObject({
  id: z.string(),
  platform: z.string(),
  profileId: z.string().nullish(),
  username: z.string().nullish(),
  displayName: z.string().nullish(),
  isActive: z.boolean().nullish(),
  needsReconnection: z.boolean().nullish(),
  isEnabled: z.boolean().nullish(),
});

export function mapAccount(a: z.output<typeof accountSchema>): SocialAccount | undefined {
  const platform = fromZernioPlatform(a.platform);
  if (!platform) return undefined;
  const status: SocialAccount["status"] = a.needsReconnection ? "expired" : a.isActive === false || a.isEnabled === false ? "error" : "connected";
  return {
    providerAccountId: a.id,
    platform,
    handle: (a.username ?? a.displayName ?? a.id).replace(/^@/, ""),
    ...(a.displayName ? { displayName: a.displayName } : {}),
    status,
  };
}

// --- Posts ----------------------------------------------------------------------------------------------------

const TIKTOK_PRIVACY = { public: "PUBLIC_TO_EVERYONE", friends: "MUTUAL_FOLLOW_FRIENDS", private: "SELF_ONLY" } as const;

function compactObj<T extends Record<string, unknown>>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

/**
 * Per-platform settings (`platformOptions`). TikTok's `contentPreviewConfirmed` and `expressConsentGiven` are its
 * posting-consent flags: AttentionOS only sets them because a human reviewed the post (approval queue or the autonomy
 * level they chose). Business-app TikTok connections only accept public videos.
 */
export function buildPlatformOptions(req: PublishRequest): Record<string, unknown> | undefined {
  const o = req.options ?? {};
  const isVideo = req.media.some((m) => m.kind === "video");
  let data: Record<string, unknown> = {};
  switch (req.platform) {
    case "instagram": {
      const ig = o.instagram ?? {};
      const trial = ig.trialReel === true;
      data = compactObj({
        // A single video becomes a Reel automatically. Trial reels never go to the main grid.
        shareToFeed: isVideo ? (trial ? false : ig.shareToFeed ?? true) : undefined,
        collaborators: ig.collaborators?.length ? ig.collaborators.map((c) => c.replace(/^@/, "")) : undefined,
        // MANUAL unless the owner turned on automatic graduation (Zernio: "MANUAL" | "SS_PERFORMANCE").
        trialParams: trial ? { graduationStrategy: ig.trialGraduation === "SS_PERFORMANCE" ? "SS_PERFORMANCE" : "MANUAL" } : undefined,
        thumbnailUrl: ig.coverUrl,
        firstComment: ig.firstComment,
      });
      break;
    }
    case "tiktok": {
      const tt = o.tiktok ?? {};
      data = compactObj({
        privacyLevel: TIKTOK_PRIVACY[tt.privacy ?? "public"],
        allowComment: tt.allowComments ?? true,
        allowDuet: isVideo ? tt.allowDuet ?? true : undefined,
        allowStitch: isVideo ? tt.allowStitch ?? true : undefined,
        videoMadeWithAi: tt.aiGenerated ?? false,
        contentPreviewConfirmed: true,
        expressConsentGiven: true,
      });
      break;
    }
    case "youtube": {
      const yt = o.youtube ?? {};
      data = compactObj({ title: yt.title, visibility: yt.privacy ?? "public", madeForKids: yt.madeForKids ?? false });
      break;
    }
    case "facebook":
      data = compactObj({ contentType: isVideo ? "reel" : undefined, pageId: o.facebook?.pageId });
      break;
    case "x":
      data = compactObj({ replySettings: o.x?.replySettings });
      break;
    default:
      data = {};
  }
  return Object.keys(data).length ? data : undefined;
}

/** POST /v2/posts body. `scheduledFor` is always sent as UTC ISO-8601 with a Z, so `timezone` doesn't matter. */
export function buildCreatePostBody(req: PublishRequest, mediaUrls: { url: string; kind: "video" | "image"; mimeType?: string }[]): Record<string, unknown> {
  const body: Record<string, unknown> = {
    content: req.caption,
    mediaItems: mediaUrls.map((m) => compactObj({ type: m.kind, url: m.url, mimeType: m.mimeType })),
    platforms: [compactObj({ platform: TO_ZERNIO[req.platform], accountId: req.accountId, platformOptions: buildPlatformOptions(req) })],
    // Echoed back in webhooks, so events can be matched to our post without a lookup.
    metadata: { attentionosKey: req.idempotencyKey },
    // Our own id for the post, to find it again when the answer to this request was lost.
    externalId: req.idempotencyKey,
  };
  if (req.scheduledAt) body.scheduledFor = new Date(req.scheduledAt).toISOString();
  else body.publishNow = true;
  return body;
}

const platformEntrySchema = z.looseObject({
  platform: z.string().nullish(),
  accountId: z.string().nullish(),
  status: z.string().nullish(),
  platformPostId: z.string().nullish(),
  platformPostUrl: z.string().nullish(),
  error: z.looseObject({ message: z.string().nullish(), category: z.string().nullish() }).nullish(),
});
export const postSchema = z.looseObject({
  id: z.string(),
  status: z.string().nullish(),
  scheduledFor: z.string().nullish(),
  platforms: z.array(platformEntrySchema).default([]),
});

export type ZernioPublishResult = PublishResult & { error?: string; errorCategory?: string };

/** Collapses Zernio's post + per-platform status into one result for the (single) platform we posted to. */
export function mapPost(post: z.output<typeof postSchema>, platform?: Platform): ZernioPublishResult {
  const entry = post.platforms.find((p) => !platform || p.platform === TO_ZERNIO[platform]) ?? post.platforms[0];
  const entryStatus = entry?.status ?? undefined;
  let status: PublishResult["status"];
  if (post.status === "failed" || entryStatus === "failed" || post.status === "cancelled") status = "failed";
  else if (post.status === "published" || entryStatus === "published") status = "published";
  else if (post.status === "scheduled" || post.status === "draft") status = "scheduled";
  else status = "publishing"; // publishing, partial (with our entry still pending), processing, uploading
  return compactObj({
    providerPostId: post.id,
    status,
    url: entry?.platformPostUrl ?? undefined,
    platformPostId: entry?.platformPostId ?? undefined,
    scheduledAt: post.scheduledFor ?? undefined,
    error: status === "failed" ? entry?.error?.message ?? (post.status === "cancelled" ? "cancelled" : undefined) ?? undefined : undefined,
    errorCategory: entry?.error?.category ?? undefined,
  }) as ZernioPublishResult;
}

// --- Comment-to-DM --------------------------------------------------------------------------------------------

/** lower, Title and UPPER (Zernio doesn't document keyword case-sensitivity; variants make it moot). */
export function keywordVariants(keyword: string): string[] {
  const k = keyword.trim();
  if (!k) throw new ProviderError(PROVIDER, "invalid_request", "an empty keyword would fire on every comment");
  const lower = k.toLowerCase();
  return [...new Set([lower, lower.charAt(0).toUpperCase() + lower.slice(1), lower.toUpperCase(), k])];
}

export const DEFAULT_FOLLOW_GATE = {
  message: "Follow the account first, then tap the button below and I'll send it over.",
  buttonLabel: "I'm following",
  notFollowingMessage: "It looks like you're not following yet. Follow, then tap the button again.",
};

const NOT_FOLLOWING = [{ id: "not_following", variable: "contact.isFollower", operator: "not_equals", value: "true" }];

/**
 * The follow gate. Followers get the DM at once; when Instagram hasn't said whether someone follows, they get the gate
 * message, and known non-followers get the "not following yet" one. A tap on either button checks again.
 */
function followGateSteps(gateText: string | undefined) {
  const { message, buttonLabel, notFollowingMessage } = DEFAULT_FOLLOW_GATE;
  const notFollowing = { via: "trigger", text: notFollowingMessage, confirmLabel: buttonLabel };
  return {
    nodes: [
      { id: "audience", type: "condition", config: { rules: NOT_FOLLOWING } },
      { id: "gate", type: "messages.send", config: { via: "trigger", unlock: "follow", text: gateText || message, confirmLabel: buttonLabel } },
      { id: "decline", type: "messages.send", config: notFollowing },
      { id: "gate_wait", type: "wait_for_event", config: { event: "button_tap" } },
      { id: "gate_check", type: "condition", config: { rules: NOT_FOLLOWING, fresh: true } },
      { id: "nudge", type: "messages.send", config: notFollowing },
    ],
    edges: [
      { source: "audience", target: "dm", sourceHandle: "default" },
      { source: "audience", target: "gate", sourceHandle: "unknown" },
      { source: "audience", target: "decline", sourceHandle: "not_following" },
      { source: "gate", target: "gate_wait", sourceHandle: "sent" },
      { source: "decline", target: "gate_wait", sourceHandle: "sent" },
      { source: "gate_wait", target: "gate_check", sourceHandle: "tapped" },
      { source: "gate_check", target: "dm", sourceHandle: "default" },
      { source: "gate_check", target: "dm", sourceHandle: "unknown" },
      { source: "gate_check", target: "nudge", sourceHandle: "not_following" },
      { source: "nudge", target: "gate_wait" },
    ],
  };
}

export function buildCommentAutomationBody(req: DmAutomationRequest, profileId: string): Record<string, unknown> {
  if ([...req.dmText].length > 640 && (req.buttons?.length ?? 0) > 0) throw new ProviderError(PROVIDER, "invalid_request", "with buttons, the DM text must be 640 characters or less");
  if ((req.buttons?.length ?? 0) > 3) throw new ProviderError(PROVIDER, "invalid_request", "at most 3 buttons");
  for (const b of req.buttons ?? []) if ([...b.label].length > 20) throw new ProviderError(PROVIDER, "invalid_request", `button label "${b.label}" is over 20 characters`);
  if (req.requireFollow && req.platform !== "instagram") throw new ProviderError(PROVIDER, "invalid_request", "a follow gate only works on Instagram");
  if (req.providerPostId === null) {
    throw new ProviderError(PROVIDER, "invalid_request", "keyword automations must be scoped to one post so the keyword can't fire on other posts");
  }
  const scope = isZernioId(req.providerPostId) ? { postId: req.providerPostId } : { platformPostId: req.providerPostId };
  const gate = req.requireFollow ? followGateSteps(req.followGateText) : { nodes: [], edges: [] };
  const buttons = req.buttons?.length ? req.buttons.map((b) => ({ type: "url", title: b.label, url: b.url })) : undefined;
  return {
    name: `keyword: ${req.keyword}`.slice(0, 100),
    status: "active",
    trigger: {
      type: "comment.keyword",
      profileId,
      accountId: req.accountId,
      ...scope,
      filter: {
        left: { var: "comment.text" },
        op: "matches_text",
        // "contains" fires inside other words ("app" fires on "happy"); "word" needs the whole word.
        right: { keywords: keywordVariants(req.keyword), mode: req.matchMode === "exact_word" ? "word" : "contains" },
      },
      entry: [req.requireFollow ? "audience" : "dm"],
    },
    // Zernio's comment-to-DM steps have fixed ids, one per role.
    graph: {
      nodes: [
        ...gate.nodes,
        { id: "dm", type: "messages.send", config: compactObj({ via: "trigger", text: req.dmText, buttons }) },
        ...(req.replyComment ? [{ id: "reply", type: "comments.reply", config: { text: req.replyComment, publicReplyPolicy: "after_dm", secondsAfterTrigger: 0 } }] : []),
      ],
      edges: [...gate.edges, ...(req.replyComment ? [{ source: "dm", target: "reply", sourceHandle: "sent" }] : [])],
    },
    limits: { repeat: { mode: "once" } },
  };
}

export const automationSchema = z.looseObject({
  id: z.string(),
  status: z.string().nullish(),
  trigger: z.looseObject({
    platformPostId: z.string().nullish(),
    postId: z.string().nullish(),
    filter: z.looseObject({ right: z.looseObject({ keywords: z.array(z.string()).nullish() }).nullish() }).nullish(),
  }).nullish(),
});

// --- Analytics ------------------------------------------------------------------------------------------------

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

const fromPercent = (v: number): number => Math.round(v * 100) / 10_000;

/** Zernio's retention curve: second of the video → share still watching (0–1 or percent, depending on the platform). */
export function mapRetention(curve: Record<string, unknown> | null | undefined): { t: number; pct: number }[] | undefined {
  const pts = Object.entries(curve ?? {})
    .map(([t, share]) => ({ t: Number(t), pct: num(share) }))
    .filter((p): p is { t: number; pct: number } => Number.isFinite(p.t) && p.pct !== undefined)
    .sort((x, y) => x.t - y.t);
  if (pts.length < 2) return undefined;
  const scale = pts.some((p) => p.pct > 1.5) ? 1 : 100;
  return pts.map((p) => ({ t: p.t, pct: Math.max(0, Math.min(100, Math.round(p.pct * scale * 10) / 10)) }));
}

/** One row of `GET /metrics/posts`: one published post on one platform. A metric is null when the platform doesn't report it. */
export const postMetricsSchema = z.looseObject({
  postId: z.string().nullish(),
  platform: z.string().nullish(),
  platformPostId: z.string().nullish(),
  platformPostUrl: z.string().nullish(),
  publishedAt: z.string().nullish(),
  metrics: z.record(z.string(), z.number().nullish()).default({}),
  breakdowns: z.looseObject({ retentionCurve: z.record(z.string(), z.unknown()).nullish() }).nullish(),
  post: z.looseObject({ content: z.string().nullish(), videoDurationSeconds: z.number().nullish() }).nullish(),
});

/**
 * A metrics row → a snapshot. Watch time arrives in ms and skip rate in percent. Clicks, impressions, reposts and any
 * retention curve go to `raw.aos` (the shape the CSV import uses too).
 */
export function mapPostMetrics(row: z.output<typeof postMetricsSchema>, capturedAt: string): PostMetricsSnapshot | undefined {
  const platform = fromZernioPlatform(row.platform);
  if (!platform || !row.platformPostId) return undefined;
  const m = row.metrics;
  const skipRate = num(m.skipRate);
  const completionRate = num(m.completionRate);
  const aos = compactObj({
    // TikTok reports website clicks apart; the other platforms only have `clicks`.
    clicks: num(m.clicks) ?? num(m.websiteClicks),
    impressions: num(m.impressions),
    reposts: num(m.reposts),
    retention: mapRetention(row.breakdowns?.retentionCurve),
  });
  return compactObj({
    platformPostId: row.platformPostId,
    providerPostId: row.postId ?? undefined,
    platform,
    capturedAt,
    url: row.platformPostUrl ?? undefined,
    publishedAt: row.publishedAt ?? undefined,
    caption: row.post?.content || undefined,
    durationS: num(row.post?.videoDurationSeconds),
    views: num(m.views),
    reach: num(m.reach),
    likes: num(m.likes),
    comments: num(m.comments),
    shares: num(m.shares),
    saves: num(m.saves),
    follows: num(m.follows),
    profileVisits: num(m.profileViews),
    // 0 means "not a video": no one watches a Reel for exactly 0 ms on average.
    avgWatchTimeS: m.averageWatchTime ? m.averageWatchTime / 1000 : undefined,
    skipRate: skipRate === undefined ? undefined : fromPercent(skipRate),
    // Zernio's reference says percent, but TikTok's own 0–1 share arrives as it is. Read both.
    completionRate: completionRate !== undefined && completionRate > 1 ? fromPercent(completionRate) : completionRate,
    raw: Object.keys(aos).length ? { ...m, aos } : m,
  }) as PostMetricsSnapshot;
}

/** One day of an account's follower history (from GET /metrics/accounts). */
export type ZernioAccountStat = { day: string; platform?: Platform; followers?: number; capturedAt: string };

export const accountMetricsSchema = z.looseObject({
  date: z.string().nullish(),
  platform: z.string().nullish(),
  metrics: z.looseObject({ followers: z.number().nullish() }).nullish(),
});

export function mapFollowerStats(rows: z.output<typeof accountMetricsSchema>[], capturedAt: string): ZernioAccountStat[] {
  const out: ZernioAccountStat[] = [];
  for (const r of rows) {
    const day = r.date?.slice(0, 10);
    const followers = num(r.metrics?.followers);
    const platform = fromZernioPlatform(r.platform);
    if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day) || followers === undefined) continue;
    out.push({ day, followers, capturedAt, ...(platform ? { platform } : {}) });
  }
  return out.sort((x, y) => x.day.localeCompare(y.day));
}

// --- Errors ---------------------------------------------------------------------------------------------------

/** `{ error: { code, type, message, param, details, requestId, ... } }`. Branch on type/code, never on the message. */
export const errorBody = z.looseObject({
  error: z.looseObject({
    code: z.string().optional(),
    type: z.string().optional(),
    message: z.string().optional(),
    details: z.looseObject({ retryAfterSeconds: z.number().optional(), existingPostId: z.string().optional() }).nullish(),
  }),
});

const TYPE_TO_CODE: Record<string, ProviderErrorCode> = {
  authentication_error: "auth",
  permission_error: "auth",
  not_found: "not_found",
  rate_limit_error: "rate_limited",
  invalid_request_error: "invalid_request",
  platform_error: "upstream",
  api_error: "upstream",
};

export function describeError(status: number, body: unknown): { code?: ProviderErrorCode; message?: string; vendorCode?: string } {
  const parsed = errorBody.safeParse(body);
  if (!parsed.success) return {};
  const { type, code, message } = parsed.data.error;
  if (code === "not_thread_owner") {
    return { code: "conflict", vendorCode: code, message: "Another app controls this Instagram conversation (Meta thread control), so Zernio can't reply. Hand the conversation to Zernio or reply from that app." };
  }
  if (code === "message_allowance_exceeded") {
    return { code: "budget_exceeded", vendorCode: code, message: "Zernio's free DM allowance for this month is used up; add a card in Zernio to keep sending." };
  }
  if (code === "insufficient_permissions") {
    return { code: "auth", vendorCode: code, message: "This Zernio API key isn't allowed to do that (restricted key). Create a key with the right access." };
  }
  if (code === "idempotency_conflict") return { code: "upstream", vendorCode: code, message: "The same request is still being processed; try again shortly." };
  return {
    ...(type && TYPE_TO_CODE[type] ? { code: TYPE_TO_CODE[type] } : {}),
    ...(code ? { vendorCode: code } : {}),
    ...(message ? { message: `Zernio: ${message}` } : {}),
  };
}

export function retryAfterFromBody(body: unknown): number | undefined {
  const parsed = errorBody.safeParse(body);
  const s = parsed.success ? parsed.data.error.details?.retryAfterSeconds : undefined;
  return s !== undefined ? s * 1000 : undefined;
}
