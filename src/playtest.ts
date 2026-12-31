// Only the private preview gateway can authenticate this one game account.
// No player identifiers, quota, role, channel or payment routes from clients.
import type { PlatformIdentity } from "./auth";
import { type Env, nowSeconds } from "./env";
import { ApiError, base64Decode, readText, sha256Hex } from "./http";

const ROUTES = new Map([
  ["POST /v1/telemetry", 2048], ["GET /v1/bootstrap", 0], ["GET /v1/me", 0], ["GET /v1/library", 0], ["PUT /v1/library", 262144],
  ["POST /v1/board", 965000], ["POST /v1/spells/generate", 8192], ["GET /v1/spells/result", 0],
]);

export async function verifyPlaytest(env: Env, req: Request, url: URL, path: string) {
  const limit = ROUTES.get(req.method + " " + path);
  const iss = env.PLAYTEST_ISSUER?.trim().replace(/\/+$/, "");
  const sub = env.PLAYTEST_SUBJECT?.trim();
  // Keep preview identities in a separate namespace, even if misconfigured.
  if (limit === undefined || !env.PLAYTEST_PUBLIC_KEY || url.origin !== env.PUBLIC_ORIGIN ||
      !iss || !/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?$/.test(iss) ||
      iss === env.COMMUNITY_ORIGIN.replace(/\/+$/, "") || !sub || !/^[a-zA-Z0-9_.-]{1,64}$/.test(sub))
    throw new ApiError(404, "not_found", "接口不存在");
  const stamp = req.headers.get("X-Playtest-Time") ?? "";
  const nonce = req.headers.get("X-Playtest-Nonce") ?? "";
  const signature = req.headers.get("X-Playtest-Signature") ?? "";
  const denied = new ApiError(401, "invalid_playtest", "开发站签名无效");
  if (!/^\d{10}$/.test(stamp) || Math.abs(nowSeconds() - Number(stamp)) > 60 ||
      !/^[0-9a-f]{32}$/.test(nonce) || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) throw denied;

  const raw = await readText(req, limit);
  const message = ["magic-lab-playtest-v1", req.method, url.href, stamp, nonce, await sha256Hex(raw)].join("\n");
  const key = await crypto.subtle.importKey("spki", base64Decode(env.PLAYTEST_PUBLIC_KEY), "Ed25519", false, ["verify"]);
  if (!await crypto.subtle.verify("Ed25519", key, base64Decode(signature), new TextEncoder().encode(message))) throw denied;

  // Existing hourly cleanup also expires used nonces, well past the signed window.
  const used = await env.DB.prepare("INSERT OR IGNORE INTO rate_limits(key,window_start,count) VALUES(?,?,1)")
    .bind("playtest:" + nonce, nowSeconds()).run();
  if (!used.meta.changes) throw denied;
  const identity: PlatformIdentity = {
    iss, sub, userId: iss + "|" + sub, username: sub, channel: "production",
  };
  return { identity, request: new Request(url.href, { method: req.method, body: raw || undefined }) };
}
