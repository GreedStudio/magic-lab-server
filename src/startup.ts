import type { PlatformIdentity } from "./auth";
import { checkRate } from "./db";
import { nowSeconds, type Env } from "./env";
import { ApiError, isRecord, json, sha256Hex } from "./http";

// Values are elapsed milliseconds on the same monotonic clock. Parallel steps
// may finish in either order. Never accept arbitrary messages, URLs or user data.
const playMarks = new Set(["first_cast","spell_switch","book_open","board_open",
  "workshop_open","workshop_input","random_submit","random_success","board_like","board_collect","board_voice","workshop_submit","workshop_success"]);
const spellKinds = ["barrage","meteor","swords","created","collected","other"];
const castKeys = new Set(spellKinds.map(k=>"cast_"+k));
const milestones = new Set([
  ...playMarks,
  "ready","webgl","download","p10","p25","p50","p75","p100","retry","init",
  "wasm_start","wasm_done","pck_start","pck_done","pack_ready","engine_init",
  "book_ready","book_error","login_start","login_ok","storage_error","auth_error","login_error","account_done",
  "audio_start","audio_off","audio_ready","audio_fallback","engine_start","engine_ready",
  "runtime_ready","script_ready","actors_ready","academy_ready","meadow_ready","draw_submit",
  "scene_begin","scene_ready","first_input","board",
  "draw_1","draw_2","draw_3","draw_4","warm_timeout","visible","menu","arena","hidden",
  "webgl_probe_error","webgl_retry","webgl_retry_success","webgl_canvas_error","webgl_context_lost",
  "webgl_error","download_error","unpack_error","engine_init_error","pack_ready_error",
  "engine_error","startup_error"
]);
const graphicsReasons = new Set([
  "webgl_disabled","webgl_blocked","webgl_extension_missing","webgl_context_failed","webgl_unknown"
]);
const fields = new Set(["session","version","device","browser","attempt","seq","ms","marks","metrics"]);
function bounded(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}
function invalid(): never {
  throw new ApiError(400,"invalid_telemetry","启动记录格式无效");
}
export async function recordStartup(env: Env, db: D1Database, identity: PlatformIdentity, preview: boolean, body: unknown) {
  if (!isRecord(body) || Object.keys(body).some(k=>!fields.has(k))) invalid();
  const {session,version,device,browser,attempt,seq,ms,marks,metrics} = body;
  if (typeof session !== "string" || !/^[a-f0-9]{32}$/.test(session) ||
      typeof version !== "string" || !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version) ||
      (!preview && version !== identity.version?.split(/[+-]/)[0]) ||
      (device !== "mobile" && device !== "desktop") ||
      typeof browser !== "string" || !["chrome","edge","firefox","safari","other"].includes(browser) ||
      !bounded(attempt,1,12) || !bounded(seq,1,10000) || !bounded(ms,0,86400000) ||
      !isRecord(marks) || !isRecord(metrics) || !Object.hasOwn(marks,"ready")) invalid();
  // The explicit zero distinguishes supported sessions from old clients.
  const hasPlay = Object.hasOwn(metrics,"play_ms");
  if (hasPlay) {
    if (!bounded(marks.arena,0,ms) || !bounded(metrics.play_ms,0,ms-marks.arena)) invalid();
  } else if (seq > 96) invalid();
  for (const [name,value] of Object.entries(marks)) {
    if (playMarks.has(name) && (!hasPlay || !bounded(value,Number(marks.arena),ms))) invalid();
    if (!milestones.has(name) || !bounded(value,0,ms)) invalid();
  }
  for (const [name,value] of Object.entries(metrics)) {
    if (name === "play_ms") continue;
    if (castKeys.has(name)) {
      if (!hasPlay || !bounded(value,1,1000000) || !Object.hasOwn(marks,"first_cast")) invalid();
    } else if (name === "first_spell") {
      if (typeof value !== "string" || !spellKinds.includes(value) || !Object.hasOwn(metrics,"cast_"+value)) invalid();
    } else if (name === "webgl_reason" || name === "canvas_reason") {
      if (typeof value !== "string" || !graphicsReasons.has(value)) invalid();
    } else if (name === "webgl_retries") {
      if (!bounded(value,1,2)) invalid();
    } else if (name === "failed_asset") {
      if (value !== "wasm" && value !== "pck") invalid();
    } else if (name === "bytes" || name === "loaded") {
      if (!bounded(value,0,536870912)) invalid();
    } else if ((name !== "wasm_retries" && name !== "pck_retries") || !bounded(value,0,512)) invalid();
  }
  if (Object.hasOwn(marks,"first_cast") !== Object.hasOwn(metrics,"first_spell")) invalid();
  if (metrics.loaded !== undefined && (typeof metrics.bytes !== "number" || Number(metrics.loaded)>metrics.bytes)) invalid();
  const source = preview ? "playtest" : identity.channel;
  const now = nowSeconds();
  // Server identity scopes the random page ID. The stored digest is not a stable player ID.
  const key = await sha256Hex(JSON.stringify([source,identity.userId,session]));
  await checkRate(db,"startup:"+await sha256Hex(identity.userId),80);
  // Exclude the owner's production sessions without storing a user ID in analytics.
  const excluded = source === "production"
    ? env.TELEMETRY_EXCLUDE_USERNAME?.trim().replace(/^@/, "").toLowerCase() || null
    : null;
  if (excluded && identity.username?.trim().replace(/^@/, "").toLowerCase() === excluded) return json(env,200,{ok:true});
  await db.prepare(`INSERT INTO startup_attempts
    (session_key,attempt,source,version,device,browser,first_seen,last_seen,seq,elapsed_ms,marks,metrics)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,?
    WHERE ? IS NULL OR NOT EXISTS (
      SELECT 1 FROM users WHERE id=? AND lower(trim(username,' @'))=?
    )
    ON CONFLICT(session_key,attempt) DO UPDATE SET
      last_seen=excluded.last_seen, seq=excluded.seq, elapsed_ms=excluded.elapsed_ms,
      marks=excluded.marks, metrics=excluded.metrics
    WHERE excluded.seq>startup_attempts.seq AND excluded.elapsed_ms>=startup_attempts.elapsed_ms`)
    .bind(key,attempt,source,version,device,browser,now,now,seq,ms,JSON.stringify(marks),JSON.stringify(metrics),excluded,identity.userId,excluded).run();
  return json(env,200,{ok:true});
}
