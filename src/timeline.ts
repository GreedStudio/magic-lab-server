import catalog from "./implicit.json";

type Node = {
  a: { form?: string; art?: string; scene?: string[]; apply?: string; buff?: string[] };
  p?: number[]; on?: string; cue?: string; each?: boolean;
  after?: number; rep?: number; dt?: number; du?: number;
};
const artSeconds: Record<string, number> = catalog.artSeconds;
export const events: Record<string, string> = catalog.triggers;
export const maxSpellSeconds = 40;

// Static scheduling budget, not the render time. For unscripted collision,
// kill and landing events use the parent's end as a conservative estimate.
// Cast.queue repeats the source, but a non-each child fires only once.
export function timeline(g: Node[]) {
  const spans: { first: number; last: number; duration: number; end: number; art: boolean }[] = [];
  for (const n of g) {
    const parents = (n.p ?? []).map(id => spans[id - 1]);
    if (parents.some(parent => !parent)) return null;
    const on = n.on ?? events[n.cue ?? ""] ?? "end";
    const each = n.each || n.cue === "member";
    const parent = parents[0];
    let trigger = 0, tail = 0;
    if (parent) {
      if (on === "any" || on === "end") {
        const ends = parents.map(s => s.end);
        trigger = on === "any" ? Math.min(...ends) : Math.max(...ends);
        tail = each ? Math.max(...ends) : trigger;
      } else {
        // Fractions used by the client's advanceCues. ready fires on launch.
        const fraction = on === "start" || on === "ready" ? 0 :
          on === "charge" ? (parent.art ? 0.11 : 0.24) :
          on === "midway" ? 0.5 : on === "gather" ? 0.78 : 1;
        trigger = parent.first + fraction * parent.duration;
        tail = each ? parent.last + fraction * parent.duration : trigger;
      }
    }
    const first = trigger + (n.after ?? 0);
    const last = tail + (n.after ?? 0) + ((n.rep ?? 1) - 1) * (n.dt ?? 0.5);
    const duration = n.du ?? (n.a.scene ? 1.25 : n.a.art ? artSeconds[n.a.art] : 2);
    // The runtime doesn't close an each listener before all its parents close.
    const end = Math.max(last + duration, ...(each ? parents.map(s => s.end) : []));
    spans.push({ first, last, duration, end, art: !!n.a.art });
  }
  const seconds = Math.max(0, ...spans.map(s => s.end));
  return { spans, seconds, index: spans.findIndex(s => s.end === seconds),
    over: seconds > maxSpellSeconds + 1e-7 };
}
