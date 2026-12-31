import {directorFor} from "../src/graph";
import {describe,it,expect} from "vitest";
import {correctionFor,decodeModelGraph,graphRequest,supportsOutros,supportsRingWaves} from "../src/graph";
const graph = (g: unknown[])=>({g,f:70,r:"学院实战训练暂时结束。",bgm:"march"});
const beam={a:{form:"beam",d:"channel"},e:["light"]};
const input={name:"光",chant:"闪耀",remarks:""};
describe("2.4 演出和校正契约",()=>{
  it("只为支持环刃的客户端编排径向传播，保留方向和阵列",()=>{
    for (const [version,enabled] of [["2.4.1",false],["2.4.2-preview",true],["2.5.0",true],["2.3.9",false]] as const) {
      expect(supportsRingWaves(version)).toBe(enabled);
      const job=graphRequest("m",4096,input,false,directorFor(version));
      expect(job.messages[0].content.includes("环形斩击")).toBe(enabled);
      expect(JSON.stringify(job.response_format).includes("ring_wave")).toBe(enabled);
    }
    for (const [form,n] of [["wave",6],["ball",1]]) {
      expect(decodeModelGraph(graph([{a:{form,mode:"ring_wave"},e:["ice"],n}]),true,true)).toBeNull();
    }
    for (const motion of ["outward","inward"]) {
      const step={a:{form:"wave",mode:"ring_wave"},at:"caster",n:5,e:["space"],x:["cut"],v:{motion,layout:"helix",cadence:"sequential"}};
      expect(decodeModelGraph(graph([step]),true,true)?.design.g[0]).toEqual(step);
    }
  });
  it("保留合法视觉意图且不虚构落地事件",()=>{
    const invalid={...beam,fin:"slam"};
    const raw=graph([invalid]);
    expect(decodeModelGraph(raw,true,true)?.design.g[0]).toEqual({...beam,outro:"burst"});
    expect(decodeModelGraph(raw,true,false)?.design.g[0]).toEqual(beam);
    expect(invalid.fin).toBe("slam");
    expect(decodeModelGraph(graph([invalid,{a:{art:"quake"},e:["earth"],on:"ground",p:[1]}]),true,true)).toBeNull();
  });
  it("校正请求给出位置、原因和上一轮结构",()=>{
    const broken=graph([{a:{buff:["muscle"]},e:["iron"]},{...beam,p:[1],on:"ready"}]);
    const job=graphRequest("m",4096,input,correctionFor(broken),directorFor("2.14.0"));
    expect(job.messages[2].role).toBe("assistant");
    expect(JSON.parse(job.messages[2].content)).toEqual(broken);
    expect(job.messages[3].content).toContain("第2段");
    expect(job.messages[3].content).toContain("强化");
  });
  it("校正不回传协议外字段、截断数据或任意字符串",()=>{
    for(const data of [null,"external",graph([{...beam,script:"external"}])]){
      expect(correctionFor(data).previous).toBeUndefined();
      expect(correctionFor(data).message).not.toContain("external");
    }
  });
  it("拒绝以同段尚未施加的状态为首段前提",()=>{
    const raw=graph([{...beam,cond:"vulnerable",x:["vulnerable"]}]);
    expect(decodeModelGraph(raw,true,true)).toBeNull();
    expect(correctionFor(raw).message).toContain("状态");
  });
  it("按客户端能力提供新字段和形态限制",()=>{
    for(const v of ["2.3.8","2.4.0","2.4.1-test"]){
      const modern=supportsOutros(v);
      expect(modern).toBe(!v.startsWith("2.3"));
      const p=graphRequest("m",4096,input,false,directorFor(v)).response_format.json_schema.schema.properties.g.items.properties;
      expect(!!p.outro).toBe(modern);
      if(modern)expect(p.a.anyOf.find((a:any)=>a.properties.form?.enum.includes("tether")).properties.d.enum).toEqual(["channel"]);
    }
  });
});

it("将光路限制在新版光束与召唤物吐息，并隔离旧版模型契约", async()=>{
  const {supportsBeamPaths}=await import("../src/graph");
  for(const [version,enabled] of [["2.4.10",false],["2.5.0-preview",true],["2.5.0",true],["",false]] as const){
    expect(supportsBeamPaths(version)).toBe(enabled);
    const job=graphRequest("m",8192,input,false,directorFor(version));
    expect(job.messages[0].content.includes("光路 a.ray")).toBe(enabled);
    const actions=job.response_format.json_schema.schema.properties.g.items.properties.a.anyOf;
    expect(actions.filter((a:any)=>a.properties.ray).length).toBe(enabled?2:0);
    for(const ray of ["straight","arc","spiral","helix","snake","refract","fork","loop","whip"]){
      for(const a of [{form:"beam",d:"channel",ray},{summon:"dragon",attack:"beam",ray}]){
        const spell=decodeModelGraph(graph([{a,e:["fire"]}]),true,true,true,enabled);
        expect(!!spell).toBe(enabled);
      }
    }
  }
  for(const a of [{form:"ball",ray:"arc"},{summon:"dragon",attack:"ram",ray:"loop"},{form:"beam",ray:"bad"}]){
    expect(decodeModelGraph(graph([{a,e:["light"]}]),true,true,true,true)).toBeNull();
  }
});
