// Only a clear case counts: an option or a statement this file does not know does not.

/** Names of package scripts and make targets that run tests. `test:types` or `test-docs` may be anything. */
const TEST_NAME = /^(?:tests?|unit[-_:]?tests?|tests?[-_:](?:unit|ci|all|cov|coverage|integration|e2e))$/;
const TEST_FILE = /^(?:run[-_]?)?tests?(?:\.(?:sh|py|[cm]?js))?$/;

const PYTEST_OPTION = /^(?:-[vqsxl]*(?:r\w*|[mknWpo].*)?|--(?:cov(?:-[\w-]+)?|no-cov(?:-on-fail)?|tb|durations|maxfail|timeout(?:[-_]method)?|junit-?xml|disable-warnings|ignore|color|strict-markers|strict-config|dist|capture|verbose|showlocals|import-mode|random-order)(?:=.*)?)$/;
const JS_OPTION = /^(?:--|-[iwctRr]|--(?:run|ci|coverage(?:\.[\w.-]+)?|no-coverage|runInBand|maxWorkers|verbose|silent|forceExit|detectOpenHandles|config|reporters?|colors?|timeout|exit|recursive|require|project)(?:=.*)?)$/;
const NODE_OPTION = /^--(?:test|import|require|loader|test-reporter(?:-destination)?|test-concurrency|test-timeout|experimental-[\w-]+|enable-source-maps|no-warnings)(?:=.*)?$/;
const GO_OPTION = /^-(?:v|race|short|failfast|cover|coverprofile|covermode|coverpkg|timeout|tags|p|parallel|mod|shuffle|json|trimpath|ldflags|count=[1-9]\d*)(?:=.*)?$/;
const CARGO_OPTION = /^(?:-[vqpF]|--|--(?:workspace|all|all-features|no-default-features|features|release|locked|frozen|offline|verbose|quiet|lib|tests|all-targets|no-fail-fast|package|manifest-path|target|target-dir|nocapture|test-threads)(?:=.*)?)$/;
const UNITTEST_OPTION = /^(?:-[vqbfspt]|--(?:verbose|buffer|failfast|start-directory|pattern|top-level-directory)(?:=.*)?)$/;
const DJANGO_OPTION = /^(?:-v|--(?:parallel|keepdb|no-?input|settings|verbosity|failfast|shuffle)(?:=.*)?)$/;
const TOX_ENVIRONMENT = /^(?:py(?:py)?\d*|tests?|unit)$/;

const MAX_WORDS = 200;

const nameOf = (word: string | undefined): string => word?.slice(word.lastIndexOf("/") + 1) ?? "";
/** Whether every option is a known one. A word from a variable may be any option. */
const known = (args: readonly string[], option: RegExp): boolean => args.every((word) => !word.startsWith("$") && (!word.startsWith("-") || option.test(word)));

/** The words after the options in front. `valued` options take the next word; an unknown option gives no words. */
function afterOptions(words: readonly string[], plain: RegExp, valued?: RegExp): readonly string[] {
  let i = 0;
  while (words[i]?.startsWith("-")) {
    if (valued?.test(words[i]!)) i += 2;
    else if (plain.test(words[i]!)) i++;
    else return [];
  }
  return words.slice(i);
}

function runsTests(words: readonly string[]): boolean {
  const [command, ...args] = words;
  const program = nameOf(command);
  const [first, ...rest] = args;
  switch (program) {
    // Programs that start another one.
    case "sudo":
    case "env":
      return runsTests(args.slice(Math.max(0, args.findIndex((word) => !/^\w+=/.test(word)))));
    case "timeout":
      return /^\d+[smh]?$/.test(first ?? "") && runsTests(rest);
    case "xvfb-run":
      return runsTests(afterOptions(args, /^(?:-a|--auto-servernum|--server-args=.*)$/));
    case "uvx":
      return runsTests(afterOptions(args, /^--with=/, /^(?:--with|--python|-p)$/));
    case "uv":
      return first === "run" && runsTests(afterOptions(rest, /^--(?:no-sync|frozen|locked|isolated|active|dev|all-extras|all-groups|no-default-groups|[\w-]+=.*)$/, /^(?:-p|--(?:python|extra|group|with))$/));
    case "poetry":
    case "pipenv":
      return first === "run" && runsTests(rest);
    case "pdm":
    case "hatch":
      return first === "run" && (TEST_NAME.test(rest[0] ?? "") ? rest.length === 1 : runsTests(rest));
    case "npx":
    case "bunx":
      return runsTests(afterOptions(args, /^(?:-y|--yes|--no-install)$/));
    case "coverage": {
      const run = afterOptions(rest, /^(?:-[ap]|--(?:append|branch|parallel-mode|(?:source|omit|include|rcfile)=.*))$/);
      return first === "run" && (run.length > 0 ? isTestFile(run) : rest.includes("-m") && runsModule(afterOptions(rest.slice(rest.indexOf("-m")), /^-m$/)));
    }
    // Test tools.
    case "pytest":
    case "py.test":
    case "unittest":
    case "tox":
    case "nox":
      return runsModule([program, ...args]);
    case "vitest":
      return (first === undefined || first === "run" || first.startsWith("-")) && known(args, JS_OPTION);
    case "jest":
    case "mocha":
      return known(args, JS_OPTION);
    case "playwright":
      return first === "test" && known(rest, JS_OPTION);
    // Languages and their package managers.
    case "go":
      return first === "test" && known(rest, GO_OPTION);
    case "cargo": {
      const [verb, ...options] = first?.startsWith("+") ? rest : args;
      return (verb === "test" && known(options, CARGO_OPTION)) || (verb === "nextest" && options[0] === "run" && known(options.slice(1), CARGO_OPTION));
    }
    case "npm":
    case "pnpm":
    case "yarn":
    case "bun": {
      if (first === "exec" && program !== "bun") return runsTests(rest[0] === "--" ? rest.slice(1) : rest);
      const [script, ...options] = first === "run" ? rest : args;
      if (first !== "run" && program === "npm" && script !== "test" && script !== "t") return false;
      if (first !== "run" && program === "yarn" && /^(?:jest|vitest|mocha|playwright)$/.test(script ?? "")) return runsTests(args);
      return TEST_NAME.test(script === "t" ? "test" : (script ?? "")) && known(options, JS_OPTION);
    }
    case "make":
    case "just":
      return args.some((word) => TEST_NAME.test(word)) && known(args, /^-j\d*$/);
    case "node": {
      const at = args.indexOf("--test");
      if (at < 0) return isTestFile(args);
      return args.slice(0, at).every((word, i) => word.startsWith("-") || /^--(?:import|require|loader)$/.test(args[i - 1] ?? "")) && known(args, NODE_OPTION);
    }
    case "bash":
    case "sh":
      return isTestFile(args);
    default:
      if (!/^python(?:3(?:\.\d+)?)?$/.test(program)) return command?.includes("/") === true && isTestFile(words);
      if (first === "-m") return runsModule(rest);
      return first !== undefined && nameOf(first) === "manage.py" ? rest[0] === "test" && known(rest.slice(1), DJANGO_OPTION) : isTestFile(args);
  }
}

/** A script named after running tests, without options. */
const isTestFile = ([file, ...args]: readonly string[]): boolean => TEST_FILE.test(nameOf(file)) && known(args, /^$/);

/** What `python -m` starts. */
function runsModule([module, ...args]: readonly string[]): boolean {
  switch (module) {
    case "pytest":
    case "py.test":
      return known(args, PYTEST_OPTION);
    case "unittest":
      return known(args, UNITTEST_OPTION);
    case "django":
      return args[0] === "test" && known(args.slice(1), DJANGO_OPTION);
    case "coverage":
      return runsTests([module, ...args]);
    case "tox":
      return known(args, /^(?:-[vqrpem]|--|--(?:recreate|parallel))$/) && args.every((word, i) => args[i - 1] !== "-e" || TOX_ENVIRONMENT.test(word)) && !/^(?!run$)[a-z]/.test(args[0] ?? "");
    case "nox":
      return known(args, /^-[sr]$/) && args.every((word, i) => args[i - 1] !== "-s" || TOX_ENVIRONMENT.test(word));
    default:
      return false;
  }
}

/** Whether a command clearly runs tests. False also means that it is not certain. */
export const isTestCommand = (words: readonly string[]): boolean => words.length <= MAX_WORDS && runsTests(words);
