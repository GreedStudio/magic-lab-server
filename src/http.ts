import type { Env } from "./env";

// Client generation is a protocol boundary, not an identity check.
// The platform JWT still authenticates the request before we reach this guard.
export function requireGraphClient(version: unknown): void {
  if (typeof version !== "string" || !/^2[.]\d+[.]\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
    throw new ApiError(426, "upgrade_required", "请更新到大魔法师 2.0 后重试，未扣除灵力。");
  }
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public error: string,
    message: string,
    public headers?: Record<string, string>,
  ) {
    super(message);
  }
}

export function corsHeaders(env: Env): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": env.COMMUNITY_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

export function json(
  env: Env,
  status: number,
  body: unknown,
  extra?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(env),
      ...extra,
    },
  });
}

export function errorResponse(env: Env, err: unknown): Response {
  if (err instanceof ApiError) {
    return json(env, err.status, { error: err.error, message: err.message }, err.headers);
  }
  console.error("Unhandled worker error");
  return json(env, 500, { error: "internal", message: "服务内部错误" });
}

export async function readText(request: Request, limit: number): Promise<string> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let size = 0, text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      throw new ApiError(413, "payload_too_large", "请求体过大");
    }
    text += decoder.decode(value, { stream: true });
  }
}

export async function readJsonBody(request: Request, limit = 262144): Promise<unknown> {
  const raw = await readText(request, limit);
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new ApiError(400, "invalid_json", "请求体不是合法 JSON");
  }
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function clientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") ?? "local";
}

export function randomToken(bytes = 16): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export function randomCode(length = 8): string {
  const buf = new Uint8Array(length);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function base64Encode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function base64Decode(text: string): Uint8Array {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}