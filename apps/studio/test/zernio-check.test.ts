import { afterEach, expect, it, vi } from "vitest";
import { checkConnection } from "../src/server/onboarding.ts";
import type { StudioWorkspace } from "../src/server/workspace.ts";

vi.mock("server-only", () => ({}));

const ws = { root: "/nonexistent" } as StudioWorkspace;

function answer(...pages: { status?: number; body: unknown }[]) {
  const urls: URL[] = [];
  vi.stubEnv("ZERNIO_API_KEY", "sk_demo");
  vi.stubEnv("ZERNIO_PROFILE_ID", "6a0f1c2d3e4f5a6b7c8d9e00");
  vi.stubGlobal("fetch", async (url: string) => {
    const page = pages[urls.push(new URL(url)) - 1]!;
    return new Response(JSON.stringify(page.body), { status: page.status ?? 200 });
  });
  return urls;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("reads every page of Zernio accounts and says which ones need reconnecting", async () => {
  const urls = answer(
    { body: { data: [{ id: "a1", platform: "instagram", username: "@demo_studio", isActive: true, isEnabled: true, needsReconnection: false }], pagination: { hasMore: true, nextCursor: "c1" } } },
    { body: { data: [{ id: "a2", platform: "twitter", username: "demo_studio", needsReconnection: true }, { id: "a3", platform: "tiktok", username: "demo_studio", isEnabled: false }], pagination: { hasMore: false, nextCursor: null } } },
  );
  const result = await checkConnection("zernio", ws);
  expect(result).toMatchObject({
    accounts: [
      { platform: "instagram", handle: "demo_studio", status: "connected" },
      { platform: "x", handle: "demo_studio", status: "expired" },
      { platform: "tiktok", handle: "demo_studio", status: "error" },
    ],
  });
  expect(urls.map((u) => [u.origin + u.pathname, u.searchParams.get("profileId"), u.searchParams.get("cursor")])).toEqual([
    ["https://api.zernio.com/v2/accounts", "6a0f1c2d3e4f5a6b7c8d9e00", null],
    ["https://api.zernio.com/v2/accounts", "6a0f1c2d3e4f5a6b7c8d9e00", "c1"],
  ]);
});

it("explains a key Zernio refuses", async () => {
  answer({ status: 401, body: { error: { code: "invalid_credentials", type: "authentication_error", message: "Invalid API key" } } });
  expect(await checkConnection("zernio", ws)).toMatchObject({ ok: false, detail: expect.stringContaining("didn't accept that key") as string });
});
