/**
 * The project's Version Control Console (VcsConsoleTabService): one console
 * for every root, holding the commands that are not silent.
 *
 * GitHandler: a command is silent unless its GitCommand has the WRITE locking
 * policy; GitImpl makes a few read commands visible with setSilent(false)
 * (push, fetch, branch/tag/worktree/remote/config changes, clone).
 * GitCommandOutputConsolePrinter prints "[<working dir>] <command line>"
 * after GitVcsConsoleWriter's "HH:mm:ss.SSS: " prefix, then the output lines
 * (stderr as error output). VcsConsoleTabService keeps the last 1000 lines.
 */
export interface VcsConsoleLine {
  text: string;
  /** ConsoleViewContentType.ERROR_OUTPUT (stderr). */
  error: boolean;
}

export interface VcsConsoleEntry {
  id: number;
  timestamp: number;
  /** Working directory of the command (an absolute repository root). */
  root: string;
  command: string;
  lines: VcsConsoleLine[];
  isError: boolean;
}

/** VcsConsoleTabService.MAX_PENDING_LINES */
const MAX_LINES = 1000;
/** GitVcsConsoleWriter.MAX_CONSOLE_OUTPUT_SIZE, in lines of one command. */
const MAX_LINES_PER_COMMAND = 200;

const WRITE_COMMANDS = new Set([
  "add", "am", "apply", "checkout", "sparse-checkout", "cherry-pick", "clean", "commit", "commit-tree",
  "init", "merge", "mv", "pull", "rebase", "reset", "restore", "revert", "rm", "stash", "submodule",
  "switch", "update-index", "update-ref", "hook",
]);
/** GitImpl: read commands logged with setSilent(false). */
const VISIBLE_READ_COMMANDS = new Set(["push", "fetch", "clone"]);

let entries: VcsConsoleEntry[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

/** The Git subcommand and its arguments after the global options (-c, -C, --git-dir=…). */
function splitCommand(args: string[]): { cwd?: string; command: string; rest: string[] } {
  let cwd: string | undefined;
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    if (args[i] === "-c") i += 2;
    else if (args[i] === "-C") {
      cwd = args[i + 1];
      i += 2;
    } else i += 1;
  }
  return { cwd, command: args[i] ?? "", rest: args.slice(i + 1) };
}

/** !GitHandler.isSilent() for the commands this extension runs. */
export function isConsoleCommand(args: string[]): boolean {
  const { command, rest } = splitCommand(args);
  const positional = rest.filter((arg) => !arg.startsWith("-"));
  const has = (...flags: string[]) => rest.some((arg) => flags.includes(arg) || flags.some((flag) => flag.startsWith("--") && arg.startsWith(`${flag}=`)));
  switch (command) {
    case "stash":
      // GitStashUtils loads and shows stashes silently.
      return !["list", "show"].includes(rest[0] ?? "");
    case "submodule":
      return rest[0] !== "status" && rest[0] !== "foreach";
    case "update-index":
      return !has("--refresh", "--really-refresh");
    case "branch":
      if (has("-d", "-D", "--delete", "-m", "-M", "--move", "-c", "-C", "--copy", "-u", "--set-upstream-to", "--unset-upstream", "-f", "--force")) return true;
      return positional.length > 0 && !has("-l", "--list", "-a", "--all", "-r", "--remotes", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--format", "--show-current", "-v", "-vv");
    case "tag":
      if (has("-d", "--delete", "-a", "--annotate", "-s", "-m", "-F", "-f", "--force")) return true;
      return positional.length > 0 && !has("-l", "--list", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--format", "-n");
    case "worktree":
      return ["add", "remove", "move", "lock", "unlock", "prune", "repair"].includes(rest[0] ?? "");
    case "remote":
      return ["add", "remove", "rm", "rename", "set-url", "set-head", "prune"].includes(rest[0] ?? "");
    case "config":
      // GitConfigUtil.setValue; reads (--get, --list, …) stay silent.
      return !has("--get", "--get-all", "--get-regexp", "--get-urlmatch", "-l", "--list", "--show-origin") && positional.length >= 2;
    default:
      return WRITE_COMMANDS.has(command) || VISIBLE_READ_COMMANDS.has(command);
  }
}

/** GitHandler.printableCommandLine: arguments with spaces are quoted. */
export function printableCommandLine(args: string[]): string {
  const quote = (arg: string) => (arg === "" || /[\s"']/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg);
  return ["git", ...args.map(quote)].join(" ");
}

/** GitImplBase.looksLikeProgress */
function looksLikeProgress(line: string): boolean {
  return /^(remote: )?(Counting objects|Compressing objects|Receiving objects|Resolving deltas|Writing objects|Enumerating objects|Total \d|Unpacking objects|Updating files|Checking out files).*\d+%/.test(line);
}

function toLines(text: string | undefined, error: boolean): VcsConsoleLine[] {
  return String(text ?? "")
    .split(/\r?\n|\r/)
    .filter((line) => line.trim() !== "" && !looksLikeProgress(line))
    .map((line) => ({ text: line.replace(/\x1e/g, "").replace(/\x1f/g, "\t"), error }));
}

function lineCount(entry: VcsConsoleEntry): number {
  return 1 + entry.lines.length;
}

export function recordVcsConsole(root: string, args: string[], stdout: string | undefined, stderr: string | undefined, failed: boolean): void {
  if (!isConsoleCommand(args)) return;
  const { cwd } = splitCommand(args);
  let lines = [...toLines(stdout, false), ...toLines(stderr, true)];
  if (lines.length > MAX_LINES_PER_COMMAND) {
    lines = [...lines.slice(0, MAX_LINES_PER_COMMAND - 1), { text: "...", error: false }];
  }
  entries.push({
    id: nextId++,
    timestamp: Date.now(),
    root: cwd ?? root,
    command: printableCommandLine(args),
    lines,
    isError: failed,
  });
  let total = entries.reduce((sum, entry) => sum + lineCount(entry), 0);
  while (entries.length > 1 && total > MAX_LINES) {
    total -= lineCount(entries.shift()!);
  }
  for (const listener of [...listeners]) listener();
}

export function vcsConsoleEntries(): VcsConsoleEntry[] {
  return entries.slice();
}

/** ConsoleView "Clear All" (VcsConsoleView resets the pending lines). */
export function clearVcsConsole(): void {
  entries = [];
  for (const listener of [...listeners]) listener();
}

export function onVcsConsoleChanged(listener: () => void): { dispose(): void } {
  listeners.add(listener);
  return { dispose: () => listeners.delete(listener) };
}
