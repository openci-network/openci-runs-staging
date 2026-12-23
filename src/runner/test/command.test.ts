import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chooseCommand, CommandError, decodeCommandB64, MAX_COMMAND_B64_CHARS, MAX_COMMAND_BYTES, parseOpenciYml, validateCommand } from "../src/command.ts";

const b64 = (text: string): string => Buffer.from(text).toString("base64");

describe(".openci.yml", () => {
  test("accepts command alone, defaulting the image to debian", () => {
    expect(parseOpenciYml("command: make test\n")).toEqual({ command: "make test", image: "debian" });
  });

  test("accepts command and image: debian, including multi-line block scalars", () => {
    expect(parseOpenciYml("image: debian\ncommand: |\n  apt-get update\n  make test\n")).toEqual({ command: "apt-get update\nmake test\n", image: "debian" });
  });

  test("rejects every key other than command and image, naming them", () => {
    expect(() => parseOpenciYml("command: true\nenv:\n  A: b\nservices: x\n")).toThrow(/unsupported keys: env, services/);
  });

  test("rejects other images, a missing command, and non-string commands", () => {
    expect(() => parseOpenciYml("command: true\nimage: ubuntu\n")).toThrow(/image must be one of: debian/);
    expect(() => parseOpenciYml("image: debian\n")).toThrow(/needs a command key/);
    expect(() => parseOpenciYml("command: [make, test]\n")).toThrow(/must be a string/);
    expect(() => parseOpenciYml("command: 42\n")).toThrow(/must be a string/);
    expect(() => parseOpenciYml('command: ""\n')).toThrow(/must not be empty/);
  });

  test("rejects files that are not a YAML mapping", () => {
    for (const text of ["", "- command: true\n", "just a string\n", "command: [unclosed\n"]) expect(() => parseOpenciYml(text), text).toThrow(CommandError);
  });

  test("a command is capped at 4096 UTF-8 bytes and may not contain NUL", () => {
    expect(validateCommand("x".repeat(MAX_COMMAND_BYTES), "command")).toHaveLength(MAX_COMMAND_BYTES);
    expect(() => validateCommand("x".repeat(MAX_COMMAND_BYTES + 1), "command")).toThrow(/at most 4096 bytes/);
    expect(() => validateCommand("한".repeat(1366), "command")).toThrow(/at most 4096 bytes/);
    expect(() => validateCommand("a\0b", "command")).toThrow(/NUL/);
  });
});

describe("command_b64", () => {
  test("unset or empty means no caller command", () => {
    expect(decodeCommandB64(undefined)).toBeNull();
    expect(decodeCommandB64("")).toBeNull();
  });

  test("decodes UTF-8 commands", () => {
    expect(decodeCommandB64(b64("echo 한글 && make test"))).toBe("echo 한글 && make test");
  });

  test("rejects missing or misplaced base64 padding instead of decoding leniently (issue #162)", () => {
    for (const malformed of ["YQ=", "YWJj=", "YQ", "YQ==YQ=="]) {
      let error: unknown;
      try {
        decodeCommandB64(malformed);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(CommandError);
      expect((error as Error).message).toMatch(/not valid base64/);
    }
    expect(decodeCommandB64("YQ==")).toBe("a");
    expect(decodeCommandB64("YWJj")).toBe("abc");
  });

  test("rejects bad charset, oversize text, invalid UTF-8 and over-long commands", () => {
    expect(() => decodeCommandB64("not base64!")).toThrow(/not valid base64/);
    expect(() => decodeCommandB64("A".repeat(MAX_COMMAND_B64_CHARS + 4))).toThrow(/not valid base64/);
    expect(() => decodeCommandB64(Buffer.from([0xff, 0xfe, 0x41]).toString("base64"))).toThrow(/not valid UTF-8/);
    expect(() => decodeCommandB64(b64("x".repeat(MAX_COMMAND_BYTES + 1)))).toThrow(/at most 4096 bytes/);
    expect(() => decodeCommandB64(b64("   "))).toThrow(/must not be empty/);
  });
});

describe("command precedence", () => {
  let dir: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-command-")));
    mkdirSync(join(dir, "tests"));
    writeFileSync(join(dir, "go.mod"), "module x\n");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const files = (...paths: string[]) => paths.map((path) => ({ path, executable: false }));

  test("caller command beats .openci.yml, which beats auto-detection", () => {
    writeFileSync(join(dir, ".openci.yml"), "command: from-yml\n");
    expect(chooseCommand(dir, files(".openci.yml", "go.mod"), "from-caller")).toBe("from-caller");
    expect(chooseCommand(dir, files(".openci.yml", "go.mod"), null)).toBe("from-yml");
    expect(chooseCommand(dir, files("go.mod"), null)).toBeNull();
    expect(chooseCommand(dir, files("go.mod"), undefined)).toBeNull();
  });

  test("a caller command ignores even a broken .openci.yml", () => {
    writeFileSync(join(dir, ".openci.yml"), "bogus: [\n");
    expect(chooseCommand(dir, files(".openci.yml"), "from-caller")).toBe("from-caller");
    expect(() => chooseCommand(dir, files(".openci.yml"), null)).toThrow(CommandError);
  });

  test("an oversized .openci.yml is refused before parsing", () => {
    writeFileSync(join(dir, ".openci.yml"), `command: ${"x".repeat(70_000)}\n`);
    expect(() => chooseCommand(dir, files(".openci.yml"), null)).toThrow(/at most 65536 bytes/);
  });
});
