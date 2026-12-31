import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env, fetchMock } from "cloudflare:test";
import { commitSpell, failAndRefund, handleGenerate, modelTimeoutMs, runCleanup } from "../src/spells";
import { llmMaxTokens } from "../src/env";
import { sha256Hex } from "../src/http";
import { activateMocks, api, creditsOf, deactivateMocks, expectError, ISSUER, ledgerOf, ledgerSum, makeToken, mockJwks, mockLlm, mockLlmStatus, VALID_FLOW, GRAPH } from "./helpers";

const userId = (sub: string) => `${ISSUER}|${sub}`;

async function login(sub: string): Promise<string> {
  const token = await makeToken({ sub, method: "POST", path: "/v1/spells/generate" });
  return token;
}

function genBody(requestId: string, chant = "燃烧吧小火球") {
  return { request_id: requestId, name: "火球术", chant, remarks: "", client_version: "2.0.1" };
}

beforeEach(async () => {
  activateMocks();
  await mockJwks();
});
afterEach(() => deactivateMocks());

describe("生成与幂等", () => {
  it("首轮可修复的分镜只请求一次，重放读取修复后的原结果", async () => {
    const sub = "5782";
    const id = "req-local-graph-repair";
    const shot = { a: { form: "beam", d: "channel" }, e: ["light"], touch: "pierce" };
    const hit = { a: { form: "ring", d: "area" }, e: ["light"], cue: "impact", x: ["explosion"] };
    mockLlm({ ...GRAPH, g: [{...shot, fin: "through"}, hit] });
    for (let i = 0; i < 2; i++) {
      const res = await api("/v1/spells/generate", {
        method: "POST", token: await login(sub), body: {...genBody(id),client_version:"2.3.8"},
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        remaining_credits: 49, spell: { design: { g: [shot, {...hit, p:[1]}] } },
      });
    }
    expect(await creditsOf(env.DB,userId(sub))).toBe(49);
  });

  it("成功生成：扣一次额度，返回完整 flow_version=2 对象含 review", async () => {
    mockLlm();
    const sub = "5001";
    const res = await api("/v1/spells/generate", { method: "POST", token: await login(sub), body: genBody("req-5001") });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.request_id).toBe("req-5001");
    expect(body.remaining_credits).toBe(49);
    expect(body.spell.flow_version).toBe(2);
    expect(body.spell.review).toBeTruthy();
    expect(body.spell.design.g[0].a.form).toBe("ball");

    // 流水：signup +50 与本次 generate -1，且守恒
    const ledger = await ledgerOf(env.DB, userId(sub));
    expect(ledger.some((e) => e.kind === "signup" && e.delta === 50)).toBe(true);
    const gens = ledger.filter((e) => e.kind === "generate");
    expect(gens.length).toBe(1);
    expect(gens[0].delta).toBe(-1);
    expect(gens[0].ref.startsWith("req-5001:")).toBe(true);
    expect(await ledgerSum(env.DB, userId(sub))).toBe(49);

    // 成功重试返回原结果，不再扣减
    const retry = await api("/v1/spells/generate", { method: "POST", token: await login(sub), body: genBody("req-5001") });
    expect(retry.status).toBe(200);
    const retryBody = (await retry.json()) as any;
    expect(retryBody.remaining_credits).toBe(49);
    expect(retryBody.spell).toEqual(body.spell);

    // GET result 取自己的结果
    const resultToken = await makeToken({ sub, path: "/v1/spells/result", claims: { query_keys: ["request_id"] } });
    const result = await api("/v1/spells/result?request_id=req-5001", { token: resultToken });
    expect(result.status).toBe(200);
    expect(((await result.json()) as any).spell).toEqual(body.spell);

    // 同 ID 不同内容 => 409
    await expectError(
      await api("/v1/spells/generate", { method: "POST", token: await login(sub), body: genBody("req-5001", "完全不同的咒语") }),
      409,
      "request_conflict",
    );
    expect(await creditsOf(env.DB, userId(sub))).toBe(49);
  });

  it("输入校验：非法字段/未知参数 400，不接受任意代码", async () => {
    const token = await login("5002");
    await api("/v1/me", { token: await makeToken({ sub: "5002" }) });
    await expectError(await api("/v1/spells/generate", { method: "POST", token, body: { ...genBody("req-5002"), model: "evil" } }), 400);
    await expectError(await api("/v1/spells/generate", { method: "POST", token, body: { ...genBody("short") } }), 400);
    await expectError(await api("/v1/spells/generate", { method: "POST", token, body: { ...genBody("req-5002b"), chant: "" } }), 400);
    await expectError(await api("/v1/spells/generate", { method: "POST", token, rawBody: "{bad json" }), 400);
  });

  it("无额度 402；处理中 202", async () => {
    const sub = "5003";
    await api("/v1/me", { token: await makeToken({ sub }) });
    await env.DB.prepare("UPDATE users SET credits = 0 WHERE id = ?").bind(userId(sub)).run();
    await expectError(await api("/v1/spells/generate", { method: "POST", token: await login(sub), body: genBody("req-5003") }), 402, "no_credits");

    // 直接插入 processing 行模拟进行中（内容哈希需与请求一致）
    const now = Math.floor(Date.now() / 1000);
    const material = { name: "火球术", chant: "燃烧吧小火球", remarks: "" };
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(material)));
    const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    await env.DB.prepare(
      "INSERT INTO spell_requests (user_id, request_id, content_hash, status, attempt_token, lease_expires_at, refunded, created_at, updated_at) VALUES (?, ?, ?, 'processing', ?, ?, 0, ?, ?)",
    ).bind(userId(sub), "req-5003p", hash, "token-p", now + 120, now, now).run();
    const processing = await api("/v1/spells/generate", { method: "POST", token: await login(sub), body: genBody("req-5003p") });
    expect(processing.status).toBe(202);
  });

  it("模型服务错误：不重试（仅一次调用），退款一次，失败后可重试", async () => {
    const sub = "5004";
    await api("/v1/me", { token: await makeToken({ sub }) });
    const calls = mockLlmStatus(500, "boom");
    await expectError(await api("/v1/spells/generate", { method: "POST", token: await login(sub), body: genBody("req-5004") }), 502, "llm_error");
    expect(calls.n).toBe(1); // 服务错误不连调
    expect(await creditsOf(env.DB, userId(sub))).toBe(50);

    // 同一 request_id 重试成功
    mockLlm(GRAPH);
    const ok = await api("/v1/spells/generate", { method: "POST", token: await login(sub), body: genBody("req-5004") });
    expect(ok.status).toBe(200);
    expect(await creditsOf(env.DB, userId(sub))).toBe(49);
  });

  it("首次生成和纠错的输出上限来自服务端配置，缺失时默认 8192", async () => {
    expect(llmMaxTokens({ ...env, LLM_MAX_TOKENS: undefined })).toBe(8192);
    expect(llmMaxTokens({ ...env, LLM_MAX_TOKENS: "1024" })).toBe(1024);
    const payloads: unknown[] = [];
    fetchMock.get("https://llm.example.test")
      .intercept({ path: "/v1/chat/completions", method: "POST" })
      .reply(options => {
        payloads.push(JSON.parse(String(options.body)));
        const content = payloads.length === 1 ? "{}" : JSON.stringify(GRAPH);
        return { statusCode: 200, data: JSON.stringify({ choices: [{ message: { content } }] }) };
      }).times(2);
    const res = await api("/v1/spells/generate", { method: "POST", token: await login("5090"), body: genBody("req-token-limit") });
    expect(res.status).toBe(200);
    expect(payloads).toHaveLength(2);
    for (const payload of payloads) expect(payload).toMatchObject({
      max_tokens: 8192, reasoning_effort: "medium",
      response_format: { type: "json_schema", json_schema: { name: "magic_graph_v2", strict: true } },
    });
  });

  it("单次 60 秒，纠错共用 64 秒窗口且不能超过租约", () => {
    const config = { ...env, LLM_TIMEOUT_MS: "60000", SPELL_LEASE_SECONDS: "120" };
    expect(modelTimeoutMs(config, 0)).toBe(60000);
    expect(modelTimeoutMs({ ...config, LLM_TIMEOUT_MS: undefined }, 0)).toBe(60000);
    expect(modelTimeoutMs(config, 45000)).toBe(19000);
    expect(modelTimeoutMs(config, 65000)).toBe(0);
    expect(modelTimeoutMs({ ...config, SPELL_LEASE_SECONDS: "30" }, 1000)).toBe(24000);
  });

  it.each([408, 504, 524])("网关超时 %i：仅调用一次，查询失败结果不重复退款", async (status) => {
    const sub = "51" + status;
    const id = "req-timeout-" + status;
    const calls = mockLlmStatus(status);
    await expectError(await api("/v1/spells/generate", { method: "POST", token: await login(sub), body: genBody(id) }), 504, "llm_timeout");
    const token = await makeToken({ sub, path: "/v1/spells/result", claims: { query_keys: ["request_id"] } });
    await expectError(await api("/v1/spells/result?request_id=" + id, { token }), 504, "llm_timeout");
    expect(calls.n).toBe(1);
    expect((await ledgerOf(env.DB, userId(sub))).map(x => x.delta)).toEqual([50, -1, 1]);
  });

  it("请求响应头超时，退回灵力且不尝试纠错", async () => {
    const sub = "5088";
    fetchMock.get("https://llm.example.test")
      .intercept({ path: "/v1/chat/completions", method: "POST" })
      .replyWithError(new DOMException("timeout", "TimeoutError"));
    await expectError(await api("/v1/spells/generate", { method: "POST", token: await login(sub), body: genBody("req-timeout-head") }), 504, "llm_timeout");
    expect(await creditsOf(env.DB, userId(sub))).toBe(50);
  });

  it("收到响应头后正文超时，不按无效魔法重试", async () => {
    const sub = "5089";
    await api("/v1/me", { token: await makeToken({ sub }) });
    const response = new Response(new ReadableStream({
      start(controller) { controller.error(new DOMException("timeout", "TimeoutError")); },
    }));
    const mock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(response);
    try {
      await expect(handleGenerate(env, env.DB, userId(sub), genBody("req-timeout-body")))
        .rejects.toMatchObject({ status: 504, error: "llm_timeout" });
      expect(mock).toHaveBeenCalledTimes(1);
    } finally {
      mock.mockRestore();
    }
    expect((await ledgerOf(env.DB, userId(sub))).map(x => x.delta)).toEqual([50, -1, 1]);
  });

  it("模型限速 429：不重试，退款一次", async () => {
    const sub = "5009";
    await api("/v1/me", { token: await makeToken({ sub }) });
    const calls = mockLlmStatus(429, { error: "rate limited" });
    await expectError(await api("/v1/spells/generate", { method: "POST", token: await login(sub), body: genBody("req-5009") }), 502, "llm_rate_limited");
    expect(calls.n).toBe(1); // 限速不连调
    expect(await creditsOf(env.DB, userId(sub))).toBe(50);
  });

  it("修复围栏、漏引号与尾逗号，首轮即返回完整动作图并只扣一次", async () => {
    const sub = "5071";
    const content = "```json\n{f:62,r:'学院走廊禁止玩火。',g:[{a:{form:'ball',d:'projectile'},e:['fire'],}],}\n```";
    let calls = 0;
    fetchMock.get("https://llm.example.test")
      .intercept({ path: "/v1/chat/completions", method: "POST" })
      .reply(() => {
        calls++;
        return { statusCode: 200, data: JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }) };
      });
    const res = await api("/v1/spells/generate", { method: "POST", token: await login(sub), body: genBody("req-repaired") });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ spell: { flow_version: 2, design:{g: [{ a:{form:"ball"} }]} } });
    expect(calls).toBe(1);
    expect(await creditsOf(env.DB, userId(sub))).toBe(49);
  });

  it.each([
    ["5072", "length", JSON.stringify(GRAPH).slice(0, -1)],
    ["5073", "stop", JSON.stringify({ ...GRAPH, script: "bad" }).slice(0, -1) + ",}"],
    ["5074", "content_filter", JSON.stringify(GRAPH)],
    ["5075", "stop", JSON.stringify({...GRAPH,g:[{a:{summon:"knight",attack:"wave",shots:1},e:["light"],n:8},{a:{cmd:"destroy"},e:["light"],p:[1],on:"end"}]})],
    ["5076", "stop", JSON.stringify({...GRAPH,g:[{a:{form:"ring"},e:["fire"],at:"contact"}]})],
  ])("修复不绕过截断、过滤与白名单校验 %s", async (sub, finish, content) => {
    const calls = mockLlmStatus(200, { choices: [{ finish_reason: finish, message: { content } }] });
    await expectError(await api("/v1/spells/generate", {
      method: "POST", token: await login(sub), body: genBody("req-" + sub),
    }), 502, "invalid_output");
    expect(calls.n).toBe(2);
    expect((await ledgerOf(env.DB, userId(sub))).map(x => x.delta)).toEqual([50, -1, 1]);
  });

  it("模型输出非法枚举：仅此类重试一次，最终退款", async () => {
    const sub = "5005";
    await api("/v1/me", { token: await makeToken({ sub }) });
    const bad = { ...GRAPH, g: [{ ...GRAPH.g[0], a:{form:"fireball"} }] };
    const calls = mockLlmStatus(200, { choices: [{ message: { content: JSON.stringify(bad) } }] });
    await expectError(await api("/v1/spells/generate", { method: "POST", token: await login(sub), body: genBody("req-5005") }), 502, "invalid_output");
    expect(calls.n).toBe(2); // 无效流程恰好重试一次
    expect(await creditsOf(env.DB, userId(sub))).toBe(50);
  });

  it("并发同 request_id：只扣一次，只有一个结果", async () => {
    mockLlm();
    const sub = "5006";
    await api("/v1/me", { token: await makeToken({ sub }) });
    const tokens = await Promise.all(Array.from({ length: 6 }, () => login(sub)));
    const responses = await Promise.all(
      tokens.map((token) => api("/v1/spells/generate", { method: "POST", token, body: genBody("req-5006") })),
    );
    for (const res of responses) expect([200, 202]).toContain(res.status);
    expect(await creditsOf(env.DB, userId(sub))).toBe(49);
    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM spell_requests WHERE user_id = ? AND request_id = ?").bind(userId(sub), "req-5006").first<{ n: number }>();
    expect(rows?.n).toBe(1);
  });

  it("并发不同请求只剩 1 额度：一个成功一个 402", async () => {
    mockLlm();
    const sub = "5007";
    await api("/v1/me", { token: await makeToken({ sub }) });
    await env.DB.prepare("UPDATE users SET credits = 1 WHERE id = ?").bind(userId(sub)).run();
    const [ta, tb] = await Promise.all([login(sub), login(sub)]);
    const [a, b] = await Promise.all([
      api("/v1/spells/generate", { method: "POST", token: ta, body: genBody("req-5007a") }),
      api("/v1/spells/generate", { method: "POST", token: tb, body: genBody("req-5007b") }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 402].sort());
    expect(await creditsOf(env.DB, userId(sub))).toBe(0);
  });

  it("限速 429", async () => {
    const sub = "5008";
    await api("/v1/me", { token: await makeToken({ sub }) });
    const windowStart = Math.floor(Date.now() / 1000 / 60) * 60;
    await env.DB.prepare("INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 10)").bind(`generate:${userId(sub)}`, windowStart).run();
    await expectError(await api("/v1/spells/generate", { method: "POST", token: await login(sub), body: genBody("req-5008") }), 429, "rate_limited");
  });
});

describe("防迟到结果与退款守卫", () => {
  const sub = "5100";
  const uid = userId(sub);

  async function seedProcessing(token: string, leaseOffset: number): Promise<void> {
    await api("/v1/me", { token: await makeToken({ sub }) });
    const now = Math.floor(Date.now() / 1000);
    await env.DB.prepare("UPDATE users SET credits = 49 WHERE id = ?").bind(uid).run();
    await env.DB.prepare(
      "INSERT INTO spell_requests (user_id, request_id, content_hash, status, attempt_token, lease_expires_at, refunded, created_at, updated_at) VALUES (?, ?, ?, 'processing', ?, ?, 0, ?, ?)",
    ).bind(uid, "req-5100", "hash", token, now + leaseOffset, now, now).run();
  }

  it("旧 token 的迟到结果不能提交，也不能触发退款", async () => {
    await seedProcessing("token-A", 120);
    expect(await commitSpell(env.DB, uid, "req-5100", "token-B", JSON.stringify(VALID_FLOW))).toBe(false);
    expect(await failAndRefund(env.DB, uid, "req-5100", "token-B", "llm_error")).toBe(false);
    expect(await creditsOf(env.DB, uid)).toBe(49);
    // 持有者可以提交
    expect(await commitSpell(env.DB, uid, "req-5100", "token-A", JSON.stringify(VALID_FLOW))).toBe(true);
    // 提交后不可再退款
    expect(await failAndRefund(env.DB, uid, "req-5100", "token-A", "llm_error")).toBe(false);
    expect(await creditsOf(env.DB, uid)).toBe(49);
  });

  it("定时清理卡死预占：退款恰好一次，迟到结果被丢弃", async () => {
    await seedProcessing("token-C", -300);
    await runCleanup(env);
    const row = await env.DB.prepare("SELECT status, refunded FROM spell_requests WHERE user_id = ? AND request_id = ?").bind(uid, "req-5100").first<any>();
    expect(row.status).toBe("failed");
    expect(row.refunded).toBe(1);
    expect(await creditsOf(env.DB, uid)).toBe(50);

    // 再次清理不重复退款
    await runCleanup(env);
    expect(await creditsOf(env.DB, uid)).toBe(50);

    // 迟到的模型结果不能复活已失败的请求
    expect(await commitSpell(env.DB, uid, "req-5100", "token-C", JSON.stringify(VALID_FLOW))).toBe(false);
    const after = await env.DB.prepare("SELECT status FROM spell_requests WHERE user_id = ? AND request_id = ?").bind(uid, "req-5100").first<any>();
    expect(after.status).toBe("failed");
  });
});

describe("原子预占与额度流水", () => {
  const hashOf = (chant = "燃烧吧小火球") => sha256Hex(JSON.stringify({ name: "火球术", chant, remarks: "" }));

  async function seedProcessing(uid: string, requestId: string, token: string, hash: string, leaseOffset: number): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    await env.DB.prepare(
      "INSERT INTO spell_requests (user_id, request_id, content_hash, status, attempt_token, lease_expires_at, refunded, created_at, updated_at) VALUES (?, ?, ?, 'processing', ?, ?, 0, ?, ?)",
    ).bind(uid, requestId, hash, token, now + leaseOffset, now, now).run();
  }

  it("断点原子性：并发同 ID 只扣一次、只一条生成流水、无 processing 残留", async () => {
    mockLlm();
    const sub = "5201";
    await api("/v1/me", { token: await makeToken({ sub }) });
    const uid = userId(sub);
    const tokens = await Promise.all(Array.from({ length: 8 }, () => login(sub)));
    const responses = await Promise.all(tokens.map((token) => api("/v1/spells/generate", { method: "POST", token, body: genBody("req-5201") })));
    for (const res of responses) expect([200, 202]).toContain(res.status);
    expect(await creditsOf(env.DB, uid)).toBe(49);
    const gens = (await ledgerOf(env.DB, uid)).filter((e) => e.kind === "generate");
    expect(gens.length).toBe(1); // 扣减与任务同事务，绝无重复扣款
    const proc = await env.DB.prepare("SELECT COUNT(*) AS n FROM spell_requests WHERE user_id = ? AND status = 'processing'").bind(uid).first<{ n: number }>();
    expect(proc?.n).toBe(0); // 无“扣了款却没任务”的残留
  });

  it("无额度时不产生任务也不扣款（原子拒绝）", async () => {
    const sub = "5202";
    await api("/v1/me", { token: await makeToken({ sub }) });
    const uid = userId(sub);
    await env.DB.prepare("UPDATE users SET credits = 0 WHERE id = ?").bind(uid).run();
    await expectError(await api("/v1/spells/generate", { method: "POST", token: await login(sub), body: genBody("req-5202") }), 402, "no_credits");
    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM spell_requests WHERE user_id = ?").bind(uid).first<{ n: number }>();
    expect(rows?.n).toBe(0);
    expect((await ledgerOf(env.DB, uid)).filter((e) => e.kind === "generate").length).toBe(0);
  });

  it("过期预占仅剩 1 次额度：先退款再重占，净扣一次且流水齐全", async () => {
    mockLlm();
    const sub = "5203";
    await api("/v1/me", { token: await makeToken({ sub }) });
    const uid = userId(sub);
    // 模拟：额度已被一次过期预占扣到 0
    await env.DB.prepare("UPDATE users SET credits = 0 WHERE id = ?").bind(uid).run();
    await seedProcessing(uid, "req-5203", "old-token", await hashOf(), -300);

    const res = await api("/v1/spells/generate", { method: "POST", token: await login(sub), body: genBody("req-5203") });
    expect(res.status).toBe(200);
    expect(await creditsOf(env.DB, uid)).toBe(0); // 退 1 再扣 1，净扣一次

    const ledger = await ledgerOf(env.DB, uid);
    const refund = ledger.filter((e) => e.kind === "refund");
    expect(refund.length).toBe(1);
    expect(refund[0].delta).toBe(1);
    expect(refund[0].ref).toBe("req-5203:old-token");
    const gens = ledger.filter((e) => e.kind === "generate");
    expect(gens.length).toBe(1); // 新 attempt 扣减
    expect(gens[0].ref.startsWith("req-5203:")).toBe(true);
    expect(gens[0].ref).not.toBe("req-5203:old-token");
  });

  it("重复退款只退一次，流水唯一", async () => {
    const sub = "5204";
    await api("/v1/me", { token: await makeToken({ sub }) });
    const uid = userId(sub);
    await env.DB.prepare("UPDATE users SET credits = 49 WHERE id = ?").bind(uid).run();
    await seedProcessing(uid, "req-5204", "tok-dup", await hashOf(), 120);

    expect(await failAndRefund(env.DB, uid, "req-5204", "tok-dup", "llm_error")).toBe(true);
    expect(await failAndRefund(env.DB, uid, "req-5204", "tok-dup", "llm_error")).toBe(false);
    expect(await creditsOf(env.DB, uid)).toBe(50);
    const refunds = (await ledgerOf(env.DB, uid)).filter((e) => e.kind === "refund");
    expect(refunds.length).toBe(1);
    expect(refunds[0].delta).toBe(1);
  });

  it("额度流水守恒：signup + generate + refund 之和等于余额", async () => {
    const sub = "5205";
    await api("/v1/me", { token: await makeToken({ sub }) }); // signup +50
    const uid = userId(sub);
    mockLlm(); // 一次性成功
    const ok = await api("/v1/spells/generate", { method: "POST", token: await login(sub), body: genBody("req-5205a") });
    expect(ok.status).toBe(200); // -1 → 49
    fetchMock.get("https://llm.example.test").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(500, "x"); // 一次性失败，不重试
    await expectError(await api("/v1/spells/generate", { method: "POST", token: await login(sub), body: genBody("req-5205b") }), 502, "llm_error");

    const ledger = await ledgerOf(env.DB, uid);
    expect(ledger.map((e) => e.kind)).toEqual(["signup", "generate", "generate", "refund"]);
    expect(await ledgerSum(env.DB, uid)).toBe(49);
    expect(await creditsOf(env.DB, uid)).toBe(49);
  });

  it("同一用户至多一个 processing：进行中再发新请求被拒", async () => {
    const sub = "5206";
    await api("/v1/me", { token: await makeToken({ sub }) });
    const uid = userId(sub);
    await seedProcessing(uid, "req-5206a", "tok-a", await hashOf(), 120);
    // 另一个不同 ID 的新请求：因已有 processing 被拒（余额充足 → busy）
    await expectError(await api("/v1/spells/generate", { method: "POST", token: await login(sub), body: genBody("req-5206b") }), 409, "busy");
    const proc = await env.DB.prepare("SELECT COUNT(*) AS n FROM spell_requests WHERE user_id = ? AND status = 'processing'").bind(uid).first<{ n: number }>();
    expect(proc?.n).toBe(1);
    expect(await creditsOf(env.DB, uid)).toBe(50); // 未扣款
  });
});
it("20/100/100 字符边界允许中文与补充平面字符，超限拒绝且不扣次", async () => {
  const sub = "7138";
  const body = { ...genBody("limit-7138"), name: "🌟".repeat(20), chant: "火".repeat(100), remarks: "🌠".repeat(100) };
  for (const k of ["name", "chant", "remarks"] as const) {
    const res = await api("/v1/spells/generate", {method: "POST", token: await login(sub), body: {...body, [k]: body[k] + "星"}});
    await expectError(res, 400, "invalid_request");
  }
  expect(await creditsOf(env.DB, userId(sub))).toBe(50);
  expect((await ledgerOf(env.DB,userId(sub))).length).toBe(1);
  mockLlm();
  const res = await api("/v1/spells/generate",{method:"POST",token:await login(sub),body});
  expect(res.status).toBe(200);
  expect(await creditsOf(env.DB,userId(sub))).toBe(49);
});

describe("统一短键协议", () => {
  const domain = { ...GRAPH, g: [{a:{field:"domain",boundary:"dome"},e:["time"],x:["stasis"]}] };
  it("旧版被拒绝且不扣费", async () => {
    const res=await api("/v1/spells/generate",{method:"POST",token:await login("8110"),body:{...genBody("req-8110"),client_version:"1.4.0"}});
    expect(res.status).toBe(426);
    expect(await creditsOf(env.DB,userId("8110"))).toBe(50);
  });
  it("新版支持时间领域并只扣一次", async () => {
    mockLlm(domain);
    const res=await api("/v1/spells/generate",{method:"POST",token:await login("8111"),body:{...genBody("req-8111"),client_version:"2.0.1"}});
    expect(await res.json()).toMatchObject({remaining_credits:49,spell:{design:domain}});
  });
});

it("2.0 动作图校验失败可纠正，同一请求只扣一次", async () => {
  const sub = "800282";
  const graph = { f: 90, r: "火球学会了自己数数。", g: [{ a: { form: "ball" }, n: 3, e: ["fire"] }] };
  mockLlm({ ...graph, g: [{ a: { form: "ball" }, p: [1] }] });
  mockLlm(graph);
  const body = { ...genBody("req-graph-800282"), client_version: "2.0.0" };
  for (let i=0; i<2; i++) {
    const res = await api("/v1/spells/generate", { method: "POST", token: await login(sub), body });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ remaining_credits:49, spell:{flow_version:2, design:graph, review:graph.r} });
  }
  expect(await ledgerSum(env.DB, userId(sub))).toBe(49);
});
it("2.15 创造与修复使用同一版本，保留指定主体，一次扣费，重放不生成", async () => {
  const sub="801215", calls: any[]=[];
  const request={...genBody("req-profile-215"),remarks:"三只猫，附带魅惑",client_version:"2.15.0-preview"};
  fetchMock.get("https://llm.example.test")
    .intercept({path:"/v1/chat/completions",method:"POST"})
    .reply(200, opts=>{
      calls.push(JSON.parse(String(opts.body)));
      const g=[{a:{s:"cat"},n:3,e:["fire","ice","wind","water"],...(calls.length===1?{p:[2]}:{x:["charm"]})}];
      const content=JSON.stringify({t:"SS",g,f:83,r:"魔法课今天不许捉老鼠。"});
      return {choices:[{finish_reason:"stop",message:{content}}]};
    }).times(2);
  for(let i=0;i<2;i++){
    const res=await api("/v1/spells/generate",{method:"POST",token:await login(sub),body:request});
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({remaining_credits:49,spell:{rank:"SS",design:{g:[{a:{summon:"cat"},n:3,e:["fire","ice","wind","water"],x:["charm"]}]}}});
  }
  expect(calls).toHaveLength(2);
  expect(calls[0].messages[0].content).toContain("多元素导演");
  expect(calls[1].messages[0]).toEqual(calls[0].messages[0]);
  expect(calls[1].response_format).toEqual(calls[0].response_format);
  expect(calls[1].messages.at(-1).content).toContain("前序编号");
  const previous = JSON.parse(calls[1].messages.at(-2).content);
  expect(previous).toMatchObject({t:"SS",g:[{a:{s:"cat"},p:[2]}]});
  expect(previous.g[0].a).not.toHaveProperty("summon");
});

it("2.15 无效结果重放不重跑两轮、不重复预占，新 ID 可正常创造", async () => {
  const sub = "801216", uid = userId(sub);
  const body = { ...genBody("req-no-retry"), client_version: "2.15.0" };
  const post = async (data = body) => api("/v1/spells/generate", { method: "POST", token: await login(sub), body: data });
  const calls = mockLlmStatus(200, { choices: [{ message: { content: "{}" } }] });
  await expectError(await post(), 502, "invalid_output");
  mockLlm(GRAPH);
  const responses = await Promise.all([post(), post(), post()]);
  for (const response of responses) await expectError(response, 502, "invalid_output");
  await expectError(await post({ ...body, chant: "改写" }), 409, "request_conflict");
  expect(calls.n).toBe(2);
  expect((await ledgerOf(env.DB, uid)).map(row => row.kind)).toEqual(["signup","generate","refund"]);
  expect(await creditsOf(env.DB, uid)).toBe(50);
  expect((await post({ ...body, request_id: "req-explicit-new" })).status).toBe(200);
  expect(await creditsOf(env.DB, uid)).toBe(49);
});

it("2.15 上游故障的同 ID 重放直接返回原错误", async () => {
  const sub = "801217";
  const body = { ...genBody("req-error-replay"), client_version: "2.15.0" };
  const calls = mockLlmStatus(429, {});
  for (let i=0; i<2; i++) await expectError(await api("/v1/spells/generate", {
    method: "POST", token: await login(sub), body,
  }), 502, "llm_rate_limited");
  expect(calls.n).toBe(1);
  expect((await ledgerOf(env.DB, userId(sub))).filter(x=>x.kind==="generate")).toHaveLength(1);
});

it("可播放就原样采用，不按备注改变主体、数量、等级或状态，同一 ID 重放不消耗限速名额",async()=>{
  const sub="801219", uid=userId(sub), config={...env,RATE_LIMIT_GENERATE:"1"};
  expect((await api("/v1/me",{token:await makeToken({sub})})).status).toBe(200);
  const body = {...genBody("req-free-design"),client_version:"2.15.1",remarks:"12枚大型陨石，召唤巨龙，同时施加恐惧、眩晕"};
  const raw={a:{fd:"black_hole"},e:["dark"]};
  mockLlm({t:"B",f:95,r:"今日天气由黑洞全权负责。",g:[raw]});
  for(let i=0;i<2;i++){
    const response=await handleGenerate(config,env.DB,uid,body);
    const result = await response.json() as any;
    expect(result.spell.rank).toBe("B");
    expect(result.spell.design.g).toEqual([{a:{field:"black_hole"},e:["dark"]}]);
  }
  await expect(handleGenerate(config,env.DB,uid,{...body,request_id:"req-after-limit"})).rejects.toMatchObject({error:"rate_limited"});
  expect(await creditsOf(env.DB,uid)).toBe(49);
});
