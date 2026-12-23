import { lookup } from "node:dns/promises";
import { isIP, isIPv4, isIPv6, connect, createServer, type Server, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import type { ProxyRelay } from "./proxy-relay.ts";

/** Outbound mail and the usual mining-pool (stratum) ports. */
const DENY_PORTS = new Set([25, 465, 587, 2525, 3333, 3334, 3335, 4444, 5555, 7777, 8888, 9999, 14433, 14444, 45560, 45700]);

/** Well-known mining pools; a host that is one of these or a subdomain of one is refused. */
const DENY_DOMAINS = [
  "nanopool.org", "supportxmr.com", "minexmr.com", "moneroocean.stream", "hashvault.pro", "herominers.com", "2miners.com",
  "f2pool.com", "nicehash.com", "unmineable.com", "c3pool.com", "xmrpool.eu", "minergate.com", "ethermine.org", "viabtc.com",
  "antpool.com", "poolin.com", "kryptex.network", "zpool.ca", "mining-dutch.nl",
];

// Sized for real builds: uv/cargo/npm open dozens of parallel fetches, large git dependencies can stay silent while the
// server packs, and toolchains plus caches run to several GB. 32 connections cut StarPilot's uv git fetches (CONNECT aborted).
const DEFAULT_MAX_CONNECTIONS = 256;
const DEFAULT_MAX_BYTES = 32 * 1024 ** 3;
const DEFAULT_IDLE_MS = 300_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const GRACEFUL_END_MS = 5_000;
/** How long a client that closed its sending side may wait for the server's next bytes (the same as the proxy relay's limit). */
const HALF_CLOSE_IDLE_MS = 60_000;
const MAX_HEAD_BYTES = 16 * 1024;

// 업스트림으로 나가도 되는 주소인지 판정한다. 사설·루프백·링크로컬·CGNAT·멀티캐스트·예약 대역은 모두 거부한다.
function v4Bytes(ip: string): number[] {
  return ip.split(".").map(Number);
}

function inV4(b: number[], base: string, bits: number): boolean {
  const target = v4Bytes(base);
  let left = bits;
  for (let i = 0; i < 4 && left > 0; i++, left -= 8) {
    const mask = left >= 8 ? 0xff : (0xff << (8 - left)) & 0xff;
    if (((b[i] ?? 0) & mask) !== ((target[i] ?? 0) & mask)) return false;
  }
  return true;
}

const V4_BLOCKED: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

// "::", "::1", "::ffff:1.2.3.4", "fe80::1%eth0" 같은 표기를 16바이트로 푼다. 형식이 틀리면 null.
function v6Bytes(raw: string): number[] | null {
  let text = raw.split("%")[0]!;
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    if (!isIPv4(dotted[1]!)) return null;
    const [a, b, c, d] = v4Bytes(dotted[1]!) as [number, number, number, number];
    text = text.slice(0, dotted.index) + ((a << 8) | b).toString(16) + ":" + ((c << 8) | d).toString(16);
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill("0"), ...tail];
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    const n = parseInt(g, 16);
    out.push(n >> 8, n & 0xff);
  }
  return out.length === 16 ? out : null;
}

// 상위 비트 비교: 16바이트 주소가 prefix(16진 그룹)/bits 에 속하는가.
function inV6(b: number[], prefix: number[], bits: number): boolean {
  for (let i = 0; i * 8 < bits; i++) {
    const left = bits - i * 8;
    const mask = left >= 8 ? 0xff : (0xff << (8 - left)) & 0xff;
    if (((b[i] ?? 0) & mask) !== ((prefix[i] ?? 0) & mask)) return false;
  }
  return true;
}

const g = (...groups: number[]): number[] => groups.flatMap((n) => [n >> 8, n & 0xff]);

const V6_BLOCKED: [number[], number][] = [
  [g(0x0000), 8], // ::, ::1, IPv4 매핑(::ffff:0:0/96) 포함
  [g(0x0064, 0xff9b), 32], // NAT64
  [g(0x0100), 64], // discard-only
  [g(0x0100, 0x0000, 0x0000, 0x0001), 64], // RFC 9780 더미 접두사
  [g(0x5f00), 16], // SRv6 SID
  [g(0x2001), 23], // IETF 프로토콜 할당, Teredo
  [g(0x2001, 0x0db8), 32], // 문서용
  [g(0x2002), 16], // 6to4
  [g(0x3fff), 20], // 문서용
  [g(0xfc00), 7], // ULA
  [g(0xfe80), 10], // 링크로컬
  [g(0xfec0), 10], // 사이트로컬(폐기)
  [g(0xff00), 8], // 멀티캐스트
];

function blockedV4(b: number[]): boolean {
  return V4_BLOCKED.some(([base, bits]) => inV4(b, base, bits));
}

/** Loopback, private, link-local (cloud metadata 169.254.169.254), CGNAT, multicast and other non-internet addresses. */
export function blockedAddress(ip: string): boolean {
  if (isIPv4(ip)) return blockedV4(v4Bytes(ip));
  if (isIPv6(ip)) {
    const b = v6Bytes(ip);
    if (!b) return true;
    const tail = b.slice(12);
    // IPv4 매핑/호환 표기는 IPv4와 같은 차단 대역으로 판정한다(공인 IPv4는 허용).
    const mapped = b.slice(0, 10).every((n) => n === 0) && b[10] === 0xff && b[11] === 0xff;
    const compatible = b.slice(0, 12).every((n) => n === 0);
    if (mapped) return blockedV4(tail);
    if (compatible) return tail.every((n) => n === 0) || tail.join(".") === "0.0.0.1" || blockedV4(tail);
    return V6_BLOCKED.some(([prefix, bits]) => inV6(b, prefix, bits));
  }
  return false;
}

// 주소 비교용 키. IPv4와 IPv4 매핑 IPv6(::ffff:a.b.c.d)는 4바이트 IPv4로 접고, IPv6는 스코프 id(%eth0)를 버리고
// 16바이트로 펴서 표기 차이(압축·확장·대소문자)를 없앤다. IP로 해석할 수 없으면 null.
function addressKey(ip: string): string | null {
  const text = ip.split("%")[0]!.trim();
  if (isIPv4(text)) return `4:${v4Bytes(text).join(".")}`;
  if (!isIPv6(text)) return null;
  const b = v6Bytes(text);
  if (!b) return null;
  const mapped = b.slice(0, 10).every((n) => n === 0) && b[10] === 0xff && b[11] === 0xff;
  return mapped ? `4:${b.slice(12).join(".")}` : `6:${b.join(".")}`;
}

/** 러너 호스트 인터페이스 주소를 정규화해 비교하는 판정 함수. IP로 해석할 수 없는 문자열은 무시한다. */
export function hostAddressMatcher(addresses: readonly string[]): (ip: string) => boolean {
  const keys = new Set<string>();
  for (const address of addresses) {
    const key = addressKey(address);
    if (key !== null) keys.add(key);
  }
  return (ip: string): boolean => {
    const key = addressKey(ip);
    return key !== null && keys.has(key);
  };
}

// 모든 인터페이스(내부·외부, IPv4·IPv6)의 주소. 호스트 안 서비스로 붙는 우회를 막는다.
function interfaceAddresses(): string[] {
  const out: string[] = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) if (entry?.address) out.push(entry.address);
  }
  return out;
}

/** 기본 대상 주소 판정: 러너 호스트 주소면 "runner host address", 사설·메타데이터 대역이면 "private or metadata address". */
export function addressRefusal(ip: string, hostBlocked: (ip: string) => boolean): string | null {
  if (hostBlocked(ip)) return "runner host address";
  return blockedAddress(ip) ? "private or metadata address" : null;
}

export function deniedTarget(host: string, port: number): string | null {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (!Number.isInteger(port) || port < 1 || port > 65535) return "bad port";
  if (DENY_PORTS.has(port)) return `port ${port} is blocked`;
  if (DENY_DOMAINS.some((d) => name === d || name.endsWith(`.${d}`))) return "mining pool";
  if (isIP(name) && blockedAddress(name)) return "private or metadata address";
  return null;
}

function parseHostPort(text: string, defaultPort: number): { host: string; port: number } | null {
  const m = /^\[([0-9a-fA-F:.]+)\](?::(\d+))?$/.exec(text) ?? /^([^:\s/]+)(?::(\d+))?$/.exec(text);
  return m ? { host: m[1] as string, port: m[2] ? Number(m[2]) : defaultPort } : null;
}

export type DirectNetOptions = {
  // 아래 셋은 테스트용 주입점이다. 운영은 기본값(실제 DNS, blockedAddress + 실제 호스트 인터페이스 주소)을 쓴다.
  resolve?: (host: string) => Promise<string>;
  // 주입하면 대역·호스트 주소 판정을 통째로 대신한다.
  isBlocked?: (ip: string) => boolean;
  hostAddresses?: readonly string[];
  maxConnections?: number;
  maxBytes?: number;
  idleMs?: number;
  halfCloseIdleMs?: number;
  connectTimeoutMs?: number;
};

/**
 * Direct internet for command mode: a small HTTP proxy on the runner host behind the same unix socket the sandbox
 * forwarder uses. The sandbox keeps its empty network namespace, so the blocks above cannot be bypassed from inside.
 */
export async function startDirectNet(socketPath: string, options: DirectNetOptions = {}): Promise<ProxyRelay> {
  const maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
  const halfCloseIdleMs = Math.min(idleMs, options.halfCloseIdleMs ?? HALF_CLOSE_IDLE_MS);
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const resolveHost = options.resolve ?? (async (host: string) => (await lookup(host)).address);
  // 호스트 주소는 시작 시점에 한 번만 읽는다(주소가 바뀌어도 이미 열린 프록시의 판정은 고정).
  const hostBlocked = hostAddressMatcher(options.hostAddresses ?? interfaceAddresses());
  const injectedBlock = options.isBlocked;
  const addressRefused = injectedBlock
    ? (ip: string): string | null => (injectedBlock(ip) ? "private or metadata address" : null)
    : (ip: string): string | null => addressRefusal(ip, hostBlocked);

  const live = new Set<Socket>();
  let active = 0;
  let totalBytes = 0;

  const open = async (host: string, port: number, allowHalfOpen: boolean): Promise<Socket | string> => {
    const why = deniedTarget(host, port);
    if (why) return why;
    let address: string;
    try {
      address = isIP(host) ? host : await resolveHost(host);
    } catch {
      return "name does not resolve";
    }
    const refused = addressRefused(address);
    if (refused) return refused;
    return await new Promise<Socket | string>((resolve) => {
      const socket = connect({ host: address, port, allowHalfOpen });
      live.add(socket);
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = (result: Socket | string, destroySocket: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (destroySocket) {
          live.delete(socket);
          socket.destroy();
        }
        resolve(result);
      };
      timer = setTimeout(() => settle("connection failed", true), connectTimeoutMs);
      timer.unref?.();
      socket.once("connect", () => settle(socket, false));
      socket.once("error", () => settle("connection failed", true));
      socket.once("close", () => {
        if (!settled) settle("connection failed", true);
        else if (socket.destroyed) live.delete(socket);
      });
    });
  };

  // A client may close its sending side right after the request and still expect the answer, so its receiving side stays open.
  const server: Server = createServer({ allowHalfOpen: true }, (client) => {
    if (active >= maxConnections) {
      client.on("error", () => {});
      client.destroy();
      return;
    }
    active++;
    live.add(client);

    let closed = false;
    let refused = false;
    let clientPaused = false;
    let clientEnded = false;
    let upstream: Socket | null = null;
    let head = Buffer.alloc(0);
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (): void => {
      if (closed) return;
      closed = true;
      if (idleTimer) clearTimeout(idleTimer);
      if (graceTimer) clearTimeout(graceTimer);
      idleTimer = null;
      graceTimer = null;
      live.delete(client);
      if (upstream) {
        live.delete(upstream);
        upstream.destroy();
        upstream = null;
      }
      client.destroy();
      active--;
    };

    const touch = (): void => {
      if (closed) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(finish, clientEnded ? halfCloseIdleMs : idleMs);
      idleTimer.unref?.();
    };

    const refuse = (why: string): void => {
      if (closed || refused) return;
      refused = true;
      client.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nOpenCI runner: ${why}\n`);
      client.resume();
      graceTimer = setTimeout(finish, GRACEFUL_END_MS);
      graceTimer.unref?.();
    };

    const account = (n: number): boolean => {
      totalBytes += n;
      if (totalBytes > maxBytes) {
        finish();
        return false;
      }
      return true;
    };

    const onClientTunnelData = (chunk: Buffer): void => {
      if (closed || refused || client.destroyed || !upstream) return;
      touch();
      if (!account(chunk.length)) return;
      if (!upstream.write(chunk)) {
        clientPaused = true;
        client.pause();
      }
    };

    const onUpstreamData = (chunk: Buffer): void => {
      if (closed || client.destroyed) return;
      touch();
      if (!account(chunk.length)) return;
      if (!client.write(chunk)) upstream?.pause();
    };

    client.on("error", finish).on("close", finish);
    if (totalBytes >= maxBytes) {
      refuse("byte limit exceeded");
      return;
    }
    touch();

    const onData = (chunk: Buffer): void => {
      if (closed || refused || client.destroyed) return;
      touch();
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) {
        if (head.length > MAX_HEAD_BYTES) refuse("request head too large");
        return;
      }
      if (end + 4 > MAX_HEAD_BYTES) {
        refuse("request head too large");
        return;
      }
      client.off("data", onData).off("end", finish);
      // In a tunnel the server is told, as over a direct connection: it closes too and the slot is free at once. For plain HTTP it
      // is not told: many servers drop the request when the sender closes. Whoever stays open after that is dropped after
      // halfCloseIdleMs without data, also when only part of a request body arrived.
      client.on("end", () => {
        clientEnded = true;
        touch();
        if (method === "CONNECT") upstream?.end();
      });
      clientPaused = true;
      client.pause();
      const lines = head.subarray(0, end).toString("latin1").split("\r\n");
      const [method = "", target = "", version = "HTTP/1.1"] = (lines[0] ?? "").split(" ");
      const rest = head.subarray(end + 4);
      void (async () => {
        let s: Socket;
        let initial: Buffer | null = null;
        if (method === "CONNECT") {
          const hp = parseHostPort(target, 443);
          if (!hp) return refuse("bad CONNECT target");
          const opened = await open(hp.host, hp.port, true);
          if (typeof opened === "string") {
            if (!closed && !refused) refuse(opened);
            return;
          }
          s = opened;
        } else {
          let url: URL;
          try {
            url = new URL(target);
          } catch {
            return refuse("only absolute-form proxy requests are accepted");
          }
          if (url.protocol !== "http:") return refuse("only http:// URLs without CONNECT");
          const opened = await open(url.hostname.replace(/^\[|\]$/g, ""), Number(url.port || 80), false);
          if (typeof opened === "string") {
            if (!closed && !refused) refuse(opened);
            return;
          }
          s = opened;
          const headers = lines.slice(1).filter((l) => !/^(proxy-[a-z-]+|connection|keep-alive):/i.test(l));
          initial = Buffer.concat([
            Buffer.from(`${method} ${url.pathname}${url.search} ${version}\r\n${[...headers, "Connection: close"].join("\r\n")}\r\n\r\n`, "latin1"),
            rest,
          ]);
        }
        if (closed || refused || client.destroyed || s.destroyed) {
          live.delete(s);
          s.destroy();
          return;
        }
        upstream = s;
        s.on("error", finish).on("close", () => {
          // The server answered and hung up: the client still has to receive what is queued for it, so end it instead of destroying
          // it. A client that never closes after that is dropped by the idle timer.
          if (closed) return;
          live.delete(s);
          upstream = null;
          touch();
          client.resume();
          client.end();
        });
        s.on("data", onUpstreamData);
        // Only a tunnel's server socket is half-open: pass the server's close on, the client may still be sending.
        if (method === "CONNECT") s.on("end", () => client.end());
        s.on("drain", () => {
          if (!closed && clientPaused) {
            clientPaused = false;
            client.resume();
          }
        });
        client.on("drain", () => {
          if (!closed) upstream?.resume();
        });
        client.on("data", onClientTunnelData);

        let blocked = false;
        if (method === "CONNECT") {
          client.write("HTTP/1.1 200 Connection established\r\n\r\n");
          if (rest.length > 0) {
            touch();
            if (!account(rest.length)) return;
            blocked = !s.write(rest);
          }
        } else if (initial) {
          touch();
          if (!account(initial.length)) return;
          blocked = !s.write(initial);
        }
        if (clientEnded && method === "CONNECT") s.end();
        if (!blocked && !closed) {
          clientPaused = false;
          client.resume();
        }
      })();
    };
    client.on("data", onData).on("end", finish);
  });
  server.maxConnections = maxConnections;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  return {
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of [...live]) socket.destroy();
      }),
  };
}
