// LDC（Linux DO Credit）官方 ldcpay 支付：
// - Ed25519 商户签名（参数 ASCII 排序 k=v&… + Client Secret 拼接，Base64 签名）
// - /checkout 中文支付页 + 一次性随机支付码
// - /v1/payments/notify 只作为触发信号，主动查单核验金额/商户/状态/唯一流水后原子发放
// 仅生产环境可用；仅在 PAYMENTS_ENABLED 为 true 时开放，缺少任何密钥 fail closed。
import { nowSeconds, num, orderAmount, orderCredits, paymentsEnabled, type Env } from "./env";
import { ApiError, base64Decode, base64Encode, readText, readJsonBody, clientIp, isRecord, json, randomCode, randomToken } from "./http";
import { checkRate } from "./db";

const ORDER_NAME = "大魔法师 灵力 ×20";

function requirePayments(env: Env): void {
  if (!paymentsEnabled(env)) {
    throw new ApiError(503, "payments_disabled", "支付服务未开启");
  }
}

// ---------- Ed25519 商户签名 ----------

let cachedKey: { secret: string; key: CryptoKey } | null = null;

const PKCS8_ED25519_PREFIX = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);

async function merchantKey(env: Env): Promise<CryptoKey> {
  const secret = env.LDC_MERCHANT_PRIVATE_KEY!;
  if (cachedKey && cachedKey.secret === secret) return cachedKey.key;
  let der: Uint8Array;
  if (secret.includes("-----BEGIN")) {
    const b64 = secret.replace(/-----[A-Z ]-----/g, "").replace(/\s+/g, "");
    der = base64Decode(b64);
  } else {
    const raw = base64Decode(secret.trim());
    if (raw.length === 32) {
      der = new Uint8Array(PKCS8_ED25519_PREFIX.length + 32);
      der.set(PKCS8_ED25519_PREFIX);
      der.set(raw, PKCS8_ED25519_PREFIX.length);
    } else {
      der = raw; // PKCS8 DER
    }
  }
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "Ed25519" }, false, ["sign"]);
  cachedKey = { secret, key };
  return key;
}

export async function signParams(env: Env, params: Record<string, string>): Promise<string> {
  const data =
    Object.keys(params)
      .filter((k) => k !== "sign" && params[k] !== "")
      .sort()
      .map((k) => `${k}=${params[k]}`)
      .join("&") + env.LDC_CLIENT_SECRET;
  const signature = await crypto.subtle.sign("Ed25519", await merchantKey(env), new TextEncoder().encode(data));
  return base64Encode(new Uint8Array(signature));
}

// ---------- LDC 网关 ----------

/** 发起积分流转，返回平台认证页 URL。 */
async function submitToLdc(env: Env, orderId: string): Promise<string> {
  const notifyUrl = `${env.PUBLIC_ORIGIN}/v1/payments/notify`;
  const params: Record<string, string> = {
    client_id: env.LDC_CLIENT_ID,
    type: "ldcpay",
    out_trade_no: orderId,
    money: orderAmount(env),
    order_name: ORDER_NAME,
    notify_url: notifyUrl,
  };
  params.sign = await signParams(env, params);
  const response = await fetch(`${env.LDC_GATEWAY}/pay/submit.php`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
  });
  const location = response.headers.get("Location");
  if (response.status >= 300 && response.status < 400 && location) {
    if (!location.startsWith("https://credit.linux.do/")) {
      throw new ApiError(502, "payment_gateway", "支付网关返回了非法跳转");
    }
    return location;
  }
  let message = "支付网关拒绝请求";
  try {
    const body = (await response.json()) as { error_msg?: string };
    if (body && typeof body.error_msg === "string" && body.error_msg) message = body.error_msg;
  } catch {
    /* ignore */
  }
  throw new ApiError(502, "payment_gateway", message);
}

interface LdcOrder {
  code: number;
  trade_no: string;
  out_trade_no: string;
  pid: string;
  money: string;
  status: number;
}

/** 主动查单（服务端凭据），绝不信任通知正文。禁止重定向，避免把 key 转发到第三方；不记录含 key 的 URL。 */
async function queryLdcOrder(env: Env, orderId: string): Promise<LdcOrder | null> {
  const params = new URLSearchParams({
    act: "order",
    pid: env.LDC_CLIENT_ID,
    key: env.LDC_CLIENT_SECRET!,
    out_trade_no: orderId,
  });
  let response: Response;
  try {
    response = await fetch(`${env.LDC_GATEWAY}/api.php?${params}`, {
      signal: AbortSignal.timeout(15000),
      redirect: "manual",
    });
  } catch {
    return null;
  }
  if (response.status >= 300 && response.status < 400) return null; // 拒绝重定向
  if (!response.ok) return null;
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return null;
  }
  if (!isRecord(body) || Number(body.code) !== 1) return null;
  return {
    code: Number(body.code),
    trade_no: String(body.trade_no ?? ""),
    out_trade_no: String(body.out_trade_no ?? ""),
    pid: String(body.pid ?? ""),
    money: String(body.money ?? ""),
    status: Number(body.status),
  };
}

// ---------- 订单接口 ----------

interface OrderRow {
  order_id: string;
  user_id: string;
  code: string;
  amount: string;
  credits: number;
  status: "pending" | "paid" | "expired";
  trade_no: string | null;
  credited: number;
  code_used: number;
  expires_at: number;
}

type GrantOutcome = "granted" | "already" | "not_paid" | "conflict";

/**
 * 主动查单核验后原子发放（通知与状态查询共用）。
 * 金额/商户/状态/唯一流水全部以网关查单结果为准；trade_no 全局唯一 + credited 标志防重放。
 */
async function grantIfPaid(env: Env, order: OrderRow): Promise<GrantOutcome> {
  if (order.status === "paid" && order.credited === 1) return "already";
  const queried = await queryLdcOrder(env, order.order_id);
  if (
    !queried ||
    queried.status !== 1 ||
    queried.pid !== env.LDC_CLIENT_ID ||
    queried.out_trade_no !== order.order_id ||
    Number(queried.money) !== Number(order.amount) ||
    !queried.trade_no ||
    queried.trade_no.length > 128
  ) {
    return "not_paid";
  }
  const now = nowSeconds();
  try {
    await env.DB.batch([
      env.DB.prepare("UPDATE orders SET status = 'paid', trade_no = ?, paid_at = ? WHERE order_id = ? AND status IN ('pending', 'expired')").bind(queried.trade_no, now, order.order_id),
      env.DB.prepare(
        `UPDATE users SET credits = credits + ?, updated_at = ?
         WHERE id = (SELECT user_id FROM orders WHERE order_id = ?)
         AND EXISTS (SELECT 1 FROM orders WHERE order_id = ? AND status = 'paid' AND credited = 0)`,
      ).bind(order.credits, now, order.order_id, order.order_id),
      env.DB.prepare("UPDATE orders SET credited = 1 WHERE order_id = ? AND status = 'paid' AND credited = 0").bind(order.order_id),
    ]);
  } catch {
    // trade_no 全局唯一：同一流水重复发放会被拒绝并整体回滚。不记录含敏感参数的细节。
    return "conflict";
  }
  return "granted";
}

export async function handleCreateOrder(env: Env, db: D1Database, userId: string, body: unknown): Promise<Response> {
  requirePayments(env);
  if (!isRecord(body) || Object.keys(body).length !== 0) {
    throw new ApiError(400, "invalid_request", "请求体必须是空 JSON 对象");
  }
  await checkRate(db, `orders:${userId}`, num(env.RATE_LIMIT_ORDERS, 5));
  const now = nowSeconds();
  const expiresAt = now + num(env.ORDER_TTL_SECONDS, 900);
  const orderId = `ml-${randomToken(12)}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const code = randomCode(8);
    try {
      await db
        .prepare("INSERT INTO orders (order_id, user_id, code, amount, credits, status, credited, expires_at, created_at) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?)")
        .bind(orderId, userId, code, orderAmount(env), orderCredits(env), expiresAt, now)
        .run();
      return json(env, 200, { order_id: orderId, code, expires_at: new Date(expiresAt * 1000).toISOString() });
    } catch (err) {
      if (attempt === 2) throw err;
    }
  }
  throw new ApiError(500, "internal", "订单创建失败");
}

export async function handleOrderStatus(env: Env, db: D1Database, userId: string, orderId: string | null): Promise<Response> {
  if (!orderId || !/^ml-[a-f0-9]{24}$/.test(orderId)) throw new ApiError(400, "invalid_request", "order_id 无效");
  const row = await db.prepare("SELECT * FROM orders WHERE order_id = ? AND user_id = ?").bind(orderId, userId).first<OrderRow>();
  if (!row) throw new ApiError(404, "not_found", "未找到该订单");
  if (row.status === "pending" && row.expires_at < nowSeconds()) {
    await db.prepare("UPDATE orders SET status = 'expired' WHERE order_id = ? AND status = 'pending'").bind(orderId).run();
    row.status = "expired";
  }
  // 主动查单兜底：即使异步通知丢失，轮询状态也能发现已支付并发放。
  if (row.status !== "paid" && paymentsEnabled(env)) {
    await checkRate(db, `status:${userId}`, 15);
    const outcome = await grantIfPaid(env, row);
    if (outcome === "granted" || outcome === "already") row.status = "paid";
  }
  const credits = await db.prepare("SELECT credits FROM users WHERE id = ?").bind(userId).first<{ credits: number }>();
  return json(env, 200, { status: row.status, remaining_credits: credits?.credits ?? 0 });
}

// ---------- /checkout ----------

export function checkoutPage(): Response {
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>大魔法师 · 补充灵力</title>
<style>
  body { font-family: system-ui, sans-serif; background: #14121f; color: #eee; display: flex; min-height: 100vh; align-items: center; justify-content: center; margin: 0; }
  .card { background: #201d33; border: 1px solid #3a3560; border-radius: 14px; padding: 32px; width: min(420px, 90vw); }
  h1 { font-size: 20px; margin: 0 0 8px; }
  p { color: #aaa; font-size: 14px; line-height: 1.6; }
  input { width: 100%; box-sizing: border-box; padding: 12px; font-size: 18px; letter-spacing: 4px; text-transform: uppercase; border-radius: 8px; border: 1px solid #55507e; background: #14121f; color: #fff; }
  button { margin-top: 16px; width: 100%; padding: 12px; font-size: 16px; border: 0; border-radius: 8px; background: #7c6cf0; color: #fff; cursor: pointer; }
  button:disabled { opacity: .5; }
  #msg { margin-top: 14px; font-size: 14px; min-height: 20px; }
  .ok { color: #8ce99a; } .err { color: #ff8787; }
  a { color: #b197fc; }
</style>
</head>
<body>
<div class="card">
  <h1>补充灵力</h1>
  <p>支付 <strong>10 LDC</strong>，兑换 <strong>20 点灵力</strong>。普通创造消耗 1 点，随机创造消耗 2 点。已创造的魔法可免费反复施放。<br>请输入游戏内生成的一次性支付码（订单 15 分钟内有效）。</p>
  <input id="code" maxlength="16" placeholder="例如 AB3K9MXT" autocomplete="off">
  <button id="go">前往支付</button>
  <div id="msg"></div>
</div>
<script>
  const go = document.getElementById('go'), code = document.getElementById('code'), msg = document.getElementById('msg');
  go.addEventListener('click', async () => {
    msg.textContent = ''; msg.className = '';
    go.disabled = true;
    try {
      const res = await fetch('/checkout/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: code.value.trim().toUpperCase() }) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || '请求失败');
      msg.className = 'ok';
      msg.textContent = "订单已创建，即将前往 LDC。";
      location.href = data.pay_url;
    } catch (e) {
      msg.className = 'err'; msg.textContent = e.message;
    } finally { go.disabled = false; }
  });
</script>
</body>
</html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

export async function handleCheckoutSubmit(env: Env, request: Request, body: unknown): Promise<Response> {
  requirePayments(env);
  await checkRate(env.DB, `checkout:${clientIp(request)}`, num(env.RATE_LIMIT_CHECKOUT, 10));
  if (!isRecord(body) || typeof body.code !== "string" || !/^[A-Z2-9]{4,16}$/.test(body.code)) {
    throw new ApiError(400, "invalid_request", "支付码无效");
  }
  const row = await env.DB.prepare("SELECT * FROM orders WHERE code = ?").bind(body.code).first<OrderRow>();
  if (!row) throw new ApiError(404, "order_not_found", "支付码不存在或已使用");
  if (row.status === "paid") throw new ApiError(409, "order_paid", "该订单已支付");
  if (row.status === "expired" || row.expires_at < nowSeconds()) {
    throw new ApiError(410, "order_expired", "订单已过期，请在游戏内重新创建");
  }
  // 支付码一次性：原子认领，认领失败说明已被使用。
  const claim = await env.DB
    .prepare("UPDATE orders SET code_used = 1 WHERE order_id = ? AND code_used = 0 AND status = 'pending' AND expires_at >= ?")
    .bind(row.order_id, nowSeconds())
    .run();
  if (claim.meta.changes !== 1) throw new ApiError(409, "code_used", "支付码已使用，请在游戏内重新创建订单");
  try {
    const payUrl = await submitToLdc(env, row.order_id);
    return json(env, 200, { order_id: row.order_id, pay_url: payUrl, expires_at: new Date(row.expires_at * 1000).toISOString() });
  } catch (err) {
    // 网关瞬时失败时释放支付码，允许用户重试；成功后仍是一次性。
    await env.DB.prepare("UPDATE orders SET code_used = 0 WHERE order_id = ? AND status = 'pending'").bind(row.order_id).run();
    throw err;
  }
}

// ---------- 支付通知（仅生产库） ----------

/**
 * 通知只是触发信号：核验商户归属后主动查单，
 * 金额、商户、状态、唯一流水全部以网关查单结果为准，原子发放。
 */
export async function handleNotify(env: Env, request: Request): Promise<Response> {
  requirePayments(env);
  await checkRate(env.DB, `notify:${clientIp(request)}`, num(env.RATE_LIMIT_NOTIFY, 30));
  let params: URLSearchParams;
  if (request.method === "GET") {
    params = new URL(request.url).searchParams;
  } else {
    const contentType = request.headers.get("Content-Type") ?? "";
    if (contentType.includes("application/json")) {
      const body = await readJsonBody(request, 8192);
      if (!isRecord(body)) throw new ApiError(400, "invalid_request", "通知体无效");
      params = new URLSearchParams();
      for (const [k, v] of Object.entries(body)) if (typeof v === "string" || typeof v === "number") params.set(k, String(v));
    } else {
      params = new URLSearchParams(await readText(request, 8192));
    }
  }
  const pid = params.get("pid") ?? params.get("client_id") ?? "";
  const outTradeNo = params.get("out_trade_no") ?? "";
  if (pid !== env.LDC_CLIENT_ID) throw new ApiError(400, "invalid_merchant", "商户不匹配");
  if (!/^ml-[a-f0-9]{24}$/.test(outTradeNo)) throw new ApiError(400, "invalid_request", "业务单号无效");
  const order = await env.DB.prepare("SELECT * FROM orders WHERE order_id = ?").bind(outTradeNo).first<OrderRow>();
  if (!order) throw new ApiError(400, "unknown_order", "订单不存在");

  const outcome = await grantIfPaid(env, order);
  if (outcome === "granted" || outcome === "already") {
    return new Response("success", { headers: { "Content-Type": "text/plain" } });
  }
  if (outcome === "conflict") throw new ApiError(409, "trade_conflict", "流水冲突，未发放");
  throw new ApiError(400, "verification_failed", "查单核验未通过");
}