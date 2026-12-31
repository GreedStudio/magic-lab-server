import { compactSchema, compactGraph, diagnostic } from "./graph-wire";
import { expanded, previousGrammar, extendedGrammar } from "./composition";
import { VARIANT } from "./capabilities";
import placement from "./placement.json";
import schema from "./design.json";
import previousPrompt from "../prompts/graph-2.14.txt";
import generation215 from "../prompts/graph-2.15.txt";
import prompt from "../prompts/graph.txt";
import { cleanReview, type FlowMaterial } from "./flow-validate";
import { isRecord } from "./http";
import { events, maxSpellSeconds, timeline } from "./timeline";

type Spec = {
  type?: string;
  anyOf?: Spec[];
  enum?: string[];
  required?: string[];
  properties?: Record<string, Spec>;
  items?: Spec;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
};
function matches(v: unknown, s: Spec): boolean {
  if (s.anyOf) return s.anyOf.some((t) => matches(v, t));
  switch (s.type) {
    case "object":
      return (
        isRecord(v) &&
        s.required!.every((k) => Object.hasOwn(v, k)) &&
        Object.keys(v).every(
          (k) =>
            Object.hasOwn(s.properties!, k) && matches(v[k], s.properties![k]),
        )
      );
    case "array":
      return (
        Array.isArray(v) &&
        v.length >= s.minItems! &&
        v.length <= s.maxItems! &&
        v.every((x) => matches(x, s.items!))
      );
    case "integer":
    case "number":
      return (
        typeof v === "number" &&
        v >= s.minimum! &&
        v <= s.maximum! &&
        (s.type === "number" || Number.isInteger(v))
      );
    case "boolean":
      return typeof v === "boolean";
    case "string":
      return (
        typeof v === "string" &&
        v.length <= 128 &&
        (!s.enum || s.enum.includes(v))
      );
    default:
      return false;
  }
}
type Step = {
  outro?: string;
  cond?: string;
  fin?: string;
  touch?: string;
  path?: string;
  cue?: string;
  at?: string;
  quiet?: boolean;
  n?: number;
  v?: unknown;
  p?: number[];
  e?: string[];
  on?: string;
  each?: boolean;
  after?: number;
  rep?: number;
  dt?: number;
  du?: number;
  x?: unknown[];
  morph?: string;
  a: {
    art?: string;
    field?: string;
    motif?: string;
    summon?: string;
    shots?: number;
    attack?: string;
    form?: string;
    gesture?: string;
    ray?: string;
    mode?: string;
    d?: string;
    t?: string;
    mv?: string;
    buff?: string[];
    apply?: string;
    kind?: string;
    angle?: number;
    scene?: string[];
    cmd?: string;
    body?: string;
    fly?: string;
    mount?: string;
  };
};
function unique(xs: unknown[] = []) {
  return xs.length === new Set(xs).size;
}

// Keep the live 2.x build on its vocabulary until it can render finishes.
export function supportsFinishes(version: unknown) {
  if (typeof version !== "string" || !/^2\.\d+\.\d+(?:[-+].*)?$/.test(version)) return false;
  const [, minor, patch] = version.split(/[.+-]/).map(Number);
  return minor > 3 || (minor === 3 && patch >= 7);
}

export function supportsOutros(version: unknown) {
  return typeof version === "string" && /^2\.\d+\.\d+(?:[-+].*)?$/.test(version) && Number(version.split(".")[1]) >= 4;
}
// The wire format is shared. Older clients interpret all radial waves as instant pulses.
export function supportsRingWaves(version: unknown) {
  if (!supportsOutros(version)) return false;
  const [, minor, patch] = (version as string).split(/[.+-]/).map(Number);
  return minor > 4 || patch >= 2;
}
export function supportsBeamPaths(version: unknown) {
  return supportsOutros(version) && Number((version as string).split(".")[1]) >= 5;
}
export function supportsExpressions(version: unknown) {
  return supportsOutros(version) && Number((version as string).split(".")[1]) >= 14;
}
const newBodies = ["heart", "poop", "buddha"];
const gestures = schema.properties.g.items.properties.a.anyOf.find(v => v.properties.gesture)!.properties;
const expressiveModes = gestures.mode!.enum.filter(k => !["drop","ram","sides","front_back","surround"].includes(k));
function expressive(a: Step["a"]) {
  return !!a.gesture || expressiveModes.includes(a.mode ?? "") ||
    [a.form,a.body,a.attack,a.summon].some(k => newBodies.includes(k ?? ""));
}
// Older clients share the leaderboard. Never change the source in D1.
export function classicActions(steps: Step[]) {
  for (const {a} of steps) {
    if (!expressive(a)) continue;
    if (a.gesture || expressiveModes.includes(a.mode ?? "")) {
      delete a.gesture;
      if (!a.mode || expressiveModes.includes(a.mode)) a.mode = "ram";
    }
    for (const key of ["body","form","attack","summon"] as const) {
      if (a[key] === "buddha") a[key] = "angel";
      else if (a[key] === "heart" || a[key] === "poop") a[key] = "ball";
    }
  }
}
const weapons = placement.weapons;
function allowsFinish(n: Step, event = "") {
  const a = n.a, shape = a.form ?? a.summon ?? a.body ?? "";
  if (["shield","crystal"].includes(shape) && !a.d && a.mode !== "drop") return false;
  const animal = shape === "dragon" || VARIANT.includes(shape) || ["cat","fox","frog","sheep","rabbit","tentacle","familiar"].includes(shape);
  const mode = n.fin ?? "";
  if (event === "vanish") return !!(shape || a.field);
  if (event === "ground" && ["wall","hand"].includes(shape))
    return a.mode === "drop" || (!a.mode && a.d === "rain");
  if (n.touch || ["bounce","return"].includes(n.path ?? "") || a.mv ||
      a.t === "self" || (a.attack ?? "ram") !== "ram" ||
      !["rain","projectile"].includes(a.d ?? "projectile") || n.x?.includes("pierce")) return false;
  if (!animal && !weapons.includes(shape) && !placement.projectiles.includes(shape)) return false;
  if (event === "ground") return !["burst","through","flyby","attach","hover"].includes(mode);
  if (mode === "flyby") return animal;
  if (["embed_ground","attach"].includes(mode)) return weapons.includes(shape);
  return true;
}

function emitsFinish(n: Step, event: string, playback: boolean) {
  // Cast advances a rain body to the floor, including stars and
  // penetrating projectiles. Preserve the authored finish.
  if (playback && event === "ground" && n.a.form === "sigil" &&
      (n.a.mode === "drop" || n.fin === "slam") && n.touch !== "attach" && n.fin !== "attach") return true;
  if (playback && event === "ground" && n.a.d === "rain" &&
      n.a.form && !["beam","column","tether"].includes(n.a.form) &&
      n.touch !== "attach" && n.fin !== "attach") return true;
  return allowsFinish(n, event);
}

// Current clients accept cosmetic options that a given rig may not use.
// Preserve the original graph in both generation and library validation.
// Older model profiles still use the narrower checks below.
export function decodeGraph(raw: unknown, playback = false) {
  if (!matches(raw, schema as unknown as Spec)) return null;
  const design = raw as { g: Step[]; r: string; f: number; sky?: string[] };
  const review = cleanReview(design.r);
  if (!review || (!playback && (!unique(design.sky) || !design.g.some((n) => n.e?.length))))
    return null;
  const schedule = timeline(design.g);
  if (!schedule || schedule.over) return null;
  let substantive = false;
  for (const n of design.g) {
    const a = n.a,
      p = n.p ?? [],
      c = a.buff ?? [];
    if (!unique(p) || (!playback && (!unique(n.e) || !unique(c)))) return null;
    if (a.form === "hand" && (a.gesture || expressiveModes.includes(a.mode ?? ""))) {
      if ((n.n ?? 1) > 6) return null;
      if (a.mode === "clap" && a.gesture && a.gesture !== "prayer") return null;
    }
    if (a.motif && a.field !== "domain") return null;
    if (!playback) {
      if (a.ray && ((a.form ?? a.attack) !== "beam" || a.t === "self" || a.mv)) return null;
      if (a.mode === "ring_wave" && (a.form !== "wave" || (n.n ?? 1) > 5)) return null;
      if (n.fin && !allowsFinish(n)) return null;
    }
    if (["ground", "vanish"].includes(n.on ?? "")) {
      if (p.length !== 1 || ["move", "bind", "destroy"].includes(a.cmd ?? "")) return null;
      if (!emitsFinish(design.g[p[0]-1],n.on!,playback)) return null;
    }
    if (
      n.cue &&
      (n.on ||
        n.each !== undefined ||
        (n.cue === "parallel"
          ? p.length !== 0
          : n.cue === "group"
            ? !p.length
            : p.length !== 1))
    )
      return null;
    if (!p.length && (n.on || a.cmd || n.each)) return null;
    if (p.length > 1 && !["end", "any"].includes(n.on ?? "end")) return null;
    if (
      a.cmd &&
      ["transform", "merge", "split", "emit"].includes(a.cmd) !== !!a.body
    )
      return null;
    if (n.x?.some((f) => isRecord(f) && f.alt && !f.when)) return null;
    if (a.cmd && ["move", "bind", "destroy"].includes(a.cmd) && p.length > 1)
      return null;
    // Direct applications still select, hit and burst without explicit x.
    if (a.apply && !n.x && !n.morph && (!playback || a.apply === "self")) return null;
    if (
      c.includes("mount") !== !!a.mount ||
      (a.fly && !c.includes("flight")) ||
      (a.mount && c.includes("flight")) ||
      (c.includes("enlarge") && c.includes("shrink"))
    )
      return null;
    if (!a.scene && !a.cmd) substantive = true;
  }
  return substantive || playback
    ? {
        flow_version: 2,
        review,
        flair: design.f,
        design: { ...design, r: review },
      }
    : null;
}

// Generation can request a correction before the reservation is committed.
// Reopening a saved book must never depend on these stricter editorial checks.
function physical(a: Step["a"]) {
  return Boolean(a.form || a.field || a.summon || a.body);
}
export function decodeGeneratedGraph(raw: unknown, finishes = true) {
  const spell = decodeGraph(raw);
  if (!spell) return null;
  const steps = spell.design.g;
  if (!finishes && steps.some(n => n.fin || n.on === "ground" || n.on === "vanish")) return null;
  const seen = new Set<string>();
  const control = ["move", "bind", "destroy"];
  for (const n of steps) {
    const a = n.a;
    if (a.shots && (!a.attack || a.attack === "ram")) return null;
    if (a.art && ((n.n ?? 1) > 1 || n.v || (a.art === "enchant" && n.x)))
      return null;
    if (
      a.apply &&
      ((a.apply === "self" && a.kind) || (a.apply !== "front" && a.angle))
    )
      return null;
    if (!n.p) {
      if (["contact", "mouth", "center", "source"].includes(n.at ?? ""))
        return null;
      const key = JSON.stringify(n, (_k, v) =>
        isRecord(v)
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, v[k]]),
            )
          : v,
      );
      if (seen.has(key)) return null;
      seen.add(key);
      continue;
    }
    const parent = steps[n.p[0] - 1];
    const src = parent.a;
    const on = events[n.cue ?? ""] ?? n.on ?? "end";
    if (
      control.includes(a.cmd ?? "") &&
      (["end", "expire", "any"].includes(on) || !physical(src))
    )
      return null;
    if (
      [
        "ready",
        "arrive",
        "charge",
        "midway",
        "gather",
        "expire",
        "bounce",
        "land",
      ].includes(on) &&
      !physical(src) &&
      !src.art
    )
      return null;
    if (
      ["hit", "kill"].includes(on) &&
      parent.quiet &&
      src.form &&
      !parent.x &&
      !parent.morph
    )
      return null;
    if (
      ["hit", "kill"].includes(on) &&
      (src.scene ||
        src.buff ||
        control.includes(src.cmd ?? "") ||
        src.art === "enchant")
    )
      return null;
    if ((src.mode === "pose" || src.mode === "cast") && ["hit", "kill"].includes(on)) return null;
    if (n.cue === "member" && !physical(src)) return null;
  }
  return spell;
}

// Only model replies may omit an implied edge or over-specify cosmetics.
// Never change a stored graph, an explicit dependency, or a gameplay effect.
export function decodeModelGraph(raw: unknown, finishes = true, modern = false, ringWaves = modern, beams = ringWaves, expressions = beams) {
  if (!matches(raw, schema as unknown as Spec)) return null;
  const input = (raw as {g:Step[]}).g;
  if (!expressions && input.some(n => expressive(n.a))) return null;
  if (!beams && input.some(n => n.a.ray)) return null;
  if (!ringWaves && input.some(n => n.a.mode === "ring_wave")) return null;
  if (!modern && input.some(n => n.outro)) return null;
  if (modern && input.some(n=>!n.p && n.cond && n.x?.includes(n.cond))) return null;
  const valid = decodeGeneratedGraph(raw, finishes);
  if (valid) return valid;
  const design = raw as { g: Step[] };
  const steps = design.g.map(n => ({ ...n }));
  let changed = false;
  for (const [i, n] of steps.entries()) {
    if (finishes && n.fin && !allowsFinish(n)) {
      // Don't change what grounds a later event, or drop an explicit dependency.
      if (steps.some(child => child.on === "ground" && child.p?.includes(i + 1))) return null;
      if (modern && (physical(n.a) || n.a.art)) {
        // Cosmetic fallbacks cannot mint contacts or satisfy a ground listener.
        n.outro ??= n.fin === "burst" || n.fin === "slam" ? "burst" :
          ["hover","plant","attach","embed_ground"].includes(n.fin) ? "linger" : "scatter";
      }
      delete n.fin;
      changed = true;
    }
    if (n.p || n.a.cmd || i === 0 || n.each !== undefined) continue;
    const single = n.cue === "sequence" || n.cue === "impact" || n.cue === "member";
    const contact = !n.cue && n.on === "hit" && n.at === "contact";
    if (!(single && !n.on) && !contact) continue;
    // In a single linear chain there is exactly one preceding tip. Never
    // guess between parallel sources, group joins or commands. IDs start at 1.
    if (!steps.slice(0, i).every((s, j) =>
      s.cue !== "parallel" && !s.a.cmd &&
      (j === 0 || (s.p?.length === 1 && s.p[0] === j)))) continue;
    const source = steps[i - 1].a;
    if (!physical(source) && !source.art) continue;
    n.p = [i];
    changed = true;
  }
  return changed ? decodeGeneratedGraph({ ...design, g: steps }, finishes) : null;
}

// Do not unroll an entire state machine per item in the provider's grammar.
// Both decoders still validate the original, bounded schema.
const modelSchema = JSON.parse(
  JSON.stringify(schema, (k, v) =>
    k === "maxItems" || k === "minItems" ? undefined : v,
  ),
);
// Saved designs can retain their old soundtrack tag. New spells need no music.
delete modelSchema.properties.bgm;
previousGrammar(modelSchema);
// Require an explicit palette from the model even where internal child nodes can inherit.
modelSchema.properties.g.items.required = ["a", "e"];
const modelActions = modelSchema.properties.g.items.properties.a.anyOf;
const handAction = modelActions.find((v:Spec) => v.properties?.gesture);
modelActions.splice(modelActions.indexOf(handAction),1);
const additions = new Map<string,string[]>();
for (const {properties} of modelActions) {
  for (const key of ["form","body","summon","attack"]) {
    if (!properties[key]?.enum) continue;
    additions.set(key, properties[key].enum.filter((k:string) => newBodies.includes(k)));
    properties[key].enum = properties[key].enum.filter((k:string) => !newBodies.includes(k));
  }
}
const baseForm = modelSchema.properties.g.items.properties.a.anyOf.find((v:Spec) => v.properties?.form);
const rayProperty = baseForm.properties.ray;
for (const action of modelSchema.properties.g.items.properties.a.anyOf) delete action.properties.ray;
baseForm.properties.mode.enum = baseForm.properties.mode.enum.filter((k:string) => k !== "ring_wave");
const directedSchema = structuredClone(modelSchema);
const props = directedSchema.properties.g.items.properties;
props.p.description = "从1开始的前序节点编号。cmd 必填。首段及并行根不写。";
props.cue.description = "不能和 on、each 同写。sequence/impact/member 必须有一个 p，group 至少一个，parallel 无 p。";
props.x.description = "apply 节点必须提供非空 x 或 morph。";
props.cond.description = "必须在该段启动前已成立。不要用本段施加的状态作为自身前提。";
props.fin.description = "可落地的投射物、天降武器或冲撞生物的物理收尾。与 touch 互斥。";
props.outro.description = "消失时的纯视觉效果，不触发伤害、落地或碰撞。";
props.v.description = "阵列。锁链使用 around_target + ring + inward；单体领域优先使用 follow。";
// Narrow the model's alternatives only. Saved graphs use the full grammar.
const variants = props.a.anyOf;
const field = variants.find((v:Spec) => v.properties?.field);
const otherFields = structuredClone(field);
field.properties.field.enum = ["domain"];
otherFields.properties.field.enum = placement.fields.filter(k=>k!=="domain");
delete otherFields.properties.boundary;
delete otherFields.properties.edge;
variants.push(otherFields);
const command = variants.find((v:Spec) => v.properties?.cmd);
const control = structuredClone(command);
control.properties.cmd.enum = ["move","bind","destroy"];
delete control.properties.body;
delete control.properties.d;
command.properties.cmd.enum = ["merge","split","emit","transform"];
command.required = ["cmd","body"];
variants.push(control);
const form = variants.find((v:Spec) => v.properties?.form);
const tether = structuredClone(form);
tether.properties = {form:{type:"string",enum:["tether"]},mode:{type:"string",enum:["surround"]},d:{type:"string",enum:["channel"]}};
form.properties.form.enum = form.properties.form.enum.filter((k:string)=>k!=="tether");
variants.push(tether);
const ringSchema = structuredClone(directedSchema);
const ringProps = ringSchema.properties.g.items.properties;
const ringForm = ringProps.a.anyOf.find((v:Spec) => v.properties?.form?.enum?.includes("wave"));
const wave = structuredClone(ringForm);
ringForm.properties.form.enum = ringForm.properties.form.enum.filter((k:string) => k !== "wave");
wave.properties.form.enum = ["wave"];
wave.properties.mode.enum = ["flight","radial","ring_wave"];
wave.properties.mode.description = "flight 前飞，radial 原地冲击，ring_wave 沿整圈刃锋传播，方向用 v.motion。";
ringProps.a.anyOf.push(wave);
const beamSchema = structuredClone(ringSchema);
const actions = beamSchema.properties.g.items.properties.a.anyOf;
const generic = actions.find((v:Spec) => v.properties?.form?.enum?.includes("beam"));
generic.properties.form.enum = generic.properties.form.enum.filter((name:string) => name !== "beam");
const ray = {...rayProperty, description:"单束光的空间路径，默认 straight。helix 是双螺旋。"};
actions.push({type:"object",additionalProperties:false,required:["form"],properties:{
  form:{type:"string",enum:["beam"]},d:{type:"string",enum:["instant","channel"]},
  t:{...generic.properties.t,enum:generic.properties.t.enum.filter((t:string)=>t!=="self")},ray,
}});
const summon = actions.find((v:Spec) => v.properties?.summon);
const breath = structuredClone(summon);
summon.properties.attack.enum = summon.properties.attack.enum.filter((key:string)=>key!=="beam");
breath.required = ["summon","attack"];
breath.properties.attack.enum = ["beam"];
breath.properties.ray = ray;
actions.push(breath);
const expressiveSchema = structuredClone(beamSchema);
const expressiveActions = expressiveSchema.properties.g.items.properties.a.anyOf;
for (const {properties} of expressiveActions) {
  for (const [key, extra] of additions) {
    const values = properties[key]?.enum;
    if (values && (values.includes("ball") || values.includes("angel"))) values.push(...extra);
  }
  const forms = properties.form;
  if (forms) forms.enum = forms.enum.filter((k:string) => k !== "hand");
}
// A grab has its own collision rig. Clapping requires two opposing palms.
const directedHand = structuredClone(handAction);
directedHand.properties.mode.enum = directedHand.properties.mode.enum.filter((k:string) => k !== "clap");
const grab = structuredClone(handAction);
delete grab.properties.gesture;
grab.properties.mode.enum = ["grab"];
grab.required = ["form","mode"];
const clap = structuredClone(handAction);
clap.properties.gesture.enum = ["prayer"];
clap.properties.mode.enum = ["clap"];
clap.required = ["form","mode"];
expressiveActions.push(directedHand, grab, clap);
const broadSchema=compactSchema(extendedGrammar(expressiveSchema));
delete modelSchema.properties.g.items.properties.outro;
const classicSchema = structuredClone(modelSchema);
const node = classicSchema.properties.g.items.properties;
delete node.fin;
node.on.enum = node.on.enum.filter((key: string) => !["ground","vanish"].includes(key));
// Keep historical instructions immutable when changing the live director.
// Each row binds the exact grammar and prompt used by BOTH attempts.
const withoutExpressions=previousPrompt.replace(/# 造型与手势[\s\S]*?(?=# 动作图)/,"");
const withoutBeams=withoutExpressions.replace(/^光路.*\n/m,"");
const withoutRings=withoutBeams.replace(/^环形斩击.*\n/m,"");
const withoutDirection=withoutRings.replace(/# 新版演出[\s\S]*?(?=# 分镜)/,"");
const initialPrompt=withoutDirection.replace(/# 实体收尾[\s\S]*?(?=# 分镜)/,"");
const profiles=[
  ["2.16.0",(version:unknown)=>expanded(version)&&Number(String(version).split(".")[1])>=16,prompt,broadSchema],
  ["2.15.0",expanded,generation215,broadSchema],
  ["2.14.0",supportsExpressions,previousPrompt,expressiveSchema],
  ["2.5.0",supportsBeamPaths,withoutExpressions,beamSchema],
  ["2.4.2",supportsRingWaves,withoutBeams,ringSchema],
  ["2.4.0",supportsOutros,withoutRings,directedSchema],
  ["2.3.7",supportsFinishes,withoutDirection,modelSchema],
  ["2.0.0",()=>true,initialPrompt,classicSchema],
] as const;
export function directorFor(version:unknown){
  const [id,,instructions,grammar]=profiles.find(([,accept])=>accept(version))!;
  return {id,instructions,grammar,broad:expanded(id),finishes:supportsFinishes(id),
    modern:supportsOutros(id),ringWaves:supportsRingWaves(id),beams:supportsBeamPaths(id),
    expressions:supportsExpressions(id)};
}
export type Director=ReturnType<typeof directorFor>;

export type Correction = {message:string;previous?:string;rank?:string;truncated?:boolean};

export function rejectionDetail(raw: unknown, playback = false): import("./spell-timing").Validation["detail"] {
  if (!matches(raw,schema as unknown as Spec)) return "schema";
  const {g} = raw as {g:Step[]};
  const schedule = timeline(g);
  if (!schedule) return "dependency";
  if (schedule.over) return "timeline";
  if (g.some(n => n.a.apply && (!playback || n.a.apply === "self") && !n.morph && !n.x)) return "empty_apply";
  if (!playback && g.some(n => n.fin && !allowsFinish(n))) return "finish";
  if (g.some(n => n.p || n.on || n.cue)) return "unreachable";
  return "graph";
}

// Only echo a bounded graph that has already passed the closed field grammar.
// Never reflect an API envelope, arbitrary keys, or provider errors into the prompt.
export function correctionFor(raw: unknown, playback = false): Correction {
  const fallback = "核对字段白名单、枚举、数量、时长、动作来源和评语，保留原有阶段和主体。";
  if (!matches(raw,schema as unknown as Spec)) {
    if (isRecord(raw) && Array.isArray(raw.g)) {
      const steps = (schema.properties.g as unknown as Spec).items!.properties!;
      if(raw.g.length>12)return {message:"g 最多12段，合并重复镜头，保留主体和终结。"};
      for(const [i,n] of raw.g.entries())if(isRecord(n)){
        for(const [k,spec] of Object.entries(steps)){
          if(!Object.hasOwn(n,k)||matches(n[k],spec))continue;
          const rule=spec.type==="array"?"数量 "+spec.minItems+"–"+spec.maxItems+"、检查每项枚举和对象字段":
            k==="a"?"只能选一个动作，检查专属字段及形态枚举":"检查枚举和数值范围";
          return {message:"第"+(i+1)+"段 g["+i+"]."+k+" 不合法，"+rule+"。其余段保持原样。"};
        }
      }
    }
    return {message:fallback};
  }
  const {g}=raw as {g:Step[]};
  const issues:string[]=[];
  const schedule = timeline(g);
  if (schedule?.over) {
    const seconds = Math.ceil((schedule.seconds - 1e-7) * 100) / 100;
    issues.push(`第${schedule.index+1}段 g[${schedule.index}] 所在链预计 ${seconds} 秒，超过 ${maxSpellSeconds} 秒上限 ${+(seconds-maxSpellSeconds).toFixed(2)} 秒。缩短该链的 du、after 或 dt，保持动作和数量`);
  }
  g.forEach((n,i)=>{
    const a=n.a, refs=n.p??[];
    const add=(s:string)=>issues.push("第"+(i+1)+"段 "+s);
    if(!playback&&n.fin&&!allowsFinish(n)) add(`g[${i}].fin 与主体不兼容，请核对触地条件和收尾方式`);
    if(a.cmd && ["merge","split","emit","transform"].includes(a.cmd)!==!!a.body) add("检查 a.cmd 与 a.body 的依赖");
    if(n.x?.some(x => isRecord(x) && x.alt && !x.when)) add("x 中的 alt 需要配合 when");
    if(a.motif&&a.field!=="domain")add("motif 仅用于 domain");
    if(refs.some(k=>k>i)||!unique(refs)) add("p 只写不重复的前序编号，从 1 开始");
    if(n.cue&&(n.on||n.each!==undefined)) add("cue 和 on/each 只能选一种");
    if(n.cue==="parallel"&&refs.length) add("并行根节点不要写 p");
    if(!refs.length&&(n.on||a.cmd||n.each||(n.cue&&n.cue!=="parallel"))) add("缺少前序 p，合并时列出所有来源编号");
    if(refs.length>1&&(n.cue?n.cue!=="group":!["end","any"].includes(n.on??"end"))) add("多来源用 cue=group 或 on=end，二选一");
    if(!playback&&!refs.length&&["contact","mouth","center","source"].includes(n.at??"")) add("没有接触来源，改用 at=target");
    if(a.apply&&(!playback||a.apply==="self")&&!n.x&&!n.morph) add(`g[${i}].a.apply 需要 x 或 morph，元素与地面残留不能代替命中效果`);
    if(!playback&&a.mode==="ring_wave"&&(a.form!=="wave"||(n.n??1)>5)) add("环形斩击只用于 wave，n 为 1 到 5");
    if(!playback&&a.art&&(n.v||(n.n??1)>1)) add("art 不接受阵列或多实体，重复请用 rep");
    if (a.form === "hand" && (n.n ?? 1)>6) add("手势最多六组，双手算一组");
    if (a.gesture && a.mode === "clap" && a.gesture !== "prayer") add("拍合只用 prayer");
    if(!playback&&a.shots&&(!a.attack||a.attack==="ram")) add("冲撞时删除 shots");
    if(!playback&&n.cond&&n.x?.includes(n.cond)&&!refs.length) add("不能依赖本段尚未施加的状态，先施加再触发");
    const parent = g[refs[0]-1];
    if(parent){
      const event = n.on??events[n.cue??""];
      if(event==="ground"&&!emitsFinish(parent,"ground",playback)) add("来源不能触地，请改成合法的天降实体，或改为命中/结束衔接");
      if(!playback&&(parent.a.buff||parent.a.scene)&&event&&!["start","end","any"].includes(event)) add("强化或天气没有该事件，改用 on=start 或 end，攻敌时 at=target");
    }
  });
  const previous=JSON.stringify(raw);
  return {message:issues.slice(0,5).join("。")||fallback,previous:previous.length<=6000?previous:undefined};
}

export function graphRequest(
  model: string,
  maxTokens: number,
  material: FlowMaterial,
  correction: boolean | Correction,
  profile: Director,
) {
  const messages = [
    { role:"system", content:profile.instructions },
    {
      role: "user",
      content: JSON.stringify({
        name: material.name,
        chant: material.chant,
        remarks: material.remarks,
      }),
    },
  ];
  if (typeof correction === "object") {
    if (correction.previous) {
      const content = profile.broad ? JSON.stringify({t:correction.rank,
        ...compactGraph(JSON.parse(correction.previous)) as object}) : correction.previous;
      messages.push({role:"assistant",content});
    }
    const hint = profile.broad ? diagnostic(correction.message) : correction.message;
    messages.push({role:"user",content:"只修复下列校验错误，保持原有主体、数量、效果与阶段，严禁缩减为单一动作。返回完整合法动作图。"+hint});
  } else if (correction)
    messages.push({
      role: "user",
      content:
        "上次未通过校验。缩短动作图，检查从 1 开始的前序引用、每个 a 唯一动作、每步的 e 元素数组和合法的时长。核对事件来源，禁止向已消散的主体下令。",
    });
  return {
    model,
    messages,
    reasoning_effort: typeof correction === "object" && correction.truncated ? "low" : "medium",
    max_tokens: maxTokens,
    response_format: {
      type: "json_schema",
      json_schema: {
        strict: true,
        name: profile.broad ? "magic_short_v2" : "magic_graph_v2",
        schema: profile.grammar,
      },
    },
  };
}
