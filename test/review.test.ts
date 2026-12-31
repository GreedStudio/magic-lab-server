import { expect, it } from "vitest";
import { checkCandidate } from "../src/spells";
import { correctionFor, decodeGraph, directorFor } from "../src/graph";
import { timeline } from "../src/timeline";
import { grades, compactGraph, expandGraph } from "../src/graph-wire";

const profile = directorFor("2.15.0");
const ball = { a:{form:"ball"}, e:["ice"] };
const graph = (...g:unknown[]) => ({g, f:84, r:"今天的塔楼还是安全的。"});
const check = (g: unknown[]) => checkCandidate(graph(...g), profile);

it("七段并行按起点和中途衔接，串行超限精确指出末段和超出量", () => {
  const g = [{...ball,du:12},{...ball,du:10,p:[1],on:"start",after:.5},
    {...ball,du:6,p:[2],on:"start",after:.8},{...ball,p:[3],on:"midway"},
    {...ball,p:[4],cue:"sequence"},{...ball,p:[5],cue:"sequence",du:5},{...ball,p:[6],cue:"sequence",du:3}];
  expect(timeline(g)?.seconds).toBeCloseTo(16.3);
  expect(decodeGraph(graph(...g))).toBeTruthy();
  const long = graph(...g.map(n => "on" in n ? {...n,on:"end"} : n));
  expect(decodeGraph(long)).toBeNull();
  expect(correctionFor(long).message).toMatch(/g\[6\].*41\.3.*1\.3/);
  expect(checkCandidate(long, profile)).toMatchObject({ok:false,validation:{detail:"timeline"}});
  expect(decodeGraph(graph({...ball,du:15},{...ball,du:15,p:[1]},{...ball,du:10,p:[2]}))).toBeTruthy();
});

it("任意和全部汇合、重复触发、每个成员的首尾分开计算，拒绝前向引用", () => {
  const parents = [{...ball,du:12},{...ball,du:4}];
  const finish = { ...ball,du:10,p:[1,2] };
  expect(timeline([...parents,{...finish,on:"any"}])?.seconds).toBe(14);
  expect(timeline([...parents,{...finish,cue:"group"}])?.seconds).toBe(22);
  expect(timeline([...parents,{...finish,on:"any",each:true}])?.seconds).toBe(22);
  const repeated = timeline([{...ball,rep:3,dt:1,du:10},
    {...ball,p:[1],on:"charge",each:true,du:5},{...ball,p:[2],on:"start"}]);
  expect(repeated?.spans[1].first).toBeCloseTo(2.4);
  expect(repeated?.spans[1].last).toBeCloseTo(4.4);
  expect(repeated?.spans[2].first).toBeCloseTo(2.4);
  expect(repeated?.seconds).toBe(12);
  expect(timeline([{...ball,p:[1]}])).toBeNull();
});

it("八枚天降晶体接三道环斩，保留原收尾、位置与触发关系", () => {
  const rain = {a:{form:"crystal",d:"rain"},e:["ice"],fin:"embed_ground",n:8};
  const waves = {a:{form:"wave",mode:"ring_wave"},e:["ice"],n:3,p:[1],on:"ground",at:"contact"};
  expect(check([rain,waves])).toMatchObject({ok:true,spell:{design:graph(rain,waves)}});
  expect(check([{...rain,touch:"attach"},waves]).ok).toBe(false);
});
it("短键覆盖所有模型字段，枚举和评语原样往返，同层别名冲突拒绝",()=>{
  function visit(node:any) {
    if(node.properties){
      for(const [name,child] of Object.entries(node.properties)){
        expect(name.length).toBeLessThanOrEqual(2);
        visit(child);
      }
      for(const field of node.required ?? []) expect(Object.hasOwn(node.properties,field)).toBe(true);
    }
    if(node.items) visit(node.items);
    node.anyOf?.forEach(visit);
  }
  visit(profile.grammar);
  const original = {...graph({a:{form:"hand",gesture:"double_heart",mode:"cast"},n:2,e:["fire"],role:"lead",
      v:{anchor:"sky",layout:"ring",motion:"orbit",cadence:"sync",group_size:1}},
    {a:{cmd:"emit",body:"heart",d:"projectile"},p:[1],on:"midway",each:true,at:"mouth",
      x:[{fx:"charm",when:"freeze",alt:"slow",event:"hit"}],e:["fire"],outro:"scatter"}),
    style:"grand",sky:["snow"],r:"这次的 sky 终于有了颜色。"};
  const compact = compactGraph(original) as object;
  expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(original).length);
  expect(expandGraph(compact)).toEqual(original);
  expect(checkCandidate({...compact,t:"SSS"},profile)).toMatchObject({ok:true,spell:{rank:"SSS",design:original}});
  for(const bad of [{f:"ball",form:"sword"},{f:"sword",bad:"domain"},{f:"xyz"}]){
    expect(check([{...ball,a:bad}]).ok).toBe(false);
  }
});
it("六个级别由模型直出，分数与等级互不覆盖，所有示例都能运行",()=>{
  expect(profile.grammar.required).toContain("t");
  for (const t of grades) {
    const reply = {t,f:100,r:"很强。非常强。",g:[{a:{f:"ball"},e:["ice"]}]};
    expect(checkCandidate(reply,profile)).toMatchObject({ok:true,spell:{rank:t,flair:100}});
    expect(checkCandidate({...reply,t:"SSSS"},profile)).toMatchObject({ok:true,validation:{ungraded:true}});
  }
  const examples = profile.instructions.split("# 例子")[1].trim().split("\n");
  for(const line of examples) expect(checkCandidate(JSON.parse(line),profile).ok).toBe(true);
});

it("不会为客户端可忽略的收尾或可播放的区域命中申请纠错",()=>{
  const design=graph(
    {a:{form:"beam",d:"instant"},e:["light"],fin:"slam",touch:"pierce"},
    {a:{form:"star",d:"rain"},e:["fire"],fin:"slam"},
    {a:{art:"nuclear"},p:[2],on:"ground",e:["fire"]},
    {a:{apply:"area"},e:["dark"],res:"void",p:[3],on:"midway"},
  );
  const result=checkCandidate(design,profile);
  if(!result.ok)throw Error(result.correction?.message);
  expect(result.spell.design).toEqual(design);
  expect(decodeGraph(result.spell.design,true)).toBeTruthy();
  const bad=checkCandidate({...design,g:[...design.g,{...ball,p:[7]}]},profile);
  if(bad.ok)throw Error("前向引用");
  expect(bad.correction?.message).toContain("第5段");
  expect(bad.correction?.message).not.toMatch(/第[1-4]段/);
});

it("2.16 的聚能示例、落印触地和纯命中回放，旧版仍走原提示词",()=>{
  const next=directorFor("2.16.0-preview");
  expect(next.instructions).toContain("法印与汇聚");
  expect(profile.instructions).not.toContain("法印与汇聚");
  expect(next.grammar).toEqual(profile.grammar);
  for(const line of next.instructions.split("# 例子")[1].trim().split("\n")){
    const sample=JSON.parse(line);
    expect(sample).not.toHaveProperty("r");
    expect(checkCandidate(sample,next).ok).toBe(true);
  }
  const drop=checkCandidate({t:"S",...graph(
    {a:{f:"sigil",d:"summon",m:"drop"},mt:"solid",e:["gold"]},
    {a:{ap:"area"},p:[1],on:"ground",x:["fracture"],e:["earth"]}
  )},next);
  expect(drop).toMatchObject({ok:true,spell:{rank:"S"}});
  expect(checkCandidate(graph({a:{ap:"area"},e:["gold"]}),next)).toMatchObject({
    ok:true,validation:{emptyApplications:1}
  });
});
