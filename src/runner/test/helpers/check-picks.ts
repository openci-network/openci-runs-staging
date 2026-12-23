/** Compares the job the runner chooses for real repositories with test/fixtures/workflow-picks.json. Needs the network and a signed-in `gh`: bun test/helpers/check-picks.ts */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listTree } from "../../src/tree.ts";
import { deriveWorkflowCommand } from "../../src/workflow.ts";

interface Row {
  repository: string;
  sha: string;
  /** `file/job`, or null when no job should be chosen. */
  pick: string | null;
}

/** Fetches only the workflow and action files, then chooses the way the runner does (file limits and local actions included). */
async function pick({ repository, sha }: Row): Promise<string | null> {
  const dir = mkdtempSync(join(tmpdir(), "openci-picks-"));
  try {
    const git = ["git", "-C", dir, "-c", "credential.helper=!gh auth git-credential"];
    await Bun.$`git init -q ${dir}`.quiet();
    await Bun.$`timeout 60 ${git} fetch -q --depth 1 --filter=blob:none ${`https://github.com/${repository}.git`} ${sha}`.quiet();
    await Bun.$`${git} remote add origin ${`https://github.com/${repository}.git`}`.quiet();
    const listed = await Bun.$`${git} ls-tree -r --name-only FETCH_HEAD`.quiet().text();
    const paths = listed.split("\n").filter((path) => /^\.github\/workflows\/[^/]+\.ya?ml$|(^|\/)action\.ya?ml$/i.test(path));
    if (paths.length === 0) return null;
    await Bun.$`timeout 60 ${git} checkout -q FETCH_HEAD -- ${paths}`.quiet();
    rmSync(join(dir, ".git"), { recursive: true });
    const derived = deriveWorkflowCommand(dir, listTree(dir), { sha, repository });
    return derived && `${derived.file.split("/").pop()}/${derived.job}`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const rows = (await Bun.file(join(import.meta.dir, "../fixtures/workflow-picks.json")).json()) as Row[];
let same = 0;
for (const row of rows) {
  try {
    const got = await pick(row);
    if (got === row.pick) same++;
    console.log(`${got === row.pick ? "same" : `DIFFERENT (expected ${row.pick})`} ${row.repository} ${got}`);
  } catch (e) {
    // git's own message may name a proxy address with a login in it.
    console.log(`NOT CHECKED ${row.repository} ${e instanceof Bun.$.ShellError ? `command exited with ${e.exitCode}` : String(e)}`);
  }
}
console.log(`${same}/${rows.length} as expected`);
process.exit(same === rows.length ? 0 : 1);
