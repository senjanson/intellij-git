import * as fs from "fs";
import * as path from "path";

/**
 * Which Git commands take the repository's lock (repositoryLock) — IntelliJ's GitCommand locking
 * policy: GitImplBase.lock takes GitVcs.getCommandLock().writeLock() (a fair, reentrant lock) for
 * every command whose policy is WRITE, and runs READ commands (and READ_OPTIONAL_LOCKING ones
 * with GIT_OPTIONAL_LOCKS=0, as here) without it.
 */

/** GitCommand.java: the commands created with write(…). */
const WRITE = new Set([
  "add", "checkout", "sparse-checkout", "commit", "commit-tree", "cherry-pick", "init", "merge", "mv", "pull",
  "rebase", "reset", "restore", "revert", "rm", "stash", "submodule", "update-index", "update-ref", "hash-object", "hook",
]);

/**
 * Commands IntelliJ does not run (it applies patches, merges files and reads trees itself) that
 * change the working tree, the index or refs here.
 */
const WRITE_HERE = new Set(["apply", "merge-file", "read-tree", "clean", "switch", "am", "checkout-index"]);

/** The Git subcommand and its arguments after the global options (-c, -C, --no-pager, …). */
function subcommand(args: readonly string[]): { command: string; rest: readonly string[] } {
  let index = 0;
  while (index < args.length && args[index].startsWith("-")) index += args[index] === "-c" || args[index] === "-C" ? 2 : 1;
  return { command: args[index] ?? "", rest: args.slice(index + 1) };
}

export function gitCommandTakesLock(args: readonly string[]): boolean {
  const { command, rest } = subcommand(args);
  switch (command) {
    case "stash":
      // GitStashUtils.loadStashStack: STASH.readLockingCommand() for the list.
      return !["list", "show"].includes(rest[0] ?? "");
    case "remote":
      // GitImpl.remotePrune: REMOTE.writeLockingCommand().
      return rest[0] === "prune";
    case "apply":
      // Only checks and statistics leave everything as it is.
      return !rest.some((arg) => arg === "--check" || arg === "--stat" || arg === "--numstat" || arg === "--summary");
    case "merge-file":
      return !rest.some((arg) => arg === "-p" || arg === "--stdout");
    default:
      return WRITE.has(command) || WRITE_HERE.has(command);
  }
}

/** How a command holding the lock is named to an operation waiting for it ("Git stash"). */
export function gitCommandActivity(args: readonly string[]): string {
  const { command, rest } = subcommand(args);
  return `Git ${command}${command === "stash" && rest[0] && !rest[0].startsWith("-") ? ` ${rest[0]}` : ""}`;
}

/**
 * The directory a command runs in: `cwd`, then each `-C <path>` of the global options, relative to
 * the one before (git: "-C <path> … if multiple -C options are given, each subsequent non-absolute
 * -C <path> is interpreted relative to the preceding -C <path>"; an empty one changes nothing).
 */
export function gitCommandDirectory(args: readonly string[], cwd: string): string {
  let directory = cwd;
  for (let index = 0; index < args.length && args[index].startsWith("-"); index += args[index] === "-c" || args[index] === "-C" ? 2 : 1) {
    if (args[index] === "-C" && args[index + 1]) directory = path.resolve(directory, args[index + 1]);
  }
  return directory;
}

/**
 * The repository a directory belongs to: its nearest directory with a `.git` entry (a directory, or
 * the file of a linked worktree or submodule) — the root whose lock a command run there takes
 * (GitImplBase.lock locks the command's repository). The directory itself when there is none.
 */
export function repositoryRootOf(directory: string): string {
  for (let current = path.resolve(directory); ; current = path.dirname(current)) {
    if (fs.existsSync(path.join(current, ".git"))) return current;
    if (path.dirname(current) === current) return path.resolve(directory);
  }
}
