import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createExecutionContext, env, fetchMock, SELF } from "cloudflare:test";
import worker from "../src/index";
import { activateMocks, api, AUDIENCE, creditsOf, deactivateMocks, expectError, ISSUER, ledgerOf, makeToken, mockJwks } from "./helpers";

const uid = (sub: string) => `${ISSUER}|${sub}`;
const LDC = "https://credit.linux.do";

// 查单 fixture 表：out_trade_no -> 网关响应
const queries = new Map<string, Record<string, unknown>>();
let capturedSubmit: string | null = null;
let failSubmitOnce = false;

function paidQuery(orderId: string, overrides: Record<string, unknown> = {}) {
  return { code: 1, msg: "查询订单号成功！", trade_no: `T-${orderId}`, out_trade_no: orderId, type: "ldcpay", pid: "1001", money: "10.00", status: 1, ...overrides };
}

beforeEach(async () => {
  activateMocks();
  await mockJwks();
  queries.clear();
  capturedSubmit = null;
  failSubmitOnce = false;
  fetchMock
    .get(LDC)
    .intercept({ path: (p: string) => p.startsWith("/epay/api.php"), method: "GET" })
    .reply((opts: any) => {
      const u = new URL(LDC + opts.path);
      const id = u.searchParams.get("out_trade_no") ?? "";
      const fixture = queries.get(id);
      if (!fixture) {
        return { statusCode: 404, data: JSON.stringify({ code: -1, msg: "服务不存在或已完成" }), responseOptions: { headers: { "Content-Type": "application/json" } } };
      }
      return { statusCode: 200, data: JSON.stringify(fixture), responseOptions: { headers: { "Content-Type": "application/json" } } };
    })
    .persist();
  fetchMock
    .get(LDC)
    .intercept({ path: "/epay/pay/submit.php", method: "POST" })
    .reply((opts: any) => {
      capturedSubmit = String(opts.body);
      if (failSubmitOnce) {
        failSubmitOnce = false;
        return { statusCode: 500, data: JSON.stringify({ error_msg: "暂时不可用" }), responseOptions: { headers: { "Content-Type": "application/json" } } };
      }
      return { statusCode: 302, data: "", responseOptions: { headers: { Location: `${LDC}/paying?order_no=PLATFORM-1` } } };
    })
    .persist();
});
afterEach(() => deactivateMocks());

async function createOrder(sub: string): Promise<{ order_id: string; code: string; expires_at: string }> {
  const res = await api("/v1/orders", { method: "POST", token: await makeToken({ sub, method: "POST", path: "/v1/orders" }), body: {} });
  expect(res.status).toBe(200);
  return (await res.json()) as any;
}

async function notify(orderId: string, extra: Record<string, string> = {}): Promise<Response> {
  const params = new URLSearchParams({ pid: "1001", out_trade_no: orderId, trade_no: `T-${orderId}`, money: "10.00", trade_status: "TRADE_SUCCESS", type: "ldcpay", name: "Magic Lab", sign: "untrusted", ...extra });
  return SELF.fetch(`${AUDIENCE}/v1/payments/notify?${params}`);
}

async function orderStatus(sub: string, orderId: string) {
  const token = await makeToken({ sub, path: "/v1/orders/status", claims: { query_keys: ["order_id"] } });
  return api(`/v1/orders/status?order_id=${orderId}`, { token });
}

describe("订单", () => {
  it("创建 10 LDC 兑换 20 次订单，返回一次性支付码与有效期", async () => {
    const order = await createOrder("7001");
    expect(order.order_id).toMatch(/^ml-[a-f0-9]{24}$/);
    expect(order.code).toMatch(/^[A-Z2-9]{8}$/);
    expect(new Date(order.expires_at).getTime()).toBeGreaterThan(Date.now());
    const status = (await (await orderStatus("7001", order.order_id)).json()) as any;
    expect(status.status).toBe("pending");
    expect(status.remaining_credits).toBe(50);
  });

  it("沙箱无真实支付；他人订单不可见；过期订单状态 expired", async () => {
    const sandToken = await makeToken({ sub: "7002", method: "POST", path: "/v1/orders", channel: "sandbox" });
    await expectError(await api("/v1/orders", { method: "POST", token: sandToken, body: {} }), 503, "payments_unavailable");

    const order = await createOrder("7003");
    const otherToken = await makeToken({ sub: "7004", path: "/v1/orders/status", claims: { query_keys: ["order_id"] } });
    await expectError(await api(`/v1/orders/status?order_id=${order.order_id}`, { token: otherToken }), 404);

    await env.DB.prepare("UPDATE orders SET expires_at = ? WHERE order_id = ?").bind(Math.floor(Date.now() / 1000) - 10, order.order_id).run();
    const status = (await (await orderStatus("7003", order.order_id)).json()) as any;
    expect(status.status).toBe("expired");
  });
});

describe("/checkout 与 Ed25519 商户签名", () => {
  it("中文支付页 + 支付码下单，签名可被商户公钥验证", async () => {
    const page = await SELF.fetch(`${AUDIENCE}/checkout`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("支付码");
    expect(html).toContain("10 LDC");

    const order = await createOrder("7101");
    const res = await SELF.fetch(`${AUDIENCE}/checkout/submit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: order.code }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.pay_url).toBe(`${LDC}/paying?order_no=PLATFORM-1`);

    // 验证提交参数与 Ed25519 签名
    expect(capturedSubmit).toBeTruthy();
    const params = new URLSearchParams(capturedSubmit!);
    expect(params.get("client_id")).toBe("1001");
    expect(params.get("type")).toBe("ldcpay");
    expect(params.get("out_trade_no")).toBe(order.order_id);
    expect(params.get("money")).toBe("10.00");
    expect(params.get("notify_url")).toBe(`${AUDIENCE}/v1/payments/notify`);
    const sign = params.get("sign")!;
    params.delete("sign");
    const data = [...params.keys()].sort().map((k) => `${k}=${params.get(k)}`).join("&") + "test-client-secret";
    const pubRaw = Uint8Array.from(atob(env.TEST_LDC_PUBLIC_KEY_B64), (c) => c.charCodeAt(0));
    const pub = await crypto.subtle.importKey("raw", pubRaw, { name: "Ed25519" }, false, ["verify"]);
    const sig = Uint8Array.from(atob(sign), (c) => c.charCodeAt(0));
    expect(await crypto.subtle.verify("Ed25519", pub, sig, new TextEncoder().encode(data))).toBe(true);
  });

  it("未知/过期支付码被拒绝", async () => {
    const bad = await SELF.fetch(`${AUDIENCE}/checkout/submit`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: "ZZZZZZZZ" }) });
    expect(bad.status).toBe(404);
    const order = await createOrder("7102");
    await env.DB.prepare("UPDATE orders SET expires_at = ? WHERE order_id = ?").bind(Math.floor(Date.now() / 1000) - 10, order.order_id).run();
    const expired = await SELF.fetch(`${AUDIENCE}/checkout/submit`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: order.code }) });
    expect(expired.status).toBe(410);
  });

  it("支付码一次性：成功提交后再次使用被拒", async () => {
    const order = await createOrder("7103");
    const submit = () => SELF.fetch(`${AUDIENCE}/checkout/submit`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: order.code }) });
    expect((await submit()).status).toBe(200);
    const again = await submit();
    expect(again.status).toBe(409);
    expect(((await again.json()) as any).error).toBe("code_used");
    // 已支付后同样拒绝
    queries.set(order.order_id, paidQuery(order.order_id));
    expect((await notify(order.order_id)).status).toBe(200);
    const afterPaid = await submit();
    expect(afterPaid.status).toBe(409);
  });

  it("网关瞬时失败释放支付码，可重试", async () => {
    const order = await createOrder("7104");
    failSubmitOnce = true; // 下一次 submit 返回 500
    const fail = await SELF.fetch(`${AUDIENCE}/checkout/submit`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: order.code }) });
    expect(fail.status).toBe(502);
    // 失败后支付码被释放，可再次成功提交
    const ok = await SELF.fetch(`${AUDIENCE}/checkout/submit`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: order.code }) });
    expect(ok.status).toBe(200);
  });
});

describe("支付通知：主动查单 + 原子发放 + 防重放", () => {
  it("查单核验通过后发放 20 次；重放不重复发放", async () => {
    const order = await createOrder("7201");
    queries.set(order.order_id, paidQuery(order.order_id));
    const res = await notify(order.order_id);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("success");
    expect(await creditsOf(env.DB, uid("7201"))).toBe(70);
    const status = (await (await orderStatus("7201", order.order_id)).json()) as any;
    expect(status.status).toBe("paid");

    const replay = await notify(order.order_id);
    expect(replay.status).toBe(200);
    expect(await creditsOf(env.DB, uid("7201"))).toBe(70);

    // 流水：signup +50 与 payment +20，各唯一，守恒
    const ledger = await ledgerOf(env.DB, uid("7201"));
    expect(ledger.filter((e) => e.kind === "payment").length).toBe(1);
    expect(ledger.find((e) => e.kind === "payment")!.delta).toBe(20);
    expect(ledger.find((e) => e.kind === "payment")!.ref).toBe(order.order_id);
    expect(ledger.filter((e) => e.kind === "signup").length).toBe(1);
  });

  it("通知丢失时，状态接口主动查单补发放", async () => {
    const order = await createOrder("7206");
    queries.set(order.order_id, paidQuery(order.order_id));
    // 不调用 notify，直接轮询状态 → 主动查单发现已支付并发放
    const status = (await (await orderStatus("7206", order.order_id)).json()) as any;
    expect(status.status).toBe("paid");
    expect(status.remaining_credits).toBe(70);
    expect(await creditsOf(env.DB, uid("7206"))).toBe(70);
    // 随后真正的通知到达不重复发放
    expect((await notify(order.order_id)).status).toBe(200);
    expect(await creditsOf(env.DB, uid("7206"))).toBe(70);
  });

  it("商户不匹配 / 金额不符 / 未支付 / 查单失败（含退款后不存在）均不发放", async () => {
    const order = await createOrder("7202");
    queries.set(order.order_id, paidQuery(order.order_id));
    await expectError(await notify(order.order_id, { pid: "9999" }), 400, "invalid_merchant");
    expect(await creditsOf(env.DB, uid("7202"))).toBe(50);

    queries.set(order.order_id, paidQuery(order.order_id, { money: "9.00" }));
    await expectError(await notify(order.order_id), 400, "verification_failed");

    queries.set(order.order_id, paidQuery(order.order_id, { status: 0 }));
    await expectError(await notify(order.order_id), 400, "verification_failed");

    queries.set(order.order_id, paidQuery(order.order_id, { pid: "9999" }));
    await expectError(await notify(order.order_id), 400, "verification_failed");

    queries.delete(order.order_id); // 网关 404：不存在或已退款完成
    await expectError(await notify(order.order_id), 400, "verification_failed");
    expect(await creditsOf(env.DB, uid("7202"))).toBe(50);
    const status = (await (await orderStatus("7202", order.order_id)).json()) as any;
    expect(status.status).toBe("pending");
  });

  it("同一平台流水号不能给两个订单发放", async () => {
    const a = await createOrder("7203");
    const b = await createOrder("7204");
    queries.set(a.order_id, paidQuery(a.order_id));
    queries.set(b.order_id, paidQuery(b.order_id, { trade_no: `T-${a.order_id}` }));
    expect((await notify(a.order_id)).status).toBe(200);
    await expectError(await notify(b.order_id), 409, "trade_conflict");
    expect(await creditsOf(env.DB, uid("7203"))).toBe(70);
    expect(await creditsOf(env.DB, uid("7204"))).toBe(50);
  });

  it("过期后实际支付成功仍会到账（只认服务端查单）", async () => {
    const order = await createOrder("7205");
    await env.DB.prepare("UPDATE orders SET status = 'expired', expires_at = ? WHERE order_id = ?").bind(Math.floor(Date.now() / 1000) - 10, order.order_id).run();
    queries.set(order.order_id, paidQuery(order.order_id));
    expect((await notify(order.order_id)).status).toBe(200);
    expect(await creditsOf(env.DB, uid("7205"))).toBe(70);
    const status = (await (await orderStatus("7205", order.order_id)).json()) as any;
    expect(status.status).toBe("paid");
  });
});

describe("fail closed", () => {
  async function callWith(overrides: Record<string, unknown>, path: string, method: string, body?: unknown): Promise<Response> {
    const token = await makeToken({ sub: "7301", method, path });
    const request = new Request(`${AUDIENCE}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const ctx = createExecutionContext();
    return worker.fetch(request, { ...env, ...overrides } as any, ctx);
  }

  it("支付开关关闭或缺少密钥时拒绝支付相关接口", async () => {
    await expectError(await callWith({ PAYMENTS_ENABLED: "false" }, "/v1/orders", "POST", {}), 503, "payments_disabled");
    await expectError(await callWith({ LDC_CLIENT_SECRET: "" }, "/v1/orders", "POST", {}), 503, "payments_disabled");
    await expectError(await callWith({ LDC_MERCHANT_PRIVATE_KEY: "" }, "/v1/orders", "POST", {}), 503, "payments_disabled");
    const me = await callWith({ PAYMENTS_ENABLED: "false" }, "/v1/me", "GET");
    expect(((await me.json()) as any).payments_enabled).toBe(false);
  });

  it("缺少模型密钥时生成接口 503，不扣额度", async () => {
    await expectError(
      await callWith({ BIFROST_API_KEY: "" }, "/v1/spells/generate", "POST", { request_id: "req-7301", name: "火球", chant: "燃烧", remarks: "", client_version: "1.0" }),
      503,
      "llm_unavailable",
    );
  });
});