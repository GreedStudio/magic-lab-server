import {directorFor} from "../src/graph";
import { describe, expect, it } from "vitest";
import { decodeGeneratedGraph, decodeGraph, decodeModelGraph, graphRequest } from "../src/graph";

const orb = { a: { form: "ball" }, e: ["ice"], x: ["freeze"] };
const graph = (g: unknown[]) => ({ g, f: 82, r: "寒假提前了十秒钟。" });

describe("仅生成阶段的局部修复", () => {
  const beam = { a: { form: "beam", d: "channel" }, e: ["light"] };
  const follow = { ...beam, cue: "impact" };
  it("补全单线分镜的相邻引用，不改变原对象和存档校验", () => {
    const input = graph([
      { a: { form: "sword", d: "summon" }, e: ["light"] },
      { a: { art: "slash" }, e: ["wind"], cue: "sequence" },
      { ...beam, cue: "sequence" },
      { ...orb, at: "contact", on: "hit" },
    ]);
    const result = decodeModelGraph(input);
    expect(result?.design.g.map(n => n.p)).toEqual([undefined, [1], [2], [3]]);
    expect(decodeGeneratedGraph(result?.design)).toEqual(result);
    expect(decodeGraph(input)).toBeNull();
    expect(decodeModelGraph(graph([orb, { ...beam, cue:"member" }]))?.design.g[1].p).toEqual([1]);
  });
  it("仅移除不兼容的收尾，保留贯穿、领域和有效插地", () => {
    const blade = { a:{ form:"sword", d:"rain" }, e:["light"], fin:"embed_ground" };
    const field = { a:{field:"domain"}, e:["dark"], du:4, x:["pull"] };
    const ray = { ...beam, touch:"pierce", x:["pierce","launch"] };
    const input = graph([blade, { ...field, fin:"hover" }, { ...ray, fin:"through" }]);
    expect(decodeModelGraph(input)?.design.g).toEqual([blade, field, ray]);
    expect(decodeModelGraph(input, false)).toBeNull();
    expect(decodeGraph(input)).toBeNull();
    expect(decodeModelGraph(graph([{...orb,fin:"burst",touch:"stop"},follow]))?.design.g)
      .toEqual([{...orb,touch:"stop"},{...follow,p:[1]}]);
  });
  it("不猜测分支或指令，不绕开结构、时长和事件可达性检查", () => {
    for (const steps of [
      [follow], [orb,beam,follow], [{...orb,cue:"parallel"},follow],
      [orb,{...follow,p:[2]}], [orb,{...follow,p:[]}], [orb,{...follow,cue:"group"}],
      [orb,{...follow,on:"hit"}], [orb,{a:{cmd:"destroy"},cue:"impact"}],
      [{...orb,quiet:true,x:undefined},follow],
      [{a:{form:"ball"},quiet:true,e:["ice"]},follow],
      [{...orb,fin:"unknown"}], [{...beam,fin:"burst",script:"x"}],
      [{...orb,fin:"flyby"},{...beam,p:[1],on:"ground"}],
      [{...orb,du:15},{...follow,du:15},{...follow,du:15}],
    ]) expect(decodeModelGraph(graph(steps))).toBeNull();
  });
});

describe("动作图契约", () => {
  it("旧动作图可保留原有配乐标记，拒绝任意文件名", () => {
    for (const summon of ["witch", "banshee", "maiden"]) {
      const base = graph([{a:{summon,attack:"ball",shots:2},e:["light"]}]);
      for (const bgm of ["anthem","nocturne","bloom","march","scherzo"]) {
        const request = {...base, bgm};
        expect(decodeGeneratedGraph(request)?.design).toEqual(request);
      }
      expect(decodeGeneratedGraph({...base, bgm:"arbitrary.mp3"})).toBeNull();
    }
  });
  it("十秒领域、并行汇合和条件动作", () => {
    const input = graph([
      { a: { field: "domain", follow: "victim" }, du: 10, x: ["stasis"] },
      orb,
      {
        a: { apply: "enemy" },
        p: [1, 2],
        on: "end",
        x: [{ fx: "death", when: "freeze", alt: "slow" }],
      },
    ]);
    expect(decodeGraph(input)?.design).toEqual(input);
    const request = graphRequest(
      "test",
      4096,
      { name: "冬至", chant: "雪", remarks: "" },
      false, directorFor("2.14.0"),
    );
    expect(request.response_format.json_schema.strict).toBe(true);
    expect(request.response_format.json_schema.schema.required).not.toContain("bgm");
    expect(request.response_format.json_schema.schema.properties).not.toHaveProperty("bgm");
    expect(request.messages[0].content).not.toMatch(/bgm|配乐/);
    expect(request.messages).toHaveLength(2);
    expect(JSON.stringify(request.response_format)).not.toContain("maxItems");
  });
  it.each(
    [
      [],
      [{ a: { form: "ball" } }],
      Array(13).fill(orb),
      [{ ...orb, n: 13 }],
      [{ ...orb, p: [1] }],
      [orb, { ...orb, p: [1, 1] }],
      [orb, { ...orb, p: [2] }],
      [orb, { ...orb, p: [0] }],
      [{ ...orb, script: "x" }],
      [{ ...orb, a: { form: "ball", summon: "wolf" } }],
      [{ a: { apply: "enemy" } }],
      [orb, { a: { cmd: "merge" }, p: [1] }],
      [{ a: { buff: ["flight", "mount"], mount: "wolf" } }],
      [{ a: { buff: ["enlarge", "shrink"] } }],
      [orb, { a: { cmd: "destroy", body: "ball" }, p: [1] }],
      [
        { ...orb, du: 15 },
        { ...orb, p: [1], du: 15 },
        { ...orb, p: [2], du: 15 },
      ],
    ].map((g) => ({ g })),
  )("拒绝不受支持的动作 $g", ({ g }) => {
    expect(decodeGraph(graph(g))).toBeNull();
  });
});

describe("generation preflight", () => {
  it.each([
    [orb, { a: { cmd: "destroy" }, p: [1], on: "end" }],
    [{ ...orb, at: "contact" }],
    [orb, orb],
    [
      { a: { form: "arrow" }, e: ["light"], quiet: true },
      { ...orb, p: [1], cue: "impact" },
    ],
    [{ a: { summon: "wolf", shots: 3 }, e: ["wind"] }],
    [{ a: { scene: ["snow"] } }, { ...orb, p: [1], cue: "impact" }],
    [{ a: { buff: ["flight"] } }, { ...orb, p: [1], on: "ready" }],
  ])(
    "rejects unreachable or duplicate generated actions while keeping saved designs readable",
    (...g) => {
      expect(decodeGraph(graph(g))).not.toBeNull();
      expect(decodeGeneratedGraph(graph(g))).toBeNull();
    },
  );
  it("accepts a pack with per-body effects and a shared finish", () => {
    expect(
      decodeGeneratedGraph(
        graph([
          { a: { summon: "dog" }, n: 4, e: ["wind"], v: { layout: "legion" } },
          { a: { art: "quake" }, p: [1], cue: "member", role: "support" },
          {
            a: { art: "nuclear" },
            p: [1, 2],
            cue: "group",
            role: "finale",
            frame: "wide",
          },
          {
            a: { apply: "front", reach: 12, angle: 120, limit: 3 },
            x: ["stun"],
            p: [3],
            cue: "impact",
          },
        ]),
      ),
    ).not.toBeNull();
    expect(
      decodeGraph(graph([orb, { ...orb, cue: "member", on: "hit", p: [1] }])),
    ).toBeNull();
  });
});

describe("实体收尾", () => {
  const blade = {a:{form:"sword",d:"rain"},e:["light"],fin:"embed_ground"};
  const wave = {a:{form:"wave",d:"area"},e:["ice"],p:[1],on:"ground",at:"contact"};
  it("插地和消散可分开编排，拒绝无来源或矛盾的动作", () => {
    const steps = [blade,wave,{...wave,on:"vanish"}];
    expect(decodeGeneratedGraph(graph(steps))?.design.g).toEqual(steps);
    expect(decodeGeneratedGraph(graph(steps),false)).toBeNull();
    for (const n of [{...blade,fin:"flyby"}, {...blade,fin:"through"}, {...blade,touch:"pierce"},
      {...blade,fin:"attach"}, orbWith("hover"),{a:{form:"beam"},e:["light"]},
      {a:{summon:"whale",attack:"beam"},e:["water"]}]) {
      expect(decodeGraph(graph([n,wave]))).toBeNull();
    }
    expect(decodeGraph(graph([blade,{...wave,a:{cmd:"bind"}}]))).toBeNull();
    expect(decodeGraph(graph([blade,{...wave,a:{cmd:"destroy"},on:"vanish"}]))).toBeNull();
    expect(decodeGraph(graph([{a:{summon:"whale",attack:"ram"},v:{anchor:"sky"},e:["water"]},wave]))).toBeTruthy();
  });
  function orbWith(fin:string) { return {...orb,fin}; }
  it("仅向支持收尾的客户端启用新结构，不污染其他请求", () => {
    for(const enabled of [true,false,true]) {
      const job = graphRequest("test",4096,{name:"流星",chant:"落下吧",remarks:""},false,directorFor(enabled?"2.3.7":"2.0.0"));
      const node = job.response_format.json_schema.schema.properties.g.items.properties;
      expect(node.on.enum.includes("ground")).toBe(enabled);
      expect(node.on.enum.includes("vanish")).toBe(enabled);
      expect(!!node.fin).toBe(enabled);
      expect(job.messages[0].content.includes("embed_ground")).toBe(enabled);
    }
  });
});
