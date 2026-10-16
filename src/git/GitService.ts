import { execFile } from "child_process";
import { promisify } from "util";
import * as path from "path";
import * as fs from "fs";
import * as crypto from "crypto";
import { resolveGitCommonDir, resolveGitDir } from "./GitPaths";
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
} from "../types";

const execFileAsync = promisify(execFile);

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

/** `--name-only -z` names after a format that ends with the field separator. */
function nulSeparatedNames(section: string): string[] {
  return section.replace(/^\0?\n?/, "").split("\0").filter((name) => name.length > 0);
}

export interface CommitOptions {
  /** "Name <email>", as IntelliJ's Author field. */
  author?: string;
  signOff?: boolean;
}

export type InteractiveRebaseAction = "pick" | "reword" | "edit" | "squash" | "fixup" | "drop";

export class GitService {
  private _consoleLog: ConsoleLogEntry[] = [];
  private static readonly _stashQueues = new Map<string, Promise<void>>();

  constructor(private readonly _workspaceRoot: string) {}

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

  async git(
    args: string[],
    cwd?: string,
    extraEnv?: Record<string, string | undefined>,
  ): Promise<string> {
    try {
      const { stdout } = await execFileAsync("git", args, {
        cwd: cwd || this._workspaceRoot,
        maxBuffer: MAX_BUFFER,
        // The extension host has no terminal: a sequencer step that wants an
        // editor (squash, rebase/cherry-pick --continue) would otherwise fail
        // with "Terminal is dumb, but EDITOR unset". ":" accepts Git's message.
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: ":", ...UNQUOTED_PATHS_ENV, ...extraEnv },
      });
      this._logToConsole(args, stdout, false);
      return stdout;
    } catch (error: any) {
      const output = [error?.stdout, error?.stderr]
        .filter((part): part is string => typeof part === "string" && !!part)
        .join("\n")
        .trim();
      this._logToConsole(args, output || error?.message || "Unknown error", true);
      // Git reports merge conflicts and hook output on stdout; execFile's
      // message only carries stderr, which left callers without the reason.
      const reason = [error?.stderr, error?.stdout]
        .filter((part): part is string => typeof part === "string" && !!part.trim())
        .map((part) => part.trim())
        .join("\n");
      if (reason && error instanceof Error) error.message = reason;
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
      filter.sortOrder === "date" ? "--date-order" : "--topo-order",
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
      args.push(...branches);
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
          await this.git(["merge-base", "--is-ancestor", resolved, branch]);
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
      shortHash: parts[1],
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
      shortHash: parts[1],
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
      hash,
      "--",
    ]);
    return this._parseNameStatus(output, false);
  }

  async getCommitDiff(hash: string, filePath?: string): Promise<string> {
    return this.git([
      "diff-tree", "--root", "--no-commit-id", "-r", "-p", "-M",
      "--diff-merges=first-parent", hash, "--", ...literalPathspecs(filePath ? [filePath] : []),
    ]);
  }

  async getFileAtRevision(hash: string, filePath: string): Promise<string> {
    return this.git(["show", `${hash}:${filePath}`], undefined, UNTRANSLATED_MESSAGES);
  }

  /** Stage 0 is the normal index entry; 1–3 are base / ours / theirs of a conflict. */
  async getFileFromIndex(filePath: string, stage: 0 | 1 | 2 | 3 = 0): Promise<string> {
    const spec = stage ? `:${stage}:${filePath}` : `:${filePath}`;
    return this.git(["show", spec], undefined, UNTRANSLATED_MESSAGES);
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
      branch1,
      branch2,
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

    const current = currentOutput.trim();
    const branches: BranchInfo[] = [];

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

  async checkoutBranch(name: string): Promise<void> {
    await this.git(["checkout", name]);
  }

  async checkoutRemoteBranch(
    remoteBranch: string,
    localName?: string,
  ): Promise<void> {
    const targetLocalName =
      localName || remoteBranch.replace(/^[^/]+\//, "");
    await this.git([
      "checkout",
      "-b",
      targetLocalName,
      "--track",
      remoteBranch,
    ]);
  }

  async createBranch(name: string, from: string): Promise<void> {
    await this.git(["checkout", "-b", name, from]);
  }

  async deleteBranch(name: string, force: boolean): Promise<void> {
    await this.git(["branch", force ? "-D" : "-d", name]);
  }

  async renameBranch(oldName: string, newName: string): Promise<void> {
    await this.git(["branch", "-m", oldName, newName]);
  }

  async mergeBranch(branchName: string): Promise<void> {
    await this.git(["merge", branchName]);
  }

  async mergeBranchWithStrategy(
    branchName: string,
    strategy: "default" | "no-ff" | "squash" | "ff-only",
    message?: string,
    noCommit?: boolean,
    noVerify?: boolean,
    allowUnrelatedHistories?: boolean,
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
    args.push(branchName);
    await this.git(args);
    // After squash merge, commit is needed separately
    if (strategy === "squash") {
      await this.git([
        "commit",
        "-m",
        message || `Squash merge branch '${branchName}'`,
      ]);
    }
  }

  async rebaseOnto(branchName: string): Promise<void> {
    await this.git(["rebase", branchName]);
  }

  async checkoutAndRebase(targetBranch: string): Promise<void> {
    const current = await this.getCurrentBranch();
    await this.git(["checkout", targetBranch]);
    await this.git(["rebase", current]);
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
    args.push(remote, target);
    return this.git(args);
  }

  async setUpstream(localBranch: string, upstream: string): Promise<void> {
    await this.git(["branch", `--set-upstream-to=${upstream}`, localBranch]);
  }

  async getBranchesContaining(hash: string): Promise<string[]> {
    const output = await this.git(["branch", "-a", "--contains", hash]);
    return output
      .split("\n")
      .filter(Boolean)
      .map((line) => line.replace(/^\*?\s+/, "").trim())
      .filter(
        (line) => !line.includes("HEAD detached") && !line.includes(" -> "),
      )
      // IntelliJ names remote branches "origin/main", not "remotes/origin/main".
      .map((line) => line.replace(/^remotes\//, ""));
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
      "log", `--format=${format}`, `--max-count=${limit}`, "HEAD", ...(excluded.length ? ["--not", ...excluded] : []), "--",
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
    this._resolveWorktreePath(filePath);
    if (/[\r\n]/.test(filePath)) {
      throw new Error("Git ignore rules cannot represent filenames containing line breaks");
    }
    const gitignorePath = path.join(this._workspaceRoot, ".gitignore");
    let content = "";
    try {
      content = fs.readFileSync(gitignorePath, "utf-8");
    } catch (error: any) {
      if (error?.code !== "ENOENT") throw error;
    }
    if (!content.endsWith("\n") && content.length > 0) {
      content += "\n";
    }
    // Anchor to this repository and escape pattern syntax: "ignore file"
    // must not silently ignore similarly named files in other directories.
    const relative = path.relative(this._workspaceRoot, path.resolve(this._workspaceRoot, filePath))
      .split(path.sep).join("/");
    content += "/" + relative.replace(/([\\*?\[\]#! ])/g, "\\$1") + "\n";
    fs.writeFileSync(gitignorePath, content, "utf-8");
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
  private async _followedPaths(filePath: string, maxCount?: number): Promise<Map<string, string>> {
    const output = await this.git([
      "log", "--follow", "--name-only", "-z", `--format=${RECORD_SEP}%H${FIELD_SEP}`,
      ...(maxCount ? [`--max-count=${maxCount}`] : []),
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
    if (filePaths.length === 0) return;
    const paths = literalPathspecs(await this._pathsWithRenameSources(filePaths));
    if (await this._hasHead()) {
      await this.git(["reset", "HEAD", "--", ...paths]);
    } else {
      await this.git(["rm", "--cached", "-r", "-f", "--ignore-unmatch", "--", ...paths]);
    }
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
    if (await this._hasHead()) {
      await this.git(["reset", "HEAD"]);
    } else {
      await this.git(["rm", "--cached", "-r", "-f", "--ignore-unmatch", "--", "."]);
    }
  }

  /**
   * IntelliJ staging-area Rollback (GitRevertOperation): restores the working
   * tree from the index, so staged changes of the same files are kept.
   */
  async revertUnstagedFiles(filePaths: string[]): Promise<void> {
    if (filePaths.length === 0) return;
    for (const filePath of filePaths) this._resolveWorktreePath(filePath);
    await this.git(["checkout", "--", ...literalPathspecs(filePaths)]);
  }

  async revertFile(filePath: string): Promise<void> {
    // A staged deletion can coexist with an untracked file at the same path.
    // Decide from HEAD, not ls-files --others, so rollback restores that file.
    await this.resetFileToHead(filePath);
  }

  async resetFileToHead(filePath: string): Promise<void> {
    this._resolveWorktreePath(filePath);
    const paths = await this._pathsWithRenameSources([filePath]);
    for (const originalPath of paths) {
      if (originalPath !== filePath && this._worktreeEntryExists(this._resolveWorktreePath(originalPath))) {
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
        if (headPath !== filePath && this._worktreeEntryExists(absolute)) {
          throw new Error(`Cannot restore renamed file because '${headPath}' already exists`);
        }
      }
      await this.git(["checkout", "--", ...literalPathspecs(headPaths)]);
    }
    for (const selectedPath of paths) {
      if (headPaths.includes(selectedPath)) continue;
      const absPath = this._resolveWorktreePath(selectedPath);
      if (this._worktreeEntryExists(absPath)) {
        fs.rmSync(absPath, { recursive: true, force: true });
      }
    }
  }

  // ── Commit ──

  async commit(
    message: string,
    amend: boolean = false,
    noVerify: boolean = false,
    options: CommitOptions = {},
  ): Promise<string> {
    const args = ["commit", "-m", message];
    if (amend) {
      args.push("--amend");
    }
    if (noVerify) {
      args.push("--no-verify");
    }
    args.push(...this._commitOptionArgs(options));
    const output = await this.git(args);
    // Extract hash from output like "[branch abc1234] message"
    const match = output.match(/\[.+?\s+([a-f0-9]+)\]/);
    return match ? match[1] : "";
  }

  private _commitOptionArgs(options: CommitOptions): string[] {
    const args: string[] = [];
    const author = options.author?.trim();
    if (author) args.push(`--author=${author}`);
    if (options.signOff) args.push("--signoff");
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
    if (remote) {
      args.push(remote);
    }
    if (branch) {
      args.push(branch);
    }
    return this.git(args);
  }

  async pull(strategy?: "merge" | "rebase"): Promise<string> {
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
  }

  async pullWithOptions(
    remote?: string,
    branch?: string,
    strategy?: "merge" | "rebase" | "ff-only",
  ): Promise<string> {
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
    if (remote) args.push(remote);
    if (branch) args.push(branch);
    return this.git(args);
  }

  async fetch(remote?: string): Promise<string> {
    const args = ["fetch", "--prune"];
    if (remote) {
      args.push(remote);
    } else {
      args.push("--all");
    }
    return this.git(args);
  }

  async resetBranchToRemote(
    remote: string,
    remoteBranch: string,
    localBranch?: string,
  ): Promise<void> {
    await this.git(["fetch", remote]);
    const remoteRef = `${remote}/${remoteBranch}`;
    const currentBranch = await this.getCurrentBranch();
    const branchToReset = localBranch || currentBranch;
    if (branchToReset === currentBranch) {
      await this.git(["reset", "--hard", remoteRef]);
      return;
    }

    // Updating a non-current branch must not touch the current worktree.
    // `git branch -f` also safely refuses when that branch is checked out in
    // another linked worktree.
    await this.git(["branch", "-f", branchToReset, remoteRef]);
  }

  /**
   * IntelliJ "Update" (GitBranchActionsUtil.updateBranches): the current
   * branch is updated with merge/rebase. Any other branch is only
   * fast-forwarded with `git fetch <remote> <remoteBranch>:<local>` and is
   * never checked out; a branch checked out in another worktree is
   * fast-forwarded in that worktree.
   */
  async updateTrackingBranch(
    branchName: string,
    strategy: "merge" | "rebase" = "merge",
  ): Promise<void> {
    const upstream = (await this.gitAllowNonZero([
      "rev-parse",
      "--abbrev-ref",
      "--symbolic-full-name",
      `${branchName}@{upstream}`,
    ])).trim();
    const remote = (await this.gitAllowNonZero(["config", "--get", `branch.${branchName}.remote`])).trim();
    const mergeRef = (await this.gitAllowNonZero(["config", "--get", `branch.${branchName}.merge`])).trim();
    if (!upstream || upstream === `${branchName}@{upstream}` || !remote || !mergeRef) {
      throw new Error(`Branch '${branchName}' has no upstream configured`);
    }
    const current = await this.getCurrentBranch();
    if (current === branchName) {
      if (remote !== ".") await this.git(["fetch", remote]);
      if (strategy === "rebase") {
        await this.git(["rebase", upstream]);
      } else {
        await this.git(["merge", "--no-edit", upstream]);
      }
      return;
    }

    const realPath = (value: string): string => {
      try {
        return fs.realpathSync(value);
      } catch {
        return path.resolve(value);
      }
    };
    const ownRoot = realPath(this._workspaceRoot);
    const otherWorktree = (await this.worktreeList().catch(() => [] as WorktreeInfo[]))
      .find((worktree) => worktree.branch === branchName && realPath(worktree.path) !== ownRoot);
    if (otherWorktree) {
      if (remote !== ".") await this.git(["fetch", remote]);
      await this.git(["-C", otherWorktree.path, "merge", "--ff-only", upstream]);
      return;
    }
    const remoteBranch = mergeRef.replace(/^refs\/heads\//, "");
    // Non-fast-forward updates are rejected by Git, like IntelliJ's
    // "Update failed" for a diverged non-current branch.
    await this.git(["fetch", remote, `${remoteBranch}:${branchName}`]);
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
    options: { contents?: string; revision?: string } = {},
  ): Promise<BlameInfo[]> {
    const absPath = path.isAbsolute(filePath)
      ? filePath
      : path.join(this._workspaceRoot, filePath);
    const relPath = path.relative(this._workspaceRoot, absPath);
    const args = ["blame", "--line-porcelain", "--encoding=UTF-8"];
    if (options.contents !== undefined) args.push("--contents", "-");
    else if (options.revision) args.push(options.revision);
    args.push("--", relPath);
    const output = options.contents !== undefined
      ? await this._gitWithInput(args, options.contents)
      : await this.git(args);
    return this._parseBlameOutput(output);
  }

  private _parseBlameOutput(output: string): BlameInfo[] {
    const blames: BlameInfo[] = [];
    let currentHash = "";
    let authorName = "";
    let authorEmail = "";
    let authorTimestamp = 0;
    let committerTimestamp = 0;
    let summary = "";
    let lineNum = 0;
    let originalLine = 0;
    let filename = "";
    let previousHash: string | undefined;
    let previousFilename: string | undefined;

    for (const line of output.split("\n")) {
      const hashMatch = line.match(/^([a-f0-9]{40,64})\s+(\d+)\s+(\d+)/);
      if (hashMatch) {
        // --line-porcelain repeats every header per line; "previous" is
        // simply absent for a root commit, so reset it per record.
        currentHash = hashMatch[1];
        originalLine = parseInt(hashMatch[2], 10);
        lineNum = parseInt(hashMatch[3], 10);
        previousHash = undefined;
        previousFilename = undefined;
      } else if (line.startsWith("author ")) {
        authorName = line.substring(7);
      } else if (line.startsWith("author-mail ")) {
        authorEmail = line.substring(12).replace(/^<|>$/g, "");
      } else if (line.startsWith("author-time ")) {
        authorTimestamp = parseInt(line.substring(12), 10);
      } else if (line.startsWith("committer-time ")) {
        committerTimestamp = parseInt(line.substring(15), 10);
      } else if (line.startsWith("summary ")) {
        summary = line.substring(8);
      } else if (line.startsWith("previous ")) {
        const separator = line.indexOf(" ", 9);
        previousHash = line.substring(9, separator < 0 ? undefined : separator);
        previousFilename = separator < 0 ? undefined : unquoteGitPath(line.substring(separator + 1));
      } else if (line.startsWith("filename ")) {
        filename = unquoteGitPath(line.substring(9));
      } else if (line.startsWith("\t")) {
        const isUncommitted = /^0+$/.test(currentHash);
        blames.push({
          hash: currentHash,
          shortHash: currentHash.substring(0, 8),
          authorName,
          authorEmail,
          authorDate: new Date(authorTimestamp * 1000).toISOString(),
          authorTimestamp,
          committerTimestamp,
          summary,
          lineNumber: lineNum,
          originalLineNumber: originalLine,
          filename,
          previousHash,
          previousFilename,
          isUncommitted,
        });
      }
    }
    return blames;
  }

  // ── Diff ──

  async getWorkingDiff(filePath: string, staged: boolean): Promise<string> {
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
    return this.git(args);
  }

  async stageHunk(patch: string): Promise<void> {
    await this._applyPatch(patch, ["--cached"]);
  }

  async unstageHunk(patch: string): Promise<void> {
    await this._applyPatch(patch, ["--cached", "--reverse"]);
  }

  private async _applyPatch(patch: string, extraArgs: string[]): Promise<void> {
    // Write patch to a temp file to avoid shell injection via stdin
    const tmpFile = path.join(
      resolveGitDir(this._workspaceRoot),
      `.intellij-git-patch-${crypto.randomBytes(8).toString("hex")}.patch`,
    );
    fs.writeFileSync(tmpFile, patch, "utf8");
    try {
      await this.git(["apply", ...extraArgs, tmpFile]);
    } finally {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        /* ignore cleanup error */
      }
    }
  }

  async getShelfPatch(filePath: string): Promise<string> {
    const paths = await this._pathsWithRenameSources([filePath]);
    return this.git(["diff", "--binary", "HEAD", "--", ...literalPathspecs(paths)]);
  }

  // ── Cherry-pick / Revert / Reset ──

  async cherryPick(hash: string): Promise<void> {
    await this.git(["cherry-pick", hash]);
  }

  async revertCommit(hash: string): Promise<void> {
    await this.git(["revert", "--no-edit", hash]);
  }

  /** GitRevertAction for several commits: `hashes` newest first, one revert commit each. */
  async revertCommits(hashes: string[]): Promise<void> {
    await this.git(["revert", "--no-edit", ...hashes]);
  }

  /**
   * VcsBundle "Get from Revision" (GetVersionAction): write the files as they
   * are at `hash` into the working tree only. The index is left alone, and a
   * file the revision does not have is deleted locally.
   */
  async extractChangesFromCommit(
    hash: string,
    filePaths: string[],
  ): Promise<void> {
    for (const filePath of filePaths) {
      // An unreadable revision throws here: only a confirmed absence deletes.
      if (await this._treeEntry(hash, filePath)) {
        await this.git(["restore", `--source=${hash}`, "--worktree", "--", ...literalPathspecs([filePath])]);
      } else {
        await fs.promises.rm(await this._worktreePath(filePath), { force: true });
      }
    }
  }

  /**
   * GetVersionAction on a file history row: the revision's content (read at
   * the path the file had then) replaces the current file.
   */
  async getFileFromRevision(hash: string, revisionPath: string, targetPath: string): Promise<void> {
    if (revisionPath === targetPath) {
      await this.extractChangesFromCommit(hash, [targetPath]);
      return;
    }
    const entry = await this._treeEntry(hash, revisionPath);
    const target = await this._worktreePath(targetPath);
    if (!entry) {
      await fs.promises.rm(target, { force: true });
      return;
    }
    if (entry.mode === "160000") throw new Error(`${revisionPath} is a submodule in ${hash.slice(0, 8)}`);
    // Read everything before touching the working tree: a failure keeps the file.
    const { stdout: content } = await execFileAsync("git", ["cat-file", "blob", entry.oid], {
      cwd: this._workspaceRoot,
      maxBuffer: MAX_BUFFER,
      encoding: "buffer",
    }) as unknown as { stdout: Buffer };
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    // Write a temporary entry next to the target, then rename it over the
    // target: rename replaces the entry itself (never what a symbolic link
    // points to), and any failure before it leaves the original untouched.
    const temporary = path.join(path.dirname(target), `.${path.basename(target)}.intellij-git-${crypto.randomBytes(6).toString("hex")}`);
    try {
      if (entry.mode === "120000") {
        await fs.promises.symlink(content.toString("utf8"), temporary);
      } else {
        await fs.promises.writeFile(temporary, content, { mode: entry.mode === "100755" ? 0o755 : 0o644, flag: "wx" });
      }
      await fs.promises.rename(temporary, target);
    } catch (error) {
      await fs.promises.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * The tree entry of `filePath` in `revision`, or undefined when the
   * revision has no such path. An invalid revision or a Git failure throws.
   */
  private async _treeEntry(revision: string, filePath: string): Promise<{ mode: string; oid: string } | undefined> {
    const commit = (await this.git(["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`])).trim();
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
    while (!fs.existsSync(parent) && parent.startsWith(root + path.sep)) parent = path.dirname(parent);
    const realParent = await fs.promises.realpath(parent);
    if (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep)) {
      throw new Error(`Path outside the repository: ${filePath}`);
    }
    return absolute;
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
      await this.git(["checkout", branch, "--", ...literalPathspecs(toCheckout)]);
    }
    if (toDelete.length > 0) {
      await this.git(["rm", "-r", "-f", "-q", "--ignore-unmatch", "--", ...literalPathspecs(toDelete)]);
      // Untracked files are not matched by git rm.
      for (const absolute of deletePaths) await fs.promises.rm(absolute, { force: true });
    }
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
    await this.git(["reset", `--${mode}`, hash]);
  }

  async createTag(name: string, hash: string): Promise<void> {
    await this.git(["tag", name, hash]);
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
    const output = await this.git(["rev-parse", "--abbrev-ref", "HEAD"]);
    return output.trim();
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
      return { branch: "", ahead: 0, behind: 0, upstream: undefined };
    }
    if (!branch || branch === "HEAD") {
      return { branch, ahead: 0, behind: 0, upstream: undefined };
    }

    let upstream: string | undefined;
    try {
      const out = (
        await this.git(["rev-parse", "--abbrev-ref", `${branch}@{upstream}`])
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
          `${upstream}...HEAD`,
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
    const args = ["log", `--format=${format}`, "--decorate=full", "--max-count=1", hash, "--"];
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

  async stashPush(message?: string, filePaths?: string[]): Promise<void> {
    await this._enqueueStashOperation(() => this._stashPush(message, filePaths));
  }

  private async _stashPush(message?: string, filePaths?: string[]): Promise<void> {
    const args = ["stash", "push"];
    const { unstaged } = await this.getStatus();
    const untrackedPaths = new Set(
      unstaged
        .filter((file) => file.status === "untracked")
        .map((file) => file.path),
    );
    const shouldIncludeUntracked =
      !filePaths || filePaths.length === 0
        ? untrackedPaths.size > 0
        : filePaths.some((filePath) => untrackedPaths.has(filePath));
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

  async stashPop(index: number = 0, hash?: string): Promise<void> {
    await this._enqueueStashOperation(async () => {
      const ref = await this._resolveStashRef(index, hash);
      await this.git(["stash", "pop", ref]);
    });
  }

  async stashApply(index: number = 0, hash?: string): Promise<void> {
    await this._enqueueStashOperation(async () => {
      const ref = await this._resolveStashRef(index, hash);
      await this.git(["stash", "apply", hash || ref]);
    });
  }

  async stashDrop(index: number, hash?: string): Promise<void> {
    await this._enqueueStashOperation(async () => {
      const ref = await this._resolveStashRef(index, hash);
      await this.git(["stash", "drop", ref]);
    });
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

  // ── Uncommit / Reword / Squash / Drop  ──

  async uncommit(): Promise<void> {
    await this.git(["reset", "--soft", "HEAD~1"]);
  }

  async rewordCommit(hash: string, newMessage: string): Promise<void> {
    await this._assertCommitOnCurrentBranch(hash, "reword");
    // For HEAD commit, use amend
    const headHash = (await this.git(["rev-parse", "HEAD"])).trim();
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
      fs.writeFileSync(sequenceEditorPath, sequenceEditorScript, "utf-8");
      fs.writeFileSync(messageEditorPath, messageEditorScript, "utf-8");
      fs.writeFileSync(messagePath, newMessage, "utf-8");
      try {
        const sequenceEditorCommand = this._shellEditorCommand(sequenceEditorPath);
        const messageEditorCommand = this._shellEditorCommand(messageEditorPath);
        await this.git(["rebase", "-i", "--rebase-merges", `${hash}~1`], undefined, {
          GIT_SEQUENCE_EDITOR: sequenceEditorCommand,
          GIT_EDITOR: messageEditorCommand,
          INTELLIJ_GIT_REWORD_HASH: hash,
          INTELLIJ_GIT_REWORD_MESSAGE_FILE: messagePath,
        });
      } finally {
        for (const tempPath of [sequenceEditorPath, messageEditorPath, messagePath]) {
          try {
            fs.unlinkSync(tempPath);
          } catch {
            /* ignore */
          }
        }
      }
    }
  }

  async createAmendFixup(
    targetHash: string,
    stagedMessage?: string,
  ): Promise<void> {
    if (!/^[a-f0-9]{4,40}$/i.test(targetHash)) {
      throw new Error(`Invalid commit hash: ${targetHash}`);
    }
    await this._assertCommitOnCurrentBranch(targetHash, "amend");
    // `-m` cannot be combined with `--fixup=amend`. Keep Git's generated
    // `amend! <subject>` marker and replace only the autosquash message body.
    // A tiny shell editor avoids launching the much heavier extension-host
    // Node binary from inside Git, which can stall under high process load.
    if (stagedMessage === undefined) {
      await this.git(["commit", `--fixup=amend:${targetHash}`], undefined, {
        GIT_EDITOR: ":",
      });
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
    fs.writeFileSync(editorPath, editorScript, "utf-8");
    fs.writeFileSync(messagePath, stagedMessage, "utf-8");
    try {
      const env: Record<string, string> = {
        GIT_EDITOR: this._shellEditorCommand(editorPath),
        INTELLIJ_GIT_AMEND_MESSAGE_FILE: messagePath,
      };
      await this.git(
        ["commit", `--fixup=amend:${targetHash}`],
        undefined,
        env,
      );
    } finally {
      try {
        fs.unlinkSync(editorPath);
      } catch {
        /* ignore */
      }
      try {
        fs.unlinkSync(messagePath);
      } catch {
        /* ignore */
      }
    }
  }

  async squashCommits(hashes: string[], message?: string): Promise<void> {
    if (hashes.length < 2) {
      throw new Error("Need at least 2 commits to squash");
    }
    // Sort by commit order (oldest first). Reset to the PARENT of the oldest
    // commit so that all selected commits become staged changes.
    const oldest = hashes[hashes.length - 1];
    await this.git(["reset", "--soft", `${oldest}~1`]);
    if (message) {
      await this.git(["commit", "-m", message]);
    } else {
      await this.git(["commit", "--reuse-message", `${hashes[0]}`]);
    }
  }

  async dropCommit(hash: string): Promise<void> {
    await this._assertCommitOnCurrentBranch(hash, "drop");
    await this.git(["rebase", "--onto", `${hash}~1`, hash]);
  }

  async fixupCommit(hash: string): Promise<void> {
    await this.git(["commit", "--fixup", hash]);
  }

  async createSquashCommit(hash: string): Promise<void> {
    await this.git(["commit", "--squash", hash]);
  }

  // ── Cherry-pick / Rebase / Merge continuations ──

  async cherryPickContinue(): Promise<void> {
    await this.git(["cherry-pick", "--continue"]);
  }

  async cherryPickAbort(): Promise<void> {
    await this.git(["cherry-pick", "--abort"]);
  }

  async rebaseContinue(): Promise<void> {
    await this.git(["rebase", "--continue"]);
  }

  async rebaseAbort(): Promise<void> {
    await this.git(["rebase", "--abort"]);
  }

  async rebaseSkip(): Promise<void> {
    await this.git(["rebase", "--skip"]);
  }

  async mergeAbort(): Promise<void> {
    await this.git(["merge", "--abort"]);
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
    await this.git(["revert", "--abort"]);
  }

  // ── Tags (extended) ──

  async createAnnotatedTag(
    name: string,
    hash: string,
    message: string,
  ): Promise<void> {
    await this.git(["tag", "-a", name, hash, "-m", message]);
  }

  async deleteTag(name: string): Promise<void> {
    await this.git(["tag", "-d", name]);
  }

  async pushTag(tagName: string, remote: string = "origin"): Promise<void> {
    await this.git(["push", remote, `refs/tags/${tagName}`]);
  }

  async pushAllTags(remote: string = "origin"): Promise<void> {
    await this.git(["push", remote, "--tags"]);
  }

  async deleteRemoteTag(
    tagName: string,
    remote: string = "origin",
  ): Promise<void> {
    await this.git(["push", remote, "--delete", `refs/tags/${tagName}`]);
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
    await this.git(["remote", "add", name, url]);
  }

  async removeRemote(name: string): Promise<void> {
    await this.git(["remote", "remove", name]);
  }

  async renameRemote(oldName: string, newName: string): Promise<void> {
    await this.git(["remote", "rename", oldName, newName]);
  }

  async setRemoteUrl(name: string, url: string): Promise<void> {
    await this.git(["remote", "set-url", name, url]);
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
    // Git's prepared message (MERGE_MSG / SQUASH_MSG), which IntelliJ puts in
    // the commit message field while an operation is in progress.
    const preparedMessage = (): string | undefined => {
      for (const name of ["MERGE_MSG", "SQUASH_MSG"]) {
        const message = this._readMessageFile(path.join(gitDir, name));
        if (message) return message;
      }
      return undefined;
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
    await this._withIndexLock(async (env) => {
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
   * index: Git commands of the task work on a copy (GIT_INDEX_FILE in `env`)
   * that replaces the index at the end. Meanwhile no other Git command can
   * change the index or the conflicted files (an abort fails with
   * "index.lock exists"), so a check made in the task stays true while the
   * task writes.
   */
  private async _withIndexLock<T>(task: (env: Record<string, string>) => Promise<T>): Promise<T> {
    const gitDir = resolveGitDir(this._workspaceRoot);
    const indexPath = path.join(gitDir, "index");
    const lockPath = `${indexPath}.lock`;
    let lock: fs.promises.FileHandle | undefined;
    try {
      lock = await fs.promises.open(lockPath, "wx");
    } catch (error: any) {
      if (error?.code === "EEXIST") {
        throw new Error("Another Git process is using this repository (index.lock exists). Try again when it has finished.");
      }
      throw error;
    }
    const copy = path.join(gitDir, `index.intellij-merge-${process.pid}-${Date.now()}`);
    let committed = false;
    try {
      // A repository without an index file has nothing to copy; Git creates one if the task needs it.
      let hadIndex = true;
      await fs.promises.copyFile(indexPath, copy).catch((error) => {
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
        await lock.close();
        lock = undefined;
        await fs.promises.rename(lockPath, indexPath);
        committed = true;
      }
      return result;
    } finally {
      await lock?.close().catch(() => undefined);
      if (!committed) await fs.promises.unlink(lockPath).catch(() => undefined);
      await fs.promises.unlink(copy).catch(() => undefined);
    }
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
    const mergeBase = (await this.gitAllowNonZero(["merge-base", "HEAD", merged]).catch(() => "")).trim();
    return mergeBase || undefined;
  }

  private async _readBlob(oid: string): Promise<Buffer> {
    const { stdout } = await execFileAsync("git", ["cat-file", "blob", oid], {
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
  async markConflictResolvedWithContent(filePath: string, content: Buffer | null, stamp?: string): Promise<void> {
    await this._withIndexLock(async (env) => {
      if (stamp !== undefined) await this.assertConflictUnchanged(filePath, stamp, env);
      await this._markConflictResolvedLocked(filePath, content, env);
    });
  }

  private async _markConflictResolvedLocked(filePath: string, content: Buffer | null, env: Record<string, string>): Promise<void> {
    const pathspec = literalPathspecs([filePath]);
    if (content === null) {
      await this.git(["rm", "--quiet", "--force", "--ignore-unmatch", "--", ...pathspec], undefined, env);
      return;
    }
    const target = await this._worktreePath(filePath);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    // Never write through a symlink (its target may be outside the repository).
    const existing = await fs.promises.lstat(target).catch(() => undefined);
    if (existing && !existing.isFile()) {
      if (!existing.isSymbolicLink()) throw new Error(`${filePath} is not a regular file`);
      await fs.promises.unlink(target);
    }
    await fs.promises.writeFile(target, content);
    await this.git(["add", "--force", "--", ...pathspec], undefined, env);
  }

  // ── Compare two commits ──

  /** Vcs.ShowDiffWithLocal: every file that differs between a commit and the working tree. */
  async compareWithWorkingTree(hash: string): Promise<FileChange[]> {
    const output = await this.git(["diff", "--name-status", "-z", "-M", hash, "--"]);
    return this._parseNameStatus(output, false);
  }

  async listFilesAtRevision(hash: string): Promise<string[]> {
    const output = await this.git(["ls-tree", "-r", "-z", "--name-only", hash]);
    return output.split("\0").filter(Boolean);
  }

  async compareCommits(hash1: string, hash2: string): Promise<FileChange[]> {
    const output = await this.git([
      "diff",
      "--name-status",
      "-z",
      "-M",
      hash1,
      hash2,
      "--",
    ]);
    return this._parseNameStatus(output, false);
  }

  // ── Cleanup merged branches ──

  async getMergedBranches(): Promise<string[]> {
    const output = await this.git(["branch", "--merged"]);
    return output
      .split("\n")
      .filter(Boolean)
      .map((line) => line.replace(/^\*?\s+/, "").trim())
      .filter(
        (name) =>
          name !== "" &&
          name !== "main" &&
          name !== "master" &&
          name !== "develop",
      );
  }

  async deleteMultipleBranches(branches: string[]): Promise<void> {
    if (branches.length === 0) return;
    await this.git(["branch", "-d", ...branches]);
  }

  // ── Push up to commit ──

  // ── Patch ──

  async createPatch(filePaths?: string[], staged?: boolean): Promise<string> {
    const args = ["diff"];
    if (staged) {
      args.push("--cached");
    }
    if (filePaths && filePaths.length > 0) {
      args.push("--", ...literalPathspecs(filePaths));
    }
    return this.git(args);
  }

  async createPatchFromCommit(hash: string): Promise<string> {
    return this.git(["format-patch", "-1", hash, "--stdout"]);
  }

  /** Patch series for several commits (`hashes` oldest first), one mail per commit. */
  async createPatchFromCommits(hashes: string[]): Promise<string> {
    const patches: string[] = [];
    for (const hash of hashes) {
      patches.push(await this.git(["format-patch", "-1", hash, "--stdout"]));
    }
    return patches.join("");
  }

  async applyPatch(patchContent: string): Promise<void> {
    const tmpPath = path.join(
      resolveGitDir(this._workspaceRoot),
      `tmp_patch_${crypto.randomBytes(8).toString("hex")}.patch`,
    );
    fs.writeFileSync(tmpPath, patchContent, "utf-8");
    try {
      await this.git(["apply", tmpPath]);
    } finally {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        /* ignore */
      }
    }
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

  async openExcludeFile(): Promise<string> {
    const excludePath = path.join(
      resolveGitCommonDir(this._workspaceRoot),
      "info",
      "exclude",
    );
    if (!fs.existsSync(excludePath)) {
      const dir = path.dirname(excludePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(
        excludePath,
        "# git ls-files --others --exclude-from=.git/info/exclude\n",
        "utf-8",
      );
    }
    return excludePath;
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
    await this.git(["worktree", "add", worktreePath, branch]);
  }

  async worktreeRemove(worktreePath: string): Promise<void> {
    await this.git(["worktree", "remove", worktreePath]);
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
    // Same command as the preview, so expectedDiff compares like with like.
    const diff = await this.getWorkingDiff(filePath, isStaged);
    if (expectedDiff !== undefined && diff !== expectedDiff) {
      throw new Error("The file changed since this preview. Refresh and select the lines again.");
    }
    if (!diff.trim()) return;

    // Build a selective patch keeping only the selected line numbers
    const patch = this._buildSelectivePatch(diff, lineRefs, isStaged);
    if (!patch) return;

    if (isStaged) {
      await this._applyPatch(patch, ["--cached", "--reverse"]);
    } else {
      await this._applyPatch(patch, ["--cached"]);
    }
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
    let previousLineEmitted = false;
    let oldLineCount = 0;
    let newLineCount = 0;

    const finalizeHunk = () => {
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
        previousLineEmitted = false;
        continue;
      }

      if (!inHunk) continue;

      if (line.startsWith("+")) {
        previousLineEmitted = false;
        if (lineSet.has(`${hunkIndex}:add:${currentNewLine}`)) {
          result.push(line);
          previousLineEmitted = true;
          hunkNewCount++;
          hunkSelectedCount++;
        } else {
          // For reverse application the added line exists in the source
          // (the index), so keep it as context. For forward staging it does
          // not exist in the source and must be omitted.
          if (reverse) {
            result.push(" " + line.substring(1));
            previousLineEmitted = true;
            hunkOldCount++;
            hunkNewCount++;
          }
        }
        currentNewLine++;
      } else if (line.startsWith("-")) {
        previousLineEmitted = false;
        if (lineSet.has(`${hunkIndex}:del:${currentOldLine}`)) {
          result.push(line);
          previousLineEmitted = true;
          hunkOldCount++;
          hunkSelectedCount++;
        } else {
          // Symmetric rule for deleted lines: they exist in the forward
          // source but not in the reverse source.
          if (!reverse) {
            result.push(" " + line.substring(1));
            previousLineEmitted = true;
            hunkOldCount++;
            hunkNewCount++;
          }
        }
        currentOldLine++;
      } else if (line.startsWith("\\ No newline at end of file")) {
        if (previousLineEmitted) result.push(line);
      } else {
        result.push(line);
        previousLineEmitted = true;
        currentOldLine++;
        currentNewLine++;
        hunkOldCount++;
        hunkNewCount++;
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
    const source = upToHash || branch;
    const format = `${RECORD_SEP}%H${FIELD_SEP}%h${FIELD_SEP}%s${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%aI${FIELD_SEP}%at${FIELD_SEP}%cI${FIELD_SEP}%ct${FIELD_SEP}%P${FIELD_SEP}%D${FIELD_SEP}%G?${FIELD_SEP}%GK${FIELD_SEP}%b`;
    // IntelliJ GitOutgoingCommitsProvider: a new remote branch receives the
    // commits that no branch of that remote has yet.
    const revisions = (await this._remoteRefExists(remoteRef))
      ? [`${remoteRef}..${source}`]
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
    const args = ["log", "--reverse", "--format=%H\x1f%s", `${onto}..HEAD`];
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
      onto = (await this.git(["rev-parse", "--verify", `${options.upstream}^{commit}`])).trim();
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
    const gitDir = resolveGitDir(this._workspaceRoot);
    if (autosquash && entries.length === 0) {
      // Fixup commits created by "amend!" are folded by Git's own ordering.
      await this.git(["rebase", "-i", "--autosquash", onto ?? "--root"], undefined, {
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
      if (!fs.existsSync(messageDir)) fs.mkdirSync(messageDir);
      const file = path.join(messageDir, `${++messageCount}.txt`);
      fs.writeFileSync(file, message.endsWith("\n") ? message : `${message}\n`, "utf8");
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
    fs.writeFileSync(tmpTodo, `${lines.join("\n")}\n`, "utf8");
    fs.writeFileSync(tmpScript, `#!/bin/sh\ncat ${this._quoteShellArg(tmpTodo)} > "$1"\n`, {
      mode: 0o755,
    });

    try {
      await this.git(["rebase", "-i", onto ?? "--root"], undefined, {
        GIT_SEQUENCE_EDITOR: this._shellEditorCommand(tmpScript),
      });
    } catch (error) {
      // Nothing was started: the message files are not needed by any exec.
      if (!this._isRebaseInProgress(gitDir)) {
        fs.rmSync(messageDir, { recursive: true, force: true });
      }
      throw error;
    } finally {
      for (const file of [tmpTodo, tmpScript]) {
        try {
          fs.unlinkSync(file);
        } catch {
          /* ignore */
        }
      }
    }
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
          fs.rmSync(path.join(gitDir, name), { recursive: true, force: true });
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
      from,
      to,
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
      range,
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
    const args = ["commit", "-S", "-m", message];
    if (amend) args.push("--amend");
    if (noVerify) args.push("--no-verify");
    args.push(...this._commitOptionArgs(options));
    const output = await this.git(args);
    const match = output.match(/\[.+?\s+([a-f0-9]+)\]/);
    return match ? match[1] : "";
  }

  async getGpgSigningKey(): Promise<string> {
    try {
      return (await this.git(["config", "--get", "user.signingkey"])).trim();
    } catch {
      return "";
    }
  }

  async setGpgSigningKey(key: string): Promise<void> {
    await this.git(["config", "user.signingkey", key]);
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
    args.push(url, directory);
    await this.git(args, path.dirname(directory));
  }

  // ── Bisect ──

  async bisectStart(bad?: string, good?: string): Promise<string> {
    const args = ["bisect", "start"];
    if (bad) args.push(bad);
    if (good) args.push(good);
    return this.git(args);
  }

  async bisectBad(ref?: string): Promise<string> {
    const args = ["bisect", "bad"];
    if (ref) args.push(ref);
    return this.git(args);
  }

  async bisectGood(ref?: string): Promise<string> {
    const args = ["bisect", "good"];
    if (ref) args.push(ref);
    return this.git(args);
  }

  async bisectReset(): Promise<string> {
    return this.git(["bisect", "reset"]);
  }

  async bisectLog(): Promise<string> {
    return this.git(["bisect", "log"]);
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
    const args = ["submodule", "add", url];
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
    await this.git(["submodule", "deinit", "-f", subPath]);
  }

  // ── Apply Patch from file ──

  async applyPatchFromFile(filePath: string, check?: boolean): Promise<string> {
    const args = ["apply"];
    if (check) args.push("--check");
    args.push(filePath);
    return this.git(args);
  }

  // ── Reset with keep mode ──

  async resetToCommitKeep(hash: string): Promise<void> {
    await this.git(["reset", "--keep", hash]);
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
      if (this._worktreeEntryExists(dir) && fs.lstatSync(dir).isSymbolicLink()) {
        throw new Error(`Worktree file path contains a symbolic link: ${filePath}`);
      }
    }
    return absolute;
  }

  private _worktreeEntryExists(filePath: string): boolean {
    try {
      fs.lstatSync(filePath);
      return true;
    } catch (error: any) {
      if (error?.code === "ENOENT") return false;
      throw error;
    }
  }

  private async _assertCommitOnCurrentBranch(
    hash: string,
    operation: string,
  ): Promise<void> {
    if (!/^[a-f0-9]{4,40}$/i.test(hash)) {
      throw new Error(`Invalid commit hash: ${hash}`);
    }
    try {
      await this.git(["merge-base", "--is-ancestor", hash, "HEAD"]);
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
    const output = await this.gitAllowNonZero(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).catch(() => "");
    return output.trim() || undefined;
  }

  /**
   * IntelliJ resolveBranchName: the single local branch at `hash`, else the
   * single remote one; `preferred` breaks a tie.
   */
  private async _branchNameAt(hash: string, preferred?: string): Promise<string | undefined> {
    const at = async (namespace: string) =>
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
      const output = await this.gitAllowNonZero(["log", "-1", "--format=%an%x00%B", ref]).catch(() => "");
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
        return {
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
        return {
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
        return {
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
  async revertHunk(patch: string): Promise<void> {
    await this._applyPatch(patch, ["--reverse"]);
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
    const read = async (key: string) =>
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
    args.push(name);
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
    const startPoint = from?.trim() || "HEAD";
    const trackFlag = track ? "--track" : "--no-track";
    if (checkout) {
      await this.git(["checkout", overwrite ? "-B" : "-b", name, trackFlag, startPoint]);
    } else {
      await this.git(["branch", ...(overwrite ? ["-f"] : []), trackFlag, name, startPoint]);
    }
  }

  /** GitResetDialog (Reset HEAD…). */
  async resetHead(revision: string, mode: "mixed" | "soft" | "hard"): Promise<void> {
    await this.git(["reset", `--${mode}`, revision.trim() || "HEAD"]);
  }

  /** GitCheckoutFromInputAction: GitBrancher.checkout(reference, detach = true). */
  async checkoutDetached(reference: string): Promise<void> {
    await this.git(["checkout", `${reference}^0`]);
  }

  /** GitPullDialog: `git pull [options] remote branch`. */
  async pullWithFlags(remote: string | undefined, branch: string | undefined, flags: string[]): Promise<string> {
    const args = ["pull", ...flags];
    // Without --rebase the dialog merges; say so, as a bare pull refuses to
    // reconcile diverged branches when nothing is configured (see pull()).
    if (!flags.includes("--rebase")) args.push("--no-rebase");
    if (remote) args.push(remote);
    if (branch) args.push(branch);
    return this.git(args);
  }

  /**
   * GitUnstashAsDialog (GitStashOperations.unstash): `git stash branch` for
   * "As new branch", otherwise apply or pop, with `--index` for "Reinstate index".
   */
  async unstash(index: number, hash: string | undefined, options: { pop: boolean; keepIndex: boolean; branch?: string }): Promise<void> {
    await this._enqueueStashOperation(async () => {
      const ref = await this._resolveStashRef(index, hash);
      if (options.branch?.trim()) {
        await this.git(["stash", "branch", options.branch.trim(), ref]);
        return;
      }
      await this.git(["stash", options.pop ? "pop" : "apply", ...(options.keepIndex ? ["--index"] : []), ref]);
    });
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
    flags: string[],
  ): Promise<void> {
    const args = ["rebase", ...flags.filter((flag) => flag !== "--interactive")];
    if (onto?.trim()) args.push("--onto", onto.trim());
    if (!flags.includes("--root") && upstream?.trim()) args.push(upstream.trim());
    if (branch?.trim()) args.push(branch.trim());
    await this.git(args);
  }

  // ── Editor integration: Annotate, Compare, Update Project ──

  /** Runs Git with `input` on stdin (`blame --contents -`). */
  private _gitWithInput(args: string[], input: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = execFile(
        "git",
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
      ...(ref ? [ref] : []),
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
      "log", "-1", "--format=%H", ref, "--", ...literalPathspecs([filePath]),
    ]).catch(() => "");
    return output.trim() || undefined;
  }

  async pathExistsInRevision(ref: string, filePath: string): Promise<boolean> {
    try {
      await this.git(["cat-file", "-e", `${ref}:${filePath}`]);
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
}

// ── Stash Entry Type ──

export interface StashEntry {
  index: number;
  ref: string;
  hash: string;
  message: string;
  date: string;
}
