import prompt from "../prompts/inspiration.txt";
import type { Director } from "./graph";
import { isRecord } from "./http";

// Style only. No library content, private draft, user-controlled prompt or spell graph.
const styles = [
  [30, "热血战斗动漫。蓄势、爆发、层层升级，突出一招定胜负的冲击。"],
  [25, "华丽幻想动画。精致的魔法仪式和绚丽色彩，强调从静谧到盛放的变化。"],
  [15, "暗黑奇幻漫画。强烈的明暗反差、异象与压迫感，营造禁术揭晓的瞬间。"],
  [10, "奇想冒险漫画。夸张的创意、出人意料的反转和华丽的视觉笑点。"],
  [20, "史诗奇幻电影。大场景调度、空间层次和气势宏大的终幕。"],
] as const;

export function randomRequest(model: string, maxTokens: number, profile: Director, draw = Math.random()) {
  let ticket = draw * 100;
  const style = styles.find(([weight]) => (ticket -= weight) < 0) ?? styles[0];
  return {
    model, reasoning_effort: "medium", max_tokens: maxTokens,
    messages: [
      { role: "system", content: profile.instructions + "\n" + prompt },
      { role: "user", content: style[1] + " 灵感编号 " + crypto.randomUUID().slice(0, 8) },
    ],
    response_format: { type: "json_schema", json_schema: {
      name: "magic_random_v2", strict: true,
      schema: { ...profile.grammar,
        required: ["nm","ch","rm", ...profile.grammar.required],
        properties: { nm:{type:"string"}, ch:{type:"string"}, rm:{type:"string"}, ...profile.grammar.properties },
      },
    }},
  };
}

function validText(s: unknown, max: number): s is string {
  return typeof s === "string" && !!s.trim() && [...s].length <= max && !/[\x00-\x08\x0b-\x1f\x7f]/.test(s);
}

export function readRandomSpell(value: unknown) {
  if (!isRecord(value)) return null;
  const { nm, ch, rm, ...graph } = value;
  if (!validText(nm,20) || /[\n\t\u202a-\u202e\u2066-\u2069]/.test(nm) || !validText(ch,100) || !validText(rm,100)) return null;
  return { material: { name:nm.trim(), chant:ch.trim(), remarks:rm.trim() }, graph };
}
