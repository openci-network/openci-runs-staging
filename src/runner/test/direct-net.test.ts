import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { connect, createServer, isIP, type Server, type Socket } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { addressRefusal, blockedAddress, deniedTarget, hostAddressMatcher, startDirectNet } from "../src/direct-net.ts";
import type { ProxyRelay } from "../src/proxy-relay.ts";

const dialed = (path: string): Promise<Socket> =>
  new Promise((resolve, reject) => {
    const socket = connect(path);
    socket.once("connect", () => resolve(socket)).once("error", reject);
  });

const readExactly = (socket: Socket, bytes: number, timeoutMs = 2_000): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const timer = setTimeout(() => reject(new Error(`timed out reading ${bytes} bytes`)), timeoutMs);
    const onData = (chunk: Buffer): void => {
      chunks.push(chunk);
      total += chunk.length;
      if (total >= bytes) {
        clearTimeout(timer);
        socket.off("data", onData);
        resolve(Buffer.concat(chunks));
      }
    };
    socket.on("data", onData);
  });

const closedWithin = (socket: Socket, ms: number): Promise<boolean> =>
  new Promise((resolve) => {
    if (socket.destroyed) return resolve(true);
    const timer = setTimeout(() => resolve(false), ms);
    socket.once("close", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });

const collectUntilClose = (path: string, request: string, timeoutMs: number): Promise<{ data: Buffer; closed: boolean }> =>
  new Promise((resolve) => {
    const socket = connect(path);
    const chunks: Buffer[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const finish = (closed: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (!closed) socket.destroy();
      resolve({ data: Buffer.concat(chunks), closed });
    };
    timer = setTimeout(() => finish(false), timeoutMs);
    socket.on("error", () => {});
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.once("close", () => finish(true));
    socket.once("connect", () => socket.write(request));
  });

type Local = { port: number; close: () => Promise<void> };

const localServer = async (onSocket: (socket: Socket) => void, options: { allowHalfOpen?: boolean } = {}): Promise<Local> => {
  const sockets = new Set<Socket>();
  const server: Server = createServer(options, (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    onSocket(socket);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
};

// 호스트 인터페이스 주소에 리스너를 연다(바인드할 수 없으면 null). 포트는 거부 포트가 아닌 것으로 고른다.
const listenOn = async (host: string): Promise<(Local & { connections: () => number }) | null> => {
  for (let attempt = 0; attempt < 5; attempt++) {
    let connections = 0;
    const server: Server = createServer((socket) => {
      connections++;
      socket.destroy();
    });
    const port = await new Promise<number | null>((resolve) => {
      server.once("error", () => resolve(null));
      server.listen(0, host, () => {
        const bound = server.address();
        resolve(typeof bound === "object" && bound ? bound.port : null);
      });
    });
    const close = (): Promise<void> => new Promise<void>((resolve) => server.close(() => resolve()));
    if (port === null) return null;
    if (deniedTarget("host.test", port) === null) return { port, connections: () => connections, close };
    await close();
  }
  return null;
};

describe("direct internet blocks", () => {
  test("loopback, private, link-local metadata, CGNAT and IPv6 local ranges are blocked; public addresses are not", () => {
    for (const ip of [
      "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
      "224.0.0.1", "198.18.0.1", "192.0.0.8", "::1", "fd00::1", "fe80::1", "fec0::1", "::ffff:127.0.0.1", "::ffff:7f00:1",
      "::ffff:a9fe:a9fe", "0:0:0:0:0:ffff:7f00:1", "::ffff:7f00:0001", "::ffff:0a00:0001", "::127.0.0.1", "64:ff9b::7f00:1",
      "2002:7f00:1::", "::7f00:1", "::a9fe:a9fe", "::a00:1",
    ]) {
      expect([ip, blockedAddress(ip)]).toEqual([ip, true]);
    }
    for (const ip of ["1.1.1.1", "140.82.112.3", "172.32.0.1", "100.128.0.1", "198.20.0.1", "2606:4700::1111", "::ffff:1.1.1.1", "::ffff:101:101", "::1.1.1.1"]) {
      expect([ip, blockedAddress(ip)]).toEqual([ip, false]);
    }
  });

  test("SMTP and stratum ports, mining pools and metadata are refused; ordinary registries are allowed", () => {
    expect(deniedTarget("smtp.example.com", 25)).toBe("port 25 is blocked");
    expect(deniedTarget("pool.example.com", 3333)).toBe("port 3333 is blocked");
    expect(deniedTarget("pool.example.com", 14444)).toBe("port 14444 is blocked");
    expect(deniedTarget("xmr-eu1.nanopool.org", 443)).toBe("mining pool");
    expect(deniedTarget("SupportXMR.com.", 443)).toBe("mining pool");
    expect(deniedTarget("169.254.169.254", 80)).toBe("private or metadata address");
    expect(deniedTarget("::ffff:7f00:1", 80)).toBe("private or metadata address");
    expect(deniedTarget("::ffff:a9fe:a9fe", 80)).toBe("private or metadata address");
    expect(deniedTarget("proxy.golang.org", 443)).toBeNull();
    expect(deniedTarget("objects.githubusercontent.com", 443)).toBeNull();
    expect(deniedTarget("notnanopool.org", 443)).toBeNull();
  });
});

describe("runner host address blocks", () => {
  test("host addresses of both families match through IPv4-mapped and compressed/expanded IPv6 spellings", () => {
    const hostBlocked = hostAddressMatcher(["203.0.113.5", "2001:db8::1", "fe80::1%eth0"]);
    for (const ip of [
      "203.0.113.5", "::ffff:203.0.113.5", "::ffff:cb00:7105", "0:0:0:0:0:ffff:cb00:7105",
      "2001:db8::1", "2001:0db8:0000:0000:0000:0000:0000:0001", "2001:DB8::1", "fe80::1", "fe80::1%eth0",
      "FE80:0:0:0:0:0:0:1%tailscale0",
    ]) {
      expect([ip, hostBlocked(ip)]).toEqual([ip, true]);
    }
    for (const ip of ["1.1.1.1", "203.0.113.6", "2001:db8::2", "2606:4700::1111", "not-an-ip"]) {
      expect([ip, hostBlocked(ip)]).toEqual([ip, false]);
    }
    // IPv4 매핑 표기로 저장된 호스트 주소도 평문 IPv4 대상과 같게 본다.
    expect(hostAddressMatcher(["::ffff:203.0.113.5"])("203.0.113.5")).toBe(true);
    // 해석할 수 없는 항목은 무시하되, 같은 목록의 정상 주소는 그대로 막는다.
    const mixed = hostAddressMatcher(["", "not-an-ip", "999.1.1.1", "203.0.113.5"]);
    expect(mixed("203.0.113.5")).toBe(true);
    expect(mixed("1.1.1.1")).toBe(false);
  });

  test("the default address check denies host addresses and ranges, and lets a public address outside the host list pass", () => {
    const hostBlocked = hostAddressMatcher(["140.82.112.3", "2606:4700::1111"]);
    expect(addressRefusal("140.82.112.3", hostBlocked)).toBe("runner host address");
    expect(addressRefusal("::ffff:140.82.112.3", hostBlocked)).toBe("runner host address");
    expect(addressRefusal("2606:4700:0:0:0:0:0:1111", hostBlocked)).toBe("runner host address");
    expect(addressRefusal("10.0.0.1", hostBlocked)).toBe("private or metadata address");
    expect(addressRefusal("1.1.1.1", hostBlocked)).toBeNull();
    expect(addressRefusal("2001:4860:4860::8888", hostBlocked)).toBeNull();
  });
});

describe("direct internet proxy", () => {
  let dir: string;
  let relay: ProxyRelay | null = null;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-directnet-")));
  });
  afterEach(async () => {
    await relay?.stop();
    relay = null;
    rmSync(dir, { recursive: true, force: true });
  });

  // Builds a CONNECT request head of an exact byte length, including the terminating CRLF CRLF.
  const connectHead = (port: number, bytes: number): string => {
    const start = `CONNECT local.test:${port} HTTP/1.1\r\nHost: local.test:${port}\r\nX-Pad: `;
    const end = "\r\n\r\n";
    return start + "a".repeat(bytes - Buffer.byteLength(start) - Buffer.byteLength(end)) + end;
  };

  test("CONNECT and absolute-form requests to IPv4-mapped IPv6 loopback are refused", async () => {
    const socketPath = join(dir, "proxy.sock");
    relay = await startDirectNet(socketPath);
    for (const request of [
      "CONNECT [::ffff:7f00:1]:80 HTTP/1.1\r\nHost: [::ffff:7f00:1]:80\r\n\r\n",
      "GET http://[::ffff:127.0.0.1]:80/ HTTP/1.1\r\nHost: [::ffff:127.0.0.1]\r\n\r\n",
    ]) {
      const response = await collectUntilClose(socketPath, request, 2_000);
      const text = response.data.toString("latin1");
      expect(text).toContain("403 Forbidden");
      expect(text).toContain("OpenCI runner: private or metadata address");
      expect(text).not.toContain("200 Connection established");
    }
  });

  test("a connection that sends nothing is closed after idleMs", async () => {
    const socketPath = join(dir, "proxy.sock");
    relay = await startDirectNet(socketPath, { idleMs: 100 });
    const client = await dialed(socketPath);
    expect(await closedWithin(client, 1_500)).toBe(true);
  });

  test("a stream over maxBytes is cut off and the client sees far less than the source sent", async () => {
    const source = await localServer((socket) => socket.write(Buffer.alloc(64 * 1024, 0x61)));
    try {
      const socketPath = join(dir, "proxy.sock");
      relay = await startDirectNet(socketPath, { resolve: async () => "127.0.0.1", isBlocked: () => false, maxBytes: 2048, idleMs: 5_000 });
      const response = await collectUntilClose(
        socketPath,
        `CONNECT local.test:${source.port} HTTP/1.1\r\nHost: local.test:${source.port}\r\n\r\n`,
        1_500,
      );
      expect(response.closed).toBe(true);
      const text = response.data.toString("latin1");
      const split = text.indexOf("\r\n\r\n");
      expect(split).toBeGreaterThanOrEqual(0);
      expect(text.slice(0, split)).toContain("200 Connection established");
      const body = response.data.subarray(split + 4);
      expect(body.length).toBeLessThanOrEqual(2048 + 1024);
      expect(body.length).toBeLessThan(64 * 1024 / 2);
    } finally {
      await source.close();
    }
  });

  test("a second connection over maxConnections is dropped without a tunnel", async () => {
    const source = await localServer(() => {});
    try {
      const socketPath = join(dir, "proxy.sock");
      relay = await startDirectNet(socketPath, {
        resolve: async () => "127.0.0.1",
        isBlocked: () => false,
        maxConnections: 1,
        idleMs: 5_000,
      });
      const held = await dialed(socketPath);
      held.on("error", () => {});
      const head = readExactly(held, 39);
      held.write(`CONNECT local.test:${source.port} HTTP/1.1\r\nHost: local.test:${source.port}\r\n\r\n`);
      expect((await head).toString("latin1")).toBe("HTTP/1.1 200 Connection established\r\n\r\n");
      const second = await collectUntilClose(
        socketPath,
        `CONNECT local.test:${source.port} HTTP/1.1\r\nHost: local.test:${source.port}\r\n\r\n`,
        1_500,
      );
      expect(second.closed).toBe(true);
      expect(second.data.toString("latin1")).not.toContain("200 Connection established");
      held.destroy();
    } finally {
      await source.close();
    }
  });

  test("a response the server finished before the client read it is delivered whole, then the connection ends", async () => {
    const body = 512 * 1024;
    for (const connectFirst of [true, false]) {
      let hungUp!: () => void;
      const serverDone = new Promise<void>((resolve) => (hungUp = resolve));
      const source = await localServer((socket) => {
        socket.once("data", () => socket.end(Buffer.alloc(body, 0x61)));
        // A tunnel's server side stays half-open until the client closes, so there "done" means everything sent and its side closed.
        socket.once(connectFirst ? "finish" : "close", () => hungUp());
      });
      const socketPath = join(dir, `proxy-${connectFirst}.sock`);
      const proxy = await startDirectNet(socketPath, { resolve: async () => "127.0.0.1", isBlocked: () => false, idleMs: 5_000 });
      try {
        const client = await dialed(socketPath);
        client.on("error", () => {});
        if (connectFirst) {
          const head = readExactly(client, 39);
          client.write(`CONNECT local.test:${source.port} HTTP/1.1\r\n\r\n`);
          await head;
          client.pause();
          client.write("go");
        } else {
          client.pause();
          client.write(`GET http://local.test:${source.port}/ HTTP/1.1\r\nHost: local.test\r\n\r\n`);
        }
        await serverDone;
        let received = 0;
        client.on("data", (chunk: Buffer) => (received += chunk.length));
        client.resume();
        expect(await closedWithin(client, 4_000)).toBe(true);
        expect(received).toBe(body);
      } finally {
        await proxy.stop();
        await source.close();
      }
    }
  });

  describe("a client that closes its sending side after the request", () => {
    const local = { resolve: async () => "127.0.0.1", isBlocked: () => false, idleMs: 5_000 };
    const requests = (port: number): [string, string][] => [
      ["CONNECT", `CONNECT local.test:${port} HTTP/1.1\r\n\r\ngo`],
      ["HTTP", `GET http://local.test:${port}/ HTTP/1.1\r\nHost: local.test\r\n\r\n`],
    ];
    const halfClosed = async (socketPath: string, request: string): Promise<Socket> => {
      const client = connect({ path: socketPath, allowHalfOpen: true });
      client.on("error", () => {});
      await new Promise<void>((resolve) => client.end(request, () => resolve()));
      return client;
    };
    // Connects and sends the request again until the first answered byte: the proxy frees the previous connection's slot only when
    // it has processed that connection's close, and drops new ones until then.
    const servedWithin = async (socketPath: string, request: string, ms: number): Promise<Socket> => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const client = connect({ path: socketPath, allowHalfOpen: true });
        client.on("error", () => {});
        const served = new Promise<boolean>((resolve) => {
          client.once("data", () => resolve(true)).once("close", () => resolve(false));
        });
        client.write(request);
        if (await served) return client;
      }
      throw new Error("the proxy did not free the slot in time");
    };
    // The proxy answers this refusal only after it has read what earlier connections sent, their close included.
    const proxyCaughtUp = (socketPath: string) => collectUntilClose(socketPath, "GET / HTTP/1.1\r\n\r\n", 2_000);

    test("still receives the whole answer, and the connection ends with it", async () => {
      const body = 256 * 1024;
      const asked: ((socket: Socket) => void)[] = [];
      const source = await localServer((socket) => socket.once("data", () => asked.shift()!(socket)), { allowHalfOpen: true });
      try {
        const socketPath = join(dir, "proxy.sock");
        relay = await startDirectNet(socketPath, { ...local, maxConnections: 2 });
        for (const [kind, request] of requests(source.port)) {
          const reached = new Promise<Socket>((resolve) => asked.push(resolve));
          const client = await halfClosed(socketPath, request);
          const chunks: Buffer[] = [];
          client.on("data", (chunk: Buffer) => chunks.push(chunk));
          const upstream = await reached;
          await proxyCaughtUp(socketPath);
          upstream.end(Buffer.alloc(body, 0x61));
          expect(await closedWithin(client, 4_000)).toBe(true);
          const received = Buffer.concat(chunks);
          expect(received.length - (kind === "CONNECT" ? received.indexOf("\r\n\r\n") + 4 : 0)).toBe(body);
        }
      } finally {
        await source.close();
      }
    });

    test("is dropped with its upstream when the server never answers, and frees its slot", async () => {
      const upstreamClosed: Promise<void>[] = [];
      const source = await localServer((socket) => {
        socket.resume();
        upstreamClosed.push(new Promise((resolve) => socket.once("end", () => resolve())));
      }, { allowHalfOpen: true });
      try {
        const socketPath = join(dir, "proxy.sock");
        relay = await startDirectNet(socketPath, { ...local, halfCloseIdleMs: 100, maxConnections: 1 });
        // With one slot, the second request reaches the server only if the first connection gave its slot back.
        for (const [index, [, request]] of requests(source.port).entries()) {
          const client = await halfClosed(socketPath, request);
          client.resume();
          expect(await closedWithin(client, 2_000)).toBe(true);
          expect(upstreamClosed).toHaveLength(index + 1);
          await upstreamClosed[index];
        }
      } finally {
        await source.close();
      }
    });

    test("a closed tunnel tells the server and frees its slot long before the half-close limit", async () => {
      const source = await localServer((socket) => socket.on("data", (chunk: Buffer) => socket.write(chunk)));
      try {
        const socketPath = join(dir, "proxy.sock");
        relay = await startDirectNet(socketPath, { ...local, idleMs: 60_000, halfCloseIdleMs: 60_000, maxConnections: 1 });
        for (let i = 0; i < 20; i++) {
          const client = await servedWithin(socketPath, `CONNECT local.test:${source.port} HTTP/1.1\r\n\r\nhello`, 2_000);
          client.end();
          expect(await closedWithin(client, 2_000)).toBe(true);
        }
      } finally {
        await source.close();
      }
    });

    test("frees its slot when the server closes first, and stop() ends a client still waiting for its answer", async () => {
      let answer = true;
      let asked!: () => void;
      const waiting = new Promise<void>((resolve) => (asked = resolve));
      // Half-open and silent: once it has seen the client's close, only stop() can end that connection.
      const source = await localServer(
        (socket) => socket.once("data", () => (answer ? socket.end("ok") : socket.once("end", () => asked()))),
        { allowHalfOpen: true },
      );
      try {
        const socketPath = join(dir, "proxy.sock");
        relay = await startDirectNet(socketPath, { ...local, maxConnections: 1 });
        for (const [, request] of requests(source.port)) {
          const client = await servedWithin(socketPath, request, 2_000);
          if (!client.readableEnded) await new Promise<void>((resolve) => client.once("end", () => resolve()));
          client.end();
          expect(await closedWithin(client, 2_000)).toBe(true);
        }
        answer = false;
        let client!: Socket;
        const deadline = Date.now() + 2_000;
        for (let reached = false; !reached; ) {
          expect(Date.now()).toBeLessThan(deadline);
          client = await halfClosed(socketPath, requests(source.port)[0]![1]);
          client.resume();
          const refused = new Promise<boolean>((resolve) => client.once("close", () => resolve(false)));
          reached = await Promise.race([waiting.then(() => true), refused]);
        }
        expect(client.readableEnded || client.destroyed).toBe(false);
        const gone = closedWithin(client, 2_000);
        const stopped = relay.stop();
        expect(await gone).toBe(true);
        await stopped;
        relay = null;
      } finally {
        await source.close();
      }
    });

    test("a client that closed before its tunnel opened is reported to the server as soon as it opens", async () => {
      let serverSawEnd!: () => void;
      const ended = new Promise<boolean>((resolve) => (serverSawEnd = () => resolve(true)));
      const source = await localServer((socket) => socket.resume().once("end", () => serverSawEnd()), { allowHalfOpen: true });
      let found!: (address: string) => void;
      const lookup = new Promise<string>((resolve) => (found = resolve));
      try {
        const socketPath = join(dir, "proxy.sock");
        relay = await startDirectNet(socketPath, { ...local, resolve: () => lookup, idleMs: 60_000, halfCloseIdleMs: 60_000 });
        const client = await halfClosed(socketPath, `CONNECT local.test:${source.port} HTTP/1.1\r\n\r\n`);
        client.resume();
        await proxyCaughtUp(socketPath);
        found("127.0.0.1");
        expect(await Promise.race([ended, Bun.sleep(2_000).then(() => false)])).toBe(true);
        client.destroy();
      } finally {
        await source.close();
      }
    });
  });

  test("in a tunnel the client can keep sending after the server closed its side", async () => {
    let got!: (text: string) => void;
    const received = new Promise<string>((resolve) => (got = resolve));
    const source = await localServer((socket) => {
      let text = "";
      socket.on("data", (chunk: Buffer) => (text += chunk)).once("end", () => got(text));
      socket.end("bye");
    }, { allowHalfOpen: true });
    try {
      const socketPath = join(dir, "proxy.sock");
      relay = await startDirectNet(socketPath, { resolve: async () => "127.0.0.1", isBlocked: () => false, idleMs: 5_000 });
      const client = connect({ path: socketPath, allowHalfOpen: true });
      client.on("error", () => {});
      const serverEnded = new Promise<void>((resolve) => client.once("end", () => resolve()));
      client.resume();
      client.write(`CONNECT local.test:${source.port} HTTP/1.1\r\n\r\n`);
      await serverEnded;
      client.end("still here");
      expect(await Promise.race([received, Bun.sleep(2_000).then(() => "nothing")])).toBe("still here");
    } finally {
      await source.close();
    }
  });

  test("a tunnel works normally when the limits allow it", async () => {
    const source = await localServer((socket) => socket.on("data", (chunk: Buffer) => socket.write(chunk)));
    try {
      const socketPath = join(dir, "proxy.sock");
      relay = await startDirectNet(socketPath, {
        resolve: async () => "127.0.0.1",
        // 주입한 isBlocked는 호스트 주소 판정까지 통째로 대신한다(127.0.0.1은 이 호스트의 인터페이스 주소이기도 하다).
        isBlocked: () => false,
        maxConnections: 4,
        maxBytes: 1024 * 1024,
        idleMs: 5_000,
      });
      const client = await dialed(socketPath);
      client.on("error", () => {});
      const head = readExactly(client, 39);
      client.write(`CONNECT local.test:${source.port} HTTP/1.1\r\nHost: local.test:${source.port}\r\n\r\n`);
      expect((await head).toString("latin1")).toBe("HTTP/1.1 200 Connection established\r\n\r\n");
      const echo = readExactly(client, 5);
      client.write("hello");
      expect((await echo).toString("latin1")).toBe("hello");
      client.destroy();
    } finally {
      await source.close();
    }
  });

  test("targets at runner host addresses are refused with 403, including mapped and expanded spellings", async () => {
    const socketPath = join(dir, "proxy.sock");
    relay = await startDirectNet(socketPath, {
      resolve: async () => "140.82.112.3",
      hostAddresses: ["140.82.112.3", "2606:4700::1111"],
    });
    for (const target of [
      "registry.test:443", "140.82.112.3:443", "[::ffff:140.82.112.3]:443", "[::ffff:8c52:7003]:443",
      "[2606:4700:0:0:0:0:0:1111]:443",
    ]) {
      const response = await collectUntilClose(socketPath, `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`, 2_000);
      const text = response.data.toString("latin1");
      expect([target, text.includes("403 Forbidden"), text.includes("OpenCI runner: runner host address")]).toEqual([
        target,
        true,
        true,
      ]);
      expect(text).not.toContain("200 Connection established");
    }
  });

  test("a request head over the limit is refused even when its terminator arrives in the same chunk", async () => {
    let connections = 0;
    const source = await localServer(() => {
      connections++;
    });
    try {
      const socketPath = join(dir, "proxy.sock");
      relay = await startDirectNet(socketPath, { resolve: async () => "127.0.0.1", isBlocked: () => false, idleMs: 5_000 });
      const response = await collectUntilClose(socketPath, connectHead(source.port, 20_546), 2_000);
      const text = response.data.toString("latin1");
      expect(text).toContain("403 Forbidden");
      expect(text).toContain("OpenCI runner: request head too large");
      expect(text).not.toContain("200 Connection established");
      expect(connections).toBe(0);
    } finally {
      await source.close();
    }
  });

  test("a request head split across chunks is refused when the terminator arrives past the limit", async () => {
    let connections = 0;
    const source = await localServer(() => {
      connections++;
    });
    try {
      const socketPath = join(dir, "proxy.sock");
      relay = await startDirectNet(socketPath, { resolve: async () => "127.0.0.1", isBlocked: () => false, idleMs: 5_000 });
      const head = Buffer.from(connectHead(source.port, 20_546), "latin1");
      const client = await dialed(socketPath);
      client.on("error", () => {});
      const chunks: Buffer[] = [];
      client.on("data", (chunk: Buffer) => chunks.push(chunk));
      const closed = closedWithin(client, 2_000);
      client.write(head.subarray(0, 8_000));
      await Bun.sleep(50);
      client.write(head.subarray(8_000));
      expect(await closed).toBe(true);
      const text = Buffer.concat(chunks).toString("latin1");
      expect(text).toContain("403 Forbidden");
      expect(text).toContain("OpenCI runner: request head too large");
      expect(text).not.toContain("200 Connection established");
      expect(connections).toBe(0);
    } finally {
      await source.close();
    }
  });

  test("a small request head followed by a large first chunk reaches the upstream whole", async () => {
    const payload = Buffer.alloc(32 * 1024, 0x62);
    let got!: (data: Buffer) => void;
    const received = new Promise<Buffer>((resolve) => (got = resolve));
    const source = await localServer((socket) => {
      const chunks: Buffer[] = [];
      let total = 0;
      socket.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        total += chunk.length;
        if (total >= payload.length) got(Buffer.concat(chunks));
      });
    });
    try {
      const socketPath = join(dir, "proxy.sock");
      relay = await startDirectNet(socketPath, { resolve: async () => "127.0.0.1", isBlocked: () => false, idleMs: 5_000 });
      const head = Buffer.from(`CONNECT local.test:${source.port} HTTP/1.1\r\nHost: local.test:${source.port}\r\n\r\n`, "latin1");
      const client = await dialed(socketPath);
      client.on("error", () => {});
      const answer = readExactly(client, 39);
      client.write(Buffer.concat([head, payload]));
      expect((await answer).toString("latin1")).toBe("HTTP/1.1 200 Connection established\r\n\r\n");
      const data = await Promise.race([received, Bun.sleep(2_000).then(() => null)]);
      expect(data?.equals(payload)).toBe(true);
      client.destroy();
    } finally {
      await source.close();
    }
  });

  test("the request head limit is measured at the terminator byte", async () => {
    let connections = 0;
    let reached!: () => void;
    const firstUpstream = new Promise<void>((resolve) => (reached = resolve));
    const source = await localServer((socket) => {
      connections++;
      reached();
      socket.resume();
    });
    try {
      const acceptedPath = join(dir, "proxy-16384.sock");
      relay = await startDirectNet(acceptedPath, { resolve: async () => "127.0.0.1", isBlocked: () => false, idleMs: 5_000 });
      const client = await dialed(acceptedPath);
      client.on("error", () => {});
      const answer = readExactly(client, 39);
      client.write(connectHead(source.port, 16_384));
      expect((await answer).toString("latin1")).toBe("HTTP/1.1 200 Connection established\r\n\r\n");
      await firstUpstream;
      expect(connections).toBe(1);
      client.destroy();
      await relay.stop();
      relay = null;

      const refusedPath = join(dir, "proxy-16385.sock");
      relay = await startDirectNet(refusedPath, { resolve: async () => "127.0.0.1", isBlocked: () => false, idleMs: 5_000 });
      const response = await collectUntilClose(refusedPath, connectHead(source.port, 16_385), 2_000);
      const text = response.data.toString("latin1");
      expect(text).toContain("403 Forbidden");
      expect(text).toContain("OpenCI runner: request head too large");
      expect(text).not.toContain("200 Connection established");
      expect(connections).toBe(1);
    } finally {
      await source.close();
    }
  });

  test("an absolute-form request forwards Connection: close as a header, even with no headers left", async () => {
    const socketPath = join(dir, "proxy.sock");
    relay = await startDirectNet(socketPath, { resolve: async () => "127.0.0.1", isBlocked: () => false, idleMs: 5_000 });
    const cases: ((port: number) => [string, string])[] = [
      (port) => [`GET http://local.test:${port}/path HTTP/1.0\r\n\r\n`, "GET /path HTTP/1.0\r\nConnection: close\r\n\r\n"],
      (port) => [
        `GET http://local.test:${port}/path HTTP/1.1\r\nProxy-Connection: keep-alive\r\nConnection: keep-alive\r\nKeep-Alive: timeout=5\r\n\r\n`,
        "GET /path HTTP/1.1\r\nConnection: close\r\n\r\n",
      ],
      (port) => [
        `GET http://local.test:${port}/path?x=1 HTTP/1.1\r\nHost: local.test\r\nX-Test: one\r\nProxy-Authorization: Basic abc\r\nConnection: keep-alive\r\n\r\n`,
        "GET /path?x=1 HTTP/1.1\r\nHost: local.test\r\nX-Test: one\r\nConnection: close\r\n\r\n",
      ],
    ];
    for (const makeCase of cases) {
      let got!: (text: string) => void;
      const forwarded = new Promise<string>((resolve) => (got = resolve));
      const source = await localServer((socket) => {
        let text = "";
        socket.on("data", (chunk: Buffer) => {
          text += chunk.toString("latin1");
          if (text.includes("\r\n\r\n")) {
            got(text);
            socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
          }
        });
      });
      try {
        const [request, expected] = makeCase(source.port);
        const response = await collectUntilClose(socketPath, request, 2_000);
        expect(await forwarded).toBe(expected);
        expect(response.data.toString("latin1")).toContain("200 OK");
      } finally {
        await source.close();
      }
    }
  });

  test("a target at the runner host's real interface address is refused with 403 and never connected", async () => {
    const external = Object.values(networkInterfaces())
      .flatMap((entries) => entries ?? [])
      .filter((entry) => !entry.internal && isIP(entry.address))
      .map((entry) => entry.address);
    if (external.length === 0) {
      throw new Error("this host has no non-internal interface address, so the runner host block cannot be tested");
    }
    const hostAddress = external[0]!;
    const listener = await listenOn(hostAddress);
    try {
      const socketPath = join(dir, "proxy.sock");
      relay = await startDirectNet(socketPath, { resolve: async () => hostAddress });
      const port = listener?.port ?? 1;
      const response = await collectUntilClose(socketPath, `CONNECT host.test:${port} HTTP/1.1\r\nHost: host.test:${port}\r\n\r\n`, 2_000);
      const text = response.data.toString("latin1");
      expect(text).toContain("403 Forbidden");
      expect(text).toContain("OpenCI runner: runner host address");
      expect(text).not.toContain("200 Connection established");
      expect(listener?.connections() ?? 0).toBe(0);
    } finally {
      await listener?.close();
    }
  });
});
