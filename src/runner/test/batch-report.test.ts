import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// batch.ts leaves its one result line whatever ends it, short of a signal no program can handle. No sandbox is started here.
const BATCH = join(import.meta.dir, "../src/batch.ts");
const ARGS = ["example/demo", "0123456789abcdef0123456789abcdef01234567", "60"];
let dir = "";
let env: Record<string, string> = {};

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "openci-batch-report-")));
  for (const [root, program] of [["go", "go"], ["node", "node"], ["python", "python3"]] as const) {
    mkdirSync(join(dir, root, "bin"), { recursive: true });
    symlinkSync("/bin/true", join(dir, root, "bin", program));
  }
  mkdirSync(join(dir, "work"), { mode: 0o700 });
  env = {
    PATH: process.env.PATH as string,
    HOME: dir,
    OPENCI_WORK_DIR: join(dir, "work"),
    OPENCI_BWRAP: "/bin/true",
    OPENCI_PRLIMIT: "/bin/true",
    OPENCI_GOROOT: join(dir, "go"),
    OPENCI_NODE_ROOT: join(dir, "node"),
    OPENCI_PYTHON_ROOT: join(dir, "python"),
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("SIGHUP, SIGTERM and SIGINT during the download each leave one error result in a regular file", async () => {
  for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"] as const) {
    const asked = Promise.withResolvers<void>();
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (asked.resolve(), new Promise<Response>(() => {})) });
    const out = openSync(join(dir, "out"), "w");
    const proc = Bun.spawn([process.execPath, BATCH, ...ARGS], { env: { ...env, OPENCI_ARCHIVE_BASE: `http://127.0.0.1:${server.port}` }, stdin: "ignore", stdout: out, stderr: "inherit" });
    try {
      await asked.promise;
      proc.kill(signal);
      const code = await proc.exited;
      expect({ signal, code, out: readFileSync(join(dir, "out"), "utf8") }).toEqual({ signal, code: 0, out: '{"status":"error","log":"[openci-runner] source download aborted\\n"}\n' });
    } finally {
      proc.kill("SIGKILL");
      closeSync(out);
      await server.stop(true);
    }
  }
}, 30000);

test("a job that can never finish leaves an error result when Bun ends the program", async () => {
  const preload = join(dir, "stuck.ts");
  // Nothing is left to do and the download never answers: what a lost event would look like.
  writeFileSync(preload, "AbortSignal.timeout = () => new AbortController().signal;\nglobalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;\n");
  const proc = Bun.spawn([process.execPath, "--preload", preload, BATCH, ...ARGS], { env, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const timer = setTimeout(() => proc.kill("SIGKILL"), 15000);
  const [text, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  clearTimeout(timer);
  expect({ code, text }).toEqual({ code: 0, text: '{"status":"error","log":"[openci-runner] the runner stopped before the job had a result\\n"}\n' });
}, 30000);
