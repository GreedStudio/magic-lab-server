// Compact keys are private to the model transport. One table drives both the
// provider schema and the mapping back to the game's readable flow_version 1.
import * as flow from "./flow-validate";

type Json = Record<string, unknown>;
type Field = { layout?: () => unknown; schema: Json; read: (value: unknown) => unknown };
type Fields = Record<string, [name: string, field: Field]>;

function object(fields: Fields, required: string[] = []): Field {
  const properties = Object.fromEntries(Object.entries(fields).map(([k, [, field]]) => [k, field.schema]));
  return {
    layout: () => Object.fromEntries(Object.entries(fields).map(([key, [name, field]]) =>
      [key, [name, field.layout?.() ?? null]])),
    schema: { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false },
    read(value) {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("expected object");
      for (const key of required) if (!Object.hasOwn(value, key)) throw Error("missing field");
      const out: Json = {};
      for (const [key, input] of Object.entries(value)) {
        if (!Object.hasOwn(fields, key)) throw Error("unknown field");
        const [name, field] = fields[key];
        out[name] = field.read(input);
      }
      return out;
    },
  };
}

// Nested array bounds exceed the provider state limit. Enforce them at decode time.
function list(item: Field, minItems: number, maxItems: number, description: string): Field {
  return {
    layout: () => [minItems, maxItems, item.layout?.() ?? null],
    schema: { type: "array", items: item.schema, description: `${description}（${minItems}–${maxItems}）` },
    read(value) {
      if (!Array.isArray(value) || value.length < minItems || value.length > maxItems) throw Error("bad list");
      return value.map(item.read);
    },
  };
}
function choice(values: string[], description: string): Field {
  return {
    schema: { type: "string", enum: values, ...(description && { description }) },
    read(value) {
      if (typeof value !== "string" || !values.includes(value)) throw Error("bad enum");
      return value;
    },
  };
}
function range(minimum: number, maximum: number, description: string, type = "integer"): Field {
  return {
    schema: { type, minimum, maximum, description },
    read(value) {
      if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > maximum ||
          (type === "integer" && !Number.isInteger(value))) throw Error("bad number");
      return value;
    },
  };
}
function flag(description: string): Field {
  return {
    schema: { type: "boolean", description },
    read(value) {
      if (typeof value !== "boolean") throw Error("bad flag");
      return value;
    },
  };
}
function text(description: string): Field {
  return {
    schema: { type: "string", description },
    read(value) {
      if (typeof value !== "string") throw Error("bad text");
      return value;
    },
  };
}
const proof = text("明确尺寸的原文短语，最多64字");

const volley = object({
  a: ["anchor", choice(flow.ANCHOR, "起点，ground为敌方脚下")],
  l: ["layout", choice(flow.LAYOUT, "阵形")],
  m: ["motion", choice(flow.MOTION, "阵列运动，推进用advance")],
  c: ["cadence", choice(flow.CADENCE, "发射节奏，齐射sync")],
  g: ["group_size", range(1, 12, "分批时每批数量")],
  s: ["spread", choice(flow.SPREAD, "疏密")],
  t: ["aim", choice(flow.AIM, "集火、分攻或定点")],
});
const effectType = choice(flow.EFFECTS, "");
const conditional = object({
  t: ["type", effectType],
  w: ["when", choice(flow.WHEN, "已有状态")],
  o: ["otherwise", choice(flow.OTHERWISE, "否则")],
}, ["t", "w"]);
const effect: Field = {
  layout: conditional.layout,
  schema: { anyOf: [effectType.schema, conditional.schema] },
  read: value => typeof value === "string" ? effectType.read(value) : conditional.read(value),
};

const join = object({
  q: ["evidence", text("后段动作逐字引文")],
  a: ["after", choice(flow.TRIGGERS, "触发时机")],
  o: ["origin", choice(flow.ORIGINS, "衔接起点")],
  tr: ["transition", choice(flow.TRANSITIONS, "衔接方式")],
  re: ["repeat", choice(["once", "each"], "整组一次或每个命中")],
  dl: ["delay", range(0, 3, "延迟秒数", "number")],
  ze: ["size_evidence", proof],
}, ["q", "a", "o", "tr"]);

const stage = object({
  s: ["shape", choice(flow.SHAPES, "主体形态")],
  e: ["elements", list(choice(flow.ELEMENTS, ""), 1, 3, "元素，主元素在前，不重复")],
  d: ["delivery", choice(flow.DELIVERY, "释放方式")],
  n: ["count", range(flow.COUNT[0], flow.COUNT[1], flow.COUNT_HINT)],
  z: ["size", choice(flow.SIZES, "体型，无变化则继承")],
  t: ["target", choice(flow.TARGET, "目标，默认enemy")],
  p: ["trajectory", choice(flow.TRAJECTORY, "飞行轨迹")],
  pc: ["pace", choice(flow.PACE, "速度变化")],
  sp: ["speed", range(flow.SPEED[0], flow.SPEED[1], "速度", "number")],
  du: ["duration", range(flow.DURATION[0], flow.DURATION[1], "持续秒数", "number")],
  sk: ["sky_strike", flag("仅明确从天落雷")],
  b: ["body_style", choice(flow.BODY_STYLE, "仅有实体结构，实物或灵体")],
  an: ["variant", choice(flow.VARIANT, "仅flock，动物种类")],
  at: ["attack", choice(flow.ATTACK, "龙或动物可冲撞或喷射，魔眼、使魔和神明仅可喷射")],
  sh: ["shots", range(flow.SHOTS[0], flow.SHOTS[1], "每只喷射数，仅ball(最多" + flow.BALL_SHOTS + ")、wave、beam")],
  hm: ["hand_mode", choice(flow.HAND_MODE, "仅hand，抓、砸、夹击、冲撞")],
  wm: ["wall_mode", choice(flow.WALL_MODE, "仅wall，守护、砸落或夹击")],
  ob: ["orb_style", choice(flow.ORB_STYLE, "仅ball，无环/光环/卫星")],
  w: ["wave_mode", choice(flow.WAVE_MODE, "仅wave，扩散或飞行")],
  r: ["spin", flag("球或武器自转")],
  rs: ["spin_speed", choice(flow.SPIN_SPEED, "自转速度")],
  bd: ["boundary", choice(flow.OPTIONS.boundary, "仅领域边界")],
  am: ["anchor_mode", choice(flow.OPTIONS.anchor_mode, "仅领域跟随")],
  er: ["edge_rule", choice(flow.OPTIONS.edge_rule, "仅领域边缘")],
  ev: ["evolution", choice(flow.OPTIONS.evolution, "演化")],
  su: ["summon_kind", choice(flow.OPTIONS.summon_kind, "仅使魔或神明")],
  ai: ["behavior", choice(flow.OPTIONS.behavior, "仅使魔或神明的行为")],
  mo: ["morph", choice(flow.OPTIONS.morph, "命中变形")],
  rd: ["residue", choice(flow.OPTIONS.residue, "地表残留")],
  mv: ["travel", choice(flow.OPTIONS.travel, "飞行模式")],
  al: ["alternating", flag("多体逐只轮换元素")],
  x: ["effects", list(effect, 1, 8, "命中效果，普通用字符串，条件用对象")],
  v: ["volley", volley],
}, ["s", "e", "d"]);

const wire = object({
  f: ["flair", range(0, 100, "中二与创意评分")],
  h: ["caster_hover", flag("咏唱时临时升空，默认否")],
  hp: ["sacrifice", flag("明确消耗自身生命")],
  a: ["atmosphere", list(choice(flow.ATMOSPHERE, ""), 1, 3, "全场氛围，不重复")],
  c: ["caster_forms", list(choice(flow.CASTER_FORMS, ""), 1, 6, "自身能力，不重复")],
  fly: ["flight_mode", choice(flow.FLIGHT_MODE, "飞行方式")],
  m: ["ground_mount", choice(flow.GROUND_MOUNT, "地面坐骑")],
  z: ["size_evidence", proof],
  s: ["stages", list(stage, 1, 4, "按时间排列的技能阶段")],
  j: ["joins", list(join, 1, 3, "仅多段，从第二段起按顺序各写一个衔接")],
  r: ["review", text("一句中文导师评语，12至18字")],
}, ["f", "s", "r"]);

export const desktopLayout = () => wire.layout!();

export const responseFormat = {
  type: "json_schema",
  json_schema: { name: "spell_v1", strict: true, schema: wire.schema },
};

export function decodeSpell(input: unknown, material: flow.FlowMaterial): Json | null {
  let decoded: Json;
  try {
    decoded = wire.read(input) as Json;
  } catch {
    return null;
  }
  decoded.flow_version = 1;
  decoded.caster_hover ??= false;
  const stages = decoded.stages as Json[];
  const joins = (decoded.joins ?? []) as Json[];
  delete decoded.joins;
  if (joins.length !== stages.length - 1) return null;
  stages.forEach((step, i) => {
    step.count ??= 1;
    // Constrained decoding sometimes emits valid but irrelevant style defaults.
    // Never relax the effect, quantity, actor or transition checks.
    const shape = step.shape as string;
    if (!flow.SPIN_SHAPES.includes(shape)) {
      delete step.spin;
      delete step.spin_speed;
    }
    if (!flow.BODY_SHAPES.includes(shape)) delete step.body_style;
    if (shape !== "wave") delete step.wave_mode;
    if (shape !== "ball") delete step.orb_style;
    if (!flow.ANIMALS.includes(shape) && step.attack === "ram") {
      delete step.attack;
      if (step.shots === 1) delete step.shots;
    }
    if (i > 0) Object.assign(step, joins[i - 1]);
  });
  return flow.validateFlow(decoded, material);
}
