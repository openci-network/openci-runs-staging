import { TOO_LARGE } from "./archive.ts";
import { withNote, type JobResult } from "./job.ts";

/** Wall-clock job budget shared by download, sandbox preparation and the command itself. */
export interface JobBudget {
  /** Aborts when the whole budget is used up. */
  signal: AbortSignal;
  /** Seconds left in the budget; negative once it is spent. */
  remainingSec: () => number;
  /** Configured budget in seconds, for notes. */
  totalSec: number;
}

/** One wording for every job-budget overrun; the phase names where the elapsed wall clock ended. */
export const budgetSpent = (budgetSec: number, elapsedSec: number, phase: string): JobResult =>
  withNote("error", "", `${TOO_LARGE} ${phase} took ${Math.round(elapsedSec)}s of the ${budgetSec}s job budget`);
