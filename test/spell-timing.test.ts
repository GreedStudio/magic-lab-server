import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createExecutionContext, env, fetchMock } from "cloudflare:test";
import worker from "../src/index";
import { activateMocks, AUDIENCE, deactivateMocks, llmReply, makeToken, mockJwks } from "./helpers";

const path = "/v1/spells/generate";
const job = { request_id: "private-request", name: "私密名称", chant: "私密咏唱", remarks: "私密备注", client_version: "2.3.8" };
const logs: Record<string, any>[] = [];
async function call(url: string, method: string, token = "", payload = job) {
  return worker.fetch(new Request(AUDIENCE + url, {
    method, headers: { Authorization: "Bearer " + token, "X-Request-ID": "fake-client-id" },
    body: method === "POST" ? JSON.stringify(payload) : undefined,
  }), env, createExecutionContext());
}
beforeEach(async () => {
  activateMocks();
  await mockJwks();
  logs.length = 0;
  vi.spyOn(console, "log").mockImplementation(entry => { logs.push(entry); });
});
afterEach(() => {
  vi.restoreAllMocks();
  deactivateMocks();
});

it("关联纠错、重放和查询，分开记录两次网关耗时，日志不含用户输入和凭据", async () => {
  const ids: string[] = [];
  const intercept = () => fetchMock.get("https://llm.example.test")
    .intercept({ path: "/v1/chat/completions", method: "POST", headers: {
      "x-request-id": (value: string) => { ids.push(value); return true; },
    } });
  intercept().reply(200, { choices: [] });
  intercept().reply(200, llmReply(), { headers: {
    "x-bifrost-latency-ms": "101", "x-bifrost-upstream-latency-ms": "93.5",
    "x-bifrost-request-id": "unsafe-injected-header",
  } });
  const token = await makeToken({ path, method: "POST" });
  const res = await call(path, "POST", token);
  expect(res.status).toBe(200);
  expect(res.headers.get("server-timing")).toMatch(/worker;dur=\d+.*reserve;dur=.*headers;dur=.*commit;dur=/);
  const attempts = logs.filter(l => l.event === "spell_attempt");
  expect(attempts).toMatchObject([
    { attempt: 1, outcome: "invalid_output", validation: "response" },
    { attempt: 2, outcome: "ok", validation: "accepted", correction_succeeded: true,
      gateway_ms: 101, upstream_ms: 93.5 },
  ]);
  expect([...new Set(ids)]).toEqual(attempts.map(a => a.gateway_id));
  expect(attempts[0].gateway_id).not.toBe(attempts[1].gateway_id);
  expect(logs.every(l => l.trace === res.headers.get("X-Magic-Trace"))).toBe(true);
  const replay = await call(path, "POST", await makeToken({ path, method: "POST" }));
  expect(replay.status).toBe(200);
  const result = "/v1/spells/result";
  const poll = await call(result + "?request_id=" + job.request_id, "GET",
    await makeToken({ path: result, claims: { query_keys: ["request_id"] } }));
  expect(poll.status).toBe(200);
  const summaries = logs.filter(l => l.event === "spell_timing");
  expect(summaries).toMatchObject([
    { operation: "generate", attempts: 2 }, { operation: "generate", attempts: 0, replay: "succeeded" }, { operation: "result", attempts: 0 },
  ]);
  expect(new Set(summaries.map(s => s.trace)).size).toBe(3);
  expect(logs.every(l => l.job && l.job === summaries[0].job)).toBe(true);
  for (const row of summaries) {
    expect((Object.values(row.ms) as number[]).reduce((a, b) => a + b, 0)).toBe(row.total_ms);
  }
  for (const secret of [...Object.values(job), token, env.BIFROST_API_KEY, "unsafe-injected-header", "fake-client-id"]) {
    expect(JSON.stringify(logs)).not.toContain(secret);
  }
});

it("超时记录等待响应头和退款，拒绝错误的身份，不记录其它接口", async () => {
  await call("/healthz", "GET");
  expect(logs).toHaveLength(0);
  await call(path, "POST");
  expect(logs).toMatchObject([{ status: 401, last_phase: "auth", attempts: 0 }]);
  fetchMock.get("https://llm.example.test").intercept({ path: "/v1/chat/completions", method: "POST" })
    .replyWithError(new DOMException("private-error", "TimeoutError"));
  const res = await call(path, "POST", await makeToken({ path, method: "POST" }));
  expect(res.status).toBe(504);
  expect(logs[2]).toMatchObject({ event: "spell_attempt", outcome: "llm_timeout", headers_ms: expect.any(Number) });
  expect(logs[2].headers_at_ms).toBeUndefined();
  expect(logs[3]).toMatchObject({ event: "spell_timing", status: 504, attempts: 1, last_phase: "refund" });
  expect(JSON.stringify(logs)).not.toContain("private-error");
});

it("截断时仅再请求一次，记录纠错原因和结果，屏蔽输入",async()=>{
  const efforts:string[]=[];
  fetchMock.get("https://llm.example.test").intercept({path:"/v1/chat/completions",method:"POST"})
    .reply(200, opts=>{
      efforts.push(JSON.parse(String(opts.body)).reasoning_effort);
      return efforts.length===1 ? {choices:[{finish_reason:"length",message:{content:"{"}}]} :
        llmReply({t:"SS",g:[{a:{f:"ball"},e:["wind"]}],f:65,r:"风吹乱了校长的发型。"});
    }).times(2);
  const res=await call(path,"POST",await makeToken({path,method:"POST"}),{...job,client_version:"2.15.1"});
  expect(res.status).toBe(200);
  expect(efforts).toEqual(["medium","low"]);
  expect(logs.filter(l=>l.event==="spell_attempt")).toMatchObject([
    {validation:"truncated"},{validation:"accepted",retry_reason:"truncated",correction_succeeded:true,ungraded:false}]);
  expect(JSON.stringify(logs)).not.toContain(job.remarks);
});
