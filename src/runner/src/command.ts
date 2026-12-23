import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { detectCommand } from "./detect-command.ts";
import type { Gaps } from "./run-gaps.ts";
import { readTreeText, type TreeFile } from "./tree.ts";
import { deriveWorkflowCommand, type DerivedContext } from "./workflow.ts";

export class CommandError extends Error {}

export const OPENCI_YML = ".openci.yml";
export const MAX_COMMAND_BYTES = 4096;
/** Same cap run.sh enforces on the base64 text before it reaches the runner. */
export const MAX_COMMAND_B64_CHARS = 8192;
const MAX_YML_BYTES = 64 * 1024;
const YML_KEYS = new Set(["command", "image"]);
const IMAGES = new Set(["debian"]);

export interface OpenciYml {
  command: string;
  image: "debian";
}

/** A command is one non-empty string of at most 4096 UTF-8 bytes without NUL; bash receives it as the single argument of -lc. */
export function validateCommand(value: unknown, label: string): string {
  if (typeof value !== "string") throw new CommandError(`${label} must be a string`);
  if (value.trim() === "") throw new CommandError(`${label} must not be empty`);
  if (value.includes("\0")) throw new CommandError(`${label} must not contain NUL`);
  if (Buffer.byteLength(value) > MAX_COMMAND_BYTES) throw new CommandError(`${label} must be at most ${MAX_COMMAND_BYTES} bytes`);
  return value;
}

/** Decodes OPENCI_COMMAND_B64; unset or empty means the caller sent no command. */
export function decodeCommandB64(b64: string | undefined): string | null {
  if (b64 === undefined || b64 === "") return null;
  if (b64.length > MAX_COMMAND_B64_CHARS || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw new CommandError("command_b64 is not valid base64");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(b64, "base64"));
  } catch {
    throw new CommandError("command_b64 is not valid UTF-8");
  }
  return validateCommand(text, "command_b64");
}

/** Only `command` and `image` are understood; anything else is an error so a typo never silently falls back to auto-detection. */
export function parseOpenciYml(text: string): OpenciYml {
  let doc: unknown;
  try {
    doc = Bun.YAML.parse(text);
  } catch (e) {
    throw new CommandError(`${OPENCI_YML} is not valid YAML: ${(e as Error).message.split("\n")[0]}`);
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) throw new CommandError(`${OPENCI_YML} must be a mapping with a command key`);
  const unknown = Object.keys(doc).filter((key) => !YML_KEYS.has(key));
  if (unknown.length > 0) throw new CommandError(`${OPENCI_YML} has unsupported keys: ${unknown.join(", ")} (only command and image are allowed)`);
  const { command, image = "debian" } = doc as Record<string, unknown>;
  if (command === undefined) throw new CommandError(`${OPENCI_YML} needs a command key`);
  if (typeof image !== "string" || !IMAGES.has(image)) throw new CommandError(`${OPENCI_YML} image must be one of: ${[...IMAGES].join(", ")}`);
  return { command: validateCommand(command, `${OPENCI_YML} command`), image: image as OpenciYml["image"] };
}

/** Caller command beats `.openci.yml`; null means neither is present and the project's layout decides. */
export function chooseCommand(srcDir: string, files: readonly TreeFile[], callerCommand: string | null | undefined): string | null {
  if (callerCommand) return callerCommand;
  if (!files.some(({ path }) => path === OPENCI_YML)) return null;
  const path = join(srcDir, OPENCI_YML);
  if (statSync(path).size > MAX_YML_BYTES) throw new CommandError(`${OPENCI_YML} must be at most ${MAX_YML_BYTES} bytes`);
  return parseOpenciYml(readFileSync(path, "utf8")).command;
}

export interface DerivedCommand {
  script: string;
  /** The workflow job it comes from; null for the widened detection. */
  job: { file: string; id: string; combo?: number } | null;
  gaps: Gaps | null;
}

/** What the repository itself says to run: a script from its own GitHub Actions workflows, else the widened layout detection. */
export function deriveCommand(srcDir: string, files: readonly TreeFile[], ctx: DerivedContext): DerivedCommand | null {
  const workflow = deriveWorkflowCommand(srcDir, files, ctx);
  if (workflow) return { script: workflow.script, job: { file: workflow.file, id: workflow.job, combo: workflow.combo }, gaps: workflow.gaps };
  const detected = detectCommand(files, (path, maxBytes) => readTreeText(srcDir, path, maxBytes));
  return detected && { script: detected.script, job: null, gaps: null };
}
