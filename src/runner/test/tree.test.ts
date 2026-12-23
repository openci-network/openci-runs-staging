import { afterEach, describe, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractTarGz } from "../src/archive.ts";
import { chooseCommand } from "../src/command.ts";
import { detectProject } from "../src/project.ts";
import { listTree } from "../src/tree.ts";
import { buildTarGz, type TarEntry } from "./helpers/tar.ts";

const LIMITS = { maxUnpackedBytes: 1024 * 1024, maxFileBytes: 512 * 1024, maxEntries: 100 };
const roots: string[] = [];

function extracted(entries: readonly TarEntry[]): { root: string; skippedLinks: number } {
  const sandbox = mkdtempSync(join(tmpdir(), "openci-tree-"));
  roots.push(sandbox);
  const root = join(sandbox, "src");
  const result = extractTarGz(buildTarGz(entries), root, LIMITS);
  return { root, skippedLinks: result.skippedLinks };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("listTree symlinks", () => {
  test("an in-tree .openci.yml link is listed and its command beats auto-detection", () => {
    const { root } = extracted([
      { name: "repo-abc/" },
      { name: "repo-abc/ci/" },
      { name: "repo-abc/ci/openci.yml", data: "command: echo from-yml\n" },
      { name: "repo-abc/.openci.yml", type: "2", linkname: "ci/openci.yml" },
      { name: "repo-abc/go.mod", data: "module example.com/demo\n" },
    ]);
    const files = listTree(root);
    expect(files.map(({ path }) => path)).toContain(".openci.yml");
    expect(chooseCommand(root, files, null)).toBe("echo from-yml");
  });

  test("an in-tree .openci.yml link chain resolves to its target", () => {
    const { root } = extracted([
      { name: "repo-abc/" },
      { name: "repo-abc/ci/" },
      { name: "repo-abc/ci/openci.yml", data: "command: echo chained\n" },
      { name: "repo-abc/link.yml", type: "2", linkname: "ci/openci.yml" },
      { name: "repo-abc/.openci.yml", type: "2", linkname: "link.yml" },
    ]);
    expect(chooseCommand(root, listTree(root), null)).toBe("echo chained");
  });

  test("symlinked go.mod and package.json are detected as projects", () => {
    const go = extracted([
      { name: "repo-abc/" },
      { name: "repo-abc/config/" },
      { name: "repo-abc/config/go.mod", data: "module example.com/demo\n" },
      { name: "repo-abc/go.mod", type: "2", linkname: "config/go.mod" },
    ]);
    expect(detectProject(listTree(go.root))?.ecosystem).toBe("go");

    const node = extracted([
      { name: "repo-abc/" },
      { name: "repo-abc/config/" },
      { name: "repo-abc/config/package.json", data: '{"name":"demo"}\n' },
      { name: "repo-abc/package.json", type: "2", linkname: "config/package.json" },
      { name: "repo-abc/test/" },
      { name: "repo-abc/test/a.js", data: "// test\n" },
    ]);
    expect(detectProject(listTree(node.root))?.ecosystem).toBe("node");
  });

  test("links that leave the extracted tree are still dropped before listing", () => {
    const { root, skippedLinks } = extracted([
      { name: "repo-abc/" },
      { name: "repo-abc/ci/" },
      { name: "repo-abc/ci/openci.yml", data: "command: echo in-tree\n" },
      { name: "repo-abc/.openci.yml", type: "2", linkname: "../outside.yml" },
      { name: "repo-abc/abs.yml", type: "2", linkname: "/etc/passwd" },
      { name: "repo-abc/go.mod", type: "2", linkname: "../../outside.mod" },
    ]);
    expect(skippedLinks).toBe(3);
    for (const path of [".openci.yml", "abs.yml", "go.mod"]) expect(lstatSync(join(root, path), { throwIfNoEntry: false })).toBeUndefined();
    const files = listTree(root);
    expect(files.map(({ path }) => path).sort()).toEqual(["ci/openci.yml"]);
    expect(chooseCommand(root, files, null)).toBeNull();
    expect(detectProject(files)).toBeNull();
  });

  test("directory, dangling and looping links are skipped without throwing", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "openci-tree-links-"));
    roots.push(sandbox);
    const root = join(sandbox, "src");
    mkdirSync(join(root, "dir"), { recursive: true });
    writeFileSync(join(root, "dir", "file.txt"), "x\n");
    writeFileSync(join(root, "ok.txt"), "ok\n");
    symlinkSync("dir", join(root, "dir-link"));
    symlinkSync("missing", join(root, "broken"));
    symlinkSync("loop", join(root, "loop"));
    expect(listTree(root).map(({ path }) => path).sort()).toEqual(["dir/file.txt", "ok.txt"]);
  });
});
