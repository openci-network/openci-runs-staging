import { chmodSync, copyFileSync, existsSync, mkdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { sharedEntry } from "../../../test-support/scratch.ts";

/** Bump when the layout of the generated Debian root changes so a cached entry is not reused. */
const LAYOUT_VERSION = "debian-test-root-v3";
const TOOLS = ["bash", "seq", "sleep", "cat", "ls", "id", "env", "mkdir", "touch", "chmod", "head", "rm", "cp", "true", "false", "tr", "uname", "cut", "wc", "printf", "tar", "unshare", "nproc", "base64", "flock", "grep"];
const LIB_DIR = "usr/lib/x86_64-linux-gnu";
const RUNTIME_LIBS = ["libdl.so.2", "libpthread.so.0", "librt.so.1", "libutil.so.1", "libresolv.so.2", "libstdc++.so.6", "libgcc_s.so.1", "libz.so.1", "libcrypt.so.1"];
const LIB_DIRS = ["/lib/x86_64-linux-gnu", "/usr/lib/x86_64-linux-gnu", "/lib64", "/usr/lib64"];

function hostStamp(path: string): string {
  const real = realpathSync(path);
  const info = statSync(real);
  return `${real}:${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`;
}

/** The nested-sandbox tests need these; bwrap is absent on hosts that cannot run those tests anyway. */
for (const tool of ["setpriv", "mount", "umount", "nsenter", "bwrap", "readlink"]) if (Bun.which(tool)) TOOLS.push(tool);

/** The host tools and libraries the root is built from; identical hosts across test processes get the same entry. */
function rootKey(): string {
  const tools = TOOLS.map((tool) => {
    const path = Bun.which(tool);
    if (!path) throw new Error(`host tool missing for the test root: ${tool}`);
    return `${tool}=${hostStamp(path)}`;
  });
  const libs = RUNTIME_LIBS.map((lib) => {
    const host = LIB_DIRS.map((dir) => join(dir, lib)).find((path) => existsSync(path));
    return `${lib}=${host ? hostStamp(host) : "none"}`;
  });
  const digest = createHash("sha256").update(`${LAYOUT_VERSION}\0${tools.join("\0")}\0${libs.join("\0")}`).digest("hex").slice(0, 20);
  return `debian-${digest}`;
}

let built: Promise<string> | null = null;

/**
 * Debian-shaped root for the offline tests: OPENCI_ROOTFS when the machine has the real one, otherwise a
 * small tree of host tools and their libraries laid out like bookworm (usr-merge symlinks, glibc under usr/lib/x86_64-linux-gnu).
 */
export function debianRoot(): Promise<string> {
  built ??= (async () => {
    if (process.env.OPENCI_ROOTFS) return process.env.OPENCI_ROOTFS;
    return sharedEntry(rootKey(), async (root) => {
      for (const dir of ["usr/bin", LIB_DIR, "usr/lib64", "usr/local/bin", "etc", "root", "tmp", "var", "run", "proc", "dev", "opt", "work", "home"]) mkdirSync(join(root, dir), { recursive: true });
      for (const [link, target] of [
        ["bin", "usr/bin"],
        ["sbin", "usr/bin"],
        ["lib", "usr/lib"],
        ["lib64", "usr/lib64"],
      ] as const) {
        symlinkSync(target, join(root, link));
      }
      for (const tool of TOOLS) {
        const path = Bun.which(tool);
        if (!path) throw new Error(`host tool missing for the test root: ${tool}`);
        copyFileSync(path, join(root, "usr/bin", tool));
        chmodSync(join(root, "usr/bin", tool), 0o755);
        const proc = Bun.spawn(["ldd", path], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
        const listing = await new Response(proc.stdout).text();
        for (const match of listing.matchAll(/(\/\S+) \(0x/g)) copyFileSync(match[1] as string, join(root, LIB_DIR, basename(match[1] as string)));
      }
      for (const lib of RUNTIME_LIBS) {
        const host = LIB_DIRS.map((dir) => join(dir, lib)).find((path) => existsSync(path));
        if (host) copyFileSync(host, join(root, LIB_DIR, lib));
      }
      symlinkSync("../lib/x86_64-linux-gnu/ld-linux-x86-64.so.2", join(root, "usr/lib64/ld-linux-x86-64.so.2"));
      symlinkSync("bash", join(root, "usr/bin/sh"));
      writeFileSync(join(root, "etc/profile"), 'PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"\nexport PATH\nfor i in /etc/profile.d/*.sh; do [ -r "$i" ] && . "$i"; done\nunset i\n');
    });
  })();
  return built;
}
