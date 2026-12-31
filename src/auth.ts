// Linux.do 微应用平台 JWT 校验（ES256 / WebCrypto）。
// 逻辑移植自官方 @discourse-mini-app/sdk/server（mapp-developer-guide/sdk/server.mjs），
// 全部 claims 严格校验：iss/aud/app_id/channel/sub/scopes/version/iat/nbf/exp/jti/htm/htu/query_keys。
// JWKS 只从固定配置的 https://linux.do/mini-app-api/jwks 获取，绝不信任 token 内的地址。
import { ApiError, base64Decode, sha256Hex } from "./http";
import type { Channel, Env } from "./env";

export interface PlatformIdentity {
  iss: string;
  sub: string;
  channel: Channel;
  username?: string;
  trustLevel?: number;
  version?: string;
  userId: string; // `${iss}|${sub}`
}

const JWKS_TTL_MS = 10 * 60 * 1000;
const REFRESH_COOLDOWN_MS = 30 * 1000;

interface JwksCache {
  url: string;
  keys: Map<string, CryptoKey>; // kid(=sha256(spki)) -> CryptoKey
  fetchedAt: number;
  lastRefreshAttempt: number;
  inflight: Promise<Map<string, CryptoKey>> | null;
}
let cache: JwksCache | null = null;

function unauthorized(): never {
  throw new ApiError(401, "unauthorized", "平台身份验证失败");
}

function b64urlStrict(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) unauthorized();
  let bytes: Uint8Array;
  try {
    bytes = base64Decode(text.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    unauthorized();
  }
  // 重新编码必须与原文一致，拒绝非规范 base64url
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  const roundTrip = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  if (roundTrip !== text) unauthorized();
  return bytes;
}

function parseJsonPart(bytes: Uint8Array): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    unauthorized();
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) unauthorized();
  return value as Record<string, unknown>;
}

/** 与 SDK 一致的可信 URL 形态检查：https、无凭据、无 #/反斜杠、百分号编码规范、路径不被归一化。 */
function checkedUrl(raw: string): { origin: string; pathname: string; query: string; params: URLSearchParams } {
  if (typeof raw !== "string" || raw.length > 16384 || /[^\x21-\x7e]|\\|#/.test(raw) || /%(?![0-9a-f]{2})/i.test(raw)) {
    unauthorized();
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    unauthorized();
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    (parsed.port !== "" && (Number(parsed.port) < 1 || Number(parsed.port) > 65535))
  ) {
    unauthorized();
  }
  const q = raw.indexOf("?");
  const rawPath = raw.match(/^https:\/\/[^/?#]*([^?#]*)/i)?.[1];
  if (rawPath === undefined || (rawPath || "/") !== parsed.pathname) unauthorized();
  return { origin: parsed.origin, pathname: parsed.pathname, query: q < 0 ? "" : raw.slice(q + 1), params: parsed.searchParams };
}

/** htu / query_keys 校验：htu 查询必须是实际查询的前缀，额外参数必须逐一列于 query_keys。 */
function checkHtu(htu: string, queryKeys: unknown, requestUrl: string, audience: string): void {
  const target = checkedUrl(requestUrl);
  const claim = checkedUrl(htu);
  if (claim.params.has("mini_app_token") || target.origin !== audience || claim.origin !== target.origin || claim.pathname !== target.pathname) {
    unauthorized();
  }
  if (!Array.isArray(queryKeys)) unauthorized();
  const allowed = new Set<string>();
  for (const k of queryKeys) {
    if (typeof k !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/.test(k) || k === "mini_app_token" || allowed.has(k) || claim.params.has(k)) {
      unauthorized();
    }
    allowed.add(k);
  }
  let extra = "";
  if (claim.query !== target.query) {
    if (claim.query && !target.query.startsWith(`${claim.query}&`)) unauthorized();
    extra = claim.query ? target.query.slice(claim.query.length + 1) : target.query;
    if (!extra) unauthorized();
  }
  const extraParams = new URLSearchParams(extra);
  if (extraParams.toString() !== extra) unauthorized();
  const seen = new Set<string>();
  for (const [k] of extraParams) {
    if (!allowed.has(k) || seen.has(k)) unauthorized();
    seen.add(k);
  }
}

async function importJwk(jwk: Record<string, unknown>): Promise<{ kid: string; key: CryptoKey }> {
  if (
    jwk.kty !== "EC" ||
    jwk.crv !== "P-256" ||
    jwk.alg !== "ES256" ||
    jwk.use !== "sig" ||
    typeof jwk.kid !== "string" ||
    !jwk.kid ||
    typeof jwk.x !== "string" ||
    typeof jwk.y !== "string" ||
    Object.hasOwn(jwk, "d")
  ) {
    throw new Error("invalid JWKS key");
  }
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, ext: true },
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["verify"],
  );
  const spki = (await crypto.subtle.exportKey("spki", key)) as ArrayBuffer;
  const kid = await sha256Hex(new Uint8Array(spki));
  return { kid, key };
}

async function fetchJwks(url: string): Promise<Map<string, CryptoKey>> {
  const response = await fetch(url, {
    headers: { Accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
  });
  if (response.status >= 300 && response.status < 400) throw new Error("JWKS redirect rejected");
  if (!response.ok) throw new Error(`JWKS HTTP ${response.status}`);
  const body = (await response.json()) as { keys?: unknown };
  if (!body || !Array.isArray(body.keys) || body.keys.length === 0) throw new Error("empty JWKS");
  const keys = new Map<string, CryptoKey>();
  for (const item of body.keys) {
    if (typeof item !== "object" || item === null) throw new Error("bad JWKS entry");
    const { kid, key } = await importJwk(item as Record<string, unknown>);
    keys.set(kid, key);
  }
  return keys;
}

async function getKeys(env: Env, forceRefresh: boolean): Promise<Map<string, CryptoKey>> {
  const now = Date.now();
  if (!cache || cache.url !== env.JWKS_URL) {
    cache = { url: env.JWKS_URL, keys: new Map(), fetchedAt: 0, lastRefreshAttempt: 0, inflight: null };
  }
  const c = cache;
  const fresh = now - c.fetchedAt < JWKS_TTL_MS;
  if (!forceRefresh && fresh && c.keys.size > 0) return c.keys;
  if (forceRefresh && now - c.lastRefreshAttempt < REFRESH_COOLDOWN_MS && c.keys.size > 0) return c.keys;
  if (!c.inflight) {
    c.lastRefreshAttempt = now;
    c.inflight = fetchJwks(c.url)
      .then((keys) => {
        c.keys = keys;
        c.fetchedAt = Date.now();
        return keys;
      })
      .finally(() => {
        c.inflight = null;
      });
  }
  return c.inflight;
}

function isSafeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v);
}

/**
 * 严格验证平台 JWT。channel 由令牌声明并经完整验签确认，
 * 成功后返回 (iss, sub) 身份与 channel，调用方据此选择数据库。
 */
export async function verifyPlatformRequest(env: Env, request: Request): Promise<PlatformIdentity> {
  const authorization = request.headers.get("Authorization") ?? "";
  if (authorization.length > 131079 || !authorization.startsWith("Bearer ")) unauthorized();
  const method = request.method.toUpperCase();
  if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(method)) unauthorized();

  // 固定外部 origin + 原始 request target（不重排、不重编码 query）
  const raw = request.url;
  const rawPath = raw.match(/^https?:\/\/[^/?#]*([^?#]*)/)?.[1] ?? "/";
  const q = raw.indexOf("?");
  const externalUrl = `${env.PUBLIC_ORIGIN}${rawPath || "/"}${q < 0 ? "" : raw.slice(q)}`;

  const parts = authorization.slice(7).split(".");
  if (parts.length !== 3) unauthorized();
  const header = parseJsonPart(b64urlStrict(parts[0]));
  const claims = parseJsonPart(b64urlStrict(parts[1]));

  if (header.alg !== "ES256" || header.typ !== "mini-app-access+jwt" || header.jku || header.jwk || header.x5u || header.crit) {
    unauthorized();
  }
  const channel = claims.channel;
  if (channel !== "production" && channel !== "sandbox") unauthorized();
  if (typeof header.kid !== "string" || !header.kid) unauthorized();

  // 公钥：固定 JWKS，kid 必须等于公钥 SPKI 的 SHA-256；未知 kid 触发一次带冷却的刷新
  let keys = await getKeys(env, false);
  let key = keys.get(header.kid);
  if (!key) {
    keys = await getKeys(env, true);
    key = keys.get(header.kid);
  }
  if (!key) unauthorized();

  const signature = b64urlStrict(parts[2]);
  if (signature.length !== 64) unauthorized();
  const valid = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    signature,
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  if (!valid) unauthorized();

  const now = Math.floor(Date.now() / 1000);
  const issuer = env.COMMUNITY_ORIGIN.replace(/\/+$/, "");
  if (
    claims.iss !== issuer ||
    claims.aud !== env.PUBLIC_ORIGIN ||
    claims.app_id !== env.APP_ID ||
    claims.channel !== channel ||
    typeof claims.sub !== "string" ||
    !/^[1-9][0-9]{0,19}$/.test(claims.sub) ||
    (Object.hasOwn(claims, "trust_level") &&
      (typeof claims.trust_level !== "number" || !Number.isInteger(claims.trust_level) || claims.trust_level < 0 || claims.trust_level > 4)) ||
    typeof claims.version !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/.test(claims.version) ||
    !Array.isArray(claims.scopes) ||
    claims.scopes.length !== 1 ||
    claims.scopes[0] !== "network.request" ||
    ![claims.iat, claims.nbf, claims.exp].every(isSafeInt) ||
    (claims.exp as number) <= (claims.iat as number) ||
    (claims.exp as number) - (claims.iat as number) > 900 ||
    (claims.iat as number) > now + 5 ||
    (claims.nbf as number) > now + 5 ||
    (claims.nbf as number) > (claims.iat as number) ||
    (claims.iat as number) - (claims.nbf as number) > 5 ||
    (claims.exp as number) <= now ||
    typeof claims.jti !== "string" ||
    !/^[A-Za-z0-9_-]{16,128}$/.test(claims.jti) ||
    claims.htm !== method ||
    typeof claims.htu !== "string"
  ) {
    unauthorized();
  }
  checkHtu(claims.htu, claims.query_keys, externalUrl, env.PUBLIC_ORIGIN);

  const identity: PlatformIdentity = {
    iss: claims.iss as string,
    sub: claims.sub as string,
    channel: channel as Channel,
    version: claims.version,
    userId: `${claims.iss}|${claims.sub}`,
  };
  if (typeof claims.username === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(claims.username)) {
    identity.username = claims.username;
  }
  if (typeof claims.trust_level === "number") identity.trustLevel = claims.trust_level;
  return identity;
}