// Compact only the model exchange. Stored designs and browser payloads always
// use the game's own field names. Values (including enum names) are opaque.
export const grades = ["C","B","A","S","SS","SSS"] as const;
export function grade(value: unknown) {
  return grades.find(g => g === value);
}
const aliases = new Map(Object.entries({
  style:"st", sky:"sk",
  cue:"cu", role:"ro", frame:"fr", each:"ea", after:"af", rep:"rp", rad:"rd", quiet:"q",
  cond:"co", path:"pa", pace:"pc", speed:"sp", mat:"mt", morph:"mo", res:"rs",
  outro:"ou", fin:"fi", touch:"to", alt:"al",
  form:"f", ray:"ry", spin:"sn", orb:"ob", mode:"m", summon:"s", attack:"ak", shots:"sh",
  field:"fd", follow:"fo", boundary:"bd", edge:"ed", evolve:"ev", motif:"mf", buff:"b",
  fly:"fl", mount:"mu", apply:"ap", reach:"re", angle:"an", limit:"li", kind:"ki",
  art:"ar", scene:"sc", cmd:"c", body:"bo", gesture:"ge",
  anchor:"ac", layout:"l", motion:"mi", cadence:"ca", spread:"sd", aim:"am", group_size:"gs",
  when:"wh", event:"et",
}));
const key = (name:string) => aliases.get(name) ?? name;
const inverse = new Map([...aliases].map(([k,v]) => [v,k]));
if (inverse.size !== aliases.size) throw Error("duplicate graph alias");

type Node = Record<string, any>;
// Scalars with the same spelling as a field (e.g. sky, attack, summon) must
// not be translated. Convert schema property names and required lists together.
export function compactSchema(base: Node) {
  const schema = structuredClone(base);
  function visit(rule: Node) {
    if (rule.description) rule.description = diagnostic(rule.description);
    if (rule.properties) {
      const names = Object.keys(rule.properties);
      if (names.some(k=>key(k).length>2) || new Set(names.map(key)).size !== names.length)
        throw Error("Missing or ambiguous graph alias: " + names);
      rule.properties = Object.fromEntries(names.map(k => [key(k), rule.properties[k]]));
      if (rule.required) rule.required = rule.required.map(key);
      for (const child of Object.values(rule.properties)) visit(child as Node);
    }
    if (rule.items) visit(rule.items);
    if (rule.anyOf) rule.anyOf.forEach(visit);
  }
  visit(schema);
  schema.properties = { t: { type:"string", enum:grades, description:"整体评级，按创意和表现力独立判断。" }, ...schema.properties };
  schema.required = ["t", ...schema.required];
  return schema;
}

// Restrict expansion to graph objects, never recursively traverse arbitrary
// response metadata. Reject duplicate spellings instead of overwriting a key.
function translate(raw: unknown, encode: boolean, level = 0): unknown {
  if (!raw || typeof raw !== "object" || level > 2) return raw;
  if (Array.isArray(raw)) return level === 0 ? raw : raw.map(v =>
    Array.isArray(v) ? v : translate(v,encode,level));
  const result: Node = Object.create(null);
  for (const [k,v] of Object.entries(raw)) {
    // Root f is the flair score, while a.f is form.
    const field = encode ? k : (k === "f" && level === 0 ? k : inverse.get(k) ?? k);
    const dst = encode ? key(k) : field;
    if (Object.hasOwn(result, dst)) return null;
    result[dst] = (level === 0 && field === "g" || level === 1 && ["a","v","x"].includes(field))
      ? translate(v,encode,level+1) : v;
  }
  return result;
}
export const expandGraph = (value: unknown) => translate(value,false);
export const compactGraph = (value: unknown) => translate(value,true);

// Only used for server-authored diagnostics. Never translate free text, player
// input, or enum values inside actual graphs.
export function diagnostic(text: string) {
  return text.replace(/[a-z_]+/g, k => key(k));
}
