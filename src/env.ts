export interface Env {
  DB: D1Database; // production (channel=production)
  SANDBOX_DB: D1Database; // sandbox (channel=sandbox)

  COMMUNITY_ORIGIN: string;
  JWKS_URL: string;
  APP_ID: string;
  PUBLIC_ORIGIN: string;
  PLAYTEST_PUBLIC_KEY?: string;
  PLAYTEST_ISSUER?: string;
  PLAYTEST_SUBJECT?: string;
  PLAYTEST_SIGNUP_GRANT?: string;
  TELEMETRY_EXCLUDE_USERNAME?: string;

  LLM_URL: string;
  LLM_MODEL: string;
  LLM_TIMEOUT_MS?: string;
  LLM_MAX_TOKENS?: string;
  SPELL_LEASE_SECONDS?: string;
  SIGNUP_GRANT?: string;

  PAYMENTS_ENABLED: string;
  LDC_GATEWAY: string;
  LDC_CLIENT_ID: string;
  ORDER_AMOUNT?: string;
  ORDER_CREDITS?: string;
  ORDER_TTL_SECONDS?: string;

  RATE_LIMIT_GENERATE?: string;
  RATE_LIMIT_ORDERS?: string;
  RATE_LIMIT_CHECKOUT?: string;
  RATE_LIMIT_NOTIFY?: string;
  RATE_LIMIT_LIBRARY?: string;

  // Secrets (wrangler secret put / .dev.vars)
  BIFROST_API_KEY?: string;
  LDC_CLIENT_SECRET?: string;
  LDC_MERCHANT_PRIVATE_KEY?: string;
}

export type Channel = "production" | "sandbox";

export function dbFor(env: Env, channel: Channel): D1Database {
  return channel === "production" ? env.DB : env.SANDBOX_DB;
}

export function num(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** 支付仅生产可用；默认关闭，缺少任何密钥时 fail closed。 */
export function paymentsEnabled(env: Env): boolean {
  return (
    env.PAYMENTS_ENABLED === "true" &&
    !!env.LDC_CLIENT_ID &&
    !!env.LDC_CLIENT_SECRET &&
    !!env.LDC_MERCHANT_PRIVATE_KEY
  );
}

export function orderAmount(env: Env): string {
  return env.ORDER_AMOUNT ?? "10.00";
}

export function orderCredits(env: Env): number {
  return num(env.ORDER_CREDITS, 20);
}

export function signupGrant(env: Env): number {
  return num(env.SIGNUP_GRANT, 50);
}

export function leaseSeconds(env: Env): number {
  return num(env.SPELL_LEASE_SECONDS, 120);
}

export function llmMaxTokens(env: Env): number {
  return num(env.LLM_MAX_TOKENS, 8192);
}

/** 保留策略（秒）：限速窗口 1h、流水 90d、终态订单/请求 30d，避免存储无限增长。 */
export const RETENTION = {
  startup: 14 * 86400,
  rateWindow: 3600,
  ledger: 90 * 86400,
  orders: 30 * 86400,
  spellRequests: 30 * 86400,
} as const;