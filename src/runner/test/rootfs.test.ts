import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NESTED_LAYER, NO_NESTED_NOTE, prepareRootfs, type BindMount } from "../src/rootfs.ts";
import { nodeToolchain } from "../src/toolchain.ts";

const scratch = mkdtempSync(join(tmpdir(), "openci-rootfs-shadow-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const DEBIAN_LIBS = join("usr/lib/x86_64-linux-gnu");
const LIBS = ["libc.so.6", "ld-linux-x86-64.so.2", "libz.so.1"];

function writeRootfs(): string {
  const rootfs = join(scratch, "debian");
  mkdirSync(join(rootfs, DEBIAN_LIBS), { recursive: true });
  for (const lib of LIBS) writeFileSync(join(rootfs, DEBIAN_LIBS, lib), `debian-${lib}`);
  return rootfs;
}

function writeRuntime(name: string, dirs: readonly string[]): string {
  const runtime = join(scratch, name);
  for (const dir of dirs) {
    mkdirSync(join(runtime, dir), { recursive: true });
    for (const lib of LIBS) writeFileSync(join(runtime, dir, lib), `runtime-${lib}`);
  }
  return runtime;
}

async function prepare(runtimeRoot: string, rootfs: string, nestedSandbox = false): Promise<{ mounts: BindMount[]; rootDir: string; helperDir: string }> {
  const jobDir = mkdtempSync(join(scratch, "job-"));
  const layout = await prepareRootfs({
    jobDir,
    rootfs,
    runtimes: { node: runtimeRoot },
    bunBinary: process.execPath,
    proxySocket: null,
    nestedSandbox,
    source: { repository: "example/demo", sha: "0".repeat(40) },
    limits: { cpus: 1, memoryBytes: 2 * 1024 * 1024 * 1024 },
  });
  return { mounts: [...layout.readOnlyMounts], rootDir: layout.rootDir, helperDir: layout.helperDir };
}

const shadowOf = (rootDir: string, sandboxPath: string): BindMount => ({
  hostPath: realpathSync(join(rootDir, DEBIAN_LIBS, sandboxPath.split("/").at(-1) as string)),
  sandboxPath,
});

describe("the job's start script", () => {
  // bubblewrap's --block-fd 0 closes descriptor 0, so the script starts without one.
  const start = async (nested: boolean, command: string): Promise<string> => {
    const { helperDir } = await prepare(writeRuntime(`entry-${nested}`, ["lib"]), writeRootfs(), nested);
    const proc = Bun.spawn(["bash", "-c", 'exec 0<&-; exec bash "$0" "$1"', join(helperDir, "entry.sh"), command], { stdout: "pipe", stderr: "pipe" });
    return (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
  };

  test("one layer says at the top of the job log that nested sandboxes are unsupported, and gives the command an open stdin", async () => {
    const lines = (await start(false, "readlink /proc/self/fd/0")).trim().split("\n");
    expect(lines[0]).toBe(NO_NESTED_NOTE);
    expect(lines.at(-1)).toBe("/dev/null");
  });

  test("two layers start the command through the inner layer without the notice", async () => {
    const { helperDir } = await prepare(writeRuntime("entry-script", ["lib"]), writeRootfs(), true);
    const script = await Bun.file(join(helperDir, "entry.sh")).text();
    expect(script).toContain(`exec ${NESTED_LAYER.join(" ")} /bin/bash -lc "$1" </dev/null\n`);
    expect(script).not.toContain(NO_NESTED_NOTE);
  });
});

describe("prepareRootfs glibc shadows", () => {
  test("a lib64 runtime shadows Debian glibc under /opt/node/lib64", async () => {
    const rootfs = writeRootfs();
    const runtime = writeRuntime("node64", ["lib64"]);
    expect(nodeToolchain(runtime).elfLoader).toBe(join(runtime, "lib64/ld-linux-x86-64.so.2"));

    const { mounts, rootDir } = await prepare(runtime, rootfs);
    const shadows = mounts.filter((m) => m.sandboxPath.startsWith("/opt/node/"));
    expect(shadows.sort((a, b) => a.sandboxPath.localeCompare(b.sandboxPath))).toEqual(
      LIBS.map((lib) => shadowOf(rootDir, `/opt/node/lib64/${lib}`)).sort((a, b) => a.sandboxPath.localeCompare(b.sandboxPath)),
    );
  });

  test("a lib runtime keeps its /opt/node/lib shadows and gets no lib64 mount", async () => {
    const rootfs = writeRootfs();
    const runtime = writeRuntime("node", ["lib"]);
    expect(nodeToolchain(runtime).elfLoader).toBe(join(runtime, "lib/ld-linux-x86-64.so.2"));

    const { mounts, rootDir } = await prepare(runtime, rootfs);
    const shadows = mounts.filter((m) => m.sandboxPath.startsWith("/opt/node/"));
    expect(shadows.sort((a, b) => a.sandboxPath.localeCompare(b.sandboxPath))).toEqual(
      LIBS.map((lib) => shadowOf(rootDir, `/opt/node/lib/${lib}`)).sort((a, b) => a.sandboxPath.localeCompare(b.sandboxPath)),
    );
  });

  test("a runtime with both lib and lib64 shadows each directory", async () => {
    const rootfs = writeRootfs();
    const runtime = writeRuntime("node-both", ["lib", "lib64"]);

    const { mounts, rootDir } = await prepare(runtime, rootfs);
    const sandboxPaths = mounts.map((m) => m.sandboxPath).filter((path) => path.startsWith("/opt/node/"));
    expect(sandboxPaths.sort()).toEqual([
      ...LIBS.map((lib) => `/opt/node/lib/${lib}`),
      ...LIBS.map((lib) => `/opt/node/lib64/${lib}`),
    ].sort());
    expect(mounts).toContainEqual(shadowOf(rootDir, "/opt/node/lib64/libc.so.6"));
    expect(mounts).toContainEqual(shadowOf(rootDir, "/opt/node/lib/libc.so.6"));
  });

  test("with no runtime mounts the profile.d PATH has no empty entry and repo files do not shadow system commands", async () => {
    const rootfs = writeRootfs();
    const jobDir = mkdtempSync(join(scratch, "job-"));
    const layout = await prepareRootfs({
      jobDir,
      rootfs,
      runtimes: {},
      bunBinary: process.execPath,
      proxySocket: null,
      nestedSandbox: true,
      source: { repository: "example/demo", sha: "0".repeat(40) },
      limits: { cpus: 1, memoryBytes: 2 * 1024 * 1024 * 1024 },
    });
    const profilePath = join(layout.rootDir, "etc/profile.d/00-openci.sh");
    expect(readFileSync(profilePath, "utf8")).toBe('export PATH="$HOME/.local/bin:/opt/bun/bin:/opt/openci/rust-tools:$HOME/.cargo/bin:$PATH:/opt/openci/tools"\n');
    expect(readdirSync(join(layout.helperDir, "rust-tools")).sort()).toEqual(["cargo-clippy", "cargo-fmt", "clippy-driver", "rustfmt"]);
    expect(realpathSync(join(layout.helperDir, "rust-tools/rustfmt"))).toBe(realpathSync(join(layout.helperDir, "tools/rustfmt")));
    expect((layout.env.PATH ?? "").split(":")).not.toContain("");
    const work = join(jobDir, "work");
    mkdirSync(work);
    writeFileSync(join(work, "ls"), "#!/bin/sh\necho SHADOWED-BY-REPO\n", { mode: 0o755 });
    const proc = Bun.spawnSync(["/bin/bash", "-c", `. ${JSON.stringify(profilePath)}; command -v ls`], { cwd: work, env: { PATH: "/usr/bin:/bin", HOME: "/root" }, stdout: "pipe", stderr: "pipe" });
    expect(proc.stdout.toString().trim()).toBe("/usr/bin/ls");
  });

  test("apt answers its own questions with yes", async () => {
    const { rootDir } = await prepare(writeRuntime("apt-yes", ["lib"]), writeRootfs());
    const proc = Bun.spawnSync(["apt-config", "-c", join(rootDir, "etc/apt/apt.conf.d/99openci"), "dump", "--format", "%v", "APT::Get::Assume-Yes"], { env: { PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe" });
    expect({ code: proc.exitCode, value: proc.stdout.toString(), err: proc.stderr.toString() }).toEqual({ code: 0, value: "true", err: "" });
  });

  test("a command pip installed is found after the chosen Python and before the system's, also when the job adds to PATH", async () => {
    const { rootDir } = await prepareRootfs({
      jobDir: mkdtempSync(join(scratch, "job-")), rootfs: writeRootfs(), runtimes: { python: writeRuntime("python-path", ["lib"]) }, bunBinary: process.execPath,
      proxySocket: null, nestedSandbox: true, source: { repository: "example/demo", sha: "0".repeat(40) }, limits: { cpus: 1, memoryBytes: 2 * 1024 * 1024 * 1024 },
    });
    const profile = readFileSync(join(rootDir, "etc/profile.d/00-openci.sh"), "utf8");
    const at = mkdtempSync(join(scratch, "path-"));
    const put = (dir: string, ...names: string[]): void => {
      mkdirSync(join(at, dir), { recursive: true });
      for (const name of names) writeFileSync(join(at, dir, name), "#!/bin/sh\n", { mode: 0o755 });
    };
    put("opt/python/bin", "python3");
    put("root/.local/bin", "python3", "pytest", "black");
    put("usr/bin", "python3", "pytest");
    put("added", "black");
    const script = `${profile.replaceAll("/opt/python/", `${at}/opt/python/`)}type -P python3 pytest; PATH="${at}/added:$PATH"; type -P python3 pytest black`;
    const proc = Bun.spawnSync(["/bin/bash", "-c", script], { env: { PATH: `${at}/usr/bin`, HOME: join(at, "root") }, stdout: "pipe", stderr: "pipe" });
    const found = ["opt/python/bin/python3", "root/.local/bin/pytest"];
    expect(proc.stdout.toString().trim().split("\n")).toEqual([...found, ...found, "added/black"].map((path) => join(at, path)));
  });
});
