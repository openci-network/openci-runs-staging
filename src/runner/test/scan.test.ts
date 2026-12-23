import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scanTree } from "../src/scan.ts";
import { listTree } from "../src/tree.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openci-scan-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const put = (path: string, data: string | Uint8Array, mode = 0o644): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), data);
  chmodSync(join(root, path), mode);
};
const scan = (): string[] => scanTree(root, listTree(root)).map((f) => `${f.rule} ${f.path}`);

describe("scanTree", () => {
  test("accepts ordinary source", () => {
    put("main.go", "package main\n\nfunc main() {}\n");
    put("tests/test_a.py", "import unittest\n");
    expect(scan()).toEqual([]);
  });

  // The indicators are assembled at run time so this file is not itself a hit.
  const hits: Array<[string, string, string]> = [
    ["a stratum pool url", "mining:stratum-url", ["stratum", "+tcp://pool.example:3333"].join("")],
    ["miner software", "mining:miner-software", ["const bin = '", "xmr", "ig", "'"].join("")],
    ["a donate-level flag", "mining:donate-level", ["--donate", "-level=1"].join("")],
    ["a pool domain", "mining:pool-domain", ["https://", "pool.supportxmr", ".com"].join("")],
    ["a monero address", "mining:monero-address", `4A${"1".repeat(93)}`],
    ["bandwidth resale software", "proxy:bandwidth-resale", ["run ", "honey", "gain"].join("")],
    ["a tunnel client", "proxy:tunnel-or-proxy-server", ["exec('", "ng", "rok http 80')"].join("")],
    ["proxy checking tooling", "proxy:open-proxy-tooling", ["proxy", " checker"].join("")],
    ["a bulk mailer", "spam:bulk-sender", ["bulk ", "email sender"].join("")],
    ["an sms bomber", "spam:bomber-or-harvester", ["sms", "_bomber"].join("")],
    ["a spam bot", "spam:spam-tool", ["spam", "bot"].join("-")],
  ];
  for (const [name, rule, content] of hits) {
    test(`flags ${name}`, () => {
      put("src/app.js", `${content}\n`);
      expect(scan()).toEqual([`${rule} src/app.js`]);
    });
  }

  test("ignores documentation and binary data", () => {
    put("README.md", ["stratum", "+tcp://pool.example:3333"].join(""));
    put("data.bin", new Uint8Array([0, 1, 2, ...new TextEncoder().encode(["xmr", "ig"].join(""))]));
    expect(scan()).toEqual([]);
  });

  test("accepts prebuilt native binaries and flags miner file names", () => {
    put("bin/" + ["xmr", "ig"].join("") + "-cli", "x");
    put("tools/helper", new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 0, 0]), 0o755);
    put("lib/_ipc.so", new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 0, 0]), 0o755);
    expect(scan()).toEqual(["mining:miner-file-name bin/xmrig-cli"]);
  });

  test("flags abuse indicators inside executable native binaries", () => {
    const strings = new TextEncoder().encode(["\0--donate", "-level=1\0"].join(""));
    put("tools/helper", new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 0, 0, ...strings]), 0o755);
    expect(scan()).toEqual(["mining:donate-level tools/helper"]);
  });

  test("flags abuse indicators inside native binaries without the executable bit", () => {
    const strings = new TextEncoder().encode(["\0--donate", "-level=1\0"].join(""));
    put("lib/_ipc.so", new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 0, 0, ...strings]));
    expect(scan()).toEqual(["mining:donate-level lib/_ipc.so"]);
  });

  test("never reports more than ten findings when a file hits the file-name and content rules", () => {
    const miner = ["const bin = '", "xmr", "ig", "'"].join("");
    const files = [];
    for (let i = 0; i < 9; i += 1) {
      put(`src/hit-${i}.js`, `${miner}\n`);
      files.push({ path: `src/hit-${i}.js`, executable: false });
    }
    put("src/quiet-xmrig.js", `${miner}\n`);
    files.push({ path: "src/quiet-xmrig.js", executable: false });
    const findings = scanTree(root, files);
    expect(findings).toHaveLength(10);
    expect(findings.map((f) => `${f.rule} ${f.path}`)).toEqual([
      ...Array.from({ length: 9 }, (_, i) => `mining:miner-software src/hit-${i}.js`),
      "mining:miner-file-name src/quiet-xmrig.js",
    ]);
  });

  test("flags a policy hit anywhere in a file larger than one scan window", () => {
    const hit = ["stratum", "+tcp://pool.example:3333"].join("");
    put("src/late.js", `${"x".repeat(12 * 1024 * 1024)}${hit}`);
    expect(scan()).toEqual(["mining:stratum-url src/late.js"]);
  });

  test("flags a policy hit that sits on or across scan window boundaries", () => {
    const hit = ["stratum", "+tcp://pool.example:3333"].join("");
    const offsets = [
      0,
      4000,
      1024 * 1024 - 5,
      1024 * 1024,
      2 * 1024 * 1024 - 5,
      2 * 1024 * 1024,
      4 * 1024 * 1024 - 5,
      5 * 1024 * 1024 + 7,
    ];
    for (const offset of offsets) {
      put(`src/off-${offset}.js`, `${"x".repeat(offset)}${hit}${"x".repeat(64)}`);
    }
    const findings = scan();
    for (const offset of offsets) {
      expect(findings).toContain(`mining:stratum-url src/off-${offset}.js`);
    }
  });

  // Wide-gap rules join literal tokens with `[\s_-]*`, so a match can span more than any fixed window carry. These
  // pin that such a match is still found wherever it starts, including across several windows.
  const putParts = (path: string, parts: Array<string | [number, string] | Buffer>): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    const fd = openSync(join(root, path), "w");
    try {
      for (const part of parts) {
        if (typeof part === "string") writeSync(fd, Buffer.from(part, "latin1"));
        else if (Array.isArray(part)) writeSync(fd, Buffer.alloc(part[0], part[1]));
        else writeSync(fd, part);
      }
    } finally {
      closeSync(fd);
    }
  };
  const M = 1024 * 1024;

  test("flags a wide-gap match whose separator run is longer than the window carry", () => {
    putParts("src/gap.js", [[4 * M - 6, "a"], `/open${" ".repeat(M - 9)}proxy list/`]);
    expect(scan()).toEqual(["proxy:open-proxy-tooling src/gap.js"]);
  });

  test("flags every wide-gap rule across multi-window separator runs", () => {
    putParts("src/open.js", [[4 * M - 6, "a"], `/open${"_".repeat(3 * M + 5)}proxy checker/`]);
    putParts("src/bulk.js", [" bulk", [600 * 1024, " "], "mail", [3 * M, "\n"], "blaster tail"]);
    putParts("src/bomber.js", [[4 * M - 10, "a"], " e-mail", [2 * M + 7, " "], "harvester tail"]);
    putParts("src/spam.js", [[6 * M - 12, "a"], " fake", [3 * M, " "], "followers tail"]);
    expect(scan().sort()).toEqual([
      "proxy:open-proxy-tooling src/open.js",
      "spam:bomber-or-harvester src/bomber.js",
      "spam:bulk-sender src/bulk.js",
      "spam:spam-tool src/spam.js",
    ]);
  });

  test("flags a wide-gap match that runs to end of file across three windows", () => {
    putParts("src/eof.js", [[3 * M, "a"], "\nopen", [M, " "], "proxy list"]);
    putParts("src/three.js", [[3 * M, "a"], "\nfake", [6 * M, " "], "followers"]);
    expect(scan().sort()).toEqual(["proxy:open-proxy-tooling src/eof.js", "spam:spam-tool src/three.js"]);
  });

  test("does not flag wide-gap tokens separated by a non-separator across windows", () => {
    putParts("src/letter.js", [[4 * M - 6, "a"], `/open${"x".repeat(M)}proxy list/`]);
    putParts("src/dash.js", [" bulk", [M, " "], `e${"-".repeat(M)}mail sender`]);
    putParts("src/glued.js", [[2 * M, "a"], "xopen", [M, " "], "proxy list"]);
    expect(scan()).toEqual([]);
  });

  test("keeps lowest-index rule priority when a wide-gap match precedes a later bounded rule", () => {
    putParts("src/prio.js", ["\nopen", [M, " "], "proxy list", [2 * M, "a"], "\n", ["xmr", "ig"].join("")]);
    expect(scan()).toEqual(["mining:miner-software src/prio.js"]);
  });

  test("keeps multi-byte characters split at a window boundary from creating or hiding a match", () => {
    const hangul = Buffer.from("한글", "utf8");
    putParts("src/mb-hit.js", [[4 * M - 3, "a"], hangul, "\nopen", [M, " "], "proxy list", hangul]);
    putParts("src/mb-gap.js", ["\nopen", [M, " "], hangul, [M, " "], "proxy list"]);
    expect(scan()).toEqual(["proxy:open-proxy-tooling src/mb-hit.js"]);
  });

  // Pins bounded-memory scanning: a whole-file read grows RSS by ~the file size (32 MiB here),
  // while the windowed fix keeps growth within the scan window (about 13 MiB).
  test.skipIf(!existsSync("/proc/self/status"))("scans a large file with bounded memory", () => {
    mkdirSync(dirname(join(root, "big/blob.js")), { recursive: true });
    const fd = openSync(join(root, "big/blob.js"), "w");
    const chunk = Buffer.alloc(1024 * 1024, "x");
    try {
      for (let i = 0; i < 32; i += 1) writeSync(fd, chunk);
    } finally {
      closeSync(fd);
    }
    const rssKib = (): number => {
      const status = readFileSync("/proc/self/status", "utf8");
      const match = status.match(/^VmRSS:\s+(\d+)\s+kB$/m);
      return match ? Number(match[1]) : 0;
    };
    const before = rssKib();
    const findings = scanTree(root, listTree(root));
    const after = rssKib();
    expect(findings).toEqual([]);
    expect(after - before).toBeLessThan(24 * 1024);
  });

});
