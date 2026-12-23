import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect as netConnect, createServer as netServer, type Server as NetServer, type Socket } from "node:net";
import { createServer as tlsServer, type Server as TlsServer } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform } from "node:stream";

export interface FakeProxyOptions {
  /** subjectAltName for the throwaway certificate; defaults to DNS:localhost. */
  san?: string;
}

export interface FakeProxy {
  port: number;
  ca: string;
  caFile: string;
  /** Decrypted bytes each TLS connection sent, in arrival order of the connections. */
  received: Buffer[];
  /** Raw bytes each TCP connection sent before and during the TLS handshake, in arrival order. */
  raw: Buffer[];
  /** Number of TLS connections the fake proxy still has open. */
  open(): number;
  close(): Promise<void>;
}

/** A TLS server with a throwaway self-signed certificate for `options.san` (default `localhost`); `onData` sees each chunk plus everything the connection sent so far and decides how it answers. */
export async function fakeTlsProxy(onData: (chunk: Buffer, reply: (data: Buffer | string) => void, all: Buffer, end: () => void) => void, options: FakeProxyOptions = {}): Promise<FakeProxy> {
  const dir = mkdtempSync(join(tmpdir(), "openci-fake-proxy-"));
  const cert = join(dir, "cert.pem");
  const key = join(dir, "key.pem");
  const gen = Bun.spawn(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key, "-out", cert, "-subj", "/CN=localhost", "-days", "1", "-addext", `subjectAltName=${options.san ?? "DNS:localhost"}`], { stdout: "ignore", stderr: "pipe", stdin: "ignore" });
  if ((await gen.exited) !== 0) throw new Error(`openssl failed: ${await new Response(gen.stderr).text()}`);
  const received: Buffer[] = [];
  const raw: Buffer[] = [];
  const sockets = new Set<Socket>();
  const tlsSockets = new Set<Socket>();
  const inner: TlsServer = tlsServer({ cert: readFileSync(cert), key: readFileSync(key) }, (socket) => {
    sockets.add(socket);
    tlsSockets.add(socket);
    const index = received.push(Buffer.alloc(0)) - 1;
    socket.on("data", (chunk: Buffer) => {
      received[index] = Buffer.concat([received[index] as Buffer, chunk]);
      onData(chunk, (data) => socket.write(data), received[index] as Buffer, () => socket.end());
    });
    socket.on("error", () => {});
    socket.on("close", () => tlsSockets.delete(socket));
  });
  await new Promise<void>((resolve) => inner.listen(0, "127.0.0.1", resolve));
  const innerAddress = inner.address();
  if (innerAddress === null || typeof innerAddress === "string") throw new Error("fake proxy has no port");
  // Every byte the client sends crosses this TCP hop first, so bytes sent before or without a TLS
  // handshake (such as a premature OPENCI1 preamble) are recorded here and nowhere else.
  const front: NetServer = netServer((client) => {
    const index = raw.push(Buffer.alloc(0)) - 1;
    const upstream = netConnect(innerAddress.port, "127.0.0.1");
    sockets.add(client).add(upstream);
    const tap = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        raw[index] = Buffer.concat([raw[index] as Buffer, chunk]);
        callback(null, chunk);
      },
    });
    client.on("error", () => {}).on("close", () => upstream.destroy());
    upstream.on("error", () => {}).on("close", () => client.destroy());
    tap.on("error", () => {});
    client.pipe(tap).pipe(upstream);
    upstream.pipe(client);
  });
  await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
  const address = front.address();
  if (address === null || typeof address === "string") throw new Error("fake proxy has no port");
  return {
    port: address.port,
    ca: readFileSync(cert, "utf8"),
    caFile: cert,
    received,
    raw,
    open: () => tlsSockets.size,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        front.close(() => {
          inner.close(() => {
            rmSync(dir, { recursive: true, force: true });
            resolve();
          });
        });
      }),
  };
}
