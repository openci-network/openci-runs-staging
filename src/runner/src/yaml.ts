import { numberText, parseNumber } from "./expression.ts";

export class YamlError extends Error {}

export type YamlValue = string | number | boolean | null | YamlValue[] | { [key: string]: YamlValue };

const MAX_DEPTH = 64;
const ESCAPES: Record<string, string> = { "0": "\0", a: "\x07", b: "\b", t: "\t", "\t": "\t", n: "\n", v: "\v", f: "\f", r: "\r", e: "\x1b", " ": " ", '"': '"', "/": "/", "\\": "\\", N: "\x85", _: "\xa0", L: "\u2028", P: "\u2029" };
const HEX_ESCAPES: Record<string, number> = { x: 2, u: 4, U: 8 };
const NO_START = new Set([..."[]{}&*!|>'\"%@`,#"]);

interface Line {
  idx: number;
  indent: number;
  text: string;
}

const leadingSpaces = (raw: string): number => raw.length - raw.replace(/^ +/, "").length;
const isBlank = (raw: string): boolean => raw.trim() === "";
const isCommentOnly = (raw: string): boolean => raw.trimStart().startsWith("#");
const isSeqLine = (text: string): boolean => text === "-" || text.startsWith("- ") || text.startsWith("-\t");
const FLOAT = /^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/;

/** A plain scalar that GitHub reads as a number (MatchInteger and MatchFloat of actions/runner's YamlObjectReader.cs), or null. */
function plainNumber(text: string): number | null {
  if (/^\+?\.(?:inf|Inf|INF)$/.test(text)) return Number.POSITIVE_INFINITY;
  if (/^-\.(?:inf|Inf|INF)$/.test(text)) return Number.NEGATIVE_INFINITY;
  if (/^\.(?:nan|NaN|NAN)$/.test(text)) return Number.NaN;
  if (!FLOAT.test(text) && !/^0(?:x[0-9a-fA-F]+|o[0-7]+)$/.test(text)) return null;
  // GitHub refuses a file with a hexadecimal or octal number out of range; it stays text here.
  const value = parseNumber(text.replace(/^0x0+(?=.)/, "0x"));
  return Number.isNaN(value) ? null : value;
}

const resolvePlain = (text: string): YamlValue => {
  if (text === "" || text === "~" || /^(null|Null|NULL)$/.test(text)) return null;
  if (/^(true|True|TRUE)$/.test(text)) return true;
  if (/^(false|False|FALSE)$/.test(text)) return false;
  const number = plainNumber(text);
  return number === null ? text : number;
};

/** Cuts a trailing ` # comment` off a plain scalar line. */
const stripComment = (text: string): string => {
  const hash = /(^|\s)#/.exec(text);
  return (hash ? text.slice(0, hash.index) : text).trim();
};

/** Index just past the closing quote of a quoted scalar that starts at `start`, or -1 while it is still open. */
function quotedEnd(text: string, start: number): number {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i++) {
    if (quote === "'" && text[i] === "'") {
      if (text[i + 1] === "'") i++;
      else return i + 1;
    } else if (quote === '"') {
      if (text[i] === "\\") i++;
      else if (text[i] === '"') return i + 1;
    }
  }
  return -1;
}

/** Folds the line breaks of a single-quoted scalar: one break is a space, n breaks are n-1 newlines. */
function foldQuoted(body: string): string {
  const lines = body.split("\n");
  if (lines.length === 1) return body;
  let out = (lines[0] ?? "").trimEnd();
  let breaks = 0;
  for (let i = 1; i < lines.length; i++) {
    breaks++;
    // Whitespace next to a line break is dropped, but trailing spaces on the last line precede the closing quote.
    // A whitespace-only last line is empty content, so the breaks before it fold like any other run of breaks.
    const raw = lines[i] as string;
    const line = i === lines.length - 1 ? raw.trimStart() : raw.trim();
    if (line === "") continue;
    out += breaks === 1 ? " " : "\n".repeat(breaks - 1);
    out += line;
    breaks = 0;
  }
  return breaks === 0 ? out : out + (breaks === 1 ? " " : "\n".repeat(breaks - 1));
}

/**
 * Decodes a double-quoted scalar in one pass, as YAML 1.2 scans it: escapes are decoded where they appear, trailing
 * whitespace before an unescaped line break is dropped, a line break folds to a space (extra empty lines to newlines),
 * and an escaped line break (`\` right before the break) is removed together with the indentation of the next line.
 */
function decodeDoubleQuoted(body: string): string {
  let out = "";
  let i = 0;
  // Consumes indentation and any further empty lines after a line break; each extra empty line becomes a newline.
  const extraLineBreaks = (): string => {
    let breaks = "";
    for (;;) {
      while (body[i] === " " || body[i] === "\t") i++;
      if (body[i] !== "\n") return breaks;
      breaks += "\n";
      i++;
    }
  };
  while (i < body.length) {
    const ch = body[i] as string;
    if (ch === " " || ch === "\t") {
      let end = i;
      while (body[end] === " " || body[end] === "\t") end++;
      if (body[end] !== "\n") {
        out += body.slice(i, end);
        i = end;
        continue;
      }
      i = end + 1;
      const breaks = extraLineBreaks();
      out += breaks === "" ? " " : breaks;
      continue;
    }
    if (ch === "\n") {
      i++;
      const breaks = extraLineBreaks();
      out += breaks === "" ? " " : breaks;
      continue;
    }
    if (ch !== "\\") {
      let end = i + 1;
      while (end < body.length) {
        const next = body[end] as string;
        if (next === " " || next === "\t" || next === "\n" || next === "\\") break;
        end++;
      }
      out += body.slice(i, end);
      i = end;
      continue;
    }
    const next = body[i + 1] ?? "";
    if (next === "\n") {
      i += 2;
      out += extraLineBreaks();
      continue;
    }
    const digits = HEX_ESCAPES[next];
    if (digits !== undefined) {
      const hex = body.slice(i + 2, i + 2 + digits);
      if (!new RegExp(`^[0-9a-fA-F]{${digits}}$`).test(hex)) throw new YamlError("bad escape in a double-quoted scalar");
      out += String.fromCodePoint(parseInt(hex, 16));
      i += 2 + digits;
      continue;
    }
    const mapped = ESCAPES[next];
    if (mapped === undefined) throw new YamlError(`unsupported escape \\${next} in a double-quoted scalar`);
    out += mapped;
    i += 2;
  }
  return out;
}

const decodeQuoted = (raw: string): string => {
  const body = raw.slice(1, -1);
  return raw.startsWith("'") ? foldQuoted(body.replaceAll("''", "'")) : decodeDoubleQuoted(body);
};

/** Index of the `}}` that closes a `${{` expression opened at `start`, or -1. */
const expressionEnd = (text: string, start: number): number => text.indexOf("}}", start + 3);

/**
 * Strict subset of YAML 1.2 for GitHub workflow files: block mappings and sequences, plain/quoted/block scalars,
 * flow sequences and mappings, comments. Anchors, aliases, tags, merge keys, complex keys, tab indentation and
 * multiple documents are errors. Plain scalars resolve null, booleans and numbers as GitHub's YamlObjectReader does.
 */
class Parser {
  private readonly lines: string[];
  private readonly finalLineUnterminated: boolean;
  private i = 0;
  private depth = 0;

  constructor(text: string) {
    const withoutBom = text.replace(/^\uFEFF/, "");
    // A trailing line break terminates the last line; keep it out of the split so it does not become a phantom empty
    // line that keep-chomped block scalars (|+ / >+) count as an extra trailing blank line.
    const source = withoutBom.replace(/\r\n$|\r$|\n$/, "");
    this.lines = source.split(/\r\n|\r|\n/);
    this.finalLineUnterminated = withoutBom !== "" && !/[\r\n]$/.test(withoutBom);
  }

  private fail(message: string, idx = this.i): never {
    throw new YamlError(`${message} (line ${idx + 1})`);
  }

  private peek(): Line | null {
    while (this.i < this.lines.length) {
      const raw = this.lines[this.i] as string;
      if (isBlank(raw) || isCommentOnly(raw)) {
        this.i++;
        continue;
      }
      const indent = leadingSpaces(raw);
      if (indent === 0 && /^(---|\.\.\.)(\s|$)/.test(raw)) {
        if (raw.startsWith("...")) {
          const rest = raw.slice(3).trim();
          if (rest !== "" && !rest.startsWith("#")) this.fail("content after the document end marker");
          this.i++;
          while (this.i < this.lines.length) {
            const trailing = this.lines[this.i] as string;
            if (!isBlank(trailing) && !isCommentOnly(trailing)) this.fail("content after the document end marker");
            this.i++;
          }
          return null;
        }
        this.fail("multiple documents are not supported");
      }
      if (raw[indent] === "\t") this.fail("tab in indentation");
      return { idx: this.i, indent, text: raw.slice(indent) };
    }
    return null;
  }

  parseDocument(): YamlValue {
    const first = this.lines.findIndex((raw) => !isBlank(raw) && !isCommentOnly(raw));
    if (first >= 0 && /^---(\s|$)/.test(this.lines[first] as string)) {
      const rest = (this.lines[first] as string).slice(3).trim();
      if (rest !== "" && !rest.startsWith("#")) this.fail("content after the document start marker", first);
      this.i = first + 1;
    }
    const start = this.peek();
    if (!start) return null;
    const value = this.parseNodeAt(start.indent, -1);
    const rest = this.peek();
    if (rest) this.fail("unexpected content");
    return value;
  }

  private parseNode(parentIndent: number): YamlValue {
    const next = this.peek();
    return next && next.indent > parentIndent ? this.parseNodeAt(next.indent, parentIndent) : null;
  }

  private parseNodeAt(indent: number, parentIndent: number): YamlValue {
    if (++this.depth > MAX_DEPTH) this.fail("nesting is too deep");
    try {
      const line = this.peek() as Line;
      if (isSeqLine(line.text)) return this.parseSeq(indent);
      if (this.splitKey(line.text)) return this.parseMap(indent);
      this.i = line.idx + 1;
      return this.parseInline(line.text, parentIndent, line.idx);
    } finally {
      this.depth--;
    }
  }

  private parseSeq(indent: number): YamlValue {
    const items: YamlValue[] = [];
    for (;;) {
      const line = this.peek();
      if (!line || line.indent < indent) break;
      if (line.indent > indent) this.fail("bad indentation");
      if (!isSeqLine(line.text)) break;
      const after = line.text.slice(1);
      const content = after.trimStart();
      const col = indent + 1 + (after.length - content.length);
      if (content === "" || content.startsWith("#")) {
        this.i = line.idx + 1;
        items.push(this.parseNode(indent));
      } else if (isSeqLine(content) || this.splitKey(content)) {
        this.lines[line.idx] = " ".repeat(col) + content;
        items.push(this.parseNodeAt(col, indent));
      } else {
        this.i = line.idx + 1;
        items.push(this.parseInline(content, indent, line.idx));
      }
    }
    return items;
  }

  private parseMap(indent: number): YamlValue {
    const map: { [key: string]: YamlValue } = Object.create(null);
    for (;;) {
      const line = this.peek();
      if (!line || line.indent < indent) break;
      if (line.indent > indent) this.fail("bad indentation");
      const entry = this.splitKey(line.text);
      if (!entry) this.fail("expected a mapping key");
      if (entry.key in map) this.fail(`duplicate key ${entry.key}`);
      this.i = line.idx + 1;
      map[entry.key] = this.parseMapValue(entry.rest, indent, line.idx);
    }
    return map;
  }

  private parseMapValue(rest: string, mapIndent: number, idx: number): YamlValue {
    // Keep trailing whitespace on the value line: inside a multi-line quoted scalar it can be content
    // (for example the space of a `\ ` escape at the end of a line); plain and block scalars trim it themselves.
    const text = rest.trimStart();
    if (text !== "" && !text.startsWith("#")) return this.parseInline(text, mapIndent, idx);
    const next = this.peek();
    if (next && next.indent > mapIndent) return this.parseNodeAt(next.indent, mapIndent);
    if (next && next.indent === mapIndent && isSeqLine(next.text)) return this.parseSeq(mapIndent);
    return null;
  }

  /** Splits `key: rest`; null when the text is not a mapping entry. */
  private splitKey(text: string): { key: string; rest: string } | null {
    if (text.startsWith("${{")) return null;
    if (text.startsWith('"') || text.startsWith("'")) {
      const end = quotedEnd(text, 0);
      if (end < 0) return null;
      const after = text.slice(end);
      const colon = /^\s*:(?:\s|$)/.exec(after);
      return colon ? { key: decodeQuoted(text.slice(0, end)), rest: after.slice(colon[0].length) } : null;
    }
    const first = text[0] as string;
    if (NO_START.has(first) || ((first === "-" || first === "?" || first === ":") && /^[-?:](\s|$)/.test(text))) return null;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === "#" && i > 0 && /\s/.test(text[i - 1] as string)) return null;
      if (ch === ":" && (i + 1 === text.length || text[i + 1] === " " || text[i + 1] === "\t")) {
        const key = text.slice(0, i).trimEnd();
        return key === "" ? null : { key, rest: text.slice(i + 1) };
      }
    }
    return null;
  }

  /** A value that starts on line `idx` (already consumed) at text `text`; continuation lines are read from `this.i`. */
  private parseInline(text: string, parentIndent: number, idx: number): YamlValue {
    const first = text[0] as string;
    if (first === "|" || first === ">") return this.parseBlockScalar(text, parentIndent, idx);
    if (first === "[" || first === "{") return this.parseFlowValue(text);
    if (first === '"' || first === "'") return this.parseQuoted(text, idx);
    if (first === "&" || first === "*" || first === "!" || first === "%" || first === "@" || first === "`") this.fail("anchors, aliases and tags are not supported", idx);
    return this.parsePlain(text, parentIndent);
  }

  private parsePlain(text: string, parentIndent: number): YamlValue {
    let out = stripComment(text);
    let blanks = 0;
    while (this.i < this.lines.length) {
      const raw = this.lines[this.i] as string;
      if (isBlank(raw)) {
        blanks++;
        this.i++;
        continue;
      }
      if (leadingSpaces(raw) <= parentIndent || isCommentOnly(raw)) break;
      out += (blanks > 0 ? "\n".repeat(blanks) : " ") + stripComment(raw);
      blanks = 0;
      this.i++;
    }
    return resolvePlain(out);
  }

  private parseQuoted(text: string, idx: number): YamlValue {
    const quote = text[0] as string;
    const parts: string[] = [];
    let chunk = text;
    let pos = 1;
    let escapedNewline = false;
    for (;;) {
      let end = -1;
      let i = pos;
      if (escapedNewline) {
        escapedNewline = false;
        i = 1;
      }
      for (; i < chunk.length; ) {
        const ch = chunk[i] as string;
        if (quote === "'" && ch === "'") {
          if (chunk[i + 1] === "'") i += 2;
          else {
            end = i + 1;
            break;
          }
        } else if (quote === '"' && ch === "\\") {
          if (i + 1 >= chunk.length) {
            escapedNewline = true;
            break;
          }
          i += 2;
        } else if (quote === '"' && ch === '"') {
          end = i + 1;
          break;
        } else i++;
      }
      if (end >= 0) {
        const tail = chunk.slice(end).trim();
        if (tail !== "" && !tail.startsWith("#")) this.fail("unexpected text after a quoted scalar", idx);
        return decodeQuoted(parts.join("") + chunk.slice(0, end));
      }
      parts.push(chunk);
      if (this.i >= this.lines.length) this.fail("unterminated quoted scalar", idx);
      chunk = `\n${this.lines[this.i++]}`;
      pos = 0;
    }
  }

  private parseBlockScalar(header: string, parentIndent: number, idx: number): YamlValue {
    const match = /^([|>])(?:([+-])([1-9])?|([1-9])([+-])?)?\s*(?:#.*)?$/.exec(header);
    if (!match) this.fail("bad block scalar header", idx);
    const folded = match[1] === ">";
    const chomp = match[2] ?? match[5] ?? "";
    const explicit = match[3] ?? match[4];
    let blockIndent = explicit === undefined ? -1 : Math.max(parentIndent, 0) + Number(explicit);
    const body: string[] = [];
    while (this.i < this.lines.length) {
      const raw = this.lines[this.i] as string;
      if (isBlank(raw)) {
        body.push(blockIndent >= 0 && raw.length > blockIndent ? raw.slice(blockIndent) : "");
        this.i++;
        continue;
      }
      const indent = leadingSpaces(raw);
      if (blockIndent < 0) {
        if (indent <= parentIndent) break;
        blockIndent = indent;
      }
      if (indent < blockIndent) break;
      body.push(raw.slice(blockIndent));
      this.i++;
    }
    let end = body.length;
    while (end > 0 && body[end - 1] === "") end--;
    const content = body.slice(0, end);
    let trailing = body.length - end;
    // YAML 1.2 (#320): when the scalar has content, an unterminated empty final line at EOF is not a kept empty line;
    // when it has no content, that line still counts.
    if (end > 0 && trailing > 0 && this.finalLineUnterminated && this.i >= this.lines.length) trailing--;
    const text = folded ? foldBlock(content) : content.join("\n");
    if (chomp === "-") return text;
    if (chomp === "+") return content.length > 0 ? `${text}\n${"\n".repeat(trailing)}` : "\n".repeat(trailing);
    return content.length > 0 ? `${text}\n` : "";
  }

  /** Flow collections: gather lines until the brackets balance, then parse the gathered text. */
  private parseFlowValue(text: string): YamlValue {
    const scanner = new FlowEndScanner();
    const parts: string[] = [];
    let chunk = text;
    for (;;) {
      const end = scanner.scan(chunk);
      if (end >= 0) {
        const tail = chunk.slice(end).trim();
        if (tail !== "" && !tail.startsWith("#")) this.fail("unexpected text after a flow collection");
        return new FlowParser(parts.join("") + chunk.slice(0, end), this.i).parse();
      }
      parts.push(chunk);
      if (this.i >= this.lines.length) this.fail("unterminated flow collection");
      chunk = `\n${this.lines[this.i++]}`;
    }
  }
}

function foldBlock(lines: readonly string[]): string {
  let out = "";
  let started = false;
  let blanks = 0;
  let previousIndented = false;
  for (const line of lines) {
    if (line === "") {
      blanks++;
      continue;
    }
    const indented = /^[ \t]/.test(line);
    if (!started) out = "\n".repeat(blanks) + line;
    else if (previousIndented || indented) out += "\n".repeat(blanks + 1) + line;
    else out += (blanks > 0 ? "\n".repeat(blanks) : " ") + line;
    started = true;
    previousIndented = indented;
    blanks = 0;
  }
  return out;
}

/**
 * Incremental scanner for the bracket that balances a flow collection. It keeps its position and state between
 * appended lines, so a hostile unterminated collection is linear instead of rescanning the whole buffer per line.
 */
class FlowEndScanner {
  private state: "normal" | "single" | "double" | "expression" | "comment" = "normal";
  private depth = 0;
  /** A double-quoted scalar ended the previous chunk with a backslash, so the appended newline is escaped. */
  private escapedNewline = false;

  /** Index just past the balancing bracket in this chunk, or -1 while the collection is still open. */
  scan(chunk: string): number {
    let i = 0;
    if (this.escapedNewline) {
      this.escapedNewline = false;
      i = 1;
    }
    while (i < chunk.length) {
      const ch = chunk[i] as string;
      switch (this.state) {
        case "normal":
          if (ch === "'") {
            this.state = "single";
            i++;
          } else if (ch === '"') {
            this.state = "double";
            i++;
          } else if (ch === "$" && chunk.startsWith("${{", i)) {
            this.state = "expression";
            i += 3;
          } else if (ch === "#" && i > 0 && /\s/.test(chunk[i - 1] as string)) {
            this.state = "comment";
            i++;
          } else if (ch === "[" || ch === "{") {
            this.depth++;
            i++;
          } else if (ch === "]" || ch === "}") {
            if (--this.depth === 0) return i + 1;
            i++;
          } else i++;
          break;
        case "single":
          if (ch === "'") {
            if (chunk[i + 1] === "'") i += 2;
            else {
              this.state = "normal";
              i++;
            }
          } else i++;
          break;
        case "double":
          if (ch === "\\") {
            if (i + 1 >= chunk.length) {
              this.escapedNewline = true;
              i = chunk.length;
            } else i += 2;
          } else if (ch === '"') {
            this.state = "normal";
            i++;
          } else i++;
          break;
        case "expression":
          if (ch === "}" && chunk[i + 1] === "}") {
            this.state = "normal";
            i += 2;
          } else i++;
          break;
        case "comment": {
          const newline = chunk.indexOf("\n", i);
          if (newline < 0) i = chunk.length;
          else {
            this.state = "normal";
            i = newline + 1;
          }
          break;
        }
      }
    }
    return -1;
  }
}

class FlowParser {
  private pos = 0;
  private depth = 0;

  constructor(
    private readonly text: string,
    private readonly nextLine: number,
  ) {}

  private fail(message: string): never {
    throw new YamlError(`${message} in a flow collection near line ${this.nextLine}`);
  }

  private skip(): void {
    for (;;) {
      const ch = this.text[this.pos];
      if (ch === " " || ch === "\t" || ch === "\n") this.pos++;
      else if (ch === "#" && this.pos > 0 && /\s/.test(this.text[this.pos - 1] as string)) {
        const newline = this.text.indexOf("\n", this.pos);
        this.pos = newline < 0 ? this.text.length : newline;
      } else return;
    }
  }

  parse(): YamlValue {
    const value = this.value();
    this.skip();
    if (this.pos !== this.text.length) this.fail("unexpected text");
    return value;
  }

  private value(): YamlValue {
    this.skip();
    const ch = this.text[this.pos];
    if (ch === "[" || ch === "{") {
      if (++this.depth > MAX_DEPTH) this.fail("nesting is too deep");
      const result = ch === "[" ? this.sequence() : this.mapping();
      this.depth--;
      return result;
    }
    if (ch === '"' || ch === "'") return this.quoted();
    return this.plain(false);
  }

  private quoted(): string {
    const end = quotedEnd(this.text, this.pos);
    if (end < 0) this.fail("unterminated quoted scalar");
    const raw = this.text.slice(this.pos, end);
    this.pos = end;
    return decodeQuoted(raw);
  }

  /** In a key position a plain scalar also stops at `:`; `${{ }}` stays in one piece. */
  private plain(asKey: boolean): YamlValue {
    const start = this.pos;
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos] as string;
      if (ch === "$" && this.text.startsWith("${{", this.pos)) {
        const end = expressionEnd(this.text, this.pos);
        if (end < 0) this.fail("unterminated expression");
        this.pos = end + 2;
        continue;
      }
      if (ch === "," || ch === "]" || ch === "}" || ch === "\n") break;
      if (ch === "[" || ch === "{") this.fail("unexpected bracket");
      if (ch === ":" && (asKey ? /[\s,\]}]/.test(this.text[this.pos + 1] ?? " ") : /\s/.test(this.text[this.pos + 1] ?? " "))) break;
      if (ch === "#" && this.pos > start && /\s/.test(this.text[this.pos - 1] as string)) break;
      this.pos++;
    }
    const text = this.text.slice(start, this.pos).trim();
    if (/^[&*!%@`]/.test(text)) this.fail("anchors, aliases and tags are not supported");
    return asKey ? text : resolvePlain(text);
  }

  private sequence(): YamlValue {
    const items: YamlValue[] = [];
    this.pos++;
    for (;;) {
      this.skip();
      if (this.text[this.pos] === "]") {
        this.pos++;
        return items;
      }
      items.push(this.value());
      this.skip();
      const ch = this.text[this.pos];
      if (ch === ",") this.pos++;
      else if (ch !== "]") this.fail("expected , or ]");
    }
  }

  private mapping(): YamlValue {
    const map: { [key: string]: YamlValue } = Object.create(null);
    this.pos++;
    for (;;) {
      this.skip();
      if (this.text[this.pos] === "}") {
        this.pos++;
        return map;
      }
      const ch = this.text[this.pos];
      const key = ch === '"' || ch === "'" ? this.quoted() : this.plain(true);
      if (typeof key !== "string") this.fail("mapping keys must be strings");
      if (key in map) this.fail(`duplicate key ${key}`);
      this.skip();
      let value: YamlValue = null;
      if (this.text[this.pos] === ":") {
        this.pos++;
        this.skip();
        if (this.text[this.pos] !== "," && this.text[this.pos] !== "}") value = this.value();
      }
      map[key] = value;
      this.skip();
      const next = this.text[this.pos];
      if (next === ",") this.pos++;
      else if (next !== "}") this.fail("expected , or }");
    }
  }
}

/** Parses a workflow-style YAML document; throws YamlError for anything outside the supported subset. */
export function parseYaml(text: string): YamlValue {
  if (text.includes("\0")) throw new YamlError("NUL in YAML text");
  return new Parser(text).parseDocument();
}

export type Obj = { [key: string]: YamlValue };
export const asObj = (value: YamlValue | undefined): Obj | null => (value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value) ? value : null);
/** The text of a string or a number, for places where a boolean is not one. */
export const scalarText = (value: YamlValue | undefined): string | null => (typeof value === "string" ? value : typeof value === "number" ? numberText(value) : null);
export const asText = (value: YamlValue | undefined): string | null => (typeof value === "boolean" ? String(value) : scalarText(value));
