import { pythonTestDirs, type TestPlan } from "./project.ts";
import { shellCommands } from "./shell-words.ts";
import { isTestCommand } from "./test-command.ts";
import { stepCommands } from "./workflow.ts";

// Both questions here decide whether a workflow job may replace a pinned template that may run the tests today. Losing those tests
// turns a failure gray or green, so only a clear case counts: a command, an option or a statement this file does not know does not.

/** Whether the commands of a workflow job, or the script derived from it, clearly run tests. False also means that it is not certain. */
export function hasTestCommand(commands: string): boolean {
  return (stepCommands(commands) ?? shellCommands(commands)).some(isTestCommand);
}

type Read = (path: string, maxBytes: number) => string | null;

const MAX_FILES = 80;
const MAX_FILE_BYTES = 64 * 1024;

const PYTHON_TOOL = /^(?:pytest|nose|hypothesis)(?:\.|$)/;
const PYTHON_BLANK = /(?:\s|;|#[^\n]*)*/y;
const PYTHON_TEXT = /[rRuU]?(?:"""[\s\S]*?"""|'''[\s\S]*?'''|"[^"\n]*"|'[^'\n]*')/y;
const PYTHON_IMPORT = /import[ \t]+([\w., \t]+)|from[ \t]+([\w.]+)[ \t]+import\b(?:[ \t]*\([^)]*\)|[^\n;#]*)/y;

const NODE_TOOL = /^(?:vitest|jest|@jest\/globals|mocha|chai|ava|tape|tap|uvu|jasmine|@playwright\/test|bun:test)(?:\/|$)/;
const NODE_BLANK = /(?:\s|;|\/\/[^\n]*|\/\*[\s\S]*?\*\/|#![^\n]*|"use strict"|'use strict')*/y;
const NODE_IMPORT = /import\b([^'"\x60;()]*)(['"])([^'"\n]+)\2|(?:const|let|var)\s([\w$\s{},:]+)=\s*require\(\s*(['"])([^'"\n]+)\5\s*\)(?:\.\w+)*/y;
/** A call of a function that jest and mocha define for every test file. */
const NODE_GLOBAL = /(describe|it|test|jest)(?:\.\w+)*\(/y;

const take = (pattern: RegExp, text: string, at: number): RegExpExecArray | null => {
  pattern.lastIndex = at;
  return pattern.exec(text);
};

/** The test tool that the imports at the top of the file name, or null. Reading stops at the first other statement, so text that only looks like an import is not reached. */
function pythonTool(text: string): string | null {
  for (let at = 0; ; ) {
    at += take(PYTHON_BLANK, text, at)?.[0].length ?? 0;
    const found = take(PYTHON_IMPORT, text, at) ?? take(PYTHON_TEXT, text, at);
    if (found === null) return null;
    const tool = (found[1] ?? found[2] ?? "").split(",").map((name) => name.trim().split(/\s/)[0]!).find((name) => PYTHON_TOOL.test(name));
    if (tool !== undefined) return tool.split(".")[0]!;
    at += found[0].length;
  }
}

/** The same for JavaScript; or the name of a function that only jest or mocha would have defined, called right below the imports. */
function nodeTool(text: string): string | null {
  let bound = "";
  for (let at = 0; ; ) {
    at += take(NODE_BLANK, text, at)?.[0].length ?? 0;
    const found = take(NODE_IMPORT, text, at);
    if (found === null) {
      const name = take(NODE_GLOBAL, text, at)?.[1];
      return name !== undefined && !bound.split(/[^\w$]+/).includes(name) ? name : null;
    }
    const names = found[1] ?? found[4]!;
    const module = found[3] ?? found[6]!;
    if (NODE_TOOL.test(module) && !/^\s*type\b/.test(names)) return module.split("/").slice(0, module.startsWith("@") ? 2 : 1).join("/");
    // An import without names may define the functions itself.
    bound += names.trim() === "" ? " describe it test jest " : ` ${names} `;
    at += found[0].length;
  }
}

/**
 * Whether a pinned template may be able to run the project's tests. It installs nothing, so one test file that uses a test tool from
 * outside the runtime fails the run. Other missing modules are not looked for: an import may as well name the project's own code.
 * `read` gives the text of a file, or null when it is not there or too large.
 */
export function templateCanTest(plan: Pick<TestPlan, "ecosystem">, files: readonly { path: string }[], read: Read): boolean {
  if (plan.ecosystem === "go") return true;
  const paths = files.map(({ path }) => path).sort();
  const template = plan.ecosystem === "python" ? pythonFiles(paths, read) : nodeFiles(paths, read);
  return !paths.filter(template.runs).slice(0, MAX_FILES).some(template.fails);
}

/** Which files the template runs, and whether one of them needs a tool that is not there. */
interface TemplateFiles {
  readonly runs: (path: string) => boolean;
  readonly fails: (path: string) => boolean;
}

/** unittest starts in the directories of the template, enters only packages below them and skips a file that is no module name. */
function pythonFiles(paths: readonly string[], read: Read): TemplateFiles {
  const all = new Set(paths);
  const starts = pythonTestDirs(paths.map((path) => ({ path })));
  // The template puts these on sys.path, so a module of the repository may have the name of a tool.
  const inRepository = (tool: string): boolean => ["", "src/", "tests/"].some((dir) => all.has(`${dir}${tool}.py`) || paths.some((path) => path.startsWith(`${dir}${tool}/`)));
  return {
    runs: (path) => {
      const parts = path.split("/");
      return starts.includes(parts[0]!) && /^test\w*\.py$/.test(parts.at(-1)!) && parts.slice(1, -1).every((_, i) => all.has([...parts.slice(0, i + 2), "__init__.py"].join("/")));
    },
    fails: (path) => {
      const tool = pythonTool(read(path, MAX_FILE_BYTES) ?? "");
      return tool !== null && !inRepository(tool);
    },
  };
}

/** `node --test` skips hidden paths and node_modules. */
function nodeFiles(paths: readonly string[], read: Read): TemplateFiles {
  const all = new Set(paths);
  const installed = new Set(paths.filter((path) => path.includes("node_modules/")).map((path) => path.slice(0, path.indexOf("node_modules/"))));
  // Node looks for a module in node_modules of every directory above the file, and a package can import itself by its name.
  const inRepository = (path: string, tool: string): boolean => {
    const parts = path.split("/");
    return parts.some((_, i) => {
      const dir = parts.slice(0, i).map((part) => `${part}/`).join("");
      if (installed.has(dir)) return true;
      const manifest = all.has(`${dir}package.json`) ? read(`${dir}package.json`, MAX_FILE_BYTES) : null;
      return [...(manifest ?? "").matchAll(/"name"\s*:\s*"([^"]+)"/g)].some(([, name]) => name === tool);
    });
  };
  return {
    runs: (path) => !/(?:^|\/)(?:\.|node_modules\/)/.test(path) && /(?:^|\/)(?:test\/.+|[^/]+[._-]test|test-[^/]+|test)\.[cm]?[jt]s$/.test(path),
    fails: (path) => {
      const tool = nodeTool(read(path, MAX_FILE_BYTES) ?? "");
      return tool !== null && !inRepository(path, tool);
    },
  };
}
