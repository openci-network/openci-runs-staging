import { createServer, isIP, type Server, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";

export interface ProxyTarget {
  host: string;
  port: number;
  /** Short-lived proxy credential. It stays on the runner side of the sandbox and is never logged. */
  token: string;
}

export interface ProxyRelay {
  stop(): Promise<void>;
}

export interface ProxyRelayOptions {
  /**
   * How long the upstream may stay silent after the client's read side ended before the relay drops the
   * connection. Defaults to the proxy's own idle tunnel limit; upstream data restarts the wait.
   */
  halfCloseIdleMs?: number;
  /** How recently a waiting tunnel must have got data to be kept when a new connection needs room. Defaults to 1 s. */
  receivingMs?: number;
}

const MAX_CONNECTIONS = 256;
/** The proxy ends an idle tunnel after 60 s (`proxy/proxy.ts` DEFAULT_IDLE_MS); the relay waits the same. */
const HALF_CLOSE_IDLE_MS = 60_000;
/** The proxy refuses a run's further connections (`proxy/proxy.ts` DEFAULT_MAX_CONNECTIONS). */
const RUN_CONNECTIONS = 32;
/** A tunnel that got data this recently, after its client ended, is receiving its answer and is not dropped for a new connection. */
const RECEIVING_MS = 1_000;

/**
 * Runs the sandbox's only way out: a unix socket on the host that opens a TLS connection to the OpenCI proxy,
 * sends the `OPENCI1 <token>` preamble and then copies bytes both ways, so the sandbox keeps its empty network namespace.
 */
export async function startProxyRelay(
  socketPath: string,
  target: ProxyTarget,
  extraCa?: string,
  options: ProxyRelayOptions = {},
): Promise<ProxyRelay> {
  const halfCloseIdleMs = options.halfCloseIdleMs ?? HALF_CLOSE_IDLE_MS;
  const receivingMs = options.receivingMs ?? RECEIVING_MS;
  const live = new Set<Socket>();
  /** Open connections to the proxy. */
  const upstreams = new Set<Socket>();
  /** Tunnels whose client ended, by their abort, in that order: when data last came after the end, -Infinity if never. */
  const waiting = new Map<() => void, number>();
  /**
   * A client that closed completely looks the same as one that only stopped sending, so both wait for an answer. Only when
   * a new connection would exceed the run's limit, one waiting tunnel makes room: the first that got nothing since its
   * client ended, else the one silent for longest.
   */
  const makeRoom = (): void => {
    if (upstreams.size < RUN_CONNECTIONS) return;
    let longestSilent: (() => void) | null = null;
    let since = Infinity;
    for (const [drop, lastDataMs] of waiting) {
      if (lastDataMs >= since) continue;
      longestSilent = drop;
      since = lastDataMs;
    }
    if (performance.now() - since >= receivingMs) longestSilent?.();
  };
  // A sandbox client may half-close its request side (FIN) right after CONNECT and still expect the response,
  // so the server keeps the client's writable side open after its readable side ends.
  const server: Server = createServer({ allowHalfOpen: true }, (client) => {
    // Track the client before TLS setup so a synchronous tlsConnect failure can neither escape as an
    // uncaught exception nor leave the client open past stop().
    live.add(client);
    let upstream: Socket | null = null;
    let answerTimer: ReturnType<typeof setTimeout> | null = null;
    const clearAnswerTimer = (): void => {
      if (answerTimer) clearTimeout(answerTimer);
      answerTimer = null;
      waiting.delete(abort);
    };
    const release = (): void => {
      clearAnswerTimer();
      live.delete(client);
      if (upstream) {
        live.delete(upstream);
        upstreams.delete(upstream);
      }
    };
    const abort = (): void => {
      clearAnswerTimer();
      client.destroy();
      upstream?.destroy();
      release();
    };
    // A client that vanished (reset, killed) is indistinguishable from a half-closed one here and only a write
    // finds out, so the answer owed to a half-closed client is awaited for the proxy's idle limit at most;
    // bytes from the upstream restart the wait, so a slow but living answer is never cut.
    const waitForAnswer = (lastDataMs: number): void => {
      if (!upstream || upstream.destroyed) return;
      clearAnswerTimer();
      answerTimer = setTimeout(abort, halfCloseIdleMs);
      waiting.set(abort, lastDataMs);
    };
    client.on("error", abort);
    client.on("end", () => waitForAnswer(-Infinity));
    client.on("close", () => {
      // The client is gone, so nothing is left to drain; drop its upstream too.
      upstream?.destroy();
      release();
    });
    makeRoom();
    let conn: Socket;
    try {
      conn = tlsConnect({
        host: target.host,
        port: target.port,
        // SNI cannot be an IP address; IP-literal proxy hosts connect without it.
        ...(isIP(target.host) ? {} : { servername: target.host }),
        ...(extraCa ? { ca: extraCa } : {}),
      });
    } catch {
      abort();
      return;
    }
    upstream = conn;
    live.add(conn);
    upstreams.add(conn);
    conn.on("data", () => {
      if (answerTimer) waitForAnswer(performance.now());
    });
    conn.on("error", abort);
    conn.on("close", () => {
      // A clean upstream close ends the piped client response and lets queued bytes drain.
      clearAnswerTimer();
      live.delete(conn);
      upstreams.delete(conn);
      if (!client.destroyed) client.end();
    });
    conn.once("secureConnect", () => {
      conn.write(`OPENCI1 ${target.token}\n`);
      // A client half-close only ends the request direction: the TLS upstream cannot half-close, and
      // ending it would tear the tunnel down before the response arrives.
      client.pipe(conn, { end: false });
      conn.pipe(client);
    });
  });
  server.maxConnections = MAX_CONNECTIONS;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  return {
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of live) socket.destroy();
      }),
  };
}

/** Runs inside the sandbox under the mounted Bun: loopback 127.0.0.1:PORT to the bound relay socket. */
export const PROXY_FORWARDER_SOURCE = `const net = require("node:net");
net.createServer({ allowHalfOpen: true }, (client) => {
  const relay = net.connect("/run/openci-proxy.sock");
  const abort = () => { client.destroy(); relay.destroy(); };
  client.on("error", abort).on("close", abort);
  relay.on("error", abort);
  // A clean relay close ends the client's response and lets the pipe drain the queued bytes.
  relay.on("close", () => { if (!client.destroyed) client.end(); });
  client.pipe(relay);
  relay.pipe(client);
}).listen(Number(process.argv[2]), "127.0.0.1", () => require("node:fs").writeFileSync(process.argv[3], ""));
`;
