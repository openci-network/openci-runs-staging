import { closeSync, existsSync, mkdirSync, openSync, realpathSync, symlinkSync, writeSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import type { Limits } from "./config.ts";

export const TOO_LARGE = "repository is too large for OpenCI:";
export const megabytes = (bytes: number) => {
  const mb = bytes / (1024 * 1024);
  return mb < 10 ? Math.ceil(mb * 10) / 10 : Math.ceil(mb);
};

export class ArchiveError extends Error {}
/** Thrown out of push() when the caller needs no more of the archive. */
export class EnoughArchive extends Error {}

/** git archive sorts by bytes, a directory as if its name ended in "/". Past this key, .github and .openci.yml are complete. */
const LAST_EARLY_KEY = ".openci.yml/";
const byteOrder = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));
/** Links are made at the end, so one of these is missing from the early files. */
const EARLY_LINK = /^(?:\.openci\.yml|\.github\/workflows\/[^/]+\.ya?ml|\.github\/(?:.*\/)?action\.ya?ml)$/i;

export interface ExtractResult {
  entries: number;
  bytes: number;
  /** Symlinks left out because they pointed outside the source tree. */
  skippedLinks: number;
}

const BLOCK = 512;
const MAX_COMPONENT = 255;
const MAX_LINK_HOPS = 40;
const MAX_LINK_STEPS = 4096;
const MAX_PATH = 1024;
const MAX_DEPTH = 64;
const PER_ENTRY_TAR_OVERHEAD = 3 * BLOCK + BLOCK;

const unpackedCap = (limits: ExtractLimits) => `${TOO_LARGE} more than ${megabytes(limits.maxUnpackedBytes)} MB unpacked, over the unpacked limit`;

type ExtractLimits = Pick<Limits, "maxUnpackedBytes" | "maxFileBytes" | "maxEntries">;

function cString(buf: Uint8Array): string {
  const end = buf.indexOf(0);
  return decodeUtf8(end === -1 ? buf : buf.subarray(0, end));
}

function decodeUtf8(buf: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    throw new ArchiveError("archive contains a non-UTF-8 name");
  }
}

function octal(buf: Uint8Array, what: string): number {
  if ((buf[0] ?? 0) & 0x80) throw new ArchiveError(`unsupported base-256 ${what} in tar header`);
  const text = new TextDecoder().decode(buf).replace(/\0.*$/s, "").trim();
  if (text === "") return 0;
  if (!/^[0-7]+$/.test(text)) throw new ArchiveError(`invalid ${what} in tar header`);
  return Number.parseInt(text, 8);
}

function verifyChecksum(header: Uint8Array): void {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0);
  if (sum !== octal(header.subarray(148, 156), "checksum")) throw new ArchiveError("tar header checksum mismatch");
}

function parsePax(data: Uint8Array): Map<string, string> {
  const records = new Map<string, string>();
  let pos = 0;
  while (pos < data.length) {
    const space = data.indexOf(0x20, pos);
    const length = Number(decodeUtf8(data.subarray(pos, space === -1 ? pos : space)));
    if (space === -1 || !Number.isInteger(length) || length <= space - pos + 1 || pos + length > data.length || data[pos + length - 1] !== 0x0a) {
      throw new ArchiveError("malformed pax header");
    }
    const record = decodeUtf8(data.subarray(space + 1, pos + length - 1));
    const eq = record.indexOf("=");
    if (eq < 1) throw new ArchiveError("malformed pax record");
    records.set(record.slice(0, eq), record.slice(eq + 1));
    pos += length;
  }
  return records;
}

function splitEntryPath(raw: string, isDir: boolean): { top: string; rel: string[] } {
  if (raw.length === 0 || raw.length > MAX_PATH) throw new ArchiveError("archive entry path has invalid length");
  if (raw.startsWith("/")) throw new ArchiveError(`absolute path in archive: ${raw}`);
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) throw new ArchiveError(`illegal character in archive path: ${JSON.stringify(raw)}`);
  const parts = raw.split("/");
  if (isDir && parts[parts.length - 1] === "") parts.pop();
  if (parts.length > MAX_DEPTH) throw new ArchiveError("archive path too deep");
  for (const part of parts) {
    if (part === "" || part === "." || part === ".." || part.length > MAX_COMPONENT) {
      throw new ArchiveError(`unsafe archive path: ${raw}`);
    }
  }
  const [top, ...rel] = parts as [string, ...string[]];
  return { top, rel };
}

const MAX_META_BYTES = 1024 * 1024;

type Body =
  | { kind: "file"; fd: number; left: number; path: string }
  | { kind: "meta"; type: "x" | "L"; data: Uint8Array; got: number }
  | { kind: "skip"; left: number };

type PendingLink = { target: string; parent: string; linkname: string };

/** Trie of the accepted link target paths below the extraction root, so resolution never hashes whole paths. */
type LinkNode = { link: string | undefined; children: Map<string, LinkNode> };

function linkNode(root: LinkNode, rootPath: string, target: string, create: boolean): LinkNode | undefined {
  let node = root;
  for (const part of relative(rootPath, target).split(sep)) {
    if (part === "" || part === ".") continue;
    const child = node.children.get(part);
    if (child !== undefined) {
      node = child;
      continue;
    }
    if (!create) return undefined;
    const added: LinkNode = { link: undefined, children: new Map() };
    node.children.set(part, added);
    node = added;
  }
  return node;
}

/**
 * Tar parser fed decompressed bytes in arbitrary chunks. File contents go straight to disk, so memory stays at one
 * header block plus pax/long-name records however large the source is. Every safety check runs per entry.
 */
export class TarExtractor {
  readonly #root: string;
  readonly #limits: ExtractLimits;
  readonly #header = new Uint8Array(BLOCK);
  #headerGot = 0;
  #body: Body | undefined;
  #pad = 0;
  #seen = 0;
  #entries = 0;
  #bytes = 0;
  #top: string | undefined;
  #pendingPax: Map<string, string> | undefined;
  #pendingLongName: string | undefined;
  #terminated = false;
  readonly #links: Array<{ target: string; linkname: string }> = [];
  #skippedLinks = 0;
  #earlyKey = "";
  #enough: (() => boolean) | undefined;

  /** `enough` is asked once, when .github and .openci.yml are on disk; true ends the extraction with EnoughArchive. */
  constructor(destDir: string, limits: ExtractLimits, enough?: () => boolean) {
    this.#enough = enough;
    this.#root = resolve(destDir);
    this.#limits = limits;
    mkdirSync(this.#root, { recursive: true, mode: 0o700 });
  }

  push(chunk: Uint8Array): void {
    // Counting every decompressed byte, padding and trailing zeros included, bounds a gzip bomb even after the end marker.
    this.#seen += chunk.length;
    if (this.#seen > this.#limits.maxUnpackedBytes + (this.#limits.maxEntries + 2) * PER_ENTRY_TAR_OVERHEAD) {
      throw new ArchiveError(unpackedCap(this.#limits));
    }
    let i = 0;
    while (i < chunk.length && !this.#terminated) {
      const body = this.#body;
      if (body) {
        const n = Math.min(body.kind === "meta" ? body.data.length - body.got : body.left, chunk.length - i);
        if (body.kind === "file") {
          writeSync(body.fd, chunk, i, n);
          body.left -= n;
        } else if (body.kind === "meta") {
          body.data.set(chunk.subarray(i, i + n), body.got);
          body.got += n;
        } else body.left -= n;
        i += n;
        if ((body.kind === "meta" ? body.data.length - body.got : body.left) === 0) this.#finishBody(body);
        continue;
      }
      if (this.#pad > 0) {
        const n = Math.min(this.#pad, chunk.length - i);
        this.#pad -= n;
        i += n;
        continue;
      }
      const n = Math.min(BLOCK - this.#headerGot, chunk.length - i);
      this.#header.set(chunk.subarray(i, i + n), this.#headerGot);
      this.#headerGot += n;
      i += n;
      if (this.#headerGot === BLOCK) {
        this.#headerGot = 0;
        this.#onHeader(this.#header);
      }
    }
  }

  end(): ExtractResult {
    if (!this.#terminated) throw new ArchiveError("truncated tar archive");
    if (this.#entries === 0) throw new ArchiveError("archive is empty");
    this.#askEnough();
    // Links are made last, so no later file can be written through one. Each link is resolved the way the kernel
    // will resolve it after extraction, following the links accepted before it, so a chain of relative links
    // cannot walk out of the root through an earlier link.
    const inside = (p: string) => p === this.#root || p.startsWith(this.#root + sep);
    const links: LinkNode = { link: undefined, children: new Map() };
    let accepted: PendingLink[] = [];
    const taken = new Set<string>();
    for (const { target, linkname } of this.#links) {
      const parent = realpathSync(dirname(target));
      if (linkname.startsWith("/") || !inside(parent) || existsSync(target) || taken.has(target)) {
        this.#skippedLinks++;
        continue;
      }
      if (!this.#resolveLink(links, parent, linkname)) {
        this.#skippedLinks++;
        continue;
      }
      taken.add(target);
      (linkNode(links, this.#root, target, true) as LinkNode).link = linkname;
      accepted.push({ target, parent, linkname });
    }
    // A link accepted while its target path was still missing can escape once a later link fills that path in
    // (p -> . makes x -> p/.. resolve to the root's parent), so re-check every link against the whole set and
    // drop the escaping ones until nothing changes.
    for (let dropped = true; dropped; ) {
      dropped = false;
      const survivors: PendingLink[] = [];
      for (const link of accepted) {
        if (this.#resolveLink(links, link.parent, link.linkname)) {
          survivors.push(link);
          continue;
        }
        (linkNode(links, this.#root, link.target, false) as LinkNode).link = undefined;
        this.#skippedLinks++;
        dropped = true;
      }
      accepted = survivors;
    }
    for (const { target, linkname } of accepted) symlinkSync(linkname, target);
    return { entries: this.#entries, bytes: this.#bytes, skippedLinks: this.#skippedLinks };
  }

  /**
   * Whether `linkname` reached from `parent` stays inside the extraction root once the accepted links in the
   * `links` trie exist, following them the way the kernel does; false when it leaves the root, loops or runs long.
   */
  #resolveLink(links: LinkNode, parent: string, linkname: string): boolean {
    const stack: Array<LinkNode | undefined> = [];
    let node: LinkNode | undefined = links;
    for (const part of relative(this.#root, parent).split(sep)) {
      if (part === "") continue;
      node = node?.children.get(part);
      stack.push(node);
    }
    const pending: Array<{ parts: string[]; i: number }> = [];
    let parts = linkname.split("/");
    let i = 0;
    let hops = 0;
    let steps = 0;
    for (;;) {
      if (i >= parts.length) {
        const resume = pending.pop();
        if (resume === undefined) break;
        parts = resume.parts;
        i = resume.i;
        continue;
      }
      if (++steps > MAX_LINK_STEPS) return false;
      const part = parts[i] as string;
      i++;
      if (part === "" || part === ".") continue;
      if (part === "..") {
        if (stack.length === 0) return false;
        stack.pop();
        node = stack.length === 0 ? links : (stack[stack.length - 1] as LinkNode | undefined);
        continue;
      }
      const child = node?.children.get(part);
      const target = child?.link;
      if (target !== undefined) {
        if (++hops > MAX_LINK_HOPS || target.startsWith("/")) return false;
        pending.push({ parts, i });
        parts = target.split("/");
        i = 0;
        continue;
      }
      stack.push(child);
      node = child;
    }
    return true;
  }

  #askEnough(): void {
    const enough = this.#enough;
    this.#enough = undefined;
    if (enough?.()) throw new EnoughArchive();
  }

  /** Closes a half-written file after a failure; the caller deletes the destination. */
  abort(): void {
    if (this.#body?.kind === "file") closeSync(this.#body.fd);
    this.#body = undefined;
  }

  #finishBody(body: Body): void {
    this.#body = undefined;
    if (body.kind === "file") closeSync(body.fd);
    else if (body.kind === "meta" && body.type === "x") {
      this.#pendingPax = parsePax(body.data);
      if (this.#pendingPax.has("size")) throw new ArchiveError("pax size override is not supported");
    } else if (body.kind === "meta") this.#pendingLongName = cString(body.data);
  }

  #startBody(size: number, body: Body | undefined): void {
    this.#pad = Math.ceil(size / BLOCK) * BLOCK - size;
    if (body && size > 0) this.#body = body;
    else if (body) this.#finishBody(body);
  }

  #onHeader(header: Uint8Array): void {
    if (header.every((b) => b === 0)) {
      this.#terminated = true;
      return;
    }
    verifyChecksum(header);
    const size = octal(header.subarray(124, 136), "size");
    const type = String.fromCharCode(header[156] ?? 0);

    if (type === "g") return this.#startBody(size, { kind: "skip", left: size });
    if (type === "x" || type === "L") {
      if (size > MAX_META_BYTES) throw new ArchiveError("tar metadata record is too large");
      return this.#startBody(size, { kind: "meta", type, data: new Uint8Array(size), got: 0 });
    }

    const isDir = type === "5";
    const isFile = type === "0" || type === "\0" || type === "7";
    const isLink = type === "2";
    if (!isDir && !isFile && !isLink) throw new ArchiveError(`unsupported archive entry type ${JSON.stringify(type)} (hard links, devices and fifos are rejected)`);

    const prefix = header.subarray(257, 262).every((b, i) => b === "ustar".charCodeAt(i)) ? cString(header.subarray(345, 500)) : "";
    const name = cString(header.subarray(0, 100));
    const rawPath = this.#pendingPax?.get("path") ?? this.#pendingLongName ?? (prefix ? `${prefix}/${name}` : name);
    const linkname = this.#pendingPax?.get("linkpath") ?? cString(header.subarray(157, 257));
    this.#pendingPax = undefined;
    this.#pendingLongName = undefined;

    if (++this.#entries > this.#limits.maxEntries) {
      throw new ArchiveError(`${TOO_LARGE} more than ${this.#limits.maxEntries} files, over the file-count limit`);
    }
    const { top: entryTop, rel } = splitEntryPath(rawPath, isDir);
    this.#top ??= entryTop;
    if (entryTop !== this.#top) throw new ArchiveError("archive must contain a single top-level directory");
    if (rel.length === 0) {
      if (!isDir) throw new ArchiveError("top-level archive entry must be a directory");
      return this.#startBody(size, { kind: "skip", left: size });
    }

    if (this.#enough) {
      const key = rel.length > 1 || isDir ? `${rel[0]}/` : (rel[0] as string);
      if (byteOrder(key, this.#earlyKey) < 0 || (isLink && EARLY_LINK.test(rel.join("/")))) this.#enough = undefined;
      else if (byteOrder(key, LAST_EARLY_KEY) > 0) this.#askEnough();
      this.#earlyKey = key;
    }

    const target = resolve(this.#root, ...rel);
    if (!target.startsWith(this.#root + sep)) throw new ArchiveError(`archive path escapes destination: ${rawPath}`);

    // run.sh keeps a private umask for its own files; a repository's get the modes a checkout gives them.
    const umask = process.umask(0o022);
    try {
      if (isDir) {
        mkdirSync(target, { recursive: true, mode: 0o755 });
        return this.#startBody(size, { kind: "skip", left: size });
      }
      if (isLink) {
        if (linkname === "" || linkname.length > MAX_PATH || /[\u0000]/.test(linkname)) throw new ArchiveError(`invalid symlink target: ${rawPath}`);
        mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
        this.#links.push({ target, linkname });
        return this.#startBody(size, { kind: "skip", left: size });
      }
      if (size > this.#limits.maxFileBytes) {
        throw new ArchiveError(`${TOO_LARGE} ${rawPath} is ${megabytes(size)} MB, over the ${megabytes(this.#limits.maxFileBytes)} MB per-file limit`);
      }
      this.#bytes += size;
      if (this.#bytes > this.#limits.maxUnpackedBytes) throw new ArchiveError(unpackedCap(this.#limits));
      mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
      const executable = (octal(header.subarray(100, 108), "mode") & 0o111) !== 0;
      const fd = openSync(target, "wx", executable ? 0o755 : 0o644);
      this.#startBody(size, { kind: "file", fd, left: size, path: rawPath });
    } catch (e) {
      if (e instanceof ArchiveError) throw e;
      throw new ArchiveError(`cannot extract ${rawPath}: ${(e as Error).message}`);
    } finally {
      process.umask(umask);
    }
  }
}

/** Whole-buffer form for small archives and tests; the runner streams downloads through TarExtractor instead. */
export function extractTarGz(gz: Uint8Array, destDir: string, limits: ExtractLimits): ExtractResult {
  let tar: Uint8Array;
  try {
    tar = gunzipSync(gz, { maxOutputLength: limits.maxUnpackedBytes + (limits.maxEntries + 2) * PER_ENTRY_TAR_OVERHEAD });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    throw new ArchiveError(code === "ERR_BUFFER_TOO_LARGE" ? unpackedCap(limits) : `archive is not valid gzip: ${(e as Error).message}`);
  }
  const extractor = new TarExtractor(destDir, limits);
  try {
    extractor.push(tar);
    return extractor.end();
  } finally {
    extractor.abort();
  }
}
