import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BatchWorld } from "./helpers/batch-world.ts";
import { fakeTlsProxy } from "./helpers/fake-proxy.ts";
import { debianRoot } from "./helpers/rootfs.ts";
import { runCommandJob } from "../src/command-job.ts";
import { NO_NESTED_NOTE } from "../src/rootfs.ts";
import type { Limits } from "../src/config.ts";
import type { SandboxTimers } from "../src/sandbox.ts";

async function withWorld<T>(fn: (w: BatchWorld, rootfs: Record<string, string>) => Promise<T>): Promise<T> {
  const world = new BatchWorld();
  try {
    return await fn(world, { OPENCI_ROOTFS: await debianRoot() });
  } finally {
    await world.close();
  }
}

const yml = (command: string): Record<string, string> => ({ ".openci.yml": `command: ${JSON.stringify(command)}\n`, "README.md": "demo\n" });
const b64 = (text: string): string => Buffer.from(text).toString("base64");

describe("command mode job budget", () => {
  const limits: Limits = {
    maxArchiveBytes: 20 * 1024 * 1024,
    maxUnpackedBytes: 100 * 1024 * 1024,
    maxFileBytes: 20 * 1024 * 1024,
    maxEntries: 5000,
    maxTimeoutSec: 600,
    memoryBytes: 2048 * 1024 * 1024,
    maxProcs: 256,
    maxLogBytes: 256 * 1024,
    tmpBytes: 1024 * 1024 * 1024,
    cpus: 4,
  };
  async function waitFor(path: string): Promise<void> {
    for (let i = 0; i < 1000 && !existsSync(path); i++) await Bun.sleep(5);
    expect(existsSync(path)).toBe(true);
  }

  async function runWithBudget(
    budget: { signal: AbortSignal; remainingSec: () => number; totalSec: number } | undefined,
    options: {
      timers?: SandboxTimers;
      bwrap?: (marker: string) => string;
      afterStart?: (marker: string) => Promise<void> | void;
    } = {},
  ) {
    const rootfs = await debianRoot();
    const root = mkdtempSync(join(tmpdir(), "openci-command-budget-"));
    const workDir = join(root, "work");
    mkdirSync(workDir);
    const jobDir = join(root, "job");
    mkdirSync(jobDir);
    const srcDir = join(jobDir, "src");
    mkdirSync(srcDir);
    const marker = join(root, "bwrap-started");
    // Stands in for bubblewrap so the budget deduction is testable without user namespaces.
    const bwrapPath = join(root, "bwrap");
    writeFileSync(
      bwrapPath,
      options.bwrap?.(marker) ?? `#!/bin/bash\nprintf '{"child-pid": %s}\\n' "$$" >&3\nIFS= read -r -n 1 _\n: > ${JSON.stringify(marker)}\nexec sleep 30\n`,
    );
    chmodSync(bwrapPath, 0o755);
    try {
      const pending = runCommandJob(
        { bwrapPath, prlimitPath: "/usr/bin/prlimit", workDir, archiveBase: "http://127.0.0.1:1", limits, runtimes: {}, jobBudgetSec: 3, rootfs, proxy: null, nestedSandbox: false },
        { jobDir, srcDir, command: "sleep 30", source: { repository: "example/demo", sha: "0".repeat(40) }, timeoutSec: 2, budget, timers: options.timers },
      );
      await options.afterStart?.(marker);
      return await pending;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  test("preparation time is deducted from the job budget before the command runs", async () => {
    const controller = new AbortController();
    const result = await runWithBudget(
      { signal: controller.signal, remainingSec: () => 1.5, totalSec: 3 },
      { afterStart: async (marker) => { await waitFor(marker); controller.abort(); } },
    );
    expect(result.status).toBe("failed");
    expect(result.log).toContain("timed out after 1s");
  });

  test("a budget that expires after the command started is a failed timeout for every prep fraction", async () => {
    for (const prep of [0.9, 0.94, 0.96, 0.98]) {
      const controller = new AbortController();
      const result = await runWithBudget(
        { signal: controller.signal, remainingSec: () => 3 - prep, totalSec: 3 },
        { afterStart: async (marker) => { await waitFor(marker); controller.abort(); } },
      );
      expect(result.status, `prep ${prep}: ${result.log}`).toBe("failed");
      expect(result.log).toContain("timed out after 2s");
      expect(result.log).not.toContain("preparing the sandbox");
    }
  });

  test("a budget that expires before the command started is an unbilled preparation error for every prep fraction", async () => {
    for (const prep of [0.9, 0.94, 0.96, 0.98]) {
      const controller = new AbortController();
      const result = await runWithBudget(
        { signal: controller.signal, remainingSec: () => 3 - prep, totalSec: 3 },
        {
          bwrap: (marker) => `#!/bin/sh\n: > ${JSON.stringify(marker)}\nexec sleep 30\n`,
          afterStart: async (marker) => { await waitFor(marker); controller.abort(); },
        },
      );
      expect(result.status, `prep ${prep}: ${result.log}`).toBe("error");
      expect(result.log).toContain("preparing the sandbox took 1s of the 3s job budget");
    }
  });

  test("the sandbox's own wall timer after the command started is also a failed timeout", async () => {
    let fire: (() => void) | undefined;
    let scheduledMs: number | undefined;
    const timers: SandboxTimers = {
      setTimeout: (cb, ms) => {
        fire = cb;
        scheduledMs = ms;
        return 1;
      },
      clearTimeout: () => {
        fire = undefined;
      },
    };
    const result = await runWithBudget(undefined, {
      timers,
      afterStart: async (marker) => {
        await waitFor(marker);
        for (let i = 0; i < 1000 && fire === undefined; i++) await Bun.sleep(5);
        expect(fire).toBeDefined();
        fire!();
      },
    });
    expect(scheduledMs).toBe(2000);
    expect(result.status).toBe("failed");
    expect(result.log).toContain("timed out after 2s");
  });

  test("a budget spent by preparation ends the job with a budget error", async () => {
    const result = await runWithBudget({ signal: new AbortController().signal, remainingSec: () => 0.5, totalSec: 3 });
    expect(result.status).toBe("error");
    expect(result.log).toContain("preparing the sandbox took");
    expect(result.log).toContain("of the 3s job budget");
  });

  test("an aborted budget stops the Debian root copy", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runWithBudget({ signal: controller.signal, remainingSec: () => 0.1, totalSec: 3 });
    expect(result.status).toBe("error");
    expect(result.log).toContain("preparing the sandbox took 3s of the 3s job budget");
  });

  test("a worker shutdown signal aborts the Debian root copy promptly", async () => {
    const root = mkdtempSync(join(tmpdir(), "openci-command-shutdown-"));
    const bin = join(root, "bin");
    mkdirSync(bin);
    const marker = join(root, "cp-started");
    // A slow cp stands in for a real Debian root copy; it marks its start and then sleeps like the discovery repro.
    writeFileSync(join(bin, "cp"), `#!/bin/sh\n: > ${JSON.stringify(marker)}\nexec sleep 2\n`, { mode: 0o755 });
    const rootfs = join(root, "rootfs");
    mkdirSync(rootfs);
    const workDir = join(root, "work");
    mkdirSync(workDir);
    const jobDir = join(root, "job");
    mkdirSync(jobDir);
    const srcDir = join(jobDir, "src");
    mkdirSync(srcDir);
    const cfg = { bwrapPath: "/bin/true", prlimitPath: "/bin/true", workDir, archiveBase: "http://127.0.0.1:1", limits, runtimes: {}, jobBudgetSec: 0, rootfs, proxy: null, nestedSandbox: false };
    const script = [
      `import { existsSync } from "node:fs";`,
      `import { runCommandJob } from ${JSON.stringify(join(import.meta.dir, "../src/command-job.ts"))};`,
      `const controller = new AbortController();`,
      `const started = performance.now();`,
      `const pending = runCommandJob(${JSON.stringify(cfg)}, { jobDir: ${JSON.stringify(jobDir)}, srcDir: ${JSON.stringify(srcDir)}, command: "true", timeoutSec: 5, signal: controller.signal });`,
      `while (!existsSync(${JSON.stringify(marker)})) await Bun.sleep(10);`,
      `controller.abort();`,
      `const result = await pending;`,
      `console.log(JSON.stringify({ elapsedMs: Math.round(performance.now() - started), status: result.status, log: result.log }));`,
    ].join("\n");
    try {
      const proc = Bun.spawn(["bun", "-e", script], { env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` }, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      if (code !== 0) throw new Error(`child failed (${code}): ${err}`);
      const result = JSON.parse(out.trim()) as { elapsedMs: number; status: string; log: string };
      expect(result.status).toBe("error");
      expect(result.log).toContain("worker aborted the job");
      expect(result.elapsedMs).toBeLessThan(1000);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("command mode in a Debian root", () => {
  test("a command that exits 0 passes and the root, /usr/local, /etc, /root and the source are writable", () =>
    withWorld(async (w, env) => {
      w.serve(yml("echo hi && test -w /usr/local && test -w /etc && test -w /root && touch /work/built.txt && test -w / && echo uid=$(id -u)"));
      const run = await w.run(undefined, env);
      expect(run.result).toMatchObject({ status: "passed", log: expect.stringContaining("hi\nuid=0") });
      expect(run.code).toBe(0);
    }),
  );

  test("a failing command is failed with its output and a non-zero exit code is not a runner error", () =>
    withWorld(async (w, env) => {
      w.serve(yml("echo deliberate-failure-marker; exit 3"));
      const run = await w.run(undefined, env);
      expect(run.result.status).toBe("failed");
      expect(run.result.log).toContain("deliberate-failure-marker");
    }),
  );

  test("standard input is open and empty: the first file a program opens does not become fd 0", () =>
    withWorld(async (w, env) => {
      w.serve(yml(`python3 -c 'import os; fd = os.open("/etc/hosts", os.O_RDONLY); print("opened as", fd, os.read(0, 1))'`));
      const run = await w.run(undefined, env);
      expect(run.result).toMatchObject({ status: "passed", log: expect.stringContaining("opened as 3 b''") });
    }),
  );

  test("the host proxy the runner downloads through, and the password in it, stay out of the job", () =>
    withWorld(async (w, env) => {
      w.serve(yml("env; cat /proc/[0-9]*/environ /proc/[0-9]*/cmdline | tr '\\0' '\\n'; echo looked"));
      const run = await w.run(undefined, { ...env, HTTPS_PROXY: "http://user:s3cret@127.0.0.1:3128" });
      expect(run.result).toMatchObject({ status: "passed", log: expect.stringContaining("looked") });
      expect(run.result.log).not.toContain("s3cret");
    }),
  );

  test("the caller's command beats .openci.yml, which beats auto-detection", () =>
    withWorld(async (w, env) => {
      w.serve({ ...yml("echo from-yml; exit 1"), "go.mod": "module example.com/demo\n\ngo 1.21\n" });
      const caller = await w.run(undefined, { ...env, OPENCI_COMMAND_B64: b64("echo from-caller") });
      expect(caller.result).toMatchObject({ status: "passed", log: expect.stringContaining("from-caller") });
      const fromYml = await w.run(undefined, env);
      expect(fromYml.result).toMatchObject({ status: "failed", log: expect.stringContaining("from-yml") });
      w.serve({ "go.mod": "module example.com/demo\n\ngo 1.21\n", "x.go": "package demo\n" });
      const detected = await w.run(undefined, env);
      expect(detected.result.log).toContain("no test files");
    }),
  );

  test("a command gets the usual umask, not the runner's private one", () =>
    withWorld(async (w, env) => {
      w.serve(yml("umask"));
      const before = process.umask(0o077);
      const run = await w.run(undefined, env).finally(() => process.umask(before));
      expect(run.result).toMatchObject({ status: "passed", log: expect.stringContaining("0022") });
    }),
  );

  test("the job is offline without a proxy: no route out and no proxy variables", () =>
    withWorld(async (w, env) => {
      w.serve(yml('if (exec 3<>/dev/tcp/1.1.1.1/53) 2>/dev/null; then echo REACHED; exit 1; fi; test -z "${http_proxy-}${HTTPS_PROXY-}" && test ! -e /run/openci-proxy.sock && echo offline-ok'));
      const run = await w.run(undefined, env);
      expect(run.result).toMatchObject({ status: "passed", log: expect.stringContaining("offline-ok") });
    }),
  );

  test("Go, Node, Python and Bun are on PATH through a login shell, and the Debian libc serves them", () =>
    withWorld(async (w, env) => {
      w.serve(yml("go version && node --version && python3 -c 'import sys; print(sys.version_info[0])' && bun --version && command -v node"));
      const run = await w.run(undefined, env);
      expect(run.result.status).toBe("passed");
      expect(run.result.log).toContain("go version");
      expect(run.result.log).toContain("/opt/node/bin/node");
    }),
  );

  test("a missing build tool is installed once on first use, also for programs that start it without a shell", () =>
    withWorld(async (w, env) => {
      // A stand-in apt-get, first on PATH: it records the packages and provides ninja.
      const apt = '#!/bin/bash\necho "$*" >>/root/apt.log\ncase "$*" in install*ninja-build) printf "#!/bin/bash\\necho real-ninja \\$*\\n" >/usr/local/bin/ninja; chmod +x /usr/local/bin/ninja ;; esac\n';
      w.serve(
        yml(
          [
            `printf %s ${b64(apt)} | base64 -d >/usr/local/bin/apt-get && chmod +x /usr/local/bin/apt-get`,
            "command -v ninja",
            "(ninja a & ninja b & wait)",
            `node -e 'console.log("from-node", require("child_process").execFileSync("ninja", ["c"]).toString().trim())'`,
            "echo installs=$(cat /root/apt.log | wc -l)",
            "jq . || echo jq-rc=$?",
          ].join("\n"),
        ),
      );
      const { result } = await w.run(undefined, env);
      expect(result.status).toBe("passed");
      expect(result.log).toContain("/opt/openci/tools/ninja\n");
      for (const line of ["real-ninja a", "real-ninja b", "from-node real-ninja c", "installs=2"]) expect(result.log).toContain(line);
      expect(result.log).toContain("[openci] jq could not be installed");
      expect(result.log).toContain("jq-rc=127");
    }),
  );

  test("commands see which repository and commit they run on", () =>
    withWorld(async (w, env) => {
      w.serve(yml('echo "source=$GITHUB_REPOSITORY@${#GITHUB_SHA}"'));
      expect((await w.run(undefined, env)).result.log).toMatch(/source=[^/\s]+\/[^@\s]+@40/);
    }),
  );

  test("a timeout ends the job and is reported as a failure", () =>
    withWorld(async (w, env) => {
      w.serve(yml("sleep 600"));
      const run = await w.run(["example/demo", "0123456789abcdef0123456789abcdef01234567", "2"], env);
      expect(run.result).toMatchObject({ status: "failed", log: expect.stringContaining("timed out after 2s") });
    }),
  );

  test("directories the job made unreadable do not leave the job directory behind", () =>
    withWorld(async (w, env) => {
      w.serve(yml("mkdir -p /work/locked/inner /root/locked && chmod 000 /work/locked /root/locked"));
      const run = await w.run(undefined, env);
      expect(run.result.status).toBe("passed");
      expect(readdirSync(w.workDir)).toEqual([]);
    }),
  );

  test("a repository without a command or a detectable layout reports no-tests with a hint", () =>
    withWorld(async (w, env) => {
      w.serve({ "README.md": "nothing to run\n" });
      const run = await w.run(undefined, env);
      expect(run.result.status).toBe("error");
      expect(run.result.log).toStartWith("[openci-runner] no-tests: ");
      expect(run.result.log.trim()).toMatch(/^\[openci-runner\] .{1,200}$/);
      expect(run.result.log).toContain(".openci.yml");
      expect(run.result.log).toContain("command:");
    }),
  );

  test("an .openci.yml with unsupported keys or no command is an error with a note, never a silent fallback", () =>
    withWorld(async (w, env) => {
      w.serve({ ".openci.yml": "command: true\nservices: [db]\n", "go.mod": "module x\n" });
      const bad = await w.run(undefined, env);
      expect(bad.result).toMatchObject({ status: "error", log: expect.stringContaining("unsupported keys: services") });
      w.serve({ ".openci.yml": "image: debian\n" });
      expect((await w.run(undefined, env)).result).toMatchObject({ status: "error", log: expect.stringContaining("needs a command key") });
    }),
  );

  test("an invalid caller command is an error before anything runs", () =>
    withWorld(async (w, env) => {
      w.serve(yml("true"));
      const run = await w.run(undefined, { ...env, OPENCI_COMMAND_B64: "not base64!" });
      expect(run.result).toMatchObject({ status: "error", log: expect.stringContaining("command_b64 is not valid base64") });
    }),
  );

  test("command mode without OPENCI_ROOTFS is an error, not an unprotected run", () =>
    withWorld(async (w) => {
      w.serve(yml("true"));
      const run = await w.run();
      expect(run.result).toMatchObject({ status: "error", log: expect.stringContaining("OPENCI_ROOTFS") });
    }),
  );

  test("with a proxy, the sandbox reaches it only through loopback forwarder, relay and the OPENCI1 preamble; the token stays outside", () =>
    withWorld(async (w, env) => {
      const token = "tok-secret_value.1";
      const proxy = await fakeTlsProxy((_chunk, reply, all) => {
        if (all.toString().endsWith("\r\n\r\n")) reply("HTTP/1.1 200 OK\r\n\r\n");
      });
      try {
        w.serve(yml("exec 3<>/dev/tcp/127.0.0.1/3128; printf 'GET http://registry.example/x HTTP/1.1\\r\\nHost: registry.example\\r\\n\\r\\n' >&3; read -r line <&3; echo \"got:$line\"; echo \"proxy=$https_proxy\"; echo \"token-count=$(env | grep -c tok-secret || true)\"; env | grep -q tok-secret && echo ENV_HAS_TOKEN || echo env-clean"));
        const run = await w.run(undefined, { ...env, OPENCI_PROXY_URL: `tls://localhost:${proxy.port}`, OPENCI_PROXY_TOKEN: token, NODE_EXTRA_CA_CERTS: proxy.caFile });
        expect(run.result.status).toBe("passed");
        expect(run.result.log).toContain("got:HTTP/1.1 200 OK");
        expect(run.result.log).toContain("proxy=http://127.0.0.1:3128");
        expect(run.result.log).toContain("token-count=0");
        expect(run.result.log).toContain("env-clean");
        expect(run.result.log).not.toContain("ENV_HAS_TOKEN");
        expect(run.result.log).not.toContain(token);
        expect(proxy.received[0]?.toString()).toBe(`OPENCI1 ${token}\nGET http://registry.example/x HTTP/1.1\r\nHost: registry.example\r\n\r\n`);
      } finally {
        await proxy.close();
      }
    }),
  );
});

describe("direct internet in command mode", () => {
  test("the sandbox reaches the runner-side proxy, which refuses loopback, cloud metadata and SMTP", () =>
    withWorld(async (w, env) => {
      const ask = (target: string): string =>
        `exec 3<>/dev/tcp/127.0.0.1/3128; printf 'CONNECT ${target} HTTP/1.1\\r\\nHost: ${target}\\r\\n\\r\\n' >&3; read -r line <&3; read -r _ <&3; read -r _ <&3; read -r _ <&3; read -r why <&3; echo "${target} => $line $why"; exec 3<&-`;
      w.serve(yml([ask("127.0.0.1:22"), ask("169.254.169.254:80"), ask("smtp.example.com:25"), 'echo "proxy=$https_proxy"'].join("; ")));
      const run = await w.run(undefined, { ...env, OPENCI_NETWORK: "direct" });
      expect(run.result.status).toBe("passed");
      expect(run.result.log).toContain("127.0.0.1:22 => HTTP/1.1 403 Forbidden\r OpenCI runner: private or metadata address");
      expect(run.result.log).toContain("169.254.169.254:80 => HTTP/1.1 403 Forbidden\r OpenCI runner: private or metadata address");
      expect(run.result.log).toContain("smtp.example.com:25 => HTTP/1.1 403 Forbidden\r OpenCI runner: port 25 is blocked");
      expect(run.result.log).toContain("proxy=http://127.0.0.1:3128");
    }),
  );
});

describe("a repository's own sandbox inside the job", () => {
  const nested = (env: Record<string, string>) => ({ ...env, OPENCI_NESTED_SANDBOX: "ok" });
  const run = (command: string, expected: (log: string) => void, status = "passed") =>
    withWorld(async (w, env) => {
      w.serve(yml(command));
      const { result } = await w.run(undefined, nested(env));
      expect(result.status, result.log).toBe(status);
      expected(result.log);
    });

  for (const smoke of ["bwrap --ro-bind / / true", "bwrap --unshare-pid --unshare-net --ro-bind / / true", "bwrap --unshare-all --ro-bind / / --proc /proc --dev /dev true", "unshare -Ur true"]) {
    test(`${smoke} works`, () => run(`${smoke} && echo nested-ok`, (log) => expect(log).toContain("nested-ok")));
  }

  test("the job cannot make a read-only mount writable, take it away or enter the outer layer", () =>
    run(
      [
        "mount -o remount,rw,bind /opt/openci && echo BROKEN-remount",
        "echo x > /opt/openci/entry.sh && echo BROKEN-write",
        "umount -l /opt/openci && echo BROKEN-umount",
        "nsenter -t 1 -U -m true && echo BROKEN-nsenter",
        "ls /proc/1/root/ && echo BROKEN-root",
        "[ -s /opt/openci/entry.sh ] && echo still-there",
      ].join("; "),
      (log) => {
        expect(log).not.toContain("BROKEN");
        expect(log).toContain("still-there");
      },
    ));

  test("the command's own exit code still decides the result", () => run("exit 37", () => {}, "failed"));

  test("without the probe's ok the job says so first and runs in one layer", () =>
    withWorld(async (w, env) => {
      w.serve(yml("echo ran"));
      const { result } = await w.run(undefined, env);
      expect(result.status, result.log).toBe("passed");
      expect(result.log.split("\n")[0]).toBe(NO_NESTED_NOTE);
    }));
});

describe("a Go module the offline template cannot build", () => {
  const needsModule = {
    "go.mod": "module example.com/demo\n\ngo 1.21\n\nrequire example.com/dep v1.0.0\n",
    "go.sum": "example.com/dep v1.0.0 h1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\nexample.com/dep v1.0.0/go.mod h1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\n",
    "add.go": 'package demo\n\nimport _ "example.com/dep"\n',
    "add_test.go": 'package demo\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) {}\n',
  };

  test("without a proxy it stays the gray needs-downloads result", () =>
    withWorld(async (w, env) => {
      w.serve(needsModule);
      const run = await w.run(undefined, env);
      expect(run.result.status).toBe("error");
      expect(run.result.log).toContain("dependencies must be downloaded");
    }),
  );

  test("with the registry proxy it reruns once as `go test ./...` in command mode, fetching modules through the proxy", () =>
    withWorld(async (w, env) => {
      const proxy = await fakeTlsProxy((_chunk, reply, all) => {
        if (all.toString().endsWith("\r\n\r\n")) reply("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
      });
      try {
        w.serve(needsModule);
        const run = await w.run(undefined, { ...env, OPENCI_PROXY_URL: `tls://localhost:${proxy.port}`, OPENCI_PROXY_TOKEN: "tok.1", NODE_EXTRA_CA_CERTS: proxy.caFile });
        expect(run.result.log).not.toContain("dependencies must be downloaded");
        expect(run.result.status).toBe("failed");
        expect(proxy.received.map(String).some((r) => r.startsWith("OPENCI1 tok.1\nCONNECT proxy.golang.org:443"))).toBe(true);
      } finally {
        await proxy.close();
      }
    }),
  );
});

const workflowRepo = (steps: string[], extra: Record<string, string> = {}): Record<string, string> => ({
  ".github/workflows/ci.yml": ["on: [push]", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", ...steps.map((line) => `      ${line}`)].join("\n") + "\n",
  "README.md": "demo\n",
  ...extra,
});
describe("GitHub runner conveniences in derived workflows", () => {
  test("sysctl writes become notes and unknown commands still fail with 127", () =>
    withWorld(async (w, env) => {
      w.serve(
        workflowRepo([
          "- run: sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 && echo sysctl-ok",
          "- run: no-such-tool-xyz || echo unknown-rc=$?",
          "- run: unshare -U true && echo nested-userns-ok",
          "- run: echo jobs=$(nproc) cargo=$CARGO_BUILD_JOBS make=[$MAKEFLAGS]",
        ]),
      );
      const run = await w.run(undefined, env);
      expect(run.result.status).toBe("passed");
      expect(run.result.log).toContain("[openci] note: sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 ignored");
      expect(run.result.log).toContain("sysctl-ok");
      expect(run.result.log).toContain("no-such-tool-xyz: command not found");
      expect(run.result.log).toContain("unknown-rc=127");
      expect(run.result.log).toContain("nested-userns-ok");
      expect(run.result.log).toMatch(/jobs=(\d+) cargo=\1 make=\[\]/);
    }),
  );
});



describe("command derived from the repository's GitHub Actions workflow", () => {
  test("a push workflow runs step by step in the Debian root, mapping known actions and skipping the rest", () =>
    withWorld(async (w, env) => {
      w.serve(
        workflowRepo([
          "- uses: actions/checkout@v4",
          "- uses: actions/setup-go@v5",
          "  with:",
          "    go-version: '1.22'",
          "- name: a",
          "  run: echo a && test -d /work",
          "- run: echo \"HANDOFF=ok\" >> \"$GITHUB_ENV\"",
          "- run: test \"$HANDOFF\" = ok && echo handoff-$HANDOFF && cd /work && pwd",
          "- uses: some/unknown@v1",
          "- run: echo leaked ${{ secrets.TOKEN }}",
          "- run: echo last-step",
        ]),
      );
      const run = await w.run(undefined, env);
      expect(run.result.status).toBe("passed");
      const { log } = run.result;
      expect(log).toContain("[openci] derived from .github/workflows/ci.yml, job test (test): 8 steps");
      expect(log).toContain("[openci] step 1: actions/checkout@v4\n");
      expect(log).toContain("[openci] note: actions/setup-go@v5: requested go-version 1.22, using the mounted Go: go version");
      expect(log).toContain("[openci] step 3: a\na\n");
      expect(log).toContain("handoff-ok\n/work\n");
      expect(log).toContain("[openci] step 6: some/unknown@v1 - skipped: unsupported action some/unknown@v1");
      expect(log).toContain("[openci] step 7: echo leaked - skipped: references secrets");
      expect(log).toContain("last-step\n[openci] all steps finished");
      expect(log).not.toContain("secrets.");
      const leftOut = ["step 6: some/unknown@v1 - unsupported action some/unknown@v1", "step 7: echo leaked - references secrets"];
      expect(run.result).toHaveProperty("scope", { ran: "test", jobs: 1, total: 1, more: false, notRun: [], tests: 0, leftOut, leftOutTotal: 2, notCode: null });
    }),
  );

  test("checkout with a path copies the source into each workspace subdirectory", () =>
    withWorld(async (w, env) => {
      w.serve(
        workflowRepo([
          "- uses: actions/checkout@v4",
          "  with:",
          "    path: app",
          "- uses: actions/checkout@v4",
          "  with:",
          "    path: services/api",
          "- run: test -f app/README.md && test -f services/api/README.md && test -f main.go && test ! -e services/api/services/api && echo checkout-paths-ok",
        ], { "main.go": "package main\n" }),
      );
      const run = await w.run(undefined, env);
      expect(run.result.status).toBe("passed");
      const { log } = run.result;
      expect(log).toContain("checkout-paths-ok");
      expect(log).toContain("[openci] note: actions/checkout@v4: checks out the source at /work/app");
      expect(log).toContain("[openci] note: actions/checkout@v4: checks out the source at /work/services/api");
      expect(log).not.toContain("source is already at /work");
    }),
  );

  test("the first failing step ends the job as failed and the later steps never run", () =>
    withWorld(async (w, env) => {
      w.serve(workflowRepo(["- run: echo one", "- run: echo two; exit 3", "- run: echo never-printed"]));
      const run = await w.run(undefined, env);
      expect(run.result.status).toBe("failed");
      expect(run.result.log).toContain("two\n[openci] step 2 failed (exit 3)");
      expect(run.result.log).not.toContain("never-printed");
    }),
  );

  test("precedence: caller command > .openci.yml > workflow > pinned template > widened detection > no-tests; offline the template comes before the workflow", () =>
    withWorld(async (w, env) => {
      const marked = workflowRepo(["- run: echo from-workflow"]);
      w.serve({ ...marked, ...yml("echo from-yml") });
      expect((await w.run(undefined, { ...env, OPENCI_COMMAND_B64: b64("echo from-caller") })).result.log).toContain("from-caller");
      expect((await w.run(undefined, env)).result.log).toContain("from-yml");

      w.serve({ ...marked, "go.mod": "module example.com/demo\n\ngo 1.21\n", "x.go": "package demo\n" });
      const pinned = await w.run(undefined, env);
      expect(pinned.result.log).toContain("no test files");
      expect(pinned.result.log).not.toContain("from-workflow");
      // With network the workflow comes first, but only when its job clearly runs tests.
      expect((await w.run(undefined, { ...env, OPENCI_NETWORK: "direct" })).result.log).toContain("no test files");
      w.serve({ ...workflowRepo(["- run: echo from-workflow && ./run-tests.sh"]), "run-tests.sh": "#!/bin/sh\n", "go.mod": "module example.com/demo\n\ngo 1.21\n", "x.go": "package demo\n" });
      expect((await w.run(undefined, { ...env, OPENCI_NETWORK: "direct" })).result.log).toContain("from-workflow");

      w.serve({ ...marked, Makefile: "test:\n\techo from-make\n" });
      const derived = await w.run(undefined, env);
      expect(derived.result.status).toBe("passed");
      expect(derived.result.log).toContain("from-workflow");
      expect(derived.result.log).not.toContain("auto-detected");

      w.serve({ Makefile: "test:\n\techo from-make\n", "README.md": "demo\n" });
      const widened = await w.run(undefined, env);
      expect(widened.result.log).toContain("[openci] auto-detected Makefile test target: make test");

      w.serve({ ".github/workflows/ci.yml": "on: push\njobs: &broken\n  a: 1\n", "README.md": "demo\n" });
      const nothing = await w.run(undefined, env);
      expect(nothing.result.status).toBe("error");
      expect(nothing.result.log).toStartWith("[openci-runner] no-tests: ");
    }),
  );
});
