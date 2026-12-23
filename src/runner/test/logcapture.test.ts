import { describe, expect, test } from "bun:test";
import { LogCapture } from "../src/logcapture.ts";

function render(max: number, chunks: readonly Uint8Array[]): string {
  const capture = new LogCapture(max);
  for (const chunk of chunks) capture.push(chunk);
  return capture.text();
}

describe("LogCapture", () => {
  test("round-trips in-budget UTF-8 at every midpoint offset around 2-, 3- and 4-byte characters", () => {
    for (const max of [32, 33]) {
      const midpoint = Math.floor(max / 2);
      for (const char of ["é", "€", "😀"]) {
        const charBytes = Buffer.byteLength(char, "utf8");
        for (let start = midpoint - charBytes; start <= midpoint + charBytes; start += 1) {
          const text = "x".repeat(start) + char + "y".repeat(4);
          expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(max);
          expect(render(max, [Buffer.from(text, "utf8")])).toBe(text);
        }
      }
    }
  });

  test("issue #13 round-trips in-budget UTF-8 at the default 256 KiB cap", () => {
    const max = 256 * 1024;
    const text = "x".repeat(max / 2 - 1) + "€\n";
    expect(render(max, [Buffer.from(text, "utf8")])).toBe(text);
  });

  test("round-trips in-budget UTF-8 pushed across chunks that split characters and the midpoint", () => {
    const max = 32;
    const text = "x".repeat(15) + "€" + "y".repeat(8);
    const bytes = Buffer.from(text, "utf8");
    const chunks = [
      bytes.subarray(0, 2),
      bytes.subarray(2, 8),
      bytes.subarray(8, 15),
      bytes.subarray(15, 16),
      bytes.subarray(16, 17),
      bytes.subarray(17, 20),
      bytes.subarray(20),
    ];
    expect(render(max, chunks)).toBe(text);
  });

  test("truncates oversized logs to the configured head and tail byte budget with the dropped-byte marker", () => {
    const max = 32;
    const text = "a".repeat(50) + "TAIL";
    const expected = "a".repeat(16) + "\n[... 22 bytes of output truncated ...]\n" + "a".repeat(12) + "TAIL";
    expect(render(max, [Buffer.from(text, "utf8")])).toBe(expected);
  });

  test("truncated logs keep valid UTF-8 when cuts split multi-byte characters across chunks", () => {
    const max = 32;
    const text = "ab" + "€".repeat(12) + "cd";
    const bytes = Buffer.from(text, "utf8");
    const chunks = [bytes.subarray(0, 9), bytes.subarray(9, 27), bytes.subarray(27)];
    const expected =
      "ab" + "€".repeat(4) + "\n[... 8 bytes of output truncated ...]\n" + "€".repeat(4) + "cd";
    const result = render(max, chunks);
    expect(result).toBe(expected);
    expect(result).not.toContain("\uFFFD");
  });
});
