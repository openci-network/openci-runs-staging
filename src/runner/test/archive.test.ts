import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ArchiveError, extractTarGz, TarExtractor } from "../src/archive.ts";
import { buildTar, buildTarGz, type TarEntry } from "./helpers/tar.ts";

const LIMITS = { maxUnpackedBytes: 1024 * 1024, maxFileBytes: 512 * 1024, maxEntries: 100 };

let sandbox: string;
let dest: string;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "openci-archive-"));
  dest = join(sandbox, "src");
});
afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

const good: TarEntry[] = [
  { name: "repo-abc/" },
  { name: "repo-abc/go.mod", data: "module example.com/x\n" },
  { name: "repo-abc/sub/" },
  { name: "repo-abc/sub/run.sh", data: "#!/bin/sh\n", mode: 0o755 },
];

function extract(entries: readonly TarEntry[], limits = LIMITS): void {
  extractTarGz(buildTarGz(entries), dest, limits);
}

describe("symlinks", () => {
  test("links inside the tree are kept, links that leave it are dropped", () => {
    const result = extract2([
      ...good,
      { name: "repo-abc/docs/" },
      { name: "repo-abc/docs/mod", type: "2", linkname: "../go.mod" },
      { name: "repo-abc/abs", type: "2", linkname: "/etc/passwd" },
      { name: "repo-abc/up", type: "2", linkname: "../outside" },
      { name: "repo-abc/here", type: "2", linkname: "." },
      { name: "repo-abc/here/escape", type: "2", linkname: "../outside" },
    ]);
    expect(readFileSync(join(dest, "docs", "mod"), "utf8")).toBe("module example.com/x\n");
    expect(lstatSync(join(dest, "docs", "mod")).isSymbolicLink()).toBe(true);
    for (const gone of ["abs", "up"]) expect(existsSync(join(dest, gone))).toBe(false);
    // "here" had to exist as a real directory for its child, so the "here -> ." link is dropped and "../outside" stays in the tree.
    expect(lstatSync(join(dest, "here")).isSymbolicLink()).toBe(false);
    expect(resolve(join(dest, "here"), readlinkSync(join(dest, "here", "escape")))).toBe(join(dest, "outside"));
    expect(result.skippedLinks).toBe(3);
  });

  test("a file entry cannot be written through a link, because links are made last", () => {
    extract2([...good, { name: "repo-abc/lnk", type: "2", linkname: "sub" }, { name: "repo-abc/lnk/new.txt", data: "x" }]);
    expect(lstatSync(join(dest, "lnk")).isDirectory()).toBe(true);
    expect(existsSync(join(dest, "sub", "new.txt"))).toBe(false);
  });

  test("a link that escapes through an earlier link is dropped", () => {
    const result = extract2([
      ...good,
      { name: "repo-abc/a/" },
      { name: "repo-abc/x", type: "2", linkname: "a/.." },
      { name: "repo-abc/y", type: "2", linkname: "x/.." },
      { name: "repo-abc/l1", type: "2", linkname: "y/.." },
    ]);
    // x -> a/.. resolves to the extraction root itself and stays.
    expect(lstatSync(join(dest, "x")).isSymbolicLink()).toBe(true);
    expect(realpathSync(join(dest, "x"))).toBe(dest);
    // y -> x/.. would leave the root through x, so y is dropped; l1 -> y/.. then stays dangling inside the root.
    expect(existsSync(join(dest, "y"))).toBe(false);
    expect(lstatSync(join(dest, "l1")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(dest, "l1"))).toBe(false);
    expect(result.skippedLinks).toBe(1);
  });

  test("a link that only escapes once a later link fills in its target is dropped", () => {
    // x -> p/.. looks inside while p does not exist; p -> . later makes x resolve to the root's parent.
    const result = extract2([
      ...good,
      { name: "repo-abc/x", type: "2", linkname: "p/.." },
      { name: "repo-abc/p", type: "2", linkname: "." },
    ]);
    expect(existsSync(join(dest, "x"))).toBe(false);
    expect(lstatSync(join(dest, "p")).isSymbolicLink()).toBe(true);
    expect(realpathSync(join(dest, "p"))).toBe(dest);
    expect(result.skippedLinks).toBe(1);
  });

  test("links chained inside the tree stay and read through to their target", () => {
    const result = extract2([
      ...good,
      { name: "repo-abc/sub/alias", type: "2", linkname: "run.sh" },
      { name: "repo-abc/top", type: "2", linkname: "sub" },
      { name: "repo-abc/through", type: "2", linkname: "top/alias" },
    ]);
    expect(result.skippedLinks).toBe(0);
    expect(readFileSync(join(dest, "through"), "utf8")).toBe("#!/bin/sh\n");
    expect(realpathSync(join(dest, "through"))).toBe(join(dest, "sub", "run.sh"));
  });

  test("a symlink loop is broken by dropping one link", () => {
    const result = extract2([
      ...good,
      { name: "repo-abc/a", type: "2", linkname: "b" },
      { name: "repo-abc/b", type: "2", linkname: "a" },
    ]);
    expect(result.skippedLinks).toBe(1);
    expect(existsSync(join(dest, "a"))).toBe(false);
    expect(lstatSync(join(dest, "b")).isSymbolicLink()).toBe(true);
  });

  test("a long chain of links inside the tree is kept", () => {
    const chain = Array.from({ length: 30 }, (_, i) => ({ name: `repo-abc/k${i}`, type: "2", linkname: i === 0 ? "go.mod" : `k${i - 1}` }));
    const result = extract2([...good, ...chain]);
    expect(result.skippedLinks).toBe(0);
    expect(readFileSync(join(dest, "k29"), "utf8")).toBe("module example.com/x\n");
    expect(realpathSync(join(dest, "k29"))).toBe(join(dest, "go.mod"));
  });
});

function extract2(entries: readonly TarEntry[]) {
  return extractTarGz(buildTarGz(entries), dest, LIMITS);
}

describe("TarExtractor", () => {
  test.each([1, 511, 700])("gives the same tree when the tar arrives in %i-byte chunks", (size) => {
    const big = "x".repeat(1500);
    const long = `repo-abc/${"d".repeat(120)}/file.go`;
    const tar = buildTar([
      { name: "pax_global_header", type: "g", pax: { comment: "0123456789abcdef0123456789abcdef01234567" } },
      ...good,
      { name: "repo-abc/big.txt", data: big },
      { name: "repo-abc/placeholder", pax: { path: long }, data: "package d\n" },
    ]);
    const extractor = new TarExtractor(dest, LIMITS);
    for (let i = 0; i < tar.length; i += size) extractor.push(tar.subarray(i, i + size));
    expect(extractor.end().entries).toBe(6);
    expect(readFileSync(join(dest, "big.txt"), "utf8")).toBe(big);
    expect(readFileSync(join(dest, "sub", "run.sh"), "utf8")).toBe("#!/bin/sh\n");
    expect(readFileSync(join(dest, "d".repeat(120), "file.go"), "utf8")).toBe("package d\n");
  });

  test("stops a stream that ends inside an entry", () => {
    const tar = buildTar([...good, { name: "repo-abc/big.txt", data: "x".repeat(1500) }]);
    const extractor = new TarExtractor(dest, LIMITS);
    extractor.push(tar.subarray(0, tar.length - 1500));
    expect(() => extractor.end()).toThrow("truncated tar archive");
    extractor.abort();
  });
});

describe("extractTarGz", () => {
  test("extracts regular files and directories, stripping the top-level directory", () => {
    const result = extractTarGz(buildTarGz(good), dest, LIMITS);
    expect(result.entries).toBe(4);
    expect(readFileSync(join(dest, "go.mod"), "utf8")).toBe("module example.com/x\n");
    expect(statSync(join(dest, "sub", "run.sh")).mode & 0o777).toBe(0o755);
    expect(statSync(join(dest, "go.mod")).mode & 0o777).toBe(0o644);
  });

  test("files and directories keep their usual modes under the runner's private umask, which stays as it was", () => {
    const before = process.umask(0o077);
    try {
      extract(good);
      expect(["sub", "sub/run.sh", "go.mod"].map((path) => (statSync(join(dest, path)).mode & 0o777).toString(8))).toEqual(["755", "755", "644"]);
      expect((statSync(dest).mode & 0o777).toString(8)).toBe("700");
      expect(process.umask()).toBe(0o077);
    } finally {
      process.umask(before);
    }
  });

  test("accepts GitHub-style global pax header and pax long paths", () => {
    const long = `repo-abc/${"d".repeat(120)}/file.go`;
    const entries: TarEntry[] = [{ name: "pax_global_header", type: "g", pax: { comment: "0123456789abcdef0123456789abcdef01234567" } }, ...good, { name: "repo-abc/placeholder", pax: { path: long }, data: "package x\n" }];
    const gz = Bun.gzipSync(buildTar(entries));
    extractTarGz(gz, dest, LIMITS);
    expect(readFileSync(join(dest, "d".repeat(120), "file.go"), "utf8")).toBe("package x\n");
  });

  const rejected: Array<[string, TarEntry[]]> = [
    ["parent traversal", [...good, { name: "repo-abc/../../evil", data: "x" }]],
    ["traversal in the middle", [...good, { name: "repo-abc/sub/../../../evil", data: "x" }]],
    ["absolute path", [{ name: "/etc/passwd", data: "x" }]],
    ["traversal through a pax path override", [...good, { name: "repo-abc/ok", pax: { path: "repo-abc/../../evil" }, data: "x" }]],
    ["dot component", [...good, { name: "repo-abc/./x", data: "x" }]],
    ["backslash in a name", [...good, { name: "repo-abc/a\\..\\b", data: "x" }]],
    ["hard link", [...good, { name: "repo-abc/hard", type: "1", linkname: "repo-abc/go.mod" }]],
    ["character device", [...good, { name: "repo-abc/dev", type: "3" }]],
    ["fifo", [...good, { name: "repo-abc/fifo", type: "6" }]],
    ["second top-level directory", [...good, { name: "other/file", data: "x" }]],
    ["file at the top level", [{ name: "loose", data: "x" }]],
    ["duplicate file", [...good, { name: "repo-abc/go.mod", data: "again" }]],
    ["bad checksum", [{ name: "repo-abc/x", data: "x", corruptChecksum: true }]],
    ["pax size override", [...good, { name: "repo-abc/y", pax: { size: "5" }, data: "x" }]],
  ];
  for (const [name, entries] of rejected) {
    test(`rejects ${name}`, () => {
      expect(() => extract(entries)).toThrow(ArchiveError);
      expect(existsSync(join(sandbox, "evil"))).toBe(false);
      expect(existsSync(join(sandbox, "..", "evil"))).toBe(false);
    });
  }

  test("rejects too many entries", () => {
    expect(() => extract(good, { ...LIMITS, maxEntries: 2 })).toThrow("more than 2 files, over the file-count limit");
  });

  test("rejects a file above the per-file cap", () => {
    const entries = [...good, { name: "repo-abc/big", data: new Uint8Array(600 * 1024) }];
    expect(() => extract(entries)).toThrow("over the 0.5 MB per-file limit");
  });

  test("rejects an archive whose files sum above the unpacked cap", () => {
    const entries = [...good, ...[1, 2, 3].map((i) => ({ name: `repo-abc/f${i}`, data: new Uint8Array(400 * 1024) }))];
    expect(() => extract(entries)).toThrow("MB unpacked, over the unpacked limit");
  });

  test("bounds decompression of a gzip bomb before parsing it", () => {
    const bomb = Bun.gzipSync(new Uint8Array(64 * 1024 * 1024));
    expect(bomb.length).toBeLessThan(200 * 1024);
    expect(() => extractTarGz(bomb, dest, LIMITS)).toThrow("MB unpacked, over the unpacked limit");
  });

  test("rejects non-gzip input, truncated tar and empty archives", () => {
    expect(() => extractTarGz(new TextEncoder().encode("not gzip"), dest, LIMITS)).toThrow("not valid gzip");
    const truncated = Bun.gzipSync(buildTar(good).subarray(0, 700));
    expect(() => extractTarGz(truncated, dest, LIMITS)).toThrow(ArchiveError);
    expect(() => extractTarGz(Bun.gzipSync(new Uint8Array(1024)), dest, LIMITS)).toThrow("empty");
  });
});
