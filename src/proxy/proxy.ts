// OpenCI 이그레스 프록시 본체. 프로토콜과 한도는 proxy/README.md 참고.
import { lookup } from "node:dns/promises";
import { isIPv4 } from "node:net";
import { isForbiddenAddress } from "./addr.ts";
import { TcpProbe } from "./tcp-progress.ts";
import { verifyProxyToken } from "./token.ts";

export const DEFAULT_ALLOWED_HOSTS: readonly string[] = [
  "pypi.org",
  "files.pythonhosted.org",
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "crates.io",
  "static.crates.io",
  "index.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "codeload.github.com",
  "static.rust-lang.org",
  "deb.debian.org",
  "security.debian.org",
  "archive.ubuntu.com",
  "security.ubuntu.com",
  "ports.ubuntu.com",
  "deb.nodesource.com",
];

// 평문 HTTP(80)는 apt/deb 미러에만 허용한다. 허용 목록에도 들어 있어야 한다.
export const DEFAULT_PLAIN_HTTP_HOSTS: readonly string[] = [
  "deb.debian.org",
  "security.debian.org",
  "archive.ubuntu.com",
  "security.ubuntu.com",
  "ports.ubuntu.com",
  "deb.nodesource.com",
];

export const DEFAULT_MAX_CONNECTIONS = 32;
export const DEFAULT_MAX_BYTES = 8 * 1024 ** 3;
export const DEFAULT_IDLE_MS = 60_000;
// setTimeout 지연의 최대값(2^31-1 ms). 넘으면 런타임이 1ms로 잘라 버린다.
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

const MAX_PREAMBLE_BYTES = 300;
const MAX_HEAD_BYTES = 16 * 1024;
const MAX_BUFFERED_BYTES = 64 * 1024;
// 전달이 끝난 뒤 클라이언트가 스스로 닫기를 기다리는 시간. 전달 중에는 적용하지 않는다.
const GRACEFUL_END_MS = 5_000;
const PROGRESS_POLL_MS = 1_000;

export type ProxyOptions = {
  secret: string;
  tls: { cert: string; key: string };
  hostname?: string;
  port?: number;
  allow?: readonly string[];
  plainHttp?: readonly string[];
  maxConnections?: number;
  maxBytes?: number;
  idleMs?: number;
  log?: (line: string) => void;
  // 아래 셋은 테스트용 주입점이다. 운영은 기본값(실제 DNS, 사설 주소 거부, 포트 그대로)을 쓴다.
  resolve?: (host: string) => Promise<string[]>;
  isForbidden?: (ip: string) => boolean;
  upstreamPort?: (port: number) => number;
  now?: () => number;
};

export type ProxyHandle = {
  port: number;
  stop: () => void;
};

type Verdict =
  | "ok"
  | "bad-preamble"
  | "bad-token"
  | "expired"
  | "limit-conns"
  | "limit-bytes"
  | "bad-request"
  | "deny-method"
  | "deny-host"
  | "deny-port"
  | "deny-addr"
  | "dns-fail"
  | "upstream-error"
  | "idle"
  | "truncated"
  | "io-error"
  | "shutdown";

type Ledger = { conns: number; bytes: number; expiresMs: number };

type Context = {
  secret: string;
  allow: readonly string[];
  plainHttp: readonly string[];
  maxConnections: number;
  maxBytes: number;
  idleMs: number;
  log: (line: string) => void;
  resolve: (host: string) => Promise<string[]>;
  isForbidden: (ip: string) => boolean;
  upstreamPort: (port: number) => number;
  now: () => number;
  ledgers: Map<string, Ledger>;
  sessions: Set<Session>;
};

// fd는 런타임에는 있지만 @types/bun에는 없다.
type Sock = Bun.Socket<Session> & { readonly fd?: number };

export function hostMatches(host: string, list: readonly string[]): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (!name || name.startsWith(".") || name.includes("..")) return false;
  return list.some((domain) => name === domain || name.endsWith(`.${domain}`));
}

async function defaultResolve(host: string): Promise<string[]> {
  return (await lookup(host, { all: true })).map((entry) => entry.address);
}

// 한쪽 소켓으로 나가는 바이트를 쌓아 두고, 막히면 원천 소켓을 멈춘다.
class Sink {
  private queue: Buffer[] = [];
  private ending = false;
  private probe: TcpProbe | null = null;
  private acked = 0;
  // 종료 알림을 뺀 본문이 끝나는 ACK 위치. 본문을 다 받고 먼저 닫은 클라이언트를 잘린 것으로 보지 않게 한다.
  private payloadEnd: number | null = null;

  constructor(
    private readonly socket: Sock,
    private readonly resumeSource: () => void,
  ) {}

  // 전부 바로 나갔으면 true. false면 호출자가 원천을 멈춰야 한다.
  write(chunk: Uint8Array): boolean {
    if (this.queue.length === 0) {
      const sent = this.socket.write(chunk);
      if (sent >= chunk.length) return true;
      this.queue.push(Buffer.from(chunk.subarray(Math.max(sent, 0))));
      return false;
    }
    this.queue.push(Buffer.from(chunk));
    return false;
  }

  flush(): void {
    while (this.queue.length > 0) {
      const head = this.queue[0]!;
      const sent = this.socket.write(head);
      if (sent < head.length) {
        this.queue[0] = head.subarray(Math.max(sent, 0));
        return;
      }
      this.queue.shift();
    }
    if (this.ending) this.endSocket();
    else this.resumeSource();
  }

  end(): void {
    if (this.ending) return;
    this.ending = true;
    if (this.queue.length === 0) this.endSocket();
  }

  private endSocket(): void {
    if (this.payloadEnd !== null) return;
    const now = this.probe?.read();
    this.payloadEnd = now ? now.acked + now.unacked : 0;
    this.socket.end();
  }

  track(): void {
    this.probe ??= TcpProbe.open(this.socket.fd ?? -1);
    this.progressed();
  }

  // 지난번 확인 뒤로 상대가 바이트를 더 받아 갔는지.
  progressed(): boolean {
    const now = this.probe?.read();
    if (!now || now.acked <= this.acked) return false;
    this.acked = now.acked;
    return true;
  }

  // 상대가 아직 받지 않은 바이트. 커널에 물을 수 없으면 우리 큐만 센다.
  pending(): number {
    const queued = this.queue.reduce((sum, chunk) => sum + chunk.length, 0);
    const now = this.probe?.read();
    if (!now) return queued;
    return queued + (this.payloadEnd === null ? now.unacked : Math.max(0, this.payloadEnd - now.acked));
  }

  // 보낸 것을 상대가 전부 받았다고 확인됐는지.
  delivered(): boolean {
    return this.payloadEnd !== null && this.probe !== null && this.pending() === 0;
  }

  // 런타임이 소켓을 닫은 뒤에도 커널이 남은 바이트를 보낼 수 있는지.
  stillSending(): boolean {
    return this.queue.length === 0 && this.payloadEnd !== null && this.probe?.read()?.open === true;
  }

  release(abort: boolean): void {
    this.probe?.close(abort);
    this.probe = null;
  }
}

type Target = { method: string; host: string; port: number; plainRequest?: string };

class Session {
  private buf: Buffer = Buffer.alloc(0);
  private state: "preamble" | "head" | "connecting" | "tunnel" | "discard" | "draining" | "closed" = "preamble";
  private upstream: Sock | null = null;
  private readonly clientSink: Sink;
  private upstreamSink: Sink | null = null;
  private ledger: Ledger | null = null;
  private run = "-";
  private host = "-";
  private port = 0;
  private method = "-";
  private bytesUp = 0;
  private bytesDown = 0;
  private verdict: Verdict = "ok";
  private readonly startedAt: number;
  private lastActivity: number;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private plainRequest: string | null = null;
  private clientGone = false;

  constructor(
    private readonly ctx: Context,
    private readonly client: Sock,
  ) {
    this.startedAt = this.lastActivity = Date.now();
    this.clientSink = new Sink(client, () => this.upstream?.resume());
    ctx.sessions.add(this);
    this.armIdle();
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    let ms = this.ctx.idleMs - (Date.now() - this.lastActivity);
    // 상대가 읽어 간 것은 이벤트로 오지 않으므로 연결이 열린 뒤에는 짧은 주기로 커널에 묻는다.
    if (this.state === "tunnel" || this.state === "discard" || this.state === "draining") {
      ms = Math.min(ms, this.ctx.idleMs / 4, PROGRESS_POLL_MS);
    }
    if (this.ledger) ms = Math.min(ms, this.ledger.expiresMs - this.ctx.now());
    // 타이머 상한을 넘는 지연은 잘라서 여러 번 기다린다. 한 번에 넘기면 런타임이 1ms로 잘라 폭주한다.
    const delay = Math.min(Math.max(ms, 1), MAX_TIMER_DELAY_MS);
    this.idleTimer = setTimeout(() => this.checkIdle(), delay);
  }

  private checkIdle(): void {
    // 조금씩만 읽는 클라이언트도 토큰(작업 시간 + 유예)보다 오래 연결을 잡지 못한다.
    if (this.ledger && this.ctx.now() >= this.ledger.expiresMs) return this.fail("expired");
    if (this.state === "draining") {
      if (this.clientSink.delivered()) return this.finishDelivered();
      if (this.clientGone && !this.clientSink.stillSending()) return this.onClientClosed();
    }
    // 두 방향을 모두 읽어 각각의 기준값을 갱신한다.
    const down = this.clientSink.progressed();
    const up = this.upstreamSink?.progressed() ?? false;
    if (down || up) this.lastActivity = Date.now();
    if (Date.now() - this.lastActivity >= this.ctx.idleMs) return this.closeIdle();
    this.armIdle();
  }

  // 새 일을 시작하지 않는 상태. draining은 남은 응답을 내보내는 중이다.
  private get isClosed(): boolean {
    return this.state === "closed" || this.state === "draining";
  }

  onClientData(data: Buffer): void {
    if (this.isClosed) return;
    this.lastActivity = Date.now();
    switch (this.state) {
      case "preamble":
      case "head":
        this.buf = Buffer.concat([this.buf, data]);
        return this.state === "preamble" ? this.readPreamble() : void this.readHead();
      case "connecting":
        this.buf = Buffer.concat([this.buf, data]);
        if (this.buf.length > MAX_BUFFERED_BYTES) this.fail("bad-request");
        return;
      case "tunnel":
        this.forwardUp(data);
        return;
      case "discard":
        return;
    }
  }

  onUpstreamData(data: Buffer): void {
    if (this.isClosed) return;
    this.lastActivity = Date.now();
    this.bytesDown += data.length;
    if (!this.account(data.length)) return;
    if (!this.clientSink.write(data)) this.upstream?.pause();
  }

  private forwardUp(data: Buffer): void {
    this.bytesUp += data.length;
    if (!this.account(data.length)) return;
    if (!this.upstreamSink!.write(data)) this.client.pause();
  }

  private account(n: number): boolean {
    const ledger = this.ledger!;
    ledger.bytes += n;
    if (ledger.bytes > this.ctx.maxBytes) {
      this.fail("limit-bytes");
      return false;
    }
    return true;
  }

  private readPreamble(): void {
    const end = this.buf.indexOf(10);
    if (end < 0) {
      if (this.buf.length > MAX_PREAMBLE_BYTES) this.fail("bad-preamble");
      return;
    }
    if (end > MAX_PREAMBLE_BYTES) return this.fail("bad-preamble");
    const line = this.buf.subarray(0, end).toString("latin1");
    this.buf = this.buf.subarray(end + 1);
    if (!line.startsWith("OPENCI1 ")) return this.fail("bad-preamble");
    const verdict = verifyProxyToken(this.ctx.secret, line.slice(8), this.ctx.now());
    if (!verdict.ok) return this.fail(verdict.reason === "expired" ? "expired" : "bad-token");
    this.run = verdict.runId.slice(0, 8);

    let ledger = this.ctx.ledgers.get(verdict.runId);
    if (!ledger) {
      this.sweepLedgers();
      ledger = { conns: 0, bytes: 0, expiresMs: verdict.expiresMs };
      this.ctx.ledgers.set(verdict.runId, ledger);
    }
    ledger.expiresMs = Math.max(ledger.expiresMs, verdict.expiresMs);
    if (ledger.bytes >= this.ctx.maxBytes) return this.fail("limit-bytes");
    if (ledger.conns >= this.ctx.maxConnections) return this.fail("limit-conns");
    ledger.conns++;
    this.ledger = ledger;
    this.armIdle();
    this.state = "head";
    void this.readHead();
  }

  private sweepLedgers(): void {
    const now = this.ctx.now();
    for (const [id, ledger] of this.ctx.ledgers) {
      if (ledger.conns === 0 && ledger.expiresMs <= now) this.ctx.ledgers.delete(id);
    }
  }

  private async readHead(): Promise<void> {
    const end = this.buf.indexOf("\r\n\r\n");
    if (end < 0) {
      if (this.buf.length > MAX_HEAD_BYTES) this.reply(400, "Bad Request", "bad-request");
      return;
    }
    if (end > MAX_HEAD_BYTES) return this.reply(400, "Bad Request", "bad-request");
    const head = this.buf.subarray(0, end).toString("latin1");
    this.buf = this.buf.subarray(end + 4);
    this.state = "connecting";

    const target = this.parseHead(head);
    if (!target) return;
    this.method = target.method;
    this.host = target.host;
    this.port = target.port;
    this.plainRequest = target.plainRequest ?? null;

    let addresses: string[];
    try {
      addresses = await this.ctx.resolve(target.host);
    } catch {
      return this.reply(502, "Bad Gateway", "dns-fail");
    }
    if (this.isClosed) return;
    if (addresses.length === 0) return this.reply(502, "Bad Gateway", "dns-fail");
    if (addresses.some((ip) => this.ctx.isForbidden(ip))) return this.reply(403, "Forbidden", "deny-addr");

    // 검사를 통과한 IP로만 연결한다. 이름으로 다시 접속하지 않으므로 DNS 재바인딩이 통하지 않는다.
    const ip = addresses.find((address) => isIPv4(address)) ?? addresses[0]!;
    const session = this;
    try {
      await Bun.connect<Session>({
        hostname: ip,
        port: this.ctx.upstreamPort(target.port),
        data: this,
        socket: {
          open(socket) {
            session.onUpstreamOpen(socket);
          },
          data(_socket, data) {
            session.onUpstreamData(data);
          },
          drain(_socket) {
            session.upstreamSink?.flush();
          },
          close() {
            session.onUpstreamClosed();
          },
          end() {
            session.onUpstreamClosed();
          },
          error() {
            session.onUpstreamClosed();
          },
          connectError() {
            session.reply(502, "Bad Gateway", "upstream-error");
          },
        },
      });
    } catch {
      this.reply(502, "Bad Gateway", "upstream-error");
    }
  }

  // 요청 머리를 검증한다. 거부하면 응답을 보내고 null.
  private parseHead(head: string): Target | null {
    const lines = head.split("\r\n");
    if (lines.some((line) => /[\x00-\x08\x0a-\x1f\x7f]/.test(line))) return this.badRequest();
    const request = /^([A-Z]+) (\S+) HTTP\/1\.[01]$/.exec(lines[0]!);
    if (!request) return this.badRequest();
    const [, method, rawTarget] = request as unknown as [string, string, string];

    const headers: [string, string][] = [];
    for (const line of lines.slice(1)) {
      const header = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*(.*?)[ \t]*$/.exec(line);
      if (!header) return this.badRequest();
      headers.push([header[1]!, header[2]!]);
    }

    if (method === "CONNECT") {
      const authority = /^([A-Za-z0-9.-]+):(\d{1,5})$/.exec(rawTarget);
      if (!authority) return this.badRequest();
      const host = authority[1]!.toLowerCase();
      const port = Number(authority[2]);
      this.method = method;
      this.host = host;
      this.port = port;
      if (!hostMatches(host, this.ctx.allow)) return this.deny("deny-host");
      if (port !== 443) return this.deny("deny-port");
      return { method, host, port };
    }

    if ((method === "GET" || method === "HEAD") && /^http:\/\//i.test(rawTarget)) {
      let url: URL;
      try {
        url = new URL(rawTarget);
      } catch {
        return this.badRequest();
      }
      if (url.username || url.password) return this.badRequest();
      this.method = method;
      this.host = url.hostname;
      this.port = url.port === "" ? 80 : Number(url.port);
      if (!hostMatches(url.hostname, this.ctx.allow) || !hostMatches(url.hostname, this.ctx.plainHttp)) {
        return this.deny("deny-host");
      }
      if (this.port !== 80) return this.deny("deny-port");
      const hasBody = headers.some(
        ([name, value]) =>
          name.toLowerCase() === "transfer-encoding" || (name.toLowerCase() === "content-length" && value !== "0"),
      );
      if (hasBody) return this.badRequest();
      const forwarded = headers
        .filter(([name]) => !/^(host|connection|keep-alive|upgrade|te|trailer|content-length|proxy-.*)$/i.test(name))
        .map(([name, value]) => `${name}: ${value}\r\n`)
        .join("");
      const plainRequest = `${method} ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\n${forwarded}Connection: close\r\n\r\n`;
      return { method, host: url.hostname, port: 80, plainRequest };
    }

    this.method = method;
    this.reply(405, "Method Not Allowed", "deny-method");
    return null;
  }

  private badRequest(): null {
    this.reply(400, "Bad Request", "bad-request");
    return null;
  }

  private deny(verdict: Verdict): null {
    this.reply(403, "Forbidden", verdict);
    return null;
  }

  private onUpstreamOpen(socket: Sock): void {
    if (this.isClosed) {
      socket.terminate();
      return;
    }
    this.upstream = socket;
    this.clientSink.track();
    this.upstreamSink = new Sink(socket, () => this.client.resume());
    this.upstreamSink.track();
    if (this.plainRequest !== null) {
      this.state = "discard";
      this.armIdle();
      this.buf = Buffer.alloc(0);
      const requestBytes = Buffer.from(this.plainRequest, "latin1");
      this.bytesUp += requestBytes.length;
      if (!this.account(requestBytes.length)) return;
      this.upstreamSink.write(requestBytes);
      return;
    }
    this.state = "tunnel";
    this.armIdle();
    this.clientSink.write(Buffer.from("HTTP/1.1 200 Connection Established\r\n\r\n"));
    const early = this.buf;
    this.buf = Buffer.alloc(0);
    if (early.length > 0) this.forwardUp(early);
  }

  onUpstreamClosed(): void {
    if (this.isClosed) return;
    if (this.state === "connecting") return this.reply(502, "Bad Gateway", "upstream-error");
    this.close(true);
  }

  // 응답을 한 번 보내고 닫는다. 이미 닫혔거나 터널이 열린 뒤에는 응답 없이 닫는다.
  reply(status: number, reason: string, verdict: Verdict): void {
    if (this.isClosed) return;
    this.verdict = verdict;
    if (this.state === "connecting" || this.state === "head") {
      this.clientSink.write(
        Buffer.from(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`),
      );
      this.close(true);
    } else {
      this.close(false);
    }
  }

  fail(verdict: Verdict): void {
    if (this.state === "closed") return;
    // 거부 응답을 내보내던 중이면 원래 거부 사유를 남긴다.
    if (this.verdict === "ok") this.verdict = verdict;
    this.close(false);
  }

  // 보내는 쪽만 닫은 클라이언트는 남은 응답을 계속 읽을 수 있다. 배출 중이면 소켓이 닫힐 때까지 기다린다.
  onClientEnd(): void {
    if (this.state !== "draining") this.onClientClosed();
  }

  onClientClosed(): void {
    if (this.state === "draining" && this.clientSink.stillSending() && !this.clientSink.delivered()) {
      this.clientGone = true;
      return;
    }
    if (this.state !== "closed" && this.verdict === "ok" && this.clientSink.pending() > 0) this.verdict = "truncated";
    this.close(false);
  }

  onError(): void {
    this.fail("io-error");
  }

  flushClient(): void {
    this.clientSink.flush();
  }

  flushUpstream(): void {
    this.upstreamSink?.flush();
  }

  // graceful이면 클라이언트가 남은 바이트를 다 받을 때까지 기다린 뒤 닫고, 아니면 바로 끊는다.
  // 기다리는 동안에도 연결 자리를 차지하며 유휴 시간과 토큰 만료가 그대로 적용된다.
  private close(graceful: boolean): void {
    if (this.state === "closed") return;
    if (!graceful) {
      this.finish();
      this.client.terminate();
      this.clientSink.release(true);
      return;
    }
    this.state = "draining";
    this.dropUpstream();
    this.clientSink.track();
    this.client.resume();
    this.clientSink.end();
    if (this.clientSink.delivered()) this.finishDelivered();
    else this.armIdle();
  }

  private dropUpstream(): void {
    this.upstream?.terminate();
    this.upstreamSink?.release(true);
  }

  // 상대 커널이 전부 받았어도 상대 프로그램은 아직 읽는 중일 수 있다. 이때 바로 끊으면(RST) 읽지 않은 바이트가 사라지므로
  // 보낼 것이 남지 않은 터널은 양쪽에 종료를 알리고 닫는다.
  private closeIdle(): void {
    const { upstream, upstreamSink } = this;
    const open = this.state === "tunnel" || this.state === "discard";
    if (!open || !upstream || !upstreamSink || this.clientSink.pending() > 0 || upstreamSink.pending() > 0) {
      return this.fail("idle");
    }
    this.verdict = "idle";
    this.upstream = this.upstreamSink = null;
    // end()가 종료 콜백을 바로 부를 수 있으므로 세션을 먼저 닫힌 상태로 만든다.
    this.finishDelivered();
    this.clientSink.end();
    upstreamSink.end();
    upstreamSink.release(false);
    setTimeout(() => upstream.terminate(), GRACEFUL_END_MS).unref();
  }

  private finishDelivered(): void {
    if (this.state === "closed") return;
    this.finish();
    this.clientSink.release(false);
    setTimeout(() => this.client.terminate(), GRACEFUL_END_MS).unref();
  }

  private finish(): void {
    this.state = "closed";
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.ctx.sessions.delete(this);
    if (this.ledger) this.ledger.conns--;
    this.dropUpstream();
    this.ctx.log(
      JSON.stringify({
        at: new Date(this.startedAt).toISOString(),
        run: this.run,
        host: this.host,
        port: this.port,
        method: this.method,
        bytesUp: this.bytesUp,
        bytesDown: this.bytesDown,
        ms: Date.now() - this.startedAt,
        verdict: this.verdict,
      }),
    );
  }

  terminate(): void {
    this.fail("shutdown");
  }
}

export function startProxy(options: ProxyOptions): ProxyHandle {
  const ctx: Context = {
    secret: options.secret,
    allow: options.allow ?? DEFAULT_ALLOWED_HOSTS,
    plainHttp: options.plainHttp ?? DEFAULT_PLAIN_HTTP_HOSTS,
    maxConnections: options.maxConnections ?? DEFAULT_MAX_CONNECTIONS,
    maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
    idleMs: options.idleMs ?? DEFAULT_IDLE_MS,
    log: options.log ?? ((line) => console.log(line)),
    resolve: options.resolve ?? defaultResolve,
    isForbidden: options.isForbidden ?? isForbiddenAddress,
    upstreamPort: options.upstreamPort ?? ((port) => port),
    now: options.now ?? Date.now,
    ledgers: new Map(),
    sessions: new Set(),
  };

  const listener = Bun.listen<Session>({
    hostname: options.hostname ?? "0.0.0.0",
    port: options.port ?? 8443,
    tls: { cert: Bun.file(options.tls.cert), key: Bun.file(options.tls.key) },
    socket: {
      open(socket) {
        socket.data = new Session(ctx, socket);
      },
      data(socket, data) {
        socket.data?.onClientData(data);
      },
      drain(socket) {
        socket.data?.flushClient();
      },
      close(socket) {
        socket.data?.onClientClosed();
      },
      end(socket) {
        socket.data?.onClientEnd();
      },
      error(socket) {
        socket.data?.onError();
      },
    },
  });

  return {
    port: listener.port,
    stop() {
      for (const session of [...ctx.sessions]) session.terminate();
      listener.stop(true);
    },
  };
}
