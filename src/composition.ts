import { isRecord } from "./http";
import schema from "./design.json";

export function expanded(version: unknown) {
  return (
    typeof version === "string" &&
    /^2\.\d+\.\d+(?:[-+].*)?$/.test(version) &&
    Number(version.split(".")[1]) >= 15
  );
}

const pet = new Map(
  Object.entries({ cat: "tiger", frog: "dog", fox: "wolf", sheep: "bear", rabbit: "dog", tentacle: "snake" }),
);
const shapes = new Map(Object.entries({ sheep: "rabbit", fox: "cat", doll: "cube", statue: "stone" }));
const effects = new Map(
  Object.entries({
    dominate: "charm",
    kneel: "rooted",
    percent: "damage",
    true_damage: "damage",
    death_burst: "explosion",
    invert: "levitate",
  }),
);
const g = schema.properties.g.items.properties;
const elements = new Set(g.e.items.enum),
  weather = new Set(schema.properties.sky.items.enum);
type Node = Record<string, any>;

// Derive the previous wire vocabulary without affecting stored graphs or the modern model.
export function previousGrammar(s: Node) {
  const p = s.properties.g.items.properties;
  for (const a of p.a.anyOf) {
    delete a.properties.motif;
    if (a.properties.summon)
      a.properties.summon.enum = a.properties.summon.enum.filter((x: string) => !pet.has(x));
  }
  p.morph.enum = p.morph.enum.filter((x: string) => !shapes.has(x));
  const [codes, objects] = p.x.items.anyOf;
  for (const field of [codes, objects.properties.fx, objects.properties.alt])
    field.enum = field.enum.filter((x: string) => !effects.has(x));
  p.e.description = "每段最多3种不同元素。更多元素分到不同段。";
  s.properties.sky.description = "最多3种不同天气。";
  return s;
}
export function extendedGrammar(base: Node) {
  const s = structuredClone(base),
    p = s.properties.g.items.properties;
  const [codes, objects] = p.x.items.anyOf;
  for (const f of [codes, objects.properties.fx, objects.properties.alt]) f.enum.push(...effects.keys());
  p.morph.enum.push(...shapes.keys());
  for (const a of p.a.anyOf) {
    const props = a.properties;
    if (props.summon) props.summon.enum.push(...pet.keys());
    if (props.field?.enum.includes("domain"))
      props.motif = g.a.anyOf.find((t) => t.properties.motif)!.properties.motif;
    if (props.scene) props.scene.description = `本段天气，1–${weather.size}种，不重复。`;
  }
  // Do not reintroduce array bounds stripped in graph.ts. design.json still
  // enforces the limits without unrolling every possible length at the provider.
  p.e.description = `1–${elements.size}种不同元素。首项主色，次项辅色，更多元素分配到阵列或参与反应。`;
  s.properties.sky.description = `全局天气，1–${weather.size}种，不重复。局部变化用 scene。`;
  return s;
}

export function previousDesign(d: Node) {
  if (d.sky) d.sky = d.sky.slice(0, 3);
  for (const n of d.g) {
    if (n.e) n.e = n.e.slice(0, 3);
    if (n.a.scene) n.a.scene = n.a.scene.slice(0, 3);
    delete n.a.motif;
    if (pet.has(n.a.summon)) n.a.summon = pet.get(n.a.summon);
    if (shapes.has(n.morph)) n.morph = shapes.get(n.morph);
    if (n.x)
      n.x = n.x.map((x: any) => {
        if (typeof x === "string") return effects.get(x) ?? x;
        for (const k of ["fx", "alt"]) if (effects.has(x[k])) x[k] = effects.get(x[k]);
        return x;
      });
  }
}

// Only normalize the generator's output. Never discard an unknown code or a dependency.
export function normalizeDraft(input: unknown) {
  if (!isRecord(input) || !Array.isArray(input.g) || input.g.length > 12) return input;
  const d = structuredClone(input);
  function distinct(owner: Node, key: string, allowed: Set<string>) {
    const xs = owner[key];
    if (Array.isArray(xs) && xs.length <= 64 && xs.every((x) => allowed.has(x))) owner[key] = [...new Set(xs)];
  }
  distinct(d, "sky", weather);
  if (Array.isArray(d.sky) && !d.sky.length) delete d.sky;
  for (const n of d.g as unknown[]) {
    if (!isRecord(n) || !isRecord(n.a)) continue;
    distinct(n, "e", elements);
    distinct(n.a, "scene", weather);
    if (Array.isArray(n.x) && !n.x.length) delete n.x;
  }
  return d;
}
