import { afterEach,beforeEach,it,expect } from "vitest";
import worker from "../src/index";
import { env, createExecutionContext } from "cloudflare:test";
import { activateMocks,deactivateMocks,api,makeToken,mockJwks } from "./helpers";
import { runCleanup } from "../src/spells";
beforeEach(async()=>{activateMocks();await mockJwks()});
afterEach(deactivateMocks);
const path="/v1/telemetry",method="POST";
const boot={session:"b".repeat(32),version:"2.5.2",device:"mobile",browser:"safari",
  attempt:1,seq:1,ms:20,marks:{ready:1,webgl:10,download:20},metrics:{}};
async function send(changes:object={},channel:"sandbox"|"production"="production",sub="21"){
  const token=await makeToken({path,method,channel,sub,claims:{version:"2.5.2"}});
  return api(path,{method,token,body:{...boot,...changes}});
}
it("can observe startup before signup, ignores stale snapshots, isolates channels and sessions",async()=>{
  const latest={ms:1200,seq:4,marks:{...boot.marks,p100:610,visible:950,menu:951,arena:1192,login_ok:1194,account_done:1197,book_ready:1200}};
  for(const body of [boot,latest,boot,latest])expect((await send(body)).status).toBe(200);
  const rs=await env.DB.prepare("SELECT * FROM startup_attempts").all();
  expect(rs.results).toHaveLength(1);
  expect(rs.results[0].seq).toBe(4);
  expect(JSON.parse(String(rs.results[0].marks))).toEqual(latest.marks);
  expect(rs.results[0].session_key).not.toBe(boot.session);
  expect((await send({attempt:2})).status).toBe(200);
  expect((await send({},"sandbox")).status).toBe(200);
  expect((await send({},"production","22")).status).toBe(200);
  expect(await env.DB.prepare("SELECT count(*) n FROM startup_attempts").first("n")).toBe(3);
  expect(await env.SANDBOX_DB.prepare("SELECT source FROM startup_attempts").first("source")).toBe("sandbox");
  for(const db of [env.DB,env.SANDBOX_DB]){
    for(const table of ["users","credit_ledger","spell_requests"])expect(await db.prepare("SELECT count(*) n FROM "+table).first("n")).toBe(0);
    await db.prepare("UPDATE startup_attempts SET first_seen=1 WHERE attempt=1").run();
  }
  await runCleanup(env);
  expect(await env.DB.prepare("SELECT count(*) n FROM startup_attempts").first("n")).toBe(1);
  expect(await env.SANDBOX_DB.prepare("SELECT count(*) n FROM startup_attempts").first("n")).toBe(0);
});
it("requires platform auth and rejects unsolicited content, oversized uploads and spoofed versions",async()=>{
  expect((await api(path,{method,body:boot})).status).toBe(401);
  for(const bad of [{ip:"test"},{source:"sandbox"},{version:"2.4.1"},{session:"a"},{seq:-2},{browser:"raw UA"},
    {marks:{ready:0,other:1}},{metrics:{bytes:8,loaded:10}},{metrics:{failed_asset:"sensitive text"}},{marks:{ready:25}}]){
    expect((await send(bad)).status).toBe(400);
  }
  expect((await send({extra:"x".repeat(2049)})).status).toBe(413);
  expect(await env.DB.prepare("SELECT count(*) n FROM startup_attempts").first("n")).toBe(0);
});
it("stores only coarse graphics reasons, automatic retries and first loss on the same attempt",async()=>{
  const marks={ready:0,webgl_probe_error:4,webgl_retry:510,webgl_retry_success:2050,webgl:2050,arena:4050};
  const metrics={webgl_reason:"webgl_context_failed",webgl_retries:2};
  expect((await send({marks,metrics,ms:4050})).status).toBe(200);
  const update={marks:{...marks,webgl_context_lost:5000},metrics,seq:2,ms:5000};
  expect((await send(update)).status).toBe(200);
  const saved=await env.DB.prepare("SELECT marks,metrics FROM startup_attempts").all();
  expect(saved.results).toHaveLength(1);
  expect(JSON.parse(String(saved.results[0].marks))).toEqual(update.marks);
  expect(JSON.parse(String(saved.results[0].metrics))).toEqual(metrics);
  for(const reason of ["webgl_disabled","webgl_blocked","webgl_extension_missing","webgl_unknown"]){
    expect((await send({marks:{ready:1,webgl_canvas_error:5},metrics:{canvas_reason:reason}})).status).toBe(200);
  }
  for(const bad of [{webgl_retries:3},{webgl_retries:-1},{webgl_retries:1.5},
    {webgl_reason:"GPU vendor ID"},{canvas_reason:"blocked by private driver"},{webgl_reason:["webgl_disabled"]}]){
    expect((await send({metrics:bad})).status).toBe(400);
  }
});
it("distinguishes arena visibility, board links and first interaction without action details",async()=>{
  const marks={ready:0,runtime_ready:2,script_ready:3,scene_begin:4,actors_ready:5,meadow_ready:7,scene_ready:9,draw_submit:10,draw_1:12,visible:13,arena:13};
  expect((await send({marks})).status).toBe(200);
  expect((await send({marks:{...marks,first_input:15},seq:2})).status).toBe(200);
  expect((await send({marks:{...marks,first_input:16,key:"h"},seq:3})).status).toBe(400);
  const record=await env.DB.prepare("SELECT marks FROM startup_attempts").first("marks");
  expect(JSON.parse(String(record))).toEqual({...marks,first_input:15});
  expect((await send({marks:{ready:0,academy_ready:8,visible:12,board:12,first_input:15},attempt:2})).status).toBe(200);
});

it("keeps one cumulative gameplay snapshot even across duplicate, delayed and long-running batches",async()=>{
  const marks={ready:0,visible:10,arena:10,first_input:14,first_cast:16,book_open:20,spell_switch:21,
    board_open:22,workshop_open:23,workshop_input:24,workshop_submit:25,workshop_success:26};
  const metrics={play_ms:40,first_spell:"barrage",cast_barrage:1,cast_meteor:3,cast_swords:2,cast_created:1,cast_collected:1};
  const packet={marks,metrics,seq:120,ms:2200000};
  for(const body of [packet,packet,{...packet,metrics:{...metrics,cast_meteor:1},seq:10},
    {...packet,ms:100,seq:123,metrics:{...metrics,cast_swords:5}}])expect((await send(body)).status).toBe(200);
  const rows=await env.DB.prepare("SELECT metrics FROM startup_attempts").all();
  expect(rows.results).toHaveLength(1);
  expect(JSON.parse(String(rows.results[0].metrics))).toEqual(metrics);
  for(const bad of [{play_ms:61},{play_ms:0,cast_swords:1},{play_ms:1,cast_custom:5},
    {...metrics,cast_created:-1},{...metrics,cast_barrage:0.5},{...metrics,first_spell:"name"},
    {...metrics,chant:"input"}])expect((await send({marks:{...marks},metrics:bad,ms:60})).status).toBe(400);
  expect((await send({metrics:{play_ms:0}})).status).toBe(400);
  expect((await send({marks:{...marks,first_cast:9},metrics,ms:60})).status).toBe(400);
});
it("omits the owner from production analytics, leaving sandbox diagnostics available",async()=>{
  const sub="1234";
  await api("/v1/me",{token:await makeToken({sub,username:"ObSerVer"})});
  expect((await send({},"production",sub)).status).toBe(200);
  expect(await env.DB.prepare("SELECT count(*) n FROM startup_attempts").first("n")).toBe(0);
  expect((await send({},"sandbox",sub)).status).toBe(200);
  expect(await env.SANDBOX_DB.prepare("SELECT count(*) n FROM startup_attempts").first("n")).toBe(1);
});

it("does not filter production users when no analytics exclusion is configured", async () => {
  const token = await makeToken({path, method, sub: "31", username: "Observer", claims: {version: boot.version}});
  const request = () => new Request(env.PUBLIC_ORIGIN + path, {
    method, headers: {Authorization: "Bearer " + token, "Content-Type": "application/json"},
    body: JSON.stringify(boot),
  });
  const count = () => env.DB.prepare("SELECT COUNT(*) n FROM startup_attempts").first("n");
  expect((await worker.fetch(request(), env, createExecutionContext())).status).toBe(200);
  expect(await count()).toBe(0);
  const config = {...env, TELEMETRY_EXCLUDE_USERNAME: ""};
  expect((await worker.fetch(request(), config, createExecutionContext())).status).toBe(200);
  expect(await count()).toBe(1);
});
