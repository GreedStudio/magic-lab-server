import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { GRAPH, activateMocks, api, deactivateMocks, expectError, makeToken, mockJwks } from "./helpers";

beforeEach(async () => {
  activateMocks();
  await mockJwks();
});
afterEach(() => deactivateMocks());

const entry = (id: string) => ({ id, raw: { schema_version:3, design:GRAPH }, review: "不错。" });

async function put(sub: string, body: unknown) {
  return api("/v1/library", { method: "PUT", token: await makeToken({ sub, method: "PUT", path: "/v1/library" }), body:{client_version:"2.0.1", ...(body as object)} });
}
async function get(sub: string) {
  return api("/v1/library", { token: await makeToken({ sub, path: "/v1/library" }) });
}

describe("魔法书云同步", () => {
  it("启动接口只返回当前身份和对应环境的魔法书，续期接口保持轻量", async () => {
    const path = "/v1/bootstrap";
    const sub = "6042";
    const bootstrap = async (channel: "production" | "sandbox" = "production") =>
      api(path, {token: await makeToken({sub, path, channel})});
    expect((await api(path, {token: await makeToken({sub, path:"/v1/me"})})).status).toBe(401);
    const empty = {revision:0, entries:[], slots:[]};
    expect(await (await bootstrap()).json()).toMatchObject({user:{id:sub},remaining_credits:50,library:empty});
    const book = {revision:0, entries:[entry("u42")], slots:["u42","p0","","",""]};
    expect((await put(sub, book)).status).toBe(200);
    expect(await (await bootstrap()).json()).toMatchObject({remaining_credits:50,library:{...book,revision:1}});
    expect(await (await bootstrap("sandbox")).json()).toMatchObject({payments_enabled:false,library:empty});
    expect(await (await api(path, {token:await makeToken({sub:"6043",path})})).json()).toMatchObject({library:empty});
    expect(await (await api("/v1/me", {token:await makeToken({sub})})).json()).not.toHaveProperty("library");
  });
  it("空书 revision 0；PUT 乐观锁递增；GET 返回收藏与快捷栏", async () => {
    const sub = "6001";
    const empty = (await (await get(sub)).json()) as any;
    expect(empty).toEqual({ revision: 0, entries: [], slots: [] });

    const res = await put(sub, { revision: 0, entries: [entry("u1"), entry("u2")], slots: ["u1", "u2"] });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).revision).toBe(1);

    const loaded = (await (await get(sub)).json()) as any;
    expect(loaded.revision).toBe(1);
    expect(loaded.entries.length).toBe(2);
    expect(loaded.slots).toEqual(["u1", "u2"]);
  });

  it("过期 revision 409；并发写只有一个成功", async () => {
    const sub = "6002";
    await put(sub, { revision: 0, entries: [entry("u1")], slots: [] });
    await expectError(await put(sub, { revision: 0, entries: [], slots: [] }), 409, "revision_conflict");

    const [a, b] = await Promise.all([
      put(sub, { revision: 1, entries: [entry("u1"), entry("u2")], slots: [] }),
      put(sub, { revision: 1, entries: [entry("u3")], slots: [] }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const final = (await (await get(sub)).json()) as any;
    expect(final.revision).toBe(2);
  });

  it("大小与 ID 限制", async () => {
    const sub = "6003";
    await expectError(await put(sub, { revision: 0, entries: [{ id: "x1" }], slots: [] }), 400);
    await expectError(await put(sub, { revision: 0, entries: [entry("u1")], slots: ["u1", "u1", "u1", "u1", "u1", "u1"] }), 400);
    await expectError(await put(sub, { revision: 0, entries: Array.from({ length: 201 }, (_, i) => entry(`u${i}`)), slots: [] }), 400);
    const huge = { id: "u1", blob: "x".repeat(20000) };
    await expectError(await put(sub, { revision: 0, entries: [huge], slots: [] }), 413);
    await expectError(await put(sub, { revision: -1, entries: [], slots: [] }), 400);
    await expectError(await put(sub, { revision: 0, entries: [], slots: [], extra: 1 }), 400);
  });

  it("用户之间互相隔离", async () => {
    await put("6004", { revision: 0, entries: [entry("u1")], slots: ["u1"] });
    const other = (await (await get("6005")).json()) as any;
    expect(other.revision).toBe(0);
    expect(other.entries).toEqual([]);
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM libraries").first<{ n: number }>();
    expect(count?.n).toBeGreaterThanOrEqual(1);
  });

  it("沙箱与生产的魔法书互不影响", async () => {
    const sub = "6006";
    const sandPut = await api("/v1/library", {
      method: "PUT",
      token: await makeToken({ sub, method: "PUT", path: "/v1/library", channel: "sandbox" }),
      body: { client_version:"2.0.1", revision: 0, entries: [entry("u9")], slots: ["u9"] },
    });
    expect(sandPut.status).toBe(200);
    const prod = (await (await get(sub)).json()) as any;
    expect(prod.revision).toBe(0);
    const sand = (await (await api("/v1/library", { token: await makeToken({ sub, path: "/v1/library", channel: "sandbox" }) })).json()) as any;
    expect(sand.revision).toBe(1);
    expect(sand.entries[0].id).toBe("u9");
  });
});
it("按传输字节限制中文存档，拒绝超大内容且不写魔法书", async () => {
  const items = Array.from({length: 10}, (_, i) => ({ id: "u" + i, raw: {chant: "云".repeat(9000)} }));
  await expectError(await put("6099", {revision: 0, entries: items, slots: []}), 413);
  const lib = await (await get("6099")).json() as any;
  expect(lib.revision).toBe(0);
});

it("发布版允许未装备的快捷栏，禁止把开发预设塞进个人收藏", async () => {
  const slots = ["p0","","","u1",""];
  expect((await put("7150",{revision:0,entries:[entry("u1")],slots})).status).toBe(200);
  expect((await (await get("7150")).json() as any).slots).toEqual(slots);
  await expectError(await put("7150",{revision:1,entries:[entry("p1")],slots}),400);
});

it("旧版空写和伪装新版的旧结构均不能覆盖魔法书",async()=>{
  const sub="6118";
  const token=await makeToken({sub,method:"PUT",path:"/v1/library"});
  await expectError(await api("/v1/library",{method:"PUT",token,body:{entries:[],slots:[],revision:0}}),426,"upgrade_required");
  await expectError(await put(sub,{revision:0, entries:[{id:"u1",raw:{schema_version:2,shape:"ball"}}],slots:[]}),400,"invalid_design");
  expect(await (await get(sub)).json()).toEqual({revision:0,entries:[],slots:[]});
});
