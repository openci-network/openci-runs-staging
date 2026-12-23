import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadBatchConfig, loadConfig, parseCli } from "../src/config.ts";
import { parseRepoRef } from "../src/source.ts";

let root: string;
let env: Record<string, string>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openci-config-"));
  mkdirSync(join(root, "go", "bin"), { recursive: true });
  writeFileSync(join(root, "go", "bin", "go"), "");
  writeFileSync(join(root, "token"), "s3cret-token\n", { mode: 0o600 });
  env = {
    OPENCI_API_BASE: "https://api.openci.example",
    OPENCI_TOKEN_FILE: join(root, "token"),
    OPERATOR_ALLOWLIST: "Example/Demo, other/repo.go\nthird/x",
    OPENCI_GOROOT: join(root, "go"),
    OPENCI_WORK_DIR: join(root, "work"),
  };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("loadConfig", () => {
  test("loads a valid environment with safe defaults", () => {
    const cfg = loadConfig(env);
    expect(cfg.token).toBe("s3cret-token");
    expect([...cfg.allowlist].sort()).toEqual(["example/demo", "other/repo.go", "third/x"]);
    expect(cfg.apiBase).toBe("https://api.openci.example");
    expect(cfg.archiveBase).toBe("https://codeload.github.com");
    expect(cfg.heartbeatSec).toBe(20);
    expect(cfg.limits.maxTimeoutSec).toBe(600);
  });

  test("allows plain http only for loopback", () => {
    expect(loadConfig({ ...env, OPENCI_API_BASE: "http://127.0.0.1:8080/" }).apiBase).toBe("http://127.0.0.1:8080");
    expect(() => loadConfig({ ...env, OPENCI_API_BASE: "http://api.openci.example" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...env, OPENCI_ARCHIVE_BASE: "http://codeload.github.com" })).toThrow(ConfigError);
  });

  test("rejects a token file readable by group or other", () => {
    chmodSync(join(root, "token"), 0o640);
    expect(() => loadConfig(env)).toThrow("chmod 600");
  });

  test("rejects an empty or multi-token file", () => {
    writeFileSync(join(root, "token"), "two tokens\n", { mode: 0o600 });
    expect(() => loadConfig(env)).toThrow("single printable token");
  });

  test("fails closed on a missing or malformed allowlist", () => {
    expect(() => loadConfig({ ...env, OPERATOR_ALLOWLIST: "" })).toThrow("OPERATOR_ALLOWLIST is required");
    expect(() => loadConfig({ ...env, OPERATOR_ALLOWLIST: " , " })).toThrow("at least one");
    expect(() => loadConfig({ ...env, OPERATOR_ALLOWLIST: "owner" })).toThrow("invalid");
    expect(() => loadConfig({ ...env, OPERATOR_ALLOWLIST: "owner/../x" })).toThrow("invalid");
    expect(() => loadConfig({ ...env, OPERATOR_ALLOWLIST: "owner/.." })).toThrow("invalid");
    expect(() => loadConfig({ ...env, OPERATOR_ALLOWLIST: "*/*" })).toThrow("invalid");
  });

  test("rejects allowlist owner names that parseRepoRef can never accept", () => {
    for (const entry of ["-foo/bar", "---/x", "-/x"]) {
      expect(() => loadConfig({ ...env, OPERATOR_ALLOWLIST: entry })).toThrow(ConfigError);
      expect(() => loadConfig({ ...env, OPERATOR_ALLOWLIST: entry })).toThrow("invalid OPERATOR_ALLOWLIST entry");
    }
  });

  test("keeps accepting valid owner names and every loaded entry passes parseRepoRef", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const cfg = loadConfig({ ...env, OPERATOR_ALLOWLIST: `a/b, foo-bar/baz, ${"a".repeat(39)}/repo` });
    expect([...cfg.allowlist].sort()).toEqual(["a/b", "foo-bar/baz", `${"a".repeat(39)}/repo`].sort());
    for (const entry of cfg.allowlist) expect(() => parseRepoRef(entry, sha)).not.toThrow();
    expect(() => loadConfig({ ...env, OPERATOR_ALLOWLIST: `${"a".repeat(40)}/repo` })).toThrow("invalid OPERATOR_ALLOWLIST entry");
  });

  test("requires an explicit Go toolchain and rejects out-of-range numbers", () => {
    expect(() => loadConfig({ ...env, OPENCI_GOROOT: join(root, "missing") })).toThrow("OPENCI_GOROOT");
    expect(() => loadConfig({ ...env, OPENCI_HEARTBEAT_SEC: "60" })).toThrow("OPENCI_HEARTBEAT_SEC");
    expect(() => loadConfig({ ...env, OPENCI_MEM_MB: "1.5" })).toThrow("OPENCI_MEM_MB");
  });

  test("accepts a test timeout and job budget up to 10800 seconds and no more", () => {
    expect(loadConfig({ ...env, OPENCI_MAX_TIMEOUT_SEC: "10800" }).limits.maxTimeoutSec).toBe(10800);
    expect(() => loadConfig({ ...env, OPENCI_MAX_TIMEOUT_SEC: "10801" })).toThrow("OPENCI_MAX_TIMEOUT_SEC");
    expect(loadBatchConfig({ OPENCI_JOB_BUDGET_SEC: "10800" }).jobBudgetSec).toBe(10800);
    expect(() => loadBatchConfig({ OPENCI_JOB_BUDGET_SEC: "10801" })).toThrow("OPENCI_JOB_BUDGET_SEC");
  });

  test("accepts an IP-literal proxy host for the command relay", () => {
    const cfg = loadBatchConfig({ OPENCI_PROXY_URL: "tls://127.0.0.1:8443", OPENCI_PROXY_TOKEN: "tok_1" });
    expect(cfg.proxy).toEqual({ host: "127.0.0.1", port: 8443, token: "tok_1" });
  });

  test("refuses a work directory that other users can access", () => {
    mkdirSync(join(root, "work"), { mode: 0o755 });
    chmodSync(join(root, "work"), 0o755);
    expect(() => loadConfig(env)).toThrow("mode 0700");
  });

  test("rejects a base URL with a bare query or fragment delimiter", () => {
    for (const raw of ["https://api.openci.example?", "https://api.openci.example#", "https://api.openci.example/path?", "https://api.openci.example/path#"]) {
      expect(() => loadConfig({ ...env, OPENCI_API_BASE: raw })).toThrow("OPENCI_API_BASE");
      expect(() => loadConfig({ ...env, OPENCI_ARCHIVE_BASE: raw })).toThrow("OPENCI_ARCHIVE_BASE");
    }
    expect(() => loadBatchConfig({ ...env, OPENCI_ARCHIVE_BASE: "https://codeload.github.com?" })).toThrow("OPENCI_ARCHIVE_BASE");
  });

  test("rejects a non-executable or non-regular tool path", () => {
    const plain = join(root, "plain-tool");
    writeFileSync(plain, "");
    chmodSync(plain, 0o644);
    expect(() => loadConfig({ ...env, OPENCI_BWRAP: plain })).toThrow("OPENCI_BWRAP");
    expect(() => loadConfig({ ...env, OPENCI_PRLIMIT: plain })).toThrow("OPENCI_PRLIMIT");
    expect(() => loadConfig({ ...env, OPENCI_BWRAP: root })).toThrow("OPENCI_BWRAP");
    expect(() => loadConfig({ ...env, OPENCI_BWRAP: join(root, "missing") })).toThrow("OPENCI_BWRAP");
  });

  test("rejects a work directory that is a regular file as a ConfigError", () => {
    const file = join(root, "work-file");
    writeFileSync(file, "");
    expect(() => loadConfig({ ...env, OPENCI_WORK_DIR: file })).toThrow(ConfigError);
  });

  test("reports non-executable tools and file work directories as clean configuration errors at startup", async () => {
    const main = join(import.meta.dir, "../src/main.ts");
    const plain = join(root, "plain-tool");
    writeFileSync(plain, "");
    chmodSync(plain, 0o644);
    const file = join(root, "work-file");
    writeFileSync(file, "");
    const base = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: process.env.HOME ?? "/nonexistent",
      OPENCI_API_BASE: env.OPENCI_API_BASE as string,
      OPENCI_TOKEN_FILE: env.OPENCI_TOKEN_FILE as string,
      OPERATOR_ALLOWLIST: env.OPERATOR_ALLOWLIST as string,
      OPENCI_GOROOT: env.OPENCI_GOROOT as string,
      OPENCI_PRLIMIT: process.execPath,
    };
    const cases = [
      { overrides: { OPENCI_BWRAP: plain, OPENCI_WORK_DIR: join(root, "work") }, key: "OPENCI_BWRAP" },
      { overrides: { OPENCI_BWRAP: process.execPath, OPENCI_WORK_DIR: file }, key: "OPENCI_WORK_DIR" },
    ];
    for (const c of cases) {
      const proc = Bun.spawn([process.execPath, main], { env: { ...base, ...c.overrides }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      expect(code).toBe(1);
      expect(stderr).toContain("configuration error:");
      expect(stderr).toContain(c.key);
      expect(stderr.trim().split("\n")).toHaveLength(1);
      expect(stderr).not.toContain("    at ");
    }
  });
});

describe("parseCli", () => {
  test("defaults to a single job", () => {
    expect(parseCli([])).toEqual({ maxJobs: 1, checkOnly: false, help: false });
    expect(parseCli(["--max-jobs", "5", "--check"])).toEqual({ maxJobs: 5, checkOnly: true, help: false });
  });

  test("rejects unknown flags and bad counts", () => {
    expect(() => parseCli(["--run", "ls"])).toThrow("unknown argument");
    expect(() => parseCli(["--max-jobs", "0"])).toThrow("--max-jobs");
  });
});
