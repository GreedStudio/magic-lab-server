import { directorFor } from "../src/graph";
import { describe, it, expect } from "vitest";
import schema from "../src/design.json";
import { graphRequest, decodeGraph } from "../src/graph";
import { checkCandidate } from "../src/spells";
import { previousDesign, expanded } from "../src/composition";
const profile = directorFor("2.15.0");
const weather = schema.properties.sky.items.enum;
const elements = schema.properties.g.items.properties.e.items.enum;
const spell = (...g: unknown[]) => ({ g, f: 85, r: "今天的气象预报要重写了。" });
const ball = { a: { form: "ball" }, e: ["fire"] };
const request = (modern: boolean) =>
  graphRequest(
    "test",
    8192,
    { name: "测试", chant: "测试", remarks: "" },
    false,
    directorFor(modern ? "2.15.0" : "2.14.0"),
  );
describe("2.15 编排及生成校验", () => {
  it("保留全部已知元素、全局天气及分段天气，重复只消去相同项", () => {
    const raw = {
      ...spell({ ...ball, e: [...elements, "fire"] }, { a: { scene: weather }, e: ["wind"] }),
      sky: [...weather, "snow"],
    };
    const r = checkCandidate(raw, profile);
    if (!r.ok) throw Error(r.correction?.message);
    const d = r.spell.design as any;
    expect(d.sky).toEqual(weather);
    expect(d.g[0].e).toEqual(elements);
    expect(d.g[1].a.scene).toEqual(weather);
    expect(decodeGraph(d)).toBeTruthy();
    expect(raw.sky.length).toBe(weather.length + 1);
    expect(checkCandidate({ ...raw, sky: [...weather, "script"] }, profile).ok).toBe(false);
    expect(checkCandidate({ ...spell(ball), goals: ["script"] }, profile).ok).toBe(true);
    expect(checkCandidate(spell({ ...ball, e: [...elements, "unsupported"] }), profile).ok).toBe(false);
  });
  it("保留可播放的根中心，禁止执行任意字段", () => {
    const root = { at: "center", a: { field: "domain", motif: "abyss" }, e: ["dark"], x: [] };
    expect(checkCandidate(spell(root), profile).ok).toBe(true);
    expect(checkCandidate(spell({ ...root, at: "contact" }), profile).ok).toBe(true);
    expect(checkCandidate(spell({ ...root, a: { field: "clock", motif: "abyss" } }), profile).ok).toBe(false);
    expect(checkCandidate(spell({ ...root, run: "foo" }), profile).ok).toBe(false);
  });
  it("不将旧的模型清单转成强制条件或新增命中效果", () => {
    const original = spell(ball);
    const result = checkCandidate({ ...original, goals: ["charm","launch@1:击飞","fear"] }, profile);
    expect(result).toMatchObject({ok:true,spell:{design:original}});
    if (result.ok) expect(result.spell.design).toEqual(original);
  });
  it("高速双轮和环形斩击已有基础伤害，不强制补写 damage 或重复结算", () => {
    const input = spell(
      { a: { form: "ring", d: "projectile", spin: "fast", mv: "roll" }, e: ["fire", "wind"],
        n: 2, speed: 28, touch: "pierce", tr: "emerge" },
      { a: { form: "wave", mode: "ring_wave" }, p: [1], cue: "impact", at: "contact",
        e: ["fire", "wind"], z: "large", du: 0.6, tr: "burst" },
    );
    const goals = ["ring", "fire", "wind", "damage"];
    const result = checkCandidate({ ...input, goals }, profile);
    if (!result.ok) throw Error(result.correction?.message);
    expect((result.spell.design as any).g).toEqual(input.g);
    for (const n of [{ ...ball, quiet: true }, { ...ball, morph: "sheep" }, { ...ball, x: ["charm"] },
      { ...ball, x: [{ fx: "heal", event: "hit" }] }, { a: { form: "shield" }, e: ["gold"] }]) {
      expect(checkCandidate({ ...spell(n), goals: ["damage"] }, profile).ok).toBe(true);
    }
    expect(checkCandidate({ ...spell(ball), goals: ["true_damage"] }, profile).ok).toBe(true);
  });
  it("对无效依赖保留原始动作图，后续不做语义相似度判断", () => {
    const g = Array.from({ length: 8 }, (_, i) => ({ ...ball, ...(i ? { p: [i], on: "end" } : {}) }));
    const invalid = checkCandidate(spell(...g.slice(0, 7), { ...g[7], p: [9] }), profile);
    if (invalid.ok) throw Error("引用不存在");
    expect(invalid.correction?.previous).toBeTruthy();
    expect(checkCandidate(spell(ball), profile).ok).toBe(true);
  });
  it("旧版回复只转换副本，新模型及收藏原图继续使用扩展协议", () => {
    expect(expanded("2.14.1")).toBe(false);
    expect(expanded("2.15.0")).toBe(true);
    const next = request(true).response_format.json_schema.schema.properties;
    const legacy = request(false).response_format.json_schema.schema.properties;
    expect(next.g.items.properties.e.items.enum).toEqual(elements);
    expect(next.sk.items.enum).toEqual(weather);
    const actions = next.g.items.properties.a.anyOf.map((a: any) => a.properties);
    expect(actions.find((a: any) => a.sc).sc.items.enum).toEqual(weather);
    expect(actions.find((a: any) => a.s).s.enum).toContain("tentacle");
    expect(legacy.goals).toBeUndefined();
    expect(JSON.stringify(legacy)).not.toContain('"tentacle"');
    expect(request(false).messages[0].content).not.toContain("a.motif");
    const input = {
      ...spell(
        { a: { summon: "cat" }, e: elements, x: ["true_damage"] },
        { a: { apply: "all" }, morph: "sheep", e: ["life"] },
      ),
      sky: weather,
    };
    const copy = structuredClone(input);
    previousDesign(copy);
    expect(copy.sky).toHaveLength(3);
    expect(copy.g[0]).toMatchObject({ a: { summon: "tiger" }, x: ["damage"] });
    expect(input.g[0]).toMatchObject({ a: { summon: "cat" }, x: ["true_damage"] });
    expect(decodeGraph(copy)).toBeTruthy();
  });
  it("新召唤物允许实际触地触发，静态及远程没有伪造触地", () => {
    const cat = { a: { summon: "cat" }, e: ["light"], fin: "slam" };
    const child = { ...ball, p: [1], on: "ground", at: "contact" };
    expect(checkCandidate(spell(cat, child), profile).ok).toBe(true);
    expect(checkCandidate(spell({ ...cat, a: { summon: "cat", attack: "beam" } }, child), profile).ok).toBe(
      false,
    );
  });
});
it("模型端避免展开数组长度和重复的全量枚举，首次与纠错共用轻量约束", () => {
  for (const version of ["2.14.0", "2.15.0", "2.15.1-preview"]) {
    const route = directorFor(version);
    for (const correction of [false, true, { message: "补全触须" }]) {
      const { json_schema } = graphRequest(
        "m", 8192, { name: "触须", chant: "深渊", remarks: "" }, correction, route,
      ).response_format;
      expect(json_schema.strict).toBe(true);
      expect(JSON.stringify(json_schema.schema)).not.toMatch(/"(minItems|maxItems)":/);
      expect(json_schema.schema.properties.goals).toBeUndefined();
    }
  }
});
it("枚举、空数组和无效动作仍受校验", () => {
  expect(checkCandidate(spell({ ...ball, e: [] }), profile).ok).toBe(false);
  expect(checkCandidate(spell({ a: { scene: [] }, e: ["wind"] }), profile).ok).toBe(false);
});
it("分发固定版本的提示词、纠错指令及对应的模型协议", () => {
  for (const [version, id] of [
    ["2.13.3", "2.5.0"],
    ["2.14.1", "2.14.0"],
    ["2.15.0-preview", "2.15.0"],
    ["2.16.2", "2.16.0"],
  ]) {
    const route = directorFor(version);
    expect(route.id).toBe(id);
    for (const retry of [false, true, { message: "补全缺失项" }]) {
      const job = graphRequest("m", 8192, { name: "火", chant: "火花", remarks: "" }, retry, route);
      expect(job.messages[0].content.startsWith("# 职责")).toBe(true);
      expect(job.messages[0].content.includes("多元素导演")).toBe(expanded(id));
      expect(job.messages[0].content.includes("手势")).toBe(id !== "2.5.0");
      expect(!!job.response_format.json_schema.schema.properties.t).toBe(expanded(id));
      expect(JSON.parse(job.messages[1].content)).toEqual({ name: "火", chant: "火花", remarks: "" });
    }
  }
});
