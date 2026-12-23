import { describe, expect, test } from "bun:test";
import { DISK_FILLED, NEEDS_BIGGER, NO_NESTED_SANDBOX, outOfMemory, requiredDiskBytes, tooLittleDisk } from "../src/batch-job.ts";
import { buildJobs } from "../src/rootfs.ts";
import { deriveFromSources } from "../src/workflow.ts";

const GB = 1024 * 1024 * 1024;

describe("runner capacity", () => {
  test("parallel build jobs follow the cores but never exceed one per 2 GB of memory", () => {
    expect(buildJobs(4, 8 * GB)).toBe(4);
    expect(buildJobs(8, 6 * GB)).toBe(3);
    expect(buildJobs(2, 1 * GB)).toBe(1);
  });

  test("a job needs disk for its source and its toolchain, and Rust needs far more", () => {
    expect(requiredDiskBytes("npm test", [], GB)).toBe(4 * GB);
    expect(requiredDiskBytes("make test", [{ path: "Cargo.toml", executable: false }], 0)).toBe(10 * GB);
    expect(requiredDiskBytes("cd rust && cargo test", [], 0)).toBe(10 * GB);
  });

  test("a job from a workflow needs the disk of Rust only when its own steps run it (F1)", () => {
    const needs = (...steps: string[]): number => {
      const text = ["on: push", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", ...steps.map((line) => `      ${line}`)].join("\n");
      const actions = { ".github/actions/check": "runs:\n  using: composite\n  steps:\n    - run: cargo test\n      shell: bash\n" };
      const script = deriveFromSources([{ path: ".github/workflows/ci.yml", text }], { sha: "0".repeat(40), repository: "example/demo", sparse: true, actions })?.script ?? expect.unreachable("no job");
      return requiredDiskBytes(script, [], 0) / GB;
    };
    expect(needs("- run: npm test")).toBe(2);
    expect(needs("- name: Do not use cargo", "  run: |", "    # rustup is not needed", "    echo 'no cargo here'", "    npm test")).toBe(2);
    expect(needs("- uses: actions/checkout@v4", "  with:", "    sparse-checkout: cargo", "- run: npm test")).toBe(2);
    expect(needs("- run: rm -rf ~/.cargo ~/.rustup", "- run: chmod +x ~/.cargo/bin/dist && grep -q 'cargo build' ci.sh", "- run: npm test")).toBe(2);
    expect(needs("- run: echo TOOL=npm >> $GITHUB_ENV", "- if: env.TOOL == 'cargo'", "  run: echo hi", "- run: npm test")).toBe(2);
    expect(needs("- run: pytest -k cargo", "- run: npm test -- --grep cargo", "- run: which cargo || true")).toBe(2);
    expect(needs("- run: npm test", "  working-directory: cargo", "  env:", "    NOTE: cargo")).toBe(2);
    expect(needs("- run: cd rust && cargo test")).toBe(10);
    expect(needs("- run: timeout 600 cargo test")).toBe(10);
    expect(needs("- run: sudo ~/.cargo/bin/cargo build")).toBe(10);
    expect(needs("- run: curl -sSf https://sh.rustup.rs | sh -s -- -y")).toBe(10);
    expect(needs("- run: echo \"it's\"; echo 'open", "- run: sh -c 'cargo test'")).toBe(10);
    expect(needs("- uses: dtolnay/rust-toolchain@stable", "- run: make test")).toBe(10);
    expect(needs("- uses: ./.github/actions/check")).toBe(10);
  });

  test("a full disk is our capacity limit, not a failed test", () => {
    const full = outOfMemory({ status: "failed", log: "error: failed to extract package\n", limit: "disk" });
    expect(full.status).toBe("error");
    expect(full.log).toEndWith(`[openci-runner] ${DISK_FILLED}\n`);
    expect("limit" in full).toBe(false);
  });

  test("a disk reason is not one the site replaces with its memory or runner-label text", () => {
    for (const reason of [DISK_FILLED, tooLittleDisk(10 * GB, GB)]) {
      expect(reason).toStartWith("not enough free disk");
      expect(reason).not.toContain("no supported test layout");
    }
  });

  test("a runner-observed memory limit stays error with the gray note and keeps its billable marker", () => {
    const oom = outOfMemory({ status: "failed", log: "g++: fatal error: Killed signal terminated program cc1plus\n", limit: "memory" });
    expect(oom.status).toBe("error");
    expect(oom.log).toContain(NEEDS_BIGGER);
    expect(oom.limit).toBe("memory");
    expect(outOfMemory({ status: "failed", log: "FAIL: expected 3, got 4\n" })).toEqual({ status: "failed", log: "FAIL: expected 3, got 4\n" });
    const passed = outOfMemory({ status: "passed", log: "out of memory test passed\n", limit: "memory" });
    expect(passed).toEqual({ status: "passed", log: "out of memory test passed\n", limit: "memory" });
  });

  test("a runner-observed nested-userns limit is an error without a billable marker", () => {
    const nested = outOfMemory({ status: "failed", log: "bwrap: Creating new namespace failed: Operation not permitted\n", limit: "nested-userns" });
    expect(nested.status).toBe("error");
    expect(nested.log).toContain(NO_NESTED_SANDBOX);
    expect("limit" in nested).toBe(false);
  });

  test("job log text that looks like a limit stays a charged failure unchanged", () => {
    for (const log of [
      'FAIL: test_reports_oom - expected message "out of memory"\n',
      "not ok - bwrap test: unshare failed: Operation not permitted\n",
      "g++: fatal error: Killed signal terminated program cc1plus\n",
    ]) {
      const result = { status: "failed" as const, log };
      expect(outOfMemory(result)).toEqual(result);
      expect("limit" in outOfMemory(result)).toBe(false);
    }
  });
});
