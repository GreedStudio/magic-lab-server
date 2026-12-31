import { sha256Hex } from "./http";

export type Validation = {
  reason: "accepted" | "graph" | "truncated" | "filtered";
  detail?: "timeline" | "finish" | "schema" | "empty_apply" | "dependency" | "unreachable" | "graph";
  ungraded?: boolean;
  emptyApplications?: number;
};

type Phase = "auth" | "user" | "input" | "rate" | "hash" | "expire" | "lookup" |
  "reserve" | "prepare" | "headers" | "body" | "validate" | "commit" | "refund" | "balance";

function latency(headers: Headers, key: string): number | undefined {
  const value = headers.get(key);
  if (value && /^\d{1,8}(\.\d+)?$/.test(value)) return Number(value);
}

// Only generated IDs, fixed labels and numeric metrics. Never serialize a request,
// URL, provider payload, exception or arbitrary header into Workers Logs.
export class SpellTiming {
  private readonly start = Date.now();
  private readonly trace = crypto.randomUUID();
  private readonly ms: Partial<Record<Phase, number>> = {};
  private phase: Phase = "auth";
  private since = this.start;
  private job?: string;
  private attempts = 0;
  private firstCheck?: string;
  private replay?: "failed" | "processing" | "succeeded";

  replayed(state: "failed" | "processing" | "succeeded") {
    this.replay = state;
  }
  private source: "playtest" | "sandbox" | "production" | "unknown" = "unknown";

  constructor(private readonly operation: "generate" | "result", private readonly colo?: string) {}

  identify(channel: "playtest" | "sandbox" | "production") {
    this.source = channel;
    this.begin("user");
  }

  async correlate(requestId: string) {
    this.job = (await sha256Hex(requestId)).slice(0, 20);
  }

  begin(next: Phase) {
    const now = Date.now();
    this.ms[this.phase] = (this.ms[this.phase] ?? 0) + (now - this.since);
    this.since = now;
    this.phase = next;
  }

  // Use a fresh Bifrost request ID even for a correction of the same spell.
  dispatch(timeoutMs: number, profile?: import("./graph").Director["id"]) {
    const id = crypto.randomUUID();
    const common = { prompt_profile:profile, trace: this.trace, job: this.job, attempt: ++this.attempts, gateway_id: id };
    this.begin("headers");
    const sent = this.since;
    console.log({ event: "spell_dispatch", ...common, sent_at_ms: sent, timeout_ms: timeoutMs });
    let headersAt: number | undefined;
    let bodyAt: number | undefined;
    let status: number | undefined;
    let gateway: number | undefined;
    let upstream: number | undefined;
    return {
      id,
      headers: (response: Response) => {
        this.begin("body");
        headersAt = this.since;
        status = response.status;
        gateway = latency(response.headers, "x-bifrost-latency-ms");
        upstream = latency(response.headers, "x-bifrost-upstream-latency-ms");
      },
      body: () => {
        this.begin("validate");
        bodyAt = this.since;
      },
      end: (outcome: string, check?: Validation) => {
        const now = Date.now();
        const validation = check?.reason ?? (outcome === "invalid_output" ? "response" : undefined);
        if (common.attempt === 1) this.firstCheck = check?.detail ?? validation;
        console.log({
          event: "spell_attempt", ...common, outcome, status, sent_at_ms: sent,
          validation, validation_detail: check?.detail, empty_applications: check?.emptyApplications, ungraded: check?.ungraded,
          retry_reason: common.attempt > 1 ? this.firstCheck : undefined,
          correction_succeeded: common.attempt > 1 ? outcome === "ok" : undefined,
          headers_at_ms: headersAt, body_at_ms: bodyAt, elapsed_ms: now - sent,
          headers_ms: (headersAt ?? now) - sent,
          body_ms: headersAt === undefined ? undefined : (bodyAt ?? now) - headersAt,
          validate_ms: bodyAt === undefined ? undefined : now - bodyAt,
          gateway_ms: gateway, upstream_ms: upstream,
        });
      },
    };
  }

  finish(response: Response) {
    this.begin(this.phase);
    const total = this.since - this.start;
    console.log({
      event: "spell_timing", trace: this.trace, job: this.job, source: this.source,
      operation: this.operation, colo: this.colo, status: response.status, last_phase: this.phase,
      started_at_ms: this.start, total_ms: total, attempts: this.attempts, replay: this.replay, ms: this.ms,
    });
    response.headers.set("X-Magic-Trace", this.trace);
    response.headers.set("Server-Timing", [`worker;dur=${total}`,
      ...Object.entries(this.ms).map(([phase, ms]) => `${phase};dur=${ms}`)].join(", "));
  }
}
