import { statSync } from "node:fs";
import { join } from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { ArchiveError, EnoughArchive, megabytes, TarExtractor, TOO_LARGE } from "./archive.ts";
import type { Config } from "./config.ts";

export class SourceError extends Error {}
export interface RepoRef {
  owner: string;
  name: string;
  sha: string;
}

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const SHA = /^[0-9a-f]{40}$/;
// Long enough for a source at the download cap; run.sh still bounds the whole job.
const FETCH_TIMEOUT_MS = 180_000;
/** The most that is downloaded of an archive over the limit, to find out whether its job needs the archive at all. */
const EARLY_BYTES = 64 * 1024 * 1024;

export function parseRepoRef(repo: string, sha: string): RepoRef {
  const [owner, name, ...extra] = repo.split("/");
  if (!owner || !name || extra.length > 0 || !OWNER.test(owner) || !REPO.test(name) || name === "." || name === "..") {
    throw new SourceError(`invalid repository reference: ${JSON.stringify(repo)}`);
  }
  if (!SHA.test(sha)) throw new SourceError("sha must be a full 40-character lowercase hex commit id");
  return { owner, name, sha };
}

export function resolveRepoRef(repo: string, sha: string, allowlist: ReadonlySet<string>): RepoRef {
  const ref = parseRepoRef(repo, sha);
  if (!allowlist.has(`${ref.owner}/${ref.name}`.toLowerCase())) throw new SourceError(`repository ${ref.owner}/${ref.name} is not on the operator allowlist`);
  return ref;
}

/** A caller-supplied abort (SIGTERM, lost lease, job budget) stops the download with one message per cause. */
function abortedError(signal: AbortSignal): SourceError {
  const reason = signal.reason as { name?: string } | undefined;
  return new SourceError(reason?.name === "TimeoutError" ? "source download aborted at the job budget" : "source download aborted");
}

async function* chunks(reader: ReadableStreamDefaultReader<Uint8Array>, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  const onAbort = (): void => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal?.aborted) onAbort();
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (signal?.aborted) throw abortedError(signal);
      if (done) return;
      yield value;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

const PROXY_VARIABLES = ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY"];
/** A proxy address that cannot hold a login. dispatch/public/openci/run.sh (no_proxy_login) has the same pattern. */
const PLAIN_PROXY = /^((https?|socks(4a?|5h?)?):\/{1,3})?([a-z0-9._-]+|\[[0-9a-f:.]+\])(:[0-9]*)?\/?$/i;

/**
 * What to report of a failed request. bun's own message can hold the proxy's address, password included (issues #515 and #535),
 * so only the error's code or name is kept unless no proxy address can hold a login.
 */
export function requestErrorText(error: unknown): string {
  const { code, name, message } = error as NodeJS.ErrnoException;
  if (PROXY_VARIABLES.every((variable) => PLAIN_PROXY.test(process.env[variable] || "none"))) return message;
  const kind = [code, name].find((text) => typeof text === "string" && /^\w{1,60}$/.test(text)) ?? "unknown error";
  return `${kind} (withheld: the source proxy's address may hold a login)`;
}

/**
 * Streams the archive from GitHub through gunzip into the tar extractor, so neither the download nor the unpacked tree is
 * held in memory. Bytes on the wire count against the download cap as they arrive. False when `enough` (see TarExtractor) ended it early.
 */
export async function fetchArchive(cfg: Pick<Config, "archiveBase" | "limits">, ref: RepoRef, destDir: string, signal?: AbortSignal, enough?: () => boolean): Promise<boolean> {
  if (signal?.aborted) throw abortedError(signal);
  const url = `${cfg.archiveBase}/${ref.owner}/${ref.name}/tar.gz/${ref.sha}`;
  const maxBytes = cfg.limits.maxArchiveBytes;
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, { redirect: "error", signal: signal ? AbortSignal.any([timeout, signal]) : timeout, headers: { "user-agent": "openci-runner" } });
  } catch (e) {
    if (signal?.aborted) throw abortedError(signal);
    throw new SourceError(`source download failed: ${requestErrorText(e)}`);
  }
  if (res.status !== 200 || !res.body) {
    await res.body?.cancel().catch(() => {});
    throw new SourceError(`source download returned HTTP ${res.status}`);
  }
  const declared = Number(res.headers.get("content-length") ?? 0);
  const tooLarge = declared > maxBytes ? new SourceError(`${TOO_LARGE} ${megabytes(declared)} MB compressed, over the ${megabytes(maxBytes)} MB download limit`) : null;
  if (tooLarge && !enough) {
    await res.body.cancel().catch(() => {});
    throw tooLarge;
  }

  const reader = res.body.getReader();
  const extractor = new TarExtractor(destDir, cfg.limits, enough && (() => {
    if (enough()) return true;
    if (tooLarge) throw tooLarge;
    return false;
  }));
  // An archive that will be refused is read only for its workflow files.
  const readCap = tooLarge ? Math.min(maxBytes, EARLY_BYTES) : maxBytes;
  let received = 0;
  const capped = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      received += chunk.byteLength;
      if (received > readCap) done(tooLarge ?? new SourceError(`${TOO_LARGE} more than ${megabytes(maxBytes)} MB compressed, over the download limit`));
      else done(null, chunk);
    },
  });
  const sink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      try {
        extractor.push(chunk);
        done();
      } catch (e) {
        done(e as Error);
      }
    },
  });
  try {
    await pipeline(Readable.from(chunks(reader, signal)), capped, createGunzip(), sink);
    extractor.end();
    if (tooLarge) throw tooLarge;
    return true;
  } catch (e) {
    if (signal?.aborted) throw abortedError(signal);
    if (e instanceof EnoughArchive) return false;
    if (tooLarge) throw tooLarge;
    if (e instanceof SourceError || e instanceof ArchiveError) throw e;
    const code = (e as NodeJS.ErrnoException).code;
    if (typeof code === "string" && code.startsWith("Z_")) throw new ArchiveError(`archive is not valid gzip: ${(e as Error).message}`);
    throw new SourceError(`source download failed: ${requestErrorText(e)}`);
  } finally {
    extractor.abort();
    await reader.cancel().catch(() => {});
  }
}

export async function fetchSource(cfg: Pick<Config, "archiveBase" | "limits">, ref: RepoRef, destDir: string, signal?: AbortSignal): Promise<void> {
  await fetchArchive(cfg, ref, destDir, signal);
  const goMod = statSync(join(destDir, "go.mod"), { throwIfNoEntry: false });
  if (!goMod?.isFile()) throw new SourceError("go.mod not found at the repository root");
}
