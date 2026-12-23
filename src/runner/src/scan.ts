import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { TreeFile } from "./tree.ts";

export interface Finding {
  rule: string;
  path: string;
}

interface ContentRule {
  rule: string;
  pattern: RegExp;
}

interface CompiledRule {
  rule: string;
  plain: RegExp;
  regex: RegExp;
  // True for rules with an unbounded `[\s_-]*` gap, whose match can span more than any fixed window carry. Those
  // rules are also scanned over a compressed carry of the earlier windows (see `buildPending`).
  wide: boolean;
}

const CONTENT_RULES: readonly ContentRule[] = [
  { rule: "mining:stratum-url", pattern: /stratum2?\+(?:tcp|ssl|tls):\/\//i },
  { rule: "mining:miner-software", pattern: /\b(?:xmrig|cpuminer(?:-multi|-opt)?|cgminer|bfgminer|ethminer|nbminer|phoenixminer|lolminer|minerd|cryptonight|coinhive|coin-hive|cryptoloot|jsecoin)\b/i },
  { rule: "mining:donate-level", pattern: /--donate-level|donate-level/i },
  { rule: "mining:pool-domain", pattern: /\b(?:minexmr|supportxmr|nanopool|f2pool|2miners|hashvault|moneroocean|ethermine|unmineable)\.(?:com|org|net|to|io)\b/i },
  { rule: "mining:monero-address", pattern: /\b4[0-9AB][1-9A-HJ-NP-Za-km-z]{93}\b/ },
  { rule: "proxy:bandwidth-resale", pattern: /\b(?:honeygain|repocket|peer2profit|packetstream|earnapp|traffmonetizer|proxyrack|iproyal)\b/i },
  { rule: "proxy:tunnel-or-proxy-server", pattern: /\b(?:3proxy|shadowsocks|v2ray|xray-core|trojan-go|hysteria2?|frpc|frps|ngrok|rathole|proxychains)\b/i },
  { rule: "proxy:open-proxy-tooling", pattern: /\bopen[\s_-]*proxy[\s_-]*(?:list|scanner|checker)\b|\bproxy[\s_-]*(?:scraper|checker)\b/i },
  { rule: "spam:bulk-sender", pattern: /\b(?:mass|bulk)[\s_-]*(?:e-?mail|mail|sms)[\s_-]*(?:sender|mailer|blaster|spammer)\b/i },
  { rule: "spam:bomber-or-harvester", pattern: /\b(?:e-?mail|sms|mail)[\s_-]*(?:spammer|bomber|bomb|flooder|harvester)\b/i },
  { rule: "spam:spam-tool", pattern: /\bspam[\s_-]*(?:bot|tool|sender|kit)\b|\b(?:fake|bot)[\s_-]*(?:followers|likes|subscribers|views)\b/i },
];

const MINER_FILE_NAME = /(?:^|[_.-])(?:xmrig|minerd|cpuminer)/i;
const DOC_EXTENSIONS = new Set([".md", ".markdown", ".rst", ".txt", ".adoc"]);
const ELF_MAGIC = "\x7fELF";
const BINARY_SNIFF_BYTES = 8000;
const MAX_FINDINGS = 10;

// The file content is scanned in overlapping windows so memory stays a few windows regardless of file size. Every
// window keeps SCAN_CARRY_BYTES of real file content on both sides of the offsets it owns, so any match whose span
// fits in SCAN_CARRY_BYTES is found at any offset, including one that straddles two windows. The wide-gap rules join
// literal tokens with `[\s_-]*`, so their span is unbounded; for those, each window also scans a compressed carry of
// the history before it (separator runs shrunk to two characters, which preserves those matches exactly), so a match
// such as "open" + several MiB of spaces + "proxy list" is found wherever it starts.
const SCAN_WINDOW_BYTES = 4 << 20;
const SCAN_CARRY_BYTES = 1 << 20;
const SCAN_ACCEPT_BYTES = SCAN_WINDOW_BYTES - 2 * SCAN_CARRY_BYTES;
// Decoding a window allocates a string the size of the window, and Bun holds those until its heap grows, so a large
// file's scan would climb towards the file size. Collect every this many scanned bytes and once at the end of a
// windowed scan, which keeps the scan flat at a few windows of memory instead.
const SCAN_GC_BYTES = 16 << 20;
// Compressed carry of the history before a window: how much of it is kept, and how much raw tail is compressed first.
const CARRIED_CHARS = 256;
const PENDING_SPAN = 8 << 10;
const WIDE_GAP_SOURCE = "[\\s_-]*";
const SEPARATOR = /[\s_-]/;
const WORD_CHAR = /[A-Za-z0-9_]/;
const LONG_SEPARATOR_RUN = /[\s_-]{3,}/g;

// Compiled once at module load with the global flag so a window scan can resume from a given offset.
const COMPILED_RULES: readonly CompiledRule[] = CONTENT_RULES.map(({ rule, pattern }) => ({
  rule,
  plain: pattern,
  regex: new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`),
  wide: pattern.source.includes(WIDE_GAP_SOURCE),
}));
const FIRST_WIDE_RULE = (() => {
  const index = COMPILED_RULES.findIndex((compiled) => compiled.wide);
  return index < 0 ? COMPILED_RULES.length : index;
})();
// Rules whose unbounded `[\s_-]*` gap the compressed carry covers exactly: `\b`-anchored literal tokens joined by
// separator runs. Any rule outside that shape, or with any other unbounded quantifier, makes WINDOW_EXACT false so
// the scan reads files whole as before, rather than risk letting a file past that the whole-file scan rejects.
const WIDE_GAP_RULES = new Set([
  "proxy:open-proxy-tooling",
  "spam:bulk-sender",
  "spam:bomber-or-harvester",
  "spam:spam-tool",
]);
const WIDE_GAP_SHAPE = /^(?:\\b|\[\\s_-\]\*|[A-Za-z0-9?()|:\-])+$/;
const UNBOUNDED_QUANTIFIER = /(?<!\\)(?:\*|\+|\{\d+,\})/;
const WINDOW_EXACT = CONTENT_RULES.every(({ rule, pattern }) => {
  const source = pattern.source;
  const wide = source.includes(WIDE_GAP_SOURCE);
  if (wide && (!WIDE_GAP_RULES.has(rule) || !WIDE_GAP_SHAPE.test(source))) return false;
  return !UNBOUNDED_QUANTIFIER.test(source.replaceAll(WIDE_GAP_SOURCE, ""));
});

/** Collapses every separator run longer than two characters to its first and last character. For the wide-gap rules
 *  (literal tokens joined by `[\s_-]*` and bounded by `\b`) this keeps every match and every non-match: the tokens and
 *  their order survive, each run stays a non-empty run of the same class, and the characters beside each token are
 *  unchanged, so word boundaries fall in the same places. */
function compressRuns(text: string): string {
  return text.replace(LONG_SEPARATOR_RUN, (run) => `${run[0]}${run[run.length - 1]}`);
}

/** Trims a compressed carry to its last CARRIED_CHARS characters, starting at a non-separator character so the kept
 *  text's first neighbour is real. A leading word character stands in for a dropped word character, and a NUL (not a
 *  word character and not a separator) stands in for a dropped non-word character, so `\b` at the kept start is
 *  unchanged. */
function trimPending(compressed: string): string {
  if (compressed.length <= CARRIED_CHARS + 1) return compressed;
  let cut = compressed.length - CARRIED_CHARS;
  while (cut < compressed.length && SEPARATOR.test(compressed[cut] ?? "")) cut += 1;
  if (cut >= compressed.length) return compressed;
  const before = compressed[cut - 1] ?? "";
  return `${WORD_CHAR.test(before) ? "z" : "\0"}${compressed.slice(cut)}`;
}

/** Compressed carry of `prev` followed by `text` up to index `end`. `prev` ends exactly at `text[0]`. */
function buildPending(prev: string, text: string, end: number): string {
  // Walk back in small chunks, compressing as we go: a chunk with ordinary text fills the carry at once, while a long
  // separator run costs one tiny compression per chunk until the run's head is found.
  let acc = "";
  let pos = end;
  while (pos > 0) {
    const start = Math.max(0, pos - PENDING_SPAN);
    acc = compressRuns(`${text.slice(start, pos)}${acc}`);
    if (acc.length > CARRIED_CHARS + 1) return trimPending(acc);
    pos = start;
  }
  return trimPending(prev === "" ? acc : compressRuns(`${prev}${acc}`));
}

/** True when `regex` matches anywhere in `text` starting at an index within [from, acceptEnd) and ending before
 *  `endsBefore`. A match may not run to the end of a window that continues in the next one, because the end of the
 *  string would read as a word boundary the file does not have. */
function matchesInRange(regex: RegExp, text: string, from: number, acceptEnd: number, endsBefore: number): boolean {
  regex.lastIndex = from;
  for (;;) {
    const match = regex.exec(text);
    if (match === null || match.index >= acceptEnd) return false;
    if (match[0].length === 0 || match.index + match[0].length >= endsBefore) {
      regex.lastIndex = match.index + 1;
      continue;
    }
    return true;
  }
}

/** Whole-file scan, used only when some content rule is outside the window-exact set (WINDOW_EXACT is false). It is
 *  the original single read, so its verdicts are exactly the ones the scan had before it became windowed. */
function matchWholeFile(root: string, file: TreeFile): CompiledRule | null {
  const text = readFileSync(join(root, file.path), "latin1");
  if (text.length === 0) return null;
  const elfBinary = text.startsWith(ELF_MAGIC);
  if (!elfBinary && (DOC_EXTENSIONS.has(extname(file.path).toLowerCase()) || text.slice(0, BINARY_SNIFF_BYTES).includes("\0"))) return null;
  return COMPILED_RULES.find((compiled) => compiled.plain.test(text)) ?? null;
}

/** First content rule matching `file` anywhere, or null. Reads the file window by window through one reused buffer. */
function matchContent(root: string, file: TreeFile): CompiledRule | null {
  if (!WINDOW_EXACT) return matchWholeFile(root, file);
  const fd = openSync(join(root, file.path), "r");
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return null;
    // A file that fits in one window is read whole, exactly as before this became windowed.
    const buffer = Buffer.allocUnsafe(Math.min(SCAN_WINDOW_BYTES, size));
    const docExtension = DOC_EXTENSIONS.has(extname(file.path).toLowerCase());
    let best = COMPILED_RULES.length;
    let scannedSinceGc = 0;
    // Compressed carry of everything before the current window's first byte, used by the wide-gap rules.
    let pending = "";
    const collect = (): void => {
      scannedSinceGc = 0;
      Bun.gc(true);
    };
    for (let acceptStart = 0; acceptStart < size; acceptStart += SCAN_ACCEPT_BYTES) {
      const readFrom = Math.max(0, acceptStart - SCAN_CARRY_BYTES);
      let filled = 0;
      while (filled < buffer.length) {
        const read = readSync(fd, buffer, filled, buffer.length - filled, readFrom + filled);
        if (read <= 0) break;
        filled += read;
      }
      const text = buffer.toString("latin1", 0, filled);
      const readEnd = readFrom + filled;
      if (acceptStart === 0) {
        const elfBinary = text.startsWith(ELF_MAGIC);
        if (!elfBinary && (docExtension || text.slice(0, BINARY_SNIFF_BYTES).includes("\0"))) return null;
      }
      // Both bounds are indexes into `text`, which starts at file offset `readFrom`: a match may start from the first
      // offset this window owns (`from`) up to the end of what this window owns. When the file continues past this
      // window, its last SCAN_CARRY_BYTES belong to the next window, which re-reads them with a match-width of context.
      const from = acceptStart - readFrom;
      const lastWindow = readEnd >= size;
      const acceptEnd = lastWindow ? filled : filled - SCAN_CARRY_BYTES;
      const endsBefore = lastWindow ? Number.POSITIVE_INFINITY : text.length;
      // Wide-gap rules scan the carry plus this window; any match in that view is a real match in the file, and only a
      // match ending at the very end of a window that continues is skipped, because the next window re-reads it.
      const carried = best > FIRST_WIDE_RULE && pending !== "" ? `${pending}${text}` : "";
      if (acceptEnd > from || carried !== "") {
        for (let index = 0; index < best; index += 1) {
          const compiled = COMPILED_RULES[index];
          if (!compiled) continue;
          if (compiled.wide && carried !== "") {
            const carriedEndsBefore = lastWindow ? Number.POSITIVE_INFINITY : carried.length;
            if (matchesInRange(compiled.regex, carried, 0, carried.length, carriedEndsBefore)) best = index;
          } else if (acceptEnd > from && matchesInRange(compiled.regex, text, from, acceptEnd, endsBefore)) {
            best = index;
          }
        }
      }
      if (best === 0 || lastWindow) break;
      scannedSinceGc += filled;
      if (scannedSinceGc >= SCAN_GC_BYTES) collect();
      if (best > FIRST_WIDE_RULE) {
        // Carry the history up to where the next window's text begins (it re-reads from there).
        const nextReadFrom = acceptStart + SCAN_ACCEPT_BYTES - SCAN_CARRY_BYTES;
        pending = buildPending(pending, text, Math.min(nextReadFrom - readFrom, filled));
      }
    }
    if (scannedSinceGc > 0 && size > SCAN_WINDOW_BYTES) collect();
    return COMPILED_RULES[best] ?? null;
  } finally {
    closeSync(fd);
  }
}

/** Static policy scan over an already extracted tree. Reports rule ids and paths, never the matched text. */
export function scanTree(root: string, files: readonly TreeFile[]): Finding[] {
  const findings: Finding[] = [];
  const atCap = (): boolean => findings.length >= MAX_FINDINGS;
  for (const file of files) {
    if (atCap()) break;
    if (MINER_FILE_NAME.test(basename(file.path))) findings.push({ rule: "mining:miner-file-name", path: file.path });
    if (atCap()) break;
    const hit = matchContent(root, file);
    if (hit) findings.push({ rule: hit.rule, path: file.path });
  }
  return findings;
}
