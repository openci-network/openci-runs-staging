export class ExpressionError extends Error {}

/** A value the runner cannot know (secrets, step outputs, the git ref): conditions on it never run their step. */
export const UNKNOWN = Symbol("unknown");
export type Value = string | number | boolean | null | typeof UNKNOWN;
/** What `cache-hit` reads as: this runner restores no cache, so it is not "true", but an action may report that as "false" or as nothing. */
export const NO_HIT = Symbol("no hit");
export type Lookup = (path: readonly string[]) => Value | typeof NO_HIT;
/** A name the runner does not know, though it knows what the name stands for. It is never empty, and comparing it settles nothing. */
export class UnknownName {
  constructor(readonly standsFor: string) {}
}
type NameLookup = (path: readonly string[]) => ReturnType<Lookup> | UnknownName;

type Node =
  | { kind: "literal"; value: Value }
  | { kind: "context"; path: readonly (string | Node)[] }
  | { kind: "not"; operand: Node }
  | { kind: "binary"; op: string; left: Node; right: Node }
  | { kind: "call"; name: string; args: Node[] };

const SECRET_REFERENCE = /\bsecrets\b|\bgithub\.token\b/;

/** Removes quoted string literals so words inside them are not read as secret context references. */
export function withoutQuotedLiterals(source: string): string {
  let result = "";
  for (let i = 0; i < source.length; ) {
    const quote = source[i];
    if (quote !== "'" && quote !== '"') {
      result += quote;
      i++;
      continue;
    }
    let j = i + 1;
    let closed = false;
    while (j < source.length) {
      if (quote === "'" && source[j] === "'" && source[j + 1] === "'") {
        j += 2;
        continue;
      }
      if (quote === '"' && source[j] === "\\" && j + 1 < source.length) {
        j += 2;
        continue;
      }
      if (source[j] === quote) {
        closed = true;
        j++;
        break;
      }
      j++;
    }
    // An unclosed quote is malformed: keep the rest as code so it cannot hide a secret reference.
    if (!closed) {
      result += source.slice(i);
      break;
    }
    result += " ";
    i = j;
  }
  return result;
}

const referencesSecretCode = (source: string): boolean => SECRET_REFERENCE.test(withoutQuotedLiterals(source));
const OPERATORS = ["==", "!=", "<=", ">=", "&&", "||", "<", ">", "!", "(", ")", "[", "]", ",", ".", "*"];
const KEYWORDS: Record<string, Value> = { true: true, false: false, null: null };

interface Template {
  start: number;
  end: number;
  source: string;
}

/** Yields each `${{ }}` template, ignoring `}}` inside single-quoted strings (with `''` as an escaped quote). */
function* templates(text: string): Generator<Template> {
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf("${{", index);
    if (start === -1) return;
    let i = start + 3;
    let inString = false;
    let close = -1;
    for (; i < text.length; i++) {
      const ch = text[i];
      if (ch === "'") {
        if (inString && text[i + 1] === "'") i++;
        else inString = !inString;
      } else if (!inString && ch === "}" && text[i + 1] === "}") {
        close = i;
        break;
      }
    }
    // Malformed templates (e.g. an unmatched single quote) fall back to the first `}}` like the previous regex, so following templates are not swallowed.
    if (close < 0) close = text.indexOf("}}", start + 3);
    if (close < 0) return;
    yield { start, end: close + 2, source: text.slice(start + 3, close) };
    index = close + 2;
  }
}

function replaceTemplates(text: string, replace: (source: string) => string): string {
  let result = "";
  let last = 0;
  for (const template of templates(text)) {
    result += text.slice(last, template.start) + replace(template.source);
    last = template.end;
  }
  return result + text.slice(last);
}

/** The source of every `${{ }}` template in the text, using the same quote-aware scanner as `interpolate`. */
export const templateSources = (text: string): string[] => [...templates(text)].map((template) => template.source);

/** Whether a `${{ }}` expression inside the text mentions secrets or the workflow token. */
export const referencesSecrets = (text: string): boolean => {
  for (const template of templates(text)) {
    if (referencesSecretCode(template.source)) return true;
  }
  return false;
};

const stringify = (value: Value | UnknownName): string =>
  value instanceof UnknownName ? value.standsFor : value === null || value === UNKNOWN ? "" : typeof value === "number" ? numberText(value) : String(value);

function tokenize(source: string): string[] {
  const tokens: string[] = [];
  for (let i = 0; i < source.length; ) {
    const rest = source.slice(i);
    const ch = rest[0] as string;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "'") {
      let end = 1;
      for (; end < rest.length; end++) {
        if (rest[end] === "'") {
          if (rest[end + 1] === "'") end++;
          else break;
        }
      }
      if (end >= rest.length) throw new ExpressionError("unterminated string");
      tokens.push(rest.slice(0, end + 1));
      i += end + 1;
      continue;
    }
    const word = /^(?:-?(?:0[xX][0-9a-fA-F]+|0[oO][0-7]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|[A-Za-z_][A-Za-z0-9_-]*)/.exec(rest);
    if (word) {
      tokens.push(word[0]);
      i += word[0].length;
      continue;
    }
    const op = OPERATORS.find((candidate) => rest.startsWith(candidate));
    if (!op) throw new ExpressionError(`unexpected character ${ch}`);
    tokens.push(op);
    i += op.length;
  }
  return tokens;
}

class ExpressionParser {
  private pos = 0;

  constructor(private readonly tokens: readonly string[]) {}

  parse(): Node {
    const node = this.binary(0);
    if (this.pos < this.tokens.length) throw new ExpressionError(`unexpected token ${this.tokens[this.pos]}`);
    return node;
  }

  private static readonly LEVELS = [["||"], ["&&"], ["==", "!="], ["<", "<=", ">", ">="]] as const;

  private binary(level: number): Node {
    if (level >= ExpressionParser.LEVELS.length) return this.unary();
    let left = this.binary(level + 1);
    for (;;) {
      const op = this.tokens[this.pos];
      if (op === undefined || !(ExpressionParser.LEVELS[level] as readonly string[]).includes(op)) return left;
      this.pos++;
      left = { kind: "binary", op, left, right: this.binary(level + 1) };
    }
  }

  private unary(): Node {
    if (this.tokens[this.pos] === "!") {
      this.pos++;
      return { kind: "not", operand: this.unary() };
    }
    return this.primary();
  }

  private expect(token: string): void {
    if (this.tokens[this.pos++] !== token) throw new ExpressionError(`expected ${token}`);
  }

  private primary(): Node {
    const token = this.tokens[this.pos++];
    if (token === undefined) throw new ExpressionError("unexpected end");
    if (token === "(") {
      const inner = this.binary(0);
      this.expect(")");
      return inner;
    }
    if (token.startsWith("'")) return { kind: "literal", value: token.slice(1, -1).replaceAll("''", "'") };
    if (/^-?\d/.test(token)) {
      const negative = token.startsWith("-");
      const value = Number(negative ? token.slice(1) : token);
      if (Number.isNaN(value)) throw new ExpressionError(`invalid number ${token}`);
      return { kind: "literal", value: negative ? -value : value };
    }
    if (!/^[A-Za-z_]/.test(token)) throw new ExpressionError(`unexpected token ${token}`);
    if (Object.hasOwn(KEYWORDS, token)) return { kind: "literal", value: KEYWORDS[token] as Value };
    if (this.tokens[this.pos] === "(") {
      this.pos++;
      const args: Node[] = [];
      while (this.tokens[this.pos] !== ")") {
        args.push(this.binary(0));
        if (this.tokens[this.pos] === ",") this.pos++;
        else if (this.tokens[this.pos] !== ")") throw new ExpressionError("expected , or )");
      }
      this.pos++;
      return { kind: "call", name: token.toLowerCase(), args };
    }
    const path: (string | Node)[] = [token];
    for (;;) {
      const next = this.tokens[this.pos];
      if (next === ".") {
        this.pos++;
        const part = this.tokens[this.pos++];
        if (part === "*") path.push({ kind: "literal", value: UNKNOWN });
        else if (part !== undefined && /^[A-Za-z_0-9]/.test(part)) path.push(part);
        else throw new ExpressionError("bad property name");
      } else if (next === "[") {
        this.pos++;
        path.push(this.binary(0));
        this.expect("]");
      } else return { kind: "context", path };
    }
  }
}

const truthy = (value: Exclude<Value | UnknownName, typeof UNKNOWN>): boolean => !(value === null || value === false || value === "" || value === 0 || Number.isNaN(value));

const looseText = (value: Exclude<Value, typeof UNKNOWN>): string => (value === null ? "" : typeof value === "number" ? numberText(value) : String(value)).toLowerCase();

/**
 * The text of a number as GitHub writes it, .NET's ToString("G15"): 15 significant digits without trailing zeros, with an
 * exponent below 1E-04 and from 1E+15. Only a number exactly halfway at the 16th digit may be rounded the other way.
 */
export function numberText(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  if (Object.is(value, -0)) return "-0";
  const [digits, power] = value.toExponential(14).split("e") as [string, string];
  const exponent = Number(power);
  const short = (text: string): string => (text.includes(".") ? text.replace(/\.?0+$/, "") : text);
  if (exponent > -5 && exponent < 15) return short(value.toPrecision(15));
  return `${short(digits)}E${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`;
}

/** Parses a string to a number the way GitHub's expression evaluator does. */
export function parseNumber(value: string): number {
  const text = value.trim();
  if (text === "") return 0;
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return Number(text);
  if (text.startsWith("0x") && /^[0-9a-fA-F]{1,8}$/.test(text.slice(2))) {
    const parsed = Number.parseInt(text.slice(2), 16);
    return parsed > 0x7fffffff ? parsed - 0x100000000 : parsed;
  }
  if (text.startsWith("0o") && /^[0-7]+$/.test(text.slice(2))) {
    const parsed = Number.parseInt(text.slice(2), 8);
    return parsed <= 0x7fffffff ? parsed : Number.NaN;
  }
  if (text === "Infinity") return Number.POSITIVE_INFINITY;
  if (text === "-Infinity") return Number.NEGATIVE_INFINITY;
  return Number.NaN;
}

/** GitHub coerces mismatched types to numbers; equal strings are compared case-insensitively. */
function toNumber(value: Exclude<Value, typeof UNKNOWN>): number {
  if (value === null) return 0;
  if (typeof value === "boolean") return value ? 1 : 0;
  return typeof value === "number" ? value : parseNumber(value);
}

export function looseEqual(left: Exclude<Value, typeof UNKNOWN>, right: Exclude<Value, typeof UNKNOWN>): boolean {
  if (typeof left === "string" && typeof right === "string") return left.toLowerCase() === right.toLowerCase();
  return toNumber(left) === toNumber(right);
}

function compare(op: string, left: Exclude<Value, typeof UNKNOWN>, right: Exclude<Value, typeof UNKNOWN>): boolean {
  if (op === "==") return looseEqual(left, right);
  if (op === "!=") return !looseEqual(left, right);
  const a = Number(left);
  const b = Number(right);
  return op === "<" ? a < b : op === "<=" ? a <= b : op === ">" ? a > b : a >= b;
}

function call(name: string, args: readonly Value[]): Value {
  switch (name) {
    case "success":
    case "always":
      return true;
    case "cancelled":
    case "failure":
      return false;
    case "contains":
    case "startswith":
    case "endswith": {
      const [haystack, needle] = args;
      if (haystack === undefined || needle === undefined || haystack === UNKNOWN || needle === UNKNOWN) return UNKNOWN;
      const text = looseText(haystack);
      const part = looseText(needle);
      return name === "contains" ? text.includes(part) : name === "startswith" ? text.startsWith(part) : text.endsWith(part);
    }
    default:
      return UNKNOWN;
  }
}

/** The verdict of comparing a `cache-hit` with true, the one thing that is certain about it; null for any other comparison. */
function comparedWithHit(node: Extract<Node, { kind: "binary" }>, lookup: (path: readonly string[]) => unknown): boolean | null {
  if (node.op !== "==" && node.op !== "!=") return null;
  const isHit = ([value, other]: readonly [Node, Node]): boolean => {
    if (value.kind !== "context" || other.kind !== "literal" || String(other.value).toLowerCase() !== "true") return false;
    const path = value.path.map((part) => (typeof part === "string" ? part : part.kind === "literal" ? stringify(part.value) : ""));
    return lookup(path) === NO_HIT;
  };
  return isHit([node.left, node.right]) || isHit([node.right, node.left]) ? node.op === "!=" : null;
}

const compared = (value: Value | UnknownName): Value => (value instanceof UnknownName ? UNKNOWN : value);

function run(node: Node, lookup: NameLookup): Value | UnknownName {
  switch (node.kind) {
    case "literal":
      return node.value;
    case "context": {
      const path: string[] = [];
      for (const part of node.path) {
        const resolved = typeof part === "string" ? part : run(part, lookup);
        if (resolved === UNKNOWN || resolved === null || resolved instanceof UnknownName) return UNKNOWN;
        path.push(stringify(resolved));
      }
      const value = lookup(path);
      return value === NO_HIT ? UNKNOWN : value;
    }
    case "not": {
      const operand = run(node.operand, lookup);
      return operand === UNKNOWN ? UNKNOWN : !truthy(operand);
    }
    case "call":
      return call(node.name, node.args.map((arg) => compared(run(arg, lookup))));
    case "binary": {
      const hit = comparedWithHit(node, lookup);
      if (hit !== null) return hit;
      const left = run(node.left, lookup);
      if (node.op === "&&" || node.op === "||") {
        if (left === UNKNOWN) return UNKNOWN;
        return truthy(left) === (node.op === "&&") ? run(node.right, lookup) : left;
      }
      const known = compared(left);
      const right = compared(run(node.right, lookup));
      return known === UNKNOWN || right === UNKNOWN ? UNKNOWN : compare(node.op, known, right);
    }
  }
}

/** Evaluates one expression (the inside of `${{ }}`); throws ExpressionError when it is not valid. */
export const evaluate = (source: string, lookup: NameLookup): Value | UnknownName => run(new ExpressionParser(tokenize(source)).parse(), lookup);

/** Replaces every `${{ }}` in the text with its value; unknown, empty and invalid expressions become the empty string. */
export const interpolate = (text: string, lookup: NameLookup): string =>
  replaceTemplates(text, (source) => {
    try {
      return stringify(evaluate(source, lookup));
    } catch {
      return "";
    }
  });

/** The truth of a step or job `if:`; null when it depends on something the runner cannot know. */
export function condition(value: string | boolean, lookup: Lookup): boolean | null {
  if (typeof value === "boolean") return value;
  try {
    const result = evaluate(replaceTemplates(value, (source) => `(${source})`), lookup);
    return result === UNKNOWN ? null : truthy(result);
  } catch {
    return null;
  }
}

/** A step `if:` is also written without `${{ }}`, so the whole text counts. */
export const conditionReferencesSecrets = (value: string): boolean => referencesSecretCode(value);

/** A value that is only known while the derived script runs, held in a shell variable. */
export interface RuntimeReference {
  readonly runtimeVariable: string;
}

export type RuntimeLookup = (path: readonly string[]) => ReturnType<Lookup> | RuntimeReference;

export interface CompiledRuntimeCondition {
  /** Bash assignments that compute the intermediate values. */
  setup: string[];
  /** Shell test command that succeeds when the condition is true. */
  test: string;
}

const isRuntimeReference = (value: ReturnType<RuntimeLookup>): value is RuntimeReference =>
  typeof value === "object" && value !== null && "runtimeVariable" in value;

type CompiledValue = Value | { var: string };
const isRuntimeVar = (value: CompiledValue): value is { var: string } => typeof value === "object" && value !== null && "var" in value;

const shellQuote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

/** Tagged shell representation: `S:<text>`, `N:<number to compare>|<its text>`, `B:1|0`, `Z:` for null. */
function tagValue(value: Exclude<Value, typeof UNKNOWN>): string {
  if (value === null) return "Z:";
  if (typeof value === "boolean") return value ? "B:1" : "B:0";
  if (typeof value === "number") return `N:${Number.isNaN(value) ? "nan" : String(value)}|${numberText(value)}`;
  return `S:${value}`;
}

/** Compiles an expression into bash assignments, keeping compile-time-known values static. */
class RuntimeCompiler {
  readonly setup: string[] = [];
  private count = 0;

  constructor(private readonly lookup: RuntimeLookup) {}

  private temp(): string {
    this.count += 1;
    return `OPENCI_RUNTIME_VALUES[${this.count}]`;
  }

  private assign(tagged: string): string {
    const name = this.temp();
    this.setup.push(`${name}=${shellQuote(tagged)}`);
    return name;
  }

  private operand(value: CompiledValue): string | null {
    if (value === UNKNOWN) return null;
    if (isRuntimeVar(value)) return value.var;
    return this.assign(tagValue(value));
  }

  compile(node: Node): CompiledValue {
    switch (node.kind) {
      case "literal":
        return node.value;
      case "context": {
        const path: string[] = [];
        for (const part of node.path) {
          if (typeof part === "string") {
            path.push(part);
            continue;
          }
          const resolved = this.compile(part);
          if (resolved === UNKNOWN || isRuntimeVar(resolved) || resolved === null) return UNKNOWN;
          path.push(stringify(resolved));
        }
        const value = this.lookup(path);
        if (!isRuntimeReference(value)) return value === NO_HIT ? UNKNOWN : value;
        const name = this.temp();
        this.setup.push(`${name}="S:\${${value.runtimeVariable}}"`);
        return { var: name };
      }
      case "not": {
        const operand = this.compile(node.operand);
        if (operand === UNKNOWN) return UNKNOWN;
        if (!isRuntimeVar(operand)) return !truthy(operand);
        const name = this.temp();
        this.setup.push(`if openci_truthy "\${${operand.var}}"; then ${name}=B:0; else ${name}=B:1; fi`);
        return { var: name };
      }
      case "call": {
        if (node.name === "success" || node.name === "always") return true;
        if (node.name === "cancelled" || node.name === "failure") return false;
        if (node.name !== "contains" && node.name !== "startswith" && node.name !== "endswith") return UNKNOWN;
        const args = node.args.map((arg) => this.compile(arg));
        if (args.some((arg) => arg === UNKNOWN)) return UNKNOWN;
        if (args[0] === undefined || args[1] === undefined) return UNKNOWN;
        if (!args.some((arg) => isRuntimeVar(arg))) return call(node.name, args as Exclude<Value, typeof UNKNOWN>[]);
        const helper = node.name === "contains" ? "openci_contains" : node.name === "startswith" ? "openci_startswith" : "openci_endswith";
        const first = this.operand(args[0] as CompiledValue);
        const second = this.operand(args[1] as CompiledValue);
        if (first === null || second === null) return UNKNOWN;
        const name = this.temp();
        this.setup.push(`if ${helper} "\${${first}}" "\${${second}}"; then ${name}=B:1; else ${name}=B:0; fi`);
        return { var: name };
      }
      case "binary": {
        const hit = comparedWithHit(node, this.lookup);
        if (hit !== null) return hit;
        const left = this.compile(node.left);
        if (left === UNKNOWN) return UNKNOWN;
        if (node.op === "&&" || node.op === "||") {
          if (!isRuntimeVar(left)) return truthy(left) === (node.op === "&&") ? this.compile(node.right) : left;
          const right = this.compile(node.right);
          if (right === UNKNOWN) return UNKNOWN;
          const r = this.operand(right);
          if (r === null) return UNKNOWN;
          const name = this.temp();
          if (node.op === "&&") this.setup.push(`if openci_truthy "\${${left.var}}"; then ${name}="\${${r}}"; else ${name}="\${${left.var}}"; fi`);
          else this.setup.push(`if openci_truthy "\${${left.var}}"; then ${name}="\${${left.var}}"; else ${name}="\${${r}}"; fi`);
          return { var: name };
        }
        const right = this.compile(node.right);
        if (right === UNKNOWN) return UNKNOWN;
        if (!isRuntimeVar(left) && !isRuntimeVar(right)) return compare(node.op, left, right);
        const l = this.operand(left);
        const r = this.operand(right);
        if (l === null || r === null) return UNKNOWN;
        const name = this.temp();
        if (node.op === "==") this.setup.push(`if openci_eq "\${${l}}" "\${${r}}"; then ${name}=B:1; else ${name}=B:0; fi`);
        else if (node.op === "!=") this.setup.push(`if openci_eq "\${${l}}" "\${${r}}"; then ${name}=B:0; else ${name}=B:1; fi`);
        else this.setup.push(`if openci_cmp ${shellQuote(node.op)} "\${${l}}" "\${${r}}"; then ${name}=B:1; else ${name}=B:0; fi`);
        return { var: name };
      }
    }
  }
}

/**
 * Compiles an `if:` whose truth depends on values only known while the script runs (steps outcomes/conclusions,
 * variables a previous step may have written to GITHUB_ENV). Null when the expression is malformed or still unknown.
 */
export function runtimeCondition(value: string, lookup: RuntimeLookup): CompiledRuntimeCondition | null {
  try {
    const node = new ExpressionParser(tokenize(replaceTemplates(value, (source) => `(${source})`))).parse();
    const compiler = new RuntimeCompiler(lookup);
    const result = compiler.compile(node);
    if (!isRuntimeVar(result)) {
      if (result === UNKNOWN) return null;
      return { setup: [], test: truthy(result) ? "true" : "false" };
    }
    return { setup: compiler.setup, test: `openci_truthy "\${${result.var}}"` };
  } catch {
    return null;
  }
}
