import { afterEach, beforeEach, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { randomRequest } from "../src/inspiration";
import { runCleanup } from "../src/spells";
import { directorFor } from "../src/graph";
import { activateMocks, api, creditsOf, deactivateMocks, expectError, GRAPH, ISSUER, ledgerOf, makeToken, mockJwks, mockLlm } from "./helpers";
const path = "/v1/spells/generate", sub = "74199", uid = ISSUER+"|"+sub;
const job = {client_version:"2.17.1", request_id:"roll0001", random:true};
const request = async (body:unknown=job) => api(path,{method:"POST",token:await makeToken({method:"POST",path,sub}),body});
beforeEach(async()=>{activateMocks();await mockJwks()});
afterEach(()=>deactivateMocks());
const spell = {...GRAPH,t:"SS",nm:"流萤",ch:"萤火，照亮夜空！",rm:"萤火群汇聚成火球。"};
it("adds copy to one director schema, choosing five styles with 80% animation and comics",()=>{
  const profile=directorFor(job.client_version);
  const draw=(n:number)=>randomRequest("model",8192,profile,n);
  expect(draw(0).response_format.json_schema.schema.required).toEqual(expect.arrayContaining(["nm","ch","rm","g"]));
  expect(profile.grammar.properties).not.toHaveProperty("nm");
  const prompts = Array.from({length:100},(_,i)=>draw((i+.5)/100).messages[1].content.split("。")[0]);
  expect([...new Set(prompts)].map(p=>prompts.filter(s=>s===p).length)).toEqual([30,25,15,10,20]);
});
it("requires authentication and rejects mixed or legacy requests",async()=>{
  await expectError(await api(path,{method:"POST",body:job}),401);
  for(const extra of [{random:false},{name:"x"},{remarks:""},{chant:"x"},{style:1}])
    await expectError(await request({...job,...extra}),400);
  await expectError(await request({...job,client_version:"2.16.1"}),426);
});
it("returns complete copy and graph, replays the same result for two credits",async()=>{
  mockLlm(spell).times(1);
  const first=await (await request()).json();
  expect(first).toMatchObject({remaining_credits:48,spell:{rank:"SS",material:{name:spell.nm,chant:spell.ch,remarks:spell.rm},design:{g:GRAPH.g}}});
  expect(await (await request()).json()).toEqual(first);
  const {random,...manual}=job;
  await expectError(await request({...manual,name:spell.nm,chant:spell.ch,remarks:spell.rm}),409);
  const result="/v1/spells/result";
  const recovered=await api(result+"?request_id="+job.request_id,{token:await makeToken({sub,path:result,claims:{query_keys:["request_id"]}})});
  expect(await recovered.json()).toEqual(first);
  expect(await creditsOf(env.DB,uid)).toBe(48);
});
it("refunds invalid copy and unplayable effects without a second model request",async()=>{
  let i=0;
  for(const bad of [{nm:"风".repeat(21)},{ch:"雨".repeat(101)},{rm:" "},{g:[]}]){
    mockLlm({...spell,...bad}).times(1);
    await expectError(await request({...job,request_id:"randfail"+i++}),502,"invalid_output");
    expect(await creditsOf(env.DB,uid)).toBe(50);
  }
  expect((await ledgerOf(env.DB,uid)).map(row=>row.delta)).toEqual([50,-2,2,-2,2,-2,2,-2,2]);
});
it("checks credits before dispatch",async()=>{
  await api("/v1/me",{token:await makeToken({sub})});
  await env.DB.prepare("UPDATE users SET credits=1 WHERE id=?").bind(uid).run();
  const res=await request();
  expect(res.status).toBe(402);
  expect(await res.json()).toMatchObject({error:"no_credits",remaining_credits:1});
  mockLlm(GRAPH);
  const manual=await request({name:"光",chant:"光！",client_version:job.client_version,request_id:"manual001"});
  expect(await manual.json()).toMatchObject({remaining_credits:0});
});

it("refunds a stale two-credit reservation exactly once and safely reclaims it",async()=>{
  await api("/v1/me",{token:await makeToken({sub})});
  const {sha256Hex}=await import("../src/http");
  const hash=await sha256Hex(JSON.stringify({random:true}));
  await env.DB.batch([
    env.DB.prepare("INSERT INTO spell_requests (user_id,request_id,content_hash,status,attempt_token,lease_expires_at,refunded,created_at,updated_at) VALUES (?,?,?,'processing','stale',0,0,unixepoch(),unixepoch())").bind(uid,job.request_id,hash),
    env.DB.prepare("UPDATE users SET credits=credits-2 WHERE id=?").bind(uid),
  ]);
  await runCleanup(env);
  await runCleanup(env);
  expect(await creditsOf(env.DB,uid)).toBe(50);
  mockLlm(spell);
  expect((await request()).status).toBe(200);
  expect((await ledgerOf(env.DB,uid)).map(row=>row.delta)).toEqual([50,-2,2,-2]);
});
