import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect } from "node:tls";
import { loadProxyOptions } from "./config.ts";
import {
  DEFAULT_ALLOWED_HOSTS,
  DEFAULT_PLAIN_HTTP_HOSTS,
  MAX_TIMER_DELAY_MS,
  hostMatches,
  startProxy,
  type ProxyHandle,
  type ProxyOptions,
} from "./proxy.ts";
import { mintProxyToken } from "./token.ts";

const SECRET = "t".repeat(40);
const RUN_ID = "3f2b8c1e-5a7d-4e90-9b1c-0d4e6f7a8b9c";
const hasOpenssl = Bun.which("openssl") !== null;
if (!hasOpenssl) console.warn("openssl CLI가 없어 프록시 통합 테스트를 건너뜁니다.");

type LogLine = { at: string; run: string; host: string; port: number; method: string; bytesUp: number; bytesDown: number; ms: number; verdict: string };

class LogSink {
  readonly lines: LogLine[] = [];
  private waiters: { pred: (line: LogLine) => boolean; resolve: (line: LogLine) => void }[] = [];
  readonly raw: string[] = [];

  push = (raw: string): void => {
    this.raw.push(raw);
    const line = JSON.parse(raw) as LogLine;
    this.lines.push(line);
    this.waiters = this.waiters.filter((waiter) => {
      if (!waiter.pred(line)) return true;
      waiter.resolve(line);
      return false;
    });
  };

  next(pred: (line: LogLine) => boolean): Promise<LogLine> {
    const seen = this.lines.find(pred);
    if (seen) return Promise.resolve(seen);
    return new Promise((resolve) => this.waiters.push({ pred, resolve }));
  }
}

// 소켓 write는 일부만 쓰고 돌아올 수 있으므로 남은 바이트를 drain에서 이어 보낸다.
class Outbox {
  private queue: Buffer[] = [];

  constructor(private readonly socket: { write(data: Uint8Array): number }) {}

  send(data: string | Uint8Array): void {
    this.queue.push(Buffer.from(data));
    this.flush();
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
  }
}

type Client = {
  send: (data: string | Uint8Array) => void;
  until: (pred: (text: string) => boolean) => Promise<string>;
  text: () => string;
  closed: Promise<void>;
  end: () => void;
};

let dir = "";
let certPem = "";
let certPath = "";
let keyPath = "";

beforeAll(() => {
  if (!hasOpenssl) return;
  dir = mkdtempSync(join(tmpdir(), "openci-proxy-test-"));
  certPath = join(dir, "cert.pem");
  keyPath = join(dir, "key.pem");
  const result = Bun.spawnSync([
    "openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
    "-keyout", keyPath, "-out", certPath, "-days", "1", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=IP:127.0.0.1",
  ]);
  if (result.exitCode !== 0) throw new Error(`openssl failed: ${result.stderr.toString()}`);
  certPem = readFileSync(certPath, "utf8");
});

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const mainPath = join(import.meta.dir, "main.ts");
const mainEnv: Record<string, string> = {};
for (const [name, value] of Object.entries(process.env)) {
  if (value !== undefined && !name.startsWith("OPENCI_PROXY_")) mainEnv[name] = value;
}

function runMain(env: Record<string, string>) {
  return Bun.spawnSync(["bun", mainPath], {
    env: { ...mainEnv, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
}

// 접속마다 "echo:" + 받은 바이트를 돌려주는 TCP 업스트림.
function startEchoUpstream() {
  const state = { accepted: 0 };
  const listener = Bun.listen<Outbox>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        state.accepted++;
        socket.data = new Outbox(socket);
      },
      data(socket, data) {
        socket.data.send(Buffer.concat([Buffer.from("echo:"), data]));
      },
      drain(socket) {
        socket.data.flush();
      },
    },
  });
  cleanups.push(() => listener.stop(true));
  return { port: listener.port, state };
}

function startHttpUpstream() {
  const seen: { path: string; headers: Headers }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      seen.push({ path: url.pathname + url.search, headers: request.headers });
      return new Response("mirror-body", { headers: { Connection: "close" } });
    },
  });
  cleanups.push(() => void server.stop(true));
  return { port: server.port as number, seen };
}

type Harness = { proxy: ProxyHandle; logs: LogSink };

function startTestProxy(overrides: Partial<ProxyOptions> & { echoPort?: number; httpPort?: number } = {}): Harness {
  const logs = new LogSink();
  const { echoPort, httpPort, ...rest } = overrides;
  const proxy = startProxy({
    secret: SECRET,
    tls: { cert: certPath, key: keyPath },
    hostname: "127.0.0.1",
    port: 0,
    log: logs.push,
    resolve: async () => ["127.0.0.1"],
    isForbidden: () => false,
    upstreamPort: (port) => (port === 443 ? (echoPort ?? port) : port === 80 ? (httpPort ?? port) : port),
    ...rest,
  });
  cleanups.push(() => proxy.stop());
  return { proxy, logs };
}

async function dial(port: number): Promise<Client> {
  let received = Buffer.alloc(0);
  let waiters: { pred: (text: string) => boolean; resolve: (text: string) => void }[] = [];
  let markClosed!: () => void;
  const closed = new Promise<void>((resolve) => (markClosed = resolve));
  let handshaken!: () => void;
  const ready = new Promise<void>((resolve) => (handshaken = resolve));
  const settle = () => {
    const text = received.toString("latin1");
    waiters = waiters.filter((waiter) => {
      if (!waiter.pred(text)) return true;
      waiter.resolve(text);
      return false;
    });
  };
  let outbox!: Outbox;
  const socket = await Bun.connect({
    hostname: "127.0.0.1",
    port,
    tls: { ca: certPem },
    socket: {
      drain() {
        outbox.flush();
      },
      handshake() {
        handshaken();
      },
      data(_socket, data) {
        received = Buffer.concat([received, data]);
        settle();
      },
      close() {
        markClosed();
      },
      error() {
        markClosed();
      },
    },
  });
  cleanups.push(() => socket.terminate());
  await ready;
  outbox = new Outbox(socket);
  return {
    send: (data) => outbox.send(data),
    until: (pred) => {
      const text = received.toString("latin1");
      if (pred(text)) return Promise.resolve(text);
      return new Promise((resolve) => waiters.push({ pred, resolve }));
    },
    text: () => received.toString("latin1"),
    closed,
    end: () => socket.end(),
  };
}

const token = () => mintProxyToken(SECRET, RUN_ID, 60_000);
const preamble = (value: string = token()) => `OPENCI1 ${value}\n`;
const connectRequest = (hostPort: string) => `CONNECT ${hostPort} HTTP/1.1\r\nHost: ${hostPort}\r\n\r\n`;
const ESTABLISHED = "HTTP/1.1 200 Connection Established\r\n\r\n";

async function openTunnel(port: number, hostPort = "registry.npmjs.org:443"): Promise<Client> {
  const client = await dial(port);
  client.send(preamble() + connectRequest(hostPort));
  await client.until((text) => text.includes(ESTABLISHED));
  return client;
}

// 접속하면 payload를 통째로 보내는 업스트림. closes면 보낸 뒤 닫는다.
// closed는 프록시가 응답을 전부 받고 업스트림 연결을 정리했을 때 풀린다.
async function startBulkUpstream(size: number, closes: boolean, closeDelayMs = 0): Promise<{ port: number; closed: Promise<void> }> {
  let markClosed!: () => void;
  const closed = new Promise<void>((resolve) => (markClosed = resolve));
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.on("close", () => markClosed());
    socket.once("data", () => {
      socket.write(Buffer.alloc(size, 97));
      if (closes) setTimeout(() => socket.end(), closeDelayMs);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => void server.close());
  return { port: (server.address() as AddressInfo).port, closed };
}

// 초당 rate 바이트로만 읽는 클라이언트. rate가 0이면 터널이 열린 뒤 읽지 않는다.
function slowClient(port: number, rate: number, proxyToken: string = token()) {
  const state = { received: 0, error: "" };
  // allowHalfOpen은 런타임에는 있지만 ConnectionOptions 타입에는 없다.
  const options = { host: "127.0.0.1", port, ca: certPem, allowHalfOpen: true };
  const socket = tlsConnect(options);
  socket.on("end", () => socket.end());
  cleanups.push(() => socket.destroy());
  const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
  socket.on("error", (error: NodeJS.ErrnoException) => (state.error = error.code ?? String(error)));
  socket.once("secureConnect", () => socket.write(preamble(proxyToken) + connectRequest("registry.npmjs.org:443")));
  let established = false;
  socket.on("data", (data: Buffer) => {
    if (!established) {
      established = true;
      socket.write("go");
      state.received -= ESTABLISHED.length;
    }
    state.received += data.length;
    socket.pause();
    if (rate > 0) setTimeout(() => socket.resume(), (data.length / rate) * 1000);
  });
  return { state, closed, destroy: () => socket.destroy(), end: () => socket.end(), resume: () => void ((rate = Infinity), socket.resume()) };
}

describe("허용 목록", () => {
  test("정확한 호스트와 하위 도메인만 맞고 접미사 위장은 거부한다", () => {
    expect(hostMatches("registry.npmjs.org", DEFAULT_ALLOWED_HOSTS)).toBe(true);
    expect(hostMatches("Registry.NPMJS.org.", DEFAULT_ALLOWED_HOSTS)).toBe(true);
    expect(hostMatches("mirror.pypi.org", DEFAULT_ALLOWED_HOSTS)).toBe(true);
    expect(hostMatches("evilpypi.org", DEFAULT_ALLOWED_HOSTS)).toBe(false);
    expect(hostMatches("pypi.org.evil.com", DEFAULT_ALLOWED_HOSTS)).toBe(false);
    expect(hostMatches("127.0.0.1", DEFAULT_ALLOWED_HOSTS)).toBe(false);
    for (const malformed of [".pypi.org", "evil..pypi.org", "pypi.org..", "."]) {
      expect(hostMatches(malformed, DEFAULT_ALLOWED_HOSTS), malformed).toBe(false);
    }
  });
});

describe("설정", () => {
  test("비밀값 파일이 없거나 32바이트 미만이면 시작을 거부한다", () => {
    const base = { OPENCI_PROXY_TLS_CERT: "/c", OPENCI_PROXY_TLS_KEY: "/k" };
    expect(() => loadProxyOptions({})).toThrow(/OPENCI_PROXY_SECRET_FILE/);
    const dirForSecret = mkdtempSync(join(tmpdir(), "openci-proxy-secret-"));
    cleanups.push(() => rmSync(dirForSecret, { recursive: true, force: true }));
    const short = join(dirForSecret, "short");
    writeFileSync(short, "x".repeat(31) + "\n");
    expect(() => loadProxyOptions({ ...base, OPENCI_PROXY_SECRET_FILE: short })).toThrow(/at least 32/);
    expect(() => loadProxyOptions({ ...base, OPENCI_PROXY_SECRET_FILE: join(dirForSecret, "none") })).toThrow();
    const good = join(dirForSecret, "good");
    writeFileSync(good, "y".repeat(32) + "\n");
    const options = loadProxyOptions({ ...base, OPENCI_PROXY_SECRET_FILE: good, OPENCI_PROXY_ALLOW: "a.test, B.test", OPENCI_PROXY_PORT: "9443" });
    expect(options.secret).toBe("y".repeat(32));
    expect(options.allow).toEqual(["a.test", "b.test"]);
    expect(options.port).toBe(9443);
    expect(options.maxConnections).toBe(32);
    expect(options.maxBytes).toBe(8 * 1024 ** 3);
    expect(options.idleMs).toBe(60_000);
  });

  test("유휴 시간 상한을 넘는 설정은 거부하고 최대값은 허용한다", () => {
    const dirForSecret = mkdtempSync(join(tmpdir(), "openci-proxy-secret-"));
    cleanups.push(() => rmSync(dirForSecret, { recursive: true, force: true }));
    const good = join(dirForSecret, "good");
    writeFileSync(good, "y".repeat(32) + "\n");
    const base = {
      OPENCI_PROXY_TLS_CERT: "/c",
      OPENCI_PROXY_TLS_KEY: "/k",
      OPENCI_PROXY_SECRET_FILE: good,
    };
    for (const bad of ["2147484", "10000000", "9007199254740991"]) {
      expect(() => loadProxyOptions({ ...base, OPENCI_PROXY_IDLE_SEC: bad }), bad).toThrow(/OPENCI_PROXY_IDLE_SEC/);
    }
    expect(loadProxyOptions({ ...base, OPENCI_PROXY_IDLE_SEC: "2147483" }).idleMs).toBe(2_147_483_000);
    expect(loadProxyOptions({ ...base, OPENCI_PROXY_IDLE_SEC: "1" }).idleMs).toBe(1_000);
  });

  test("매칭할 수 없는 허용 호스트 설정은 거부하고 유효한 설정은 정상 매칭된다", () => {
    const dirForSecret = mkdtempSync(join(tmpdir(), "openci-proxy-secret-"));
    cleanups.push(() => rmSync(dirForSecret, { recursive: true, force: true }));
    const good = join(dirForSecret, "good");
    writeFileSync(good, "y".repeat(32) + "\n");
    const base = {
      OPENCI_PROXY_TLS_CERT: "/c",
      OPENCI_PROXY_TLS_KEY: "/k",
      OPENCI_PROXY_SECRET_FILE: good,
    };
    for (const malformed of ["pypi.org.", ".pypi.org", "a..b", ".", ",", ",,", " , , "]) {
      expect(() => loadProxyOptions({ ...base, OPENCI_PROXY_ALLOW: malformed }), malformed).toThrow(
        /OPENCI_PROXY_ALLOW has an invalid host/,
      );
      expect(() => loadProxyOptions({ ...base, OPENCI_PROXY_ALLOW_HTTP: malformed }), malformed).toThrow(
        /OPENCI_PROXY_ALLOW_HTTP has an invalid host/,
      );
    }
    const options = loadProxyOptions({ ...base, OPENCI_PROXY_ALLOW: "a.test, B.test, pypi.org" });
    const allow = options.allow!;
    expect(allow).toEqual(["a.test", "b.test", "pypi.org"]);
    for (const entry of allow) {
      expect(hostMatches(entry, allow), entry).toBe(true);
    }
    expect(hostMatches("pypi.org.", allow)).toBe(true);
    const fallback = loadProxyOptions({ ...base, OPENCI_PROXY_ALLOW: "   ", OPENCI_PROXY_ALLOW_HTTP: "" });
    expect(fallback.allow).toEqual(DEFAULT_ALLOWED_HOSTS);
    expect(fallback.plainHttp).toEqual(DEFAULT_PLAIN_HTTP_HOSTS);
  });

  test("TLS 인증서·키 파일이 없으면 main은 openci-proxy: 오류를 남기고 1로 종료한다", () => {
    const dirForSecret = mkdtempSync(join(tmpdir(), "openci-proxy-secret-"));
    cleanups.push(() => rmSync(dirForSecret, { recursive: true, force: true }));
    const secret = join(dirForSecret, "good");
    writeFileSync(secret, "y".repeat(32) + "\n");
    const result = runMain({
      OPENCI_PROXY_SECRET_FILE: secret,
      OPENCI_PROXY_TLS_CERT: join(dirForSecret, "missing.crt"),
      OPENCI_PROXY_TLS_KEY: join(dirForSecret, "missing.key"),
      OPENCI_PROXY_HOST: "127.0.0.1",
      OPENCI_PROXY_PORT: "19443",
    });
    const stderr = result.stderr.toString();
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("");
    expect(stderr).toContain("openci-proxy: ENOENT");
    expect(stderr).not.toContain("at startProxy");
    expect(stderr).not.toContain("Bun v");
  });
});

describe.skipIf(!hasOpenssl)("프록시", () => {
  test("키 파일만 없어도 main은 openci-proxy: 오류를 남기고 1로 종료한다", () => {
    const dirForSecret = mkdtempSync(join(tmpdir(), "openci-proxy-secret-"));
    cleanups.push(() => rmSync(dirForSecret, { recursive: true, force: true }));
    const secret = join(dirForSecret, "good");
    writeFileSync(secret, "y".repeat(32) + "\n");
    const result = runMain({
      OPENCI_PROXY_SECRET_FILE: secret,
      OPENCI_PROXY_TLS_CERT: certPath,
      OPENCI_PROXY_TLS_KEY: join(dirForSecret, "missing.key"),
      OPENCI_PROXY_HOST: "127.0.0.1",
      OPENCI_PROXY_PORT: "19444",
    });
    const stderr = result.stderr.toString();
    expect(result.exitCode).toBe(1);
    expect(stderr).toContain("openci-proxy: ENOENT");
    expect(stderr).not.toContain("at startProxy");
  });

  test("유효한 TLS 경로면 main은 listening 줄을 남기고 정상 시작한다", async () => {
    const dirForSecret = mkdtempSync(join(tmpdir(), "openci-proxy-secret-"));
    cleanups.push(() => rmSync(dirForSecret, { recursive: true, force: true }));
    const secret = join(dirForSecret, "good");
    writeFileSync(secret, "y".repeat(32) + "\n");
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
    const port = probe.port as number;
    await probe.stop(true);
    const child = Bun.spawn(["bun", mainPath], {
      env: {
        ...mainEnv,
        OPENCI_PROXY_SECRET_FILE: secret,
        OPENCI_PROXY_TLS_CERT: certPath,
        OPENCI_PROXY_TLS_KEY: keyPath,
        OPENCI_PROXY_HOST: "127.0.0.1",
        OPENCI_PROXY_PORT: String(port),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    cleanups.push(() => child.kill());
    const reader = child.stderr.getReader();
    const decoder = new TextDecoder();
    let stderr = "";
    while (!stderr.includes("openci-proxy: listening on")) {
      const { value, done } = await reader.read();
      if (done) break;
      stderr += decoder.decode(value);
    }
    child.kill();
    await child.exited;
    expect(stderr).toContain(`openci-proxy: listening on 127.0.0.1:${port}`);
  });
  test("접속 서두가 틀리면 응답 없이 끊는다", async () => {
    const { proxy, logs } = startTestProxy();
    const garbage = await dial(proxy.port);
    garbage.send("GET / HTTP/1.1\r\n\r\n");
    await garbage.closed;
    expect(garbage.text()).toBe("");
    await logs.next((line) => line.verdict === "bad-preamble");

    const oversized = await dial(proxy.port);
    oversized.send("OPENCI1 " + "a".repeat(400));
    await oversized.closed;
    expect(logs.lines.filter((line) => line.verdict === "bad-preamble")).toHaveLength(2);
  });

  test("HMAC이 틀리거나 만료된 토큰은 끊고 로그에 토큰을 남기지 않는다", async () => {
    const { proxy, logs } = startTestProxy();
    const valid = token();
    const forged = valid.slice(0, -1) + (valid.endsWith("0") ? "1" : "0");
    const expired = mintProxyToken(SECRET, RUN_ID, 1, Date.now() - 10_000);
    const wrongSecret = mintProxyToken("z".repeat(40), RUN_ID, 60_000);
    for (const bad of [forged, expired, wrongSecret]) {
      const client = await dial(proxy.port);
      client.send(preamble(bad) + connectRequest("registry.npmjs.org:443"));
      await client.closed;
      expect(client.text()).toBe("");
    }
    await logs.next((line) => line.verdict === "expired");
    expect(logs.lines.map((line) => line.verdict).sort()).toEqual(["bad-token", "bad-token", "expired"]);
    for (const secretish of [valid, forged, expired, wrongSecret, valid.split(".")[2]!]) {
      expect(logs.raw.join("\n")).not.toContain(secretish);
    }
  });

  test("허용 호스트 CONNECT는 200 이후 양방향으로 바이트를 전달하고 연결당 로그 한 줄을 남긴다", async () => {
    const upstream = startEchoUpstream();
    const { proxy, logs } = startTestProxy({ echoPort: upstream.port });
    const client = await openTunnel(proxy.port);
    client.send("ping");
    await client.until((text) => text.endsWith("echo:ping"));
    client.end();
    const line = await logs.next((entry) => entry.host === "registry.npmjs.org");
    expect(upstream.state.accepted).toBe(1);
    expect(line).toMatchObject({ run: RUN_ID.slice(0, 8), host: "registry.npmjs.org", port: 443, method: "CONNECT", bytesUp: 4, bytesDown: 9, verdict: "ok" });
    expect(Number.isNaN(Date.parse(line.at))).toBe(false);
    expect(line.ms).toBeGreaterThanOrEqual(0);
    expect(Object.keys(line).sort()).toEqual(["at", "bytesDown", "bytesUp", "host", "method", "ms", "port", "run", "verdict"]);
  });

  test("프록시를 멈추면 살아 있는 터널 세션은 shutdown verdict로 기록된다", async () => {
    const upstream = startEchoUpstream();
    const { proxy, logs } = startTestProxy({ echoPort: upstream.port });
    const client = await openTunnel(proxy.port);
    client.send("ping");
    await client.until((text) => text.endsWith("echo:ping"));
    proxy.stop();
    const line = await logs.next((entry) => entry.host === "registry.npmjs.org");
    expect(line).toMatchObject({ run: RUN_ID.slice(0, 8), host: "registry.npmjs.org", port: 443, method: "CONNECT", verdict: "shutdown" });
    await client.closed;
  });

  test("수 MiB도 유실 없이 양방향으로 전달한다", async () => {
    const upstream = startEchoUpstream();
    const { proxy } = startTestProxy({ echoPort: upstream.port });
    const client = await openTunnel(proxy.port);
    const payload = "0123456789abcdef".repeat(256 * 1024);
    client.send(payload);
    const text = await client.until((received) => received.length >= ESTABLISHED.length + 5 + payload.length);
    expect(text.slice(ESTABLISHED.length + 5).replace(/echo:/g, "")).toBe(payload);
  });

  test("서두 직후 같은 패킷으로 온 바이트도 터널로 전달한다", async () => {
    const upstream = startEchoUpstream();
    const { proxy } = startTestProxy({ echoPort: upstream.port });
    const client = await dial(proxy.port);
    client.send(preamble() + connectRequest("registry.npmjs.org:443") + "hello");
    await client.until((text) => text.endsWith("echo:hello"));
  });

  test("허용 목록 밖 호스트는 403이고 업스트림에 접속하지 않는다", async () => {
    const upstream = startEchoUpstream();
    const { proxy, logs } = startTestProxy({ echoPort: upstream.port });
    const client = await dial(proxy.port);
    client.send(preamble() + connectRequest("example.com:443"));
    await client.closed;
    expect(client.text()).toStartWith("HTTP/1.1 403 Forbidden");
    expect((await logs.next((line) => line.verdict === "deny-host")).host).toBe("example.com");
    expect(upstream.state.accepted).toBe(0);
  });

  test("443이 아닌 포트는 허용 호스트여도 403이다", async () => {
    const upstream = startEchoUpstream();
    const { proxy, logs } = startTestProxy({ echoPort: upstream.port });
    const client = await dial(proxy.port);
    client.send(preamble() + connectRequest("registry.npmjs.org:22"));
    await client.closed;
    expect(client.text()).toStartWith("HTTP/1.1 403 Forbidden");
    await logs.next((line) => line.verdict === "deny-port");
    expect(upstream.state.accepted).toBe(0);
  });

  test("사설 주소로 풀리는 이름은 하나라도 섞여 있으면 403이고 접속하지 않는다", async () => {
    const upstream = startEchoUpstream();
    for (const addresses of [["127.0.0.1"], ["93.184.216.34", "10.0.0.5"], ["::1"], ["169.254.169.254"]]) {
      const { proxy, logs } = startTestProxy({ echoPort: upstream.port, resolve: async () => addresses, isForbidden: undefined });
      const client = await dial(proxy.port);
      client.send(preamble() + connectRequest("registry.npmjs.org:443"));
      await client.closed;
      expect(client.text(), addresses.join()).toStartWith("HTTP/1.1 403 Forbidden");
      await logs.next((line) => line.verdict === "deny-addr");
    }
    expect(upstream.state.accepted).toBe(0);
  });

  test("DNS 실패는 502다", async () => {
    const { proxy, logs } = startTestProxy({
      resolve: async () => {
        throw new Error("ENOTFOUND");
      },
    });
    const client = await dial(proxy.port);
    client.send(preamble() + connectRequest("registry.npmjs.org:443"));
    await client.closed;
    expect(client.text()).toStartWith("HTTP/1.1 502 Bad Gateway");
    await logs.next((line) => line.verdict === "dns-fail");
  });

  test("허용된 apt 미러로 가는 평문 HTTP는 origin-form으로 바꿔 전달한다", async () => {
    const upstream = startHttpUpstream();
    const { proxy, logs } = startTestProxy({ httpPort: upstream.port });
    const client = await dial(proxy.port);
    client.send(
      preamble() +
        "GET http://deb.debian.org/debian/dists/stable/Release?x=1 HTTP/1.1\r\nHost: ignored.example\r\nProxy-Authorization: Basic abc\r\nProxy-Connection: keep-alive\r\nConnection: keep-alive\r\nAccept: */*\r\n\r\n",
    );
    await client.closed;
    expect(client.text()).toStartWith("HTTP/1.1 200");
    expect(client.text()).toEndWith("mirror-body");
    const [request] = upstream.seen;
    expect(request!.path).toBe("/debian/dists/stable/Release?x=1");
    expect(request!.headers.get("host")).toBe("deb.debian.org");
    expect(request!.headers.get("accept")).toBe("*/*");
    expect(request!.headers.get("connection")).toBe("close");
    expect(request!.headers.has("proxy-authorization")).toBe(false);
    expect(request!.headers.has("proxy-connection")).toBe(false);
    const line = await logs.next((entry) => entry.method === "GET");
    expect(line).toMatchObject({ host: "deb.debian.org", port: 80, verdict: "ok" });
    expect(line.bytesDown).toBeGreaterThan("mirror-body".length);
  });

  test("평문 HTTP 요청 바이트도 토큰 총 바이트 한도에 포함한다", async () => {
    const upstream = startHttpUpstream();
    const { proxy, logs } = startTestProxy({ httpPort: upstream.port, maxBytes: 100 });
    const client = await dial(proxy.port);
    client.send(
      preamble() +
        "GET http://deb.debian.org/debian/ HTTP/1.1\r\nHost: deb.debian.org\r\nX-Pad: " + "a".repeat(400) + "\r\n\r\n",
    );
    await client.closed;
    await logs.next((line) => line.verdict === "limit-bytes");
    expect(upstream.seen).toHaveLength(0);
  });

  test("미러가 아닌 호스트·다른 포트·GET/HEAD 밖 메서드·origin-form은 거부한다", async () => {
    const upstream = startHttpUpstream();
    const { proxy, logs } = startTestProxy({ httpPort: upstream.port });
    const cases: [string, string, string][] = [
      ["GET http://registry.npmjs.org/left-pad HTTP/1.1\r\n\r\n", "403", "deny-host"],
      ["GET http://example.com/ HTTP/1.1\r\n\r\n", "403", "deny-host"],
      ["GET http://deb.debian.org:8080/ HTTP/1.1\r\n\r\n", "403", "deny-port"],
      ["POST http://deb.debian.org/ HTTP/1.1\r\nContent-Length: 0\r\n\r\n", "405", "deny-method"],
      ["GET /debian/ HTTP/1.1\r\nHost: deb.debian.org\r\n\r\n", "405", "deny-method"],
      ["GET http://deb.debian.org/ HTTP/1.1\r\nContent-Length: 5\r\n\r\nhello", "400", "bad-request"],
      ["GET http://deb.debian.org/ HTTP/1.1\r\nX-Bad: a\nInjected: b\r\n\r\n", "400", "bad-request"],
      ["GET http://deb.debian.org/ HTTP/1.1\r\nX-Bad: a\x7fb\r\n\r\n", "400", "bad-request"],
    ];
    for (const [request, status, verdict] of cases) {
      const client = await dial(proxy.port);
      client.send(preamble() + request);
      await client.closed;
      expect(client.text(), request).toStartWith(`HTTP/1.1 ${status} `);
      await logs.next((line) => line.verdict === verdict);
    }
    expect(upstream.seen).toHaveLength(0);
  });

  test("토큰당 동시 연결 한도를 넘는 새 연결은 닫고, 끊기면 자리가 비워진다", async () => {
    const upstream = startEchoUpstream();
    const { proxy, logs } = startTestProxy({ echoPort: upstream.port, maxConnections: 2 });
    const first = await openTunnel(proxy.port);
    await openTunnel(proxy.port);
    const third = await dial(proxy.port);
    third.send(preamble() + connectRequest("registry.npmjs.org:443"));
    await third.closed;
    expect(third.text()).toBe("");
    await logs.next((line) => line.verdict === "limit-conns");

    first.end();
    await logs.next((line) => line.verdict === "ok");
    const retry = await openTunnel(proxy.port);
    retry.send("x");
    await retry.until((text) => text.endsWith("echo:x"));
  });

  test("다른 토큰의 연결 수는 서로 영향을 주지 않는다", async () => {
    const upstream = startEchoUpstream();
    const { proxy } = startTestProxy({ echoPort: upstream.port, maxConnections: 1 });
    await openTunnel(proxy.port);
    const other = await dial(proxy.port);
    other.send(preamble(mintProxyToken(SECRET, "11111111-5a7d-4e90-9b1c-0d4e6f7a8b9c", 60_000)) + connectRequest("registry.npmjs.org:443"));
    await other.until((text) => text.includes(ESTABLISHED));
  });

  test("토큰당 총 바이트 한도를 넘으면 연결을 끊고 같은 토큰의 새 연결도 거절한다", async () => {
    const upstream = startEchoUpstream();
    const { proxy, logs } = startTestProxy({ echoPort: upstream.port, maxBytes: 100 });
    const client = await openTunnel(proxy.port);
    client.send("a".repeat(200));
    await client.closed;
    await logs.next((line) => line.verdict === "limit-bytes");

    const again = await dial(proxy.port);
    again.send(preamble() + connectRequest("registry.npmjs.org:443"));
    await again.closed;
    expect(again.text()).toBe("");
    expect(logs.lines.filter((line) => line.verdict === "limit-bytes")).toHaveLength(2);
  });

  test("양방향 합산이 한도에 닿아도 끊는다", async () => {
    const upstream = startEchoUpstream();
    const { proxy, logs } = startTestProxy({ echoPort: upstream.port, maxBytes: 100 });
    const client = await openTunnel(proxy.port);
    client.send("b".repeat(40));
    await client.until((text) => text.endsWith("echo:" + "b".repeat(40)));
    client.send("c".repeat(20));
    await client.closed;
    await logs.next((line) => line.verdict === "limit-bytes");
  });

  test("유휴 시간이 지나면 연결을 닫는다", async () => {
    const upstream = startEchoUpstream();
    const { proxy, logs } = startTestProxy({ echoPort: upstream.port, idleMs: 150 });
    const client = await openTunnel(proxy.port);
    await client.closed;
    await logs.next((line) => line.verdict === "idle");
  });

  test("타이머 상한을 넘는 유휴 시간은 1ms 타이머로 폭주하지 않고 나눠서 기다린다", async () => {
    const upstream = startEchoUpstream();
    const origSetTimeout = globalThis.setTimeout;
    const longDelays: number[] = [];
    let shortTimers = 0;
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const ms = args[1];
      if (typeof ms === "number" && ms >= MAX_TIMER_DELAY_MS) longDelays.push(ms);
      if (typeof ms === "number" && ms > 0 && ms <= 1000) shortTimers++;
      return origSetTimeout(...args);
    }) as typeof setTimeout;
    try {
      const { proxy, logs } = startTestProxy({ echoPort: upstream.port, idleMs: 2_147_484_000 });
      await dial(proxy.port);
      await Bun.sleep(80);
      expect(logs.lines.map((line) => line.verdict)).not.toContain("idle");
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
    expect(longDelays).toEqual([MAX_TIMER_DELAY_MS]);
    expect(shortTimers).toBe(0);
  });

  test("업스트림이 닫힌 뒤에도 읽고 있는 느린 클라이언트는 응답을 전부 받는다", async () => {
    // 커널 버퍼에 다 들어가지 않는 크기여야 닫힌 뒤에도 보낼 것이 5초 넘게 남는다.
    const size = 8 * 1024 ** 2;
    const upstream = await startBulkUpstream(size, true);
    const { proxy, logs } = startTestProxy({ echoPort: upstream.port });
    const client = slowClient(proxy.port, 800_000);
    await client.closed;
    expect(client.state).toEqual({ received: size, error: "" });
    expect(await logs.next(() => true)).toMatchObject({ verdict: "ok", bytesDown: size });
  }, 30_000);

  test("업스트림이 닫힌 뒤 읽기를 멈춘 클라이언트는 유휴 시간 뒤에 끊고 ok로 남기지 않는다", async () => {
    // 프록시는 전부 받아 업스트림이 닫힌 것을 보지만, 클라이언트 쪽 커널은 다 받지 못하는 크기다.
    const size = 1024 ** 2;
    const upstream = await startBulkUpstream(size, true);
    const { proxy, logs } = startTestProxy({ echoPort: upstream.port, idleMs: 1_500 });
    slowClient(proxy.port, 0);
    await upstream.closed;
    expect(logs.lines).toHaveLength(0);
    expect(await logs.next(() => true)).toMatchObject({ verdict: "idle", bytesDown: size });
  }, 10_000);

  test("유휴 시간이 끝나기 직전에 업스트림이 닫혀도 유휴 시간을 처음부터 다시 세지 않는다", async () => {
    const upstream = await startBulkUpstream(1024 ** 2, true, 2_500);
    const { proxy, logs } = startTestProxy({ echoPort: upstream.port, idleMs: 3_000 });
    slowClient(proxy.port, 0);
    await upstream.closed;
    expect(logs.lines).toHaveLength(0);
    const line = await logs.next(() => true);
    expect(line.verdict).toBe("idle");
    // 다시 세면 2.5초 + 3초를 넘긴다.
    expect(line.ms).toBeLessThan(5_000);
  }, 10_000);

  test("업스트림이 닫힌 뒤 조금씩만 읽는 클라이언트는 토큰 만료에 끊는다", async () => {
    const upstream = await startBulkUpstream(2 * 1024 ** 2, true);
    const { proxy, logs } = startTestProxy({ echoPort: upstream.port });
    slowClient(proxy.port, 100_000, mintProxyToken(SECRET, RUN_ID, 3_000));
    await upstream.closed;
    expect(logs.lines).toHaveLength(0);
    expect((await logs.next(() => true)).verdict).toBe("expired");
  }, 10_000);

  test("응답을 다 받기 전에 닫은 클라이언트는 truncated로 남긴다", async () => {
    const upstream = await startBulkUpstream(2 * 1024 ** 2, true);
    const { proxy, logs } = startTestProxy({ echoPort: upstream.port });
    const client = slowClient(proxy.port, 100_000);
    await upstream.closed;
    client.destroy();
    expect((await logs.next(() => true)).verdict).toBe("truncated");
  }, 10_000);

  test("배출 중에 보내는 쪽만 닫은 클라이언트도 응답을 전부 받고 ok로 남는다", async () => {
    const size = 2 * 1024 ** 2;
    const upstream = await startBulkUpstream(size, true);
    const { proxy, logs } = startTestProxy({ echoPort: upstream.port });
    const client = slowClient(proxy.port, 1_000_000);
    await upstream.closed;
    client.end();
    await client.closed;
    expect(client.state).toEqual({ received: size, error: "" });
    expect((await logs.next(() => true)).verdict).toBe("ok");
  }, 10_000);

  test("유휴 시간보다 오래 걸려도 읽고 있는 느린 클라이언트는 열린 연결에서 응답을 전부 받는다", async () => {
    const size = 8 * 1024 ** 2;
    const upstream = await startBulkUpstream(size, false);
    const { proxy, logs } = startTestProxy({ echoPort: upstream.port, idleMs: 3_000 });
    const client = slowClient(proxy.port, 800_000);
    await client.closed;
    expect(client.state.received).toBe(size);
    // 다 받은 뒤에는 정말 유휴이므로 닫힌다.
    expect(await logs.next(() => true)).toMatchObject({ verdict: "idle", bytesDown: size });
  }, 30_000);

  test("업스트림이 느리게 읽는 업로드도 유휴로 끊지 않는다", async () => {
    const size = 8 * 1024 ** 2;
    let received = 0;
    let upstreamDone!: () => void;
    const upstreamEnded = new Promise<void>((resolve) => (upstreamDone = resolve));
    const server = createServer((socket) => {
      socket.on("error", () => {});
      socket.on("close", () => upstreamDone());
      socket.on("data", (data) => {
        received += data.length;
        socket.pause();
        setTimeout(() => socket.resume(), (data.length / 1_500_000) * 1000);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => void server.close());
    const { proxy, logs } = startTestProxy({ echoPort: (server.address() as AddressInfo).port, idleMs: 3_000 });
    const client = await openTunnel(proxy.port);
    client.send(Buffer.alloc(size, 98));
    expect(await logs.next(() => true)).toMatchObject({ verdict: "idle", bytesUp: size });
    // 업스트림 커널이 받아 둔 바이트를 마저 읽을 때까지 기다린다.
    await upstreamEnded;
    expect(received).toBe(size);
  }, 30_000);

  test("열린 연결에서 읽기를 멈춘 클라이언트는 유휴 시간 뒤에 끊는다", async () => {
    const upstream = await startBulkUpstream(8 * 1024 ** 2, false);
    const { proxy, logs } = startTestProxy({ echoPort: upstream.port, idleMs: 600 });
    slowClient(proxy.port, 0);
    expect((await logs.next(() => true)).verdict).toBe("idle");
  }, 10_000);

  test("열린 연결에서 조금씩만 읽는 클라이언트는 토큰 만료에 끊는다", async () => {
    const upstream = await startBulkUpstream(8 * 1024 ** 2, false);
    const { proxy, logs } = startTestProxy({ echoPort: upstream.port });
    const client = slowClient(proxy.port, 100_000, mintProxyToken(SECRET, RUN_ID, 3_000));
    expect((await logs.next(() => true)).verdict).toBe("expired");
    expect(client.state.received).toBeGreaterThan(0);
  }, 10_000);

  test("유휴로 닫혀도 커널이 받아 둔 응답은 나중에 읽을 수 있다", async () => {
    const size = 100_000;
    const upstream = await startBulkUpstream(size, false);
    const { proxy, logs } = startTestProxy({ echoPort: upstream.port, idleMs: 600 });
    const client = slowClient(proxy.port, 0);
    expect((await logs.next(() => true)).verdict).toBe("idle");
    client.resume();
    await client.closed;
    expect(client.state).toEqual({ received: size, error: "" });
    expect(logs.lines).toHaveLength(1);
  }, 10_000);

  test("TLS 핸드셰이크 전에 끊긴 소켓이 있어도 프록시가 계속 동작한다", async () => {
    const upstream = startEchoUpstream();
    const { proxy } = startTestProxy({ echoPort: upstream.port });
    const errors: unknown[] = [];
    const onUncaught = (error: unknown) => {
      errors.push(error);
    };
    process.on("uncaughtException", onUncaught);
    try {
      let onRawClosed!: () => void;
      const rawClosed = new Promise<void>((resolve) => (onRawClosed = resolve));
      const raw = await Bun.connect({
        hostname: "127.0.0.1",
        port: proxy.port,
        socket: {
          data() {},
          drain() {},
          close() {
            onRawClosed();
          },
          error() {
            onRawClosed();
          },
        },
      });
      raw.terminate();
      await rawClosed;
      const client = await openTunnel(proxy.port);
      client.send("ping");
      await client.until((text) => text.endsWith("echo:ping"));
    } finally {
      process.off("uncaughtException", onUncaught);
    }
    expect(errors).toEqual([]);
  });
});
