export const LOG_LIMIT = 64_000;
const HEAD = 16_000;
const TAIL = 47_000;

const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
const SECRET_PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted]"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[redacted]"],
  [/\b(authorization|bearer|token|password|secret)(\s*[:=]\s*|\s+)[^\s"']{8,}/gi, "$1$2[redacted]"],
];

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

function headBoundary(text: string, end: number): number {
  if (end <= 0 || end >= text.length) return end;
  return isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end)) ? end - 1 : end;
}

function tailBoundary(text: string, start: number): number {
  if (start <= 0 || start >= text.length) return start;
  return isHighSurrogate(text.charCodeAt(start - 1)) && isLowSurrogate(text.charCodeAt(start)) ? start + 1 : start;
}

export function sanitizeLog(raw: string, secrets: readonly string[] = []): string {
  let text = raw.toWellFormed().replace(ANSI, "").replace(/\r\n?/g, "\n").replace(CONTROL, "");
  for (const literal of secrets) {
    if (literal.length >= 8) text = text.split(literal).join("[redacted]");
  }
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement);
  if (text.length <= LOG_LIMIT) return text;
  const head = text.slice(0, headBoundary(text, HEAD));
  const tail = text.slice(tailBoundary(text, text.length - TAIL));
  const dropped = text.length - head.length - tail.length;
  return `${head}\n[... ${dropped} characters truncated ...]\n${tail}`.toWellFormed();
}
