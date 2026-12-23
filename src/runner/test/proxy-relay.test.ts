import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROXY_FORWARDER_SOURCE, startProxyRelay, type ProxyRelay } from "../src/proxy-relay.ts";
import { fakeTlsProxy, type FakeProxy } from "./helpers/fake-proxy.ts";

const PREAMBLE = "OPENCI1 test-token_1.2\n";

const dialed = (path: string): Promise<Socket> =>
  new Promise((resolve, reject) => {
    const socket = connect(path);
    socket.once("connect", () => resolve(socket)).once("error", reject);
  });

const readExactly = (socket: Socket, bytes: number): Promise<Buffer> =>
  new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      total += chunk.length;
      if (total >= bytes) resolve(Buffer.concat(chunks));
    });
  });

const closed = (socket: Socket): Promise<void> => new Promise((resolve) => socket.once("close", () => resolve()));

const unusedPort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") return reject(new Error("no port assigned"));
      const { port } = address;
      server.close(() => resolve(port));
    });
  });

const waitUntil = async (ready: () => boolean, ms = 2000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("condition was not met in time");
    await Bun.sleep(10);
  }
};

/** Runs the real sandbox forwarder (`PROXY_FORWARDER_SOURCE`) against the relay socket, with only its fixed socket path replaced. */
const startForwarder = async (dir: string, relayPath: string): Promise<{ port: number; stop: () => void }> => {
  const script = join(dir, "forwarder.js");
  writeFileSync(script, PROXY_FORWARDER_SOURCE.replace("/run/openci-proxy.sock", relayPath));
  const ready = join(dir, "forwarder.ready");
  const port = await unusedPort();
  const child = Bun.spawn([process.execPath, script, String(port), ready], { stdout: "ignore", stderr: "ignore" });
  await waitUntil(() => existsSync(ready), 5000);
  return { port, stop: () => child.kill() };
};

describe("proxy relay", () => {
  let dir: string;
  let proxy: FakeProxy;
  let relay: ProxyRelay | null = null;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-relay-")));
  });
  afterEach(async () => {
    await relay?.stop();
    relay = null;
    await proxy.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const target = () => ({ host: "localhost", port: proxy.port, token: "test-token_1.2" });

  test("sends the OPENCI1 preamble first, then the client's bytes, and returns the proxy's reply", async () => {
    proxy = await fakeTlsProxy((_chunk, reply, all) => {
      if (all.toString().endsWith("\r\n\r\n")) reply("HTTP/1.1 200 Connection established\r\n\r\n");
    });
    const socketPath = join(dir, "relay.sock");
    relay = await startProxyRelay(socketPath, target(), proxy.ca);
    const client = await dialed(socketPath);
    const reply = readExactly(client, 39);
    client.write("CONNECT registry.example:443 HTTP/1.1\r\nHost: registry.example:443\r\n\r\n");
    expect((await reply).toString()).toBe("HTTP/1.1 200 Connection established\r\n\r\n");
    expect(proxy.received).toHaveLength(1);
    expect(proxy.received[0]?.toString()).toBe(`${PREAMBLE}CONNECT registry.example:443 HTTP/1.1\r\nHost: registry.example:443\r\n\r\n`);
    client.destroy();
  });

  test("passes binary payloads through unchanged in both directions", async () => {
    proxy = await fakeTlsProxy((chunk, reply, all) => {
      const preamble = Buffer.byteLength(PREAMBLE);
      const payload = chunk.subarray(all.length === chunk.length ? preamble : 0);
      if (payload.length > 0) reply(payload);
    });
    const socketPath = join(dir, "relay.sock");
    relay = await startProxyRelay(socketPath, target(), proxy.ca);
    const payload = Buffer.from(crypto.getRandomValues(new Uint8Array(3 * 1024 * 1024)));
    const client = await dialed(socketPath);
    const echoed = readExactly(client, payload.length);
    client.write(payload);
    expect((await echoed).subarray(0, payload.length).equals(payload)).toBe(true);
    expect(proxy.received[0]?.subarray(0, Buffer.byteLength(PREAMBLE)).toString()).toBe(PREAMBLE);
    client.destroy();
  });

  test("delivers the full response body when the upstream closes cleanly before the client drains it", async () => {
    const payload = Buffer.alloc(1024 * 1024, 0x42);
    proxy = await fakeTlsProxy((_chunk, reply, all, end) => {
      if (!all.toString().endsWith("\r\n\r\n")) return;
      reply(payload);
      end();
    });
    const socketPath = join(dir, "relay.sock");
    relay = await startProxyRelay(socketPath, target(), proxy.ca);
    const client = await dialed(socketPath);
    let received = 0;
    client.on("data", (chunk: Buffer) => {
      received += chunk.length;
      // Read slowly so the upstream close lands while response bytes are still queued in the relay.
      client.pause();
      setTimeout(() => client.resume(), 1);
    });
    client.on("error", () => {});
    const done = closed(client);
    client.write("CONNECT registry.example:443 HTTP/1.1\r\nHost: registry.example:443\r\n\r\n");
    await done;
    expect(received).toBe(payload.length);
  });

  test("handles several connections at once, each with its own preamble", async () => {
    proxy = await fakeTlsProxy((_chunk, reply, all) => {
      const body = all.toString().slice(PREAMBLE.length);
      if (/^hello-\d$/.test(body)) reply(`echo:${body}`);
    });
    const socketPath = join(dir, "relay.sock");
    relay = await startProxyRelay(socketPath, target(), proxy.ca);
    const clients = await Promise.all([1, 2, 3].map(() => dialed(socketPath)));
    const replies = clients.map((c, i) => {
      const reply = readExactly(c, `echo:hello-${i}`.length);
      c.write(`hello-${i}`);
      return reply;
    });
    expect((await Promise.all(replies)).map((b) => b.toString()).sort()).toEqual(["echo:hello-0", "echo:hello-1", "echo:hello-2"]);
    expect(proxy.received.map((b) => b.toString().split("\n")[0])).toEqual([PREAMBLE.trim(), PREAMBLE.trim(), PREAMBLE.trim()]);
    for (const c of clients) c.destroy();
  });

  test("an untrusted proxy certificate cuts the client off and no preamble or token is ever sent", async () => {
    proxy = await fakeTlsProxy(() => {});
    const socketPath = join(dir, "relay.sock");
    relay = await startProxyRelay(socketPath, target());
    const client = await dialed(socketPath);
    client.on("error", () => {});
    client.write("CONNECT registry.example:443 HTTP/1.1\r\n\r\n");
    await closed(client);
    expect(proxy.received.every((b) => b.length === 0)).toBe(true);
    // The relay did connect, and every byte it sent before giving up was TLS: no plaintext preamble or token.
    expect(proxy.raw.length).toBeGreaterThan(0);
    const sent = Buffer.concat(proxy.raw).toString("latin1");
    expect(sent).not.toContain("OPENCI1");
    expect(sent).not.toContain("test-token");
  });

  test("an IP-literal proxy host connects without SNI and stop drops the open client", async () => {
    proxy = await fakeTlsProxy((_chunk, reply, all) => {
      if (all.toString().endsWith("\r\n\r\n")) reply("HTTP/1.1 200 Connection established\r\n\r\n");
    }, { san: "IP:127.0.0.1" });
    const socketPath = join(dir, "relay.sock");
    relay = await startProxyRelay(socketPath, { host: "127.0.0.1", port: proxy.port, token: "test-token_1.2" }, proxy.ca);
    const client = await dialed(socketPath);
    client.on("error", () => {});
    const reply = readExactly(client, 39);
    client.write("CONNECT registry.example:443 HTTP/1.1\r\nHost: registry.example:443\r\n\r\n");
    expect((await reply).toString()).toBe("HTTP/1.1 200 Connection established\r\n\r\n");
    expect(proxy.received).toHaveLength(1);
    expect(proxy.received[0]?.toString()).toBe(`${PREAMBLE}CONNECT registry.example:443 HTTP/1.1\r\nHost: registry.example:443\r\n\r\n`);
    const gone = closed(client);
    await relay.stop();
    relay = null;
    await gone;
  });

  test("an IP-literal proxy host whose upstream refuses the connection still lets stop resolve", async () => {
    const socketPath = join(dir, "relay.sock");
    const port = await unusedPort();
    relay = await startProxyRelay(socketPath, { host: "127.0.0.1", port, token: "test-token_1.2" });
    const client = await dialed(socketPath);
    client.on("error", () => {});
    await closed(client);
    await relay.stop();
    relay = null;
    await expect(dialed(socketPath)).rejects.toThrow();
  });

  test("stopping the relay drops open connections and removes the socket", async () => {
    proxy = await fakeTlsProxy(() => {});
    const socketPath = join(dir, "relay.sock");
    relay = await startProxyRelay(socketPath, target(), proxy.ca);
    const client = await dialed(socketPath);
    client.on("error", () => {});
    const gone = closed(client);
    await relay.stop();
    relay = null;
    await gone;
    await expect(dialed(socketPath)).rejects.toThrow();
  });

  test("delivers the full response to a client that half-closes after CONNECT", async () => {
    const payload = Buffer.alloc(1024 * 1024, 0x43);
    proxy = await fakeTlsProxy((_chunk, reply, all, end) => {
      if (!all.toString().endsWith("\r\n\r\n")) return;
      reply("HTTP/1.1 200 Connection established\r\n\r\n");
      setTimeout(() => {
        reply(payload);
        end();
      }, 20);
    });
    const socketPath = join(dir, "relay.sock");
    relay = await startProxyRelay(socketPath, target(), proxy.ca);
    const client = await dialed(socketPath);
    const received: Buffer[] = [];
    client.on("data", (chunk: Buffer) => received.push(chunk));
    client.on("error", () => {});
    const done = closed(client);
    client.write("CONNECT registry.example:443 HTTP/1.1\r\nHost: registry.example:443\r\n\r\n");
    // The sandbox client ends its request side while the upstream answer is still on its way.
    client.end();
    await done;
    expect(Buffer.concat(received).length).toBe(39 + payload.length);
  });

  test("the sandbox forwarder delivers the full response to a half-closed client and leaves keep-open clients unchanged", async () => {
    const payload = Buffer.alloc(1024 * 1024, 0x44);
    proxy = await fakeTlsProxy((_chunk, reply, all, end) => {
      if (!all.toString().endsWith("\r\n\r\n")) return;
      reply("HTTP/1.1 200 Connection established\r\n\r\n");
      setTimeout(() => {
        reply(payload);
        end();
      }, 20);
    });
    const socketPath = join(dir, "relay.sock");
    relay = await startProxyRelay(socketPath, target(), proxy.ca);
    const forwarder = await startForwarder(dir, socketPath);
    const attempt = (halfClose: boolean): Promise<number> =>
      new Promise((resolve, reject) => {
        let received = 0;
        const client = connect(forwarder.port, "127.0.0.1", () => {
          client.write("CONNECT registry.example:443 HTTP/1.1\r\nHost: registry.example:443\r\n\r\n");
          if (halfClose) client.end();
        });
        client.on("data", (chunk: Buffer) => {
          received += chunk.length;
        });
        client.on("error", () => {});
        const guard = setTimeout(() => {
          client.destroy();
          reject(new Error("client did not close"));
        }, 5000);
        client.on("close", () => {
          clearTimeout(guard);
          resolve(received);
        });
      });
    try {
      expect(await attempt(true)).toBe(39 + payload.length);
      expect(await attempt(false)).toBe(39 + payload.length);
    } finally {
      forwarder.stop();
    }
  });

  test("a slow response still reaches a half-closed client to the last byte", async () => {
    const parts = 10;
    const partSize = 20_000;
    let answered = false;
    proxy = await fakeTlsProxy((_chunk, reply, all, end) => {
      if (answered || !all.toString().endsWith("\r\n\r\n")) return;
      answered = true;
      reply("HTTP/1.1 200 Connection established\r\n\r\n");
      // 600 ms in total, four times the 150 ms idle limit, but the upstream never stays quiet that long:
      // 60 ms between writes leaves a 90 ms margin inside the idle limit for an event-loop stall.
      for (let i = 0; i < parts; i += 1) {
        setTimeout(() => {
          reply(Buffer.alloc(partSize, 0x61 + i));
          if (i === parts - 1) end();
        }, 60 * (i + 1));
      }
    });
    const socketPath = join(dir, "relay.sock");
    relay = await startProxyRelay(socketPath, target(), proxy.ca, { halfCloseIdleMs: 150 });
    const client = await dialed(socketPath);
    const received: Buffer[] = [];
    client.on("data", (chunk: Buffer) => received.push(chunk));
    client.on("error", () => {});
    const done = closed(client);
    client.write("CONNECT registry.example:443 HTTP/1.1\r\nHost: registry.example:443\r\n\r\n");
    client.end();
    await done;
    expect(Buffer.concat(received).length).toBe(39 + parts * partSize);
  });

  test("a half-closed client whose upstream never answers is dropped once the idle limit passes", async () => {
    proxy = await fakeTlsProxy(() => {});
    const socketPath = join(dir, "relay.sock");
    relay = await startProxyRelay(socketPath, target(), proxy.ca, { halfCloseIdleMs: 80 });
    const client = await dialed(socketPath);
    client.on("error", () => {});
    const gone = closed(client);
    client.write("CONNECT registry.example:443 HTTP/1.1\r\nHost: registry.example:443\r\n\r\n");
    client.end();
    await gone;
    await waitUntil(() => proxy.open() === 0);
    expect(proxy.open()).toBe(0);
  });

  describe("clients that ended while the upstream stays silent, like a keep-alive server", () => {
    const CONNECT = "CONNECT registry.example:443 HTTP/1.1\r\nHost: registry.example:443\r\n\r\n";
    const ESTABLISHED = "HTTP/1.1 200 Connection established\r\n\r\n";
    /** `proxy/proxy.ts` DEFAULT_MAX_CONNECTIONS: the real proxy closes a run's further connections without an answer. */
    const RUN_CONNECTIONS = 32;
    interface Tunnel { client: Socket; text: () => string; gone: Promise<void> }
    let socketPath: string;
    let upstreams: Array<{ reply: (data: Buffer | string) => void; end: () => void }>;

    beforeEach(async () => {
      upstreams = [];
      proxy = await fakeTlsProxy((_chunk, reply, all, end) => {
        if (!all.toString().endsWith("\r\n\r\n")) return;
        if (proxy.open() > RUN_CONNECTIONS) return end();
        upstreams.push({ reply, end });
        reply(ESTABLISHED);
      });
      socketPath = join(dir, "relay.sock");
      relay = await startProxyRelay(socketPath, target(), proxy.ca);
    });

    /** Opens a tunnel; null when the proxy refused it. */
    const open = async (): Promise<Tunnel | null> => {
      const client = connect({ path: socketPath, allowHalfOpen: true });
      client.on("error", () => {});
      const chunks: Buffer[] = [];
      const text = (): string => Buffer.concat(chunks).toString().slice(ESTABLISHED.length);
      const gone = closed(client);
      const established = new Promise<boolean>((resolve) => {
        client.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          if (Buffer.concat(chunks).length >= ESTABLISHED.length) resolve(true);
        });
        client.on("end", () => resolve(false));
        client.on("close", () => resolve(false));
      });
      client.write(CONNECT);
      if (await established) return { client, text, gone };
      client.destroy();
      return null;
    };
    const halfClosed = async (): Promise<Tunnel> => {
      const tunnel = await open();
      if (!tunnel) throw new Error("the proxy refused the tunnel");
      tunnel.client.on("end", () => tunnel.client.destroy());
      tunnel.client.end();
      return tunnel;
    };

    test("100 tunnels opened and closed one after another all succeed", async () => {
      let succeeded = 0;
      for (let i = 0; i < 100; i += 1) {
        const tunnel = await open();
        if (tunnel) succeeded += 1;
        tunnel?.client.destroy();
      }
      expect(succeeded).toBe(100);
    });

    test("one half-closed client gets its whole answer although eight others closed after it", async () => {
      const payload = "x".repeat(1024 * 1024);
      const tunnel = await halfClosed();
      for (let i = 0; i < 8; i += 1) (await open())?.client.destroy();
      upstreams[0]?.reply(payload);
      upstreams[0]?.end();
      await tunnel.gone;
      expect(tunnel.text().length).toBe(payload.length);
    });

    test("at the run's limit a new client drops only the waiting one silent for longest, not one that is receiving", async () => {
      const waiting: Tunnel[] = [];
      for (let i = 0; i < 3; i += 1) waiting.push(await halfClosed());
      const inUse: Array<Tunnel | null> = [];
      for (let i = 3; i < RUN_CONNECTIONS; i += 1) inUse.push(await open());
      // The first to wait is receiving, so the second one is now the one silent for longest.
      upstreams[0]?.reply("part,");
      await waitUntil(() => waiting[0]?.text() === "part,");
      inUse.push(await open());
      expect(inUse.every((tunnel) => tunnel !== null)).toBe(true);
      await waitUntil(() => waiting[1]?.client.destroyed === true);
      for (const upstream of upstreams) {
        upstream.reply("answer");
        upstream.end();
      }
      await Promise.all(waiting.map((tunnel) => tunnel.gone));
      expect(waiting.map((tunnel) => tunnel.text())).toEqual(["part,answer", "", "answer"]);
      await waitUntil(() => inUse.every((tunnel) => tunnel?.text() === "answer"));
    });

    const restartRelay = async (receivingMs: number): Promise<void> => {
      await relay?.stop();
      relay = await startProxyRelay(socketPath, target(), proxy.ca, { receivingMs });
    };

    test("a client that got nothing since it ended makes room before one that got data and ended earlier", async () => {
      // 0: data that has already come protects nobody, so only the order decides.
      await restartRelay(0);
      const receiving = await halfClosed();
      upstreams[0]?.reply("part,");
      await waitUntil(() => receiving.text() === "part,");
      const silent = await halfClosed();
      for (let i = 2; i < RUN_CONNECTIONS; i += 1) await open();
      expect(await open()).not.toBeNull();
      await waitUntil(() => silent.client.destroyed);
      upstreams[0]?.reply("answer");
      upstreams[0]?.end();
      await receiving.gone;
      expect(receiving.text()).toBe("part,answer");
    });

    test("with every connection in use a new client is refused and the others go on", async () => {
      const inUse: Array<Tunnel | null> = [];
      for (let i = 0; i < RUN_CONNECTIONS; i += 1) inUse.push(await open());
      expect(await open()).toBeNull();
      for (const upstream of upstreams) upstream.reply("answer");
      await waitUntil(() => inUse.every((tunnel) => tunnel?.text() === "answer"));
    });

    test("waiting clients that are all receiving are kept and the new client is refused", async () => {
      await restartRelay(60_000);
      const waiting: Tunnel[] = [];
      for (let i = 0; i < RUN_CONNECTIONS; i += 1) waiting.push(await halfClosed());
      for (const upstream of upstreams) upstream.reply("part,");
      await waitUntil(() => waiting.every((tunnel) => tunnel.text() === "part,"));
      expect(await open()).toBeNull();
      for (const upstream of upstreams) {
        upstream.reply("answer");
        upstream.end();
      }
      await Promise.all(waiting.map((tunnel) => tunnel.gone));
      expect(waiting.every((tunnel) => tunnel.text() === "part,answer")).toBe(true);
    });
  });

  test("an abrupt disconnect after CONNECT leaves no connection open", async () => {
    proxy = await fakeTlsProxy(() => {});
    const socketPath = join(dir, "relay.sock");
    relay = await startProxyRelay(socketPath, target(), proxy.ca, { halfCloseIdleMs: 80 });
    const client = await dialed(socketPath);
    client.on("error", () => {});
    client.write("CONNECT registry.example:443 HTTP/1.1\r\nHost: registry.example:443\r\n\r\n");
    await waitUntil(() => proxy.open() === 1);
    client.destroy();
    await waitUntil(() => proxy.open() === 0);
    expect(proxy.open()).toBe(0);
  });

  test("a reply written to a client that already vanished drops the connection without waiting for the idle limit", async () => {
    proxy = await fakeTlsProxy((_chunk, reply, all) => {
      if (!all.toString().endsWith("\r\n\r\n")) return;
      setTimeout(() => reply("HTTP/1.1 200 Connection established\r\n\r\n"), 100);
    });
    const socketPath = join(dir, "relay.sock");
    // The default 60 s idle limit is far away, so only the failed write can end this connection this fast.
    relay = await startProxyRelay(socketPath, target(), proxy.ca);
    const client = await dialed(socketPath);
    client.on("error", () => {});
    client.write("CONNECT registry.example:443 HTTP/1.1\r\nHost: registry.example:443\r\n\r\n");
    await waitUntil(() => proxy.open() === 1);
    client.destroy();
    await waitUntil(() => proxy.open() === 0, 1000);
    expect(proxy.open()).toBe(0);
  });

  test("stopping the relay ends a half-closed client whose upstream never answers", async () => {
    proxy = await fakeTlsProxy(() => {});
    const socketPath = join(dir, "relay.sock");
    relay = await startProxyRelay(socketPath, target(), proxy.ca);
    const client = await dialed(socketPath);
    client.on("error", () => {});
    const gone = closed(client);
    client.write("CONNECT registry.example:443 HTTP/1.1\r\nHost: registry.example:443\r\n\r\n");
    client.end();
    await waitUntil(() => proxy.open() === 1);
    await relay.stop();
    relay = null;
    await gone;
    await waitUntil(() => proxy.open() === 0);
    await expect(dialed(socketPath)).rejects.toThrow();
  });

  test("half-closed connections that are dropped all end and leave no open upstream socket", async () => {
    proxy = await fakeTlsProxy((_chunk, reply, all) => {
      if (all.toString("latin1").includes("marker:ok")) reply("HTTP/1.1 200 Connection established\r\n\r\n");
    });
    const socketPath = join(dir, "relay.sock");
    relay = await startProxyRelay(socketPath, target(), proxy.ca, { halfCloseIdleMs: 60 });
    const silent = await Promise.all(Array.from({ length: 16 }, () => dialed(socketPath)));
    const gone = silent.map((client) => closed(client));
    for (const client of silent) {
      client.on("error", () => {});
      client.write("CONNECT registry.example:443 HTTP/1.1\r\nHost: registry.example:443\r\n\r\n");
      client.end();
    }
    await Promise.all(gone);
    await waitUntil(() => proxy.open() === 0);
    expect(proxy.open()).toBe(0);
    // Each dropped connection's sockets are gone, so the relay still serves a fresh client.
    const fresh = await dialed(socketPath);
    fresh.on("error", () => {});
    const reply = readExactly(fresh, 39);
    fresh.write("CONNECT marker:ok HTTP/1.1\r\nHost: marker:ok\r\n\r\n");
    expect((await reply).toString()).toBe("HTTP/1.1 200 Connection established\r\n\r\n");
    fresh.destroy();
  });
});
