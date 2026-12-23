import { isInstallCommand, shellCommands } from "./shell-words.ts";

// OpenCI never sends anything out: no push, publish, release or deploy. A step that would is left out, whatever job it is in.
// Only the words of the workflow are read. A script or a task counts by its name when that clearly says so; one that sends something
// under another name is not seen. A step that is left out by mistake may hold a test, so a form that is not clear does not count.

export const NEVER_SENDS = "publishes or deploys, which OpenCI never does";

/** Their words are text, names or files, not a program that runs. */
const ONLY_TEXT = /^(?:echo|printf|grep|egrep|rg|sed|awk|jq|test|\[|\[\[|which|type|man|cat|ls|cp|mv|rm|mkdir|chmod|apt|apt-get|apk|brew|pip3?|pipx?|shellcheck|openci_\w+)$/;
/** Programs that start the one named in their words. */
const STARTS = /^(?:sudo|doas|env|command|exec|builtin|time|timeout|nohup|nice|ionice|stdbuf|setsid|xargs|parallel|retry|xvfb-run|npx|bunx|pnpx|uvx|pipx|uv|poetry|pipenv|pdm|hatch|rye|bundle|dotenv|cross-env|mise|nix|nix-shell|direnv|conda|micromamba|npm|pnpm|yarn|bun|deno|corepack|docker|podman)$/;
/** Words between such a program and the one it starts. */
const STARTS_WITH = /^(?:-.*|\w+=.*|\d+\w?|run|exec|x|dlx|shell|develop|tool)$/;
const SHELL = /^(?:ba|z|da|k|a)?sh$/;
/** Programs that run the text they are given. */
const RUNS_TEXT = /^(?:(?:ba|z|da|k|a)?sh|eval|su|nix|nix-shell|xargs|concurrently|docker|podman)$/;
/** Programs whose first word is a file they run. */
const RUNS_FILE = /^(?:(?:ba|z|da|k|a)?sh|source|\.|python(?:3(?:\.\d+)?)?|node|bun|deno|tsx|ts-node|ruby|perl|php|pwsh)$/;
/** Programs whose words are tasks of the repository. */
const RUNS_TASKS = /^(?:make|gmake|just|task|rake|gulp|grunt|nx|turbo|mage|invoke|inv|ant|composer|poe|nox|tox|hatch|pdm|deno)$/;
const PACKAGE_MANAGER = /^(?:npm|pnpm|yarn|bun)$/;

const DRY_RUN = /^--(?:dry-?run|just-print|no-publish|skip-publish|snapshot|noop|no-push)(?:=(?!false|none|never).*)?$|^--(?:skip=publish|publish=never|push=false|help|version)$/;
/** Programs for which `-n` is a dry run. For others it is a number or a name. */
const SHORT_DRY_RUN = /^(?:git|make|gmake|cargo|rsync)$/;

/** Names of a task or a script that say it sends something out. `release` is as often a build, so it counts only where it is usual. */
const SENDING_NAME = /(?:^|[^a-z])(?:un)?(?:deploy|publish)(?!ed|er|ment|able|ing)|(?:^|[^a-z])(?:push|semantic-release|gh-pages)(?:$|[^a-z])/i;
const RELEASE_NAME = /(?:^|[^a-z])release(?!d|s\b)/i;
const RELEASE_FILE = /^(?:(?:do|make|run|create|push|upload|cut)[-_])?release(?:\.\w+)?$/i;
/** `deploy-and-test` does both. */
const SENDS_AND = /(?:deploy|publish|release|push)[-_: ]?(?:and|n|then)[-_: ]|[-_: ](?:and|n|then)[-_: ]?(?:deploy|publish|release|push)/i;
/** What only prepares, checks or stays here: `test-deploy`, `publish-local`, `check-publish`, `release-workflow-policy`. */
const STAYS = /(?<!la|at|con)test(?!net|flight|[-_ ]?pypi)|spec\b|check|lint|valid|verif|dry|local|build|prepare|pre-?push|note|changelog|install|policy|report|status|config|guard|diff|mock|smoke|audit/i;
const TEST_DIRECTORY = /(?:^|\/)(?:tests?|specs?|__tests__|e2e|fixtures)\//;
/** First words of a script that only reads or checks. */
const READS = /^(?:-h|(?:--)?(?:help|version|check|verify|validate|lint|test|list|print|show|status|plan|build|prepare|notes?)|get)(?:$|[-_=])/;

const nameOf = (word: string): string => word.slice(word.lastIndexOf("/") + 1);
const plainWords = (words: readonly string[]): string[] => words.filter((word) => !word.startsWith("-") && !/^\w+=/.test(word));
const nameSends = (name: string, release: boolean): boolean => SENDS_AND.test(name) || ((SENDING_NAME.test(name) || (release && RELEASE_NAME.test(name))) && !STAYS.test(name));
const fileSends = (path: string, args: readonly string[]): boolean =>
  !/\s/.test(path) && !TEST_DIRECTORY.test(path) && !READS.test(args[0] ?? "") && (nameSends(nameOf(path), false) || RELEASE_FILE.test(nameOf(path)));

/** Programs that send whatever their words are. A program of the repository may have the same name: `./surge`. */
const ALWAYS = /^(?:semantic-release|release-it|release-please|gh-pages|ghp-import|surge|ansible-playbook|sftp|ftp|lftp|sendmail|dput|opam-publish)$/;
/** The words after which these programs send, each at the start of the words that are no options. */
const SENDS: Readonly<Record<string, RegExp>> = {
  // Packages.
  npm: /^(?:(?:stage )?publish|unpublish|deprecate|dist-tag (?:add|rm)|owner (?:add|rm)|access (?:grant|revoke|set))\b/,
  twine: /^upload\b/, poetry: /^publish\b/, uv: /^publish\b/, flit: /^publish\b/, hatch: /^publish\b/, pdm: /^publish\b/, rye: /^publish\b/,
  cargo: /^(?:publish|yank|(?:ws|workspaces) publish)\b/, gem: /^(?:push|yank)\b/, rake: /^release\b/, changeset: /^publish\b/, lerna: /^(?:publish|version)\b/, nx: /^release\b/, jsr: /^publish\b/, deno: /^(?:publish|deploy)\b/,
  dotnet: /^nuget (?:push|delete)\b/, nuget: /^(?:push|delete)\b/, choco: /^push\b/, conan: /^upload\b/, luarocks: /^upload\b/, mix: /^hex\.publish\b/, dart: /^pub publish\b/, flutter: /^pub publish\b/, cabal: /^upload\b/, pod: /^(?:trunk|repo) push\b/, lein: /^deploy\b/,
  mvn: /(?:^|[\s:])(?:deploy|perform|site-deploy)\b/, mvnw: /(?:^|[\s:])(?:deploy|perform|site-deploy)\b/, sbt: /\b(?:publish(?!Local|M2)\w*|sonatype\w*|ci-release)\b/,
  vsce: /^(?:un)?publish\b/, ovsx: /^publish\b/, "web-ext": /^sign\b/, snapcraft: /^(?:push|upload|release|promote)\b/, "copr-cli": /^build/, anaconda: /^upload\b/, hf: /^upload\b/, "huggingface-cli": /^upload\b/,
  goreleaser: /^(?:release|publish|continue)\b/, "python-semantic-release": /^(?:publish|version)\b/, xcrun: /^(?:altool|notarytool)\b/, eas: /^(?:submit|update)\b/, fastlane: /\b(?:release|deploy|beta|upload\w*|supply|pilot|deliver)\b/,
  // Images and charts.
  docker: /^(?:(?:image |manifest )?push|compose (?:\S+ )?push|buildx imagetools create|stack deploy|service update)\b/, podman: /^(?:image |manifest )?push\b/, buildah: /^push\b/, crane: /^(?:push|copy|cp|tag|append|mutate)\b/, oras: /^(?:push|copy|cp|attach)\b/, skopeo: /^(?:copy|sync|delete)\b/, cosign: /^(?:sign|attest|attach|upload)\b/, "docker-compose": /^(?:\S+ )?push\b/,
  // Machines and sites.
  helm: /^(?:push|install|upgrade|uninstall|rollback)\b/, helmfile: /^(?:apply|sync|destroy)\b/, kubectl: /\b(?:apply|create|delete|replace|patch|scale|rollout restart|set image)\b/, oc: /\b(?:apply|create|delete|replace|patch|start-build|new-app)\b/, argocd: /\bsync\b/,
  terraform: /^(?:apply|destroy)\b/, tofu: /^(?:apply|destroy)\b/, terragrunt: /\b(?:apply|destroy)\b/, pulumi: /^(?:up|destroy)\b/, cdk: /^(?:deploy|destroy|bootstrap)\b/, cdktf: /^(?:deploy|destroy)\b/, sam: /^(?:deploy|delete|sync|publish)\b/, serverless: /^(?:deploy|remove)\b/, sls: /^(?:deploy|remove)\b/, sst: /^(?:deploy|remove)\b/,
  aws: /^(?:\S+ )+(?:create|update|put|delete|deploy|publish|start|run|invoke|send|upload|terminate|stop|modify)(?:-[\w-]+)?(?: |$)|^s3 (?:rm|mb|rb)\b/, gcloud: /\b(?:deploy|submit|create|update|delete|publish|upload|import)\b/, az: /\b(?:deploy|create|update|delete|upload|upload-batch|publish)\b/,
  vercel: /^(?:deploy|promote|rollback|rolling-release|alias)\b|^$/, netlify: /^deploy\b/, wrangler: /^(?:deploy|publish|(?:pages|versions) deploy|r2 object put|secret put)\b/, firebase: /^(?:deploy|hosting:\S+|appdistribution:\S+)/, flyctl: /^deploy\b/, fly: /^deploy\b/, heroku: /^container:(?:push|release)/, railway: /^(?:up|deploy|redeploy)\b/, eb: /^deploy\b/, doctl: /\bcreate-deployment\b/, cf: /^push\b/, kamal: /^(?:deploy|redeploy|setup)\b/, ng: /^deploy\b/, clasp: /^(?:push|deploy)\b/, modal: /^deploy\b/,
  mkdocs: /^gh-deploy\b/, quarto: /^publish\b/,
  // Hosts of repositories.
  gh: /^(?:release (?:create|upload|edit|delete|delete-asset)|(?:pr|issue) (?:create|comment|edit|close|merge|review|reopen|ready|delete|lock)|workflow (?:run|enable|disable)|run (?:rerun|cancel|delete)|repo (?:create|sync|edit|delete|fork|rename|archive)|gist (?:create|edit|delete)|label (?:create|edit|delete|clone)|(?:secret|variable) (?:set|delete)|(?:actions-)?cache delete)\b/,
  glab: /^(?:release|mr|issue) (?:create|upload|update|note|merge)\b/,
};

/** This machine, or a name without a dot, which only the job's own network knows. */
const LOCAL_ADDRESS = /(?:^|\/\/|@)(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1?\]|host\.docker\.internal)(?=[:/]|$)|^https?:\/\/[\w-]+(?=[:/]|$)/;
const LOCAL_IN_TEXT = /\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)\b|--resolve\b/;
const REMOTE_FILE = /^(?:s3|gs|rsync|ssh|sftp):\/\/|^(?![./])[^/\s]+:/;

/** The words of a command below its options, for programs whose options take a value. */
function withoutValued(args: readonly string[], valued: RegExp): string[] {
  return plainWords(args.filter((_, i) => !valued.test(args[i - 1] ?? "")));
}

function gitVerb(args: readonly string[]): string[] {
  let i = 0;
  while (args[i]?.startsWith("-")) i += /^(?:-C|-c|--git-dir|--work-tree|--namespace|--exec-path)$/.test(args[i]!) ? 2 : 1;
  return args.slice(i);
}

function gitSends(args: readonly string[]): boolean {
  const [verb, ...rest] = gitVerb(args);
  const plain = withoutValued(rest, /^(?:-o|--push-option|--repo|--receive-pack)$/);
  if (verb === "push") return !/^(?:\.{0,2}\/|file:\/\/)/.test(plain[0] ?? "");
  return verb === "send-email" || (verb === "svn" && plain[0] === "dcommit") || (/^(?:subtree|lfs|flow)$/.test(verb ?? "") && plain.some((word) => /^(?:push|publish)$/.test(word)));
}

/** A request that changes something on another machine. */
function requestSends(program: string, args: readonly string[]): boolean {
  const addresses = args.filter((word) => /^https?:\/\//.test(word));
  if (addresses.length > 0 ? addresses.every((word) => LOCAL_ADDRESS.test(word)) : args.some((word) => LOCAL_ADDRESS.test(word))) return false;
  const method = (args.map((word, i) => /^(?:-X|--request=|--method=)(\w+)$/.exec(word)?.[1] ?? (/^(?:-\w*X|--request|--method)$/.test(args[i - 1] ?? "") ? word : "")).findLast((word) => word !== "") ?? "").toUpperCase();
  if (method !== "") return !/^(?:GET|HEAD|OPTIONS)$/.test(method);
  if (program === "wget") return args.some((word) => /^--(?:post|body)-(?:data|file)/.test(word));
  return args.some((word) => /^(?:-[a-zA-Z]*[dFT]|--(?:data(?:-\w+)*|json|form(?:-string)?|upload-file)(?:=.*)?)$|^-[dFT]./.test(word)) && !args.some((word) => /^(?:-\w*G|--get)$/.test(word));
}

function ghSends(args: readonly string[]): boolean {
  if (args[0] !== "api") return SENDS.gh!.test(withoutValued(args, /^(?:-R|--repo)$/).join(" "));
  if (args.includes("graphql")) return args.some((word) => /\bmutation\b/.test(word));
  const method = args.map((word, i) => /^(?:-X|--method=)(\w+)$/.exec(word)?.[1] ?? (/^(?:-X|--method)$/.test(args[i - 1] ?? "") ? word : "")).find((word) => word !== "");
  return method === undefined ? args.some((word) => /^(?:-f|-F|--field|--raw-field|--input)/.test(word)) : !/^(?:GET|HEAD)$/i.test(method);
}

/** The options of `aws s3 cp`, `mv` and `sync` without a value, from its reference. Any other one takes the next word, so a new option never hides where a copy goes. */
const AWS_BARE_OPTION = /^--(?:no-[\w-]+|dryrun|quiet|follow-symlinks|only-show-errors|progress-multiline|ignore-glacier-warnings|force-glacier-transfer|recursive|size-only|exact-timestamps|delete|validate-same-s3-paths|debug|cli-auto-prompt|help)$/;

/** The two sides of an `aws s3` copy. A lone `-` is one of them: this step's own input or output. */
function awsSides(args: readonly string[]): string[] {
  const sides: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (word === "-" || !word.startsWith("-")) sides.push(word);
    else if (/^--sse(?:-c|-c-copy-source)?$/.test(word)) i += /^(?:AES256|aws:kms(?::dsse)?)$/.test(args[i + 1] ?? "") ? 1 : 0;
    else if (word.startsWith("--") && !word.includes("=") && !AWS_BARE_OPTION.test(word)) i++;
  }
  return sides.slice(0, 2);
}

/** Copies between this machine and another; only the last word is where they go. With `bucket` a side in a variable is the bucket when the other is a file here. */
function copySends(args: readonly string[], bucket: boolean, sides = withoutValued(args, /^(?:-e|-i|-o|-P|-F|--exclude|--include|--rsh|--profile|--region|--acl|--cache-control)$/).slice(-2)): boolean {
  const [source = "", target = ""] = sides;
  if (bucket && target.startsWith("$")) return !source.startsWith("$") && !REMOTE_FILE.test(source);
  return REMOTE_FILE.test(target) && !LOCAL_ADDRESS.test(target);
}

/** Whether a script or a task that a package manager is asked for sends: `npm run deploy`, `yarn workspace app publish`, `pnpm changeset publish`. */
function packageManagerSends(program: string, args: readonly string[], depth: number): boolean {
  const all = withoutValued(args, program === "pnpm" ? /^(?:-F|-C|--filter|--dir|--registry|--tag|--access|--otp)$/ : /^(?:-w|--workspace|--prefix|--cwd|--registry|--tag|--access|--otp)$/);
  const berry = all[0] === "workspaces" ? all.findIndex((word) => word === "npm" || word === "run") : -1;
  const words = all[0] === "workspace" ? all.slice(2) : berry > 0 ? all.slice(berry) : all;
  const [verb = "", next = ""] = words;
  if (SENDS.npm!.test(words.join(" ")) || (verb === "npm" && next === "publish")) return program !== "bun" || verb === "publish";
  if (/^(?:exec|x|dlx)$/.test(verb)) return words.length > 1 && commandSends(words.slice(1), depth + 1);
  const task = /^(?:run|run-script)$/.test(verb) ? words.slice(1) : program === "npm" ? [] : words;
  if (task[0] === undefined || /^(?:test|t|install|i|ci|add|remove|create|view|info|pack|why|list|audit|cache|config|set|init|link|build)$/.test(task[0])) return false;
  // `bun scripts/release.mjs` runs a file, not a task.
  return task[0].includes("/") || /\.[cm]?[jt]sx?$/.test(task[0]) ? fileSends(task[0], task.slice(1)) : nameSends(task[0], true) || commandSends(task, depth + 1);
}

/** Whether these words, taken as a program and its arguments, send something out. `sure` says that the first word certainly is the program. */
function programSends(words: readonly string[], depth: number, sure: boolean): boolean {
  const path = words[0]!;
  const program = nameOf(path).replace(/(?<=.)@[^@]*$/, "");
  const args = program === "cargo" && words[1]?.startsWith("+") ? words.slice(2) : words.slice(1);
  if (args.some((word) => DRY_RUN.test(word) || (word === "-n" && SHORT_DRY_RUN.test(program)))) return false;
  const installed = !path.includes("/") || /^(?:\/|~|\$)|(?:^|\/)(?:node_modules\/\.bin|venv\/bin)\//.test(path);
  if (sure && installed && ALWAYS.test(program)) return true;
  if (program === "git") return gitSends(args);
  if (program === "gh") return ghSends(args);
  if (/^(?:curl|wget)$/.test(program)) return requestSends(program, args);
  if (/^(?:rsync|scp)$/.test(program)) return copySends(args, false);
  if (program === "ssh") return !args.some((word) => /^-V$|^git@(?:github|gitlab)\.com$/.test(word) || LOCAL_ADDRESS.test(word));
  // A registry or an API on this machine: `docker push localhost:5000/app`, `npm publish --registry http://localhost:4873`.
  if (args.some((word) => LOCAL_ADDRESS.test(word.replace(/^--[\w-]+=/, "")))) return false;
  const plain = plainWords(args);
  if (/^(?:aws|gsutil)$/.test(program) || (program === "gcloud" && plain[0] === "storage")) {
    const copy = args.findIndex((word) => /^(?:cp|sync|mv|rsync)$/.test(word));
    const rest = args.slice(copy + 1);
    if (copy >= 0) return copySends(rest, true, program === "aws" ? awsSides(rest) : undefined);
  }
  if (/^(?:docker|podman|buildctl)$/.test(program) && args.some((word) => /^--push(?:=true)?$|\btype=registry\b|\bpush=true\b/.test(word))) return true;
  if (args.some((word, i) => /^--publish=(?:always|onTag|onTagOrDraft)$/.test(word) || (/^(?:--publish|-p)$/.test(args[i - 1] ?? "") && /^(?:always|onTag|onTagOrDraft)$/.test(word)))) return true;
  if (/^gradlew?$/.test(program)) return plain.some((task) => /(?:^|:)(?:publish|upload|release|deploy|closeAndRelease|appDistributionUpload)/i.test(task) && !/local|test|check|build|notes|dependenc|releaseUnit/i.test(task));
  if (PACKAGE_MANAGER.test(program)) return packageManagerSends(program, args, depth);
  if (/^python(?:3(?:\.\d+)?)?$/.test(program)) {
    if (args[0] === "-m") return args[1] !== undefined && programSends(args.slice(1), depth, true);
    if (nameOf(args[0] ?? "") === "setup.py" && args.some((word) => word === "upload" || word === "register")) return true;
  }
  if (Object.hasOwn(SENDS, program) && SENDS[program]!.test(plain.join(" "))) return true;
  // `cargo release` only shows what it would do without this option.
  if (program === "cargo" && /^(?:release|smart-release)$/.test(plain[0] ?? "")) return args.some((word) => /^(?:-x|-e|--execute)$/.test(word));
  if ((path.includes("/") || /\.(?:sh|bash|py|rb|pl|[cm]?[jt]s|ps1)$/.test(program)) && !STARTS.test(program) && fileSends(path, args)) return true;
  // `bash -n x.sh` and `node --check x.js` only read the file.
  const readsOnly = args.some((word) => (SHELL.test(program) && /^-[a-z]*n[a-z]*$/.test(word)) || word === "--check" || word === "--test");
  if (RUNS_FILE.test(program) && !readsOnly) {
    const at = args.findIndex((word) => !word.startsWith("-") && !(program === "deno" && word === "run") && !(SHELL.test(program) && word === "pipefail"));
    if (at >= 0 && /[./]/.test(args[at]!) && fileSends(args[at]!, args.slice(at + 1))) return true;
  }
  return RUNS_TASKS.test(program) && plain.some((task) => nameSends(task, program === "rake"));
}

const MAX_DEPTH = 4;
/** The rest of a longer command is not read. */
const MAX_WORDS = 120;
/** What stands behind these words is a package's name: `npm install -g vercel`. */
const INSTALLS = /^(?:install|add|i|remove|uninstall|update|upgrade)$/;

function commandSends(command: readonly string[], depth: number): boolean {
  const words = command.slice(0, MAX_WORDS);
  const program = nameOf(words[0]!);
  if (depth > MAX_DEPTH) return false;
  if (program === "find") {
    const at = words.findIndex((word) => /^-(?:exec|execdir|ok)$/.test(word));
    return at >= 0 && words[at + 1] !== undefined && commandSends(words.slice(at + 1), depth + 1);
  }
  if (ONLY_TEXT.test(program)) return false;
  if (programSends(words, depth, true)) return true;
  if (STARTS.test(program) && !PACKAGE_MANAGER.test(program)) {
    const installs = words.findIndex((word) => INSTALLS.test(word));
    const started = installs < 0 ? words : words.slice(0, installs);
    const first = started.findIndex((word, i) => i > 0 && !STARTS_WITH.test(word));
    if (first > 0 && commandSends(words.slice(first), depth + 1)) return true;
    // An option may take the word before the program: `uv run --with twine twine upload`, `docker run image twine upload`.
    if (first > 0 && started.some((word, i) => i > first && (word === "git" || PACKAGE_MANAGER.test(word) || Object.hasOwn(SENDS, nameOf(word))) && programSends(words.slice(i), depth, false))) return true;
  }
  return RUNS_TEXT.test(program) && words.slice(1).some((word) => /\s/.test(word) && textSends(word, {}, depth + 1).sends);
}

const TESTS = /(?<!la|at|con)test|spec\b|jest|mocha|\b[tn]ox\b|cypress|playwright|e2e|check\b|lint|clippy|mypy|\btsc\b|verify\b/i;
/** Programs that only move files or talk to a service, whatever their words are. */
const CARRIES = /^(?:git|cd|export|set|exit|cat|ls|cp|mv|rm|ln|touch|chmod|mkdir|tar|zip|unzip|date|sleep|docker|podman|aws|gcloud|az|gh|curl|wget|ssh|ssh-keyscan|ssh-add|scp|rsync|sha256sum|shasum|gpg|tee)$/;
/** Whether a command runs tests or another check, by its program and the words right behind it: `npm run test`, `bash ci/test.sh`. */
const isTest = (words: readonly string[]): boolean => !ONLY_TEXT.test(nameOf(words[0]!)) && !CARRIES.test(nameOf(words[0]!)) && !isInstallCommand(words) && TESTS.test(words.slice(0, 5).join(" "));
/** The same for a command that also sends: `make test publish`, `npm run deploy-and-test`. */
const testsToo = (words: readonly string[]): boolean =>
  RUNS_TEXT.test(nameOf(words[0]!)) || RUNS_TASKS.test(nameOf(words[0]!)) || /^(?:gradlew?|mvnw?|sbt)$/.test(nameOf(words[0]!)) ? isTest(plainWords(words)) : words.some((word) => SENDS_AND.test(word) && TESTS.test(word));

/** The commands in here-documents that a shell reads, which shellCommands drops. */
function shellDocuments(text: string): string[] {
  const documents: string[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const at = lines[i]!.indexOf("<<");
    const name = at < 0 ? undefined : /^<<-?[ \t]*["'\\]?(\w+)/.exec(lines[i]!.slice(at, at + 200))?.[1];
    if (name === undefined) continue;
    const start = i + 1;
    while (++i < lines.length && lines[i]!.trim() !== name);
    if (/(?:^|[\s;|&(])(?:ba|z|da)?sh(?:\s|$)/.test(lines[start - 1]!.slice(0, at))) documents.push(lines.slice(start, i).join("\n"));
  }
  return documents;
}

const VARIABLE = /\$(?:\{(\w+)\}|(\w+))/g;

/** The commands of a step with the values of its environment. One may come whole from a variable: `run: $PUBLISH`. */
function filledCommands(text: string, env: Readonly<Record<string, string>>): string[][] {
  const value = (word: string): string => (word.includes("$") ? word.replace(VARIABLE, (all, braced, bare) => env[(braced ?? bare) as string] ?? all) : word);
  return shellCommands(text).map((words) => {
    const known = words.map(value);
    return known[0] === words[0] ? known : [...known[0]!.trim().split(/\s+/), ...known.slice(1)];
  });
}

function textSends(text: string, env: Readonly<Record<string, string>>, depth: number): { sends: boolean; tests: boolean } {
  if (depth > MAX_DEPTH) return { sends: false, tests: false };
  const commands = filledCommands(text, env);
  // The address of a request may be in a variable this step sets: URL=http://localhost:3000.
  const here = LOCAL_IN_TEXT.test(text);
  const isRequest = (words: readonly string[]): boolean => /^(?:curl|wget)$/.test(nameOf(words[0]!));
  const sending = commands.filter((words) => words[0] !== "" && commandSends(words, depth) && !(here && isRequest(words) && !words.some((word) => /^https?:\/\/[\w-]+\./.test(word))));
  const sent = new Set(sending);
  const tests = commands.some((words) => words[0] !== "" && (sent.has(words) ? testsToo(words) : isTest(words)));
  // A request beside tests is taken for a part of them.
  const sends = sending.some((words) => !(tests && isRequest(words))) || shellDocuments(text).some((document) => textSends(document, env, depth + 1).sends);
  return { sends, tests };
}

/** A job with a longer step is never run: its script is over the size limit (MAX_DERIVED_BYTES in workflow.ts). */
const MAX_CHARS = 72 * 1024;

/** What a run step sends out: nothing, or something, alone or together with tests. `env` has the values the step sees. */
export function deliveryOf(run: string, env: Readonly<Record<string, string>>): "none" | "only" | "with-tests" {
  if (run.length > MAX_CHARS) return "none";
  const { sends, tests } = textSends(run, env, 0);
  return !sends ? "none" : tests ? "with-tests" : "only";
}

export const runsTests = (run: string, env: Readonly<Record<string, string>>): boolean => filledCommands(run, env).some(isTest);
/** Whether a step only moves files, talks to a service or installs tools: work around a deployment that checks nothing of the code. */
export const onlyCarries = (run: string, env: Readonly<Record<string, string>>): boolean =>
  filledCommands(run, env).every((words) => /^(?:echo|printf|true|:)$/.test(words[0]!) || (CARRIES.test(words[0]!) && !(words[0] === "git" && /^(?:diff|status|fsck)$/.test(gitVerb(words.slice(1))[0] ?? "")) && !(words[0] === "docker" && /^(?:build|buildx|run|compose)$/.test(words[1] ?? ""))) || isInstallCommand(words));

/** The branches and tags a step would have pushed, by the names certain from its words. */
export function pushedRefs(run: string): string[] {
  return shellCommands(run).flatMap((words) => {
    const [verb, ...rest] = words[0] === "git" ? gitVerb(words.slice(1)) : [];
    if (verb !== "push" || rest.some((word) => /^(?:-d|--delete|--mirror|--prune)$/.test(word))) return [];
    return withoutValued(rest, /^(?:-o|--push-option|--repo|--receive-pack)$/).slice(1).flatMap((ref) => {
      const name = refName(ref.replace(/^\+/, "").replace(/^[^:]+:/, ""));
      return /^[\w./-]+$/.test(name) && name !== "HEAD" ? [name] : [];
    });
  });
}
export const refName = (ref: string): string => ref.replace(/^refs\/(?:heads|tags)\//, "");

const SENDING_ACTION = /(?:^|[^a-z])(?:deploy|publish|releaser?|gh-pages|push|git-auto-commit|create-pull-request|wrangler-action|vercel-action|scp-action|ssh-action)(?:$|[^a-z])|^changesets\/action$/i;
const READING_ACTION = /(?:^|[^a-z])(?:get|latest|fetch|download(?:er)?|find|check|read|list|info|wait|notes?|version|setup|install|test|verify|validate|lint)(?:$|[^a-z])/i;
/**
 * Whether an action says in its own name that it publishes or deploys. One that only reads, as `get-latest-release`, does not.
 * `push` is its input of that name: docker/build-push-action sends the image only when that is set.
 */
export function actionSends(uses: string, push: string | undefined): boolean {
  const action = uses.split("@")[0]!;
  if (action.endsWith("/build-push-action")) return push !== undefined && !/^(?:false)?$/i.test(push.trim());
  return SENDING_ACTION.test(action) && !READING_ACTION.test(action.slice(action.indexOf("/") + 1));
}
