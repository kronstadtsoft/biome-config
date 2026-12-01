#!/usr/bin/env bun
// GENERATED — DO NOT EDIT HERE. Source: kronstadtsoft/rules · claude/hooks/block-hook-bypass.ts (rule set v3.0.0)
// Change the source there and run: bun run scripts/apply.ts --target <this repo>

// Refuses a Bash command that turns off the git hooks: `--no-verify`, `git commit -n`, a
// `core.hooksPath` setting and `HUSKY=0`.
//
// The hook reads the command as the shell does: words, quotes, `;`, `&&`, `|`, `$( )`, back
// quotes and here-documents. Then it checks each simple command:
//
// - git: its options exactly, and the commands that `rebase -x`, `submodule foreach` and
//   `bisect run` run. The value of a message option (`-m`, `--grep`, `--format`, …) is text, so a
//   commit message that names the flag passes.
// - a command that only reads or prints its arguments (`grep`, `echo`, `cat`, `gh`, …): nothing,
//   so a grep for the flag, a document and a pull request body pass.
// - `bash -c`, `eval`, and a shell fed by a here-document: the code they run.
// - any other command, for example `python3 -c` or a script: the text of its arguments and its
//   input, because it can pass them to git. A pipe into such a command gets the text of the
//   commands before it, and a `$( )` in an argument gets the text of its source.
//
// A command that the hook cannot read (an open quote, `case` inside `$( )`), and a line that runs
// a script file, get the text match. So the hook fails closed.

import { basename } from "node:path";

type PreToolUse = {
  tool_name?: string;
  tool_input?: { command?: string };
};

/**
 * A simple command. `feeds[k]` is the source of the `$( )` and back quotes in `words[k]`.
 * `piped`: its input comes from the command before it, through `|`.
 */
type Simple = { words: string[]; feeds: string[]; stdin: string[]; piped: boolean; inner: boolean };

class Unreadable extends Error {}

const MAX_DEPTH = 8;

const NO_VERIFY = "--no-verify";
const COMMIT_N = "git commit -n (short for --no-verify)";
const HOOKS_PATH = "core.hooksPath override";
const HUSKY = "HUSKY=0";

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

/** Words that run the next word as the command, and reserved words before a command. */
const PREFIXES = new Set([
  "sudo", "doas", "command", "builtin", "exec", "nohup", "time", "nice", "env", "timeout",
  "caffeinate", "stdbuf", "xargs", "if", "then", "else", "elif", "do", "while", "until", "!", "{",
]);

/** Commands that read, print or store their arguments, and never run them. */
const DATA_COMMANDS = new Set([
  "echo", "printf", "grep", "egrep", "fgrep", "rg", "ag", "ack", "cat", "head", "tail", "less",
  "more", "wc", "sort", "uniq", "cut", "tr", "jq", "yq", "gh", "ls", "cd", "pwd", "diff", "cmp",
  "tee", "touch", "mkdir", "rm", "rmdir", "cp", "mv", "ln", "chmod", "test", "[", "[[", "true",
  "false", ":", "pbcopy", "date", "basename", "dirname", "realpath", "readlink", "column", "fold",
  "nl", "file", "stat", "du", "df", "which", "type", "man", "open", "curl", "base64", "shasum",
  "sha256sum", "md5", "sleep", "exit", "return", "read", "unset", "shift", "wait", "}", "fi",
  "done",
]);

/** Commands whose arguments are variable assignments. */
const DECLARATIONS = new Set(["export", "declare", "typeset", "readonly", "local"]);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** git options that take the next word as their value, before the subcommand. */
const GIT_GLOBAL_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]);

/** Long git options whose value is text: a message, a search, a format or a name. */
const GIT_TEXT_OPTIONS = new Set([
  "--message", "--file", "--grep", "--author", "--committer", "--trailer", "--format", "--pretty",
  "--template",
]);

/**
 * Short git options that take a value, those whose value is text, and the options of git commit
 * whose optional value must be stuck to them (`-uno`, `-S<key>`).
 */
const GIT_SHORT_VALUE = { commit: "mFCct", other: "mFxSGe" };
const GIT_SHORT_TEXT = "mFSGe";
const COMMIT_STUCK = "uS";

/** Options of git config that take the next word as their value. */
const CONFIG_VALUE_OPTIONS = new Set(["-f", "--file", "--blob", "--type", "--default", "--comment"]);

/** `git config` words that change a setting. Without one, a key with no value is a read. */
const CONFIG_WRITES = new Set(["set", "unset", "--add", "--replace-all", "--unset", "--unset-all"]);

/** The text matches: for a command that the hook cannot read, and for an unknown command. */
const TEXT: { pattern: RegExp; what: string }[] = [
  { pattern: /--no-verify\b/, what: NO_VERIFY },
  { pattern: /\bgit\s+(?:-\S+\s+)*commit\b[^\n;&|]*\s-n\b/, what: COMMIT_N },
  { pattern: /core\.hooksPath\b/i, what: HOOKS_PATH },
  { pattern: /\bHUSKY\s*=\s*0\b/, what: HUSKY },
];

const inText = (text: string) => TEXT.find((t) => t.pattern.test(text))?.what ?? null;

/** `--no-verify` or an abbreviation that git accepts, but not `--no-verify-signatures`. */
const isNoVerify = (arg: string) => arg.length >= "--no-veri".length && "--no-verify".startsWith(arg);
const hasNoVerify = (text: string) => /--no-veri(?!fy-)/.test(text);

/**
 * Splits a command line into simple commands, as the shell does. With `nested`, it reads the body
 * of a `$( )` and stops at its closing parenthesis. Throws Unreadable.
 */
function parse(src: string, from: number, depth: number, nested: boolean): { cmds: Simple[]; end: number } {
  if (depth > MAX_DEPTH) throw new Unreadable("too deep");
  const out: Simple[] = [];
  let words: string[] = [];
  let feeds: string[] = [];
  let stdin: string[] = [];
  let word: string | null = null;
  let feed = "";
  let quoted = false;
  let piped = false;
  let redirect: "" | "file" | "heredoc" | "herestring" = "";
  let strip = false;
  const heredocs: { delim: string; strip: boolean; expand: boolean; into: string[] }[] = [];
  let parens = 0;
  let i = from;

  const endWord = () => {
    if (word === null) return;
    if (redirect === "heredoc") heredocs.push({ delim: word, strip, expand: !quoted, into: stdin });
    else if (redirect === "herestring") stdin.push(word);
    else if (redirect === "") {
      words.push(word);
      feeds.push(feed);
    }
    // The target of a file redirection is not an argument.
    redirect = "";
    word = null;
    feed = "";
    quoted = false;
  };
  const endCommand = () => {
    endWord();
    // A `case` pattern ends with `)`, which this parser takes for the end of a `$( )`.
    if (nested && words[0] === "case") throw new Unreadable("case in a substitution");
    if (words.length || stdin.length) {
      out.push({ words, feeds, stdin, piped, inner: false });
      piped = false;
    }
    words = [];
    feeds = [];
    stdin = [];
  };
  const add = (text: string) => {
    word = (word ?? "") + text;
  };
  const addInner = (cmds: Simple[]) => {
    for (const c of cmds) out.push({ ...c, inner: true });
  };

  // Reads a `$( )` or a back-quoted command that starts at `at` in `text`, as commands of its own.
  // Returns the index after it, or -1 when none starts there.
  const substitution = (text: string, at: number): number => {
    if (text[at] === "$" && text[at + 1] === "(") {
      const body = parse(text, at + 2, depth + 1, true);
      addInner(body.cmds);
      feed += `${text.slice(at + 2, body.end)}\n`;
      return body.end + 1;
    }
    if (text[at] === "`") {
      let end = at + 1;
      while (end < text.length && text[end] !== "`") end += text[end] === "\\" ? 2 : 1;
      if (end >= text.length) throw new Unreadable("open back quote");
      addInner(parse(text.slice(at + 1, end), 0, depth + 1, false).cmds);
      feed += `${text.slice(at + 1, end)}\n`;
      return end + 1;
    }
    return -1;
  };

  // The shell runs the `$( )` and back quotes of a here-document whose delimiter is not quoted.
  const expansions = (body: string) => {
    const kept = feed;
    for (let k = 0; k < body.length; ) {
      if (body[k] === "\\") {
        k += 2;
        continue;
      }
      const next = substitution(body, k);
      k = next === -1 ? k + 1 : next;
    }
    feed = kept;
  };

  while (i < src.length) {
    const c = src[i];

    if (c === "\n") {
      endCommand();
      i++;
      // Here-documents start on the line after their operator.
      for (const h of heredocs.splice(0)) {
        const lines: string[] = [];
        while (i < src.length) {
          let end = src.indexOf("\n", i);
          if (end === -1) end = src.length;
          const line = src.slice(i, end);
          i = end + 1;
          if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim) break;
          lines.push(line);
        }
        const body = lines.join("\n");
        h.into.push(body);
        if (h.expand) expansions(body);
      }
      continue;
    }
    if (c === " " || c === "\t") {
      endWord();
      i++;
      continue;
    }
    if (c === ")" && nested && parens === 0) {
      endCommand();
      return { cmds: out, end: i };
    }
    if (c === "|") {
      // `||` is a list, not a pipe. `|&` is a pipe.
      const or = src[i + 1] === "|";
      endCommand();
      piped = !or;
      i += or || src[i + 1] === "&" ? 2 : 1;
      continue;
    }
    if (c === "(") {
      // `a | (b)`: the subshell still reads the pipe.
      parens++;
      endCommand();
      i++;
      continue;
    }
    if (c === ";" || c === "&" || c === ")") {
      if (c === ")") parens = Math.max(0, parens - 1);
      endCommand();
      piped = false;
      i++;
      continue;
    }
    if (c === "<" || c === ">") {
      // A word of digits right before the operator is a file descriptor, not an argument.
      if (word !== null && /^\d+$/.test(word)) word = null;
      endWord();
      const op = /^(<<<|<<-|<<|<>|<&|>>|>&|>\||<|>)/.exec(src.slice(i, i + 3))?.[0] ?? c;
      i += op.length;
      redirect = op === "<<<" ? "herestring" : op.startsWith("<<") ? "heredoc" : "file";
      strip = op === "<<-";
      continue;
    }
    if (c === "#" && word === null) {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "\\") {
      if (src[i + 1] !== "\n") add(src[i + 1] ?? "");
      quoted = true;
      i += 2;
      continue;
    }
    if (c === "$" && (src[i + 1] === "'" || src[i + 1] === '"')) {
      i++;
      continue;
    }
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end === -1) throw new Unreadable("open quote");
      add(src.slice(i + 1, end));
      quoted = true;
      i = end + 1;
      continue;
    }
    if (c === '"') {
      add("");
      quoted = true;
      i++;
      for (;;) {
        if (i >= src.length) throw new Unreadable("open quote");
        const d = src[i];
        if (d === '"') break;
        const next = substitution(src, i);
        if (next !== -1) {
          add("$");
          i = next;
        } else if (d === "\\" && '"\\$`\n'.includes(src[i + 1] ?? "")) {
          add(src[i + 1]);
          i += 2;
        } else {
          add(d);
          i++;
        }
      }
      i++;
      continue;
    }
    const next = substitution(src, i);
    if (next !== -1) {
      add("$");
      i = next;
      continue;
    }
    add(c);
    i++;
  }
  if (nested) throw new Unreadable("open substitution");
  endCommand();
  return { cmds: out, end: i };
}

/** `HUSKY=0`, or an assignment that carries a bypass, such as `F=--no-verify`. */
function inAssignment(word: string): string | null {
  if (word === "HUSKY=0") return HUSKY;
  const value = word.slice(word.indexOf("=") + 1);
  if (/core\.hookspath/i.test(value)) return HOOKS_PATH;
  if (hasNoVerify(value)) return NO_VERIFY;
  return null;
}

/** The value of a git alias: a git command, or a shell command after `!`. */
function inAlias(value: string, depth: number): string | null {
  return value.startsWith("!") ? scan(value.slice(1), depth + 1) : inGit(value.trim().split(/\s+/), depth + 1);
}

/** A value of `git -c` or `--config-env`: `name=value`. */
function inSetting(setting: string, depth: number): string | null {
  const eq = setting.indexOf("=");
  const name = (eq === -1 ? setting : setting.slice(0, eq)).toLowerCase();
  if (name === "core.hookspath") return HOOKS_PATH;
  if (name.startsWith("alias.") && eq !== -1) return inAlias(setting.slice(eq + 1), depth);
  return hasNoVerify(setting) ? NO_VERIFY : null;
}

function inConfig(args: string[], depth: number): string | null {
  let key = -1;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (CONFIG_VALUE_OPTIONS.has(a)) k++;
    else if (!a.startsWith("-") && !CONFIG_WRITES.has(a) && a !== "get" && a !== "list") {
      key = k;
      break;
    }
  }
  if (key === -1) return null;
  const name = args[key].toLowerCase();
  const value = args[key + 1];
  const writes = value !== undefined || args.some((a) => CONFIG_WRITES.has(a));
  if (name === "core.hookspath" && writes) return HOOKS_PATH;
  if (name.startsWith("alias.") && value !== undefined) return inAlias(value, depth);
  return args.some(hasNoVerify) ? NO_VERIFY : null;
}

/** Checks git's arguments. `feeds` holds the source of the `$( )` in each argument. */
function inGit(args: string[], depth: number, feeds: string[] = []): string | null {
  // A `$( )` or back quote in an option of git may print a flag, so its source gets the text match.
  const fed = (k: number) => (feeds[k] ? inText(feeds[k]) : null);
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    const a = args[i];
    const setting = a === "-c" || a === "--config-env" ? args[i + 1] : a.startsWith("--config-env=") ? a.slice(13) : undefined;
    const hit = (setting === undefined ? null : inSetting(setting, depth)) ?? fed(i);
    if (hit) return hit;
    i += GIT_GLOBAL_VALUE.has(a) ? 2 : 1;
  }

  const sub = args[i] ?? "";
  const rest = args.slice(i + 1);
  const restFed = (k: number) => fed(i + 1 + k);
  if (sub === "grep") return null;
  if (sub === "config") return inConfig(rest, depth) ?? rest.map((_, k) => restFed(k)).find(Boolean) ?? null;

  // The commands that `git submodule foreach` and `git bisect run` run.
  const run = sub === "submodule" ? rest.indexOf("foreach") : sub === "bisect" && rest[0] === "run" ? 0 : -1;
  if (run !== -1) return scan(rest.slice(run + 1).join(" "), depth + 1);

  const shortValue = sub === "commit" ? GIT_SHORT_VALUE.commit : GIT_SHORT_VALUE.other;
  for (let k = 0; k < rest.length; k++) {
    const a = rest[k];
    if (a === "--") break;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq === -1 ? a : a.slice(0, eq);
      if (GIT_TEXT_OPTIONS.has(name)) {
        if (eq === -1) k++;
        continue;
      }
      if (name === "--exec") {
        const hit = scan(eq === -1 ? (rest[++k] ?? "") : a.slice(eq + 1), depth + 1);
        if (hit) return hit;
        continue;
      }
      if (isNoVerify(name) || hasNoVerify(a)) return NO_VERIFY;
      const hit = restFed(k);
      if (hit) return hit;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      // `-m"$(cat <<'EOF' …)"`: the value of a text option is a message, not a flag.
      const text = [...a.slice(1)].some((l) => GIT_SHORT_TEXT.includes(l) && shortValue.includes(l));
      const hit = text ? null : restFed(k);
      if (hit) return hit;
      for (let p = 1; p < a.length; p++) {
        const letter = a[p];
        if (sub === "commit" && letter === "n") return COMMIT_N;
        if (sub === "commit" && COMMIT_STUCK.includes(letter)) break;
        if (shortValue.includes(letter)) {
          const value = p + 1 < a.length ? a.slice(p + 1) : (rest[++k] ?? "");
          if (letter === "x") {
            const exec = scan(value, depth + 1);
            if (exec) return exec;
          } else if (!GIT_SHORT_TEXT.includes(letter) && hasNoVerify(value)) {
            return NO_VERIFY;
          }
          break;
        }
      }
      continue;
    }
    // A positional word: a ref, a path or a remote. A `$( )` in it may still print a flag.
    const hit = restFed(k);
    if (hit) return hit;
  }
  return null;
}

/** The index of the command word: after assignments, prefixes such as `sudo`, and their options. */
function commandIndex(w: string[]): number {
  let prefixed = false;
  for (let i = 0; i < w.length; i++) {
    if (PREFIXES.has(w[i])) prefixed = true;
    else if (!ASSIGNMENT.test(w[i]) && !(prefixed && /^-|^\d+[smhd]?$/.test(w[i]))) return i;
  }
  return w.length;
}

/** Whether the command can run the text that it reads from a pipe: any command but a data command. */
function runsInput(cmd: Simple): boolean {
  const i = commandIndex(cmd.words);
  return i < cmd.words.length && !DATA_COMMANDS.has(basename(cmd.words[i]));
}

function inCommand(cmd: Simple, depth: number): string | null {
  const w = cmd.words;
  const i = commandIndex(w);
  for (const a of w.slice(0, i)) {
    const hit = ASSIGNMENT.test(a) ? inAssignment(a) : null;
    if (hit) return hit;
  }
  if (i >= w.length) return null;

  const name = basename(w[i]);
  const args = w.slice(i + 1);

  if (name === "git") return inGit(args, depth, cmd.feeds.slice(i + 1));

  if (DECLARATIONS.has(name)) {
    for (const a of args) {
      const hit = ASSIGNMENT.test(a) ? inAssignment(a) : null;
      if (hit) return hit;
    }
    return null;
  }

  if (SHELLS.has(name)) {
    const flag = args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
    if (flag !== -1) {
      const script = args.slice(flag + 1).find((a) => !a.startsWith("-"));
      return script === undefined ? null : scan(script, depth + 1);
    }
    for (const text of cmd.stdin) {
      const hit = scan(text, depth + 1);
      if (hit) return hit;
    }
    return null;
  }

  if (name === "eval") return scan(args.join(" "), depth + 1);

  // `gh alias set --shell` and `gh extension` store and run commands.
  if (name === "gh" && (args[0] === "alias" || args[0] === "extension")) return inText(args.join("\n"));

  if (DATA_COMMANDS.has(name)) return null;

  // Any other command can pass its arguments or its input to git.
  return inText([...w.slice(i), ...cmd.feeds, ...cmd.stdin].join("\n"));
}

/** A shell that runs a script file, or `source`: the file may have been written in the same line. */
function runsFile(cmd: Simple): boolean {
  const i = commandIndex(cmd.words);
  const name = basename(cmd.words[i] ?? "");
  if (name === "source" || name === ".") return true;
  const args = cmd.words.slice(i + 1);
  return SHELLS.has(name) && !args.some((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a)) && args.some((a) => !a.startsWith("-"));
}

function scan(command: string, depth = 0): string | null {
  const cmds = parse(command, 0, depth, false).cmds;
  if (cmds.some(runsFile)) return inText(command);
  for (let k = 0; k < cmds.length; k++) {
    const hit = inCommand(cmds[k], depth);
    if (hit) return hit;
    if (!cmds[k].piped || !runsInput(cmds[k])) continue;
    // A shell or `xargs` at the end of a pipe runs what the commands before it print.
    for (let j = k - 1; j >= 0; j--) {
      if (cmds[j].inner) continue;
      const fed = inText([...cmds[j].words, ...cmds[j].stdin].join("\n"));
      if (fed) return fed;
      if (!cmds[j].piped) break;
    }
  }
  return null;
}

/** Returns what the command does to bypass the git hooks, or null. */
export function bypassIn(command: string): string | null {
  try {
    return scan(command);
  } catch (error) {
    if (!(error instanceof Unreadable)) throw error;
    return inText(command);
  }
}

if (import.meta.main) {
  const raw = await Bun.stdin.text();

  let payload: PreToolUse;
  try {
    payload = JSON.parse(raw) as PreToolUse;
  } catch {
    process.exit(0);
  }

  if (payload.tool_name !== "Bash") process.exit(0);

  const what = bypassIn(payload.tool_input?.command ?? "");
  if (!what) process.exit(0);

  console.error(
    [
      `Blocked: ${what} disables the git hooks.`,
      "",
      "The pre-push hook enforces two rules in .claude/rules/kfi-workflow.md:",
      "  · no direct push to main",
      "  · in client-work repos, every branch names its Linear ticket (alexandruadam/kfi-<n>-<slug>)",
      "",
      "If the push was rejected, fix the branch or the ticket, not the flag:",
      "  · client work, no ticket yet  → create one, then rename the branch to match",
      "  · client work, wrong name     → git branch -m alexandruadam/kfi-<n>-<slug>",
      "  · pushing to main             → open a pull request",
      "",
      "A genuine emergency is a decision, not a keystroke. Ask the administrator to run it,",
      "and record why in the QMS.",
    ].join("\n"),
  );

  process.exit(2);
}
