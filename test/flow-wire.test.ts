import { describe, expect, it } from "vitest";
import { decodeSpell, responseFormat } from "../src/flow-wire";
import { VALID_FLOW, WIRE_FLOW } from "./helpers";

const material = { name: "天雷", chant: "巨掌抛向天空，落地时雷霆炸裂", remarks: "落地时雷霆炸裂" };
const hand = { s: "hand", d: "summon", e: ["earth"], hm: "grab", z: "giant" };
const thunder = {
  s: "beam", d: "instant", e: ["lightning"], n: 4, sk: true,
  v: { a: "sky", l: "cardinal", c: "sync", m: "fixed" },
  x: ["chain", { t: "explosion", w: "freeze", o: "slow" }],
};
const join = { q: "雷霆炸裂", a: "land", o: "landing_point", tr: "burst" };
const decode = (stages: unknown[], extra = {}) => decodeSpell({ ...WIRE_FLOW, s: stages, ...extra }, material);

describe("短键传输与游戏协议隔离", () => {
  it("缺省值恢复成长键；不改写原始响应", () => {
    expect(decodeSpell(WIRE_FLOW, material)).toEqual({
      ...VALID_FLOW, stages: [{ ...VALID_FLOW.stages[0], size: "large", effects: [] }],
    });
    expect(WIRE_FLOW.s[0]).not.toHaveProperty("count");
    expect(JSON.stringify(WIRE_FLOW).length).toBeLessThan(JSON.stringify(VALID_FLOW).length);
  });
  it("展开跨阶段衔接、阵型、条件和继承体型", () => {
    expect(decode([hand, thunder], { j: [join], h: true, a: ["snow", "wind"] })).toMatchObject({
      caster_hover: true, atmosphere: ["snow", "wind"],
      stages: [{ shape: "hand", hand_mode: "grab" }, {
        count: 4, shape: "beam", size: "giant", after: "land", origin: "landing_point",
        transition: "burst", evidence: "雷霆炸裂", sky_strike: true,
        volley: { anchor: "sky", layout: "cardinal", cadence: "sync", motion: "fixed" },
        effects: [{ type: "chain" }, { type: "explosion", when: "freeze", otherwise: "slow" }],
      }],
    });
    expect(decode([hand, thunder], { j: [{ ...join, q: "凭空捏造" }] })?.stages).toHaveLength(1);
  });
  it("衔接数量必须比阶段数少一，每项必须有完整依据", () => {
    expect(decode([hand, thunder])).toBeNull();
    expect(decode([hand], { j: [join] })).toBeNull();
    expect(decode([hand, thunder], { j: [{ ...join, q: undefined }] })).toBeNull();
  });
  it("清除不适用的外观默认值，但拒绝非法值与错配的攻击", () => {
    const step = { s: "column", e: ["lightning"], d: "channel", n: 4 };
    expect(decode([{ ...step, r: false, rs: "slow", w: "pulse", ob: "natural", at: "ram", sh: 1 }]))
      .toEqual(decode([step]));
    expect(decode([{ ...step, rs: "broken" }])).toBeNull();
    expect(decode([{ ...step, at: "beam" }])).toBeNull();
  });
  it("区分自身飞行与动物喷射", () => {
    const self = { s: "ring", e: ["wind"], t: "self", d: "instant" };
    expect(decode([self], { c: ["flight","muscle"], fly: "sword" }))
      .toMatchObject({ caster_forms: ["flight","muscle"], flight_mode: "sword" });
    expect(decode([self], { c: ["mount","flight"] })).toBeNull();
    const bird = { s: "flock", e: ["ice"], d: "projectile", an: "eagle", at: "wave", sh: 5 };
    expect(decode([bird])).toMatchObject({ stages: [{ variant: "eagle", attack: "wave", shots: 5 }] });
    expect(decode([{ ...bird, at: "ball" }])).toBeNull();
  });
  it("拒绝长短键混用、越界、错误类型和非法嵌套", () => {
    expect(decodeSpell(VALID_FLOW, material)).toBeNull();
    expect(decode([hand], { f: 101 })).toBeNull();
    expect(decode([hand], { r: "https://bad" })).toBeNull();
    expect(decode(Array(5).fill(hand))).toBeNull();
    for (const invalid of [{ n: 13 }, { n: null }, { shape: "ball" }, { an: "eagle" },
      { j: join }, { j: { tr: "burst" } }, { x: ["spawn"] }, { v: { constructor: "x" } }, { x: [{ t: "burn", o: "slow" }] },
      { x: [{ t: "damage", w: "burn", script: "x" }] }, { e: ["fire", "fire"] }]) {
      expect(decode([{ ...hand, ...invalid }])).toBeNull();
    }
  });
  it("结构化输出锁定所有对象的字段", () => {
    function visit(node: any) {
      if (node.type === "object") {
        expect(node.additionalProperties).toBe(false);
        for (const key of node.required ?? []) expect(Object.hasOwn(node.properties, key)).toBe(true);
        Object.values(node.properties).forEach(visit);
      }
      if (node.items) visit(node.items);
      node.anyOf?.forEach(visit);
    }
    visit(responseFormat.json_schema.schema);
  });
});

describe("扩展选项的边界", () => {
  const read = (stage:object) => decodeSpell({...WIRE_FLOW,s:[{s:"familiar",d:"summon",e:["soul"],...stage}]},material);
  it("拒绝不存在的使魔、错配的阵地和非法变形",()=>{
    expect(read({su:"golem",ai:"guard"})).toMatchObject({stages:[{summon_kind:"golem",behavior:"guard"}]});
    for (const bad of [{su:"evil.js"},{bd:"sphere"},{mo:"GodMode"},{al:2},{s:"ball",su:"angel"}]) expect(read(bad)).toBeNull();
  });
  it("使魔、魔眼和神明只允许独立的投射攻击", () => {
    for (const s of ["eye", "avatar", "familiar"]) {
      for (const at of ["ball", "wave", "beam"]) {
        expect(read({s,at})).toMatchObject({stages:[{shape:s,attack:at}]});
        expect(read({s,at,sh:3})).toBeNull();
      }
    }
  });
  it("自身能力与客户端编译约束一致",()=>{
    expect(decode([hand],{c:["blink"]})).toBeNull();
    const self={s:"ring",e:["wind"],d:"instant",t:"self"};
    expect(decode([self],{c:["mount"]})).toBeNull();
    expect(decode([{...self,x:["stun"]}],{c:["flight"]})).toBeNull();
    expect(decode([{...self,v:{a:"sky"}}],{c:["flight"]})).toBeNull();
  });
});

describe("客户端能力表", () => {
  for (const [shape, limit] of Object.entries({familiar:3, avatar:3, domain:3, dragon:3, wave:5, beam:5, river:1})) {
    it(shape + " 的实体数量边界", () => {
      const make = (n: number) => decodeSpell({...WIRE_FLOW, s:[{s:shape, e:["light"],d:"summon", n}]}, material);
      expect(make(limit)).toMatchObject({stages:[{shape,count:limit}]});
      expect(make(limit+1)).toBeNull();
    });
  }
});
