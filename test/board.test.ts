import {afterEach,beforeEach,it,expect} from "vitest";
import {env} from "cloudflare:test";
import {GRAPH,activateMocks,deactivateMocks,api,makeToken,mockJwks,mockLlm,VALID_FLOW} from "./helpers";
beforeEach(async()=>{activateMocks();await mockJwks();});
afterEach(deactivateMocks);
async function call(sub:string,body:unknown,path="/v1/board",method="POST",channel:"production"|"sandbox"="production"){
  const token=await makeToken({sub,path,method,channel,username:"Mage"+sub});
  if(body && (method==="PUT"||path==="/v1/board"))body={client_version:"2.0.1",...body as object};
  const res=await api(path,{method,token,body});
  return {status:res.status,...await res.json() as any};
}
async function seed(sub="21",voice=false,grade?:string){
  const material={name:"焰",chant:"点火吧！",remarks:"不要公开"};
  mockLlm(grade ? {...GRAPH,t:grade} : GRAPH);
  const generated=await call(sub,{...material,client_version:grade ? "2.15.1" : "2.0.1",request_id:"spell_01"},"/v1/spells/generate");
  expect(generated.status).toBe(200);
  const entry={id:"u1",raw:{...material,schema_version:3,design:GRAPH,shape:"ball",size:"large",rank:"SSS"},review:VALID_FLOW.review,source:"spell_01",analysis:voice?{seconds:15,voice:80,rhythm:60}:{}};
  expect((await call(sub,{revision:0,slots:[],entries:[entry]},"/v1/library","PUT")).status).toBe(200);
}
const publish={action:"publish",entry:"u1",revision:1};
it("private until shared; ignores spoofed author, rank and like totals; isolates sandbox",async()=>{
  await seed();
  expect((await call("21",{action:"list"})).items).toEqual([]);
  const {id}=await call("21",{...publish,author:"23",likes:999});
  expect(id).toBeTruthy();
  expect((await call("21",publish)).id).toBe(id);
  const list=await call("22",{action:"list"});
  expect(list.items).toHaveLength(1);
  expect(list.items[0]).toMatchObject({author:"21",username:"Mage21",name:"焰",likes:0,mine:0,voiced:0});
  expect(list.items[0].rank).not.toBe("SSS");
  expect((await call("22",{action:"list"},"/v1/board","POST","sandbox")).items).toHaveLength(0);
  const collected=await call("22",{action:"collect",id});
  expect(collected.flow.design.g[0].a.form).toBe("ball");
  expect(JSON.stringify(collected)).not.toContain("不要公开");
  expect((await call("22",undefined,"/v1/me","GET")).remaining_credits).toBe(50);
  expect((await api("/v1/board",{method:"POST",body:{action:"list"}})).status).toBe(401);
});
it("one vote per person, stable retries, ordering, owner-only withdrawal with cascade",async()=>{
  await seed();await seed("23");
  const {id}=await call("21",publish);
  const second=await call("23",publish);
  const vote={action:"like",liked:true,id};
  expect((await call("21",vote)).status).toBe(403);
  expect((await call("22",{action:"list"})).items[0].id).toBe(second.id);
  await Promise.all([call("22",vote),call("22",vote)]);
  const top=(await call("22",{action:"list"})).items[0];
  expect(top).toMatchObject({id,likes:1,liked:1});
  expect((await call("22",{...vote,liked:false})).likes).toBe(0);
  await call("22",vote);
  expect((await call("22",{action:"remove",id})).status).toBe(404);
  expect((await call("21",{action:"remove",id})).removed).toBe(true);
  expect((await call("22",{action:"collect",id})).status).toBe(404);
  expect(await env.DB.prepare("SELECT count(*) n FROM spell_likes").first("n")).toBe(0);
});
it("recordings require matching evidence, roundtrip 15 seconds, stay off list",async()=>{
  await seed("21",true);
  expect((await call("21",publish)).status).toBe(409);
  for(const pcm of ["bad","YQ==","!?!?","A".repeat(960004)])expect((await call("21",{...publish,pcm})).status).toBe(400);
  const pcm=btoa("ab".repeat(360000));
  const {id}=await call("21",{...publish,pcm});
  expect(id).toBeTruthy();
  const row=(await call("21",{action:"mine"})).items[0];
  expect(row.voiced).toBe(1);
  expect(row.pcm).toBeUndefined();
  const preview=await call("22",{action:"preview",id});
  expect(preview.pcm===pcm).toBe(true);
  expect(preview.flow).toBeUndefined();
  expect((await call("22",{action:"collect",id})).pcm===pcm).toBe(true);
});
it("a copied save cannot be published as an original",async()=>{
  await seed();
  const library=await call("21",undefined,"/v1/library","GET");
  await call("22",{revision:0,entries:library.entries,slots:[]},"/v1/library","PUT");
  expect((await call("22",publish)).status).toBe(403);
  expect((await call("21",{...publish,revision:0})).status).toBe(409);
});

it("2.0 收藏回放只采用服务端确认的动作图", async () => {
  const author = "530";
  const material = { name:"飞霜", chant:"霜雪聚为利剑", remarks:"私人备注不要分享" };
  const original = {
    f: 82, r:"学院决定将剑术课移到室外。",
    g:[
      { a:{form:"ball"}, e:["ice"], n:3 },
      { a:{cmd:"merge", body:"sword",d:"rain"}, e:["ice"], p:[1], on:"end" },
    ],
  };
  mockLlm(original);
  const generated = await call(author,{...material,client_version:"2.0.0",request_id:"graph_001"},"/v1/spells/generate");
  expect(generated.status).toBe(200);
  const raw={...material, schema_version:3, size:"large", design:{...GRAPH,g:[{a:{apply:"enemy"},e:["dark"],x:["death"]}]}};
  const entry={id:"u1",raw,source:"graph_001",analysis:{},review:original.r};
  const save=await call(author,{revision:0,slots:["u1"],entries:[entry]},"/v1/library","PUT");
  expect(save.status).toBe(200);
  const shared=await call(author,publish);
  expect(shared.status).toBe(200);
  const copy=await call("531",{action:"collect",id:shared.id});
  expect(copy.flow.design).toEqual(original);
  expect(copy.sizes).toEqual(["large"]);
  expect(JSON.stringify(copy)).not.toContain(material.remarks);
});

it("插地法术只给旧客户端降级返回，原始魔法继续保留完整编排", async()=>{
  const source={...GRAPH,g:[
    {a:{form:"sword",d:"rain"},e:["light"],fin:"embed_ground"},
    {a:{form:"wave",d:"area"},p:[1],on:"ground",e:["fire"]},
    {a:{form:"ball"},p:[1],on:"vanish",e:["ice"]},
  ]};
  const material={name:"星落",chant:"坠入大地",remarks:""};
  mockLlm(source);
  const generated=await call("21",{...material,client_version:"2.3.7",request_id:"spell_02"},"/v1/spells/generate");
  expect(generated.status).toBe(200);
  const entry={id:"u1",raw:{...material,schema_version:3,design:source,shape:"sword",size:"large",rank:"SSS"},review:source.r,source:"spell_02",analysis:{}};
  expect((await call("21",{revision:0,slots:[],entries:[entry]},"/v1/library","PUT")).status).toBe(200);
  const {id}=await call("21",{...publish,client_version:"2.3.7"});
  expect(id).toBeTruthy();
  const old=await call("22",{action:"collect",id,client_version:"2.3.6"});
  expect(old.flow.design.g[0].fin).toBeUndefined();
  expect(old.flow.design.g[1].on).toBe("expire");
  expect(old.flow.design.g[2].on).toBe("expire");
  const next=await call("22",{action:"collect",id,client_version:"2.3.7"});
  expect(next.flow.design.g).toEqual(source.g);
});

it("环形斩击可生成、保存和分享，旧端收藏副本降级为原地冲击", async()=>{
  const source={...GRAPH,g:[{a:{form:"wave",mode:"ring_wave"},at:"caster",n:3,e:["space"],v:{motion:"outward",cadence:"sequential"},x:["cut"]}]};
  const material={name:"断界轮",chant:"剑气斩向四方",remarks:""};
  const client_version="2.4.2";
  mockLlm(source);
  const generated=await call("21",{...material,client_version,request_id:"spell_03"},"/v1/spells/generate");
  expect(generated.status).toBe(200);
  const entry={id:"u1",raw:{...material,schema_version:3,design:source,shape:"wave",size:"large",rank:"SS"},review:source.r,source:"spell_03",analysis:{}};
  expect((await call("21",{revision:0,slots:[],entries:[entry],client_version},"/v1/library","PUT")).status).toBe(200);
  const {id}=await call("21",{...publish,client_version});
  const old=await call("22",{action:"collect",id,client_version:"2.4.1"});
  expect(old.flow.design.g[0].a.mode).toBe("radial");
  expect(old.flow.design.g[0].v).toBeUndefined();
  const next=await call("22",{action:"collect",id,client_version});
  expect(next.flow.design.g).toEqual(source.g);
});

it("双螺旋生成、收藏和分享保留光路，旧客户端拿到直射副本", async()=>{
  const source={...GRAPH,g:[{a:{form:"beam",d:"channel",ray:"helix"},e:["ice","light"]}]};
  const material={name:"双星",chant:"冰光缠绕",remarks:""};
  const client_version="2.5.0";
  mockLlm(source);
  const generated=await call("21",{...material,client_version,request_id:"spell_04"},"/v1/spells/generate");
  expect(generated.status).toBe(200);
  expect(generated.spell.design.g).toEqual(source.g);
  const entry={id:"u1",raw:{...material,schema_version:3,design:source,shape:"beam",size:"large",rank:"SS"},review:source.r,source:"spell_04",analysis:{}};
  expect((await call("21",{revision:0,slots:[],entries:[entry],client_version},"/v1/library","PUT")).status).toBe(200);
  const {id}=await call("21",{...publish,client_version});
  const old=await call("22",{action:"collect",id,client_version:"2.4.10"});
  expect(old.flow.design.g[0].a).toEqual({form:"beam",d:"channel"});
  const next=await call("22",{action:"collect",id,client_version});
  expect(next.flow.design.g).toEqual(source.g);
});

it("分享和收藏沿用服务端生成记录的 B 级，不信任魔法书伪造的 SSS 或重新打分",async()=>{
  await seed("5072",false,"B");
  const {id}=await call("5072",publish);
  expect(id).toBeTruthy();
  const list=await call("5073",{action:"list"});
  expect(list.items[0].rank).toBe("B");
  const collected=await call("5073",{action:"collect",id});
  expect(collected.flow.rank).toBe("B");
});

it("shares verified random spells without private material and rejects altered copy",async()=>{
  const sub="731", client_version="2.17.1";
  mockLlm({...GRAPH,t:"SS",nm:"星光",ch:"闪耀吧！",rm:"私密备注"});
  const {spell}=await call(sub,{random:true,client_version,request_id:"random_01"},"/v1/spells/generate");
  const entry={id:"u1",raw:{...spell.material,schema_version:3,design:GRAPH,shape:"ball",size:"large"},review:spell.review,source:"random_01"};
  expect((await call(sub,{revision:0,slots:[],entries:[entry],client_version},"/v1/library","PUT")).status).toBe(200);
  const {id}=await call(sub,{...publish,client_version});
  expect(id).toBeTruthy();
  const data=await call("732",{action:"collect",id,client_version});
  expect(data.name).toBe("星光");
  expect(data.flow).not.toHaveProperty("material");
  expect(JSON.stringify(data)).not.toContain("私密备注");
  entry.raw.name="改名";
  await call(sub,{revision:1,slots:[],entries:[entry],client_version},"/v1/library","PUT");
  expect((await call(sub,{...publish,revision:2,client_version})).status).toBe(403);
});
