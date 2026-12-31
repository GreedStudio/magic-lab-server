import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { activateMocks, api, AUDIENCE, deactivateMocks, expectError, ISSUER, makeToken, mockJwks, SELF, testKeys } from "./helpers";

beforeEach(async () => {
  activateMocks();
  await mockJwks();
});
afterEach(() => deactivateMocks());

describe("登录与身份", () => {
  it("首次登录赠送 50 次，重复登录不重复赠送", async () => {
    const token = await makeToken({ sub: "1001" });
    const res = await api("/v1/me", { token });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.user.id).toBe("1001");
    expect(body.remaining_credits).toBe(50);
    expect(body.payments_enabled).toBe(true);
    expect(body.user.username).toBeUndefined();

    const again = await api("/v1/me", { token: await makeToken({ sub: "1001" }) });
    expect(((await again.json()) as any).remaining_credits).toBe(50);
  });

  it("调整首登额度不会覆盖老用户余额", async () => {
    const sub = "1005";
    await api("/v1/me", { token: await makeToken({ sub }) });
    await env.DB.prepare("UPDATE users SET credits = 38 WHERE id = ?").bind(`${ISSUER}|${sub}`).run();
    const result = await api("/v1/me", { token: await makeToken({ sub }) });
    expect(((await result.json()) as any).remaining_credits).toBe(38);
  });

  it("username 可得时返回", async () => {
    const token = await makeToken({ sub: "1002", username: "alice" });
    const body = (await (await api("/v1/me", { token })).json()) as any;
    expect(body.user.username).toBe("alice");
  });

  it("唯一身份 (iss, sub)：不同 sub 是不同用户", async () => {
    await api("/v1/me", { token: await makeToken({ sub: "1003" }) });
    await api("/v1/me", { token: await makeToken({ sub: "1004" }) });
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE id IN (?, ?)").bind(`${ISSUER}|1003`, `${ISSUER}|1004`).first<{ n: number }>();
    expect(count?.n).toBe(2);
  });

  it("channel 决定数据库：sandbox 与 production 数据隔离，沙箱无支付", async () => {
    const prod = await api("/v1/me", { token: await makeToken({ sub: "2001", channel: "production" }) });
    const sand = await api("/v1/me", { token: await makeToken({ sub: "2001", channel: "sandbox" }) });
    expect(((await prod.json()) as any).payments_enabled).toBe(true);
    const sandBody = (await sand.json()) as any;
    expect(sandBody.payments_enabled).toBe(false);
    expect(sandBody.remaining_credits).toBe(50);

    await env.SANDBOX_DB.prepare("UPDATE users SET credits = 7 WHERE id = ?").bind(`${ISSUER}|2001`).run();
    const prodAgain = (await (await api("/v1/me", { token: await makeToken({ sub: "2001", channel: "production" }) })).json()) as any;
    const sandAgain = (await (await api("/v1/me", { token: await makeToken({ sub: "2001", channel: "sandbox" }) })).json()) as any;
    expect(prodAgain.remaining_credits).toBe(50);
    expect(sandAgain.remaining_credits).toBe(7);
  });
});

describe("JWT 严格校验", () => {
  it("缺少/无效 Authorization 一律 401", async () => {
    await expectError(await api("/v1/me"), 401, "unauthorized");
    await expectError(await api("/v1/me", { token: "not-a-jwt" }), 401);
    await expectError(await api("/v1/me", { token: "a.b.c" }), 401);
  });

  it("过期令牌 401", async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await makeToken({ sub: "3001", claims: { iat: now - 900, nbf: now - 900, exp: now - 10 } });
    await expectError(await api("/v1/me", { token }), 401);
  });

  it("错误 aud / iss / app_id / channel 401", async () => {
    await expectError(await api("/v1/me", { token: await makeToken({ claims: { aud: "https://evil.test" } }) }), 401);
    await expectError(await api("/v1/me", { token: await makeToken({ claims: { iss: "https://evil.do" } }) }), 401);
    await expectError(await api("/v1/me", { token: await makeToken({ claims: { app_id: "other-app" } }) }), 401);
    await expectError(await api("/v1/me", { token: await makeToken({ claims: { channel: "staging" } }) }), 401);
  });

  it("方法/URL 绑定：htm、htu 路径与查询必须匹配", async () => {
    // htm=POST 的令牌用于 GET
    await expectError(await api("/v1/me", { token: await makeToken({ method: "POST" }) }), 401);
    // htu 指向别的路径
    await expectError(await api("/v1/me", { token: await makeToken({ path: "/v1/library" }) }), 401);
    // 请求带查询但 htu 未包含且 query_keys 未声明
    const token = await makeToken({ path: "/v1/spells/result", query: "" });
    await expectError(await api("/v1/spells/result?request_id=abcdefgh", { token }), 401);
    // query_keys 声明后放行（到达业务层 404 证明验签通过）
    const ok = await makeToken({ path: "/v1/spells/result", query: "", claims: { query_keys: ["request_id"] } });
    const res = await api("/v1/spells/result?request_id=abcdefgh", { token: ok });
    expect(res.status).toBe(404);
  });

  it("scopes/version/sub/jti/trust_level 非法均 401", async () => {
    await expectError(await api("/v1/me", { token: await makeToken({ claims: { scopes: ["network.websocket"] } }) }), 401);
    await expectError(await api("/v1/me", { token: await makeToken({ claims: { scopes: [] } }) }), 401);
    await expectError(await api("/v1/me", { token: await makeToken({ claims: { version: "bad version!" } }) }), 401);
    await expectError(await api("/v1/me", { token: await makeToken({ claims: { sub: "0" } }) }), 401);
    await expectError(await api("/v1/me", { token: await makeToken({ claims: { sub: "abc" } }) }), 401);
    await expectError(await api("/v1/me", { token: await makeToken({ claims: { jti: "short" } }) }), 401);
    await expectError(await api("/v1/me", { token: await makeToken({ claims: { trust_level: 9 } }) }), 401);
    await expectError(await api("/v1/me", { token: await makeToken({ claims: { exp: Math.floor(Date.now() / 1000) + 901, iat: Math.floor(Date.now() / 1000) } }) }), 401);
  });

  it("错误签名 / 错误 kid / 错误 typ / 内嵌 jku 401", async () => {
    const other = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    await expectError(await api("/v1/me", { token: await makeToken({ signWith: other.privateKey }) }), 401);
    await expectError(await api("/v1/me", { token: await makeToken({ kid: "wrong-kid" }) }), 401);
    await expectError(await api("/v1/me", { token: await makeToken({ header: { typ: "JWT" } }) }), 401);
    await expectError(await api("/v1/me", { token: await makeToken({ header: { jku: "https://evil.do/jwks" } }) }), 401);
    const keys = await testKeys();
    expect(keys.kid).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe("CORS", () => {
  it("浏览器预检不需要 JWT", async () => {
    const res = await SELF.fetch(`${AUDIENCE}/v1/me`, {
      method: "OPTIONS",
      headers: { Origin: ISSUER, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ISSUER);
    expect(res.headers.get("Access-Control-Allow-Headers")).toContain("Authorization");
  });

  it("非预检 OPTIONS 仍需验签；成功与错误响应都带 CORS", async () => {
    const res = await SELF.fetch(`${AUDIENCE}/v1/me`, { method: "OPTIONS", headers: { Origin: ISSUER } });
    expect(res.status).toBe(401);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ISSUER);
    const ok = await api("/v1/me", { token: await makeToken({ sub: "4001" }) });
    expect(ok.headers.get("Access-Control-Allow-Origin")).toBe(ISSUER);
  });
});
describe("平台用户名同步", () => {
  const path = "/v1/profile", method = "PUT", sub = "5123";
  async function sync(body: unknown, username?: string, channel: "sandbox" | "production" = "production") {
    return api(path, { method, token: await makeToken({sub, path, method, username, channel}), body });
  }
  it("补齐登录时缺失的名字，后续更名保留余额，且不跨库", async () => {
    await api("/v1/me",{token:await makeToken({sub})});
    await env.DB.prepare("UPDATE users SET credits=31 WHERE id=?").bind(ISSUER+"|"+sub).run();
    for (const username of ["mage_20","明月","明月"]) {
      const res=await sync({id:sub,username});
      expect(await res.json()).toEqual({user:{id:sub,username}});
    }
    await sync({id:sub,username:"other"},undefined,"sandbox");
    const me=await api("/v1/me",{token:await makeToken({sub})});
    expect(await me.json()).toMatchObject({user:{id:sub,username:"明月"},remaining_credits:31});
  });
  it("拒绝越权、空名、注入和过长名称，平台签名字段优先", async () => {
    expect((await api(path,{method,body:{id:sub,username:"evil"}})).status).toBe(401);
    for(const bad of [{id:"1",username:"other"},{id:sub,username:"a",credits:1},...["","a\nb","a\u202Eb","<script>","x".repeat(65)].map(username=>({id:sub,username}))]){
      expect((await sync(bad)).status).toBe(400);
    }
    const r=await sync({id:sub,username:"untrusted"},"signed_name");
    expect(await r.json()).toMatchObject({user:{username:"signed_name"}});
  });
});
