import { env, fetchMock, SELF } from "cloudflare:test";
import { expect } from "vitest";

export const ISSUER = "https://linux.do";
export const AUDIENCE = "https://magic-lab.test";
export const APP_ID = "00000000-0000-4000-8000-000000000001";

export interface TestKeys {
  privateKey: CryptoKey;
  publicJwk: JsonWebKey;
  kid: string;
}

let keysPromise: Promise<TestKeys> | null = null;

export function testKeys(): Promise<TestKeys> {
  if (!keysPromise) {
    keysPromise = (async () => {
      const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
      const publicJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
      const spki = (await crypto.subtle.exportKey("spki", pair.publicKey)) as ArrayBuffer;
      const digest = await crypto.subtle.digest("SHA-256", spki);
      const kid = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
      return { privateKey: pair.privateKey, publicJwk, kid };
    })();
  }
  return keysPromise;
}

export function b64url(bytes: Uint8Array | string): string {
  const buf = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  let bin = "";
  for (const b of buf) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export interface TokenOptions {
  method?: string;
  path?: string;
  query?: string; // 不含 ?
  channel?: "production" | "sandbox";
  sub?: string;
  username?: string;
  claims?: Record<string, unknown>; // 覆盖/追加 claims
  header?: Record<string, unknown>;
  signWith?: CryptoKey;
  kid?: string;
}

export async function makeToken(opts: TokenOptions = {}): Promise<string> {
  const keys = await testKeys();
  const method = opts.method ?? "GET";
  const path = opts.path ?? "/v1/me";
  const query = opts.query ?? "";
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "ES256", typ: "mini-app-access+jwt", kid: opts.kid ?? keys.kid, ...opts.header };
  const claims: Record<string, unknown> = {
    iss: ISSUER,
    aud: AUDIENCE,
    app_id: APP_ID,
    channel: opts.channel ?? "production",
    sub: opts.sub ?? "42",
    version: "1.0.0",
    scopes: ["network.request"],
    iat: now,
    nbf: now,
    exp: now + 900,
    jti: b64url(crypto.getRandomValues(new Uint8Array(18))),
    htm: method,
    htu: `${AUDIENCE}${path}${query ? `?${query}` : ""}`,
    query_keys: [],
    ...(opts.username ? { username: opts.username } : {}),
    ...opts.claims,
  };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    opts.signWith ?? keys.privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${b64url(new Uint8Array(signature))}`;
}

/** 注册 JWKS mock（固定 linux.do 地址）。 */
export async function mockJwks(): Promise<void> {
  const keys = await testKeys();
  fetchMock
    .get(ISSUER)
    .intercept({ path: "/mini-app-api/jwks", method: "GET" })
    .reply(200, { keys: [{ ...keys.publicJwk, alg: "ES256", use: "sig", kid: keys.kid }] })
    .persist();
}

export function activateMocks(): void {
  fetchMock.activate();
  fetchMock.disableNetConnect();
}

export function deactivateMocks(): void {
  fetchMock.deactivate();
}

export async function api(
  path: string,
  opts: { method?: string; token?: string; body?: unknown; rawBody?: string } = {},
): Promise<Response> {
  const method = opts.method ?? "GET";
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let body: string | undefined;
  if (opts.rawBody !== undefined) {
    body = opts.rawBody;
    headers["Content-Type"] = "application/json";
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers["Content-Type"] = "application/json";
  }
  return SELF.fetch(`${AUDIENCE}${path}`, { method, headers, body });
}

export const VALID_FLOW = {
  flow_version: 1,
  flair: 62,
  caster_hover: false,
  review: "火球排队上岗，学院走廊禁止玩火。",
  stages: [{ shape: "ball", elements: ["fire"], delivery: "projectile", count: 1 }],
};

export const WIRE_FLOW = {
  f: VALID_FLOW.flair,
  r: VALID_FLOW.review,
  s: [{ s: "ball", e: ["fire"], d: "projectile" }],
};

export const GRAPH = {
  f:62, r:VALID_FLOW.review, g:[{a:{form:"ball",d:"projectile"},e:["fire"]}],
};

export function llmReply(spell: unknown = GRAPH) {
  return { choices: [{ message: { content: JSON.stringify(spell) } }] };
}

export function mockLlm(spell: unknown = GRAPH, persist = false) {
  const interceptor = fetchMock
    .get("https://llm.example.test")
    .intercept({ path: "/v1/chat/completions", method: "POST" })
    .reply(200, llmReply(spell));
  if (persist) interceptor.persist();
  return interceptor;
}

export async function expectError(res: Response, status: number, error?: string): Promise<void> {
  expect(res.status).toBe(status);
  const body = (await res.json()) as { error: string; message: string };
  expect(typeof body.error).toBe("string");
  expect(typeof body.message).toBe("string");
  if (error) expect(body.error).toBe(error);
  // 错误响应也必须带 CORS
  expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ISSUER);
}

export async function creditsOf(db: D1Database, userId: string): Promise<number> {
  const row = await db.prepare("SELECT credits FROM users WHERE id = ?").bind(userId).first<{ credits: number }>();
  return row?.credits ?? -1;
}

export interface LedgerEntry {
  kind: string;
  delta: number;
  ref: string;
}

export async function ledgerOf(db: D1Database, userId: string): Promise<LedgerEntry[]> {
  const rows = await db
    .prepare("SELECT kind, delta, ref FROM credit_ledger WHERE user_id = ? ORDER BY id")
    .bind(userId)
    .all<LedgerEntry>();
  return rows.results ?? [];
}

export async function ledgerSum(db: D1Database, userId: string): Promise<number> {
  const row = await db
    .prepare("SELECT COALESCE(SUM(delta), 0) AS s FROM credit_ledger WHERE user_id = ?")
    .bind(userId)
    .first<{ s: number }>();
  return row?.s ?? 0;
}

/** 以指定 HTTP 状态响应 LLM 调用并计数，用于验证“限速/服务错误不重试”。 */
export function mockLlmStatus(status: number, body: unknown = "err"): { n: number } {
  const calls = { n: 0 };
  fetchMock
    .get("https://llm.example.test")
    .intercept({ path: "/v1/chat/completions", method: "POST" })
    .reply(() => {
      calls.n++;
      return { statusCode: status, data: typeof body === "string" ? body : JSON.stringify(body) };
    })
    .times(status === 200 ? 2 : 1);
  return calls;
}

export { env, SELF };