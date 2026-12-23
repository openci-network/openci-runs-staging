import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export interface TarEntry {
  name: string;
  type?: string;
  data?: string | Uint8Array;
  mode?: number;
  linkname?: string;
  pax?: Record<string, string>;
  corruptChecksum?: boolean;
}

function field(buf: Uint8Array, offset: number, length: number, value: string): void {
  buf.set(new TextEncoder().encode(value).subarray(0, length), offset);
}

function header(name: string, type: string, size: number, mode: number, linkname = "", corruptChecksum = false): Uint8Array {
  const h = new Uint8Array(512);
  field(h, 0, 100, name);
  field(h, 100, 8, `${mode.toString(8).padStart(7, "0")}\0`);
  field(h, 108, 8, "0000000\0");
  field(h, 116, 8, "0000000\0");
  field(h, 124, 12, `${size.toString(8).padStart(11, "0")}\0`);
  field(h, 136, 12, "00000000000\0");
  h.fill(0x20, 148, 156);
  field(h, 156, 1, type);
  field(h, 157, 100, linkname);
  field(h, 257, 6, "ustar\0");
  field(h, 263, 2, "00");
  const sum = h.reduce((a, b) => a + b, 0) + (corruptChecksum ? 1 : 0);
  field(h, 148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
  return h;
}

function padded(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.ceil(data.length / 512) * 512);
  out.set(data);
  return out;
}

function paxData(records: Record<string, string>): Uint8Array {
  let body = "";
  for (const [key, value] of Object.entries(records)) {
    const rest = ` ${key}=${value}\n`;
    let len = rest.length + 1;
    while (`${len}${rest}`.length !== len) len = `${len}${rest}`.length;
    body += `${len}${rest}`;
  }
  return new TextEncoder().encode(body);
}

export function buildTar(entries: readonly TarEntry[]): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  for (const entry of entries) {
    if (entry.type === "g") {
      const data = paxData(entry.pax ?? {});
      parts.push(header(entry.name, "g", data.length, 0o644), padded(data));
      continue;
    }
    if (entry.pax) {
      const data = paxData(entry.pax);
      parts.push(header("PaxHeader", "x", data.length, 0o644), padded(data));
    }
    const type = entry.type ?? (entry.name.endsWith("/") ? "5" : "0");
    const data = typeof entry.data === "string" ? new TextEncoder().encode(entry.data) : (entry.data ?? new Uint8Array());
    parts.push(header(entry.name, type, type === "0" ? data.length : 0, entry.mode ?? (type === "5" ? 0o755 : 0o644), entry.linkname, entry.corruptChecksum));
    if (type === "0") parts.push(padded(data));
  }
  parts.push(new Uint8Array(1024));
  return new Uint8Array(Buffer.concat(parts));
}

export function buildTarGz(entries: readonly TarEntry[]): Uint8Array<ArrayBuffer> {
  return Bun.gzipSync(buildTar(entries));
}

export function dirEntries(dir: string, top: string): TarEntry[] {
  const out: TarEntry[] = [{ name: `${top}/` }];
  const walk = (current: string): void => {
    for (const name of readdirSync(current).sort()) {
      const full = join(current, name);
      const rel = `${top}/${relative(dir, full)}`;
      if (statSync(full).isDirectory()) {
        out.push({ name: `${rel}/` });
        walk(full);
      } else {
        out.push({ name: rel, data: readFileSync(full) });
      }
    }
  };
  walk(dir);
  return out;
}
