import { afterAll } from "bun:test";
import { cleanupTestScratch, runScratchRoot } from "./scratch.ts";

// Runs once before any test file. `bun test` emits no process exit event on a normal finish, so a
// preload's global afterAll is the hook that runs after the last test file; signals are handled here.
runScratchRoot();
afterAll(() => cleanupTestScratch());

function exitAfterCleanup(code: number): void {
  try {
    cleanupTestScratch({ killChildren: true });
  } finally {
    process.exit(code);
  }
}

for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const) {
  process.on(signal, () => exitAfterCleanup(code));
}
