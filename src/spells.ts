import { randomRequest, readRandomSpell } from "./inspiration";
import type { SpellTiming } from "./spell-timing";
// 技能生成：预占原子扣减、幂等去重、防迟到结果、失败仅退一次、定时清理。
import { jsonrepair } from "jsonrepair";
import { expanded, normalizeDraft, previousDesign } from "./composition";
import { expandGraph, grade } from "./graph-wire";
import { graphRequest, decodeGraph, decodeModelGraph, directorFor, type Director, correctionFor, rejectionDetail, type Correction } from "./graph";
import { requireGraphClient } from "./http";
import { cleanReview, type FlowMaterial } from "./flow-validate";
import { leaseSeconds, llmMaxTokens, nowSeconds, num, RETENTION, type Env } from "./env";
import { ApiError, isRecord, json, randomToken, sha256Hex } from "./http";
import { checkRate } from "./db";

export interface SpellRow {
  user_id: string;
  request_id: string;
  content_hash: string;
  status: "processing" | "succeeded" | "failed";
  attempt_token: string;
  lease_expires_at: number;
  refunded: number;
  spell_json: string | null;
  error_code: string | null;
}

const ERROR_MESSAGES: Record<string, string> = {
  no_credits: "额度不足",
  llm_error: "模型服务暂时不可用，请稍后重试",
  llm_timeout: "生成超时，灵力已退回，请稍后重试",
  llm_rate_limited: "模型服务繁忙，请稍后重试",
  invalid_output: "模型输出未通过魔法格式校验",
  lease_expired: "生成任务超时，已退回额度",
};

function failMessage(code: string | null): string {
  return ERROR_MESSAGES[code ?? ""] ?? "生成失败，请稍后重试";
}

async function getRow(db: D1Database, userId: string, requestId: string): Promise<SpellRow | null> {
  return db
    .prepare("SELECT * FROM spell_requests WHERE user_id = ? AND request_id = ?")
    .bind(userId, requestId)
    .first<SpellRow>();
}

async function remaining(db: D1Database, userId: string): Promise<number> {
  const row = await db.prepare("SELECT credits FROM users WHERE id = ?").bind(userId).first<{ credits: number }>();
  return row?.credits ?? 0;
}

/** 仅当本次 attempt 仍持有 processing 预占时提交；迟到/被重占的结果直接丢弃。 */
export async function commitSpell(db: D1Database, userId: string, requestId: string, token: string, spellJson: string): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE spell_requests SET status = 'succeeded', spell_json = ?, error_code = NULL, updated_at = ?
       WHERE user_id = ? AND request_id = ? AND status = 'processing' AND attempt_token = ?`,
    )
    .bind(spellJson, nowSeconds(), userId, requestId, token)
    .run();
  return res.meta.changes === 1;
}

/**
 * 失败收尾：processing→failed 与退款在同一事务（D1 batch）内，
 * 且退款以 attempt_token + refunded=0 为条件 —— 无论并发、重放还是迟到，最多退一次。
 */
export async function failAndRefund(db: D1Database, userId: string, requestId: string, token: string, errorCode: string): Promise<boolean> {
  const now = nowSeconds();
  // Refund the original debit, even for expired jobs from another Worker
  // version. Legacy jobs predating the ledger always cost one credit.
  const results = await db.batch([
    db
      .prepare(
        `UPDATE spell_requests SET status = 'failed', error_code = ?, updated_at = ?
         WHERE user_id = ? AND request_id = ? AND status = 'processing' AND attempt_token = ?`,
      )
      .bind(errorCode, now, userId, requestId, token),
    db
      .prepare(
        `UPDATE users SET credits = credits + COALESCE((
           SELECT -delta FROM credit_ledger WHERE user_id = ? AND kind = 'generate' AND ref = ?
         ), 1), updated_at = ?
         WHERE id = ? AND EXISTS (
           SELECT 1 FROM spell_requests WHERE user_id = ? AND request_id = ? AND status = 'failed' AND refunded = 0 AND attempt_token = ?
         )`,
      )
      .bind(userId, requestId + ":" + token, now, userId, userId, requestId, token),
    db
      .prepare(
        `UPDATE spell_requests SET refunded = 1
         WHERE user_id = ? AND request_id = ? AND status = 'failed' AND refunded = 0 AND attempt_token = ?`,
      )
      .bind(userId, requestId, token),
  ]);
  return results[0].meta.changes === 1;
}

/**
 * 原子预占/重占：状态写入与扣减在同一 D1 batch（单事务）内完成，
 * 崩溃不会出现“扣了款却没任务”或“有任务却没扣款”的中间态。
 * 第二句扣减以本次随机 attempt_token 的 processing 任务为 EXISTS 条件，
 * 只有第一句真正写入/重占成功时才会扣减。同一用户至多一个 processing。
 * 返回本次持有的 attempt_token；未持有返回 null。
 */
async function reserveAtomic(
  db: D1Database,
  userId: string,
  requestId: string,
  contentHash: string,
  cost: number,
  lease: number,
  now: number,
  reclaimFrom: SpellRow | null,
): Promise<string | null> {
  const token = randomToken();
  const charge = db.prepare(
    `UPDATE users SET credits = credits - ?, updated_at = ?
     WHERE id = ? AND credits >= ? AND EXISTS (
       SELECT 1 FROM spell_requests WHERE user_id = ? AND request_id = ? AND status = 'processing' AND attempt_token = ?
     )`,
  );
  let head;
  if (!reclaimFrom) {
    // 新请求：INSERT…SELECT 仅在余额充足且该用户无 processing 时写入；同 ID 冲突 DO NOTHING。
    head = db
      .prepare(
        `INSERT INTO spell_requests (user_id, request_id, content_hash, status, attempt_token, lease_expires_at, refunded, created_at, updated_at)
         SELECT ?, ?, ?, 'processing', ?, ?, 0, ?, ?
         WHERE (SELECT credits FROM users WHERE id = ?) >= ?
           AND NOT EXISTS (SELECT 1 FROM spell_requests WHERE user_id = ? AND status = 'processing')
         ON CONFLICT (user_id, request_id) DO NOTHING`,
      )
      .bind(userId, requestId, contentHash, token, lease, now, now, userId, cost, userId);
  } else {
    // 失败重试：failed→processing 守卫转换（旧 token + 余额 + 无其它 processing），与扣减同事务。
    head = db
      .prepare(
        `UPDATE spell_requests SET status = 'processing', attempt_token = ?, lease_expires_at = ?, refunded = 0, error_code = NULL, updated_at = ?
         WHERE user_id = ? AND request_id = ? AND status = 'failed' AND attempt_token = ?
           AND (SELECT credits FROM users WHERE id = ?) >= ?
           AND NOT EXISTS (SELECT 1 FROM spell_requests WHERE user_id = ? AND status = 'processing')`,
      )
      .bind(token, lease, now, userId, requestId, reclaimFrom.attempt_token, userId, cost, userId);
  }
  const results = await db.batch([head, charge.bind(cost, now, userId, cost, userId, requestId, token)]);
  // 注意：D1 的 meta.changes 会把 trigger 连带写入的行也计入。
  // charge 更新 users 会触发 ledger_generate 流水插入（1 用户行 + 1 流水行 = 2），
  // 因此必须用 > 0 判定“扣减生效”，不能用 === 1。head 只写 spell_requests（无 trigger）。
  const headChanged = results[0].meta.changes > 0;
  const charged = results[1].meta.changes > 0;
  return headChanged && charged ? token : null;
}

type GenerateInput = {
  request_id: string;
  client_version: string;
} & ({random:true} | (FlowMaterial & {random?:false}));

function parseInput(body: unknown): GenerateInput {
  if (!isRecord(body)) throw new ApiError(400, "invalid_request", "请求体必须是 JSON 对象");
  for (const k of Object.keys(body)) {
    if (!["request_id", "name", "chant", "remarks", "client_version", "random"].includes(k)) {
      throw new ApiError(400, "invalid_request", `不支持的字段：${k}`);
    }
  }
  const { request_id, name, chant, remarks, client_version } = body;
  if (typeof request_id !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(request_id)) {
    throw new ApiError(400, "invalid_request", "request_id 需为 8-64 位字母数字_-");
  }
  if (typeof client_version !== "string" || client_version.length < 1 || client_version.length > 40) {
    throw new ApiError(400, "invalid_request", "client_version 无效");
  }
  requireGraphClient(client_version);
  if ("random" in body) {
    if (body.random !== true || "name" in body || "chant" in body || "remarks" in body)
      throw new ApiError(400, "invalid_request", "随机创造不能指定魔法文案");
    if (Number(client_version.split(".")[1]) < 17)
      throw new ApiError(426, "upgrade_required", "请更新到 2.17 后使用随机创造");
    return {request_id, client_version, random:true};
  }
  if (typeof name !== "string" || name.trim().length < 1 || [...name].length > 20) {
    throw new ApiError(400, "invalid_request", "名称需为 1 至 20 字");
  }
  if (typeof chant !== "string" || chant.trim().length < 1 || [...chant].length > 100) {
    throw new ApiError(400, "invalid_request", "咒语需为 1 至 100 字");
  }
  if (remarks !== undefined && (typeof remarks !== "string" || [...remarks].length > 100)) {
    throw new ApiError(400, "invalid_request", "备注最多 100 字");
  }
  return { request_id, name, chant, remarks: (remarks as string) ?? "", client_version };
}

type LlmResult = ({ ok: true; spell: Record<string, unknown> } | { ok: false; code: string; correction?: Correction })
  & { validation?: import("./spell-timing").Validation };

// Web 首次请求等待 72 秒。扣除身份校验、D1 收尾与网络回程的余量。
export function modelTimeoutMs(env: Env, elapsedMs: number): number {
  const budget = Math.min(64000, leaseSeconds(env) * 1000 - 5000);
  return Math.max(0, Math.floor(Math.min(num(env.LLM_TIMEOUT_MS, 60000), budget - elapsedMs)));
}

async function callLlmOnce(env: Env, material: FlowMaterial | null, correction: boolean | Correction, started: number, profile: Director, timing?: SpellTiming): Promise<LlmResult> {
  timing?.begin("prepare");
  const now = Date.now();
  const timeoutMs = modelTimeoutMs(env, now - started);
  if (!timeoutMs) return { ok: false, code: "llm_timeout" };
  const signal = AbortSignal.timeout(timeoutMs);
  const payload = JSON.stringify(material ? graphRequest(env.LLM_MODEL, llmMaxTokens(env), material, correction, profile)
    : randomRequest(env.LLM_MODEL, llmMaxTokens(env), profile));
  const attempt = timing?.dispatch(timeoutMs,profile.id);
  let result: LlmResult | undefined;
  try {
    result = await fetchSpell(env, signal, payload, profile, !material, attempt);
    return result;
  } finally {
    attempt?.end(result?.ok ? "ok" : result?.code ?? "internal", result?.validation);
  }
}

async function fetchSpell(env: Env, signal: AbortSignal, payload: string, profile: Director, random: boolean,
  attempt?: ReturnType<SpellTiming["dispatch"]>): Promise<LlmResult> {
  let body: string;
  try {
    const response = await fetch(env.LLM_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json", Authorization: `Bearer ${env.BIFROST_API_KEY}`,
        ...(attempt ? { "X-Request-ID": attempt.id } : {}),
      },
      body: payload,
      signal,
      redirect: "manual",
    });
    attempt?.headers(response);
    if (response.status === 429) return { ok: false, code: "llm_rate_limited" };
    if ([408, 504, 524].includes(response.status)) return { ok: false, code: "llm_timeout" };
    if (!response.ok) return { ok: false, code: "llm_error" };
    // 收到响应头后仍可能断流，网络失败不能误判为 DSL 无效并再次计费。
    body = await response.text();
    attempt?.body();
  } catch (err) {
    const timeout = signal.aborted || (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"));
    return { ok: false, code: timeout ? "llm_timeout" : "llm_error" };
  }
  let content: unknown;
  try {
    const data = JSON.parse(body) as Record<string, unknown>;
    const choices = data.choices;
    if (!Array.isArray(choices) || !isRecord(choices[0])) return { ok: false, code: "invalid_output" };
    // Do not turn a provider-truncated or filtered response into a paid spell.
    const finish = choices[0].finish_reason;
    if (finish != null && finish !== "stop") {
      const truncated = finish === "length";
      return { ok: false, code: "invalid_output",
        validation: {reason: truncated ? "truncated" : "filtered"},
        correction: truncated ? {truncated:true, message:"上次输出超长被截断。省略默认值和无关选项，用 n、rep、dt 和阵列合并重复动作，保留点名的主体、数量和终结。"} : undefined };
    }
    const message = choices[0].message;
    if (!isRecord(message) || typeof message.content !== "string") return { ok: false, code: "invalid_output" };
    content = message.content;
  } catch {
    return { ok: false, code: "invalid_output" };
  }
  const text = (content as string).trim();
  if (!text || text.length > 32768) return { ok: false, code: "invalid_output" };
  let parsed: unknown;
  try {
    // Repair only the model's JSON, never user input or the API envelope.
    parsed = JSON.parse(jsonrepair(text));
  } catch {
    return { ok: false, code: "invalid_output" };
  }
  if (!random) return checkCandidate(parsed, profile);
  const generated = readRandomSpell(parsed);
  if (!generated) return { ok:false, code:"invalid_output" };
  const result = checkCandidate(generated.graph, profile);
  if (result.ok) result.spell.material = generated.material;
  return result;
}

// No player text enters this function. Only a graph that cannot safely
// play or be stored can cause another model call. A tier is metadata.
export function checkCandidate(parsed: unknown, profile: Director): LlmResult {
  const { broad, finishes, modern, ringWaves, beams, expressions } = profile;
  let draft = parsed, rank: string | undefined;
  if (broad && isRecord(parsed)) {
    // Old snapshots may contain an unused model checklist. Never run or
    // persist it, and never infer a required effect from it.
    const { t, goals: _obsolete, ...graph } = parsed;
    rank = grade(t);
    // Non-playback metadata cannot justify charging for another model call.
    if (!cleanReview(graph.r)) graph.r = "这次的实验记录留待学院评议。";
    if (typeof graph.f !== "number" || !Number.isInteger(graph.f) || graph.f < 0 || graph.f > 100)
      graph.f = 50;
    draft = expandGraph(graph);
  }
  // Keep every valid field as authored. Only normalize empty lists and
  // duplicates when the unmodified graph fails the playback contract.
  const playable = broad ? decodeGraph(draft, true) : null;
  const normalized = playable ? draft : normalizeDraft(draft);
  const spell = broad ? (playable ?? decodeGraph(normalized, true))
    : decodeModelGraph(normalized, finishes, modern, ringWaves, beams, expressions);
  if (!spell) return {
    ok: false, code: "invalid_output", correction: { ...correctionFor(normalized,broad), rank },
    validation: { reason: "graph", detail:rejectionDetail(normalized,broad) },
  };
  // A bare area can still serve as an impact trigger. Count it for quality
  // audits, but never invent damage or request a rewrite of a playable cast.
  const bare = spell.design.g.filter(n => n.a.apply && !n.x?.length && !n.morph).length;
  if (!broad) previousDesign(spell.design);
  return { ok: true, spell: rank ? { ...spell, rank } : spell,
    validation: { reason: "accepted", emptyApplications: bare || undefined, ungraded: broad ? !rank : undefined } };
}

async function respondFromRow(db: D1Database, env: Env, userId: string, row: SpellRow, timing?: SpellTiming): Promise<Response> {
  if (row.status === "succeeded" && row.spell_json) {
    timing?.begin("balance");
    return json(env, 200, {
      request_id: row.request_id,
      remaining_credits: await remaining(db, userId),
      spell: JSON.parse(row.spell_json),
    });
  }
  if (row.status === "processing") {
    return json(env, 202, { error: "processing", message: "生成中，请稍后查询结果" });
  }
  const status = row.error_code === "no_credits" ? 402 : row.error_code === "llm_timeout" ? 504 : 502;
  return json(env, status, { error: row.error_code ?? "generation_failed", message: failMessage(row.error_code) });
}

export async function handleGenerate(env: Env, db: D1Database, userId: string, body: unknown, timing?: SpellTiming): Promise<Response> {
  const started = Date.now();
  if (!env.BIFROST_API_KEY) {
    throw new ApiError(503, "llm_unavailable", "模型服务未配置");
  }
  const input = parseInput(body);
  const material: FlowMaterial | null = input.random ? null : { name: input.name, chant: input.chant, remarks: input.remarks };
  timing?.begin("hash");
  await timing?.correlate(input.request_id);
  const contentHash = await sha256Hex(JSON.stringify(material ?? {random:true}));
  const now = nowSeconds();
  const lease = now + leaseSeconds(env);

  timing?.begin("lookup");
  let row = await getRow(db, userId, input.request_id);
  if (row && row.content_hash !== contentHash) {
    throw new ApiError(409, "request_conflict", "同一 request_id 对应不同内容");
  }
  // A retransmitted POST is a status lookup, not a new purchase. The Web
  // client allocates a new ID on an explicit retry. Preserve legacy transient
  // recovery and the existing lease-expiry refund/reclaim path.
  const stale = row?.status === "processing" && row.lease_expires_at <= now;
  if (row && !stale && (row.status !== "failed" || row.error_code === "invalid_output" ||
      (expanded(input.client_version) && row.error_code !== "lease_expired"))) {
    timing?.replayed(row.status);
    // 重放原结果，进行中返回 202。
    return respondFromRow(db, env, userId, row, timing);
  }

  // Replaying a known result must not consume a fresh creation slot. Only
  // requests that can reserve a job enter rate limiting and lease cleanup.
  timing?.begin("rate");
  await checkRate(db, `generate:${userId}`, num(env.RATE_LIMIT_GENERATE, 10));
  timing?.begin("expire");
  const expired = await db
    .prepare("SELECT request_id, attempt_token FROM spell_requests WHERE user_id = ? AND status = 'processing' AND lease_expires_at <= ?")
    .bind(userId, now)
    .all<{ request_id: string; attempt_token: string }>();
  for (const r of expired.results ?? []) {
    await failAndRefund(db, userId, r.request_id, r.attempt_token, "lease_expired");
  }
  if (stale) {
    row = await getRow(db, userId, input.request_id);
    if (row && (row.status !== "failed" || row.error_code !== "lease_expired")) {
      timing?.replayed(row.status);
      return respondFromRow(db, env, userId, row, timing);
    }
  }

  // 新请求或失败重试：原子预占/重占（状态 + 扣减同事务）。
  timing?.begin("reserve");
  const cost = input.random ? 2 : 1;
  const token = await reserveAtomic(db, userId, input.request_id, contentHash, cost, lease, now, row ?? null);
  if (!token) {
    // 未持有预占：重读并核实 content_hash 后给出准确响应。
    timing?.begin("lookup");
    const fresh = await getRow(db, userId, input.request_id);
    if (fresh) {
      if (fresh.content_hash !== contentHash) throw new ApiError(409, "request_conflict", "同一 request_id 对应不同内容");
      timing?.replayed(fresh.status);
      return respondFromRow(db, env, userId, fresh, timing);
    }
    timing?.begin("balance");
    const balance = await remaining(db, userId);
    if (balance < cost) return json(env, 402, {error:"no_credits", remaining_credits:balance,
      message:input.random ? "随机创造需要 2 灵力。" : "额度不足，请先充值"});
    throw new ApiError(409, "busy", "已有生成任务进行中，请稍后再试");
  }

  // 调用模型：仅手动创造对“无效流程输出”内重试一次；限速/超时/服务错误不重试。
  const profile=directorFor(input.client_version);
  let result = await callLlmOnce(env, material, false, started, profile, timing);
  if (material && !result.ok && result.code === "invalid_output" &&
      !(profile.broad && result.validation?.reason === "filtered")) {
    result = await callLlmOnce(env, material, result.correction ?? true, started, profile, timing);
  }

  if (result.ok) {
    const spellJson = JSON.stringify(result.spell);
    timing?.begin("commit");
    if (await commitSpell(db, userId, input.request_id, token, spellJson)) {
      timing?.begin("balance");
      return json(env, 200, { request_id: input.request_id, remaining_credits: await remaining(db, userId), spell: result.spell });
    }
    // 迟到结果：预占已被重占/清理，丢弃本次输出。
    timing?.begin("lookup");
    const fresh = await getRow(db, userId, input.request_id);
    if (fresh) return respondFromRow(db, env, userId, fresh, timing);
    return json(env, 202, { error: "processing", message: "生成中，请稍后查询结果" });
  }

  timing?.begin("refund");
  await failAndRefund(db, userId, input.request_id, token, result.code);
  const status = result.code === "llm_timeout" ? 504 : 502;
  throw new ApiError(status, result.code, failMessage(result.code));
}

export async function handleResult(env: Env, db: D1Database, userId: string, requestId: string | null, timing?: SpellTiming): Promise<Response> {
  if (!requestId || !/^[A-Za-z0-9_-]{8,64}$/.test(requestId)) {
    throw new ApiError(400, "invalid_request", "request_id 无效");
  }
  await timing?.correlate(requestId);
  timing?.begin("lookup");
  const row = await getRow(db, userId, requestId);
  if (!row) throw new ApiError(404, "not_found", "未找到该请求");
  return respondFromRow(db, env, userId, row, timing);
}

/** 定时清理：过期订单、卡死预占（守卫退款一次）、限速窗口与陈旧数据。两个库都执行。 */
export async function runCleanup(env: Env): Promise<void> {
  const now = nowSeconds();
  for (const db of [env.DB, env.SANDBOX_DB]) {
    await db.prepare("UPDATE orders SET status = 'expired' WHERE status = 'pending' AND expires_at < ?").bind(now).run();
    const stale = await db
      .prepare("SELECT user_id, request_id, attempt_token FROM spell_requests WHERE status = 'processing' AND lease_expires_at < ? LIMIT 10")
      .bind(now - 60)
      .all<{ user_id: string; request_id: string; attempt_token: string }>();
    for (const row of stale.results ?? []) {
      await failAndRefund(db, row.user_id, row.request_id, row.attempt_token, "lease_expired");
    }
    // 保留策略：避免存储无限增长。
    await db.prepare("DELETE FROM startup_attempts WHERE first_seen < ?").bind(now - RETENTION.startup).run();
    await db.prepare("DELETE FROM rate_limits WHERE window_start < ?").bind(now - RETENTION.rateWindow).run();
    await db.prepare(`DELETE FROM spell_requests WHERE status != 'processing' AND updated_at < ?
      AND NOT EXISTS (SELECT 1 FROM libraries l, json_each(l.entries_json) e
        WHERE l.user_id=spell_requests.user_id AND json_extract(e.value,'$.source')=spell_requests.request_id
        AND spell_requests.status='succeeded')`).bind(now - RETENTION.spellRequests).run();
    await db.prepare("DELETE FROM credit_ledger WHERE created_at < ?").bind(now - RETENTION.ledger).run();
    await db.prepare("DELETE FROM orders WHERE status != 'pending' AND created_at < ?").bind(now - RETENTION.orders).run();
  }
}
