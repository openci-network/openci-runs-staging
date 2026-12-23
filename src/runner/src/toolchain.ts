import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Limits } from "./config.ts";

export type Ecosystem = "go" | "node" | "python";

export interface Toolchain {
  hostRoot: string;
  mountPoint: string;
  /** Host path of the runtime's own dynamic loader, bound at ELF_LOADER_PATH; null for static runtimes such as Go. */
  elfLoader: string | null;
  env: Readonly<Record<string, string>>;
}

type ToolchainLimits = Pick<Limits, "cpus" | "memoryBytes">;

export const SANDBOX_GO_ROOT = "/opt/go";
export const SANDBOX_NODE_ROOT = "/opt/node";
export const SANDBOX_PYTHON_ROOT = "/opt/python";

export const RUNTIME_SPECS = {
  go: { variable: "OPENCI_GOROOT", executable: "go" },
  node: { variable: "OPENCI_NODE_ROOT", executable: "node" },
  python: { variable: "OPENCI_PYTHON_ROOT", executable: "python3" },
} as const satisfies Record<Ecosystem, { variable: string; executable: string }>;
export const ELF_LOADER_PATH = "/lib64/ld-linux-x86-64.so.2";
const LOADER_NAME = "ld-linux-x86-64.so.2";

function toolchain(mountPoint: string, hostRoot: string, env: Record<string, string>): Toolchain {
  const elfLoader = ["lib", "lib64"].map((dir) => join(hostRoot, dir, LOADER_NAME)).find((path) => existsSync(path)) ?? null;
  const libraries: Record<string, string> = elfLoader ? { LD_LIBRARY_PATH: `${mountPoint}/lib:${mountPoint}/lib64` } : {};
  return { hostRoot, mountPoint, elfLoader, env: { PATH: `${mountPoint}/bin`, ...libraries, ...env } };
}

export function goToolchain(goRoot: string, limits: ToolchainLimits): Toolchain {
  return toolchain(SANDBOX_GO_ROOT, goRoot, {
    GOROOT: SANDBOX_GO_ROOT,
    GOCACHE: "/tmp/gocache",
    GOPATH: "/tmp/gopath",
    GOENV: "off",
    GOTOOLCHAIN: "local",
    GOPROXY: "off",
    GOSUMDB: "off",
    GO111MODULE: "on",
    CGO_ENABLED: "0",
    GOMAXPROCS: String(limits.cpus),
    GOMEMLIMIT: String(Math.floor(limits.memoryBytes * 0.75)),
  });
}

export function nodeToolchain(nodeRoot: string): Toolchain {
  return toolchain(SANDBOX_NODE_ROOT, nodeRoot, {});
}

export function pythonToolchain(pythonRoot: string): Toolchain {
  return toolchain(SANDBOX_PYTHON_ROOT, pythonRoot, {
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    // The isolated parent sets sys.path explicitly. Plain Python children need
    // the same read-only source roots, never the host's search path.
    PYTHONPATH: "/work/src:/work",
  });
}

export function toolchainFor(ecosystem: Ecosystem, root: string, limits: ToolchainLimits): Toolchain {
  switch (ecosystem) {
    case "go":
      return goToolchain(root, limits);
    case "node":
      return nodeToolchain(root);
    case "python":
      return pythonToolchain(root);
  }
}
