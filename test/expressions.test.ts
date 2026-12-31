import {directorFor} from "../src/graph";
import { expect,it } from "vitest";
import {classicActions,decodeGraph,decodeGeneratedGraph,decodeModelGraph,graphRequest,supportsExpressions} from "../src/graph";
import schema from "../src/design.json";

const graph=(a:Record<string,unknown>,n=1)=>({f:84,r:"又到了验证新魔法的时间。",g:[{a,e:["light"],n}]});

it("按版本隔离手势、佛祖和两种投射物的生成与纠错",()=>{
  for (const version of ["2.13.3","2.14.0-preview","2.14.0","2.5.7","", "2.13.3"]) {
    const enabled=supportsExpressions(version);
    expect(enabled).toBe(version.startsWith("2.14."));
    const req=graphRequest("mock",8192,{name:"比心",chant:"",remarks:""},false,directorFor(version));
    const json=JSON.stringify(req.response_format);
    for(const token of ["heart","poop","buddha","gesture","double_heart","shaka","clap"]){
      expect(json.includes('"'+token+'"')).toBe(enabled);
      expect(req.messages[0].content.includes(token)).toBe(enabled);
    }
    for(const action of [{form:"heart"},{form:"poop"},{summon:"buddha",attack:"beam"},{summon:"bear",attack:"heart"},{form:"hand",gesture:"prayer",mode:"clap"}])
      expect(Boolean(decodeModelGraph(graph(action),true,true,true,true,enabled))).toBe(enabled);
  }
});
it("手势白名单、组数与触发事件",()=>{
  const hand=schema.properties.g.items.properties.a.anyOf.find(x=>x.properties.gesture)!.properties;
  expect(hand.gesture!.enum).toHaveLength(11);
  for(const gesture of hand.gesture!.enum){
    const a={form:"hand",gesture,mode:"cast"};
    expect(decodeGeneratedGraph(graph(a,6))).toBeTruthy();
    expect(decodeGraph(graph(a,7))).toBeNull();
    expect(decodeGraph(graph({...a,form:"ball"}))).toBeNull();
    const hit={a:{form:"heart"},e:["mind"],p:[1],on:"hit"};
    expect(decodeGeneratedGraph({...graph(a),g:[...graph(a).g,hit]})).toBeNull();
    expect(decodeGeneratedGraph({...graph(a),g:[...graph(a).g,{...hit,on:"midway",at:"mouth"}]})).toBeTruthy();
  }
  for(const a of [{form:"hand",gesture:"bad"},{form:"hand",gesture:"pinky",mode:"clap"},{buff:["mount"],mount:"buddha"}])
    expect(decodeGraph(graph(a))).toBeNull();
  for(const form of ["heart","poop"])
    expect(decodeGeneratedGraph({...graph({form}),g:[{a:{form,d:"rain"},fin:"slam",e:["fire"]}]})).toBeTruthy();
});
it("旧榜单客户端仅降级响应副本",()=>{
  const steps=[{a:{form:"hand",gesture:"double_heart",mode:"cast"}},{a:{summon:"buddha",attack:"poop"}},{a:{cmd:"emit",body:"heart"}}];
  const copy=structuredClone(steps);
  classicActions(copy);
  expect(copy.map(s=>s.a)).toEqual([{form:"hand",mode:"ram"},{summon:"angel",attack:"ball"},{cmd:"emit",body:"ball"}]);
  expect(steps[0].a.gesture).toBe("double_heart");
});
