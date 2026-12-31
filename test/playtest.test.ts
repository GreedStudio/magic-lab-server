import worker from "../src/index";
import { SELF, env, createExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, expect, it } from "vitest";
import { base64Decode, base64Encode, randomToken, sha256Hex } from "../src/http";
import { activateMocks, api, deactivateMocks, GRAPH, ledgerOf, makeToken, mockJwks, mockLlm } from "./helpers";

const uid = "https://preview.example.test|tester";
const root = env.PUBLIC_ORIGIN + "/playtest/v1/";
const version = { client_version: "2.3.1" };
async function signed(path = "me", data?: object, method = data ? "POST" : "GET", skew = 0) {
  const url = root + path, nonce = randomToken(), body = data && JSON.stringify(data);
  const stamp = String(Math.floor(Date.now()/1000) + skew);
  const input = ["magic-lab-playtest-v1", method, url, stamp, nonce, await sha256Hex(body ?? "")].join("\n");
  const key = await crypto.subtle.importKey("pkcs8", base64Decode(env.TEST_PLAYTEST_KEY), "Ed25519", false, ["sign"]);
  const sig = await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(input));
  return new Request(url, { method, body, headers: {
    "X-Playtest-Time":stamp, "X-Playtest-Nonce":nonce, "X-Playtest-Signature":base64Encode(new Uint8Array(sig)),
  }});
}
beforeEach(async () => { activateMocks(); await mockJwks(); });
afterEach(() => deactivateMocks());

it("rejects forged, stale, tampered and replayed requests and disallows checkout", async () => {
  expect((await SELF.fetch(root+"me")).status).toBe(401);
  expect((await SELF.fetch(await signed("me", undefined, "GET", -90))).status).toBe(401);
  const req = await signed();
  expect((await SELF.fetch(root+"library", {headers:req.headers})).status).toBe(401);
  expect((await SELF.fetch(env.PUBLIC_ORIGIN+"/v1/me", {headers:req.headers})).status).toBe(401);
  expect((await SELF.fetch(await signed("orders", {}))).status).toBe(404);
  const post = await signed("board", {action:"mine"});
  expect((await SELF.fetch(post.url, {method:"POST", body:"{}", headers:post.headers})).status).toBe(401);
  expect(await env.DB.prepare("SELECT COUNT(*) FROM users").first("COUNT(*)")).toBe(0);
  expect((await SELF.fetch(req.clone())).status).toBe(200);
  expect((await SELF.fetch(req)).status).toBe(401);
});

it("binds tester to one production row without changing the platform subject or signup grant", async () => {
  for (let i=0;i<2;i++) {
    const me = await SELF.fetch(await signed("me?sub=42&credits=1&channel=sandbox"));
    expect(await me.json()).toEqual({user:{id:"tester", username:"tester"}, remaining_credits:120, payments_enabled:false});
  }
  expect(await (await SELF.fetch(await signed("bootstrap"))).json()).toMatchObject({
    user:{id:"tester"}, payments_enabled:false, library:{revision:0,entries:[],slots:[]}
  });
  expect(await ledgerOf(env.DB, uid)).toMatchObject([{kind:"signup",delta:120}]);
  expect(await env.SANDBOX_DB.prepare("SELECT COUNT(*) FROM users").first("COUNT(*)")).toBe(0);
  const normal = await api("/v1/me", {token:await makeToken({sub:"42",username:"tester"})});
  expect(await normal.json()).toMatchObject({remaining_credits:50, payments_enabled:true});
});

it("shares normal generation, recovery, library and board logic without replenishing credits", async () => {
  mockLlm();
  const gen = {...version,request_id:"req-preview",name:"火球术",chant:"燃烧吧小火球",remarks:""};
  for(let i=0;i<2;i++){
    const response = await SELF.fetch(await signed("spells/generate", gen));
    expect(await response.json()).toMatchObject({remaining_credits:119,request_id:gen.request_id});
  }
  expect((await SELF.fetch(await signed("spells/result?request_id=req-preview"))).status).toBe(200);
  expect(await (await SELF.fetch(await signed())).json()).toMatchObject({remaining_credits:119});
  const entries = [{id:"u1",raw:{schema_version:3,design:GRAPH}}];
  const library = {...version,revision:0,slots:["u1"],entries};
  expect((await SELF.fetch(await signed("library",library,"PUT"))).status).toBe(200);
  expect((await SELF.fetch(await signed("library",library,"PUT"))).status).toBe(409);
  expect(await (await SELF.fetch(await signed("library"))).json()).toMatchObject({entries,revision:1});
  expect((await SELF.fetch(await signed("board",{action:"list"}))).status).toBe(200);
});

it("isolates private startup diagnostics without granting developer credits",async()=>{
  const payload={version:"2.5.2",session:"a".repeat(32),device:"desktop",browser:"chrome",
    attempt:1,seq:1,ms:10,marks:{ready:1,webgl_error:10},metrics:{}};
  expect((await SELF.fetch(await signed("telemetry",payload))).status).toBe(200);
  expect(await env.DB.prepare("SELECT source FROM startup_attempts").first("source")).toBe("playtest");
  expect(await env.DB.prepare("SELECT count(*) n FROM users").first("n")).toBe(0);
});

it("serves random creation through the signed generation route", async () => {
  mockLlm({...GRAPH,nm:"晨星",ch:"光，凝结！",rm:"光球在空中汇聚。"});
  const response=await SELF.fetch(await signed("spells/generate",{client_version:"2.17.1",random:true,request_id:"testroll1"}));
  expect(await response.json()).toMatchObject({remaining_credits:118,spell:{material:{name:"晨星"}}});
});

it("disables incomplete preview configuration and keeps platform identities separate", async () => {
  for (const overrides of [
    {PLAYTEST_PUBLIC_KEY: ""}, {PLAYTEST_SUBJECT: ""}, {PLAYTEST_ISSUER: ""},
    {PLAYTEST_ISSUER: env.COMMUNITY_ORIGIN + "/"}, {PLAYTEST_SUBJECT: "other|id"},
  ]) {
    const response = await worker.fetch(await signed(), {...env, ...overrides}, createExecutionContext());
    expect(response.status).toBe(404);
  }
  expect(await env.DB.prepare("SELECT COUNT(*) n FROM users").first("n")).toBe(0);
  const response = await worker.fetch(await signed(), {...env, PLAYTEST_SIGNUP_GRANT: "", SIGNUP_GRANT: "25"}, createExecutionContext());
  expect(await response.json()).toMatchObject({remaining_credits: 25, payments_enabled: false});
});
