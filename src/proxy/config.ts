import { readFileSync } from "node:fs";
import {
  DEFAULT_ALLOWED_HOSTS,
  DEFAULT_IDLE_MS,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_CONNECTIONS,
  DEFAULT_PLAIN_HTTP_HOSTS,
  MAX_TIMER_DELAY_MS,
  type ProxyOptions,
} from "./proxy.ts";
import { MIN_SECRET_BYTES } from "./token.ts";

const MAX_IDLE_SEC = Math.floor(MAX_TIMER_DELAY_MS / 1000);

function positiveInt(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}

function hostList(raw: string | undefined, fallback: readonly string[], name: string): readonly string[] {
  if (raw === undefined || raw.trim() === "") return fallback;
  const hosts = raw.split(",").map((host) => host.trim().toLowerCase()).filter(Boolean);
  if (hosts.length === 0 || hosts.some((host) => !/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(host))) {
    throw new Error(`${name} has an invalid host`);
  }
  return hosts;
}

// 필수 값이 없거나 비밀값이 짧으면 던진다. 호출자(main)는 이 오류로 시작을 거부한다.
export function loadProxyOptions(env: Record<string, string | undefined>): ProxyOptions {
  const secretFile = env.OPENCI_PROXY_SECRET_FILE;
  const cert = env.OPENCI_PROXY_TLS_CERT;
  const key = env.OPENCI_PROXY_TLS_KEY;
  const missing = [
    !secretFile && "OPENCI_PROXY_SECRET_FILE",
    !cert && "OPENCI_PROXY_TLS_CERT",
    !key && "OPENCI_PROXY_TLS_KEY",
  ].filter(Boolean);
  if (missing.length) throw new Error(`missing environment: ${missing.join(", ")}`);

  const secret = readFileSync(secretFile!, "utf8").trim();
  if (Buffer.byteLength(secret) < MIN_SECRET_BYTES) {
    throw new Error(`OPENCI_PROXY_SECRET_FILE must hold at least ${MIN_SECRET_BYTES} bytes`);
  }

  const port = positiveInt(env, "OPENCI_PROXY_PORT", 8443);
  if (port > 65535) throw new Error("OPENCI_PROXY_PORT is invalid");

  const idleSec = positiveInt(env, "OPENCI_PROXY_IDLE_SEC", DEFAULT_IDLE_MS / 1000);
  if (idleSec * 1000 > MAX_TIMER_DELAY_MS) {
    throw new Error(`OPENCI_PROXY_IDLE_SEC must be at most ${MAX_IDLE_SEC}`);
  }

  return {
    secret,
    tls: { cert: cert!, key: key! },
    hostname: env.OPENCI_PROXY_HOST || "0.0.0.0",
    port,
    allow: hostList(env.OPENCI_PROXY_ALLOW, DEFAULT_ALLOWED_HOSTS, "OPENCI_PROXY_ALLOW"),
    plainHttp: hostList(env.OPENCI_PROXY_ALLOW_HTTP, DEFAULT_PLAIN_HTTP_HOSTS, "OPENCI_PROXY_ALLOW_HTTP"),
    maxConnections: positiveInt(env, "OPENCI_PROXY_MAX_CONNECTIONS", DEFAULT_MAX_CONNECTIONS),
    maxBytes: positiveInt(env, "OPENCI_PROXY_MAX_BYTES", DEFAULT_MAX_BYTES),
    idleMs: idleSec * 1000,
  };
}
