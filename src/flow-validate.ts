// flow_version=1 技能对象校验。
// 规则移植自 game/scripts/magic/flow.gd（lower）、compiler.gd（valid）与 resources/schema.json。
// 白名单字段 + 枚举范围 + 跨字段约束；不接受任何未知字段（防任意代码/参数注入）。
// 与游戏一致：证据不足或无法衔接的后续阶段被截断，而不是整单失败。

export * from "./capabilities";
import * as caps from "./capabilities";

const NODE_KEYS = ["alternating", ...Object.keys(caps.OPTIONS), "shape", "elements", "delivery", "count", "target", "variant", "trajectory", "pace", "volley", "sky_strike", "orb_style", "spin", "spin_speed", "speed", "wave_mode", "wall_mode", "hand_mode", "attack", "body_style", "shots", "size", "duration"];
const STEP_KEYS = ["size_evidence", "evidence", "origin", "transition", "after", "repeat", "delay"];
const TOP_KEYS = ["flow_version", "stages", "sacrifice", "flair", "size_evidence", "atmosphere", "review", "caster_hover", "caster_forms", "flight_mode", "ground_mount"];
type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function isEnum(v: unknown, list: string[]): v is string {
  return typeof v === "string" && list.includes(v);
}
function isInt(v: unknown, min: number, max: number): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
}
function isNum(v: unknown, min: number, max: number): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
}
function uniqueStrings(v: unknown, list: string[], min: number, max: number): v is string[] {
  return Array.isArray(v) && v.length >= min && v.length <= max && v.every((x) => isEnum(x, list)) && new Set(v).size === v.length;
}

/** 与游戏 llm.gd clean_review 一致；无效返回 ""。 */
export function cleanReview(value: unknown): string {
  if (typeof value !== "string" || value.length > 128) return "";
  let text = value.trim().replace(/^“/, "").replace(/”$/, "");
  if (text.includes("://") || text.includes("www.")) return "";
  let end = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (text.charCodeAt(i) < 32 || "`{}[]<>#*".includes(ch)) return "";
    if ("。？！!?".includes(ch)) {
      end = i + 1;
      break;
    }
  }
  if (end) text = text.slice(0, end);
  else if (text.length <= 25) text += "。";
  if (text.length < 5 || text.length > 26) return "";
  return text;
}

function validateVolley(v: unknown): boolean {
  if (!isObj(v)) return false;
  for (const k of Object.keys(v)) {
    const val = v[k];
    switch (k) {
      case "anchor": if (!isEnum(val, caps.ANCHOR)) return false; break;
      case "layout": if (!isEnum(val, caps.LAYOUT)) return false; break;
      case "motion": if (!isEnum(val, caps.MOTION)) return false; break;
      case "cadence": if (!isEnum(val, caps.CADENCE)) return false; break;
      case "spread": if (!isEnum(val, caps.SPREAD)) return false; break;
      case "aim": if (!isEnum(val, caps.AIM)) return false; break;
      case "group_size": if (!isInt(val, 1, 12)) return false; break;
      default: return false;
    }
  }
  return true;
}

function validateEffects(list: unknown): Obj[] | null {
  if (!Array.isArray(list) || list.length > 8) return null;
  const out: Obj[] = [];
  for (const item of list) {
    const op: Obj = typeof item === "string" ? { type: item } : (item as Obj);
    if (!isObj(op)) return null;
    if (op.type === "split" || op.type === "spawn") return null;
    for (const k of Object.keys(op)) {
      if (!["type", "when", "otherwise"].includes(k)) return null;
    }
    if (!isEnum(op.type, caps.EFFECTS)) return null;
    if (op.when !== undefined && !isEnum(op.when, caps.WHEN)) return null;
    if (op.otherwise !== undefined) {
      if (!isEnum(op.otherwise, caps.OTHERWISE) || op.when === undefined) return null;
    }
    out.push({ ...op });
  }
  return out;
}

/** 校验并规范化单个阶段节点（schema v2 语义）。失败返回 null。 */
function validateNode(step: Obj, previous: Obj | null): Obj | null {
  const node: Obj = {};
  for (const k of Object.keys(step)) {
    if (NODE_KEYS.includes(k)) node[k] = step[k];
    else if (k !== "effects" && !(STEP_KEYS.includes(k) && previous)) return null;
  }
  for (const k of ["shape", "elements", "delivery", "count"]) {
    if (!(k in node)) return null;
  }
  if (!isEnum(node.shape, caps.SHAPES)) return null;
  if (!uniqueStrings(node.elements, caps.ELEMENTS, 1, 3)) return null;
  if (!isEnum(node.delivery, caps.DELIVERY)) return null;
  if (!isInt(node.count, caps.COUNT[0], caps.COUNT[1])) return null;
  const limit = (caps.COUNT_LIMITS as Record<string, number>)[node.shape];
  if (limit && node.count > limit) return null;

  const effects = validateEffects(step.effects ?? []);
  if (!effects) return null;
  node.effects = effects;

  for (const [key, choices] of Object.entries(caps.OPTIONS)) {
    if (node[key] !== undefined && !isEnum(node[key],choices)) return null;
  }
  if (node.alternating !== undefined && typeof node.alternating !== "boolean") return null;
  if (node.shape !== "domain" && ["boundary","edge_rule","anchor_mode"].some(k => k in node)) return null;
  if (!["avatar","familiar"].includes(node.shape as string) && ("behavior" in node || "summon_kind" in node)) return null;
  if (node.target !== undefined && !isEnum(node.target, caps.TARGET)) return null;
  if (node.trajectory !== undefined && !isEnum(node.trajectory, caps.TRAJECTORY)) return null;
  if (node.pace !== undefined && !isEnum(node.pace, caps.PACE)) return null;
  if (node.duration !== undefined && !isNum(node.duration, caps.DURATION[0], caps.DURATION[1])) return null;
  if (node.speed !== undefined && !isNum(node.speed, caps.SPEED[0], caps.SPEED[1])) return null;
  if (node.sky_strike !== undefined && typeof node.sky_strike !== "boolean") return null;

  if (node.size === undefined) node.size = previous ? previous.size : "large";
  else if (!isEnum(node.size, caps.SIZES)) return null;

  if (node.volley !== undefined && !validateVolley(node.volley)) return null;

  if (node.variant !== undefined && (node.shape !== "flock" || !isEnum(node.variant, caps.VARIANT))) return null;
  if (node.shape === "flock" && node.variant === undefined) node.variant = "crane";

  if (node.attack !== undefined) {
    if (![...caps.ANIMALS, ...caps.SENTRIES].includes(node.shape as string) || !isEnum(node.attack, caps.ATTACK)) return null;
    if (caps.SENTRIES.includes(node.shape as string) && (node.attack === "ram" || node.shots !== undefined)) return null;
  }
  if (node.shots !== undefined) {
    if (!isInt(node.shots, caps.SHOTS[0], caps.SHOTS[1])) return null;
    if (!["ball", "wave", "beam"].includes(node.attack as string)) return null;
    if (node.attack === "ball" && (node.shots as number) > caps.BALL_SHOTS) return null;
  }
  if (node.hand_mode !== undefined && (node.shape !== "hand" || !isEnum(node.hand_mode, caps.HAND_MODE))) return null;
  if (node.shape === "hand" && node.hand_mode === undefined) {
    node.hand_mode = node.delivery === "rain" ? "drop" : node.delivery === "projectile" ? "ram" : "grab";
  }
  if (node.wall_mode !== undefined && (node.shape !== "wall" || !isEnum(node.wall_mode, caps.WALL_MODE))) return null;
  if (node.orb_style !== undefined && (node.shape !== "ball" || !isEnum(node.orb_style, caps.ORB_STYLE))) return null;
  if (node.wave_mode !== undefined && (node.shape !== "wave" || !isEnum(node.wave_mode, caps.WAVE_MODE))) return null;
  if (node.body_style !== undefined && (!caps.BODY_SHAPES.includes(node.shape as string) || !isEnum(node.body_style, caps.BODY_STYLE))) return null;

  if (node.spin !== undefined || node.spin_speed !== undefined) {
    if (!caps.SPIN_SHAPES.includes(node.shape as string)) return null;
    if (node.spin !== undefined && typeof node.spin !== "boolean") return null;
    if (node.spin_speed !== undefined) {
      if (!isEnum(node.spin_speed, caps.SPIN_SPEED) || node.spin === false) return null;
    }
  }
  if (node.shape === "crystal" && node.delivery === "instant") node.delivery = "summon";
  return node;
}

export interface FlowMaterial {
  name: string;
  chant: string;
  remarks: string;
}

/**
 * 校验模型输出的 flow_version=1 对象。
 * 返回规范化后的完整对象（含 review），无效返回 null。
 */
export function validateFlow(value: unknown, material: FlowMaterial): Obj | null {
  if (!isObj(value) || value.flow_version !== 1 || !Array.isArray(value.stages)) return null;
  for (const k of Object.keys(value)) {
    if (!TOP_KEYS.includes(k)) return null;
  }
  const stages = value.stages as unknown[];
  if (stages.length < 1 || stages.length > 4) return null;
  if (value.sacrifice !== undefined && typeof value.sacrifice !== "boolean") return null;
  if (value.flair !== undefined && !isInt(value.flair, 0, 100)) return null;
  if (value.caster_hover !== undefined && typeof value.caster_hover !== "boolean") return null;
  if (value.atmosphere !== undefined && !uniqueStrings(value.atmosphere, caps.ATMOSPHERE, 0, 3)) return null;

  if (value.caster_forms !== undefined) {
    if (stages.length !== 1 || !uniqueStrings(value.caster_forms, caps.CASTER_FORMS, 1, 6)) return null;
    const forms = value.caster_forms as string[];
    if (forms.includes("mount") && forms.includes("flight")) return null;
    if (value.flight_mode !== undefined && (!forms.includes("flight") || !isEnum(value.flight_mode, caps.FLIGHT_MODE))) return null;
    if (value.ground_mount !== undefined && (!forms.includes("mount") || !isEnum(value.ground_mount, caps.GROUND_MOUNT))) return null;
  } else if (value.flight_mode !== undefined || value.ground_mount !== undefined) {
    return null;
  }

  const review = cleanReview(value.review);
  if (!review) return null;

  const accepted: Obj[] = [];
  let previous: Obj | null = null;
  for (const raw of stages) {
    if (!isObj(raw)) return null;
    const node = validateNode(raw, previous);
    if (!node) return null;
    if (!previous) {
      accepted.push(node);
      previous = node;
      continue;
    }
    const origin = raw.origin;
    const transition = raw.transition;
    const after = raw.after;
    if (!isEnum(origin, caps.ORIGINS) || !isEnum(transition, caps.TRANSITIONS) || !isEnum(after, caps.TRIGGERS)) return null;

    const quote = raw.evidence;
    if (typeof quote !== "string" || quote.trim().length < 2 || (!material.chant.includes(quote) && !material.remarks.includes(quote))) {
      break; // 与游戏一致：无依据的后续阶段截断
    }
    let detail = raw.size_evidence;
    if (typeof detail !== "string" || detail.length < 2 || detail.length > 64 || (!material.chant.includes(detail) && !material.remarks.includes(detail))) {
      detail = quote;
    }
    if ((detail as string).length <= 64) node.size_evidence = detail;

    if (previous.shape === "prism" && node.shape === "beam" && JSON.stringify(node.elements) === JSON.stringify(previous.elements)) break;
    if (previous.shape === "flock" && node.shape === "flock" && transition === "gather" && previous.variant === node.variant) break;

    let resolvedOrigin = origin;
    if (after === "land") {
      const prevEffects = (previous.effects as Obj[]) ?? [];
      const throws = previous.hand_mode === "grab" || prevEffects.some((e) => ["launch", "gravity", "levitate"].includes(e.type as string));
      if (!throws) break;
      resolvedOrigin = "landing_point";
    } else if (origin === "landing_point") {
      break;
    }
    if (after === "group_end") resolvedOrigin = "group_center";

    node.evidence = quote;
    node.origin = resolvedOrigin;
    node.transition = transition;
    node.after = after;
    if (raw.repeat !== undefined) {
      if (!isEnum(raw.repeat, ["once", "each"])) return null;
      node.repeat = raw.repeat;
    }
    if (raw.delay !== undefined) {
      if (!isNum(raw.delay, 0, 3)) return null;
      node.delay = raw.delay;
    }
    accepted.push(node);
    previous = node;
  }
  if (accepted.length === 0) return null;
  if (Array.isArray(value.caster_forms)) {
    const stage = accepted[0];
    if (stage.shape !== "ring" || stage.target !== "self" || stage.count !== 1 ||
        stage.volley !== undefined || (stage.effects as Obj[]).length > 0 ||
        value.caster_forms.includes("mount") !== (value.ground_mount !== undefined)) return null;
  }

  // The Godot effects array also stores the outgoing spawn operation.
  if (accepted.slice(0,-1).some(s => (s.effects as Obj[]).length >= 8)) return null;
  const out: Obj = { flow_version: 1, stages: accepted, review };
  if (value.sacrifice !== undefined) out.sacrifice = value.sacrifice;
  if (value.flair !== undefined) out.flair = value.flair;
  if (value.caster_hover !== undefined) out.caster_hover = value.caster_hover;
  if (value.atmosphere !== undefined) out.atmosphere = value.atmosphere;
  if (value.caster_forms !== undefined) {
    out.caster_forms = value.caster_forms;
    if (value.flight_mode !== undefined) out.flight_mode = value.flight_mode;
    if (value.ground_mount !== undefined) out.ground_mount = value.ground_mount;
  }
  const proof = value.size_evidence;
  if (typeof proof === "string" && proof.trim().length >= 2 && (material.chant.includes(proof) || material.name.includes(proof) || material.remarks.includes(proof))) {
    out.size_evidence = proof;
  }
  return out;
}