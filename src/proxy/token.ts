// 프록시 접속 토큰: `<runId>.<expiresMs>.<hexHmac>`.
// 서버(발급)와 프록시(검증)가 같은 함수를 쓰도록 node:crypto만 쓴다.
import { createHmac, timingSafeEqual } from "node:crypto";

export const MIN_SECRET_BYTES = 32;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN = /^([0-9a-f-]{36})\.(\d{1,16})\.([0-9a-f]{64})$/;

export type TokenVerdict =
  | { ok: true; runId: string; expiresMs: number }
  | { ok: false; reason: "format" | "signature" | "expired" };

function sign(secret: string, runId: string, expiresMs: number): string {
  return createHmac("sha256", secret).update(`${runId}.${expiresMs}`).digest("hex");
}

export function mintProxyToken(secret: string, runId: string, ttlMs: number, now: number = Date.now()): string {
  if (!UUID.test(runId)) throw new Error("runId must be a UUID");
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error("ttlMs must be positive");
  const id = runId.toLowerCase();
  const expiresMs = Math.floor(now + ttlMs);
  return `${id}.${expiresMs}.${sign(secret, id, expiresMs)}`;
}

export function verifyProxyToken(secret: string, token: string, now: number = Date.now()): TokenVerdict {
  const match = TOKEN.exec(token);
  if (!match || !UUID.test(match[1]!)) return { ok: false, reason: "format" };
  const runId = match[1]!;
  const expiresMs = Number(match[2]);
  const given = Buffer.from(match[3]!, "hex");
  const expected = Buffer.from(sign(secret, runId, expiresMs), "hex");
  if (!timingSafeEqual(given, expected)) return { ok: false, reason: "signature" };
  if (expiresMs <= now) return { ok: false, reason: "expired" };
  return { ok: true, runId, expiresMs };
}
