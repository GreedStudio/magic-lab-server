import type { PlatformIdentity } from "./auth";
import { nowSeconds, signupGrant, type Env } from "./env";
import { ApiError } from "./http";

export interface UserRow {
  id: string;
  username: string | null;
  credits: number;
}

/**
 * 首次登录赠送额度；身份唯一 (iss, sub)。username 不可得时保持 NULL。
 * 稳态登录只读不写：仅在首次创建或 username 实际变化时才写用户行，避免每次请求都更新。
 */
export async function ensureUser(db: D1Database, env: Env, identity: PlatformIdentity): Promise<UserRow> {
  let row = await db
    .prepare("SELECT id, username, credits FROM users WHERE id = ?")
    .bind(identity.userId)
    .first<UserRow>();
  if (!row) {
    const now = nowSeconds();
    // 并发首登用 DO NOTHING 兜底，随后重读；赠送额度由 INSERT 触发流水。
    await db
      .prepare(
        `INSERT INTO users (id, iss, sub, username, credits, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
      )
      .bind(identity.userId, identity.iss, identity.sub, identity.username ?? null, signupGrant(env), now, now)
      .run();
    row = await db
      .prepare("SELECT id, username, credits FROM users WHERE id = ?")
      .bind(identity.userId)
      .first<UserRow>();
    if (!row) throw new ApiError(500, "internal", "用户初始化失败");
    return row;
  }
  if (identity.username && row.username !== identity.username) {
    await db
      .prepare("UPDATE users SET username = ? WHERE id = ? AND username IS NOT ?")
      .bind(identity.username, identity.userId, identity.username)
      .run();
    row.username = identity.username;
  }
  return row;
}

/** 固定窗口限速（每 60 秒），原子 upsert + RETURNING。 */
export async function checkRate(db: D1Database, key: string, limit: number): Promise<void> {
  const windowStart = Math.floor(nowSeconds() / 60) * 60;
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)
       ON CONFLICT (key) DO UPDATE SET
         count = CASE WHEN rate_limits.window_start = excluded.window_start THEN rate_limits.count + 1 ELSE 1 END,
         window_start = excluded.window_start
       RETURNING count`,
    )
    .bind(key, windowStart)
    .first<{ count: number }>();
  if (row && row.count > limit) {
    throw new ApiError(429, "rate_limited", "请求过于频繁，请稍后再试", { "Retry-After": "60" });
  }
}