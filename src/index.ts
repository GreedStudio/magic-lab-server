import { recordStartup } from "./startup";
import { SpellTiming } from "./spell-timing";
import { verifyPlaytest } from "./playtest";
import { board } from "./board";
// Magic Lab API — 单入口 Worker。
// Linux.do 上架要求沙箱与生产同一 ZIP、同一端点：
// 平台 JWT 严格验签后按 channel claim 选择 DB（production）或 SANDBOX_DB（sandbox）。
// /checkout 与支付通知仅服务生产库；沙箱无真实支付。
import { verifyPlatformRequest } from "./auth";
import { checkRate, ensureUser } from "./db";
import { dbFor, paymentsEnabled, type Env } from "./env";
import { ApiError, corsHeaders, errorResponse, isRecord, json, readJsonBody } from "./http";
import { handleLibraryGet, handleLibraryPut, readLibrary } from "./library";
import { handleCheckoutSubmit, handleCreateOrder, handleNotify, handleOrderStatus, checkoutPage } from "./orders";
import { handleGenerate, handleResult, runCleanup } from "./spells";

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const preview = url.pathname.startsWith("/playtest/");
    const path = preview ? url.pathname.slice("/playtest".length) : url.pathname;
    const operation = request.method === "POST" && path === "/v1/spells/generate" ? "generate"
      : request.method === "GET" && path === "/v1/spells/result" ? "result" : null;
    const colo = request.cf?.colo;
    const timing = operation ? new SpellTiming(operation, typeof colo === "string" ? colo : undefined) : undefined;
    let response: Response;
    try {
      response = await route(request, env, url, timing);
    } catch (err) {
      response = errorResponse(env, err);
    }
    timing?.finish(response);
    return response;
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runCleanup(env));
  },
};

async function route(request: Request, env: Env, url: URL, timing?: SpellTiming): Promise<Response> {
  let path = url.pathname;
  const method = request.method.toUpperCase();

  // 浏览器 CORS 预检不要求 JWT；其余 OPTIONS 仍按平台身份验签
  if (method === "OPTIONS" && request.headers.has("Access-Control-Request-Method")) {
    return new Response(null, { status: 204, headers: corsHeaders(env) });
  }

  if (path === "/healthz" && method === "GET") {
    return json(env, 200, { ok: true });
  }

  // ---- 公开支付入口（仅生产库；沙箱无真实支付） ----
  if (path === "/checkout" && method === "GET") {
    if (!paymentsEnabled(env)) throw new ApiError(503, "payments_disabled", "支付服务未开启");
    return checkoutPage();
  }
  if (path === "/checkout/submit" && method === "POST") {
    return handleCheckoutSubmit(env, request, await readJsonBody(request, 4096));
  }
  if (path === "/v1/payments/notify" && (method === "GET" || method === "POST")) {
    return handleNotify(env, request);
  }

  // The standard endpoints always verify the Linux DO JWT. The signed
  // gateway is limited to a separate allowlist and a fixed subject.
  const preview = path.startsWith("/playtest/");
  let identity;
  if (preview) {
    path = path.slice("/playtest".length);
    ({ identity, request } = await verifyPlaytest(env, request, url, path));
  } else {
    identity = await verifyPlatformRequest(env, request);
  }
  const db = dbFor(env, identity.channel);
  if (path === "/v1/telemetry") {
    if (method !== "POST") throw new ApiError(405, "method_not_allowed", "仅允许 POST");
    return recordStartup(env, db, identity, preview, await readJsonBody(request, 2048));
  }
  if (!preview && path === "/v1/profile" && method === "PUT") {
    // SDK display metadata only. The signed subject is the sole database key.
    const data = await readJsonBody(request, 512);
    if (!isRecord(data) || data.id !== identity.sub || typeof data.username !== "string" ||
        !/^[\p{L}\p{N}_][\p{L}\p{N}\p{M}_.-]{0,63}$/u.test(data.username) ||
        Object.keys(data).some(k => k !== "id" && k !== "username")) {
      throw new ApiError(400, "invalid_profile", "用户资料与当前账号不匹配");
    }
    await checkRate(db, "profile:" + identity.userId, 10);
    const profile = await ensureUser(db, env, { ...identity, username: identity.username ?? data.username });
    return json(env, 200, { user: { id: identity.sub, username: profile.username } });
  }
  timing?.identify(preview ? "playtest" : identity.channel);
  const user = await ensureUser(db, preview ? { ...env, SIGNUP_GRANT: env.PLAYTEST_SIGNUP_GRANT || env.SIGNUP_GRANT } : env, identity);

  if (path === "/v1/board" && method === "POST") {
    return board(env, db, user.id, await readJsonBody(request, 965000));
  }
  if ((path === "/v1/me" || path === "/v1/bootstrap") && method === "GET") {
    const userBody: Record<string, unknown> = { id: identity.sub };
    if (user.username) userBody.username = user.username;
    return json(env, 200, {
      user: userBody,
      ...(path === "/v1/bootstrap" ? { library: await readLibrary(db, user.id) } : {}),
      remaining_credits: user.credits,
      payments_enabled: !preview && identity.channel === "production" && paymentsEnabled(env),
    });
  }

  if (path === "/v1/spells/generate" && method === "POST") {
    timing?.begin("input");
    return handleGenerate(env, db, user.id, await readJsonBody(request, 8192), timing);
  }
  if (path === "/v1/spells/result" && method === "GET") {
    timing?.begin("input");
    return handleResult(env, db, user.id, url.searchParams.get("request_id"), timing);
  }

  if (path === "/v1/library" && method === "GET") {
    return handleLibraryGet(env, db, user.id);
  }
  if (path === "/v1/library" && method === "PUT") {
    return handleLibraryPut(env, db, user.id, await readJsonBody(request));
  }

  if (path === "/v1/orders" && method === "POST") {
    if (identity.channel !== "production") {
      throw new ApiError(503, "payments_unavailable", "沙箱环境无真实支付");
    }
    return handleCreateOrder(env, db, user.id, await readJsonBody(request, 4096));
  }
  if (path === "/v1/orders/status" && method === "GET") {
    if (identity.channel !== "production") {
      throw new ApiError(503, "payments_unavailable", "沙箱环境无真实支付");
    }
    return handleOrderStatus(env, db, user.id, url.searchParams.get("order_id"));
  }

  throw new ApiError(404, "not_found", "接口不存在");
}