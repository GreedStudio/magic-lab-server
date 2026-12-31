// 魔法书云同步：仅收藏条目 + 快捷栏，revision 乐观锁。
import { nowSeconds, num, type Env } from "./env";
import { decodeGraph } from "./graph";
import { ApiError, isRecord, json, requireGraphClient } from "./http";
import { checkRate } from "./db";

const MAX_ENTRIES = 200;
const MAX_SLOTS = 5;
const MAX_ENTRY_BYTES = 16384;
const MAX_PAYLOAD_BYTES = 262144;

function safeId(id: unknown): id is string {
  return typeof id === "string" && id.length > 1 && id.length < 32 && /^[pu][0-9]+$/.test(id);
}

export async function readLibrary(db: D1Database, userId: string) {
  const row = await db
    .prepare("SELECT revision, entries_json, slots_json FROM libraries WHERE user_id = ?")
    .bind(userId)
    .first<{ revision: number; entries_json: string; slots_json: string }>();
  if (!row) return { revision: 0, entries: [], slots: [] };
  return { revision: row.revision, entries: JSON.parse(row.entries_json), slots: JSON.parse(row.slots_json) };
}

export async function handleLibraryGet(env: Env, db: D1Database, userId: string): Promise<Response> {
  return json(env, 200, await readLibrary(db, userId));
}

export async function handleLibraryPut(env: Env, db: D1Database, userId: string, body: unknown): Promise<Response> {
  await checkRate(db, `library:${userId}`, num(env.RATE_LIMIT_LIBRARY, 30));
  if (!isRecord(body)) throw new ApiError(400, "invalid_request", "请求体必须是 JSON 对象");
  requireGraphClient(body.client_version);
  for (const k of Object.keys(body)) {
    if (!["revision", "entries", "slots", "client_version"].includes(k)) throw new ApiError(400, "invalid_request", `不支持的字段：${k}`);
  }
  const { revision, entries, slots } = body;
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 0) {
    throw new ApiError(400, "invalid_request", "revision 必须是非负整数");
  }
  if (!Array.isArray(entries) || entries.length > MAX_ENTRIES) {
    throw new ApiError(400, "invalid_request", `entries 需为数组且不超过 ${MAX_ENTRIES} 条`);
  }
  const seen = new Set<string>();
  for (const item of entries) {
    if (!isRecord(item) || !safeId(item.id) || !item.id.startsWith("u")) throw new ApiError(400, "invalid_request", "条目 id 无效");
    if (seen.has(item.id)) throw new ApiError(400, "invalid_request", "条目 id 重复");
    seen.add(item.id);
    if (JSON.stringify(item).length > MAX_ENTRY_BYTES) throw new ApiError(413, "payload_too_large", "单条收藏过大");
    if (!isRecord(item.raw) || item.raw.schema_version !== 3 || !decodeGraph(item.raw.design, true)) {
      throw new ApiError(400, "invalid_design", "只允许保存有效的新版魔法。");
    }
  }
  if (!Array.isArray(slots) || slots.length > MAX_SLOTS || !slots.every(id => id === "" || safeId(id))) {
    throw new ApiError(400, "invalid_request", `slots 需为不超过 ${MAX_SLOTS} 个合法 ID 的数组`);
  }
  const entriesJson = JSON.stringify(entries);
  const slotsJson = JSON.stringify(slots);
  if (entriesJson.length + slotsJson.length > MAX_PAYLOAD_BYTES) {
    throw new ApiError(413, "payload_too_large", "魔法书数据过大");
  }

  const now = nowSeconds();
  const existing = await db.prepare("SELECT revision FROM libraries WHERE user_id = ?").bind(userId).first<{ revision: number }>();
  if (existing) {
    const res = await db
      .prepare("UPDATE libraries SET revision = revision + 1, entries_json = ?, slots_json = ?, updated_at = ? WHERE user_id = ? AND revision = ?")
      .bind(entriesJson, slotsJson, now, userId, revision)
      .run();
    if (res.meta.changes !== 1) throw new ApiError(409, "revision_conflict", "魔法书已被其他设备更新，请刷新后重试");
    return json(env, 200, { revision: existing.revision + 1 });
  }
  if (revision !== 0) throw new ApiError(409, "revision_conflict", "魔法书已被其他设备更新，请刷新后重试");
  const res = await db
    .prepare("INSERT INTO libraries (user_id, revision, entries_json, slots_json, updated_at) VALUES (?, 1, ?, ?, ?) ON CONFLICT (user_id) DO NOTHING")
    .bind(userId, entriesJson, slotsJson, now)
    .run();
  if (res.meta.changes !== 1) throw new ApiError(409, "revision_conflict", "魔法书已被其他设备更新，请刷新后重试");
  return json(env, 200, { revision: 1 });
}