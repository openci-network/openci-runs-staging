// This process stays on the operator machine. Never copy its token to a VM.
import { readFileSync, statSync } from "node:fs";
import { ApiClient, ApiError, type JobStatus } from "../runner/src/protocol";

// server/config.ts PUBLIC_JOB_TIMEOUT_SEC (the runner's maxTimeoutSec accepts up to the same value).
const MAX_BATCH_TIMEOUT_SEC = 10800;
const COMPLETE_ATTEMPTS = 3;

async function completeWithRetry(api: ApiClient, id: string, lease: string, status: JobStatus, log: string): Promise<void> {
  for (let attempt = 1; attempt <= COMPLETE_ATTEMPTS; attempt++) {
    try {
      await api.complete(id, lease, status, log);
      return;
    } catch (e) {
      if (e instanceof ApiError && e.leaseLost) throw e;
      if (attempt === COMPLETE_ATTEMPTS) throw e;
      await Bun.sleep(attempt * 1000);
    }
  }
}

function parseReport(text: string): { status: JobStatus; log: string } {
  const result: unknown = JSON.parse(text);
  if (!result || typeof result !== "object" || !("status" in result) ||
      !("log" in result) || typeof result.log !== "string" || result.log.length > 500_000) {
    throw new Error("invalid batch report");
  }
  switch (result.status) {
    case "passed":
    case "failed":
    case "error":
      return { status: result.status, log: result.log };
    default:
      throw new Error("invalid batch status");
  }
}

async function main() {
  const [repo, target, ...transport] = process.argv.slice(2);
  const file = process.env.OPENCI_TOKEN_FILE;
  if (!file || (statSync(file).mode & 0o077) !== 0 || !transport.length ||
      !repo || !/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(repo) ||
      !target || (target !== "--next-pr" && !/^[0-9a-f]{40}$/.test(target))) {
    throw new Error("expected a private token file, approved repository, SHA or --next-pr and dedicated transport");
  }
  const api = new ApiClient("https://openci.network", readFileSync(file, "utf8").trim());
  // Only the control service is contacted while waiting. No VM pings or restarts.
  const deadline = Date.now() + 300_000;
  let job = await api.claim(target === "--next-pr" ? { repo, prOnly: true } : { repo, sha: target });
  while (!job && target === "--next-pr" && Date.now() + 5000 < deadline) {
    await Bun.sleep(5000);
    job = await api.claim({ repo, prOnly: true });
  }
  if (!job) return console.log("대기 작업 없음");
  const { id, lease, timeoutSec, sha } = job;
  // From here on the lease is ours until its result is delivered, so a signal never ends this process: it only stops a running job.
  let stop = () => {};
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => stop());
  if (job.repo !== repo || !/^[0-9a-f]{40}$/.test(sha) || (target !== "--next-pr" && sha !== target) ||
      !Number.isSafeInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > MAX_BATCH_TIMEOUT_SEC) {
    await completeWithRetry(api, id, lease, "error", "No matching approved batch capacity.");
    throw new Error("job outside the approved batch");
  }
  const remote = (command: string) => [...transport, "--", "bash", "-ec", command];
  const dir = "/tmp/openci-batch";
  const command = `cd ${dir}
    test ! -e /dev/shm/f-ticket
    umask 077
    echo $$ > pid
    opts=()
    for name in node python go; do
      test -d "$name" || continue
      case "$name" in
        node) opts+=(OPENCI_NODE_ROOT="$PWD/node");;
        python) opts+=(OPENCI_PYTHON_ROOT="$PWD/python");;
        go) opts+=(OPENCI_GOROOT="$PWD/go");;
      esac
    done
    exec env -i PATH=/usr/bin:/bin HOME="$PWD" OPENCI_WORK_DIR="$PWD/work" OPENCI_CPUS=2 OPENCI_MAX_TIMEOUT_SEC=${MAX_BATCH_TIMEOUT_SEC} "\${opts[@]}" \
      "$(command -v bun)" src/batch.ts '${repo}' '${sha}' '${timeoutSec}'`;
  let task: Bun.Subprocess<"ignore", "pipe", "ignore">;
  try {
    task = Bun.spawn(remote(command), { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: (timeoutSec + 20) * 1000 });
  } catch {
    await completeWithRetry(api, id, lease, "error", "Batch transport failed to start.");
    throw new Error("batch transport failed to start");
  }
  let stopping: Promise<void> | undefined;
  stop = () => {
    stopping ??= (async () => {
      const abort = Bun.spawn(remote(`cd ${dir}; p=$(cat pid); [[ "$p" =~ ^[0-9]+$ ]] && grep -aq 'src/batch.ts' /proc/"$p"/cmdline && kill -TERM "$p"`),
        { env: process.env, stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 8000 });
      await abort.exited;
      task.kill();
    })();
  };
  const beat = setInterval(() => {
    api.heartbeat(id, lease).catch((e: unknown) => {
      if (e instanceof ApiError && e.leaseLost) {
        stop();
        return;
      }
      console.error(`heartbeat failed: ${(e as Error).message}`);
    });
  }, 5000);
  const cap = setTimeout(stop, timeoutSec * 1000);
  let report: { status: JobStatus; log: string };
  try {
    const [text, code] = await Promise.all([new Response(task.stdout).text(), task.exited]);
    if (stopping) await stopping;
    report = code === 0 && !stopping ? parseReport(text) : { status: "error", log: "Batch interrupted or deadline reached." };
  } catch {
    report = { status: "error", log: "Invalid response from batch runner." };
  } finally {
    clearInterval(beat);
    clearTimeout(cap);
    stop = () => {};
  }
  await completeWithRetry(api, id, lease, report.status, report.log);
  console.log(id, report.status);
}

main().catch(() => {
  console.error("배치 전달 실패: 임대 상태와 실행기 연결 확인 필요");
  process.exitCode = 1;
});
