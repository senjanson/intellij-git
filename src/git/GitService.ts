import { execFile } from "child_process";
import { promisify } from "util";
import * as path from "path";
import * as fs from "fs";
import * as crypto from "crypto";
import { resolveGitCommonDir, resolveGitDir } from "./GitPaths";
import { rewriteHistoryParents } from "./FileHistoryModel";
import { fetchTagsArgs, gitExecutable } from "./GitSettings";
import { recordVcsConsole } from "./VcsConsole";
import { gitCommandActivity, gitCommandDirectory, gitCommandTakesLock, repositoryRootOf } from "./gitLocking";
import { holdsRepositoryLock, withRepositoryLock, withoutRepositoryLocks } from "./repositoryLock";
import { withFreezingLocks } from "./freeze";
import { worktreeFs } from "./worktreeFs";
import { dropProblemText, dropStash, restoreFromStash, restoreProblemText, saveToStash, stashName, StashCleanError, type SavedStash, type StashDrop, type StashRestore } from "./savedStash";
import { worktreeEntryExists } from "./worktreeEntries";
import { badRevision, isOptionLike, nonOption, refCandidates, splitRevision } from "./refArgs";
import { byteString, fromByteString, patchBytes, renamePatchHeader, type PatchContent } from "./patchFiles";
import { assertFaithful, gitBlobId, LosslessContentError, verbatimPatch, type FaithfulBytes, type FaithfulPatch } from "./contentFidelity";
import {
  CommitInfo,
  BranchInfo,
  TagInfo,
  WorktreeInfo,
  FileChange,
  BlameInfo,
  LogFilter,
  FileStatus,
  RefTag,
  MergeConflictContext,
  ConflictSideStatus,
  type GitPullOptionFlag,
  type GitRebaseOptionFlag,
} from "../types";

const execFileAsync = promisify(execFile);

/** A hunk of a preview whose file changed before the hunk's turn came. */
const HUNK_CHANGED = "The file changed since this preview. Refresh and try again.";
/** LineStatusMarkers (D21b): the rollback's lines are not there any more. */
const ROLLBACK_CHANGED = "Nothing was rolled back: the changed lines were changed meanwhile.";

/** GitGpgConfigUtils.parseSecretKeys (gnupg doc/DETAILS): "sec" records that can sign, with their "uid". */
export function parseGpgSecretKeys(output: string): Array<{ id: string; description?: string }> {
  const keys: Array<{ id: string; description?: string }> = [];
  let last: { id: string; description?: string } | undefined;
  for (const line of output.split(/\r?\n/)) {
    const fields = line.split(":");
    if (fields[0] === "sec") {
      const id = fields[4];
      const capabilities = fields[11];
      last = id && capabilities && !capabilities.includes("D") && /s/i.test(capabilities) ? { id } : undefined;
      if (last) keys.push(last);
    }
    if (fields[0] === "uid") {
      if (fields[9] !== undefined && last) last.description = fields[9];
      last = undefined;
    }
  }
  return keys;
}

// Use ASCII control chars that are NOT null bytes (execFile rejects \x00)
// \x1e = Record Separator, \x1f = Unit Separator
const FIELD_SEP = "\x1f";
const RECORD_SEP = "\x1e";

/** LogFilter list values; tolerates single strings from older saved filters. */
function toFilterValues(value: string[] | string | undefined): string[] {
  if (value === undefined) return [];
  return (Array.isArray(value) ? value : [value]).filter((item) => item !== "");
}
/**
 * Git Log table/details format: the shared record fields plus committer name
 * and e-mail before the body (CommitPresentationUtil author/committer text).
 * Parse with `_parseLogRecord(record, true)`.
 */
const LOG_FORMAT_WITH_COMMITTER = `${RECORD_SEP}%H${FIELD_SEP}%h${FIELD_SEP}%s${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%aI${FIELD_SEP}%at${FIELD_SEP}%cI${FIELD_SEP}%ct${FIELD_SEP}%P${FIELD_SEP}%D${FIELD_SEP}%G?${FIELD_SEP}%GK${FIELD_SEP}%cn${FIELD_SEP}%ce${FIELD_SEP}%b`;

// Max buffer: 50MB for large repos
const MAX_BUFFER = 50 * 1024 * 1024;

// Console log buffer for Git Console tab
export interface ConsoleLogEntry {
  command: string;
  output: string;
  isError: boolean;
  timestamp: number;
}

const MAX_CONSOLE_ENTRIES = 200;

/** GitPullOption flags the Pull dialog sends (anything else in a message is dropped). */
const PULL_FLAGS = new Set<GitPullOptionFlag>(["--rebase", "--ff-only", "--no-ff", "--squash", "--no-commit", "--no-verify"]);
/** GitRebaseOption flags the Rebase dialog sends. */
const REBASE_FLAGS = new Set<GitRebaseOptionFlag>(["--rebase-merges", "--keep-empty", "--root", "--interactive", "--update-refs", "--autosquash"]);

// For commands whose error text is matched: a localized Git (e.g. zh_CN)
// would otherwise translate "fatal: path ... does not exist".
const UNTRANSLATED_MESSAGES = { LC_ALL: "C" };

/**
 * core.quotePath=false (as IntelliJ's GitHandler): non-ASCII paths such as
 * 中文.txt are printed as is, not as "\344\270\255..." in quotes. Passed through
 * GIT_CONFIG_* so that a configuration the user exported is kept.
 */
const UNQUOTED_PATHS_ENV = ((): Record<string, string> => {
  const count = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? "", 10);
  const index = Number.isFinite(count) && count > 0 ? count : 0;
  return {
    GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${index}`]: "core.quotePath",
    [`GIT_CONFIG_VALUE_${index}`]: "false",
  };
})();

/**
 * Paths come from selected files, not user-authored pathspecs: a literal
 * filename such as [draft].txt must never match other files. Per-path magic is
 * used instead of GIT_LITERAL_PATHSPECS because that variable is inherited by
 * hooks and by Git's own subprocesses (git stash -u cleans with ":/").
 */
export function literalPathspecs(paths: string[]): string[] {
  return paths.map((filePath) => `:(literal)${filePath}`);
}

/** GitMergeUtil.loadMergeData: the versions of a conflicted file (null = missing). */
export interface MergeRevisions {
  base: Buffer | null;
  yours: Buffer | null;
  theirs: Buffer | null;
  conflictType: "DEFAULT" | "ADDED_ADDED" | "MODIFIED_DELETED" | "DELETED_MODIFIED";
  /** A symlink or submodule version: no text merge, only Accept Yours / Theirs. */
  special: boolean;
  /** The operation and the unmerged index entries the versions were read from. */
  stamp: string;
}

/** GitMergeUtil.hasMergeConflictMarkers: all of Git's three markers occur. */
export function hasMergeConflictMarkers(content: Buffer): boolean {
  return ["<<<<<<<", "\n=======", "\n>>>>>>>"].every((marker) => content.includes(marker));
}

/**
 * A path as Git prints it outside -z: names with control characters, `"` or
 * `\` come quoted with C escapes (octal bytes for the rest).
 */
export function unquoteGitPath(value: string): string {
  if (value.length < 2 || !value.startsWith('"') || !value.endsWith('"')) return value;
  const bytes: number[] = [];
  const escapes: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
  const body = value.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    const char = String.fromCodePoint(body.codePointAt(i)!);
    if (char !== "\\") {
      bytes.push(...Buffer.from(char, "utf8"));
      i += char.length - 1;
      continue;
    }
    const next = body[++i] ?? "";
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(body.slice(i, i + 3), 8));
      i += 2;
    } else {
      bytes.push(escapes[next] ?? next.charCodeAt(0));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/** `git diff` of a file Git takes as binary (a NUL byte: UTF-16 text too) shows no lines. */
function isBinaryDiff(diff: string): boolean {
  return !/^@@ /m.test(diff) && /^Binary files .* differ$/m.test(diff);
}

function binaryDiffMessage(filePath: string): string {
  return `Git takes ${filePath} as binary (UTF-16 text, for example): its changes cannot be staged line by line here. ` +
    "Stage the whole file, or use the editor's change markers.";
}

/**
 * The Commit view's hunks of a one-file diff (commit-panel parseHunks), each as a patch: the file
 * header and the hunk. Works on any text, the bytes of Git's diff as a latin1 string included.
 */
export function diffHunkPatches(diffText: string): string[] {
  const patches: string[] = [];
  if (!diffText.trim()) return patches;
  const lines = diffText.split("\n");
  const header: string[] = [];
  let i = 0;
  while (i < lines.length && !lines[i].startsWith("@@")) header.push(lines[i++]);
  while (i < lines.length) {
    if (!lines[i].startsWith("@@")) {
      i++;
      continue;
    }
    const raw = [lines[i++]];
    while (i < lines.length && !lines[i].startsWith("@@")) {
      const line = lines[i];
      if (line === "" && i === lines.length - 1) {
        i++;
        break;
      }
      if (line.startsWith("diff --git")) break;
      raw.push(line);
      i++;
    }
    patches.push(`${header.join("\n")}\n${raw.join("\n")}\n`);
  }
  return patches;
}

/**
 * Appends rules to an ignore file as bytes: what it has stays byte for byte (its encoding, its
 * line separators); the new lines get its separator ("\r\n" when it uses that) and are UTF-8, as
 * Git compares the paths.
 */
function appendIgnoreLines(root: string, file: string, lines: string[]): void {
  let content = Buffer.alloc(0);
  try {
    content = fs.readFileSync(file);
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
  }
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const separator = content.length > 0 && content[content.length - 1] !== 0x0a ? eol : "";
  worktreeFs.writeFileSync(root, file, Buffer.concat([content, Buffer.from(separator + lines.map((line) => line + eol).join(""), "utf8")]));
}

/** `--name-only -z` names after a format that ends with the field separator. */
function nulSeparatedNames(section: string): string[] {
  return section.replace(/^\0?\n?/, "").split("\0").filter((name) => name.length > 0);
}

export interface CommitOptions {
  /** "Name <email>", as IntelliJ's Author field. */
  author?: string;
  signOff?: boolean;
  /** Changelist commits (GitCheckinEnvironment): only these paths' working tree content (`--only`). */
  only?: string[];
  /**
   * Partial changelists: these files are committed with this content (some of their changed lines
   * only), made by contentFidelity: every byte that was not selected is HEAD's.
   */
  partial?: Record<string, FaithfulBytes>;
  /**
   * Paths whose deletion is committed while their working tree file is not: the old path of a
   * staged rename that was created again as a new, unversioned file. It stays in the working
   * tree, unversioned, as `--only` leaves an uncommitted path.
   */
  remove?: string[];
  /** GitCommitOptions "Sign-off commit" is signOff; this is the GPG signature (`-S`, GpgSignCommitOption). */
  sign?: boolean;
}

export type InteractiveRebaseAction = "pick" | "reword" | "edit" | "squash" | "fixup" | "drop";

/** GitImpl.checkout parameters. */
export interface CheckoutOptions {
  /** `--force`: GitSmartOperationDialog's Force Checkout (the plugin's Discard keeps other changes). */
  force?: boolean;
  /** `--ignore-other-worktrees`: Worktree Conflict's Checkout Anyway. */
  ignoreOtherWorktrees?: boolean;
  /** `-b <newBranch>` (or `-B` with `reset`) starting at the reference. */
  newBranch?: string;
  /** withReset: `-B`, an existing branch of that name is moved to the reference. */
  reset?: boolean;
  /** `--track` / `--no-track` for the new branch. */
  track?: boolean;
  /** Detached at the reference (`<reference>^0`). */
  detach?: boolean;
}

/** A checkout that happened; `hookFailure` is the output of a post-checkout hook that failed. */
export interface CheckoutResult {
  hookFailure?: string;
}

/** Whether two paths are one directory (their real paths). */
function samePath(a: string, b: string): boolean {
  const real = (value: string): string => {
    try {
      return fs.realpathSync(value);
    } catch {
      return path.resolve(value);
    }
  };
  return real(a) === real(b);
}

/**
 * writeIndexContent found the index entry changed since the content was made from it (by another
 * Git process): nothing was written. `found`: the blob id the entry has now ("absent", "unmerged").
 */
export class IndexChangedError extends Error {
  constructor(readonly filePath: string, readonly found: string) {
    super(`The staged version of ${filePath} changed meanwhile: nothing was written`);
    this.name = "IndexChangedError";
  }
}

/**
 * Undo Commit found HEAD is not the commit it was asked to undo (a commit made since it was
 * chosen): nothing was changed (GitBundle git.undo.action.description).
 */
export class CommitNotLastError extends Error {
  constructor(readonly head: string) {
    super("The selected commit is not the last in the current branch");
    this.name = "CommitNotLastError";
  }
}

/** The branch to update is no longer checked out, or the repository is not ready for an update: nothing was changed. */
export class UpdateNotReadyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpdateNotReadyError";
  }
}

/**
 * Git's refusal when another process holds the index (lockfile.c unable_to_lock_message):
 * `index.lock` exists, nothing was changed.
 */
export class IndexLockedError extends Error {
  constructor(readonly lockPath: string) {
    super(`Unable to create '${lockPath}': File exists.\n\nAnother git process seems to be running in this repository, e.g.\nan editor opened by 'git commit'. Please make sure all processes\nare terminated then try again. If it still fails, a git process\nmay have crashed in this repository earlier:\nremove the file manually to continue.`);
    this.name = "IndexLockedError";
  }
}

/**
 * What the staging area of a partial commit's files is while it is not brought to the commit yet
 * (IndexNotSyncedError): `head`, the commit (full id); `entries`, each path's index entries as
 * `git ls-files -s` lists them ("" when it has none). syncIndexWithHead updates it only while both
 * are still so.
 */
export interface IndexSyncState {
  readonly head: string;
  /** By path (a Map: a file named "constructor" or "__proto__" is a path like any other). */
  readonly entries: ReadonlyMap<string, string>;
}

/**
 * syncIndexWithHead did not update the staging area: HEAD is no longer the commit (`headMoved`), or
 * the index entries of `changed` are not the ones they were (staged again since). Nothing was changed.
 */
export class StagingAreaChangedError extends Error {
  constructor(readonly headMoved: boolean, readonly changed: readonly string[], head: string) {
    super(headMoved
      ? `HEAD is no longer ${head.slice(0, 8)}`
      : `the staged version of ${changed.map((filePath) => `'${filePath}'`).join(", ")} changed since the commit`);
    this.name = "StagingAreaChangedError";
  }
}

/**
 * A commit made from a temporary index (partial changes) succeeded — HEAD is `hash` — but the
 * real index could not be brought to it afterwards: its entries of `paths` still have their
 * versions from before the commit (`state`, what "Update Staging Area" checks before it updates
 * them). Not a failed commit: the caller treats it as committed and warns.
 */
export class IndexNotSyncedError extends Error {
  constructor(readonly hash: string, readonly paths: readonly string[], readonly reason: string, readonly state: IndexSyncState) {
    super(`Committed ${hash || "the changes"}, but the staging area was not updated: ${reason.trim().replace(/[.\s]+$/, "")}`);
    this.name = "IndexNotSyncedError";
  }
}

export class GitService {
  private _consoleLog: ConsoleLogEntry[] = [];
  private static readonly _stashQueues = new Map<string, Promise<void>>();

  constructor(private readonly _workspaceRoot: string) {}

  /**
   * One operation of several steps on this repository (Git commands, writes of its files): all of
   * them holding its lock once, so no other operation of this extension (an Update between saving
   * and restoring the local changes) runs between two of them. Reentrant: a caller holding the lock
   * (a Commit view or Log action, GitPreservingProcess) does not wait for itself.
   */
  private _locked<T>(label: string, task: () => Promise<T>): Promise<T> {
    return withRepositoryLock(this._workspaceRoot, label, task);
  }

  /**
   * GitFreezingProcess: the operation holds the repository's lock and freezes its local changes
   * (freeze.ts) — GitCheckoutOperation, GitCheckoutNewBranchOperation, GitRebaseProcess,
   * GitAbortRebaseProcess, GitAbortOperationAction, GitUpdateProcess (pull, updating a branch).
   */
  private _freezing<T>(title: string, task: () => Promise<T>): Promise<T> {
    return withFreezingLocks([this._workspaceRoot], title, task);
  }

  get workspaceRoot(): string {
    return this._workspaceRoot;
  }

  get consoleLog(): ConsoleLogEntry[] {
    return this._consoleLog;
  }

  private _logToConsole(
    args: string[],
    output: string,
    isError: boolean,
  ): void {
    const readableOutput = output
      .replace(/\x1e/g, "\n")
      .replace(/\x1f/g, "\t");
    this._consoleLog.push({
      command: `git ${args.join(" ")}`,
      output: readableOutput.substring(0, 4096), // truncate large outputs
      isError,
      timestamp: Date.now(),
    });
    if (this._consoleLog.length > MAX_CONSOLE_ENTRIES) {
      this._consoleLog.shift();
    }
  }

  // ── Low-level ──

  /**
   * Runs Git. A command that changes the working tree, the index, the stash or refs (GitCommand's
   * WRITE locking policy, gitLocking) runs under the repository's lock (GitImplBase.lock): after
   * an operation that holds it — Update Project from saving the local changes to restoring them, a
   * stash pop — not in the middle of it.
   */
  async git(
    args: string[],
    cwd?: string,
    extraEnv?: Record<string, string | undefined>,
  ): Promise<string> {
    if (!gitCommandTakesLock(args)) return this._runGit(args, cwd, extraEnv);
    return withRepositoryLock(this._lockRootOf(args, cwd), gitCommandActivity(args), () => this._runGit(args, cwd, extraEnv));
  }

  /** The repository a command changes: the one of the directory it runs in (`-C <path>`, else `cwd`). */
  private _lockRootOf(args: readonly string[], cwd?: string): string {
    return repositoryRootOf(gitCommandDirectory(args, cwd || this._workspaceRoot));
  }

  private async _runGit(
    args: string[],
    cwd?: string,
    extraEnv?: Record<string, string | undefined>,
  ): Promise<string> {
    try {
      const { stdout, stderr } = await execFileAsync(gitExecutable(), args, {
        cwd: cwd || this._workspaceRoot,
        maxBuffer: MAX_BUFFER,
        // The extension host has no terminal: a sequencer step that wants an
        // editor (squash, rebase/cherry-pick --continue) would otherwise fail
        // with "Terminal is dumb, but EDITOR unset". ":" accepts Git's message.
        // GIT_OPTIONAL_LOCKS=0 (IntelliJ git.use.no.optional.locks): a status
        // query must not take index.lock, or it collides with the user's own
        // Git commands and its lock file looks like a working tree change.
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: ":", GIT_OPTIONAL_LOCKS: "0", ...UNQUOTED_PATHS_ENV, ...extraEnv },
      });
      this._logToConsole(args, stdout, false);
      recordVcsConsole(cwd || this._workspaceRoot, args, stdout, stderr, false);
      return stdout;
    } catch (error: any) {
      const output = [error?.stdout, error?.stderr]
        .filter((part): part is string => typeof part === "string" && !!part)
        .join("\n")
        .trim();
      this._logToConsole(args, output || error?.message || "Unknown error", true);
      recordVcsConsole(cwd || this._workspaceRoot, args, error?.stdout,
        typeof error?.stderr === "string" && error.stderr.trim() ? error.stderr : error?.message, true);
      // Git reports merge conflicts and hook output on stdout; execFile's
      // message only carries stderr, which left callers without the reason.
      const reason = [error?.stderr, error?.stdout]
        .filter((part): part is string => typeof part === "string" && !!part.trim())
        .map((part) => part.trim())
        .join("\n");
      // Output beyond maxBuffer is data, not a reason: keep Node's message
      // instead of putting megabytes of stdout into an error notification.
      if (reason && error?.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && error instanceof Error) error.message = reason;
      throw error;
    }
  }

  async gitAllowNonZero(
    args: string[],
    cwd?: string,
    extraEnv?: Record<string, string | undefined>,
  ): Promise<string> {
    try {
      return await this.git(args, cwd, extraEnv);
    } catch (error: any) {
      if (typeof error?.stdout === "string") {
        return error.stdout;
      }
      throw error;
    }
  }

  /**
   * `git` with its output as bytes: patches keep the files' own bytes (a Latin-1 file, CRLF
   * lines), which decoding them as UTF-8 would replace. Same environment, console and errors.
   */
  async gitBuffer(
    args: string[],
    cwd?: string,
    extraEnv?: Record<string, string | undefined>,
  ): Promise<Buffer> {
    if (!gitCommandTakesLock(args)) return this._runGitBuffer(args, cwd, extraEnv);
    return withRepositoryLock(this._lockRootOf(args, cwd), gitCommandActivity(args), () => this._runGitBuffer(args, cwd, extraEnv));
  }

  private async _runGitBuffer(
    args: string[],
    cwd?: string,
    extraEnv?: Record<string, string | undefined>,
  ): Promise<Buffer> {
    const text = (value: unknown) => (Buffer.isBuffer(value) ? value.toString("utf8") : typeof value === "string" ? value : undefined);
    try {
      const { stdout, stderr } = await execFileAsync(gitExecutable(), args, {
        cwd: cwd || this._workspaceRoot,
        maxBuffer: MAX_BUFFER,
        encoding: "buffer",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: ":", GIT_OPTIONAL_LOCKS: "0", ...UNQUOTED_PATHS_ENV, ...extraEnv },
      }) as unknown as { stdout: Buffer; stderr: Buffer };
      this._logToConsole(args, stdout.subarray(0, 4096).toString("utf8"), false);
      recordVcsConsole(cwd || this._workspaceRoot, args, text(stdout), text(stderr), false);
      return stdout;
    } catch (error: any) {
      const stdout = text(error?.stdout);
      const stderr = text(error?.stderr);
      const output = [stdout, stderr].filter((part): part is string => !!part).join("\n").trim();
      this._logToConsole(args, output || error?.message || "Unknown error", true);
      recordVcsConsole(cwd || this._workspaceRoot, args, stdout, stderr?.trim() ? stderr : error?.message, true);
      const reason = [stderr, stdout].filter((part): part is string => !!part?.trim()).map((part) => part.trim()).join("\n");
      if (reason && error?.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && error instanceof Error) error.message = reason;
      throw error;
    }
  }

  /** `gitBuffer` that returns the output of a command exiting with a non-zero status (diff --no-index). */
  async gitBufferAllowNonZero(
    args: string[],
    cwd?: string,
    extraEnv?: Record<string, string | undefined>,
  ): Promise<Buffer> {
    try {
      return await this.gitBuffer(args, cwd, extraEnv);
    } catch (error: any) {
      // Output cut at maxBuffer is not the command's output.
      if (Buffer.isBuffer(error?.stdout) && error?.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return error.stdout;
      throw error;
    }
  }

  /**
   * I5 (refArgs): `revision` as a positional argument Git cannot read as an option. A revision
   * that starts with "-" (a ref fetched from a remote can be named `--output=<file>`) becomes the
   * full name of the ref it starts with, found in Git's own order (ref_rev_parse_rules), followed
   * by the rest of the expression; Git resolves it to the same object. Naming no ref, it is a bad
   * revision. Every other revision is returned as it is.
   */
  async safeRev(revision: string): Promise<string> {
    if (!isOptionLike(revision)) return revision;
    const { ref, rest } = splitRevision(revision);
    const candidates = refCandidates(ref);
    // for-each-ref patterns are full names ("refs/…"), never options.
    const listed = new Set((await this.git(["for-each-ref", "--format=%(refname)", ...refCandidates(ref)])).split("\n"));
    const full = candidates.find((candidate) => listed.has(candidate));
    if (!full) throw badRevision(revision);
    return `${full}${rest}`;
  }

  /** safeRev of each revision. */
  async safeRevs(revisions: readonly string[]): Promise<string[]> {
    return Promise.all(revisions.map((revision) => this.safeRev(revision)));
  }

  // ── Log ──

  /**
   * `hashMatch` is the commit added to the first text-filtered page because
   * its hash matches; it is not part of Git's paging, so later pages must
   * skip one commit less.
   */
  async getLog(
    filter: LogFilter = {},
  ): Promise<{ commits: CommitInfo[]; hasMore: boolean; hashMatch?: string }> {
    const maxCount = filter.maxCount || 1000;
    // %b (body) placed LAST because it can contain any character including our separators
    // %G? = signature status (G=good, B=bad, U=unknown, N=no sig, E=expired)
    // %GK = signer key
    const format = LOG_FORMAT_WITH_COMMITTER;

    const args = [
      "log",
      `--format=${format}`,
      // Full ref names let _parseRefs tell local branches containing "/" from remotes.
      "--decorate=full",
      // PermanentGraph.Options.Default sorts by commit date ("By Commit Date").
      filter.sortOrder === "topo" ? "--topo-order" : "--date-order",
      `--max-count=${maxCount + 1}`,
    ];

    if (filter.skip && filter.skip > 0) {
      args.push(`--skip=${filter.skip}`);
    }
    if (filter.firstParent) args.push("--first-parent");
    if (filter.noMerges) args.push("--no-merges");

    // IntelliJ GitLogUtil.LOG_ALL: HEAD + branches + remotes + tags. `--all`
    // would also pull refs/stash (and its index/untracked commits) into the log.
    let usesHead = false;
    const branches = toFilterValues(filter.branch);
    if (branches.length > 0) {
      // I5: a ref fetched from a remote can be named like an option (`--output=<file>`).
      args.push(...(await this.safeRevs(branches)));
    } else {
      usesHead = true;
      args.push("HEAD", "--branches", "--remotes", "--tags");
    }

    for (const author of await this._resolveAuthorPatterns(filter)) {
      args.push(`--author=${author}`);
    }
    if (filter.text) {
      if (filter.textRegex) {
        args.push(`--grep=${filter.text}`, "--extended-regexp");
      } else {
        args.push(`--grep=${filter.text}`, "--fixed-strings");
      }
      if (!filter.textCaseSensitive) {
        args.push("--regexp-ignore-case");
      }
    }
    if (filter.dateFrom) {
      args.push(`--after=${filter.dateFrom}`);
    }
    if (filter.dateTo) {
      args.push(`--before=${filter.dateTo}`);
    }
    if (filter.paths && filter.paths.length > 0) {
      args.push("--", ...literalPathspecs(filter.paths));
    } else {
      // Always add -- to disambiguate revisions from file paths.
      // This is needed when branch/directory names overlap (e.g. a dir named "claude"
      // makes git think "claude/branch-name" is a path instead of a revision).
      args.push("--");
    }

    let output: string;
    try {
      output = await this.git(args);
    } catch (error) {
      // An unborn HEAD (no commits yet) is not a valid revision.
      if (!usesHead) throw error;
      output = await this.git(args.filter((arg) => arg !== "HEAD"));
    }
    const records = output.split(RECORD_SEP).filter((r) => r.trim());

    const commits: CommitInfo[] = [];
    for (const record of records) {
      const commit = this._parseLogRecord(record, true);
      if (commit) {
        commits.push(commit);
      }
    }

    const hasMore = commits.length > maxCount;
    if (hasMore) {
      commits.pop();
    }

    // IntelliJ's "Text or hash" filter also matches a commit by its hash.
    if (filter.text && !filter.skip) {
      const byHash = await this._findCommitByHashText(filter, format);
      if (byHash && !commits.some((commit) => commit.hash === byHash.hash)) {
        const index = commits.findIndex(
          (commit) => commit.commitTimestamp < byHash.commitTimestamp,
        );
        commits.splice(index < 0 ? commits.length : index, 0, byHash);
        return { commits, hasMore, hashMatch: byHash.hash };
      }
    }

    return { commits, hasMore };
  }

  /**
   * VcsLogUserFilter values as `--author` patterns (several are ORed by Git).
   * "me" is the configured user (VcsLogFilterObject.ME). Values are literal:
   * escaped for the pattern syntax the text filter puts Git in.
   */
  private async _resolveAuthorPatterns(filter: LogFilter): Promise<string[]> {
    const authors = toFilterValues(filter.author);
    if (authors.length === 0) return [];
    const result: string[] = [];
    for (const author of authors) {
      if (author === "me") {
        const name = (await this.gitAllowNonZero(["config", "--get", "user.name"])).trim();
        const email = (await this.gitAllowNonZero(["config", "--get", "user.email"])).trim();
        if (name) result.push(name);
        if (email) result.push(email);
        continue;
      }
      result.push(author);
    }
    if (filter.text && !filter.textRegex) return result; // --fixed-strings applies to --author too
    const special = filter.text && filter.textRegex ? /[.[\]*^$\\+?(){}|]/g : /[.[\]*^$\\]/g;
    return result.map((value) => value.replace(special, "\\$&"));
  }

  private async _findCommitByHashText(
    filter: LogFilter,
    format: string,
  ): Promise<CommitInfo | undefined> {
    const text = filter.text?.trim() ?? "";
    // VcsLogUtil.GIT_HASH_PREFIX_REGEX: SHA-1 and SHA-256 prefixes.
    if (!/^[0-9a-f]{4,64}$/i.test(text)) return undefined;
    const resolved = (
      await this.gitAllowNonZero(["rev-parse", "--verify", "--quiet", `${text}^{commit}`])
    ).trim();
    if (!resolved.toLowerCase().startsWith(text.toLowerCase())) return undefined;
    const branches = toFilterValues(filter.branch);
    if (branches.length > 0) {
      let reachable = false;
      for (const branch of branches) {
        try {
          await this.git(["merge-base", "--is-ancestor", "--", resolved, branch]);
          reachable = true;
          break;
        } catch {
          // not on this branch
        }
      }
      if (!reachable) return undefined;
    }
    // --no-walk shows only this commit while still applying the other filters.
    const args = ["log", "--no-walk", "--decorate=full", `--format=${format}`, resolved];
    if (filter.noMerges) args.push("--no-merges");
    for (const author of await this._resolveAuthorPatterns(filter)) args.push(`--author=${author}`);
    if (filter.dateFrom) args.push(`--after=${filter.dateFrom}`);
    if (filter.dateTo) args.push(`--before=${filter.dateTo}`);
    args.push("--", ...literalPathspecs(filter.paths ?? []));
    const record = (await this.git(args)).split(RECORD_SEP).find((r) => r.trim());
    return record ? this._parseLogRecord(record, true) ?? undefined : undefined;
  }

  private _parseLogRecord(record: string, withCommitter = false): CommitInfo | null {
    const parts = record.split(FIELD_SEP);
    // First 13 fields are fixed (15 with committer); everything after is body (%b) which may contain FIELD_SEP
    if (withCommitter && parts.length < 16) return null;
    if (parts.length < 14) {
      // Fallback for older format without GPG fields
      if (parts.length >= 12) {
        return this._parseLogRecordLegacy(parts);
      }
      return null;
    }

    const hash = parts[0].trim();
    if (!hash || hash.length < 40) {
      return null;
    }

    const refs = this._parseRefs(parts[10] || "");
    const sigChar = (parts[11] || "").trim();
    const sigKey = (parts[12] || "").trim();
    // Body is everything after the fixed fields, re-joined in case it contained FIELD_SEP
    const bodyStart = withCommitter ? 15 : 13;
    const body = parts.slice(bodyStart).join(FIELD_SEP);

    let signatureStatus: "good" | "bad" | "unknown" | "none" = "none";
    if (sigChar === "G") signatureStatus = "good";
    else if (sigChar === "B") signatureStatus = "bad";
    else if (
      sigChar === "U" ||
      sigChar === "E" ||
      sigChar === "X" ||
      sigChar === "Y" ||
      sigChar === "R"
    )
      signatureStatus = "unknown";

    return {
      hash,
      // VcsLogUtil.SHORT_HASH_LENGTH: 8 characters, not git's abbreviation.
      shortHash: hash.substring(0, 8),
      subject: parts[2],
      body,
      authorName: parts[3],
      authorEmail: parts[4],
      authorDate: parts[5],
      authorTimestamp: parseInt(parts[6], 10),
      commitDate: parts[7],
      commitTimestamp: parseInt(parts[8], 10),
      parents: parts[9].trim() ? parts[9].trim().split(" ") : [],
      refs,
      signatureStatus,
      signatureKey: sigKey || undefined,
      ...(withCommitter ? { committerName: parts[13], committerEmail: parts[14] } : {}),
    };
  }

  private _parseLogRecordLegacy(parts: string[]): CommitInfo | null {
    const hash = parts[0].trim();
    if (!hash || hash.length < 40) {
      return null;
    }

    const refs = this._parseRefs(parts[10] || "");
    const body = parts.slice(11).join(FIELD_SEP);

    return {
      hash,
      // VcsLogUtil.SHORT_HASH_LENGTH: 8 characters, not git's abbreviation.
      shortHash: hash.substring(0, 8),
      subject: parts[2],
      body,
      authorName: parts[3],
      authorEmail: parts[4],
      authorDate: parts[5],
      authorTimestamp: parseInt(parts[6], 10),
      commitDate: parts[7],
      commitTimestamp: parseInt(parts[8], 10),
      parents: parts[9].trim() ? parts[9].trim().split(" ") : [],
      refs,
    };
  }

  /**
   * Parses `%D`. With `--decorate=full` the ref namespace decides the type
   * (IntelliJ GitRefManager): refs/heads, refs/remotes, refs/tags; stash,
   * bisect, notes and remote HEAD symrefs are not log labels. Short names
   * (callers without `--decorate=full`) fall back to a name heuristic.
   */
  private _parseRefs(refStr: string): RefTag[] {
    if (!refStr.trim()) {
      return [];
    }
    const tags: RefTag[] = [];
    const addRef = (ref: string) => {
      if (ref.startsWith("refs/heads/")) {
        tags.push({ name: ref.slice("refs/heads/".length), type: "local" });
      } else if (ref.startsWith("refs/remotes/")) {
        const name = ref.slice("refs/remotes/".length);
        if (name.endsWith("/HEAD")) return;
        tags.push({ name, type: "remote", remote: name.slice(0, name.indexOf("/")) });
      } else if (ref.startsWith("refs/tags/")) {
        tags.push({ name: ref.slice("refs/tags/".length), type: "tag" });
      } else if (ref.startsWith("refs/")) {
        return;
      } else if (ref.includes("/")) {
        const slashIdx = ref.indexOf("/");
        tags.push({ name: ref, type: "remote", remote: ref.substring(0, slashIdx) });
      } else {
        tags.push({ name: ref, type: "local" });
      }
    };

    for (const part of refStr.split(",")) {
      const ref = part.trim();
      if (!ref) {
        continue;
      }

      if (ref.startsWith("HEAD -> ")) {
        tags.push({ name: "HEAD", type: "head" });
        const target = ref.slice("HEAD -> ".length);
        if (target.startsWith("refs/") || !target.includes("/")) addRef(target);
        else tags.push({ name: target, type: "local" });
      } else if (ref === "HEAD") {
        tags.push({ name: "HEAD", type: "head" });
      } else if (ref.startsWith("tag: ")) {
        const tag = ref.slice("tag: ".length);
        tags.push({ name: tag.startsWith("refs/tags/") ? tag.slice("refs/tags/".length) : tag, type: "tag" });
      } else {
        addRef(ref);
      }
    }
    return tags;
  }

  // ── Commit Detail ──

  async getCommitFiles(hash: string): Promise<FileChange[]> {
    const output = await this.git([
      "diff-tree",
      "--root",
      "--no-commit-id",
      "-r",
      "--name-status",
      "-z",
      "-M",
      "--diff-merges=first-parent",
      await this.safeRev(hash),
      "--",
    ]);
    return this._parseNameStatus(output, false);
  }

  async getCommitDiff(hash: string, filePath?: string): Promise<string> {
    return this.git([
      "diff-tree", "--root", "--no-commit-id", "-r", "-p", "-M",
      "--diff-merges=first-parent", await this.safeRev(hash), "--", ...literalPathspecs(filePath ? [filePath] : []),
    ]);
  }

  async getFileAtRevision(hash: string, filePath: string): Promise<string> {
    return this.git(["show", `${await this.safeRev(hash)}:${filePath}`], undefined, UNTRANSLATED_MESSAGES);
  }

  /**
   * GitIndexUtil.write + updateIndex: the staged content of a file becomes `content`
   * (hash-object -w, update-index --cacheinfo with the entry's mode; a new entry is 100644).
   * `content` keeps every byte that was not edited (contentFidelity) and is written exactly so
   * (_writeBlob). `expected`: the blob id the entry must still have ("absent": no entry), else
   * nothing is written — the index changed since the content was made from it.
   */
  async writeIndexContent(filePath: string, content: FaithfulBytes, expected: string): Promise<string> {
    assertFaithful(content, `Staging ${filePath}`);
    // The check and the write in one hold of Git's own index lock (_withIndexLock), not only the
    // extension's: content made from an index entry that another Git process changed meanwhile is
    // never written over it, and no Git process changes it between the check and the write.
    // Returns the blob written: the version the caller knows the entry has now (never read again).
    return this._withIndexLock("Staging Files", async (env) => {
      const blob = await this._writeBlob(filePath, content);
      const staged = (await this.git(["ls-files", "-s", "--", ...literalPathspecs([filePath])], undefined, env)).trim();
      const entries = staged ? staged.split("\n") : [];
      const entry = entries.length === 1 ? /^\d{6} ([0-9a-f]{40,64}) 0\t/.exec(entries[0]) : null;
      const current = entries.length === 0 ? "absent" : entry ? entry[1] : "unmerged";
      if (current !== expected) throw new IndexChangedError(filePath, current);
      const mode = staged.split(" ")[0] || "100644";
      await this.git(["update-index", "--add", "--cacheinfo", `${mode},${blob},${filePath}`], undefined, env);
      return blob;
    });
  }

  /**
   * Writes the bytes as a blob for `filePath` (hash-object -w --path: Git's attributes apply, as when
   * the file is added) and returns its id — only when the blob holds exactly these bytes: a clean
   * filter, an end-of-line conversion or a working-tree-encoding that would change them (bytes that
   * were not edited among them) refuses the write. Called holding the repository's lock.
   */
  private async _writeBlob(filePath: string, content: FaithfulBytes): Promise<string> {
    assertFaithful(content, `Writing ${filePath}`);
    const root = this._workspaceRoot;
    const blobFile = path.join(resolveGitDir(root), `intellij-git-blob-${crypto.randomBytes(8).toString("hex")}`);
    try {
      worktreeFs.writeFileSync(root, blobFile, content);
      const blob = (await this.git(["hash-object", "-w", `--path=${filePath}`, blobFile])).trim();
      if (blob !== gitBlobId(content, blob.length === 64 ? "sha256" : "sha1")) {
        throw new LosslessContentError(`Git's attributes for ${filePath} (a filter, an end-of-line conversion or a working-tree-encoding) would change its bytes`);
      }
      return blob;
    } finally {
      worktreeFs.rmSync(root, blobFile, { force: true });
    }
  }

  /**
   * The patch HEAD → `contents` of these files (IdeaTextPatchBuilder of partial changes: only the
   * lines of some changelists): `git diff --cached --binary` of a temporary index holding HEAD and
   * the files' given content — Git's own bytes, as createLocalPatch has them.
   */
  async partialPatch(contents: Record<string, FaithfulBytes>, options: { reverse?: boolean; basePath?: string } = {}): Promise<Buffer> {
    const paths = Object.keys(contents);
    if (paths.length === 0) return Buffer.alloc(0);
    for (const [filePath, content] of Object.entries(contents)) assertFaithful(content, `A patch of ${filePath}`);
    const base = this._patchBaseArgs(options.basePath);
    // The temporary index and the blobs are written into the Git directory: holding the lock (RA I2).
    return this._locked("Create patch", () => this._withTemporaryIndex(async (env) => {
      const hasHead = (await this.gitAllowNonZero(["rev-parse", "--verify", "--quiet", "HEAD"])).trim() !== "";
      await this.git(hasHead ? ["read-tree", "HEAD"] : ["read-tree", "--empty"], undefined, env);
      for (const [filePath, content] of Object.entries(contents)) {
        const blob = await this._writeBlob(filePath, content);
        const staged = (await this.git(["ls-files", "-s", "--", ...literalPathspecs([filePath])], undefined, env)).trim();
        const mode = staged.split(" ")[0] || "100644";
        await this.git(["update-index", "--add", "--cacheinfo", `${mode},${blob},${filePath}`], undefined, env);
      }
      return this.gitBuffer(["diff", "--cached", "--binary", ...(options.reverse ? ["-R"] : []), ...base.args, "--", ...literalPathspecs(paths)], undefined, env);
    }));
  }

  /**
   * The working file gets `content` (a partial Rollback or Shelve: the other changelists' lines
   * kept), only while it still has the bytes `expected` it was made from; written next to it and
   * renamed over it, with its mode (a symbolic link is never written through).
   */
  async writeWorktreeFile(filePath: string, content: FaithfulBytes, expected: Uint8Array): Promise<void> {
    assertFaithful(content, `Writing ${filePath}`);
    // A change of the working tree: the check and the write in one hold of the lock (RA I2), the
    // write through worktreeFs.
    return this._locked("Rollback", async () => {
      const root = this._workspaceRoot;
      const target = await this._worktreePath(filePath);
      const stat = await fs.promises.lstat(target);
      if (!stat.isFile()) throw new Error(`${filePath} is not a regular file`);
      if (!(await fs.promises.readFile(target)).equals(Buffer.from(expected))) throw new Error(`${filePath} changed meanwhile: nothing was written`);
      const temporary = path.join(path.dirname(target), `.${path.basename(target)}.intellij-git-${crypto.randomBytes(6).toString("hex")}`);
      try {
        await worktreeFs.writeFile(root, temporary, content, { mode: stat.mode & 0o7777, flag: "wx" });
        await worktreeFs.rename(root, temporary, target);
      } catch (error) {
        await worktreeFs.rm(root, temporary, { force: true }).catch(() => undefined);
        throw error;
      }
    });
  }

  /**
   * A blob of Git (`:path` the index's stage 0, `HEAD:path`, `<rev>:path`): its id and its bytes as
   * stored (no filters); undefined when there is none.
   */
  async getBlob(spec: string): Promise<{ oid: string; bytes: Buffer } | undefined> {
    // I5 (D22-C): no `--end-of-options` (rev-parse has it only since Git 2.30); a ref that starts
    // with "-" is named by its full name, one that names nothing has no blob.
    let revision: string;
    try {
      revision = await this.safeRev(spec);
    } catch {
      return undefined;
    }
    let oid: string;
    try {
      oid = (await this.git(["rev-parse", "--verify", "--quiet", revision])).trim();
    } catch (error: any) {
      // Not there: `--verify --quiet` exits 1 and says nothing. Any other failure is passed on.
      if (error?.code === 1 && !String(error?.stderr ?? "").trim()) return undefined;
      throw error;
    }
    if (!/^[0-9a-f]{40,64}$/.test(oid)) return undefined;
    return { oid, bytes: await this._readBlob(oid) };
  }

  /**
   * The bytes of `spec` (`:path`, `:N:path`, `<rev>:path`) as `git show` gives them, to be decoded
   * with the file's encoding (GitFileContentProvider). Missing paths fail as getFileAtRevision does.
   */
  async getFileBytes(spec: string): Promise<Buffer> {
    return this.gitBuffer(["show", await this.safeRev(spec)], undefined, UNTRANSLATED_MESSAGES);
  }

  /** Stage 0 is the normal index entry; 1–3 are base / ours / theirs of a conflict. */
  async getFileFromIndex(filePath: string, stage: 0 | 1 | 2 | 3 = 0): Promise<string> {
    return this.git(["show", stage ? `:${stage}:${filePath}` : `:${filePath}`], undefined, UNTRANSLATED_MESSAGES);
  }

  /**
   * GitIndexUtil.loadSubmoduleHashAt: the commit a submodule (gitlink) records
   * at `ref`, or in the index for "__index__"; empty when it records none.
   */
  async getGitlinkHash(ref: string, filePath: string): Promise<string> {
    const output = ref === "__index__"
      ? await this.git(["ls-files", "-s", "--", ...literalPathspecs([filePath])])
      : await this.git(["ls-tree", await this.safeRev(ref), "--", ...literalPathspecs([filePath])]);
    return /^160000 (?:commit )?([0-9a-f]{40,64})/m.exec(output)?.[1] ?? "";
  }

  async getCompareFiles(
    branch1: string,
    branch2: string,
  ): Promise<FileChange[]> {
    const output = await this.git([
      "diff",
      "--name-status",
      "-z",
      "-M",
      ...(await this.safeRevs([branch1, branch2])),
      "--",
    ]);
    return this._parseNameStatus(output, false);
  }

  // ── Branches ──

  async getBranches(): Promise<{
    branches: BranchInfo[];
    tags: TagInfo[];
    current: string;
  }> {
    const format =
      `%(refname:short)${FIELD_SEP}%(objectname:short)${FIELD_SEP}%(subject)${FIELD_SEP}%(upstream:short)${FIELD_SEP}%(upstream:track)`;

    const [refOutput, currentOutput, remoteOutput, tagOutput] =
      await Promise.all([
        this.git(["for-each-ref", `--format=${format}`, "refs/heads/"]).catch(
          () => "",
        ),
        this.git(["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => ""),
        this.git([
          "for-each-ref",
          `--format=%(refname:short)${FIELD_SEP}%(objectname:short)`,
          "refs/remotes/",
        ]).catch(() => ""),
        this.git([
          "for-each-ref",
          `--format=%(refname:short)${FIELD_SEP}%(objectname)`,
          "refs/tags/",
        ]).catch(() => ""),
      ]);

    // A fresh repository (no commits yet) is on its unborn branch, which
    // IntelliJ shows as the current branch (GitRepositoryReader: HEAD -> ref).
    const unborn = currentOutput.trim() ? undefined : await this._unbornBranch();
    const current = currentOutput.trim() || unborn || "";
    const branches: BranchInfo[] = [];
    if (unborn) {
      branches.push({ name: unborn, current: true, ahead: 0, behind: 0, lastCommitHash: "" });
    }

    // Local branches
    for (const line of refOutput.split("\n").filter(Boolean)) {
      const [name, hash, subject, upstream, track] = line.split(FIELD_SEP);
      let ahead = 0,
        behind = 0;
      if (track) {
        const aheadMatch = track.match(/ahead (\d+)/);
        const behindMatch = track.match(/behind (\d+)/);
        if (aheadMatch) {
          ahead = parseInt(aheadMatch[1], 10);
        }
        if (behindMatch) {
          behind = parseInt(behindMatch[1], 10);
        }
      }
      branches.push({
        name,
        current: name === current,
        upstream: upstream || undefined,
        ahead,
        behind,
        lastCommitHash: hash,
        lastCommitMessage: subject,
      });
    }

    // Remote branches
    for (const line of remoteOutput.split("\n").filter(Boolean)) {
      const [name, hash] = line.split(FIELD_SEP);
      if (name.endsWith("/HEAD")) {
        continue;
      }
      const slashIdx = name.indexOf("/");
      branches.push({
        name,
        current: false,
        remote: name.substring(0, slashIdx),
        ahead: 0,
        behind: 0,
        lastCommitHash: hash,
      });
    }

    // Tags
    const tags: TagInfo[] = [];
    for (const line of tagOutput.split("\n").filter(Boolean)) {
      const [name, hash] = line.split(FIELD_SEP);
      tags.push({ name, hash });
    }

    return { branches, tags, current };
  }

  async getLocalBranchNames(): Promise<string[]> {
    const { branches } = await this.getBranches();
    return branches.filter((b) => !b.remote).map((b) => b.name);
  }

  async checkoutBranch(name: string, options: Omit<CheckoutOptions, "newBranch" | "reset" | "track" | "detach"> = {}): Promise<CheckoutResult> {
    return this.checkout(name, options);
  }

  async checkoutRemoteBranch(
    remoteBranch: string,
    localName?: string,
    options: Omit<CheckoutOptions, "newBranch" | "track" | "detach"> = {},
  ): Promise<CheckoutResult> {
    const targetLocalName =
      localName || remoteBranch.replace(/^[^/]+\//, "");
    return this.checkout(remoteBranch, { ...options, newBranch: targetLocalName, track: true });
  }

  /**
   * GitImpl.checkout: `git checkout [--force] [--ignore-other-worktrees] <reference> --`, a
   * detached `<reference>^0`, or a new branch `-b|-B <newBranch> [--track] <reference> --`.
   * withReset (`-B`, Overwrite with Remote / GitBranchWorker.checkoutNewBranchStartingFrom with
   * overwriteIfNeeded) moves the existing branch and checks it out in one command: a checkout that
   * Git refuses (local changes, untracked files) leaves the branch where it was. endOptions: the
   * reference is never read as a path, so a branch deleted meanwhile is an invalid reference
   * instead of `git checkout <dir>` reverting the directory of that name.
   *
   * A failing post-checkout hook makes Git exit non-zero after HEAD has moved: the checkout is
   * done then and its output is returned as `hookFailure`. It rejects only when HEAD is not at
   * the target.
   */
  async checkout(reference: string, options: CheckoutOptions = {}): Promise<CheckoutResult> {
    // GitCheckoutOperation.execute runs as a GitFreezingProcess (RA I1).
    return this._freezing("Git checkout", () => this._checkout(reference, options));
  }

  private async _checkout(reference: string, options: CheckoutOptions): Promise<CheckoutResult> {
    const args = ["checkout"];
    if (options.force) args.push("--force");
    if (options.ignoreOtherWorktrees) args.push("--ignore-other-worktrees");
    if (options.newBranch) {
      // The value of -b/-B: Git refuses a name that starts with "-" (strbuf_check_branch_ref).
      args.push(options.reset ? "-B" : "-b", nonOption(options.newBranch, "branch name"));
      if (options.track !== undefined) args.push(options.track ? "--track" : "--no-track");
      args.push(await this.safeRev(reference));
    } else if (options.detach) {
      args.push(`${await this.safeRev(reference)}^0`);
    } else {
      // A local branch name cannot start with "-" (git check-ref-format --branch), and checkout
      // has no way to take such an argument as a name; a revision is checked out detached.
      if (isOptionLike(reference) && (await this._isLocalBranch(reference))) {
        throw new Error(`fatal: '${reference}' is not a valid branch name`);
      }
      args.push(await this.safeRev(reference));
    }
    args.push("--");
    const target = await this._resolveRef(reference);
    try {
      await this.git(args);
      return {};
    } catch (error: any) {
      // HEAD at the target: Git did the checkout, then the post-checkout hook failed.
      if (target && (await this._headIsCheckoutTarget(reference, target, options))) {
        return { hookFailure: String(error?.message ?? error) };
      }
      throw error;
    }
  }

  /** HEAD: the ref it is on (undefined when detached) and its commit (undefined when unborn). */
  async headState(): Promise<{ ref?: string; hash?: string }> {
    const [ref, hash] = await Promise.all([
      this.gitAllowNonZero(["symbolic-ref", "-q", "HEAD"]).then((output) => output.trim() || undefined, () => undefined),
      this._resolveRef("HEAD"),
    ]);
    return { ref, hash };
  }

  private async _isLocalBranch(name: string): Promise<boolean> {
    return !!(await this.gitAllowNonZero(["for-each-ref", "--format=%(refname)", `refs/heads/${name}`]).catch(() => ""))
      .split("\n").some((ref) => ref === `refs/heads/${name}`);
  }

  /** Whether HEAD is where `checkout(reference, options)` puts it. */
  private async _headIsCheckoutTarget(reference: string, target: string, options: CheckoutOptions): Promise<boolean> {
    const head = await this.headState();
    if (head.hash !== target) return false;
    if (options.newBranch) return head.ref === `refs/heads/${options.newBranch}`;
    if (options.detach) return !head.ref;
    // A local branch is switched to (also one Git creates from the single remote branch of that
    // name, checkout --guess); any other revision is checked out detached.
    return head.ref === `refs/heads/${reference}` || (!head.ref && !(await this._isLocalBranch(reference)));
  }

  /**
   * "Discard Changes and Checkout": the local changes of the files the checkout would overwrite
   * (both the staged and the working tree ones) are rolled back to HEAD; a file HEAD does not
   * have is removed. Other local changes stay (they do not prevent the checkout).
   */
  async discardLocalChangesOf(filePaths: string[]): Promise<void> {
    for (const filePath of filePaths) await this.resetFileToHead(filePath);
  }

  async createBranch(name: string, from: string): Promise<void> {
    await this._freezing("Git checkout", async () => this.git(["checkout", "-b", name, await this.safeRev(from), "--"]));
  }

  async deleteBranch(name: string, force: boolean): Promise<void> {
    await this.git(["branch", force ? "-D" : "-d", "--", name]);
  }

  async renameBranch(oldName: string, newName: string): Promise<void> {
    await this.git(["branch", "-m", "--", oldName, newName]);
  }

  async mergeBranch(branchName: string): Promise<void> {
    await this.git(["merge", "--", branchName]);
  }

  async mergeBranchWithStrategy(
    branchName: string,
    strategy: "default" | "no-ff" | "squash" | "ff-only",
    message?: string,
    noCommit?: boolean,
    noVerify?: boolean,
    allowUnrelatedHistories?: boolean,
    into?: string,
  ): Promise<void> {
    const args = ["merge"];
    switch (strategy) {
      case "no-ff":
        args.push("--no-ff");
        break;
      case "squash":
        args.push("--squash");
        break;
      case "ff-only":
        args.push("--ff-only");
        break;
    }
    if (message) {
      args.push("-m", message);
    }
    if (noCommit && strategy !== "squash") args.push("--no-commit");
    if (noVerify) args.push("--no-verify");
    if (allowUnrelatedHistories) args.push("--allow-unrelated-histories");
    args.push("--", branchName);
    await this._locked("Git merge", async () => {
      // I3: the Merge dialog's "Merge into <branch>" is still the branch checked out.
      if (into !== undefined) await this._assertOnBranch(into, "nothing was merged");
      await this.git(args);
      // After squash merge, commit is needed separately
      if (strategy === "squash") {
        await this.git([
          "commit",
          "-m",
          message || `Squash merge branch '${branchName}'`,
        ]);
      }
    });
  }

  async rebaseOnto(branchName: string): Promise<void> {
    await this._freezing("Git Rebase", () => this.git(["rebase", "--", branchName]));
  }

  /**
   * GitBranchWorker.rebaseOnCurrent: `git rebase HEAD <target>`, one command that checks the
   * target out and rebases it onto what HEAD was — one GitRebaseProcess (RA I1: frozen). HEAD is
   * resolved to its commit first, so a detached HEAD is the upstream too (checking the target out
   * first, then rebasing onto "HEAD", rebased the branch onto itself). Returns the commit it was
   * rebased onto.
   */
  async checkoutAndRebase(targetBranch: string): Promise<string> {
    return this._freezing("Git Rebase", async () => {
      const onto = await this._resolveRef("HEAD");
      if (!onto) throw new Error("fatal: HEAD does not point to a commit");
      await this.git(["rebase", "--", onto, targetBranch]);
      return onto;
    });
  }

  async getRemotes(): Promise<string[]> {
    const output = await this.git(["remote"]);
    return output.split("\n").filter(Boolean);
  }

  /** Git's `branch.<name>.pushRemote`, else `remote.pushDefault`. */
  async getConfiguredPushRemote(branch: string): Promise<string | undefined> {
    for (const key of [`branch.${branch}.pushRemote`, "remote.pushDefault"]) {
      const value = (await this.gitAllowNonZero(["config", "--get", key])).trim();
      if (value) return value;
    }
    return undefined;
  }

  async pushBranch(
    remote: string,
    branch: string,
    force?: boolean,
    setUpstream?: boolean,
    remoteBranch?: string,
    sourceRevision?: string,
    /** GitPushOptionsPanel: "Push tags" mode and an unchecked "Run Git hooks". */
    options: { tags?: "--tags" | "--follow-tags"; noVerify?: boolean } = {},
  ): Promise<string> {
    const args = ["push"];
    if (setUpstream) {
      args.push("-u");
    }
    if (force) {
      args.push("--force-with-lease");
    }
    if (options.tags) args.push(options.tags);
    if (options.noVerify) args.push("--no-verify");
    const target = sourceRevision
      ? `${sourceRevision}:refs/heads/${remoteBranch || branch}`
      : remoteBranch && remoteBranch !== branch
        ? `${branch}:${remoteBranch}`
        : branch;
    // I5: the remote and the refspec after `--` (push's parse-options ends the options there).
    args.push("--", remote, target);
    return this.git(args);
  }

  async setUpstream(localBranch: string, upstream: string): Promise<void> {
    await this.git(["branch", `--set-upstream-to=${upstream}`, "--", localBranch]);
  }

  /**
   * ContainingBranchesGetter: the branches (and HEAD) containing a commit,
   * sorted by GitRefManager's labels comparator: HEAD, the current branch,
   * main/master, origin/main, local branches, remote branches.
   */
  async getBranchesContaining(hash: string): Promise<string[]> {
    const output = await this.git(["branch", "-a", "--contains", hash, "--format=%(HEAD)%09%(refname)%09%(symref)"]);
    const refs: Array<{ name: string; rank: number }> = [];
    for (const line of output.split("\n")) {
      const [head, refname, symref] = line.split("\t");
      if (!refname || symref) continue;
      if (refname.startsWith("refs/heads/")) {
        const name = refname.slice("refs/heads/".length);
        refs.push({ name, rank: head === "*" ? 1 : name === "main" || name === "master" ? 2 : 4 });
      } else if (refname.startsWith("refs/remotes/")) {
        // IntelliJ names remote branches "origin/main", not "remotes/origin/main".
        const name = refname.slice("refs/remotes/".length);
        refs.push({ name, rank: name === "origin/main" || name === "origin/master" ? 3 : 5 });
      }
    }
    const headContains = await this.git(["merge-base", "--is-ancestor", "--", hash, "HEAD"]).then(() => true, () => false);
    if (headContains) refs.push({ name: "HEAD", rank: 0 });
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
    return refs
      .sort((a, b) => a.rank - b.rank || collator.compare(a.name, b.name))
      .map((ref) => ref.name);
  }

  /**
   * IntelliJ refuses to edit history already pushed to a protected branch
   * (findProtectedRemoteBranch). Patterns are matched against the remote
   * branch name without the remote, e.g. "main" for "origin/main".
   */
  async findProtectedRemoteBranchContaining(
    hash: string,
    patterns: string[],
  ): Promise<string | undefined> {
    if (patterns.length === 0) return undefined;
    const output = await this.git([
      "branch", "-r", "--contains", hash, "--format=%(refname:short)",
    ]);
    const [protectedRef] = await this._filterProtectedRemoteRefs(output.split("\n"), patterns);
    return protectedRef;
  }

  /** Remote-tracking refs (short names) whose branch matches a protected pattern. */
  private async _filterProtectedRemoteRefs(refs: string[], patterns: string[]): Promise<string[]> {
    const regexes = patterns.flatMap((pattern) => {
      try {
        return [new RegExp(`^(?:${pattern})$`)];
      } catch {
        return [];
      }
    });
    if (regexes.length === 0) return [];
    const remotes = (await this.getRemotes()).sort((a, b) => b.length - a.length);
    return refs.map((line) => line.trim()).filter((ref) => {
      const remote = remotes.find((name) => ref.startsWith(`${name}/`));
      if (!remote) return false;
      const branch = ref.slice(remote.length + 1);
      return branch !== "HEAD" && regexes.some((regex) => regex.test(branch));
    });
  }

  /**
   * IntelliJ GitAmendCommitService targets for "Amend specific commit": the
   * recent commits below HEAD up to the first merge commit, without those
   * already pushed to a protected branch.
   */
  async getAmendSpecificTargets(protectedPatterns: string[], limit = 20): Promise<CommitInfo[]> {
    const merge = (await this.gitAllowNonZero(["rev-list", "--min-parents=2", "--max-count=1", "HEAD"])).trim();
    const remoteRefs = (await this.git(["for-each-ref", "--format=%(refname:short)", "refs/remotes"])).split("\n");
    const excluded = [...(merge ? [merge] : []), ...(await this._filterProtectedRemoteRefs(remoteRefs, protectedPatterns))];
    const format = `${RECORD_SEP}%H${FIELD_SEP}%h${FIELD_SEP}%s${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%aI${FIELD_SEP}%at${FIELD_SEP}%cI${FIELD_SEP}%ct${FIELD_SEP}%P${FIELD_SEP}%D${FIELD_SEP}%G?${FIELD_SEP}%GK${FIELD_SEP}%b`;
    const output = await this.git([
      "log", `--format=${format}`, `--max-count=${limit}`, "HEAD", ...(excluded.length ? ["--not", ...(await this.safeRevs(excluded))] : []), "--",
    ]);
    const head = (await this.git(["rev-parse", "HEAD"])).trim();
    return output
      .split(RECORD_SEP)
      .filter((record) => record.trim())
      .flatMap((record) => this._parseLogRecord(record) ?? [])
      .filter((commit) => commit.hash !== head);
  }

  /**
   * IntelliJ GitCommitEditingActionBase.checkHeadLinearHistory: the selected
   * commits must lie on a merge-free path from HEAD, otherwise rewriting them
   * would silently linearize the merges in between. Returns the refusal
   * reason, or undefined when the commits can be edited.
   */
  async checkHeadLinearHistory(hashes: string[]): Promise<string | undefined> {
    const remaining = new Set<string>();
    for (const hash of hashes) {
      if (!/^[a-f0-9]{4,40}$/i.test(hash)) throw new Error(`Invalid commit hash: ${hash}`);
      remaining.add((await this.git(["rev-parse", "--verify", `${hash}^{commit}`])).trim());
    }
    let depth = 0;
    for (const hash of remaining) {
      try {
        await this.git(["merge-base", "--is-ancestor", hash, "HEAD"]);
      } catch {
        return `Commit ${hash} is not in the current branch`;
      }
      const count = parseInt((await this.git(["rev-list", "--count", `${hash}..HEAD`])).trim(), 10);
      depth = Math.max(depth, (Number.isFinite(count) ? count : 0) + 1);
    }
    if (remaining.size === 0) return undefined;
    const output = await this.git([
      "rev-list", "--first-parent", "--parents", `--max-count=${depth}`, "HEAD",
    ]);
    for (const line of output.split("\n").map((l) => l.trim()).filter(Boolean)) {
      const [hash, ...parents] = line.split(" ");
      // A root or merge commit ends the linear path, selected or not.
      if (parents.length !== 1) return `Commit ${hash} has ${parents.length} parents`;
      remaining.delete(hash);
      if (remaining.size === 0) return undefined;
    }
    return `Commit ${[...remaining][0]} is not in the current branch`;
  }

  async getCherryPickedCommits(
    compareBranch: string,
  ): Promise<Set<string>> {
    try {
      const current = await this.getCurrentBranch();
      // DeepComparator: commits of the source branch with an equivalent
      // ("-") already in the current branch are the picked ones.
      const output = await this.gitAllowNonZero([
        "cherry",
        "--",
        current,
        compareBranch,
      ]);
      const cherryPicked = new Set<string>();
      for (const line of output.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.startsWith("- ")) {
          cherryPicked.add(trimmed.substring(2).trim());
        }
      }
      return cherryPicked;
    } catch {
      return new Set<string>();
    }
  }

  async ignoreFile(filePath: string): Promise<void> {
    return this._locked("Add to .gitignore", async () => {
      this._resolveWorktreePath(filePath);
      if (/[\r\n]/.test(filePath)) {
        throw new Error("Git ignore rules cannot represent filenames containing line breaks");
      }
      const gitignorePath = path.join(this._workspaceRoot, ".gitignore");
      await this._assertIgnoreFileInsideRepository(gitignorePath);
      // Anchor to this repository and escape pattern syntax: "ignore file"
      // must not silently ignore similarly named files in other directories.
      const relative = path.relative(this._workspaceRoot, path.resolve(this._workspaceRoot, filePath))
        .split(path.sep).join("/");
      appendIgnoreLines(this._workspaceRoot, gitignorePath, ["/" + relative.replace(/([\\*?\[\]#! ])/g, "\\$1")]);
    });
  }

  async getFileLog(
    filePath: string,
    maxCount: number = 500,
  ): Promise<{ commits: CommitInfo[]; hasMore: boolean }> {
    const format = LOG_FORMAT_WITH_COMMITTER;
    const args = [
      "log",
      `--format=${format}`,
      "--decorate=full",
      "--topo-order",
      "--follow",
      `--max-count=${maxCount + 1}`,
      "--",
      ...literalPathspecs([filePath]),
    ];

    const output = await this.git(args);
    const records = output.split(RECORD_SEP).filter((r) => r.trim());

    const commits: CommitInfo[] = [];
    for (const record of records) {
      const commit = this._parseLogRecord(record, true);
      if (commit) {
        commits.push(commit);
      }
    }

    const hasMore = commits.length > maxCount;
    if (hasMore) {
      commits.pop();
    }

    // --follow crosses renames: actions on an older revision need the path
    // the file had there (VcsFileRevision.getPath), not the current one.
    const paths = await this._followedPaths(filePath, maxCount);
    for (const commit of commits) {
      const historyPath = paths.get(commit.hash);
      if (historyPath) commit.historyPath = historyPath;
    }

    return { commits, hasMore };
  }

  /** Commit hash -> the file's path in that commit, along `git log --follow`. */
  private async _followedPaths(filePath: string, maxCount?: number, revisions: string[] = []): Promise<Map<string, string>> {
    const output = await this.git([
      "log", "--follow", "--name-only", "-z", `--format=${RECORD_SEP}%H${FIELD_SEP}`,
      ...(maxCount ? [`--max-count=${maxCount}`] : []),
      ...revisions,
      "--", ...literalPathspecs([filePath]),
    ]);
    const paths = new Map<string, string>();
    let lastPath = filePath;
    for (const record of output.split(RECORD_SEP)) {
      const [hash, names = ""] = record.split(FIELD_SEP);
      if (!hash?.trim()) continue;
      // A merge lists no file: it keeps the path of the newer revision.
      const changedPath = nulSeparatedNames(names)[0];
      if (changedPath) lastPath = changedPath;
      paths.set(hash.trim(), lastPath);
    }
    return paths;
  }

  // ── Status & Stage ──

  /**
   * @param options.untracked false skips the untracked-file scan for callers
   * that only need tracked changes (e.g. staged rename sources).
   */
  async getStatus(
    options: { untracked?: boolean } = {},
  ): Promise<{ staged: FileChange[]; unstaged: FileChange[] }> {
    const untrackedMode = options.untracked === false ? "no" : await this._untrackedFilesMode();
    const output = await this.git([
      "status", "--porcelain=v2", `--untracked-files=${untrackedMode}`, "-z",
    ]);
    const staged: FileChange[] = [];
    const unstaged: FileChange[] = [];

    const entries = output.split("\0").filter(Boolean);
    let i = 0;
    while (i < entries.length) {
      const entry = entries[i];
      if (entry.startsWith("1 ")) {
        // Ordinary change: 1 XY sub mH mI mW hH hI path
        const parts = entry.split(" ");
        const xy = parts[1];
        const filePath = parts.slice(8).join(" ");
        const indexStatus = xy[0];
        const workTreeStatus = xy[1];

        if (indexStatus !== ".") {
          staged.push({
            path: filePath,
            status: this._mapStatusChar(indexStatus),
            staged: true,
          });
        }
        if (workTreeStatus !== ".") {
          unstaged.push({
            path: filePath,
            status: this._mapStatusChar(workTreeStatus),
            staged: false,
          });
        }
      } else if (entry.startsWith("2 ")) {
        // With -z, both paths are NUL-separated; tabs belong to the filename.
        const parts = entry.split(" ");
        const xy = parts[1];
        const newPath = parts.slice(9).join(" ");
        i++;
        const origPath = entries[i];

        const indexStatus = xy[0];
        const workTreeStatus = xy[1];

        if (indexStatus !== ".") {
          staged.push({
            path: newPath,
            oldPath: origPath,
            status: this._mapStatusChar(indexStatus),
            staged: true,
          });
        }
        if (workTreeStatus !== ".") {
          unstaged.push({
            path: newPath,
            oldPath: origPath,
            status: this._mapStatusChar(workTreeStatus),
            staged: false,
          });
        }
      } else if (entry.startsWith("u ")) {
        // Unmerged: u XY sub m1 m2 m3 mW h1 h2 h3 path
        const parts = entry.split(" ");
        const filePath = parts.slice(10).join(" ");
        unstaged.push({
          path: filePath, status: "conflicted", staged: false,
          conflictType: this._conflictType(parts[1]),
        });
      } else if (entry.startsWith("? ")) {
        const filePath = entry.substring(2);
        unstaged.push({ path: filePath, status: "untracked", staged: false });
      }
      i++;
    }

    return { staged, unstaged };
  }

  private _mapStatusChar(c: string): FileStatus {
    switch (c) {
      case "A":
        return "added";
      case "M":
        return "modified";
      case "D":
        return "deleted";
      case "R":
        return "renamed";
      case "C":
        return "copied";
      case "U":
        return "conflicted";
      case "?":
        return "untracked";
      default:
        return "modified";
    }
  }

  private _parseNameStatus(output: string, staged: boolean): FileChange[] {
    const files: FileChange[] = [];
    const fields = output.split("\0");
    for (let i = 0; i < fields.length && fields[i];) {
      const statusChar = fields[i++][0];
      const path1 = fields[i++];
      const isRenameLike = statusChar === "R" || statusChar === "C";
      const path2 = isRenameLike ? fields[i++] : undefined;
      if (!path1 || (isRenameLike && !path2)) {
        throw new Error("Incomplete Git name-status response");
      }
      files.push({
        path: isRenameLike ? path2 || path1 : path1,
        oldPath: isRenameLike ? path1 : undefined,
        status: this._mapStatusChar(statusChar),
        staged,
      });
    }
    return files;
  }

  async stageFile(filePath: string): Promise<void> {
    await this.git(["add", "--", ...literalPathspecs([filePath])]);
  }

  async unstageFile(filePath: string): Promise<void> {
    await this.unstageFiles([filePath]);
  }

  async stageFiles(filePaths: string[]): Promise<void> {
    if (filePaths.length === 0) return;
    await this.git(["add", "--", ...literalPathspecs(filePaths)]);
  }

  async unstageFiles(filePaths: string[]): Promise<void> {
    return this._locked("Unstaging Files", async () => {
      if (filePaths.length === 0) return;
      const paths = literalPathspecs(await this._pathsWithRenameSources(filePaths));
      if (await this._hasHead()) {
        await this.git(["reset", "HEAD", "--", ...paths]);
      } else {
        await this.git(["rm", "--cached", "-r", "-f", "--ignore-unmatch", "--", ...paths]);
      }
    });
  }

  async stageAll(): Promise<void> {
    await this.git(["add", "-A"]);
  }

  /** IntelliJ "Stage Without Content": record untracked files as intent-to-add. */
  async stageWithoutContent(filePaths: string[]): Promise<void> {
    if (filePaths.length === 0) return;
    await this.git(["add", "--intent-to-add", "--", ...literalPathspecs(filePaths)]);
  }

  async unstageAll(): Promise<void> {
    return this._locked("Unstaging Files", async () => {
      if (await this._hasHead()) {
        await this.git(["reset", "HEAD"]);
      } else {
        await this.git(["rm", "--cached", "-r", "-f", "--ignore-unmatch", "--", "."]);
      }
    });
  }

  /**
   * IntelliJ staging-area Rollback (GitRevertOperation): restores the working
   * tree from the index, so staged changes of the same files are kept.
   */
  async revertUnstagedFiles(filePaths: string[]): Promise<void> {
    return this._locked("Rollback", async () => {
      if (filePaths.length === 0) return;
      for (const filePath of filePaths) this._resolveWorktreePath(filePath);
      // A file staged without content (`add -N`, status " A") has an empty
      // index entry: `checkout` would empty the file. Its unstaged change is
      // the addition itself, which goes back to unversioned with the content
      // kept, as GitRollbackEnvironment does for a NEW change (`rm --cached -f`).
      const intentToAdd = new Set(
        (await this.git(["status", "--porcelain=v2", "-z", "--untracked-files=no", "--", ...literalPathspecs(filePaths)]))
          .split("\0")
          .filter((entry) => entry.startsWith("1 .A "))
          .map((entry) => entry.split(" ").slice(8).join(" ")),
      );
      const unindex = filePaths.filter((filePath) => intentToAdd.has(filePath));
      const checkout = filePaths.filter((filePath) => !intentToAdd.has(filePath));
      if (unindex.length > 0) await this.git(["rm", "--cached", "-f", "-q", "--", ...literalPathspecs(unindex)]);
      if (checkout.length > 0) await this.git(["checkout", "--", ...literalPathspecs(checkout)]);
    });
  }

  async revertFile(filePath: string): Promise<void> {
    // A staged deletion can coexist with an untracked file at the same path.
    // Decide from HEAD, not ls-files --others, so rollback restores that file.
    await this.resetFileToHead(filePath);
  }

  async resetFileToHead(filePath: string): Promise<void> {
    return this._locked("Rollback", async () => {
      this._resolveWorktreePath(filePath);
      const paths = await this._pathsWithRenameSources([filePath]);
      for (const originalPath of paths) {
        if (originalPath !== filePath && worktreeEntryExists(this._resolveWorktreePath(originalPath))) {
          throw new Error(`Cannot restore renamed file because '${originalPath}' already exists`);
        }
      }
      const hasHead = await this._hasHead();
      const headPaths = hasHead
        ? (await this.git(["ls-tree", "-z", "--name-only", "HEAD", "--", ...literalPathspecs(paths)]))
            .split("\0").filter(Boolean)
        : [];
      if (hasHead) {
        await this.git(["reset", "HEAD", "--", ...literalPathspecs(paths)]);
      } else {
        await this.git(["rm", "--cached", "-r", "-f", "--ignore-unmatch", "--", ...literalPathspecs(paths)]);
      }
      // A failed read/reset must stop here. Treating any Git error as "not in
      // HEAD" used to delete working files even when the index was locked.
      if (headPaths.length) {
        for (const headPath of headPaths) {
          const absolute = this._resolveWorktreePath(headPath);
          if (headPath !== filePath && worktreeEntryExists(absolute)) {
            throw new Error(`Cannot restore renamed file because '${headPath}' already exists`);
          }
        }
        await this.git(["checkout", "--", ...literalPathspecs(headPaths)]);
      }
      for (const selectedPath of paths) {
        if (headPaths.includes(selectedPath)) continue;
        const absPath = this._resolveWorktreePath(selectedPath);
        if (worktreeEntryExists(absPath)) {
          worktreeFs.rmSync(this._workspaceRoot, absPath, { recursive: true, force: true });
        }
      }
    });
  }

  // ── Commit ──

  async commit(
    message: string,
    amend: boolean = false,
    noVerify: boolean = false,
    options: CommitOptions = {},
  ): Promise<string> {
    return this._locked("Commit changes", async () => {
      const args = ["commit", "-m", message];
      if (amend) {
        args.push("--amend");
      }
      if (noVerify) {
        args.push("--no-verify");
      }
      if (this._needsTemporaryIndex(options)) {
        return this._commitPartialChanges(args, options, options.partial ?? {});
      }
      args.push(...this._commitOptionArgs(options));
      const output = await this.git(args);
      // Extract hash from output like "[branch abc1234] message"
      const match = output.match(/\[.+?\s+([a-f0-9]+)\]/);
      return match ? match[1] : "";
    });
  }

  /** Partial file contents or deletions without the working file: only a temporary index can commit them. */
  private _needsTemporaryIndex(options: CommitOptions): boolean {
    return (!!options.partial && Object.keys(options.partial).length > 0) || (options.remove?.length ?? 0) > 0;
  }

  /**
   * GitCheckinEnvironment with partial changes: the commit is made from a temporary index
   * (HEAD, the whole files' working tree content, the partial files' given content and the
   * `remove` paths deleted); then the committed paths' index entries become the new HEAD's, as
   * `--only` leaves them (a removed path's working file stays, unversioned).
   * `commitArgs` is the `git commit` command without the CommitOptions arguments.
   */
  private async _commitPartialChanges(
    commitArgs: string[],
    options: CommitOptions,
    partial: Record<string, FaithfulBytes>,
    extraEnv: Record<string, string> = {},
  ): Promise<string> {
    const full = options.only ?? [];
    const remove = options.remove ?? [];
    // Checked before anything is written: only content that keeps its bytes is committed.
    for (const [filePath, content] of Object.entries(partial)) assertFaithful(content, `Committing ${filePath}`);
    // The commit from a temporary index does not take the real index's lock, but the index is
    // brought to the new HEAD after it: an index locked by another Git process is found now, before
    // anything is committed (git's own refusal), rather than after the commit was made.
    this._assertIndexUnlocked();
    const paths = [...full, ...remove, ...Object.keys(partial)];
    // The staged versions of the files before the commit: what is brought to the commit after it,
    // only while they are still so (another Git tool staging them meanwhile is not undone).
    const before = await this._indexEntriesOf(paths);
    const output = await this._withTemporaryIndex(async (env) => {
      const hasHead = (await this.gitAllowNonZero(["rev-parse", "--verify", "--quiet", "HEAD"])).trim() !== "";
      await this.git(hasHead ? ["read-tree", "HEAD"] : ["read-tree", "--empty"], undefined, env);
      if (full.length > 0) await this.git(["add", "-A", "--", ...literalPathspecs(full)], undefined, env);
      if (remove.length > 0) await this.git(["update-index", "--force-remove", "--", ...remove], undefined, env);
      for (const [filePath, content] of Object.entries(partial)) {
        const blob = await this._writeBlob(filePath, content);
        const staged = (await this.git(["ls-files", "-s", "--", ...literalPathspecs([filePath])], undefined, env)).trim();
        const mode = staged.split(" ")[0] || "100644";
        await this.git(["update-index", "--add", "--cacheinfo", `${mode},${blob},${filePath}`], undefined, env);
      }
      return this.git([...commitArgs, ...this._commitOptionArgs({ ...options, only: undefined })], undefined, { ...extraEnv, ...env });
    });
    const match = output.match(/\[.+?\s+([a-f0-9]+)\]/);
    const hash = match ? match[1] : "";
    // HEAD has the commit now: a failure from here on is not a failed commit (GitStagingAreaStateManager
    // .restore only logs one). The index entries of the committed paths still have their versions
    // from before it — the caller says so and how to bring them to HEAD (syncIndexWithHead).
    const head = (await this.gitAllowNonZero(["rev-parse", "--verify", "--quiet", `${await this.safeRev(hash || "HEAD")}^{commit}`]).catch(() => "")).trim();
    const state: IndexSyncState = { head, entries: before };
    try {
      await this.syncIndexWithHead(paths, state);
    } catch (error) {
      throw new IndexNotSyncedError(hash, paths, error instanceof Error ? error.message : String(error), state);
    }
    return hash;
  }

  /**
   * The index entries of `paths` become the commit's (`git reset -q <commit> -- paths`): after a
   * commit made from a temporary index, as `git commit --only` leaves them. Also what "Update
   * Staging Area" of an IndexNotSyncedError runs later. Only while `expected` is so still — HEAD
   * the commit, each path's index entries the ones they were — checked and reset in Git's index
   * lock (_withIndexLock): a file staged again since, or another HEAD, is never reset
   * (StagingAreaChangedError, nothing changed). The reset names the commit checked, never HEAD:
   * HEAD may move after the check (`git reset --soft` does not take the index lock).
   */
  async syncIndexWithHead(paths: readonly string[], expected: IndexSyncState): Promise<void> {
    if (paths.length === 0) return;
    await this._withIndexLock("Commit changes", async (env) => {
      const head = (await this.gitAllowNonZero(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], undefined, env)).trim();
      if (!expected.head || head !== expected.head) throw new StagingAreaChangedError(true, [], expected.head);
      const now = await this._indexEntriesOf(paths, env);
      const changed = [...new Set([...now.keys(), ...expected.entries.keys()])]
        .filter((filePath) => (now.get(filePath) ?? "") !== (expected.entries.get(filePath) ?? ""));
      if (changed.length > 0) throw new StagingAreaChangedError(false, changed, expected.head);
      // `head`: the commit's id as read and checked (=== expected.head), never HEAD read again.
      await this.git(["reset", "-q", head, "--", ...literalPathspecs([...paths])], undefined, env);
    });
  }

  /** The tracked files among `paths` (in the index; a tracked file is never ignored). */
  async trackedAmong(paths: readonly string[]): Promise<Set<string>> {
    if (paths.length === 0) return new Set();
    const output = await this.git(["ls-files", "-z", "--", ...literalPathspecs([...paths])]);
    return new Set(output.split("\0").filter(Boolean));
  }

  /** The index entries of `paths` (`ls-files -s`) by path: each path's lines (its stages), sorted. */
  private async _indexEntriesOf(paths: readonly string[], env?: Record<string, string>): Promise<Map<string, string>> {
    const entries = new Map<string, string[]>();
    if (paths.length === 0) return new Map();
    const output = await this.git(["ls-files", "-s", "-z", "--", ...literalPathspecs([...paths])], undefined, env);
    for (const record of output.split("\0")) {
      const tab = record.indexOf("\t");
      if (tab < 0) continue;
      const filePath = record.slice(tab + 1);
      entries.set(filePath, [...(entries.get(filePath) ?? []), record.slice(0, tab)]);
    }
    return new Map([...entries].map(([filePath, lines]) => [filePath, lines.sort().join("\n")]));
  }

  /** Git's refusal when another Git process holds the index (`index.lock` exists): nothing is changed. */
  private _assertIndexUnlocked(): void {
    const lock = path.join(resolveGitDir(this._workspaceRoot), "index.lock");
    if (fs.existsSync(lock)) {
      throw new Error(`Unable to create '${lock}': File exists.\n\nAnother git process seems to be running in this repository. The commit was not made.`);
    }
  }

  private _commitOptionArgs(options: CommitOptions): string[] {
    const args: string[] = [];
    const author = options.author?.trim();
    if (author) args.push(`--author=${author}`);
    if (options.signOff) args.push("--signoff");
    if (options.sign) args.push("-S");
    if (options.only) args.push("--only", ...(options.only.length ? ["--", ...literalPathspecs(options.only)] : []));
    return args;
  }

  // ── Push / Pull / Fetch ──

  async push(
    remote?: string,
    branch?: string,
    force?: boolean,
  ): Promise<string> {
    const args = ["push"];
    if (force) {
      args.push("--force-with-lease");
    }
    // I5: the repository and the refspec after `--`.
    const positional = [remote, branch].filter((value): value is string => !!value);
    if (positional.length > 0) args.push("--", ...positional);
    return this.git(args);
  }

  async pull(strategy?: "merge" | "rebase"): Promise<string> {
    return this._freezing("Git Update", async () => {
      // Without a reconcile setting a bare `git pull` refuses to reconcile
      // diverged branches, so name the strategy. An unspecified strategy still
      // honours what the user configured: branch.<name>.rebase (which wins
      // over pull.rebase), pull.rebase or pull.ff.
      if (strategy === "rebase") return this.git(["pull", "--rebase"]);
      if (strategy === undefined) {
        const branch = await this.getCurrentBranch().catch(() => "");
        const keys = [...(branch && branch !== "HEAD" ? [`branch.${branch}.rebase`] : []), "pull.rebase", "pull.ff"];
        for (const key of keys) {
          const configured = (await this.gitAllowNonZero(["config", "--get", key])).trim();
          if (configured) return this.git(["pull"]);
        }
      }
      return this.git(["pull", "--no-rebase"]);
    });
  }

  async pullWithOptions(
    remote?: string,
    branch?: string,
    strategy?: "merge" | "rebase" | "ff-only",
    options: { currentBranch?: string } = {},
  ): Promise<string> {
    return this._freezing("Git Update", async () => {
      // I3: the branch a dialog or menu named is still the one checked out (see pullWithFlags).
      if (options.currentBranch !== undefined) await this._assertUpdateReady(options.currentBranch);
      const args = ["pull"];
      switch (strategy) {
        case "rebase":
          args.push("--rebase");
          break;
        case "ff-only":
          args.push("--ff-only");
          break;
        default:
          args.push("--no-rebase");
          break;
      }
      // I5: the repository and the branch after `--`.
      if (remote) args.push("--", remote, ...(branch ? [branch] : []));
      return this.git(args);
    });
  }

  async fetch(remote?: string): Promise<string> {
    const args = ["fetch", "--prune", ...fetchTagsArgs()];
    if (remote) {
      args.push("--", remote);
    } else {
      args.push("--all");
    }
    return this.git(args);
  }

  /**
   * IntelliJ "Update" (GitBranchActionsUtil.updateBranches): the current
   * branch is updated with merge/rebase. Any other branch is only
   * fast-forwarded with `git fetch <remote> <remoteBranch>:<local>` and is
   * never checked out; a branch checked out in another worktree is
   * fast-forwarded in that worktree.
   *
   * GitBranchActionsUtil decides by what is checked out (GitUpdateExecutionProcess for the current
   * branch, a fetch for another), and GitUpdateProcess reads the branches again after fetching
   * (updateImpl): the branch and its tracked branch are read again after the fetch, holding the
   * lock, and the update is decided from them — a branch that is no longer checked out is not
   * merged into the one that is; one whose tracked branch changed is fetched again.
   */
  async updateTrackingBranch(
    branchName: string,
    strategy: "merge" | "rebase" = "merge",
  ): Promise<void> {
    const fetched = new Set<string>();
    for (let preparation = 1; ; preparation++) {
      const plan = await this._branchUpdatePlan(branchName);
      if (plan.kind === "current") {
        if (plan.remote !== "." && !fetched.has(plan.remote)) {
          await this.git(["fetch", "--", plan.remote]);
          fetched.add(plan.remote);
        }
        const done = await this._freezing("Git Update", async () => {
          const now = await this._branchUpdatePlan(branchName);
          // Checked out or tracking something else since: decided again.
          if (now.kind !== "current" || now.upstream !== plan.upstream || now.remote !== plan.remote) return false;
          if (strategy === "rebase") {
            await this.git(["rebase", "--", now.upstream]);
          } else {
            await this.git(["merge", "--no-edit", "--", now.upstream]);
          }
          return true;
        });
        if (done) return;
      } else if (plan.kind === "worktree") {
        if (plan.remote !== "." && !fetched.has(plan.remote)) {
          await this.git(["fetch", "--", plan.remote]);
          fetched.add(plan.remote);
        }
        // The merge changes the other worktree: it takes that repository's lock. Nothing of this one
        // was changed yet (fetch is a READ command): when it is not held already, this repository's
        // lock is let go meanwhile, so the two are never taken out of their order. `--ff-only`: Git
        // refuses anything but a fast-forward of the branch checked out there — of whatever branch
        // that is: it does not tell that the worktree still has this one checked out.
        // I3: what the plan was made from (the branch checked out there, its tracked branch, no
        // operation in progress there) is read again holding that worktree's lock, after the fetch
        // and the wait for the lock; a plan that no longer holds is made again (GitUpdateProcess.updateImpl
        // re-reads the branches after fetching; isUpdateNotReady before updating).
        const merge = () => withRepositoryLock(plan.path, "Git Update", async () => {
          const now = await this._branchUpdatePlan(branchName);
          if (now.kind !== "worktree" || !samePath(now.path, plan.path) || now.upstream !== plan.upstream || now.remote !== plan.remote) return false;
          const there = new GitService(now.path);
          const checkedOut = (await there.gitAllowNonZero(["symbolic-ref", "-q", "--short", "HEAD"])).trim();
          if (checkedOut !== branchName) return false;
          // updateBranchInOtherWorktree → notifyOtherWorktreeUpdateFailed (branches.update.other.worktree.failed).
          const failed = `Could not update branch '${branchName}' in the worktree at ${now.path}`;
          const state = there.getOperationState().type;
          if (state !== "none") throw new Error(`${failed}: ${state === "merge" ? "it has an unfinished merge" : `it has an unfinished ${state} process`}`);
          if ((await there.gitAllowNonZero(["ls-files", "-u"])).trim()) throw new Error(`${failed}: unmerged files detected`);
          await this.git(["-C", now.path, "merge", "--ff-only", "--", now.upstream]);
          return true;
        });
        if (await (holdsRepositoryLock(plan.path) ? merge() : withoutRepositoryLocks(merge))) return;
      } else {
        // `git fetch <remote> <branch>:<local>` refuses to update a branch checked out (in any
        // worktree) and anything but a fast-forward: it cannot change the wrong branch.
        await this.git(["fetch", "--", plan.remote, `${plan.remoteBranch}:${branchName}`]);
        return;
      }
      if (preparation >= 3) throw new Error(`The branch '${branchName}' kept changing while it was being updated`);
    }
  }

  /** How updateTrackingBranch updates `branchName` now: its tracked branch, and where it is checked out. */
  private async _branchUpdatePlan(branchName: string): Promise<
    | { kind: "current"; upstream: string; remote: string }
    | { kind: "worktree"; upstream: string; remote: string; path: string }
    | { kind: "other"; upstream: string; remote: string; remoteBranch: string }
  > {
    const upstream = (await this.gitAllowNonZero([
      "rev-parse",
      "--abbrev-ref",
      "--symbolic-full-name",
      `${await this.safeRev(branchName)}@{upstream}`,
    ])).trim();
    const remote = (await this.gitAllowNonZero(["config", "--get", `branch.${branchName}.remote`])).trim();
    const mergeRef = (await this.gitAllowNonZero(["config", "--get", `branch.${branchName}.merge`])).trim();
    if (!upstream || upstream === `${branchName}@{upstream}` || !remote || !mergeRef) {
      throw new Error(`Branch '${branchName}' has no upstream configured`);
    }
    const current = await this.getCurrentBranch();
    if (current === branchName) return { kind: "current", upstream, remote };
    const otherWorktree = (await this.worktreeList().catch(() => [] as WorktreeInfo[]))
      .find((worktree) => worktree.branch === branchName && !samePath(worktree.path, this._workspaceRoot));
    if (otherWorktree) return { kind: "worktree", upstream, remote, path: otherWorktree.path };
    return { kind: "other", upstream, remote, remoteBranch: mergeRef.replace(/^refs\/heads\//, "") };
  }

  // ── Blame ──

  /**
   * `contents`: annotate this text (the editor buffer) instead of the file on
   * disk, as IntelliJ keeps annotations on an edited document; lines that are
   * not in any commit come back with an all-zero hash.
   * `revision`: annotate the file as of that revision ("Annotate Revision").
   */
  async getBlame(
    filePath: string,
    options: { contents?: string; revision?: string; ignoreWhitespace?: boolean; detectMovements?: "none" | "inner" | "outer" } = {},
  ): Promise<BlameInfo[]> {
    const absPath = path.isAbsolute(filePath)
      ? filePath
      : path.join(this._workspaceRoot, filePath);
    const relPath = path.relative(this._workspaceRoot, absPath);
    // GitAnnotationProvider: --porcelain (headers once per commit) keeps the
    // output of a large file within the buffer.
    const args = ["blame", "--porcelain", "--encoding=UTF-8"];
    // GitAnnotationProvider: Options ▸ Ignore Whitespaces (on by default) adds -w.
    if (options.ignoreWhitespace) args.push("-w");
    // Options ▸ Detect Movements Within File (-M) / Across Files (-C).
    if (options.detectMovements === "inner") args.push("-M");
    else if (options.detectMovements === "outer") args.push("-C");
    if (options.contents !== undefined) args.push("--contents", "-");
    else if (options.revision) args.push(await this.safeRev(options.revision));
    args.push("--", relPath);
    const output = options.contents !== undefined
      ? await this._gitWithInput(args, options.contents)
      : await this.git(args);
    return this._parseBlameOutput(output);
  }

  private _parseBlameOutput(output: string): BlameInfo[] {
    const blames: BlameInfo[] = [];
    // --porcelain prints a commit's headers only the first time it appears
    // (GitAnnotationProvider parses it the same way); --line-porcelain
    // repeats them, which this also reads.
    type CommitHeaders = {
      authorName: string;
      authorEmail: string;
      authorTimestamp: number;
      committerTimestamp: number;
      summary: string;
      filename: string;
      previousHash?: string;
      previousFilename?: string;
    };
    const commits = new Map<string, CommitHeaders>();
    let currentHash = "";
    let headers: CommitHeaders | undefined;
    let lineNum = 0;
    let originalLine = 0;

    for (const line of output.split("\n")) {
      const hashMatch = line.match(/^([a-f0-9]{40,64})\s+(\d+)\s+(\d+)/);
      if (hashMatch) {
        currentHash = hashMatch[1];
        originalLine = parseInt(hashMatch[2], 10);
        lineNum = parseInt(hashMatch[3], 10);
        headers = commits.get(currentHash);
        if (!headers) {
          // "previous" is simply absent for a root commit.
          headers = { authorName: "", authorEmail: "", authorTimestamp: 0, committerTimestamp: 0, summary: "", filename: "" };
          commits.set(currentHash, headers);
        }
      } else if (!headers) {
        continue;
      } else if (line.startsWith("author ")) {
        headers.authorName = line.substring(7);
      } else if (line.startsWith("author-mail ")) {
        headers.authorEmail = line.substring(12).replace(/^<|>$/g, "");
      } else if (line.startsWith("author-time ")) {
        headers.authorTimestamp = parseInt(line.substring(12), 10);
      } else if (line.startsWith("committer-time ")) {
        headers.committerTimestamp = parseInt(line.substring(15), 10);
      } else if (line.startsWith("summary ")) {
        headers.summary = line.substring(8);
      } else if (line.startsWith("previous ")) {
        const separator = line.indexOf(" ", 9);
        headers.previousHash = line.substring(9, separator < 0 ? undefined : separator);
        headers.previousFilename = separator < 0 ? undefined : unquoteGitPath(line.substring(separator + 1));
      } else if (line.startsWith("filename ")) {
        headers.filename = unquoteGitPath(line.substring(9));
      } else if (line.startsWith("\t")) {
        const isUncommitted = /^0+$/.test(currentHash);
        blames.push({
          hash: currentHash,
          shortHash: currentHash.substring(0, 8),
          authorName: headers.authorName,
          authorEmail: headers.authorEmail,
          authorDate: new Date(headers.authorTimestamp * 1000).toISOString(),
          authorTimestamp: headers.authorTimestamp,
          committerTimestamp: headers.committerTimestamp,
          summary: headers.summary,
          lineNumber: lineNum,
          originalLineNumber: originalLine,
          filename: headers.filename,
          previousHash: headers.previousHash,
          previousFilename: headers.previousFilename,
          isUncommitted,
        });
      }
    }
    return blames;
  }

  // ── Diff ──

  async getWorkingDiff(filePath: string, staged: boolean): Promise<string> {
    return this.git(this._workingDiffArgs(filePath, staged));
  }

  private _workingDiffArgs(filePath: string, staged: boolean): string[] {
    // Hunk/line staging rebuilds patches from this text and applies them with
    // -p1, so user diff settings (noprefix, mnemonicPrefix, external diff,
    // forced color) must not change its shape.
    const args = [
      "diff", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/",
    ];
    if (staged) {
      args.push("--cached");
    }
    args.push("--", ...literalPathspecs([filePath]));
    return args;
  }

  /**
   * `patch`: Git's bytes (hunkPatch, stageLines), never a patch built from decoded text.
   * `expectedDiff`: the diff the preview showed the hunk in (getWorkingDiff of the file, unstaged
   * or staged). The hunk's patch was made from it before the request waited its turn (for an
   * Update, a commit…): it is applied only when the file's diff still is that one — a patch that
   * still applies to a changed file could stage what the user did not see.
   */
  async stageHunk(patch: FaithfulPatch, expectedDiff?: { filePath: string; diff: string }): Promise<void> {
    await this._locked("Staging Files", async () => {
      if (expectedDiff) await this._assertWorkingDiff(expectedDiff.filePath, false, expectedDiff.diff, HUNK_CHANGED);
      await this._applyPatch(patch, ["--cached"]);
    });
  }

  async unstageHunk(patch: FaithfulPatch, expectedDiff?: { filePath: string; diff: string }): Promise<void> {
    await this._locked("Unstaging Files", async () => {
      if (expectedDiff) await this._assertWorkingDiff(expectedDiff.filePath, true, expectedDiff.diff, HUNK_CHANGED);
      await this._applyPatch(patch, ["--cached", "--reverse"]);
    });
  }

  /** The file's diff (the preview's command) is still `expected`; else `message` is thrown. */
  private async _assertWorkingDiff(filePath: string, staged: boolean, expected: string, message: string): Promise<void> {
    if ((await this.getWorkingDiff(filePath, staged)) !== expected) throw new Error(message);
  }

  /**
   * A hunk of the Commit view's diff preview (`patchText`: the file header and one hunk of
   * getWorkingDiff's text, as the webview has it) as Git's bytes: the text went through the webview
   * decoded as UTF-8, where a Latin-1 or GBK byte became a replacement character, so the hunk that
   * has this text in Git's diff now is applied, byte for byte. Throws when there is none (the diff
   * changed since the preview).
   */
  async hunkPatch(filePath: string, staged: boolean, patchText: string): Promise<FaithfulPatch> {
    const bytes = await this.gitBuffer(this._workingDiffArgs(filePath, staged));
    const diff = bytes.toString("latin1");
    if (isBinaryDiff(diff)) throw new LosslessContentError(binaryDiffMessage(filePath));
    for (const hunk of diffHunkPatches(diff)) {
      const patch = fromByteString(hunk);
      if (patch.toString("utf8") === patchText) return verbatimPatch(patch);
    }
    throw new Error("The file changed since this preview. Refresh and select the lines again.");
  }

  /** `patch`: bytes made by Git or from Git's bytes (FaithfulPatch). */
  private async _applyPatch(patch: FaithfulPatch, extraArgs: string[]): Promise<void> {
    assertFaithful(patch, "Applying a patch");
    return this._locked("Apply patch", async () => {
      // Write patch to a temp file to avoid shell injection via stdin
      const tmpFile = path.join(
        resolveGitDir(this._workspaceRoot),
        `.intellij-git-patch-${crypto.randomBytes(8).toString("hex")}.patch`,
      );
      worktreeFs.writeFileSync(this._workspaceRoot, tmpFile, patch);
      try {
        await this.git(["apply", ...extraArgs, tmpFile]);
      } finally {
        try {
          worktreeFs.unlinkSync(this._workspaceRoot, tmpFile);
        } catch {
          /* ignore cleanup error */
        }
      }
    });
  }

  /** The shelved change of a file: its bytes as Git wrote them. */
  async getShelfPatch(filePath: string): Promise<Buffer> {
    const paths = await this._pathsWithRenameSources([filePath]);
    return this.gitBuffer(["diff", "--binary", "HEAD", "--", ...literalPathspecs(paths)]);
  }

  // ── Cherry-pick / Revert / Reset ──

  async cherryPick(hash: string): Promise<void> {
    await this.git(["cherry-pick", await this.safeRev(hash)]);
  }

  async revertCommit(hash: string): Promise<void> {
    await this.git(["revert", "--no-edit", await this.safeRev(hash)]);
  }

  /** GitRevertAction for several commits: `hashes` newest first, one revert commit each. */
  async revertCommits(hashes: string[]): Promise<void> {
    await this.git(["revert", "--no-edit", ...(await this.safeRevs(hashes))]);
  }

  /**
   * VcsBundle "Get from Revision" (GetVersionAction): write the files as they
   * are at `hash` into the working tree only. The index is left alone, and a
   * file the revision does not have is deleted locally. All the files in one holding of the
   * repository's lock (the deletions too: worktreeFs), after any operation holding it.
   */
  async extractChangesFromCommit(
    hash: string,
    filePaths: string[],
  ): Promise<void> {
    return this._locked("Get from Revision", async () => {
      for (const filePath of filePaths) {
        // An unreadable revision throws here: only a confirmed absence deletes.
        if (await this._treeEntry(hash, filePath)) {
          await this.git(["restore", `--source=${hash}`, "--worktree", "--", ...literalPathspecs([filePath])]);
        } else {
          await worktreeFs.rm(this._workspaceRoot, await this._worktreePath(filePath), { force: true });
        }
      }
    });
  }

  /**
   * GetVersionAction on a file history row: the revision's content (read at
   * the path the file had then) replaces the current file.
   */
  async getFileFromRevision(hash: string, revisionPath: string, targetPath: string): Promise<void> {
    return this._locked("Get from Revision", async () => {
      if (revisionPath === targetPath) {
        await this.extractChangesFromCommit(hash, [targetPath]);
        return;
      }
      const entry = await this._treeEntry(hash, revisionPath);
      const target = await this._worktreePath(targetPath);
      if (!entry) {
        await worktreeFs.rm(this._workspaceRoot, target, { force: true });
        return;
      }
      if (entry.mode === "160000") throw new Error(`${revisionPath} is a submodule in ${hash.slice(0, 8)}`);
      // Read everything before touching the working tree: a failure keeps the file.
      const { stdout: content } = await execFileAsync(gitExecutable(), ["cat-file", "blob", await this.safeRev(entry.oid)], {
        cwd: this._workspaceRoot,
        maxBuffer: MAX_BUFFER,
        encoding: "buffer",
      }) as unknown as { stdout: Buffer };
      await worktreeFs.mkdir(this._workspaceRoot, path.dirname(target), { recursive: true });
      // Write a temporary entry next to the target, then rename it over the
      // target: rename replaces the entry itself (never what a symbolic link
      // points to), and any failure before it leaves the original untouched.
      const temporary = path.join(path.dirname(target), `.${path.basename(target)}.intellij-git-${crypto.randomBytes(6).toString("hex")}`);
      try {
        if (entry.mode === "120000") {
          await worktreeFs.symlink(this._workspaceRoot, content.toString("utf8"), temporary);
        } else {
          await worktreeFs.writeFile(this._workspaceRoot, temporary, content, { mode: entry.mode === "100755" ? 0o755 : 0o644, flag: "wx" });
        }
        await worktreeFs.rename(this._workspaceRoot, temporary, target);
      } catch (error) {
        await worktreeFs.rm(this._workspaceRoot, temporary, { force: true }).catch(() => undefined);
        throw error;
      }
    });
  }

  /**
   * The tree entry of `filePath` in `revision`, or undefined when the
   * revision has no such path. An invalid revision or a Git failure throws.
   */
  private async _treeEntry(revision: string, filePath: string): Promise<{ mode: string; oid: string } | undefined> {
    const commit = (await this.git(["rev-parse", "--verify", `${await this.safeRev(revision)}^{commit}`])).trim();
    // ls-tree matches its paths literally (no glob magic).
    const output = await this.git(["ls-tree", "-z", "--full-tree", commit, "--", filePath]);
    for (const record of output.split("\0")) {
      const match = record.match(/^(\d+) \w+ ([0-9a-f]+)\t([\s\S]*)$/);
      if (match && match[3] === filePath) return { mode: match[1], oid: match[2] };
    }
    return undefined;
  }

  /**
   * Absolute path of a repository-relative path, refusing one that leaves the
   * repository directly or through a symbolic link in its parent directories.
   */
  private async _worktreePath(filePath: string): Promise<string> {
    const root = path.resolve(this._workspaceRoot);
    const absolute = path.resolve(root, filePath);
    if (!absolute.startsWith(root + path.sep)) throw new Error(`Path outside the repository: ${filePath}`);
    const realRoot = await fs.promises.realpath(root);
    let parent = path.dirname(absolute);
    // lstat: a dangling link among the parents is an entry too, and must not be skipped (it
    // cannot be resolved, so the path is refused below).
    while (!worktreeEntryExists(parent) && parent.startsWith(root + path.sep)) parent = path.dirname(parent);
    const realParent = await fs.promises.realpath(parent).catch(() => {
      throw new Error(`Path through a broken symbolic link: ${filePath}`);
    });
    if (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep)) {
      throw new Error(`Path outside the repository: ${filePath}`);
    }
    return absolute;
  }

  /**
   * Whether the repository-relative `filePath` is an existing regular file
   * (not a symbolic link) whose real path, and its parent directory's, lie
   * inside the repository's real root: the check before rewriting a working
   * tree file in place, which would otherwise follow a link out of the
   * repository.
   */
  private async _isRegularFileInsideRepository(filePath: string): Promise<boolean> {
    try {
      const absolute = await this._worktreePath(filePath);
      if (!(await fs.promises.lstat(absolute)).isFile()) return false;
      const realRoot = await fs.promises.realpath(this._workspaceRoot);
      const inside = (real: string) => real.startsWith(realRoot + path.sep);
      const realParent = await fs.promises.realpath(path.dirname(absolute));
      return inside(await fs.promises.realpath(absolute)) && (realParent === realRoot || inside(realParent));
    } catch {
      return false;
    }
  }

  /**
   * An ignore file about to be appended to must not be a symbolic link
   * leading out of the repository (a committed `.gitignore` link would make
   * "Add to .gitignore" change a file elsewhere).
   */
  private async _assertIgnoreFileInsideRepository(file: string): Promise<void> {
    const stat = await fs.promises.lstat(file).catch(() => undefined);
    if (!stat?.isSymbolicLink()) return;
    const realRoot = await fs.promises.realpath(this._workspaceRoot);
    const real = await fs.promises.realpath(file).catch(() => "");
    if (!real.startsWith(realRoot + path.sep)) throw new Error(`${file} links outside the repository`);
  }

  /**
   * GitLocalCommitCompareInfo.copyChangesFromBranch: a local path the branch
   * lacks (or holds under another name) is deleted, and the branch path is
   * checked out and staged.
   */
  async getFilesFromBranch(
    branch: string,
    changes: Array<{ currentPath?: string; branchPath?: string }>,
  ): Promise<void> {
    return this._locked("Get from Branch", async () => {
      const toCheckout = [...new Set(changes.flatMap((change) => change.branchPath ? [change.branchPath] : []))];
      const toDelete = [...new Set(changes.flatMap((change) =>
        change.currentPath && change.currentPath !== change.branchPath ? [change.currentPath] : []))]
        .filter((filePath) => !toCheckout.includes(filePath));
      // Every branch path must exist before anything changes, and the checkout
      // runs first: a failure leaves the local files and their staged state.
      for (const filePath of toCheckout) {
        if (!(await this._treeEntry(branch, filePath))) {
          throw new Error(`'${filePath}' does not exist in ${branch}`);
        }
      }
      const deletePaths = await Promise.all(toDelete.map((filePath) => this._worktreePath(filePath)));
      if (toCheckout.length > 0) {
        await this.git(["checkout", await this.safeRev(branch), "--", ...literalPathspecs(toCheckout)]);
      }
      if (toDelete.length > 0) {
        await this.git(["rm", "-r", "-f", "-q", "--ignore-unmatch", "--", ...literalPathspecs(toDelete)]);
        // Untracked files are not matched by git rm.
        for (const absolute of deletePaths) await worktreeFs.rm(this._workspaceRoot, absolute, { force: true });
      }
    });
  }

  /** The given repo-relative paths that differ from HEAD or are untracked. */
  async getLocallyModifiedPaths(filePaths: string[]): Promise<string[]> {
    if (filePaths.length === 0) return [];
    const output = await this.git([
      "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...literalPathspecs(filePaths),
    ]);
    const changed = new Set<string>();
    const tokens = output.split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const entry = tokens[i];
      if (entry.length < 4) continue;
      changed.add(entry.slice(3));
      // Renames and copies are followed by their source path.
      if (/[RC]/.test(entry.slice(0, 2))) changed.add(tokens[++i] ?? "");
    }
    return filePaths.filter((filePath) => changed.has(filePath));
  }

  async resetToCommit(
    hash: string,
    mode: "soft" | "mixed" | "hard",
  ): Promise<void> {
    await this.git(["reset", `--${mode}`, await this.safeRev(hash)]);
  }

  async createTag(name: string, hash: string): Promise<void> {
    await this.git(["tag", "--", name, hash]);
  }

  // ── Authors ──

  async getAuthors(): Promise<string[]> {
    const output = await this.git(["shortlog", "-sn", "--all", "--no-merges"]);
    return output
      .split("\n")
      .filter(Boolean)
      .map((line) => line.replace(/^\s*\d+\s+/, "").trim());
  }

  // ── Repo Info ──

  async isGitRepo(): Promise<boolean> {
    try {
      await this.git(["rev-parse", "--is-inside-work-tree"]);
      return true;
    } catch {
      return false;
    }
  }

  async getCurrentBranch(): Promise<string> {
    let output: string;
    try {
      output = await this.git(["rev-parse", "--abbrev-ref", "HEAD"]);
    } catch (error) {
      const unborn = await this._unbornBranch();
      if (unborn) return unborn;
      throw error;
    }
    return output.trim();
  }

  /**
   * The branch HEAD points to while it has no commit yet (Repository.isFresh),
   * else undefined. `rev-parse --abbrev-ref HEAD` fails there.
   */
  private async _unbornBranch(): Promise<string | undefined> {
    if (await this.isFresh().catch(() => false)) {
      const branch = (await this.gitAllowNonZero(["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "")).trim();
      return branch || undefined;
    }
    return undefined;
  }

  /** Repository.isFresh: HEAD does not point to a commit yet. */
  async isFresh(): Promise<boolean> {
    return !(await this._hasHead());
  }

  /**
   * Cheap fetcher for the current branch's ahead/behind vs its upstream.
   * Avoids re-running for-each-ref over every branch — three small commands.
   * If there's no upstream configured, returns ahead/behind of 0 and undefined upstream.
   */
  async getCurrentBranchSync(): Promise<{
    branch: string;
    ahead: number;
    behind: number;
    upstream?: string;
  }> {
    let branch = "";
    try {
      branch = (await this.git(["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    } catch {
      return { branch: (await this._unbornBranch()) ?? "", ahead: 0, behind: 0, upstream: undefined };
    }
    if (!branch || branch === "HEAD") {
      return { branch, ahead: 0, behind: 0, upstream: undefined };
    }

    let upstream: string | undefined;
    try {
      const out = (
        await this.git(["rev-parse", "--abbrev-ref", `${await this.safeRev(branch)}@{upstream}`])
      ).trim();
      upstream = out || undefined;
    } catch {
      upstream = undefined;
    }
    if (!upstream) {
      return { branch, ahead: 0, behind: 0, upstream: undefined };
    }

    try {
      const out = (
        await this.git([
          "rev-list",
          "--left-right",
          "--count",
          `${await this.safeRev(upstream)}...HEAD`,
        ])
      ).trim();
      // Format: "<behind>\t<ahead>"
      const parts = out.split(/\s+/);
      const behind = parseInt(parts[0] || "0", 10) || 0;
      const ahead = parseInt(parts[1] || "0", 10) || 0;
      return { branch, ahead, behind, upstream };
    } catch {
      return { branch, ahead: 0, behind: 0, upstream };
    }
  }

  // ── Single Commit Detail ──

  async getCommitDetail(
    hash: string,
  ): Promise<{ commits: CommitInfo[]; hasMore: boolean }> {
    const format = LOG_FORMAT_WITH_COMMITTER;
    const args = ["log", `--format=${format}`, "--decorate=full", "--max-count=1", await this.safeRev(hash), "--"];
    const output = await this.git(args);
    const records = output.split(RECORD_SEP).filter((r) => r.trim());

    const commits: CommitInfo[] = [];
    for (const record of records) {
      const commit = this._parseLogRecord(record, true);
      if (commit) {
        commits.push(commit);
      }
    }
    return { commits, hasMore: false };
  }

  // ── Commit Message Template ──

  async getCommitMessageTemplate(): Promise<string> {
    // Check git config for commit.template
    try {
      const templatePath = (
        await this.git(["config", "--get", "commit.template"])
      ).trim();
      if (templatePath) {
        const resolved = templatePath.startsWith("~")
          ? path.join(process.env.HOME || "", templatePath.substring(1))
          : path.isAbsolute(templatePath)
            ? templatePath
            : path.join(this._workspaceRoot, templatePath);
        if (fs.existsSync(resolved)) {
          return fs.readFileSync(resolved, "utf-8");
        }
      }
    } catch {
      // No template configured
    }
    // Check for .gitmessage in workspace root
    const localTemplate = path.join(this._workspaceRoot, ".gitmessage");
    if (fs.existsSync(localTemplate)) {
      return fs.readFileSync(localTemplate, "utf-8");
    }
    return "";
  }

  // ── Stash ──

  async stashList(): Promise<StashEntry[]> {
    try {
      const output = await this.git([
        "stash",
        "list",
        "--format=%gd\x1f%H\x1f%s\x1f%aI",
      ]);
      return output
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [ref, hash, message, date] = line.split("\x1f");
          const indexMatch = ref.match(/stash@\{(\d+)\}/);
          return {
            index: indexMatch ? parseInt(indexMatch[1], 10) : 0,
            ref,
            hash,
            message,
            date,
          };
        });
    } catch {
      return [];
    }
  }

  /**
   * `includeUntracked`: GitStashSilentlyAction stashes tracked changes only
   * (createStashHandler(project, root)), GitStageStashFilesAction passes -u.
   * Callers that leave it out get untracked files when there are any.
   */
  async stashPush(message?: string, filePaths?: string[], includeUntracked?: boolean): Promise<void> {
    await this._enqueueStashOperation(() => this._stashPush(message, filePaths, includeUntracked));
  }

  private async _stashPush(message?: string, filePaths?: string[], includeUntracked?: boolean): Promise<void> {
    const args = ["stash", "push"];
    let shouldIncludeUntracked = includeUntracked;
    if (shouldIncludeUntracked === undefined) {
      const { unstaged } = await this.getStatus();
      const untrackedPaths = new Set(
        unstaged
          .filter((file) => file.status === "untracked")
          .map((file) => file.path),
      );
      shouldIncludeUntracked =
        !filePaths || filePaths.length === 0
          ? untrackedPaths.size > 0
          : filePaths.some((filePath) => untrackedPaths.has(filePath));
    }
    if (shouldIncludeUntracked) {
      args.push("--include-untracked");
    }
    if (message) {
      args.push("-m", message);
    }
    if (filePaths && filePaths.length > 0) {
      args.push("--", ...literalPathspecs(filePaths));
    }
    await this.git(args);
  }

  /**
   * `git stash pop`. A stash known by its commit is applied by it and then dropped by
   * savedStash.dropStash, which checks it dropped that very entry (stash@{n} can shift between
   * looking it up and dropping it). Returns a warning when the changes were applied but the
   * entry could not be cleaned up.
   */
  async stashPop(index: number = 0, hash?: string): Promise<string | undefined> {
    let warning: string | undefined;
    await this._enqueueStashOperation(async () => {
      const ref = await this.safeRev(await this._resolveStashRef(index, hash));
      if (!hash) {
        await this.git(["stash", "pop", ref]);
        return;
      }
      // A failure (conflicts included) keeps the entry, as pop does.
      await this.git(["stash", "apply", await this.safeRev(hash)]);
      warning = this._stashCleanupWarning(await dropStash(this, hash), hash);
    });
    return warning;
  }

  async stashApply(index: number = 0, hash?: string): Promise<void> {
    await this._enqueueStashOperation(async () => {
      const ref = await this._resolveStashRef(index, hash);
      await this.git(["stash", "apply", await this.safeRev(hash || ref)]);
    });
  }

  async stashDrop(index: number, hash?: string): Promise<void> {
    await this._enqueueStashOperation(async () => {
      const ref = await this.safeRev(await this._resolveStashRef(index, hash));
      if (!hash) {
        await this.git(["stash", "drop", ref]);
        return;
      }
      const problem = dropProblemText(await dropStash(this, hash), hash);
      if (problem) throw new Error(problem);
    });
  }

  /** Restores (applies by its commit, then drops) an entry this plugin saved: savedStash.restoreFromStash. */
  async restoreSavedStash(stash: SavedStash, options: { index: boolean } = { index: false }): Promise<StashRestore> {
    let outcome: StashRestore = { kind: "failed", reason: "" };
    await this._enqueueStashOperation(async () => {
      outcome = await restoreFromStash(this, stash, options);
    });
    return outcome;
  }

  /** "Stash applied, but …" for a pop whose entry could not be dropped cleanly. */
  private _stashCleanupWarning(drop: StashDrop, hash: string): string | undefined {
    const problem = dropProblemText(drop, hash);
    return problem && `The stash was applied. ${problem}`;
  }

  async stashClear(): Promise<void> {
    await this._enqueueStashOperation(async () => {
      await this.git(["stash", "clear"]);
    });
  }

  private async _resolveStashRef(index: number, hash?: string): Promise<string> {
    if (!Number.isInteger(index) || index < 0) throw new Error("Invalid stash index");
    if (!hash) return `stash@{${index}}`;
    const entry = (await this.stashList()).find((stash) => stash.hash === hash);
    if (!entry) throw new Error("The selected stash no longer exists. Refresh and retry.");
    return entry.ref;
  }

  private async _enqueueStashOperation(operation: () => Promise<void>): Promise<void> {
    // The repository's lock first (a stash operation changes the working tree and index too; Git
    // stash, activity.name.stash), then the queue of the stash list: never the other way round, so
    // an operation holding the lock that runs a stash operation cannot wait for one waiting for it.
    await withRepositoryLock(this._workspaceRoot, "Git stash", () => this._enqueueStashListOperation(operation));
  }

  private async _enqueueStashListOperation(operation: () => Promise<void>): Promise<void> {
    // Linked worktrees share refs/stash even though they have separate indexes.
    const key = path.resolve(resolveGitCommonDir(this._workspaceRoot));
    const previous = GitService._stashQueues.get(key) ?? Promise.resolve();
    const current = previous.then(operation);
    const settled = current.catch(() => undefined);
    GitService._stashQueues.set(key, settled);
    try {
      await current;
    } finally {
      if (GitService._stashQueues.get(key) === settled) {
        GitService._stashQueues.delete(key);
      }
    }
  }

  async stashShow(index: number = 0): Promise<FileChange[]> {
    const output = await this.git([
      "stash",
      "show",
      "--name-status",
      "-z",
      `stash@{${index}}`,
    ]);
    return this._parseNameStatus(output, false);
  }

  /**
   * GitStashOperations.loadStashChanges for the Stash tab: the stash against
   * its base commit, then the changes of its index commit and its untracked
   * files commit, each tagged with its capitalized subject up to ":"
   * ("Index on main", "Untracked files on main"; GitStashProvider.StashObject).
   */
  async getStashChanges(hash: string): Promise<StashChangeGroup[]> {
    const [, base, indexCommit, untrackedCommit] = (await this.git(["rev-list", "--parents", "-n", "1", await this.safeRev(hash)]))
      .trim().split(/\s+/);
    if (!base) throw new Error(`Could not load changes of stash ${hash}`);
    const changes = async (from: string, to: string) => this._parseNameStatus(
      await this.git(["diff", "--name-status", "-z", "-M", "--no-ext-diff", ...(await this.safeRevs([from, to])), "--"]), false);
    const tag = async (commit: string) => {
      const subject = (await this.git(["log", "-1", "--format=%s", await this.safeRev(commit), "--"])).trim();
      const prefix = subject.split(":")[0].trim();
      return prefix.charAt(0).toUpperCase() + prefix.slice(1);
    };
    const groups: StashChangeGroup[] = [{ leftRef: base, rightRef: hash, files: await changes(base, hash) }];
    if (indexCommit) {
      const files = await changes(base, indexCommit);
      if (files.length > 0) groups.push({ tag: await tag(indexCommit), leftRef: base, rightRef: indexCommit, files });
    }
    if (untrackedCommit) {
      const files = (await this.git(["ls-tree", "-r", "-z", "--name-only", untrackedCommit]))
        .split("\0").filter(Boolean)
        .map((filePath): FileChange => ({ path: filePath, status: "added", staged: false }));
      if (files.length > 0) groups.push({ tag: await tag(untrackedCommit), leftRef: "__empty__", rightRef: untrackedCommit, files });
    }
    return groups;
  }

  // ── Uncommit / Reword / Squash / Drop  ──

  /**
   * GitUncommitAction: GitResetOperation SOFT to the parent of `head` — commit.getParents().getFirst(),
   * by its hash, never `HEAD~1` (another commit's parent once HEAD moved after the check). Git's own
   * `git reset --soft <parent>` does the reset and everything it implies (ORIG_HEAD, the reflog,
   * the state a cherry-pick/revert/merge left, refusing in the middle of a merge); its errors are
   * reported as they are.
   * Protection against this extension's own operations only: in one task holding the repository's
   * lock, HEAD is read after the last wait and must be `head` (a commit of this extension that was
   * running when Undo Commit was asked for finishes first and makes another HEAD), else
   * CommitNotLastError and nothing is changed. A Git command run from a terminal at the same moment is
   * not guarded against (as in IntelliJ, which checks the commit when the action is invoked).
   */
  async uncommit(head: string): Promise<void> {
    return this._locked("Git undo commit", async () => {
      const commit = (await this.git(["rev-parse", "--verify", `${await this.safeRev(head)}^{commit}`])).trim();
      const parent = (await this.git(["rev-parse", "--verify", `${commit}~1^{commit}`])).trim();
      const now = (await this.gitAllowNonZero(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).trim();
      // After the last wait: HEAD is the commit checked, else nothing is changed.
      if (now !== commit) throw new CommitNotLastError(now);
      await this.git(["reset", "--soft", parent]);
    });
  }

  async rewordCommit(hash: string, newMessage: string): Promise<void> {
    return this._locked("Git rebase", async () => {
      // One HEAD snapshot for the check and the choice (amend or rebase); `git commit --amend` /
      // `git rebase -i` then read HEAD themselves (inside the lock: only a terminal can move it).
      const headHash = (await this.git(["rev-parse", "HEAD"])).trim();
      await this._assertCommitOnCurrentBranch(hash, "reword", headHash);
      // For HEAD commit, use amend
      if (hash === headHash || headHash.startsWith(hash.toLowerCase())) {
        // --only without paths: change the message, never fold staged changes in.
        await this.git(["commit", "--amend", "--only", "--allow-empty", "--no-verify", "-m", newMessage]);
      } else {
        const gitDir = resolveGitDir(this._workspaceRoot);
        const suffix = crypto.randomBytes(8).toString("hex");
        const sequenceEditorPath = path.join(
          gitDir,
          `intellij-git-sequence-editor-${suffix}.sh`,
        );
        const messageEditorPath = path.join(
          gitDir,
          `intellij-git-message-editor-${suffix}.sh`,
        );
        const messagePath = path.join(
          gitDir,
          `intellij-git-reword-message-${suffix}.txt`,
        );
        const sequenceEditorScript = [
          "#!/bin/sh",
          'todo_path=$1',
          'tmp_path="${todo_path}.intellij-git.$$"',
          'target_hash=${INTELLIJ_GIT_REWORD_HASH-}',
          ': > "$tmp_path" || exit 1',
          'while IFS= read -r line || [ -n "$line" ]; do',
          '  case "$line" in',
          '    pick\\ *)',
          '      rest=${line#pick }',
          '      abbreviated=${rest%% *}',
          '      case "$target_hash" in',
          '        "$abbreviated"*) line="reword $rest" ;;',
          "      esac",
          "      ;;",
          "  esac",
          '  printf \'%s\\n\' "$line" >> "$tmp_path" || exit 1',
          'done < "$todo_path"',
          'mv "$tmp_path" "$todo_path"',
        ].join("\n");
        const messageEditorScript = [
          "#!/bin/sh",
          'cat "$INTELLIJ_GIT_REWORD_MESSAGE_FILE" > "$1"',
        ].join("\n");
        worktreeFs.writeFileSync(this._workspaceRoot, sequenceEditorPath, sequenceEditorScript, "utf-8");
        worktreeFs.writeFileSync(this._workspaceRoot, messageEditorPath, messageEditorScript, "utf-8");
        worktreeFs.writeFileSync(this._workspaceRoot, messagePath, newMessage, "utf-8");
        try {
          const sequenceEditorCommand = this._shellEditorCommand(sequenceEditorPath);
          const messageEditorCommand = this._shellEditorCommand(messageEditorPath);
          await this.git(["rebase", "-i", "--rebase-merges", "--", `${await this.safeRev(hash)}~1`], undefined, {
            GIT_SEQUENCE_EDITOR: sequenceEditorCommand,
            GIT_EDITOR: messageEditorCommand,
            INTELLIJ_GIT_REWORD_HASH: hash,
            INTELLIJ_GIT_REWORD_MESSAGE_FILE: messagePath,
          });
        } finally {
          for (const tempPath of [sequenceEditorPath, messageEditorPath, messagePath]) {
            try {
              worktreeFs.unlinkSync(this._workspaceRoot, tempPath);
            } catch {
              /* ignore */
            }
          }
        }
      }
    });
  }

  /**
   * `options`: the changes of the amend! commit as for `commit` — in changelists mode only the
   * included paths (`only`), some files with only some of their lines (`partial`).
   */
  async createAmendFixup(
    targetHash: string,
    stagedMessage?: string,
    options: Pick<CommitOptions, "only" | "partial" | "remove"> = {},
  ): Promise<void> {
    return this._locked("Commit changes", async () => {
      if (!/^[a-f0-9]{4,40}$/i.test(targetHash)) {
        throw new Error(`Invalid commit hash: ${targetHash}`);
      }
      await this._assertCommitOnCurrentBranch(targetHash, "amend");
      const fixup = async (env: Record<string, string>) => {
        const args = ["commit", `--fixup=amend:${targetHash}`];
        if (this._needsTemporaryIndex(options)) {
          await this._commitPartialChanges(args, options, options.partial ?? {}, env);
        } else {
          await this.git([...args, ...this._commitOptionArgs(options)], undefined, env);
        }
      };
      // `-m` cannot be combined with `--fixup=amend`. Keep Git's generated
      // `amend! <subject>` marker and replace only the autosquash message body.
      // A tiny shell editor avoids launching the much heavier extension-host
      // Node binary from inside Git, which can stall under high process load.
      if (stagedMessage === undefined) {
        await fixup({ GIT_EDITOR: ":" });
        return;
      }

      const gitDir = resolveGitDir(this._workspaceRoot);
      const suffix = crypto.randomBytes(8).toString("hex");
      const editorPath = path.join(gitDir, `intellij-git-amend-editor-${suffix}.sh`);
      const messagePath = path.join(gitDir, `intellij-git-amend-message-${suffix}.txt`);
      const editorScript = [
        "#!/bin/sh",
        'message_path=$1',
        'tmp_path="${message_path}.intellij-git.$$"',
        'IFS= read -r marker < "$message_path" || exit 1',
        "{",
        '  printf \'%s\\n\\n\' "$marker"',
        '  cat "$INTELLIJ_GIT_AMEND_MESSAGE_FILE"',
        "  printf '\\n'",
        '} > "$tmp_path" || exit 1',
        'mv "$tmp_path" "$message_path"',
      ].join("\n");
      worktreeFs.writeFileSync(this._workspaceRoot, editorPath, editorScript, "utf-8");
      worktreeFs.writeFileSync(this._workspaceRoot, messagePath, stagedMessage, "utf-8");
      try {
        const env: Record<string, string> = {
          GIT_EDITOR: this._shellEditorCommand(editorPath),
          INTELLIJ_GIT_AMEND_MESSAGE_FILE: messagePath,
        };
        await fixup(env);
      } finally {
        try {
          worktreeFs.unlinkSync(this._workspaceRoot, editorPath);
        } catch {
          /* ignore */
        }
        try {
          worktreeFs.unlinkSync(this._workspaceRoot, messagePath);
        } catch {
          /* ignore */
        }
      }
    });
  }

  async squashCommits(hashes: string[], message?: string): Promise<void> {
    return this._locked("Git rebase", async () => {
      if (hashes.length < 2) {
        throw new Error("Need at least 2 commits to squash");
      }
      // Sort by commit order (oldest first). Reset to the PARENT of the oldest
      // commit so that all selected commits become staged changes.
      const oldest = await this.safeRev(hashes[hashes.length - 1]);
      await this.git(["reset", "--soft", `${oldest}~1`]);
      if (message) {
        await this.git(["commit", "-m", message]);
      } else {
        await this.git(["commit", `--reuse-message=${hashes[0]}`]);
      }
    });
  }

  async dropCommit(hash: string): Promise<void> {
    return this._locked("Git rebase", async () => {
      await this._assertCommitOnCurrentBranch(hash, "drop");
      await this.git(["rebase", "--onto", `${hash}~1`, "--", hash]);
    });
  }

  async fixupCommit(hash: string): Promise<void> {
    await this.git(["commit", `--fixup=${hash}`]);
  }

  async createSquashCommit(hash: string): Promise<void> {
    await this.git(["commit", `--squash=${hash}`]);
  }

  // ── Cherry-pick / Rebase / Merge continuations ──

  async cherryPickContinue(): Promise<void> {
    await this.git(["cherry-pick", "--continue"]);
  }

  async cherryPickAbort(): Promise<void> {
    return this._freezing("Git Abort", async () => {
      await this.git(["cherry-pick", "--abort"]);
    });
  }

  async rebaseContinue(): Promise<void> {
    return this._freezing("Git Rebase", async () => {
      await this.git(["rebase", "--continue"]);
    });
  }

  async rebaseAbort(): Promise<void> {
    return this._freezing("Git Rebase", async () => {
      await this.git(["rebase", "--abort"]);
    });
  }

  async rebaseSkip(): Promise<void> {
    return this._freezing("Git Rebase", async () => {
      await this.git(["rebase", "--skip"]);
    });
  }

  async mergeAbort(): Promise<void> {
    return this._freezing("Git Abort", async () => {
      await this.git(["merge", "--abort"]);
    });
  }

  async completeMerge(message?: string): Promise<string> {
    const args = ["commit"];
    if (message?.trim()) {
      args.push("-m", message.trim());
    } else {
      args.push("--no-edit");
    }
    return this.git(args);
  }

  async revertContinue(): Promise<void> {
    await this.git(["revert", "--continue"]);
  }

  async revertAbort(): Promise<void> {
    return this._freezing("Git Abort", async () => {
      await this.git(["revert", "--abort"]);
    });
  }

  // ── Tags (extended) ──

  async createAnnotatedTag(
    name: string,
    hash: string,
    message: string,
  ): Promise<void> {
    await this.git(["tag", "-a", "-m", message, "--", name, hash]);
  }

  async deleteTag(name: string): Promise<void> {
    await this.git(["tag", "-d", "--", name]);
  }

  async pushTag(tagName: string, remote: string = "origin"): Promise<void> {
    await this.git(["push", "--", remote, `refs/tags/${tagName}`]);
  }

  async pushAllTags(remote: string = "origin"): Promise<void> {
    await this.git(["push", "--tags", "--", remote]);
  }

  async deleteRemoteTag(
    tagName: string,
    remote: string = "origin",
  ): Promise<void> {
    await this.git(["push", "--delete", "--", remote, `refs/tags/${tagName}`]);
  }

  // ── Remotes ──

  async getRemoteUrls(): Promise<
    { name: string; fetchUrl: string; pushUrl: string }[]
  > {
    const output = await this.git(["remote", "-v"]);
    const remotes = new Map<string, { fetchUrl: string; pushUrl: string }>();
    for (const line of output.split("\n").filter(Boolean)) {
      const match = line.match(/^(\S+)\s+(.+?)\s+\((fetch|push)\)$/);
      if (match) {
        const [, name, url, type] = match;
        if (!remotes.has(name)) {
          remotes.set(name, { fetchUrl: "", pushUrl: "" });
        }
        const entry = remotes.get(name)!;
        if (type === "fetch") {
          entry.fetchUrl = url;
        } else {
          entry.pushUrl = url;
        }
      }
    }
    return Array.from(remotes.entries()).map(([name, urls]) => ({
      name,
      ...urls,
    }));
  }

  async addRemote(name: string, url: string): Promise<void> {
    await this.git(["remote", "add", "--", name, url]);
  }

  async removeRemote(name: string): Promise<void> {
    await this.git(["remote", "remove", "--", name]);
  }

  async renameRemote(oldName: string, newName: string): Promise<void> {
    await this.git(["remote", "rename", "--", oldName, newName]);
  }

  async setRemoteUrl(name: string, url: string): Promise<void> {
    await this.git(["remote", "set-url", "--", name, url]);
  }

  // ── Operation State ──

  getOperationState(): {
    type: "none" | "merge" | "rebase" | "cherry-pick" | "revert";
    detail?: string;
    message?: string;
    /** The branch the operation runs on (IntelliJ "Rebasing {0}", "Merging {0}"). */
    branch?: string;
  } {
    const gitDir = resolveGitDir(this._workspaceRoot);
    const headBranch = (): string | undefined => {
      try {
        const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf-8").trim();
        return head.startsWith("ref: refs/heads/") ? head.slice("ref: refs/heads/".length) : undefined;
      } catch {
        return undefined;
      }
    };
    // Git's prepared message, which IntelliJ puts in the commit message field while an operation
    // is in progress: GitMergeCommitMessageReader joins SQUASH_MSG and MERGE_MSG as they are,
    // "# Conflicts:" lines included (committed unless a commit template asks for --cleanup=strip).
    const preparedMessage = (): string | undefined => {
      const parts = ["SQUASH_MSG", "MERGE_MSG"].map((name) => {
        try {
          const file = path.join(gitDir, name);
          return fs.existsSync(file) ? fs.readFileSync(file, "utf-8").replace(/\r\n/g, "\n").replace(/\s+$/, "") : "";
        } catch {
          return "";
        }
      }).filter(Boolean);
      return parts.length ? parts.join("\n\n") : undefined;
    };
    if (fs.existsSync(path.join(gitDir, "MERGE_HEAD"))) {
      return { type: "merge", message: preparedMessage(), branch: headBranch() };
    }
    if (
      fs.existsSync(path.join(gitDir, "rebase-merge")) ||
      fs.existsSync(path.join(gitDir, "rebase-apply"))
    ) {
      // During squash the message file holds Git's commented template; show
      // the subject of the commit being applied.
      const message =
        this._readMessageFile(path.join(gitDir, "rebase-merge", "message")) ??
        this._readMessageFile(path.join(gitDir, "rebase-apply", "msg"));
      return { type: "rebase", detail: message?.split("\n")[0], branch: this._rebasingBranch() };
    }
    if (fs.existsSync(path.join(gitDir, "CHERRY_PICK_HEAD"))) {
      return { type: "cherry-pick", message: preparedMessage(), branch: headBranch() };
    }
    if (fs.existsSync(path.join(gitDir, "REVERT_HEAD"))) {
      return { type: "revert", message: preparedMessage(), branch: headBranch() };
    }
    return { type: "none" };
  }

  /** Reads a Git message file without comment lines, as `commit --cleanup=strip` would. */
  private _readMessageFile(filePath: string): string | undefined {
    try {
      if (!fs.existsSync(filePath)) return undefined;
      const message = fs
        .readFileSync(filePath, "utf-8")
        .split(/\r?\n/)
        .filter((line) => !line.startsWith("#"))
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      return message || undefined;
    } catch {
      return undefined;
    }
  }

  // ── Conflict Files ──

  async getConflictFiles(): Promise<FileChange[]> {
    const output = await this.git(["diff", "--name-only", "-z", "--diff-filter=U"]);
    return output
      .split("\0")
      .filter(Boolean)
      .map((p) => ({
        path: p,
        status: "conflicted" as FileStatus,
        staged: false,
      }));
  }

  /**
   * The unmerged index entries (mode, blob, stage) of a file. They identify a
   * conflict: once it is resolved, aborted or replaced they change.
   */
  async getUnmergedEntries(filePath: string, env?: Record<string, string>): Promise<string> {
    const output = await this.git(["ls-files", "-u", "-z", "--", ...literalPathspecs([filePath])], undefined, env);
    return output.split("\0").filter(Boolean).sort().join("\n");
  }

  /** The file's `conflict-marker-size` attribute, Git's default 7 otherwise. */
  async getConflictMarkerSize(filePath: string): Promise<number> {
    const output = await this.gitAllowNonZero(["check-attr", "-z", "conflict-marker-size", "--", filePath]);
    const value = parseInt(output.split("\0")[2] ?? "", 10);
    return Number.isInteger(value) && value > 0 ? value : 7;
  }

  /**
   * IntelliJ GitMergeUtil.isReverseRoot: during a rebase "Yours" is the
   * commit being replayed (Git's stage 3) and "Theirs" the rebased base.
   */
  isConflictSidesReversed(): boolean {
    return this.getOperationState().type === "rebase";
  }

  /** `stamp`: accept only while the file is still in that conflict (see {@link getConflictStamp}). */
  async acceptTheirs(filePath: string, stamp?: string): Promise<void> {
    await this._acceptConflictSide(filePath, this.isConflictSidesReversed() ? 2 : 3, stamp);
  }

  async acceptYours(filePath: string, stamp?: string): Promise<void> {
    await this._acceptConflictSide(filePath, this.isConflictSidesReversed() ? 3 : 2, stamp);
  }

  /**
   * IntelliJ GitMergeUtil.acceptOneVersion + markConflictResolved: check out
   * the chosen stage, or remove the file when that side deleted it.
   */
  private async _acceptConflictSide(filePath: string, stage: 2 | 3, stamp?: string): Promise<void> {
    await this._withIndexLock("Resolve Conflicts", async (env) => {
      if (stamp !== undefined) await this.assertConflictUnchanged(filePath, stamp, env);
      await this._acceptConflictSideLocked(filePath, stage, env);
    });
  }

  private async _acceptConflictSideLocked(filePath: string, stage: 2 | 3, env: Record<string, string>): Promise<void> {
    const entries = await this.getUnmergedEntries(filePath, env);
    if (!entries) throw new Error(`${filePath} has no unresolved conflict`);
    const stages = new Map(
      entries.split("\n").map((entry) => {
        const [mode, oid, entryStage] = entry.split("\t")[0].split(" ");
        return [entryStage, { mode, oid }] as const;
      }),
    );
    const pathspec = literalPathspecs([filePath]);
    const chosen = stages.get(String(stage));
    if (chosen?.mode === "160000") {
      // A submodule: record the chosen commit (checkout --ours/--theirs cannot).
      await this.git(["update-index", "--cacheinfo", `160000,${chosen.oid},${filePath}`], undefined, env);
    } else if (chosen) {
      await this.git(["checkout", stage === 2 ? "--ours" : "--theirs", "--", ...pathspec], undefined, env);
      await this.git(["add", "--", ...pathspec], undefined, env);
    } else {
      await this.git(["rm", "--quiet", "--force", "--", ...pathspec], undefined, env);
    }
  }

  /**
   * Runs `task` holding Git's own index lock, the way Git commands change the
   * index (lockfile.c: `index.lock` created exclusively, the new index written
   * into it and renamed over the index): Git commands of the task work on a
   * copy (GIT_INDEX_FILE in `env`) that replaces the index at the end.
   * Meanwhile no other Git command can change the index or the conflicted files
   * (theirs fails with "index.lock: File exists"), so a check made in the task
   * stays true while the task writes. An index.lock that exists already is
   * another process's: Git's refusal, nothing changed. Every check of the real
   * index followed by a write of it goes through here (d25IndexLockScan).
   * A split index (core.splitIndex: the index names a shared index file) is
   * refused rather than copied: its copy would not be the index Git reads.
   * The lock is removed (or renamed over the index) only while it is still the
   * file this call created — never another process's.
   */
  private async _withIndexLock<T>(what: string, task: (env: Record<string, string>) => Promise<T>): Promise<T> {
    return this._locked(what, async () => {
      const root = this._workspaceRoot;
      const gitDir = resolveGitDir(root);
      const indexPath = path.join(gitDir, "index");
      const lockPath = `${indexPath}.lock`;
      let lock: fs.promises.FileHandle | undefined;
      try {
        lock = await worktreeFs.open(root, lockPath, "wx");
      } catch (error: any) {
        if (error?.code === "EEXIST") throw new IndexLockedError(lockPath);
        throw error;
      }
      const ours = (await lock.stat()).ino;
      const stillOurs = () => {
        try {
          return fs.lstatSync(lockPath).ino === ours;
        } catch {
          return false;
        }
      };
      const copy = path.join(gitDir, `index.intellij-merge-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
      let committed = false;
      try {
        // A split index is never written as a copy (the copy's link to the shared index would be another file's).
        const shared = (await this.gitAllowNonZero(["rev-parse", "--shared-index-path"]).catch(() => "")).trim();
        if (shared && !shared.startsWith("--")) {
          throw new Error(`The index of ${root} is a split index (core.splitIndex), which this extension does not write: nothing was changed. Run "git update-index --no-split-index" to use it here.`);
        }
        // A repository without an index file has nothing to copy; Git creates one if the task needs it.
        let hadIndex = true;
        await worktreeFs.copyFile(root, indexPath, copy).catch((error) => {
          if (error?.code !== "ENOENT") throw error;
          hadIndex = false;
        });
        const result = await task({ GIT_INDEX_FILE: copy });
        // The index is replaced, or the whole call fails: a result counts as saved only then.
        const updated = await fs.promises.readFile(copy).catch((error) => {
          if (hadIndex || error?.code !== "ENOENT") throw error;
          return undefined;
        });
        if (updated) {
          await lock.writeFile(updated);
          // Removed meanwhile (by hand; another process's now): nothing is renamed over the index.
          // Checked while the file is still open (its inode cannot be another file's).
          if (!stillOurs()) throw new Error(`${lockPath} was removed by another process while ${what} held it: nothing was changed`);
          await lock.close();
          lock = undefined;
          await worktreeFs.rename(root, lockPath, indexPath);
          committed = true;
        }
        return result;
      } finally {
        const mine = !committed && stillOurs();
        await lock?.close().catch(() => undefined);
        if (mine) await worktreeFs.unlink(root, lockPath).catch(() => undefined);
        await worktreeFs.unlink(root, copy).catch(() => undefined);
      }
    });
  }

  /**
   * Public for the callers outside GitService that check the index and then write it (Apply Patch
   * putting back the staged state of the files `git apply --3way` changed): see _withIndexLock.
   */
  withIndexLock<T>(what: string, task: (env: Record<string, string>) => Promise<T>): Promise<T> {
    return this._withIndexLock(what, task);
  }


  /**
   * GitMergeUtil.loadMergeData: base, yours and theirs of a conflicted file
   * (yours and theirs swapped during a rebase). A missing version is null.
   */
  async loadMergeRevisions(filePath: string): Promise<MergeRevisions> {
    const reversed = this.isConflictSidesReversed();
    const entries = await this.getUnmergedEntries(filePath);
    const stamp = await this.getConflictStamp(filePath, undefined, entries);
    const blobs = new Map<string, { mode: string; oid: string }>();
    for (const entry of entries.split("\n").filter(Boolean)) {
      const [mode, oid, stage] = entry.split("\t")[0].split(" ");
      blobs.set(stage, { mode, oid });
    }
    if (blobs.size === 0) throw new Error(`${filePath} has no unresolved conflict`);
    // Symlinks (120000) and submodules (160000) are not merged as text.
    const special = [...blobs.values()].some(({ mode }) => mode === "120000" || mode === "160000");
    const read = async (stage: string) => {
      const blob = blobs.get(stage);
      if (!blob) return null;
      return blob.mode === "160000" ? Buffer.from(`Subproject commit ${blob.oid}\n`) : this._readBlob(blob.oid);
    };
    let base = await read("1");
    const ours = await read("2");
    const theirs = await read("3");
    const hasBase = base !== null;
    if (base === null && !special) {
      // Added-added: the working tree file, with Git's conflict markers.
      base = await fs.promises.readFile(await this._worktreePath(filePath)).catch(() => null);
    } else if (base !== null && !special && hasMergeConflictMarkers(base)) {
      // A recursive/ort virtual base still has markers: use the merge base.
      const mergeBase = await this._conflictMergeBase();
      if (mergeBase) {
        const entry = await this._treeEntry(mergeBase, filePath).catch(() => undefined);
        if (entry && entry.mode !== "160000") base = await this._readBlob(entry.oid).catch(() => base);
      }
    }
    const yours = reversed ? theirs : ours;
    const theirsSide = reversed ? ours : theirs;
    let conflictType: MergeRevisions["conflictType"] = "DEFAULT";
    if (hasBase && ours && theirs) conflictType = "DEFAULT";
    else if (ours && theirs) conflictType = "ADDED_ADDED";
    else if (hasBase && ours) conflictType = reversed ? "DELETED_MODIFIED" : "MODIFIED_DELETED";
    else if (hasBase && theirs) conflictType = reversed ? "MODIFIED_DELETED" : "DELETED_MODIFIED";
    return { base, yours, theirs: theirsSide, conflictType, special, stamp };
  }

  /**
   * Identifies a conflict: the running operation (its kind, HEAD, and the
   * marker file Git wrote when it stopped, so two runs of the same merge
   * differ) and the file's unmerged index entries.
   */
  async getConflictStamp(filePath: string, env?: Record<string, string>, entries?: string): Promise<string> {
    const gitDir = resolveGitDir(this._workspaceRoot);
    const markers: string[] = [];
    for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "rebase-merge/stopped-sha", "rebase-apply/original-commit"]) {
      try {
        const file = path.join(gitDir, name);
        const stat = fs.statSync(file);
        markers.push(`${name}:${fs.readFileSync(file, "utf-8").trim()}:${stat.ino}:${stat.mtimeMs}`);
      } catch {
        // not written by this operation
      }
    }
    const head = (await this.gitAllowNonZero(["rev-parse", "--verify", "-q", "HEAD"]).catch(() => "")).trim();
    entries ??= await this.getUnmergedEntries(filePath, env);
    return [this.getOperationState().type, `HEAD:${head}`, ...markers, entries].join("\n");
  }

  /**
   * A merge result applies only to the conflict it was made for: the file
   * must still be unmerged with the same versions, in the same operation.
   */
  async assertConflictUnchanged(filePath: string, stamp: string, env?: Record<string, string>): Promise<void> {
    if ((await this.getConflictStamp(filePath, env)) !== stamp) {
      throw new Error(`${filePath} is no longer in the conflict that was being merged. Reload the conflicts and try again.`);
    }
  }

  /** GitMergeUtil.findOriginalRevisionNumber: merge base of HEAD and the merged revision. */
  private async _conflictMergeBase(): Promise<string | undefined> {
    const gitDir = resolveGitDir(this._workspaceRoot);
    let merged = (await this._resolveRef("MERGE_HEAD")) ?? (await this._resolveRef("CHERRY_PICK_HEAD"));
    for (const file of ["rebase-apply/original-commit", "rebase-merge/stopped-sha"]) {
      if (merged) break;
      try {
        const revision = fs.readFileSync(path.join(gitDir, file), "utf-8").trim();
        if (revision) merged = await this._resolveRef(revision);
      } catch {
        // not this backend
      }
    }
    if (!merged) return undefined;
    const mergeBase = (await this.gitAllowNonZero(["merge-base", "--", "HEAD", merged]).catch(() => "")).trim();
    return mergeBase || undefined;
  }

  private async _readBlob(oid: string): Promise<Buffer> {
    const { stdout } = await execFileAsync(gitExecutable(), ["cat-file", "blob", await this.safeRev(oid)], {
      cwd: this._workspaceRoot,
      maxBuffer: MAX_BUFFER,
      encoding: "buffer",
    }) as unknown as { stdout: Buffer };
    return stdout;
  }

  /**
   * MergeProvider.conflictResolvedForFile with the merged content: write it
   * and `git add` the file, or `git rm` it when `content` is null (the
   * accepted side deleted the file, GitMergeUtil.markConflictResolved).
   */
  async markConflictResolvedWithContent(filePath: string, content: FaithfulBytes | null, stamp?: string): Promise<void> {
    if (content !== null) assertFaithful(content, `Resolving ${filePath}`);
    await this._withIndexLock("Resolve Conflicts", async (env) => {
      if (stamp !== undefined) await this.assertConflictUnchanged(filePath, stamp, env);
      await this._markConflictResolvedLocked(filePath, content, env);
    });
  }

  private async _markConflictResolvedLocked(filePath: string, content: FaithfulBytes | null, env: Record<string, string>): Promise<void> {
    const pathspec = literalPathspecs([filePath]);
    if (content === null) {
      await this.git(["rm", "--quiet", "--force", "--ignore-unmatch", "--", ...pathspec], undefined, env);
      return;
    }
    const target = await this._worktreePath(filePath);
    await worktreeFs.mkdir(this._workspaceRoot, path.dirname(target), { recursive: true });
    // Never write through a symlink (its target may be outside the repository).
    const existing = await fs.promises.lstat(target).catch(() => undefined);
    if (existing && !existing.isFile()) {
      if (!existing.isSymbolicLink()) throw new Error(`${filePath} is not a regular file`);
      await worktreeFs.unlink(this._workspaceRoot, target);
    }
    await worktreeFs.writeFile(this._workspaceRoot, target, content);
    await this.git(["add", "--force", "--", ...pathspec], undefined, env);
  }

  // ── Compare two commits ──

  /** Vcs.ShowDiffWithLocal: every file that differs between a commit and the working tree. */
  async compareWithWorkingTree(hash: string): Promise<FileChange[]> {
    const output = await this.git(["diff", "--name-status", "-z", "-M", await this.safeRev(hash), "--"]);
    return this._parseNameStatus(output, false);
  }

  async listFilesAtRevision(hash: string): Promise<string[]> {
    const output = await this.git(["ls-tree", "-r", "-z", "--name-only", await this.safeRev(hash)]);
    return output.split("\0").filter(Boolean);
  }

  async compareCommits(hash1: string, hash2: string): Promise<FileChange[]> {
    const output = await this.git([
      "diff",
      "--name-status",
      "-z",
      "-M",
      ...(await this.safeRevs([hash1, hash2])),
      "--",
    ]);
    return this._parseNameStatus(output, false);
  }

  // ── Cleanup merged branches ──

  async getMergedBranches(): Promise<string[]> {
    // Local branch names as Git stores them (`git branch --merged` prints markers such as
    // "* ", "+ " and "(HEAD detached at …)"), without the current branch.
    const [output, current] = await Promise.all([
      this.git(["for-each-ref", "--merged=HEAD", "--format=%(refname:lstrip=2)", "refs/heads/"]),
      this.gitAllowNonZero(["symbolic-ref", "-q", "--short", "HEAD"]).then((name) => name.trim(), () => ""),
    ]);
    return output
      .split("\n")
      .map((name) => name.trim())
      .filter(
        (name) =>
          name !== "" &&
          name !== current &&
          name !== "main" &&
          name !== "master" &&
          name !== "develop",
      );
  }

  async deleteMultipleBranches(branches: string[]): Promise<void> {
    if (branches.length === 0) return;
    await this.git(["branch", "-d", "--", ...branches]);
  }

  // ── Push up to commit ──

  // ── Patch ──

  /** Patches are bytes: the files' own encodings and line ends stay as they are. */
  async createPatch(filePaths?: string[], staged?: boolean): Promise<Buffer> {
    const args = ["diff", "--binary"];
    if (staged) {
      args.push("--cached");
    }
    if (filePaths && filePaths.length > 0) {
      args.push("--", ...literalPathspecs(filePaths));
    }
    return this.gitBuffer(args);
  }

  async createPatchFromCommit(hash: string): Promise<Buffer> {
    return this.gitBuffer(["format-patch", "-1", "--stdout", await this.safeRev(hash)]);
  }

  /** Patch series for several commits (`hashes` oldest first), one mail per commit. */
  async createPatchFromCommits(hashes: string[]): Promise<Buffer> {
    const patches: Buffer[] = [];
    for (const hash of hashes) {
      patches.push(await this.gitBuffer(["format-patch", "-1", "--stdout", await this.safeRev(hash)]));
    }
    return Buffer.concat(patches);
  }

  async applyPatch(patchContent: PatchContent): Promise<void> {
    return this._locked("Apply patch", async () => {
      const tmpPath = path.join(
        resolveGitDir(this._workspaceRoot),
        `tmp_patch_${crypto.randomBytes(8).toString("hex")}.patch`,
      );
      worktreeFs.writeFileSync(this._workspaceRoot, tmpPath, patchBytes(patchContent));
      try {
        await this.git(["apply", tmpPath]);
      } finally {
        try {
          worktreeFs.unlinkSync(this._workspaceRoot, tmpPath);
        } catch {
          /* ignore */
        }
      }
    });
  }

  // ── Code Block History ──

  async getBlockHistory(
    filePath: string,
    startLine: number,
    endLine: number,
    maxCount: number = 200,
  ): Promise<{ commits: CommitInfo[]; hasMore: boolean }> {
    const format = LOG_FORMAT_WITH_COMMITTER;
    const args = [
      "log",
      "--no-patch",
      // Parent rewriting: %P names the previous commit that changed the block.
      "--parents",
      `--format=${format}`,
      "--decorate=full",
      `-L${startLine},${endLine}:${filePath}`,
      `--max-count=${maxCount + 1}`,
    ];

    const output = await this.git(args);
    const records = output.split(RECORD_SEP).filter((r) => r.trim());

    const commits: CommitInfo[] = [];
    for (const record of records) {
      const commit = this._parseLogRecord(record, true);
      if (commit) {
        commits.push(commit);
      }
    }

    const hasMore = commits.length > maxCount;
    if (hasMore) {
      commits.pop();
    }

    // -L follows the block across renames, like --follow for the file. Its
    // commits can be older than any fixed window: scan the whole history.
    if (commits.length > 0) {
      const paths = await this._followedPaths(filePath);
      for (const commit of commits) {
        const historyPath = paths.get(commit.hash);
        if (historyPath) commit.historyPath = historyPath;
      }
    }

    return { commits, hasMore };
  }

  /**
   * FileHistoryUi: the file's revisions on `branches` (the Branch filter,
   * HEAD by default; none means every branch, like the log without a branch
   * filter). `--follow` turns Git's parent rewriting off, so the parents are
   * rewritten here to the nearest revisions of the history (FileHistoryBuilder):
   * the graph links the history's commits instead of cutting every edge.
   */
  async getFileHistory(
    filePath: string,
    branches?: string[],
    maxCount: number = 500,
  ): Promise<{ commits: CommitInfo[]; hasMore: boolean }> {
    const revisions = branches && branches.length > 0 ? await this.safeRevs(branches) : ["HEAD", "--branches", "--remotes", "--tags"];
    const output = await this.git([
      "log", `--format=${LOG_FORMAT_WITH_COMMITTER}`, "--decorate=full", "--topo-order", "--follow",
      `--max-count=${maxCount + 1}`, ...revisions, "--", ...literalPathspecs([filePath]),
    ]);
    const commits: CommitInfo[] = [];
    for (const record of output.split(RECORD_SEP).filter((r) => r.trim())) {
      const commit = this._parseLogRecord(record, true);
      if (commit) commits.push(commit);
    }
    const hasMore = commits.length > maxCount;
    if (hasMore) commits.pop();
    if (commits.length === 0) return { commits, hasMore };

    const paths = await this._followedPaths(filePath, maxCount, ["--topo-order", ...revisions]);
    for (const commit of commits) {
      const historyPath = paths.get(commit.hash);
      if (historyPath) commit.historyPath = historyPath;
    }
    // Git rewrites the parents of a walk limited to paths: walk every name
    // the file had, then keep the ancestors that are revisions of the file.
    const names = [...new Set([filePath, ...paths.values()])];
    const walk = new Map<string, string[]>();
    const rewritten = await this.git([
      "log", "--parents", "--format=%H %P", ...revisions, "--", ...literalPathspecs(names),
    ]);
    for (const line of rewritten.split("\n")) {
      const [hash, ...parents] = line.trim().split(/\s+/);
      if (hash) walk.set(hash, parents.filter(Boolean));
    }
    rewriteHistoryParents(commits, walk);
    return { commits, hasMore };
  }

  // ── Open in Browser (GitHub/GitLab) ──

  async getWebUrl(
    filePath?: string,
    hash?: string,
    startLine?: number,
    endLine?: number,
  ): Promise<string | null> {
    const remoteUrls = await this.getRemoteUrls();
    const primaryRemote =
      remoteUrls.find((r) => r.name === "origin") || remoteUrls[0];
    if (!primaryRemote) return null;

    let baseUrl = primaryRemote.fetchUrl;
    // Convert scp-style and URL-style SSH remotes to browser URLs. Local
    // paths have no corresponding browser destination.
    const sshMatch = baseUrl.match(/^[^/@:]+@([^:]+):(.+)$/);
    if (sshMatch) {
      baseUrl = `https://${sshMatch[1]}/${sshMatch[2]}`;
    }
    let remoteUrl: URL;
    try {
      remoteUrl = new URL(baseUrl);
    } catch {
      return null;
    }
    if (remoteUrl.protocol === "ssh:" || remoteUrl.protocol === "git:") {
      remoteUrl = new URL(`https://${remoteUrl.hostname}${remoteUrl.pathname}`);
    }
    if (remoteUrl.protocol !== "https:" && remoteUrl.protocol !== "http:") return null;
    remoteUrl.username = "";
    remoteUrl.password = "";
    remoteUrl.search = "";
    remoteUrl.hash = "";
    remoteUrl.pathname = remoteUrl.pathname.replace(/\/$/, "").replace(/\.git$/, "");
    baseUrl = remoteUrl.toString().replace(/\/$/, "");

    if (!filePath && !hash) {
      return baseUrl;
    }

    const isGitHub = remoteUrl.hostname === "github.com";
    const isGitLab = remoteUrl.hostname.includes("gitlab");

    if (hash && !filePath) {
      // Link to commit
      const encodedHash = encodeURIComponent(hash);
      if (isGitLab) return `${baseUrl}/-/commit/${encodedHash}`;
      return `${baseUrl}/commit/${encodedHash}`;
    }

    if (filePath) {
      const ref = hash || "HEAD";
      let branch = ref === "HEAD" ? await this.getCurrentBranch() : ref;
      if (branch === "HEAD") branch = (await this.git(["rev-parse", "HEAD"])).trim();
      const target = `${encodeURIComponent(branch)}/${filePath.split(path.sep).join("/").split("/").map(encodeURIComponent).join("/")}`;
      if (isGitHub) {
        let url = `${baseUrl}/blob/${target}`;
        if (startLine) {
          url += `#L${startLine}`;
          if (endLine && endLine !== startLine) url += `-L${endLine}`;
        }
        return url;
      }
      if (isGitLab) {
        let url = `${baseUrl}/-/blob/${target}`;
        if (startLine) {
          url += `#L${startLine}`;
          if (endLine && endLine !== startLine) url += `-${endLine}`;
        }
        return url;
      }
      return `${baseUrl}/blob/${target}`;
    }

    return baseUrl;
  }

  // ── Git exclude ──

  /**
   * IgnoreFileAction / AddToGitExcludeAction (writeIgnoreFileEntries): appends "/<path>" entries,
   * relative to the ignore file's folder ("/<dir>/" for a folder), skipping ones already there.
   * Returns the ignore file.
   */
  async addIgnoreEntries(target: ".gitignore" | "exclude", entries: Array<{ path: string; directory: boolean }>, ignoreFile?: string): Promise<string> {
    return this._locked("Add to .gitignore", async () => {
      const file = target === "exclude" ? await this.openExcludeFile() : ignoreFile ?? path.join(this._workspaceRoot, ".gitignore");
      const base = target === "exclude" ? this._workspaceRoot : path.dirname(file);
      if (target === ".gitignore") await this._assertIgnoreFileInsideRepository(file);
      let content = "";
      try {
        // Only to find the rules it has: the file is appended to as bytes (appendIgnoreLines).
        content = fs.readFileSync(file).toString("utf8");
      } catch (error: any) {
        if (error?.code !== "ENOENT") throw error;
      }
      const existing = new Set(content.split(/\r?\n/));
      const lines: string[] = [];
      for (const entry of entries) {
        if (/[\r\n]/.test(entry.path)) throw new Error("Git ignore rules cannot represent filenames containing line breaks");
        const relative = path.relative(base, path.resolve(this._workspaceRoot, entry.path)).split(path.sep).join("/");
        const line = `/${relative.replace(/([\\*?\[\]#! ])/g, "\\$1")}${entry.directory ? "/" : ""}`;
        if (!existing.has(line) && !lines.includes(line)) lines.push(line);
      }
      if (lines.length > 0) {
        worktreeFs.mkdirSync(this._workspaceRoot, path.dirname(file), { recursive: true });
        appendIgnoreLines(this._workspaceRoot, file, lines);
      }
      return file;
    });
  }

  /** IgnoreFileActionGroup.findSuitableIgnoreFiles: the .gitignore files in a file's folder and the folders above it. */
  findGitignoreFiles(filePath: string): string[] {
    const files: string[] = [];
    let dir = path.dirname(path.resolve(this._workspaceRoot, filePath));
    while (dir === this._workspaceRoot || dir.startsWith(this._workspaceRoot + path.sep)) {
      const candidate = path.join(dir, ".gitignore");
      if (fs.existsSync(candidate)) files.push(candidate);
      if (dir === this._workspaceRoot) break;
      dir = path.dirname(dir);
    }
    return files;
  }

  async openExcludeFile(): Promise<string> {
    return this._locked("Add to .gitignore", async () => {
      const excludePath = path.join(
        resolveGitCommonDir(this._workspaceRoot),
        "info",
        "exclude",
      );
      if (!fs.existsSync(excludePath)) {
        const dir = path.dirname(excludePath);
        if (!fs.existsSync(dir)) {
          worktreeFs.mkdirSync(this._workspaceRoot, dir, { recursive: true });
        }
        worktreeFs.writeFileSync(this._workspaceRoot, 
          excludePath,
          "# git ls-files --others --exclude-from=.git/info/exclude\n",
          "utf-8",
        );
      }
      return excludePath;
    });
  }

  // ── Init ──

  async initRepo(directory?: string): Promise<void> {
    await this.git(["init"], directory || this._workspaceRoot);
  }

  // ── Worktree ──

  async worktreeList(): Promise<WorktreeInfo[]> {
    const output = await this.git(["worktree", "list", "--porcelain"]);
    const entries: WorktreeInfo[] = [];
    let current: WorktreeInfo = {
      path: "",
      head: "",
      branch: "",
      isMain: false,
    };
    for (const line of output.split("\n")) {
      if (line.startsWith("worktree ")) {
        if (current.path) entries.push(current);
        current = {
          path: line.substring(9),
          head: "",
          branch: "",
          isMain: entries.length === 0,
        };
      } else if (line.startsWith("HEAD ")) {
        current.head = line.substring(5);
      } else if (line.startsWith("branch ")) {
        current.branch = line.substring(7).replace("refs/heads/", "");
      } else if (line === "detached") {
        current.detached = true;
      } else if (line.startsWith("locked")) {
        current.locked = true;
        const reason = line.substring("locked".length).trim();
        current.lockedReason = reason || undefined;
      } else if (line.startsWith("prunable")) {
        current.prunable = true;
        const reason = line.substring("prunable".length).trim();
        current.prunableReason = reason || undefined;
      }
    }
    if (current.path) entries.push(current);
    return entries;
  }

  async worktreeAdd(worktreePath: string, branch: string): Promise<void> {
    await this.git(["worktree", "add", "--", worktreePath, branch]);
  }

  async worktreeRemove(worktreePath: string): Promise<void> {
    await this.git(["worktree", "remove", "--", worktreePath]);
  }

  // ── Unshallow ──

  async isShallow(): Promise<boolean> {
    try {
      const result = (
        await this.git(["rev-parse", "--is-shallow-repository"])
      ).trim();
      return result === "true";
    } catch {
      return false;
    }
  }

  async unshallow(): Promise<void> {
    await this.git(["fetch", "--unshallow"]);
  }

  /**
   * Wholly ignored directories are reported once with a trailing "/", like
   * IntelliJ's `git status --ignored` listing, instead of every file inside
   * (node_modules alone can hold hundreds of thousands).
   */
  async getIgnoredFiles(): Promise<string[]> {
    const output = await this.git([
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--directory",
      "-z",
    ]);
    // NUL is the only separator: whitespace can be part of a Git path.
    return output.split("\0").filter(Boolean);
  }

  // ── Line-level staging ──

  async stageLines(
    filePath: string,
    lineRefs: string[],
    isStaged: boolean,
    expectedDiff?: string,
  ): Promise<void> {
    return this._locked("Staging Files", async () => {
      // Same command as the preview, so expectedDiff compares like with like.
      const diff = await this.getWorkingDiff(filePath, isStaged);
      const changed = () => new Error("The file changed since this preview. Refresh and select the lines again.");
      if (expectedDiff !== undefined && diff !== expectedDiff) throw changed();
      if (!diff.trim()) return;
      // Git shows no lines of a binary file (UTF-16 text among them): nothing to select from.
      if (isBinaryDiff(diff)) throw new LosslessContentError(binaryDiffMessage(filePath));
      // The selected lines are staged byte for byte: the patch is built from Git's bytes (a line
      // of a Latin-1 file read as UTF-8 would be staged with replacement characters).
      const bytes = await this.gitBuffer(this._workingDiffArgs(filePath, isStaged));
      if (bytes.toString("utf8") !== diff) throw changed();

      // Build a selective patch keeping only the selected line numbers
      const selective = this._buildSelectivePatch(bytes.toString("latin1"), lineRefs, isStaged);
      if (!selective) return;
      const patch = verbatimPatch(fromByteString(selective));

      if (isStaged) {
        await this._applyPatch(patch, ["--cached", "--reverse"]);
      } else {
        await this._applyPatch(patch, ["--cached"]);
      }
    });
  }

  private _buildSelectivePatch(
    fullDiff: string,
    lineRefs: string[],
    reverse: boolean,
  ): string | null {
    const lines = fullDiff.split("\n");
    const lineSet = new Set(lineRefs);
    const result: string[] = [];
    let inHunk = false;
    let hunkHeaderIdx = -1;
    let hunkStartIdx = -1;
    let hunkIndex = -1;
    let currentNewLine = 0;
    let currentOldLine = 0;
    let hunkOldStart = 0;
    let hunkNewStart = 0;

    // Track per-hunk line counts for header rewriting
    let hunkOldCount = 0;
    let hunkNewCount = 0;
    let hunkSelectedCount = 0;
    let hasSelectedHunk = false;
    let oldLineCount = 0;
    let newLineCount = 0;

    // The deleted and added lines of one change, emitted together so that a
    // partial selection keeps the line order (see flushChange).
    type ChangeLine = { text: string; selected: boolean; noEol: boolean };
    let deletions: ChangeLine[] = [];
    let additions: ChangeLine[] = [];
    // The line the next "\ No newline at end of file" marker belongs to.
    let lastParsed: ChangeLine | "context" | null = null;
    const pending: Array<{ sign: " " | "-" | "+"; text: string; noEol: boolean }> = [];

    const emit = (sign: " " | "-" | "+", text: string, noEol: boolean) => {
      pending.push({ sign, text, noEol });
      if (sign !== "+") hunkOldCount++;
      if (sign !== "-") hunkNewCount++;
    };

    /**
     * One change of the diff applied partially like IntelliJ's
     * RangeExclusionState.Partial (DocumentTracker.partiallyApplyBlocks):
     * the selected deletions leave the base where they are and the selected
     * additions go after the change's base lines (Range(end1, end1, …)).
     * Unstaging applies it the other way: the selected deletions come back
     * before the change's lines (Range(…, start2, start2)) and the selected
     * additions leave. The source side keeps its order, so the patch still
     * applies, and a whole selection is the change itself.
     */
    const flushChange = () => {
      if (deletions.length === 0 && additions.length === 0) return;
      hunkSelectedCount += [...deletions, ...additions].filter((line) => line.selected).length;
      const block: Array<{ sign: " " | "-" | "+"; text: string; noEol: boolean }> = [];
      if (!reverse) {
        for (const deleted of deletions) block.push({ sign: deleted.selected ? "-" : " ", text: deleted.text, noEol: deleted.noEol });
        for (const added of additions) if (added.selected) block.push({ sign: "+", text: added.text, noEol: added.noEol });
      } else {
        for (const deleted of deletions) if (deleted.selected) block.push({ sign: "-", text: deleted.text, noEol: deleted.noEol });
        for (const added of additions) block.push({ sign: added.selected ? "+" : " ", text: added.text, noEol: added.noEol });
      }
      // "\ No newline at end of file" only fits the last line of its side.
      for (let index = 0; index < block.length; index++) {
        const line = block[index];
        if (!line.noEol) continue;
        const later = block.slice(index + 1);
        const laterOld = later.some((other) => other.sign !== "+");
        const laterNew = later.some((other) => other.sign !== "-");
        if (line.sign === "-" && laterOld) line.noEol = false;
        else if (line.sign === "+" && laterNew) line.noEol = false;
        else if (line.sign === " " && laterNew) {
          // The source's last line stays; the target's copy gets a newline.
          block.splice(index, 1, { sign: "-", text: line.text, noEol: true }, { sign: "+", text: line.text, noEol: false });
          index++;
        } else if (line.sign === " " && laterOld) {
          block.splice(index, 1, { sign: "-", text: line.text, noEol: false });
          block.push({ sign: "+", text: line.text, noEol: true });
        }
      }
      for (const line of block) emit(line.sign, line.text, line.noEol);
      deletions = [];
      additions = [];
    };

    const flushPending = () => {
      for (const line of pending) {
        result.push(`${line.sign}${line.text}`);
        if (line.noEol) result.push("\\ No newline at end of file");
      }
      pending.length = 0;
    };

    const finalizeHunk = () => {
      flushChange();
      flushPending();
      lastParsed = null;
      if (hunkHeaderIdx >= 0) {
        if (hunkSelectedCount === 0 && hunkStartIdx >= 0) {
          result.splice(hunkStartIdx);
          return;
        }
        hasSelectedHunk = true;
        oldLineCount += hunkOldCount;
        newLineCount += hunkNewCount;
        // Rewrite the hunk header with correct counts
        result[hunkHeaderIdx] =
          `@@ -${hunkOldCount > 0 ? Math.max(1, hunkOldStart) : hunkOldStart},${hunkOldCount}` +
          ` +${hunkNewCount > 0 ? Math.max(1, hunkNewStart) : hunkNewStart},${hunkNewCount} @@`;
      }
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line === "" && i === lines.length - 1) {
        continue;
      }

      if (line.startsWith("diff ") || (!inHunk && (
        line.startsWith("index ") || line.startsWith("--- ") ||
        line.startsWith("+++ ") || line.includes("file mode ")
      ))) {
        if (inHunk) finalizeHunk();
        inHunk = false;
        result.push(line);
        continue;
      }

      const hunkMatch = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hunkMatch) {
        if (inHunk) finalizeHunk();
        inHunk = true;
        hunkIndex++;
        hunkStartIdx = result.length;
        hunkHeaderIdx = result.length;
        result.push(line); // placeholder, will be rewritten
        currentOldLine = parseInt(hunkMatch[1], 10);
        currentNewLine = parseInt(hunkMatch[2], 10);
        hunkOldStart = currentOldLine;
        hunkNewStart = currentNewLine;
        hunkOldCount = 0;
        hunkNewCount = 0;
        hunkSelectedCount = 0;
        continue;
      }

      if (!inHunk) continue;

      if (line.startsWith("+")) {
        const added: ChangeLine = {
          text: line.substring(1),
          selected: lineSet.has(`${hunkIndex}:add:${currentNewLine}`),
          noEol: false,
        };
        additions.push(added);
        lastParsed = added;
        currentNewLine++;
      } else if (line.startsWith("-")) {
        const deleted: ChangeLine = {
          text: line.substring(1),
          selected: lineSet.has(`${hunkIndex}:del:${currentOldLine}`),
          noEol: false,
        };
        deletions.push(deleted);
        lastParsed = deleted;
        currentOldLine++;
      } else if (line.startsWith("\\ No newline at end of file")) {
        if (lastParsed === "context") pending[pending.length - 1].noEol = true;
        else if (lastParsed) lastParsed.noEol = true;
      } else {
        flushChange();
        emit(" ", line.substring(1), false);
        lastParsed = "context";
        currentOldLine++;
        currentNewLine++;
      }
    }

    if (inHunk) finalizeHunk();
    if (!hasSelectedHunk) {
      return null;
    }

    // Partially undoing a new file or staging part of a deletion leaves a
    // file on both sides. /dev/null and create/delete metadata would otherwise
    // make Git reject the selective patch or remove the remaining contents.
    const headerLines = result.slice(0, result.findIndex((line) => line.startsWith("@@ ")));
    const oldHeader = headerLines.findIndex((line) => line === "--- /dev/null");
    const newHeader = headerLines.findIndex((line) => line === "+++ /dev/null");
    let normalizedFileBoundary = false;
    if (oldHeader >= 0 && oldLineCount > 0) {
      const target = headerLines.find((line) => line.startsWith("+++ "));
      if (target) {
        result[oldHeader] = target.replace(/^\+\+\+ ("?)b\//, "--- $1a/");
        normalizedFileBoundary = true;
      }
    }
    if (newHeader >= 0 && newLineCount > 0) {
      const source = headerLines.find((line) => line.startsWith("--- "));
      if (source) {
        result[newHeader] = source.replace(/^--- ("?)a\//, "+++ $1b/");
        normalizedFileBoundary = true;
      }
    }
    const patchLines = normalizedFileBoundary
      ? result.filter((line) => !/^(?:new file mode |deleted file mode |index )/.test(line))
      : result;
    const patchText = `${patchLines.join("\n")}\n`;
    return patchText.trim() ? patchText : null;
  }

  // ── Console log access ──

  getConsoleLog(): ConsoleLogEntry[] {
    return [...this._consoleLog];
  }

  // ── Push preview ──

  async getAheadCommits(
    remote: string,
    branch: string,
    remoteBranch?: string,
    upToHash?: string,
  ): Promise<CommitInfo[]> {
    const targetBranch = remoteBranch || branch;
    const remoteRef = `${remote}/${targetBranch}`;
    const source = await this.safeRev(upToHash || branch);
    const format = `${RECORD_SEP}%H${FIELD_SEP}%h${FIELD_SEP}%s${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%aI${FIELD_SEP}%at${FIELD_SEP}%cI${FIELD_SEP}%ct${FIELD_SEP}%P${FIELD_SEP}%D${FIELD_SEP}%G?${FIELD_SEP}%GK${FIELD_SEP}%b`;
    // IntelliJ GitOutgoingCommitsProvider: a new remote branch receives the
    // commits that no branch of that remote has yet.
    const revisions = (await this._remoteRefExists(remoteRef))
      ? [`${await this.safeRev(remoteRef)}..${source}`]
      : [source, "--not", `--remotes=${remote}`, "--max-count=1000"];
    const output = await this.git(["log", `--format=${format}`, ...revisions, "--"]);
    const records = output.split(RECORD_SEP).filter((r) => r.trim());
    const commits: CommitInfo[] = [];
    for (const record of records) {
      const commit = this._parseLogRecord(record);
      if (commit) commits.push(commit);
    }
    return commits;
  }

  // ── Interactive rebase ──

  async getRebaseEntries(
    onto: string,
    count?: number,
  ): Promise<Array<{ hash: string; subject: string }>> {
    const args = ["log", "--reverse", "--format=%H\x1f%s", `${await this.safeRev(onto)}..HEAD`];
    if (count) args.push(`--max-count=${count}`);
    const output = await this.git(args);
    return output
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [hash, subject] = line.split("\x1f");
        return { hash, subject };
      });
  }

  /**
   * Entries for IntelliJ's "Interactively Rebase from Here…": the selected
   * commit and everything above it, oldest first, as Git would list them
   * (merge commits are linearised away; rebase.autoSquash is honoured).
   */
  /**
   * @param options.upstream GitRebaseDialog: list `upstream..HEAD` (onto the
   * upstream) instead of everything after the parent of `fromHash`, which
   * would also take upstream commits merged into the branch.
   */
  async getInteractiveRebaseEntries(
    fromHash: string,
    options: { autosquash?: boolean; upstream?: string } = {},
  ): Promise<{
    onto: string | null;
    entries: Array<{
      hash: string;
      subject: string;
      message: string;
      action: InteractiveRebaseAction;
      overrideMessage?: boolean;
    }>;
  }> {
    if (!/^[0-9a-f]{4,40}$/i.test(fromHash)) throw new Error(`Invalid commit hash: ${fromHash}`);
    await this._assertCommitOnCurrentBranch(fromHash, "rebase from");
    let onto: string | null;
    if (options.upstream) {
      onto = (await this.git(["rev-parse", "--verify", `${await this.safeRev(options.upstream)}^{commit}`])).trim();
    } else {
      const parents = (await this.git(["rev-list", "--parents", "-n", "1", fromHash])).trim().split(/\s+/).slice(1);
      onto = parents[0] ?? null;
    }
    const output = await this.git([
      "log", "--reverse", "--no-merges", `--format=%H${FIELD_SEP}%s${FIELD_SEP}%B${RECORD_SEP}`,
      onto ? `${onto}..HEAD` : "HEAD", "--",
    ]);
    let entries = output
      .split(RECORD_SEP)
      .map((record) => record.replace(/^\n/, ""))
      .filter((record) => record.trim())
      .map((record) => {
        const [hash, subject, ...body] = record.split(FIELD_SEP);
        return {
          hash,
          subject,
          message: body.join(FIELD_SEP).replace(/\s+$/, ""),
          action: "pick" as InteractiveRebaseAction,
          overrideMessage: undefined as boolean | undefined,
        };
      });
    const autoSquash = (await this.gitAllowNonZero(["config", "--bool", "--get", "rebase.autoSquash"])).trim();
    // --autosquash in the Rebase dialog applies whatever rebase.autoSquash says.
    if (options.autosquash === true || (options.autosquash !== false && autoSquash === "true")) {
      entries = this._applyAutosquash(entries);
    }
    return { onto, entries };
  }

  /** git rebase --autosquash ordering, applied before the dialog is shown. */
  private _applyAutosquash<T extends {
    hash: string;
    subject: string;
    action: InteractiveRebaseAction;
    overrideMessage?: boolean;
  }>(
    entries: T[],
  ): T[] {
    const result: T[] = [];
    const pending = [...entries];
    const marker = /^(fixup|squash|amend)! /;
    const placed = new Set<T>();
    for (const entry of pending) {
      if (placed.has(entry)) continue;
      result.push(entry);
      placed.add(entry);
      // Pull every later fixup!/squash!/amend! that targets this commit.
      for (const candidate of pending) {
        if (placed.has(candidate)) continue;
        const match = marker.exec(candidate.subject);
        if (!match) continue;
        let target = candidate.subject;
        while (marker.test(target)) target = target.replace(marker, "");
        const bySubject = !marker.test(entry.subject) && target === entry.subject;
        const byHash = /^[0-9a-f]{4,40}$/i.test(target) && entry.hash.startsWith(target.toLowerCase());
        const targetsEntry = bySubject || byHash;
        if (!targetsEntry) continue;
        candidate.action = match[1] === "squash" ? "squash" : "fixup";
        // amend! is `fixup -C`: its own message replaces the target's.
        if (match[1] === "amend") candidate.overrideMessage = true;
        result.push(candidate);
        placed.add(candidate);
      }
    }
    return result;
  }

  /**
   * Runs `git rebase -i` with the todo list chosen in the dialog. Reworded
   * and squashed messages come from the dialog too: Git cannot open an editor
   * from the extension host, so they are applied by `exec git commit --amend`
   * lines that survive a stop for conflicts or `edit`.
   */
  async executeInteractiveRebase(
    onto: string | null,
    entries: Array<{ action: string; hash: string; message?: string; overrideMessage?: boolean }>,
    autosquash?: boolean,
    updateRefs = false,
  ): Promise<void> {
    return this._freezing("Git Rebase", async () => {
      const gitDir = resolveGitDir(this._workspaceRoot);
      // I5: the base as an argument Git cannot read as an option.
      const base = onto ? await this.safeRev(onto) : null;
      if (autosquash && entries.length === 0) {
        // Fixup commits created by "amend!" are folded by Git's own ordering.
        await this.git(["rebase", "-i", "--autosquash", base ?? "--root"], undefined, {
          GIT_SEQUENCE_EDITOR: ":",
        });
        return;
      }
      const actions = new Set(["pick", "reword", "edit", "squash", "fixup", "drop"]);
      for (const entry of entries) {
        if (!actions.has(entry.action)) throw new Error(`Unknown rebase action: ${entry.action}`);
        if (!/^[0-9a-f]{4,40}$/i.test(entry.hash)) throw new Error(`Invalid commit hash: ${entry.hash}`);
      }
      const kept = entries.filter((entry) => entry.action !== "drop");
      if (kept[0] && (kept[0].action === "squash" || kept[0].action === "fixup")) {
        throw new Error(`Cannot ${kept[0].action} without a previous commit`);
      }
      // The entries were read before (the Interactive Rebase dialog may have stayed open while
      // commits were made or the branch changed): they must be the commits `git rebase -i` lists
      // now, or the newer ones would be dropped by the todo. GitInteractiveRebaseUsingLog.validateEntries
      // refuses a todo that does not match git's own (rebase.using.log.couldnt.start.error).
      const now = (await this.git(["rev-list", "--no-merges", base ? `${base}..HEAD` : "HEAD", "--"]))
        .split("\n").map((line) => line.trim()).filter(Boolean);
      const listed = new Set(entries.map((entry) => entry.hash));
      if (now.length !== listed.size || now.some((hash) => !listed.has(hash) && ![...listed].some((short) => hash.startsWith(short)))) {
        // rebase.log.reword.dialog.failed.repository.changed.message
        throw new Error(`Cannot edit selected ${entries.length === 1 ? "commit" : "commits"}: repository state was changed`);
      }

      this._removeStaleRebaseHelpers(gitDir);
      const rand = crypto.randomBytes(8).toString("hex");
      const messageDir = path.join(gitDir, `intellij-git-rebase-messages-${rand}`);
      const tmpTodo = path.join(gitDir, `.intellij-git-rebase-todo-${rand}`);
      const tmpScript = path.join(gitDir, `.intellij-git-rebase-editor-${rand}.sh`);
      // --update-refs: Git writes update-ref lines into the todo it generates,
      // which the edited todo replaces, so they are added here the same way:
      // after the commit each other local branch points at.
      const refsToUpdate = updateRefs ? await this._branchesToUpdate(entries.map((entry) => entry.hash)) : new Map<string, string[]>();
      const lines: string[] = [];
      let messageCount = 0;
      const amendWith = (message: string) => {
        if (!fs.existsSync(messageDir)) worktreeFs.mkdirSync(this._workspaceRoot, messageDir);
        const file = path.join(messageDir, `${++messageCount}.txt`);
        worktreeFs.writeFileSync(this._workspaceRoot, file, message.endsWith("\n") ? message : `${message}\n`, "utf8");
        const portable = file.split(path.sep).join("/");
        return `exec git commit --amend --only --no-verify --allow-empty -F ${this._quoteShellArg(portable)}`;
      };
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const updateRefsOf = (hash: string) => {
          for (const ref of refsToUpdate.get(hash) ?? []) lines.push(`update-ref ${ref}`);
        };
        if (entry.action === "drop") {
          // As Git places it: a branch at a dropped commit ends at the commit before.
          lines.push(`drop ${entry.hash}`);
          updateRefsOf(entry.hash);
          continue;
        }
        if (entry.action === "squash" || entry.action === "fixup") {
          lines.push(this._rebaseTodoLine(entry));
          updateRefsOf(entry.hash);
          continue;
        }
        // A chain head: pick/reword/edit followed by squash/fixup entries.
        let end = i + 1;
        let hasSquash = false;
        while (end < entries.length && entries[end].action !== "pick" &&
          entries[end].action !== "reword" && entries[end].action !== "edit") {
          if (entries[end].action === "squash") hasSquash = true;
          end++;
        }
        lines.push(`${entry.action === "reword" ? "pick" : entry.action} ${entry.hash}`);
        for (let j = i + 1; j < end; j++) {
          lines.push(this._rebaseTodoLine(entries[j]));
        }
        const needsMessage = entry.action === "reword" || hasSquash;
        if (needsMessage && entry.message !== undefined && entry.message.trim()) {
          lines.push(amendWith(entry.message));
        }
        for (let j = i; j < end; j++) updateRefsOf(entries[j].hash);
        i = end - 1;
      }
      if (messageCount > 0) {
        lines.push(`exec rm -rf ${this._quoteShellArg(messageDir.split(path.sep).join("/"))}`);
      }
      worktreeFs.writeFileSync(this._workspaceRoot, tmpTodo, `${lines.join("\n")}\n`, "utf8");
      worktreeFs.writeFileSync(this._workspaceRoot, tmpScript, `#!/bin/sh\ncat ${this._quoteShellArg(tmpTodo)} > "$1"\n`, {
        mode: 0o755,
      });

      try {
        await this.git(["rebase", "-i", base ?? "--root"], undefined, {
          GIT_SEQUENCE_EDITOR: this._shellEditorCommand(tmpScript),
        });
      } catch (error) {
        // Nothing was started: the message files are not needed by any exec.
        if (!this._isRebaseInProgress(gitDir)) {
          worktreeFs.rmSync(this._workspaceRoot, messageDir, { recursive: true, force: true });
        }
        throw error;
      } finally {
        for (const file of [tmpTodo, tmpScript]) {
          try {
            worktreeFs.unlinkSync(this._workspaceRoot, file);
          } catch {
            /* ignore */
          }
        }
      }
    });
  }

  /** Commit -> local branches at it, except those checked out in a worktree (as git rebase --update-refs). */
  private async _branchesToUpdate(hashes: string[]): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>();
    const output = await this.git(["for-each-ref", "--format=%(objectname) %(refname) %(worktreepath)", "refs/heads"]);
    for (const line of output.split("\n")) {
      const [hash, ref, ...worktree] = line.split(" ");
      if (!hash || !ref || worktree.join(" ").trim()) continue;
      const commit = hashes.find((candidate) => hash.startsWith(candidate) || candidate.startsWith(hash));
      if (commit) result.set(commit, [...(result.get(commit) ?? []), ref]);
    }
    return result;
  }

  private _rebaseTodoLine(entry: { action: string; hash: string; overrideMessage?: boolean }): string {
    return entry.action === "fixup" && entry.overrideMessage
      ? `fixup -C ${entry.hash}`
      : `${entry.action} ${entry.hash}`;
  }

  async isRebaseInProgress(): Promise<boolean> {
    return this._isRebaseInProgress(resolveGitDir(this._workspaceRoot));
  }

  private _isRebaseInProgress(gitDir: string): boolean {
    return fs.existsSync(path.join(gitDir, "rebase-merge")) ||
      fs.existsSync(path.join(gitDir, "rebase-apply"));
  }

  /** Message files of an aborted rebase are no longer referenced by any todo. */
  private _removeStaleRebaseHelpers(gitDir: string): void {
    if (this._isRebaseInProgress(gitDir)) return;
    try {
      for (const name of fs.readdirSync(gitDir)) {
        if (name.startsWith("intellij-git-rebase-messages-")) {
          worktreeFs.rmSync(this._workspaceRoot, path.join(gitDir, name), { recursive: true, force: true });
        }
      }
    } catch {
      /* ignore */
    }
  }

  // ── Compare branches (file tree diff) ──

  async compareBranches(from: string, to: string): Promise<FileChange[]> {
    // Two-dot diff (direct tree comparison, not merge-base) with rename detection
    const output = await this.git([
      "diff",
      "--name-status",
      "-z",
      "-M",
      ...(await this.safeRevs([from, to])),
      "--",
    ]);
    return this._parseNameStatus(output, false);
  }

  // ── Compare branches (commit ranges, IntelliJ semantics) ──
  //
  // IntelliJ's "Compare with 'X'" opens a split log view where:
  //   - top    = commits reachable from `branch` but not from `otherBranch`  (= otherBranch..branch)
  //   - bottom = commits reachable from `otherBranch` but not from `branch`  (= branch..otherBranch)
  // We mirror that by returning two commit lists rather than a file diff.
  /**
   * Commits of the two Compare panes (GitCompareBranchesUi): `other..branch`
   * and `branch..other`, each optionally limited to a path. Lists longer than
   * `maxCount` are cut and flagged instead of silently truncated; Git errors
   * are not swallowed.
   */
  async compareBranchCommits(
    branch: string,
    otherBranch: string,
    maxCount: number = 5000,
    paths: { branch?: string; other?: string } = {},
  ): Promise<{
    onlyInBranch: CommitInfo[];
    onlyInOther: CommitInfo[];
    truncatedBranch?: boolean;
    truncatedOther?: boolean;
  }> {
    const [top, bottom] = await Promise.all([
      this.compareRangeCommits(`${otherBranch}..${branch}`, paths.branch, maxCount),
      this.compareRangeCommits(`${branch}..${otherBranch}`, paths.other, maxCount),
    ]);
    return {
      onlyInBranch: top.commits,
      onlyInOther: bottom.commits,
      ...(top.truncated ? { truncatedBranch: true } : {}),
      ...(bottom.truncated ? { truncatedOther: true } : {}),
    };
  }

  /** One Compare pane: `git log <range> [-- <path>]`. */
  async compareRangeCommits(
    range: string,
    filePath?: string,
    maxCount: number = 5000,
  ): Promise<{ commits: CommitInfo[]; truncated: boolean }> {
    const format = `${RECORD_SEP}%H${FIELD_SEP}%h${FIELD_SEP}%s${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%aI${FIELD_SEP}%at${FIELD_SEP}%cI${FIELD_SEP}%ct${FIELD_SEP}%P${FIELD_SEP}%D${FIELD_SEP}%G?${FIELD_SEP}%GK${FIELD_SEP}%b`;
    const output = await this.git([
      "log",
      `--format=${format}`,
      "--topo-order",
      `--max-count=${maxCount + 1}`,
      await this.safeRev(range),
      "--",
      ...(filePath ? [filePath] : []),
    ]);
    const commits: CommitInfo[] = [];
    for (const record of output.split(RECORD_SEP).filter((r) => r.trim())) {
      const commit = this._parseLogRecord(record);
      if (commit) commits.push(commit);
    }
    const truncated = commits.length > maxCount;
    return { commits: truncated ? commits.slice(0, maxCount) : commits, truncated };
  }

  // ── GPG Signed Commit ──

  async commitSigned(
    message: string,
    amend: boolean = false,
    noVerify: boolean = false,
    options: CommitOptions = {},
  ): Promise<string> {
    // The same commit as `commit` (partial changelists included), signed.
    return this.commit(message, amend, noVerify, { ...options, sign: true });
  }

  async getGpgSigningKey(): Promise<string> {
    try {
      return (await this.git(["config", "--get", "user.signingkey"])).trim();
    } catch {
      return "";
    }
  }

  async setGpgSigningKey(key: string): Promise<void> {
    // `git config` has no end of options: a value starting with "-" would be read as one.
    await this.git(["config", "user.signingkey", nonOption(key, "GPG key")]);
  }

  async getGpgSignCommits(): Promise<boolean> {
    try {
      const val = (
        await this.git(["config", "--get", "commit.gpgsign"])
      ).trim();
      return val === "true";
    } catch {
      return false;
    }
  }

  async setGpgSignCommits(enabled: boolean): Promise<void> {
    await this.git(["config", "commit.gpgsign", enabled ? "true" : "false"]);
  }

  /**
   * GitGpgConfigUtils.readAvailableSecretKeys: `gpg --list-secret-keys --with-colons` with the
   * repository's gpg.program; the keys that can sign (parseSecretKeys / checkKeyCapabilities).
   */
  async listGpgSecretKeys(): Promise<Array<{ id: string; description?: string }>> {
    const program = (await this.git(["config", "--get", "gpg.program"]).catch(() => "")).trim() || "gpg";
    let output: string;
    try {
      output = (await execFileAsync(program, ["--list-secret-keys", "--with-colons", "--fixed-list-mode", "--batch", "--no-tty"], {
        cwd: this._workspaceRoot,
        encoding: "utf8",
        timeout: 15000,
      })).stdout;
    } catch {
      throw new Error("Cannot run GPG. Check that the gnupg package is installed.");
    }
    return parseGpgSecretKeys(output);
  }

  // ── Clone ──

  async cloneRepo(
    url: string,
    directory: string,
    shallow?: boolean,
    branch?: string,
  ): Promise<void> {
    const args = ["clone"];
    if (shallow) args.push("--depth", "1");
    if (branch) args.push("--branch", branch);
    args.push("--", url, directory);
    await this.git(args, path.dirname(directory));
  }

  // ── Submodule ──

  async submoduleList(): Promise<
    { path: string; hash: string; name: string }[]
  > {
    try {
      const output = await this.git(["submodule", "status"]);
      return output
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const match = line.match(/^[ +\-U]?([a-f0-9]+)\s+(.+?)(?:\s+\(.*\))?$/i);
          if (!match) return null;
          return { hash: match[1], path: match[2], name: match[2] };
        })
        .filter(Boolean) as { path: string; hash: string; name: string }[];
    } catch {
      return [];
    }
  }

  async submoduleAdd(url: string, subPath?: string): Promise<void> {
    const args = ["submodule", "add", "--", url];
    if (subPath) args.push(subPath);
    await this.git(args);
  }

  async submoduleUpdate(init?: boolean): Promise<void> {
    const args = ["submodule", "update"];
    if (init) args.push("--init", "--recursive");
    await this.git(args);
  }

  async submoduleSync(): Promise<void> {
    await this.git(["submodule", "sync", "--recursive"]);
  }

  async submoduleDeinit(subPath: string): Promise<void> {
    await this.git(["submodule", "deinit", "-f", "--", subPath]);
  }

  // ── Apply Patch from file ──

  async applyPatchFromFile(filePath: string, check?: boolean): Promise<string> {
    const args = ["apply"];
    if (check) args.push("--check");
    args.push("--", filePath);
    return this.git(args);
  }

  // ── Reset with keep mode ──

  async resetToCommitKeep(hash: string): Promise<void> {
    await this.git(["reset", "--keep", await this.safeRev(hash)]);
  }

  private async _remoteRefExists(ref: string): Promise<boolean> {
    try {
      await this.git(["show-ref", "--verify", `refs/remotes/${ref}`]);
      return true;
    } catch {
      return false;
    }
  }

  private async _hasHead(): Promise<boolean> {
    try {
      await this.git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
      return true;
    } catch (error: any) {
      if (error?.code === 1) return false;
      throw error;
    }
  }

  /**
   * IntelliJ lists every untracked file (--untracked-files=all). A repository
   * that turns untracked listing off usually does so because scanning is too
   * slow, so status.showUntrackedFiles=no is honoured.
   */
  private async _untrackedFilesMode(): Promise<"all" | "no"> {
    const value = (await this.git([
      "config", "--default", "normal", "--get", "status.showUntrackedFiles",
    ])).trim().toLowerCase();
    return ["no", "false", "off", "0"].includes(value) ? "no" : "all";
  }

  private async _pathsWithRenameSources(filePaths: string[]): Promise<string[]> {
    const { staged } = await this.getStatus({ untracked: false });
    const paths = new Set(filePaths);
    for (const file of staged) {
      if (file.status === "renamed" && file.oldPath && paths.has(file.path)) {
        paths.add(file.oldPath);
      }
    }
    return [...paths];
  }

  private _resolveWorktreePath(filePath: string): string {
    const root = path.resolve(this._workspaceRoot);
    const absolute = path.resolve(root, filePath);
    const relative = path.relative(root, absolute);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative) || relative.split(path.sep).some((part) => part.toLowerCase() === ".git")) {
      throw new Error(`Invalid worktree file path: ${filePath}`);
    }
    for (let dir = path.dirname(absolute); dir !== root; dir = path.dirname(dir)) {
      if (worktreeEntryExists(dir) && fs.lstatSync(dir).isSymbolicLink()) {
        throw new Error(`Worktree file path contains a symbolic link: ${filePath}`);
      }
    }
    return absolute;
  }

  /** `head`: the HEAD the operation works on (its snapshot), else HEAD as it is now. */
  private async _assertCommitOnCurrentBranch(
    hash: string,
    operation: string,
    head = "HEAD",
  ): Promise<void> {
    if (!/^[a-f0-9]{4,40}$/i.test(hash)) {
      throw new Error(`Invalid commit hash: ${hash}`);
    }
    try {
      await this.git(["merge-base", "--is-ancestor", hash, await this.safeRev(head)]);
    } catch {
      throw new Error(
        `Cannot ${operation} commit ${hash.substring(0, 8)} because it is not part of the current branch`,
      );
    }
  }

  private _quoteShellArg(arg: string): string {
    return `'${arg.replace(/'/g, `'\\''`)}'`;
  }

  private _shellEditorCommand(scriptPath: string): string {
    // Git already invokes editor command strings through its bundled POSIX
    // shell. Source the helper in that shell so no second interpreter process
    // (especially the extension-host Node binary) needs to start.
    return `. ${this._quoteShellArg(scriptPath)}`;
  }

  // ── Merge conflict presentation (IntelliJ GitDefaultMergeDialogCustomizer) ──

  private async _resolveRef(ref: string): Promise<string | undefined> {
    let revision: string;
    try {
      revision = await this.safeRev(ref);
    } catch {
      return undefined;
    }
    const output = await this.gitAllowNonZero(["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]).catch(() => "");
    return output.trim() || undefined;
  }

  /**
   * IntelliJ resolveBranchName: the single local branch at `hash`, else the
   * single remote one; `preferred` breaks a tie.
   */
  private async _branchNameAt(hash: string, preferred?: string): Promise<string | undefined> {
    const at = async (namespace: "refs/heads" | "refs/remotes") =>
      (await this.gitAllowNonZero(["for-each-ref", "--points-at", hash, "--format=%(refname:short)", namespace]).catch(() => ""))
        .split("\n")
        .map((name) => name.trim())
        .filter((name) => name && !name.endsWith("/HEAD"));
    let branches = await at("refs/heads");
    if (branches.length === 0) branches = await at("refs/remotes");
    if (branches.length === 1) return branches[0];
    return preferred && branches.includes(preferred) ? preferred : undefined;
  }

  /** The branch a rebase in progress rewrites, from rebase-merge|rebase-apply/head-name. */
  private _rebasingBranch(): string | undefined {
    const gitDir = resolveGitDir(this._workspaceRoot);
    for (const dir of ["rebase-merge", "rebase-apply"]) {
      try {
        const headName = fs.readFileSync(path.join(gitDir, dir, "head-name"), "utf-8").trim();
        if (headName.startsWith("refs/heads/")) return headName.slice("refs/heads/".length);
      } catch {
        // not this backend
      }
    }
    return undefined;
  }

  private _rebaseOnto(): string | undefined {
    const gitDir = resolveGitDir(this._workspaceRoot);
    for (const dir of ["rebase-merge", "rebase-apply"]) {
      try {
        const onto = fs.readFileSync(path.join(gitDir, dir, "onto"), "utf-8").trim();
        if (onto) return onto;
      } catch {
        // not this backend
      }
    }
    return undefined;
  }

  /**
   * Description, 3-way pane titles and Conflicts dialog columns for the
   * operation in progress (GitDefaultMergeDialogCustomizer, GitMergeProvider).
   */
  async getMergeConflictContext(): Promise<MergeConflictContext> {
    const state = this.getOperationState();
    const short = (hash: string) => hash.substring(0, 8);
    const current = async () => {
      const branch = (await this.gitAllowNonZero(["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "")).trim();
      if (branch) return branch;
      const head = await this._resolveRef("HEAD");
      return head ? short(head) : "HEAD";
    };
    const subjectAndAuthor = async (ref: string) => {
      const output = await this.gitAllowNonZero(["log", "-1", "--format=%an%x00%B", await this.safeRev(ref), "--"]).catch(() => "");
      const [author, message] = output.split("\0");
      return { author: author?.trim() ?? "", message: message?.trim() ?? "" };
    };
    const fallback: MergeConflictContext = {
      reversed: state.type === "rebase",
      description: "The following files have conflicts:",
      yoursTitle: "Your version",
      theirsTitle: "Changes from server",
      yoursColumn: "Yours",
      theirsColumn: "Theirs",
    };
    try {
      if (state.type === "merge") {
        const currentBranch = await current();
        const mergeHead = await this._resolveRef("MERGE_HEAD");
        const gitDir = resolveGitDir(this._workspaceRoot);
        let preferred: string | undefined;
        try {
          const firstLine = fs.readFileSync(path.join(gitDir, "MERGE_MSG"), "utf-8").split(/\r?\n/)[0] ?? "";
          preferred = /'([^']+)'/.exec(firstLine)?.[1];
        } catch {
          preferred = undefined;
        }
        if (!mergeHead) return fallback;
        const mergeBranch = (await this._branchNameAt(mergeHead, preferred)) ?? short(mergeHead);
        const base = (await this.gitAllowNonZero(["merge-base", "--", "HEAD", mergeHead]).catch(() => "")).trim();
        return {
          ...(base ? { yoursDetails: { range: [base, "HEAD"] as [string, string] }, theirsDetails: { range: [base, mergeHead] as [string, string] } } : {}),
          reversed: false,
          description: `Merging branch ${mergeBranch} into branch ${currentBranch}`,
          yoursTitle: `Changes from ${currentBranch}`,
          theirsTitle: `Changes from ${mergeBranch}`,
          yoursColumn: `Yours (${currentBranch})`,
          theirsColumn: `Theirs (${mergeBranch})`,
        };
      }
      if (state.type === "rebase") {
        const rebasing = this._rebasingBranch();
        const onto = this._rebaseOnto();
        const ontoBranch = onto ? await this._branchNameAt(onto) : undefined;
        const rebaseHead = await this._resolveRef("REBASE_HEAD");
        const rebasingPart = rebasing ? ` branch ${rebasing}` : "";
        let description = ontoBranch
          ? `Rebasing${rebasingPart} onto branch ${ontoBranch}${onto ? `, revision ${short(onto)}` : ""}`
          : onto
            ? `Rebasing${rebasingPart} onto ${short(onto)}`
            : `Rebasing${rebasingPart} onto diverging branches`;
        if (rebaseHead) {
          const { author, message } = await subjectAndAuthor(rebaseHead);
          description += `. Current commit ${short(rebaseHead)} made by ${author}:${message ? `\n${message}` : ""}`;
        }
        const headLabel = rebasing ?? (rebaseHead ? short(rebaseHead) : "HEAD");
        const rebaseBase = rebaseHead && onto ? (await this.gitAllowNonZero(["merge-base", "--", rebaseHead, onto]).catch(() => "")).trim() : "";
        return {
          ...(rebaseHead ? { yoursDetails: { commit: rebaseHead } } : {}),
          ...(rebaseBase ? { theirsDetails: { range: [rebaseBase, "HEAD"] as [string, string] } } : {}),
          reversed: true,
          description,
          yoursTitle: rebaseHead ? `Rebasing ${short(rebaseHead)} from ${headLabel}` : `Your version, branch ${headLabel}`,
          theirsTitle: ontoBranch ? `Already rebased commits and commits from ${ontoBranch}` : "Already rebased commits",
          yoursColumn: rebasing ? `Yours (${rebasing})` : "Yours",
          theirsColumn: ontoBranch ? `Theirs (${ontoBranch})` : "Theirs",
        };
      }
      if (state.type === "cherry-pick") {
        const pick = await this._resolveRef("CHERRY_PICK_HEAD");
        const currentBranch = await current();
        if (!pick) return fallback;
        const { author, message } = await subjectAndAuthor(pick);
        const pickBase = (await this.gitAllowNonZero(["merge-base", "--", pick, "HEAD"]).catch(() => "")).trim();
        return {
          ...(pickBase ? { yoursDetails: { range: [pickBase, "HEAD"] as [string, string] } } : {}),
          theirsDetails: { commit: pick },
          reversed: false,
          description: `Conflicts during cherry-picking commit ${short(pick)}${author ? ` made by ${author}` : ""}${message ? `\n${message}` : ""}`,
          yoursTitle: "Local Changes",
          theirsTitle: `Changes from cherry-pick ${short(pick)}`,
          yoursColumn: `Yours (${currentBranch})`,
          theirsColumn: "Theirs (cherry-pick)",
        };
      }
      if (state.type !== "none") {
        return { ...fallback, yoursColumn: `Yours (${await current()})` };
      }
    } catch {
      return fallback;
    }
    return fallback;
  }

  /** GitMergeProvider StatusColumn: each side's status of every conflicted file. */
  async getConflictSideStatuses(paths?: string[]): Promise<ConflictSideStatus[]> {
    const output = await this.git(["ls-files", "-u", "-z", "--", ...literalPathspecs(paths ?? [])]);
    const stages = new Map<string, Set<string>>();
    for (const entry of output.split("\0").filter(Boolean)) {
      const tab = entry.indexOf("\t");
      if (tab < 0) continue;
      const file = entry.slice(tab + 1);
      const stage = entry.slice(0, tab).split(" ")[2];
      if (!stages.has(file)) stages.set(file, new Set());
      stages.get(file)!.add(stage);
    }
    const reversed = this.isConflictSidesReversed();
    return [...stages.entries()].map(([file, present]) => {
      const ours = present.has("2") ? "Modified" : "Deleted";
      const theirs = present.has("3") ? "Modified" : "Deleted";
      return { path: file, yours: reversed ? theirs : ours, theirs: reversed ? ours : theirs };
    });
  }

  // ── Commit panel (domain C) ──

  /**
   * GitConflictsUtil.getConflictType for a porcelain v2 unmerged XY code
   * (X = ours, Y = theirs); during a rebase "you" are the replayed commit.
   */
  private _conflictType(xy: string): string | undefined {
    const reversed = (() => {
      try {
        return this.isConflictSidesReversed();
      } catch {
        return false;
      }
    })();
    const [ours, theirs] = reversed ? [xy[1], xy[0]] : [xy[0], xy[1]];
    if (ours === "D" && theirs === "D") return "both deleted";
    if (ours === "A" && theirs === "A") return "both added";
    if (ours === "U" && theirs === "U") return "both modified";
    if (ours === "D") return "deleted by you";
    if (theirs === "D") return "deleted by them";
    if (ours === "A") return "added by you";
    if (theirs === "A") return "added by them";
    return undefined;
  }

  /** Staged ↔ Local diff "Revert": discard one unstaged hunk from the working tree. */
  /**
   * Rollback of a hunk of the preview (`expectedDiff`: the unstaged diff it was shown in). As
   * LineStatusTrackerBase.rollbackChanges finds its block again and does nothing when it is gone,
   * nothing is rolled back when the file's diff changed while the request waited.
   */
  async revertHunk(patch: FaithfulPatch, expectedDiff?: { filePath: string; diff: string }): Promise<void> {
    await this._locked("Rollback", async () => {
      if (expectedDiff) await this._assertWorkingDiff(expectedDiff.filePath, false, expectedDiff.diff, ROLLBACK_CHANGED);
      await this._applyPatch(patch, ["--reverse"]);
    });
  }

  /**
   * GitRepositoryReader.readHooksInfo: a pre-commit or commit-msg hook in the
   * hooks directory (core.hooksPath aware), or a config-based hook for them.
   */
  async hasCommitHooks(): Promise<boolean> {
    const hooksDir = (await this.gitAllowNonZero(["rev-parse", "--git-path", "hooks"]).catch(() => "")).trim();
    if (hooksDir) {
      const dir = path.resolve(this._workspaceRoot, hooksDir);
      for (const hook of ["pre-commit", "commit-msg"]) {
        try {
          if (fs.statSync(path.join(dir, hook)).isFile()) return true;
        } catch {
          /* missing hook */
        }
      }
    }
    const events = await this.gitAllowNonZero(["config", "--get-regexp", "^hook\\..*\\.event$"]).catch(() => "");
    return events.split("\n").some((line) => /\s(pre-commit|commit-msg)\s*$/.test(line));
  }

  /** `user.name <user.email>` of the repository configuration, or "". */
  async getCurrentUserIdent(): Promise<string> {
    const read = async (key: "user.name" | "user.email") =>
      (await this.gitAllowNonZero(["config", "--get", key]).catch(() => "")).trim();
    const [name, email] = await Promise.all([read("user.name"), read("user.email")]);
    if (!name && !email) return "";
    return email ? `${name} <${email}>`.trim() : name;
  }

  // ── IntelliJ Git dialogs (domain D) ──

  /** GitReferenceValidator: the commit a reference names, or why it is invalid. */
  async validateRevision(revision: string): Promise<{ ok: boolean; text: string }> {
    const ref = revision.trim() || "HEAD";
    const hash = await this._resolveRef(ref);
    if (!hash) return { ok: false, text: "The commit or object name is invalid." };
    const summary = (await this.gitAllowNonZero(["log", "-1", "--format=%h %s", hash]).catch(() => "")).trim();
    return { ok: true, text: summary || hash.substring(0, 8) };
  }

  /** GitTagDialog: `git tag [-f] [-a -m message] name [commit]`. */
  async createTagWithOptions(name: string, commit: string | undefined, message: string | undefined, force: boolean): Promise<void> {
    const args = ["tag"];
    if (force) args.push("-f");
    if (message?.trim()) args.push("-a", "-m", message);
    args.push("--", name);
    if (commit?.trim()) args.push(commit.trim());
    await this.git(args);
  }

  /**
   * GitNewBranchDialog options (GitBranchCheckoutOperation): checkout or only
   * create, overwrite (`-B`/`-f`) and tracking for a remote start point.
   */
  async createBranchWithOptions(
    name: string,
    from: string | undefined,
    checkout: boolean,
    overwrite: boolean,
    track: boolean,
  ): Promise<void> {
    return this._freezing("Git checkout", async () => {
      const startPoint = from?.trim() || "HEAD";
      const trackFlag = track ? "--track" : "--no-track";
      if (checkout) {
        await this.checkout(startPoint, { newBranch: name, reset: overwrite, track });
      } else {
        await this.git(["branch", ...(overwrite ? ["-f"] : []), trackFlag, "--", name, startPoint]);
      }
    });
  }

  /** GitResetDialog (Reset HEAD…). */
  async resetHead(revision: string, mode: "mixed" | "soft" | "hard"): Promise<void> {
    await this.git(["reset", `--${mode}`, await this.safeRev(revision.trim() || "HEAD")]);
  }

  /** GitCheckoutFromInputAction: GitBrancher.checkout(reference, detach = true). */
  async checkoutDetached(reference: string, options: Pick<CheckoutOptions, "force" | "ignoreOtherWorktrees"> = {}): Promise<CheckoutResult> {
    return this.checkout(reference, { ...options, detach: true });
  }

  /** GitPullDialog: `git pull [options] remote branch`. */
  async pullWithFlags(remote: string | undefined, branch: string | undefined, flags: GitPullOptionFlag[], options: { currentBranch?: string } = {}): Promise<string> {
    return this._freezing("Git Update", async () => {
      // I3/I6: the update of a rejected push (GitPushOperation.update → GitUpdateProcess) pulls the
      // remote branch into the branch that was pushed. What that was decided from — the branch
      // checked out, no unfinished operation (GitUpdateProcess.isUpdateNotReady) — is read again
      // here, holding the repository's lock, right before the pull: a branch checked out while the
      // Push Rejected dialog was open is never merged into.
      if (options.currentBranch !== undefined) await this._assertUpdateReady(options.currentBranch);
      const args = ["pull", ...flags.filter((flag) => PULL_FLAGS.has(flag))];
      // Without --rebase the dialog merges; say so, as a bare pull refuses to
      // reconcile diverged branches when nothing is configured (see pull()).
      if (!flags.includes("--rebase")) args.push("--no-rebase");
      // I5: the repository and the branch after `--`.
      if (remote) args.push("--", remote, ...(branch ? [branch] : []));
      return this.git(args);
    });
  }

  /**
   * GitUpdateProcess.isUpdateNotReady for the branch `expected`: it is still the branch checked out,
   * and the repository has no unfinished merge or rebase and no unmerged files. Otherwise an
   * UpdateNotReadyError says why (nothing was changed). Called holding the repository's lock.
   */
  private async _assertUpdateReady(expected: string): Promise<void> {
    await this._assertOnBranch(expected, "it was not updated");
    const state = this.getOperationState().type;
    // update.process.error.message.unfinished.merge / update.process.error.description.unfinished.rebase
    if (state === "merge") throw new UpdateNotReadyError("You have unfinished merge. These conflicts must be resolved before update.");
    if (state === "rebase") throw new UpdateNotReadyError("You have unfinished rebase process. These conflicts must be resolved before update.");
    // update.process.error.message.unmerged.files
    if ((await this.gitAllowNonZero(["ls-files", "-u"])).trim()) {
      throw new UpdateNotReadyError("Unmerged files detected. These conflicts must be resolved before update.");
    }
  }

  /**
   * `expected` is still the branch checked out — the one a dialog named ("Merge into <branch>",
   * "Pull to <branch>", the rebase of the current branch). Otherwise an UpdateNotReadyError
   * (`what`: what was not done). Called holding the repository's lock, right before the operation.
   */
  private async _assertOnBranch(expected: string, what: string): Promise<void> {
    const checkedOut = (await this.gitAllowNonZero(["symbolic-ref", "-q", "HEAD"])).trim();
    if (checkedOut !== `refs/heads/${expected}`) throw new UpdateNotReadyError(`"${expected}" is no longer the current branch: ${what}`);
  }

  /**
   * GitUnstashAsDialog (GitStashOperations.unstash): `git stash branch` for
   * "As new branch", otherwise apply or pop, with `--index` for "Reinstate index".
   */
  /** Returns a warning when the changes were applied but the popped entry could not be dropped cleanly (see stashPop). */
  async unstash(index: number, hash: string | undefined, options: { pop: boolean; keepIndex: boolean; branch?: string }): Promise<string | undefined> {
    let warning: string | undefined;
    await this._enqueueStashOperation(async () => {
      const ref = await this._resolveStashRef(index, hash);
      if (options.branch?.trim()) {
        // `stash branch` drops only an entry named stash@{n}: given the commit, it is dropped here.
        await this.git(["stash", "branch", nonOption(options.branch.trim(), "branch name"), await this.safeRev(hash ?? ref)]);
        if (hash) warning = this._stashCleanupWarning(await dropStash(this, hash), hash);
        return;
      }
      if (!hash || !options.pop) {
        await this.git(["stash", options.pop ? "pop" : "apply", ...(options.keepIndex ? ["--index"] : []), await this.safeRev(hash ?? ref)]);
        return;
      }
      await this.git(["stash", "apply", ...(options.keepIndex ? ["--index"] : []), await this.safeRev(hash)]);
      warning = this._stashCleanupWarning(await dropStash(this, hash), hash);
    });
    return warning;
  }

  /** GitStashDialog: `git stash push [--keep-index] [--include-untracked] [-m message]`. */
  async stashPushWithOptions(message: string | undefined, keepIndex: boolean, includeUntracked: boolean): Promise<void> {
    await this._enqueueStashOperation(async () => {
      const args = ["stash", "push"];
      if (keepIndex) args.push("--keep-index");
      if (includeUntracked) args.push("--include-untracked");
      if (message?.trim()) args.push("-m", message.trim());
      await this.git(args);
    });
  }

  /**
   * GitRebaseDialog: `git rebase [options] [--onto newBase] [upstream] [branch]`.
   * An interactive rebase goes through the Interactive Rebase dialog instead.
   */
  async rebaseWithOptions(
    upstream: string | undefined,
    onto: string | undefined,
    branch: string | undefined,
    flags: GitRebaseOptionFlag[],
    current?: string,
  ): Promise<void> {
    return this._freezing("Git Rebase", async () => {
      // I3: without a branch the dialog rebases the current one it showed: still checked out.
      if (!branch?.trim() && current !== undefined) await this._assertOnBranch(current, "nothing was rebased");
      const args = ["rebase", ...flags.filter((flag) => flag !== "--interactive" && REBASE_FLAGS.has(flag))];
      if (onto?.trim()) args.push("--onto", onto.trim());
      // I5: upstream and branch after `--` (rebase's parse-options ends the options there).
      args.push("--");
      if (!flags.includes("--root") && upstream?.trim()) args.push(upstream.trim());
      if (branch?.trim()) args.push(branch.trim());
      await this.git(args);
    });
  }

  // ── Editor integration: Annotate, Compare, Update Project ──

  /** Runs Git with `input` on stdin (`blame --contents -`). */
  private _gitWithInput(args: string[], input: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = execFile(
        gitExecutable(),
        args,
        {
          cwd: this._workspaceRoot,
          maxBuffer: MAX_BUFFER,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: ":" },
        },
        (error, stdout, stderr) => {
          if (error) {
            const reason = [stderr, stdout]
              .map((part) => String(part ?? "").trim())
              .filter(Boolean)
              .join("\n");
            this._logToConsole(args, reason || error.message, true);
            if (reason) error.message = reason;
            reject(error);
            return;
          }
          this._logToConsole(args, String(stdout), false);
          resolve(String(stdout));
        },
      );
      // Git may exit (bad path) before reading stdin; ignore the EPIPE.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(input);
    });
  }

  /**
   * The file's revisions, newest first, with full messages: GitFileAnnotation
   * colors annotations by this order, bolds the newest one and reads tooltip
   * messages from it.
   */
  async getFileRevisions(
    filePath: string,
    ref?: string,
  ): Promise<Array<{
    hash: string;
    message: string;
    authorName: string;
    authorTimestamp: number;
    /** Path of the file in this revision (follows renames). */
    path: string;
  }>> {
    const absPath = path.isAbsolute(filePath) ? filePath : path.join(this._workspaceRoot, filePath);
    const relPath = path.relative(this._workspaceRoot, absPath).split(path.sep).join("/");
    const output = await this.git([
      "log",
      "--follow",
      "--name-only",
      "-z",
      `--format=${RECORD_SEP}%H${FIELD_SEP}%an${FIELD_SEP}%at${FIELD_SEP}%B${FIELD_SEP}`,
      ...(ref ? [await this.safeRev(ref)] : []),
      "--",
      ...literalPathspecs([relPath]),
    ]);
    const revisions: Array<{ hash: string; message: string; authorName: string; authorTimestamp: number; path: string }> = [];
    let lastPath = relPath;
    for (const record of output.split(RECORD_SEP)) {
      const fields = record.split(FIELD_SEP);
      if (fields.length < 5) continue;
      // --name-only lists the file after the format; a merge lists nothing.
      const changedPath = nulSeparatedNames(fields[4])[0];
      if (changedPath) lastPath = changedPath;
      revisions.push({
        hash: fields[0].trim(),
        authorName: fields[1],
        authorTimestamp: parseInt(fields[2], 10) || 0,
        message: fields[3].replace(/\s+$/, ""),
        path: changedPath ?? lastPath,
      });
    }
    return revisions;
  }

  /** Last commit that changed `filePath` up to `ref` (GitHistoryUtils.getCurrentRevision). */
  async getLastCommitForPath(filePath: string, ref = "HEAD"): Promise<string | undefined> {
    const output = await this.gitAllowNonZero([
      "log", "-1", "--format=%H", await this.safeRev(ref), "--", ...literalPathspecs([filePath]),
    ]).catch(() => "");
    return output.trim() || undefined;
  }

  /** Revisions that changed a folder, newest first (Compare with Revision… of a directory). */
  async getFolderRevisions(folderPath: string): Promise<Array<{
    hash: string;
    message: string;
    authorName: string;
    authorTimestamp: number;
    path: string;
  }>> {
    const output = await this.git([
      "log", `--format=${RECORD_SEP}%H${FIELD_SEP}%an${FIELD_SEP}%at${FIELD_SEP}%B`, "--",
      ...(folderPath ? literalPathspecs([folderPath]) : ["."]),
    ]);
    return output.split(RECORD_SEP).map((record) => record.split(FIELD_SEP)).filter((fields) => fields.length >= 4)
      .map(([hash, authorName, at, message]) => ({
        hash: hash.trim(), authorName, authorTimestamp: Number(at), message: message.trim(), path: folderPath,
      }));
  }

  async pathExistsInRevision(ref: string, filePath: string): Promise<boolean> {
    try {
      await this.git(["cat-file", "-e", `${await this.safeRev(ref)}:${filePath}`]);
      return true;
    } catch {
      return false;
    }
  }

  async getHeadHash(): Promise<string | undefined> {
    return this._resolveRef("HEAD");
  }

  /** "N files updated in M commits" (GitUpdateSession) between two revisions. */
  async getUpdateStats(from: string, to = "HEAD"): Promise<{ files: number; commits: number }> {
    [from, to] = await this.safeRevs([from, to]);
    const [count, names] = await Promise.all([
      this.git(["rev-list", "--count", `${from}..${to}`]),
      this.git(["diff", "--name-only", "-z", from, to, "--"]),
    ]);
    return {
      commits: parseInt(count.trim(), 10) || 0,
      files: names.split("\0").filter(Boolean).length,
    };
  }

  async remoteBranchExists(remote: string, branch: string): Promise<boolean> {
    return this._remoteRefExists(`${remote}/${branch}`);
  }

  /** Clone dialog: "Shallow clone with a history truncated to N commits". */
  async cloneWithDepth(url: string, directory: string, depth?: number): Promise<void> {
    const args = ["clone"];
    if (depth && depth > 0) args.push("--depth", String(depth));
    args.push("--", url, directory);
    await this.git(args, path.dirname(directory));
  }

  /**
   * GitRecentCheckoutBranches.collectRecentCheckoutBranches: the targets of
   * the latest `checkout:` reflog entries that are still local branches,
   * most recent first.
   */
  async getRecentCheckoutBranches(maxEntries = 50): Promise<string[]> {
    const output = await this.gitAllowNonZero([
      "reflog", "--max-count", String(maxEntries), "--grep-reflog", "checkout:", "--format=%gs",
    ]);
    const localBranches = new Set(
      (await this.gitAllowNonZero(["for-each-ref", "--format=%(refname:short)", "refs/heads"]))
        .split("\n")
        .filter(Boolean),
    );
    const branches: string[] = [];
    for (const line of output.split("\n")) {
      const toIndex = line.lastIndexOf(" to ");
      if (toIndex <= 0) continue;
      const name = line.slice(toIndex + 4).trim();
      if (localBranches.has(name) && !branches.includes(name)) branches.push(name);
    }
    return branches;
  }

  // ── Git Log actions: preserved local changes, selected changes, patches ──

  /** ChangeListManager.haveChangesUnder: tracked files differ from HEAD (untracked files are not changes). */
  async hasTrackedLocalChanges(): Promise<boolean> {
    return (await this.git(["status", "--porcelain=v1", "-z", "--untracked-files=no"])).length > 0;
  }

  /** git cherry-pick, with `-x` ("(cherry picked from commit …)") when asked. */
  async cherryPickWithSuffix(hash: string, addSuffix: boolean): Promise<void> {
    await this.git(["cherry-pick", ...(addSuffix ? ["-x"] : []), await this.safeRev(hash)]);
  }

  /**
   * GitPreservingProcess / GitRebaseProcess.saveLocalChangesOrError: tracked
   * local changes are stashed ("Uncommitted changes before {0} at {1}")
   * before `operation` and popped afterwards, with --index as
   * GitStashChangesSaver does in the staging area mode. When the operation
   * leaves a rebase stopped (conflicts, edit), the stash becomes that rebase's
   * autostash: Git applies it when the rebase is continued or aborted. A
   * failed operation still restores the changes and rethrows its error, with
   * the outcome in `error.localChanges`.
   */
  async runWithPreservedLocalChanges<T>(
    operationTitle: string,
    operation: () => Promise<T>,
  ): Promise<{ result: T; localChanges: PreservedLocalChanges }> {
    // GitPreservingProcess runs as a GitFreezingProcess: saving, the operation and restoring hold
    // the repository's lock, so nothing of this extension changes the working tree in between, and
    // freeze the local changes, so nothing derived from them changes before they are back (freeze.ts).
    const title = operationTitle.charAt(0).toUpperCase() + operationTitle.slice(1);
    return withFreezingLocks([this._workspaceRoot], `Git ${title}`, () => this._runWithPreservedLocalChanges(operationTitle, operation));
  }

  private async _runWithPreservedLocalChanges<T>(
    operationTitle: string,
    operation: () => Promise<T>,
  ): Promise<{ result: T; localChanges: PreservedLocalChanges }> {
    if (!(await this.hasTrackedLocalChanges())) {
      return { result: await operation(), localChanges: "none" };
    }
    const title = operationTitle.charAt(0).toUpperCase() + operationTitle.slice(1);
    const message = `Uncommitted changes before ${title} at ${formatStashDate(new Date())}`;
    // savedStash.saveToStash: the entry is created and stored by its commit (`stash create` +
    // `stash store` + `reset --hard`), so it is ours whatever else is stashed meanwhile.
    let stash: SavedStash | undefined;
    try {
      await this._enqueueStashOperation(async () => {
        stash = await saveToStash(this, message);
      });
    } catch (error: any) {
      // GitBundle save.notification.failed.stash.text
      const kept = error instanceof StashCleanError
        ? `\nThe changes were saved to stash ${stashName(error.saved)} before the working tree could be cleaned; the working tree may still contain some of them.`
        : "";
      throw new Error(`Could not stash local uncommitted changes:\n${error?.message ?? error}${kept}`);
    }
    if (!stash) return { result: await operation(), localChanges: "none" };
    const saved: SavedStash = stash;
    let result: T;
    try {
      result = await operation();
    } catch (error) {
      const localChanges = await this._restorePreservedChanges(saved, operationTitle);
      if (error && typeof error === "object") (error as { localChanges?: PreservedLocalChanges }).localChanges = localChanges;
      throw error;
    }
    return { result, localChanges: await this._restorePreservedChanges(saved, operationTitle) };
  }

  private async _restorePreservedChanges(stash: SavedStash, operation: string): Promise<PreservedLocalChanges> {
    const gitDir = resolveGitDir(this._workspaceRoot);
    const rebaseDir = ["rebase-merge", "rebase-apply"]
      .map((name) => path.join(gitDir, name))
      .find((dir) => fs.existsSync(dir));
    if (rebaseDir) {
      const autostash = path.join(rebaseDir, "autostash");
      if (fs.existsSync(autostash)) return "saved";
      worktreeFs.writeFileSync(this._workspaceRoot, autostash, `${stash.hash}\n`);
      let problem: string | undefined;
      await this._enqueueStashOperation(async () => {
        problem = dropProblemText(await dropStash(this, stash.hash), stash.hash);
      }).catch((error) => { problem = `The stash ${stash.hash.slice(0, 8)} could not be removed from the stash list: ${error?.message ?? error}`; });
      // The rebase applies its autostash when it is continued or aborted.
      return problem ? { kind: "rebase", warning: `Local changes were handed to the stopped rebase, which restores them when it ends. ${problem}` } : "rebase";
    }
    // --index keeps the staged state; when the index cannot be restored
    // ("Conflicts in index"), the files are restored without it (savedStash.restoreFromStash).
    const restored = await this.restoreSavedStash(stash, { index: true })
      .catch((error): StashRestore => ({ kind: "failed", reason: String(error?.message ?? error) }));
    if (restored.kind === "restored" || restored.kind === "conflicts") return restored.kind;
    return { kind: restored.kind, warning: restoreProblemText(restored, stash, operation) ?? "" };
  }

  /**
   * RevertSelectedChangesAction (Revert Selected Changes / Cherry-Pick
   * Selected Changes): the changes `hash` made to `filePaths`, reversed or
   * not, go into the working tree only, as PatchApplier does; the index is
   * left alone. A file whose patch does not apply is merged three-way
   * (git merge-file), keeping conflict markers. Returns those files.
   */
  async applyCommitChangesToWorkingTree(
    hash: string,
    filePaths: string[],
    reverse: boolean,
  ): Promise<{ conflicts: string[] }> {
    return this._locked("Apply changes", async () => {
      if (!/^[0-9a-f]{4,40}$/i.test(hash)) throw new Error(`Invalid commit hash: ${hash}`);
      const commit = (await this.git(["rev-parse", "--verify", `${hash}^{commit}`])).trim();
      const parent = (await this.gitAllowNonZero(["rev-parse", "--verify", "--quiet", `${commit}^1`]).catch(() => "")).trim();
      const changes = (await this.getCommitFiles(commit)).filter((change) => filePaths.includes(change.path));
      if (changes.length === 0) throw new Error("No changes selected");
      // The commit's patch as bytes: a Latin-1 line decoded as UTF-8 would be applied changed.
      const patchOf = (paths: string[]) => this.gitBuffer([
        "diff-tree", "--root", "--no-commit-id", "-r", "-p", "--binary", "-M",
        "--diff-merges=first-parent", commit, "--", ...literalPathspecs(paths),
      ]);
      const gitDir = resolveGitDir(this._workspaceRoot);
      const temporary: string[] = [];
      const tempFile = (content: string | Buffer) => {
        const file = path.join(gitDir, `.intellij-git-apply-${crypto.randomBytes(8).toString("hex")}`);
        worktreeFs.writeFileSync(this._workspaceRoot, file, content);
        temporary.push(file);
        return file;
      };
      const apply = (patch: Buffer) => this.git(["apply", "--whitespace=nowarn", ...(reverse ? ["-R"] : []), "--", tempFile(patch)]);
      const allPaths = changes.flatMap((change) => (change.oldPath ? [change.oldPath, change.path] : [change.path]));
      const conflicts: string[] = [];
      try {
        try {
          await apply(await patchOf(allPaths));
          return { conflicts };
        } catch {
          // Fall back to one file at a time, merging the files that do not apply.
        }
        const failed: string[] = [];
        for (const change of changes) {
          try {
            await apply(await patchOf(change.oldPath ? [change.oldPath, change.path] : [change.path]));
            continue;
          } catch {
            /* merged below when possible */
          }
          const local = path.join(this._workspaceRoot, change.path);
          // merge-file rewrites `local` in place: a symbolic link (or a parent
          // directory linking out of the repository) would make it change a
          // file outside the repository.
          if (change.status !== "modified" || !parent || !(await this._isRegularFileInsideRepository(change.path))) {
            failed.push(change.path);
            continue;
          }
          const blob = async (revision: string, file: string) => (await execFileAsync(gitExecutable(), ["cat-file", "blob", `${await this.safeRev(revision)}:${file}`], {
            cwd: this._workspaceRoot, maxBuffer: MAX_BUFFER, encoding: "buffer",
          }) as unknown as { stdout: Buffer }).stdout;
          const before = tempFile(await blob(parent, change.path));
          const after = tempFile(await blob(commit, change.path));
          const short = commit.slice(0, 8);
          try {
            await this.git(["merge-file", "-L", "Local", "-L", reverse ? short : `${short}^`, "-L", reverse ? `${short}^` : short,
              "--", local, reverse ? after : before, reverse ? before : after]);
          } catch (error: any) {
            // merge-file exits with the number of conflicts; a negative code is a failure.
            if (typeof error?.code === "number" && error.code > 0) conflicts.push(change.path);
            else failed.push(change.path);
          }
        }
        if (failed.length > 0) {
          throw new Error(`Failed to ${reverse ? "revert" : "apply"} changes: ${failed.join(", ")}`);
        }
        return { conflicts };
      } finally {
        for (const file of temporary) worktreeFs.rmSync(this._workspaceRoot, file, { force: true });
      }
    });
  }

  /**
   * TabbedShowHistoryForRevisionAction ("History Up to Here"): the file's
   * history (`--follow`) starting at `revision` instead of HEAD.
   */
  async getFileLogUpTo(
    filePath: string,
    revision: string,
    maxCount = 500,
  ): Promise<{ commits: CommitInfo[]; hasMore: boolean }> {
    if (!/^[0-9a-f]{4,40}$/i.test(revision)) throw new Error(`Invalid commit hash: ${revision}`);
    const output = await this.git([
      "log", `--format=${LOG_FORMAT_WITH_COMMITTER}`, "--decorate=full", "--topo-order", "--follow",
      `--max-count=${maxCount + 1}`, revision, "--", ...literalPathspecs([filePath]),
    ]);
    const commits = output
      .split(RECORD_SEP)
      .filter((record) => record.trim())
      .flatMap((record) => this._parseLogRecord(record, true) ?? []);
    const hasMore = commits.length > maxCount;
    if (hasMore) commits.pop();
    const names = await this.git([
      "log", "--follow", "--name-only", "-z", `--format=${RECORD_SEP}%H${FIELD_SEP}`,
      `--max-count=${maxCount}`, revision, "--", ...literalPathspecs([filePath]),
    ]);
    let lastPath = filePath;
    const paths = new Map<string, string>();
    for (const record of names.split(RECORD_SEP)) {
      const [hash, changed = ""] = record.split(FIELD_SEP);
      if (!hash?.trim()) continue;
      const changedPath = nulSeparatedNames(changed)[0];
      if (changedPath) lastPath = changedPath;
      paths.set(hash.trim(), lastPath);
    }
    for (const commit of commits) {
      const historyPath = paths.get(commit.hash);
      if (historyPath) commit.historyPath = historyPath;
    }
    return { commits, hasMore };
  }

  /**
   * CreatePatchCommitExecutor (Patch File Settings): the patch of commits
   * (`hashes` oldest first) or of some of their files, optionally reversed,
   * with paths relative to `basePath`. A base path inside the repository
   * drops the leading directories, one above it prefixes them.
   */
  async createCommitPatch(
    hashes: string[],
    options: { filePaths?: string[]; reverse?: boolean; basePath?: string } = {},
  ): Promise<Buffer> {
    const args = ["format-patch", "-1", "--stdout"];
    if (options.reverse) args.push("-R");
    if (options.basePath) {
      const root = path.resolve(this._workspaceRoot);
      const base = path.resolve(options.basePath);
      const inside = path.relative(root, base);
      const above = path.relative(base, root);
      if (inside && !inside.startsWith("..") && !path.isAbsolute(inside)) {
        args.push(`--relative=${inside.split(path.sep).join("/")}`);
      } else if (above && !above.startsWith("..") && !path.isAbsolute(above)) {
        const prefix = above.split(path.sep).join("/");
        args.push(`--src-prefix=a/${prefix}/`, `--dst-prefix=b/${prefix}/`);
      } else if (inside) {
        // VcsBundle patch.creation.wrong.base.path.for.changes.error
        throw new Error(`Base path doesn't contain all selected changes (use ${root})`);
      }
    }
    const ordered = options.reverse ? [...hashes].reverse() : hashes;
    const patches: Buffer[] = [];
    for (const hash of ordered) {
      patches.push(await this.gitBuffer([
        ...args, await this.safeRev(hash), ...(options.filePaths?.length ? ["--", ...literalPathspecs(options.filePaths)] : []),
      ]));
    }
    return Buffer.concat(patches);
  }

  /** The `--relative` / prefix arguments that make patch paths relative to `basePath` (Patch File Settings "Base path"). */
  private _patchBaseArgs(basePath?: string): { args: string[]; prefix: string; relative: string } {
    if (!basePath) return { args: [], prefix: "", relative: "" };
    const root = path.resolve(this._workspaceRoot);
    const base = path.resolve(basePath);
    const inside = path.relative(root, base);
    const above = path.relative(base, root);
    if (inside && !inside.startsWith("..") && !path.isAbsolute(inside)) {
      const relative = inside.split(path.sep).join("/");
      return { args: [`--relative=${relative}`], prefix: "", relative };
    }
    if (above && !above.startsWith("..") && !path.isAbsolute(above)) {
      const prefix = above.split(path.sep).join("/");
      return { args: [`--src-prefix=a/${prefix}/`, `--dst-prefix=b/${prefix}/`], prefix: `${prefix}/`, relative: "" };
    }
    if (inside) {
      // VcsBundle patch.creation.wrong.base.path.for.changes.error
      throw new Error(`Base path doesn't contain all selected changes (use ${root})`);
    }
    return { args: [], prefix: "", relative: "" };
  }

  /**
   * CreatePatchFromChangesAction for local changes (PatchWriter): tracked
   * files as `git diff` of the staged or unstaged side, unversioned files as
   * new files; `reverse` and `basePath` as in Patch File Settings. The patch
   * is Git's bytes: the files' own encodings and line ends are kept.
   */
  async createLocalPatch(
    filePaths: string[],
    options: { staged?: boolean; head?: boolean; untracked?: string[]; reverse?: boolean; basePath?: string } = {},
  ): Promise<Buffer> {
    const base = this._patchBaseArgs(options.basePath);
    const untracked = new Set(options.untracked ?? []);
    const tracked = filePaths.filter((filePath) => !untracked.has(filePath));
    const parts: Buffer[] = [];
    if (tracked.length > 0) {
      parts.push(await this.gitBuffer([
        "diff", "--binary", ...(options.staged ? ["--cached"] : options.head ? ["HEAD"] : []), ...(options.reverse ? ["-R"] : []), ...base.args,
        "--", ...literalPathspecs(tracked),
      ]));
    }
    for (const filePath of filePaths.filter((candidate) => untracked.has(candidate))) {
      if (base.relative && !filePath.startsWith(`${base.relative}/`)) continue;
      const name = base.prefix + (base.relative ? filePath.slice(base.relative.length + 1) : filePath);
      // PatchWriter / BinaryPatchWriter for an unversioned file: Git itself writes
      // it against /dev/null (`--no-index` exits with 1 when they differ), so a
      // symbolic link becomes mode 120000 with its target as content (never the
      // content of the file it points to, possibly outside the repository), an
      // executable file 100755 (100644 where the file system has no executable
      // bit, as on Windows), and a binary file a "GIT binary patch".
      const diff = byteString(await this.gitBufferAllowNonZero(["diff", "--no-index", "--binary", "--no-ext-diff", "--no-textconv",
        "--src-prefix=a/", "--dst-prefix=b/", "--",
        ...(options.reverse ? [filePath, "/dev/null"] : ["/dev/null", filePath])]));
      if (!diff.startsWith("diff --git ")) throw new Error(`Cannot create a patch of ${filePath}`);
      parts.push(fromByteString(name === filePath ? diff : renamePatchHeader(diff, name)));
    }
    return Buffer.concat(parts);
  }

  /**
   * BranchesDashboardUtil.checkIsMyBranchesSynchronously: a branch is "my" if
   * all its exclusive commits (reachable from no other branch head) are made
   * by the current Git author (VcsUserUtil.isSamePerson: same name or e-mail).
   */
  async getMyBranches(): Promise<string[]> {
    const config = async (key: "user.name" | "user.email") => (await this.git(["config", key]).catch(() => "")).trim().toLowerCase();
    const myName = await config("user.name");
    const myEmail = await config("user.email");
    if (!myName && !myEmail) return [];
    const output = await this.git(["for-each-ref", "--format=%(refname)%09%(symref)", "refs/heads", "refs/remotes"]);
    const refs = output.split("\n").map((line) => line.split("\t")).filter(([ref, symref]) => ref && !symref).map(([ref]) => ref);
    const mine: string[] = [];
    for (const ref of refs) {
      const others = refs.filter((other) => other !== ref);
      const [own, ...rest] = await this.safeRevs([ref, ...others]);
      const authors = await this.git(["log", "--format=%an%x09%ae", own, "--not", ...rest, "--"]).catch(() => "");
      const lines = authors.split("\n").filter(Boolean);
      if (lines.length === 0) continue;
      const allMine = lines.every((line) => {
        const [name, email] = line.toLowerCase().split("\t");
        return (!!myName && name.trim() === myName) || (!!myEmail && email?.trim() === myEmail);
      });
      if (allMine) mine.push(ref.replace(/^refs\/(heads|remotes)\//, ""));
    }
    return mine;
  }

  /**
   * VcsChangesLazilyParsedDetails of a merge commit: the merged conflicts (files
   * that differ from every parent, `git diff-tree --cc`) and the changes to
   * each parent (Show Changes to Parents).
   */
  async getMergeCommitChanges(hash: string, parents: string[]): Promise<{
    files: FileChange[];
    changesToParents: Array<{ parent: string; files: FileChange[] }>;
  }> {
    const changesToParents: Array<{ parent: string; files: FileChange[] }> = [];
    hash = await this.safeRev(hash);
    for (const parent of parents) {
      const output = await this.git(["diff-tree", "-r", "-M", "--name-status", "-z", await this.safeRev(parent), hash, "--"]);
      changesToParents.push({ parent, files: this._parseNameStatus(output, false) });
    }
    const combined = await this.git(["diff-tree", "-r", "--cc", "--no-commit-id", "--name-only", "-z", hash, "--"]);
    const conflicted = new Set(combined.split("\0").filter(Boolean));
    const firstParentFiles = changesToParents[0]?.files ?? [];
    const files = [...conflicted].map((filePath): FileChange =>
      firstParentFiles.find((file) => file.path === filePath) ?? { path: filePath, status: "modified", staged: false });
    return { files, changesToParents };
  }

  /** RepositoryBrowser (GitDirectoryVirtualFile): one directory of `hash`, directories first. */
  async listTreeEntries(hash: string, dir: string): Promise<Array<{ name: string; path: string; type: "tree" | "blob" | "commit" }>> {
    const output = await this.git(["ls-tree", "-z", await this.safeRev(hash), ...(dir ? ["--", `${dir}/`] : [])]);
    const entries = output.split("\0").filter(Boolean).flatMap((record) => {
      const match = record.match(/^\d+ (tree|blob|commit) [0-9a-f]+\t([\s\S]*)$/);
      if (!match) return [];
      const entryPath = match[2];
      return [{ name: entryPath.slice(entryPath.lastIndexOf("/") + 1), path: entryPath, type: match[1] as "tree" | "blob" | "commit" }];
    });
    return entries.sort((a, b) => Number(b.type === "tree") - Number(a.type === "tree") || a.name.localeCompare(b.name));
  }

  /** CommitChangeListDialog: commits the given files (both paths of a rename) as they are locally. */
  async commitPaths(message: string, filePaths: string[], options: CommitOptions & { amend?: boolean; noVerify?: boolean } = {}): Promise<void> {
    if (filePaths.length === 0) throw new Error("No changes selected");
    const args = ["commit", "-m", message];
    // The dialog's Git options: Amend commit, Author, Sign-off commit; Run Git hooks unchecked = --no-verify.
    if (options.amend) args.push("--amend");
    if (options.noVerify) args.push("--no-verify");
    args.push(...this._commitOptionArgs({ author: options.author, signOff: options.signOff }));
    await this.git([...args, "--", ...literalPathspecs(filePaths)]);
  }

  // ── Selected changes of a commit: extract / drop (Vcs.RepositoryChangesBrowserMenu) ──

  /** The paths a change of `hash` touches: both sides of a rename. */
  private async _changePathsOf(hash: string, filePaths: string[]): Promise<{ paths: string[]; all: boolean }> {
    const changes = await this.getCommitFiles(hash);
    const selected = changes.filter((change) => filePaths.includes(change.path));
    if (selected.length === 0) throw new Error("No changes selected");
    return {
      paths: [...new Set(selected.flatMap((change) => (change.oldPath ? [change.oldPath, change.path] : [change.path])))],
      all: selected.length === changes.length,
    };
  }

  /**
   * GitObjectRepository.findCommitsRange(commit, head) without `commit`: walking from `head` along
   * its single parents until `commit`, the commits after `commit` up to `head`, oldest first. A
   * commit on the way that is a merge or a root (`commit` is not reached: it is not in `head`'s
   * history) throws "Commit {0} has {1} parents" (rebase.log.multiple.commit.editing.action.specific.commit.root.or.merge).
   * Empty only when `head` is `commit`.
   */
  private async _linearCommitsAfter(commit: string, head: string): Promise<string[]> {
    const output = head === commit ? "" : await this.git(["rev-list", "--parents", `${await this.safeRev(commit)}..${head}`]);
    const parentsOf = new Map<string, string[]>();
    for (const line of output.split("\n").filter(Boolean)) {
      const [child, ...parents] = line.split(" ");
      parentsOf.set(child, parents);
    }
    const chain: string[] = [];
    for (let current = head; current !== commit;) {
      const parents = parentsOf.get(current);
      if (!parents) throw new Error(`Commit ${commit} is not in the current branch`);
      if (parents.length !== 1) throw new Error(`Commit ${current} has ${parents.length} parents`);
      chain.push(current);
      current = parents[0];
    }
    return chain.reverse();
  }

  /** Git commands of `task` work on a throwaway index (GIT_INDEX_FILE in `env`). */
  private async _withTemporaryIndex<T>(task: (env: Record<string, string>) => Promise<T>): Promise<T> {
    const file = path.join(resolveGitDir(this._workspaceRoot), `index.intellij-git-${crypto.randomBytes(8).toString("hex")}`);
    try {
      return await task({ GIT_INDEX_FILE: file });
    } finally {
      worktreeFs.rmSync(this._workspaceRoot, file, { force: true });
    }
  }

  /** commit-tree with the original commit's author and message (or `message`). */
  private async _recommit(original: string, tree: string, parent: string | null, message?: string): Promise<string> {
    const raw = await this.git(["cat-file", "commit", await this.safeRev(original)]);
    const split = raw.indexOf("\n\n");
    const header = raw.slice(0, split < 0 ? raw.length : split);
    const author = /^author (.*) <(.*)> (\d+ [+-]\d{4})$/m.exec(header);
    const env: Record<string, string> = {};
    if (author) {
      env.GIT_AUTHOR_NAME = author[1];
      env.GIT_AUTHOR_EMAIL = author[2];
      env.GIT_AUTHOR_DATE = `@${author[3]}`;
    }
    const gitDir = resolveGitDir(this._workspaceRoot);
    const messageFile = path.join(gitDir, `.intellij-git-message-${crypto.randomBytes(8).toString("hex")}`);
    worktreeFs.writeFileSync(this._workspaceRoot, messageFile, message ?? (split < 0 ? "" : raw.slice(split + 2)));
    try {
      return (await this.git(["commit-tree", await this.safeRev(tree), ...(parent ? ["-p", parent] : []), "-F", messageFile], undefined, env)).trim();
    } finally {
      worktreeFs.rmSync(this._workspaceRoot, messageFile, { force: true });
    }
  }

  /**
   * GitExtractSelectedChangesOperation (in memory, the working tree is not
   * touched): `hash` is rewritten with the selected changes reverted and keeps
   * its message; a new commit with `message` and the original tree follows
   * it; the later commits are re-created on top with their own trees. Returns
   * the new commit.
   * GitInMemoryCommitEditingOperation: HEAD is read once, first (initialHeadPosition); that snapshot
   * is what the commit must be in, the linear range the commits are read from
   * (findCommitsRange(commit, initialHeadPosition)) and update-ref's old value — HEAD moved since
   * makes update-ref fail: "HEAD moved during the commit editing operation"
   * (in.memory.rebase.fail.head.move), nothing changed.
   */
  async extractSelectedChanges(hash: string, filePaths: string[], message: string): Promise<string> {
    return this._locked("Git rebase", async () => {
      const oldHead = (await this.git(["rev-parse", "--verify", "HEAD^{commit}"])).trim();
      await this._assertCommitOnCurrentBranch(hash, "extract changes from", oldHead);
      if (this.getOperationState().type !== "none") {
        throw new Error("Can't extract selected changes during an ongoing operation");
      }
      const commit = (await this.git(["rev-parse", "--verify", `${await this.safeRev(hash)}^{commit}`])).trim();
      const parents = (await this.git(["rev-list", "--parents", "-n", "1", commit])).trim().split(" ").slice(1);
      // The target itself: GitExtractSelectedChangesOperation takes its single parent.
      if (parents.length > 1) throw new Error(`Commit ${commit} has ${parents.length} parents`);
      const later = await this._linearCommitsAfter(commit, oldHead);
      const parent = parents[0] ?? null;
      const { paths, all } = await this._changePathsOf(commit, filePaths);
      if (all) {
        // in.memory.rebase.log.changes.extract.action.description.all.changes.selected
        throw new Error("Unable to extract all changes from the commit");
      }
      // GitExtractSelectedChangesOperation.splitTreeByPaths on a temporary index.
      const remainingTree = await this._withTemporaryIndex(async (env) => {
        await this.git(["read-tree", commit], undefined, env);
        for (const filePath of paths) {
          const entry = parent ? await this._treeEntry(parent, filePath) : undefined;
          if (entry) {
            await this.git(["update-index", "--add", "--cacheinfo", `${entry.mode},${entry.oid},${filePath}`], undefined, env);
          } else {
            await this.git(["update-index", "--force-remove", "--", filePath], undefined, env);
          }
        }
        return (await this.git(["write-tree"], undefined, env)).trim();
      });
      const first = await this._recommit(commit, remainingTree, parent);
      const extracted = await this._recommit(commit, `${commit}^{tree}`, first, message);
      let head = extracted;
      for (const next of later) head = await this._recommit(next, `${next}^{tree}`, head);
      try {
        await this.git(["update-ref", "-m", `extract changes from ${commit.slice(0, 8)}`, "HEAD", head, oldHead]);
      } catch (error) {
        // assertCurrentRevMatchesInitialHead
        const now = (await this.gitAllowNonZero(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).trim();
        if (now !== oldHead) throw new Error("HEAD moved during the commit editing operation");
        throw error;
      }
      return extracted;
    });
  }

  /**
   * GitDropSelectedChangesOperation, inside runWithPreservedLocalChanges:
   * the selected files are restored to the parent's version (or deleted for
   * a root commit); HEAD is amended, an older commit gets a
   * "fixup! <hash>" commit that an autosquash rebase folds into it.
   */
  async dropSelectedChanges(hash: string, filePaths: string[]): Promise<void> {
    return this._locked("Git rebase", async () => {
      // One HEAD snapshot for the check and the choice (amend HEAD or a fixup! commit); the Git
      // commands then read HEAD themselves (inside the lock: only a terminal can move it).
      const head = (await this.git(["rev-parse", "HEAD"])).trim();
      await this._assertCommitOnCurrentBranch(hash, "drop changes from", head);
      const commit = (await this.git(["rev-parse", "--verify", `${await this.safeRev(hash)}^{commit}`])).trim();
      const parents = (await this.git(["rev-list", "--parents", "-n", "1", commit])).trim().split(" ").slice(1);
      const { paths, all } = await this._changePathsOf(commit, filePaths);
      if (all) {
        // rebase.log.changes.drop.action.description.all.changes.selected
        throw new Error("Unable to drop all changes from the commit");
      }
      const parent = parents[0];
      // GitFileUtils.restoreStagedAndWorktree / deletePaths
      for (const filePath of paths) {
        if (parent && (await this._treeEntry(parent, filePath))) {
          await this.git(["checkout", parent, "--", ...literalPathspecs([filePath])]);
        } else {
          await this.git(["rm", "-q", "-f", "--ignore-unmatch", "--", ...literalPathspecs([filePath])]);
        }
      }
      if (head === commit) {
        await this.git(["commit", "--amend", "--no-verify", "--no-edit", "--allow-empty"]);
        return;
      }
      // "Created by IntelliJ Git plugin for drop selected changes operation"
      await this.git(["commit", "--no-verify", "-m", `fixup! ${commit}\n\nCreated by IntelliJ Git plugin for drop selected changes operation`]);
      // GitDropSelectedChangesOperation.dropViaRebase: GitSquashOperation of [fixup, commit] with
      // the commit's message; not `rebase --autosquash`, which folds the user's own fixups too.
      await this.squashIntoCommit(commit, (await this.git(["rev-parse", "--verify", "HEAD^{commit}"])).trim());
    });
  }

  /**
   * GitSquashOperation of [fixup, target] (GitDropSelectedChangesOperation.dropViaRebase,
   * GitAmendSpecificCommitSquasher.squashAmendCommitIntoTarget): an explicit todo moves `fixup`
   * right after `target` and folds it into it, keeping the target's message (`fixup`) or taking
   * the amend! commit's (`fixup -C`, `useFixupMessage`); every other commit is picked as it is.
   * `git rebase --autosquash` would fold the user's own fixup!/squash!/amend! commits as well.
   */
  async squashIntoCommit(target: string, fixup: string, options: { useFixupMessage?: boolean } = {}): Promise<void> {
    const { onto, entries } = await this.getInteractiveRebaseEntries(target, { autosquash: false });
    const targetEntry = entries[0];
    const fixupEntry = entries.find((entry) => entry.hash === fixup);
    if (!targetEntry || !targetEntry.hash.startsWith(target.toLowerCase()) || !fixupEntry || fixupEntry === targetEntry) {
      throw new Error("The commit to squash is no longer in the current branch");
    }
    const todo: Array<{ action: InteractiveRebaseAction; hash: string; overrideMessage?: boolean }> = [];
    for (const entry of entries) {
      if (entry === fixupEntry) continue;
      todo.push({ action: "pick", hash: entry.hash });
      if (entry === targetEntry) todo.push({ action: "fixup", hash: fixupEntry.hash, overrideMessage: options.useFixupMessage });
    }
    await this.executeInteractiveRebase(onto, todo);
  }
}

/** How runWithPreservedLocalChanges left the local changes. */
export type PreservedLocalChanges =
  /** Nothing had to be saved. */
  | "none"
  | "restored"
  /** Restored with conflicts; the stash is kept (`git stash pop`). */
  | "conflicts"
  /** Handed to the stopped rebase as its autostash. */
  | "rebase"
  /** Still in the stash list (the stopped rebase has an autostash of its own). */
  | "saved"
  /**
   * Not cleanly restored: not restored at all (the entry is gone from the stash list, or could
   * not be applied), or restored but its entry could not be dropped (or another entry was dropped
   * by mistake). `warning` says what happened and what is left to do.
   */
  | { kind: Exclude<StashRestore["kind"], "restored" | "conflicts"> | "rebase"; warning: string };

/** DateFormatUtil.formatDateTime (en_US short date and time): "10/16/26, 7:05 AM". */
export function formatStashDate(date: Date): string {
  const hours = date.getHours() % 12 || 12;
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const year = String(date.getFullYear()).slice(-2);
  return `${date.getMonth() + 1}/${date.getDate()}/${year}, ${hours}:${minutes} ${date.getHours() < 12 ? "AM" : "PM"}`;
}

// ── Stash Entry Type ──

export interface StashEntry {
  index: number;
  ref: string;
  hash: string;
  message: string;
  date: string;
}

/** One part of a stash in the Stash tab; `tag` names the index or untracked-files commit. */
export interface StashChangeGroup {
  tag?: string;
  leftRef: string;
  rightRef: string;
  files: FileChange[];
}
