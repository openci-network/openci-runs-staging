import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { sharedEntry } from "../../../test-support/scratch.ts";

/** Bump when the layout of a shared runtime root changes so a cached entry is not reused. */
const LAYOUT_VERSION = "runtime-root-v1";

function stamp(path: string): string {
  const real = realpathSync(path);
  const info = statSync(real);
  return `${real}:${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`;
}

function entryKey(kind: string, material: string): string {
  const digest = createHash("sha256").update(`${LAYOUT_VERSION}\0${kind}\0${material}`).digest("hex").slice(0, 20);
  return `${kind}-${digest}`;
}

function linkOrCopy(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  try {
    linkSync(from, to);
  } catch {
    copyFileSync(from, to);
  }
}

/** Copies the shared libraries and dynamic loader of root/bin/executable into root/lib, which makes the root self-contained. */
async function addHostLibraries(root: string, executable: string): Promise<void> {
  const proc = Bun.spawn(["ldd", join(root, "bin", executable)], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
  const listing = await new Response(proc.stdout).text();
  for (const match of listing.matchAll(/(\/\S+) \(0x/g)) {
    const lib = realpathSync(match[1] as string);
    if (lib.startsWith(root)) continue;
    linkOrCopy(lib, join(root, "lib", basename(match[1] as string)));
  }
}

const roots = new Map<string, Promise<string>>();

function memo(key: string, build: () => Promise<string>): Promise<string> {
  const existing = roots.get(key);
  if (existing) return existing;
  const created = build();
  roots.set(key, created);
  return created;
}

export function nodeRoot(): Promise<string> {
  return memo("node", async () => {
    if (process.env.OPENCI_NODE_ROOT) return process.env.OPENCI_NODE_ROOT;
    const node = Bun.which("node");
    if (!node) throw new Error("set OPENCI_NODE_ROOT or put node on PATH to run the node sandbox tests");
    const real = realpathSync(node);
    return sharedEntry(entryKey("node", stamp(real)), async (root) => {
      linkOrCopy(real, join(root, "bin", "node"));
      await addHostLibraries(root, "node");
    });
  });
}

function findStandalonePython(): string | null {
  const base = join(homedir(), ".local/share/uv/python");
  if (!existsSync(base)) return null;
  const found = readdirSync(base).filter((n) => /^cpython-3\.\d+\.\d+-linux-x86_64-gnu$/.test(n)).sort();
  const latest = found[found.length - 1];
  return latest ? join(base, latest) : null;
}

export function pythonRoot(): Promise<string> {
  return memo("python", async () => {
    if (process.env.OPENCI_PYTHON_ROOT) return process.env.OPENCI_PYTHON_ROOT;
    const source = findStandalonePython();
    if (!source) throw new Error("set OPENCI_PYTHON_ROOT to a relocatable CPython tree to run the python sandbox tests");
    const binary = join(source, "bin", "python3");
    const key = entryKey("python", `${realpathSync(source)}:${existsSync(binary) ? stamp(binary) : "no-python3"}`);
    return sharedEntry(key, async (root) => {
      const copy = Bun.spawn(["cp", "-a", `${source}/.`, root], { stdout: "ignore", stderr: "pipe", stdin: "ignore" });
      if ((await copy.exited) !== 0) throw new Error(`cannot assemble python root: ${(await new Response(copy.stderr).text()).slice(0, 500)}`);
      await addHostLibraries(root, "python3");
    });
  });
}
