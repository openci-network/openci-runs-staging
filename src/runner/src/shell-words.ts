/** One command being read: its finished words, the word in progress, and whether that is inside double quotes. */
interface Frame {
  close: ")" | "\x60" | "";
  words: string[];
  word: string | null;
  quoted: boolean;
}

const KEYWORD = /^(?:then|do|else|elif|if|while|until|time|!|\{|\})$/;
const ASSIGNMENT = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/;

/**
 * The commands of a shell script as words without their quotes, also those inside $( ), ( ) and backticks. What is only text
 * (comments, quoted strings, here-documents) never starts a command. Keywords and variables in front of a command are dropped.
 * It reads the text once from start to end and does not run or expand anything.
 */
export function shellCommands(script: string): string[][] {
  const commands: string[][] = [];
  const frames: Frame[] = [{ close: "", words: [], word: null, quoted: false }];
  let documents: string[] = [];
  const endWord = (frame: Frame): void => {
    if (frame.word !== null && !(frame.words.length === 0 && (KEYWORD.test(frame.word) || ASSIGNMENT.test(frame.word)))) frame.words.push(frame.word);
    frame.word = null;
  };
  const endCommand = (frame: Frame): void => {
    endWord(frame);
    if (frame.words.length > 0) commands.push(frame.words);
    frame.words = [];
  };
  let i = 0;
  while (i < script.length) {
    const frame = frames.at(-1)!;
    const ch = script[i]!;
    const add = (text: string): void => void (frame.word = (frame.word ?? "") + text);
    if (ch === "\\") {
      if (script[i + 1] !== "\n") add(script[i + 1] ?? "");
      i += 2;
    } else if (script.startsWith("$((", i)) {
      const end = script.indexOf("))", i);
      add("$");
      i = end < 0 ? script.length : end + 2;
    } else if (script.startsWith("$" + "{", i)) {
      const close = script[i + 2] === "{" ? "}}" : "}";
      const end = script.indexOf(close, i);
      const next = end < 0 ? script.length : end + close.length;
      add(script.slice(i, next));
      i = next;
    } else if (script.startsWith("$(", i) || (ch === "\x60" && frame.close !== "\x60")) {
      add("$");
      frames.push({ close: ch === "$" ? ")" : "\x60", words: [], word: null, quoted: false });
      i += ch === "$" ? 2 : 1;
    } else if (ch === '"') {
      add("");
      frame.quoted = !frame.quoted;
      i++;
    } else if (ch === frame.close && !frame.quoted) {
      endCommand(frame);
      frames.pop();
      i++;
    } else if (frame.quoted) {
      add(ch);
      i++;
    } else if (ch === "'") {
      const end = script.indexOf("'", i + 1);
      add(script.slice(i + 1, end < 0 ? script.length : end));
      i = end < 0 ? script.length : end + 1;
    } else if (ch === "#" && frame.word === null) {
      const end = script.indexOf("\n", i);
      i = end < 0 ? script.length : end;
    } else if (script.startsWith("<<<", i)) {
      add("<<<");
      endWord(frame);
      i += 3;
    } else if (script.startsWith("<<", i)) {
      const [all, name] = /^<<-?[ \t]*([^\s;&|<>()]*)/.exec(script.slice(i, i + 200))!;
      documents.push(name!.replace(/["'\\]/g, ""));
      i += all.length;
    } else if (ch === "\n") {
      endCommand(frame);
      i++;
      for (const name of documents) {
        while (i < script.length) {
          const end = script.indexOf("\n", i);
          const line = script.slice(i, end < 0 ? script.length : end);
          i = end < 0 ? script.length : end + 1;
          if (line.trim() === name) break;
        }
      }
      documents = [];
    } else if (ch === "&" && (/[<>]$/.test(frame.word ?? "") || script[i + 1] === ">")) {
      add(ch);
      i++;
    } else if (";&|()".includes(ch)) {
      endCommand(frame);
      if (ch === "(") frames.push({ close: ")", words: [], word: null, quoted: false });
      i++;
    } else if (/\s/.test(ch)) {
      endWord(frame);
      i++;
    } else {
      add(ch);
      i++;
    }
  }
  while (frames.length > 0) endCommand(frames.pop()!);
  return commands;
}

const WRAPPER = /^(?:xargs|env|exec|nohup|timeout|nice|command)$/;

/** Strips the sudo and python -m prefixes installedPrograms understands, keeping its results unchanged. */
function toolWords(words: readonly string[]): readonly string[] {
  let result = words;
  if (result[0] === "sudo") result = result.slice(1 + result.slice(1).findIndex((word) => !/^-[EnHS]$/.test(word) && !ASSIGNMENT.test(word)));
  if (/^python3?$/.test(result[0] ?? "") && result[1] === "-m") result = result.slice(2);
  return result;
}

/** Options of an installer that take no value and do not name what is installed. */
const PLAIN_OPTION = /^(?:-[yqgUDE]|-qq|-yq|-qy|-yqq|--(?:yes|assume-yes|quiet|global|upgrade|user|locked|force|no-cache|no-cache-dir|no-install-recommends|break-system-packages|cask|frozen-lockfile|immutable|ignore-scripts|no-audit|no-fund|no-package-lock|prefer-offline|save-dev|legacy-peer-deps|require-hashes))$/;
/**
 * A package from a registry: a name, an npm scope, extras, and a plain version; or a Go module with its version. A name with a dot
 * is not taken for one: it may be a file of the repository, as in `pip install app-1.0.tar.gz`.
 */
const PACKAGE = /^(?:@[\w-]+\/)?\w[\w+-]*(?:\[[\w,-]+\])?(?:(?:@|[=~!]=|=)(?:latest|[\^~]?\d+(?:\.[\dx*]+)*))?$|^[\w-]+\.[\w.-]+(?:\/[\w.-]+)+@(?:latest|v\d+(?:\.\d+)*)$/;

/**
 * Whether one parsed command certainly only installs tools or dependencies. Every word has to be known: a path, a variable or an
 * unknown option may name the code of the repository itself, and installing that builds it.
 */
export function isInstallCommand(words: readonly string[]): boolean {
  const [tool, ...all] = toolWords(words);
  const rest = all.filter((word, i) => {
    const file = /^(?:-r|--requirement)$/.test(all[i - 1] ?? "") && /^[\w./-]+\.txt$/.test(word);
    return !PLAIN_OPTION.test(word) && !file && !(/^(?:-r|--requirement)$/.test(word) && /\.txt$/.test(all[i + 1] ?? ""));
  });
  const verb = `${tool} ${rest[0]}`;
  const packages = (from: number): boolean => rest.slice(from).every((word) => PACKAGE.test(word));
  if (INSTALLER.test(verb) || GLOBAL_INSTALLER.test(verb) || /^(?:npm ci|yarn (?:install|add)|apt(?:-get)? (?:update|upgrade)|cargo fetch)$/.test(verb)) return packages(1);
  if (tool === "go" && rest[0] === "mod" && rest[1] === "download") return packages(2);
  return tool === "rustup" && /^(?:toolchain install|component add|target add)$/.test(`${rest[0]} ${rest[1]}`) && packages(2);
}
const named = (word: string): string => word.slice(word.lastIndexOf("/") + 1);

/** The options of sudo that the stand-in in PRELUDE (workflow.ts) takes. It runs the command as the job itself, which is root. */
const SUDO_OPTION = /^(?:-[EnHS]+|--(?:preserve-env(?:=.*)?|non-interactive|set-home|stdin|(?:user|group)=root))$/;

const SUDO = /^(?:\/usr\/bin\/)?sudo$/;

/** Whether the script calls sudo in a way the stand-in cannot carry out: as another user, with another option, or by a path other than its own. */
export function needsRealSudo(script: string): boolean {
  const unknown = (args: readonly string[]): boolean => {
    let i = 0;
    while (i < args.length && (SUDO_OPTION.test(args[i]!) || /^(?:-[ug]|--(?:user|group))$/.test(args[i]!))) {
      if (!SUDO_OPTION.test(args[i]!) && args[++i] !== "root") return true;
      i++;
    }
    return args[i] !== "--" && args[i]?.startsWith("-") === true;
  };
  return shellCommands(script).some((words) => {
    const [command, ...rest] = words as [string, ...string[]];
    if (SUDO.test(command)) return unknown(rest);
    if (command.endsWith("/sudo")) return true;
    if (WRAPPER.test(command)) {
      if (command === "command" && /^-[vV]$/.test(rest[0] ?? "")) return false;
      const at = rest.findIndex((word) => !/^(?:-.*|\d+\w?|\{\})$/.test(word) && !ASSIGNMENT.test(word));
      return SUDO.test(rest[at] ?? "") ? unknown(rest.slice(at + 1)) : rest[at]?.endsWith("/sudo") === true;
    }
    const inner = /^(?:ba|da)?sh$/.test(named(command)) ? rest[rest.findIndex((word) => /^-[a-z]*c$/.test(word)) + 1] : undefined;
    return inner !== undefined && rest.some((word) => /^-[a-z]*c$/.test(word)) && needsRealSudo(inner);
  });
}

/** Installers that put the program of a package on PATH, and the word that makes them install. */
const INSTALLER = /^(?:apt-get|apt|dnf|microdnf|yum|brew|snap|choco|conda|mamba|pipx|pip3?|gem|cargo|go) install$|^apk add$/;
/** Installers that do so only with -g; without it they change the project. */
const GLOBAL_INSTALLER = /^(?:npm|pnpm|bun) (?:install|i|add)$/;
/** Options without a value. After any other option the next word may be its value, so it is not taken for a package. */
const BARE_OPTION = /^(?:-[yqgU]|-qq|-yq|-qy|-yqq|--(?:yes|assume-yes|quiet|global|upgrade|user|locked|force|no-cache|no-cache-dir|no-install-recommends|break-system-packages|cask))$|^--[\w-]+=/;

/** The programs a script certainly installs, by exact name. When it is not certain, the program is not in the list. */
export function installedPrograms(script: string): string[] {
  return shellCommands(script).flatMap((command) => {
    const [tool, ...rest] = toolWords(command);
    const at = rest.findIndex((word) => !BARE_OPTION.test(word));
    const verb = `${tool} ${rest[at]}`;
    if (!INSTALLER.test(verb) && !(GLOBAL_INSTALLER.test(verb) && rest.some((word) => word === "-g" || word === "--global"))) return [];
    const packages = rest.slice(at + 1).filter((word, i, all) => !/^-|[<>]/.test(word) && (i === 0 || BARE_OPTION.test(all[i - 1]!) || !/^-|[<>]$/.test(all[i - 1]!)));
    return packages.flatMap((word) => {
      const name = word.replace(/(?:@|==|=).*$/, "");
      if (tool === "go") return /^[\w-]+\.[\w.-]+\//.test(name) ? [named(name)] : [];
      if (name === "protobuf-compiler") return ["protoc"];
      return /^[\w.+-]+$/.test(name) && !name.startsWith(".") ? [name] : [];
    });
  });
}
