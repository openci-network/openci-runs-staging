import { expect, test } from "bun:test";
import { LOG_LIMIT, sanitizeLog } from "./sanitize";

const EMOJI = "\u{1F600}";

function hasOrphanSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

test("truncation at the head boundary preserves surrogates without U+FFFD", () => {
  const raw = "a".repeat(15_999) + EMOJI + "b".repeat(64_000);
  const out = sanitizeLog(raw);
  expect(out).not.toContain("\uFFFD");
  expect(out).toBe(out.toWellFormed());
  expect(hasOrphanSurrogate(out)).toBe(false);
  expect(out).toBe("a".repeat(15_999) + "\n[... 17002 characters truncated ...]\n" + "b".repeat(47_000));
  expect(out.length).toBeLessThanOrEqual(LOG_LIMIT);
});

test("truncation at the tail boundary preserves surrogates without U+FFFD", () => {
  const raw = "a".repeat(20_000) + EMOJI + "b".repeat(46_999);
  const out = sanitizeLog(raw);
  expect(out).not.toContain("\uFFFD");
  expect(out).toBe(out.toWellFormed());
  expect(hasOrphanSurrogate(out)).toBe(false);
  expect(out).toBe("a".repeat(16_000) + "\n[... 4002 characters truncated ...]\n" + "b".repeat(46_999));
  expect(out.length).toBeLessThanOrEqual(LOG_LIMIT);
});

test("emoji entirely inside the kept head is preserved", () => {
  const raw = "a".repeat(15_998) + EMOJI + "b".repeat(64_000);
  const out = sanitizeLog(raw);
  expect(out).not.toContain("\uFFFD");
  expect(out).toBe(out.toWellFormed());
  expect(hasOrphanSurrogate(out)).toBe(false);
  expect(out).toBe("a".repeat(15_998) + EMOJI + "\n[... 17000 characters truncated ...]\n" + "b".repeat(47_000));
  expect(out.length).toBeLessThanOrEqual(LOG_LIMIT);
});

test("emoji entirely inside the kept tail is preserved", () => {
  const raw = "a".repeat(30_000) + EMOJI + "b".repeat(35_000);
  const out = sanitizeLog(raw);
  expect(out).not.toContain("\uFFFD");
  expect(out).toBe(out.toWellFormed());
  expect(hasOrphanSurrogate(out)).toBe(false);
  expect(out).toBe("a".repeat(16_000) + "\n[... 2002 characters truncated ...]\n" + "a".repeat(11_998) + EMOJI + "b".repeat(35_000));
  expect(out.length).toBeLessThanOrEqual(LOG_LIMIT);
});
