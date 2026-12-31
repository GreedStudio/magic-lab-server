import {expanded, previousDesign} from "./composition";
import {checkRate} from "./db";
import type {Env} from "./env";
import {ApiError,requireGraphClient,isRecord,json,sha256Hex,base64Encode} from "./http";
import {SIZES} from "./capabilities";
import {supportsFinishes,supportsOutros,supportsRingWaves,supportsBeamPaths,supportsExpressions,classicActions} from "./graph";
import {grade} from "./graph-wire";

function invalid(): never {throw new ApiError(400,"invalid_board","请检查分享内容和录音");}
function absent(): never {throw new ApiError(404,"not_shared","这份魔法已撤下");}

function audio(input: unknown): ArrayBuffer | null {
  if (input===undefined || input==="") return null;
  if(typeof input!=="string" || input.length>960000 || input.length%4) invalid();
  let data: string;
  try { data=atob(input); } catch {invalid();}
  if(!data.length || data.length%2 || btoa(data)!==input) invalid();
  const bytes=new Uint8Array(data.length);
  for(let i=0;i<data.length;i++)bytes[i]=data.charCodeAt(i);
  return bytes.buffer;
}

// Publish a snapshot of a verified generation. Never forward the client's DSL,
// private remarks, evidence quotes, history or account keys to another player.
async function publish(db:D1Database, uid:string, body:Record<string,unknown>) {
  if(typeof body.entry!=="string" || !/^u\d{1,30}$/.test(body.entry)) invalid();
  const library=await db.prepare("SELECT entries_json,revision FROM libraries WHERE user_id=?").bind(uid)
    .first<{entries_json:string;revision:number}>();
  if(!library || library.revision!==body.revision) throw new ApiError(409,"outdated","请先同步魔法书再分享");
  const item=JSON.parse(library.entries_json).find((v:{id:string})=>v.id===body.entry);
  if(!item || item.shared || !isRecord(item.raw)) invalid();
  if(typeof (item.source??"")!=="string" || typeof item.review!=="string")invalid();
  const {name,chant,remarks=""}=item.raw;
  if(typeof name!=="string" || typeof chant!=="string" || typeof remarks!=="string" || /[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/u.test(name)) invalid();
  const hash=await sha256Hex(JSON.stringify({name,chant,remarks}));
  const source=await db.prepare(`SELECT request_id,spell_json FROM spell_requests
    WHERE user_id=? AND status='succeeded'
    AND (content_hash=? OR (request_id=? AND json_type(spell_json,'$.material')='object'))
    AND (?='' OR request_id=?) AND json_extract(spell_json,'$.review')=?
    ORDER BY updated_at DESC LIMIT 1`).bind(uid,hash,item.source??"",item.source??"",item.source??"",item.review??"")
    .first<{request_id:string;spell_json:string}>();
  if(!source)throw new ApiError(403,"not_original","未找到本人创作记录，仅可分享原创魔法");
  // Random requests hash the mode for replay. Verify their generated copy
  // against the exact original, keeping private material out of the snapshot.
  const {material,...flow}=JSON.parse(source.spell_json);
  if(material && (material.name!==name || material.chant!==chant || material.remarks!==remarks))
    throw new ApiError(403,"not_original","分享文案与原创记录不符");
  const clip=audio(body.pcm);
  const analysis:Record<string,number>={};
  for(const k of ["voice","rhythm","seconds"]){
    const value=item.analysis?.[k];
    if(typeof value==="number" && value>=0 && value<=(k==="seconds"?15:100))analysis[k]=value;
  }
  if(!!clip!==("seconds" in analysis))throw new ApiError(409,"voice_missing","请在保存原录音的设备上分享");
  const rank=grade(flow.rank) ?? "A"; // A is the engine default for ungraded legacy records.
  if(flow.flow_version!==2 || !SIZES.includes(item.raw.size))invalid();
  const sizes=[item.raw.size];
  const payload=JSON.stringify({name,chant,flow,sizes,analysis,rank});
  const inserted=await db.prepare(`INSERT INTO shared_spells(owner,source,entry_id,name,rank,payload,voice)
    SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM libraries WHERE user_id=? AND revision=?)
    ON CONFLICT(owner,source) DO NOTHING RETURNING id`)
    .bind(uid,source.request_id,body.entry,name,rank,payload,clip,uid,library.revision).first();
  if(inserted)return inserted;
  const existing=await db.prepare("SELECT id FROM shared_spells WHERE owner=? AND source=?").bind(uid,source.request_id).first();
  if(!existing)throw new ApiError(409,"outdated","魔法书已更新，请刷新");
  return existing;
}

export async function board(env:Env,db:D1Database,uid:string,body:unknown) {
  if(!isRecord(body))invalid();
  const {action,id,page=0}=body;
  if(action==="publish"||action==="remove"||action==="like")requireGraphClient(body.client_version);
  await checkRate(db,"board:"+uid,90);
  if(action==="list" || action==="mine"){
    if(typeof page!=="number"||!Number.isSafeInteger(page)||page<0||page>100000)invalid();
    const mine=action==="mine";
    const result=await db.prepare(`SELECT s.id,s.name,s.rank,s.likes,s.voice IS NOT NULL AS voiced,
      u.sub AS author,u.username,s.owner=?1 AS mine,
      EXISTS(SELECT 1 FROM spell_likes WHERE member=?1 AND spell_id=s.id) AS liked
      FROM shared_spells s JOIN users u ON u.id=s.owner
      ${mine?"WHERE s.owner=?1 ORDER BY s.id DESC":"ORDER BY s.likes DESC,s.id DESC"} LIMIT 7 OFFSET ?2`)
      .bind(uid,page*6).all();
    return json(env,200,{items:result.results.slice(0,6),more:result.results.length>6});
  }
  if(action==="publish"){
    await checkRate(db,"publish:"+uid,8);
    return json(env,200,await publish(db,uid,body));
  }
  if(typeof id!=="number" || !Number.isSafeInteger(id) || id<1)invalid();
  if(action==="remove"){
    if(!await db.prepare("DELETE FROM shared_spells WHERE id=? AND owner=? RETURNING id").bind(id,uid).first())absent();
    return json(env,200,{removed:true});
  }
  if(action==="like"){
    if(typeof body.liked!=="boolean")invalid();
    const change=body.liked
      ? db.prepare("INSERT OR IGNORE INTO spell_likes SELECT id,?1 FROM shared_spells WHERE id=?2 AND owner<>?1")
      : db.prepare("DELETE FROM spell_likes WHERE member=?1 AND spell_id=?2");
    const [,read]=await db.batch([change.bind(uid,id),db.prepare("SELECT likes,owner FROM shared_spells WHERE id=?").bind(id)]);
    const row=read.results[0] as {owner:string;likes:number}|undefined;
    if(!row)absent();
    if(row.owner===uid)throw new ApiError(403,"self_like","不能给自己的魔法点赞");
    return json(env,200,{likes:row.likes,liked:body.liked});
  }
  if(action==="preview"){
    const row=await db.prepare("SELECT voice FROM shared_spells WHERE id=? AND voice IS NOT NULL").bind(id)
      .first<{voice:number[]}>();
    if(!row)absent();
    return json(env,200,{pcm:base64Encode(new Uint8Array(row.voice))});
  }
  if(action==="collect"){
    const row=await db.prepare("SELECT payload,voice FROM shared_spells WHERE id=?").bind(id)
      .first<{payload:string;voice:number[]|null}>();
    if(!row)absent();
    const payload = JSON.parse(row.payload);
    // Only adapt the outgoing copy. Retain the author's signed graph in D1.
    if (!expanded(body.client_version) && payload.flow?.design) previousDesign(payload.flow.design);
    if (!supportsExpressions(body.client_version)) classicActions(payload.flow?.design?.g ?? []);
    if (!supportsBeamPaths(body.client_version)) {
      for (const step of payload.flow?.design?.g ?? []) delete step.a.ray;
    }
    if (!supportsRingWaves(body.client_version)) {
      for (const step of payload.flow?.design?.g ?? []) {
        if (step.a.mode !== "ring_wave") continue;
        step.a = { form: "wave", mode: "radial", d: "area" };
        delete step.v;
      }
    }
    if (!supportsOutros(body.client_version)) {
      for (const step of payload.flow?.design?.g ?? []) delete step.outro;
    }
    if (!supportsFinishes(body.client_version)) {
      for (const step of payload.flow?.design?.g ?? []) {
        delete step.fin;
        if (step.on === "ground" || step.on === "vanish") step.on = "expire";
      }
    }
    return json(env,200,{...payload,pcm:row.voice?base64Encode(new Uint8Array(row.voice)):""});
  }
  invalid();
}
