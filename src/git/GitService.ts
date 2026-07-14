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
} from "../types";

const execFileAsync = promisify(execFile);

// Use ASCII control chars that are NOT null bytes (execFile rejects \x00)
// \x1e = Record Separator, \x1f = Unit Separator
const FIELD_SEP = "\x1f";
const RECORD_SEP = "\x1e";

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

export class GitService {
  private _consoleLog: ConsoleLogEntry[] = [];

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
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...extraEnv },
      });
      this._logToConsole(args, stdout, false);
      return stdout;
    } catch (error: any) {
      const output = [error?.stdout, error?.stderr]
        .filter((part): part is string => typeof part === "string" && !!part)
        .join("\n")
        .trim();
      this._logToConsole(args, output || error?.message || "Unknown error", true);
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

  async getLog(
    filter: LogFilter = {},
  ): Promise<{ commits: CommitInfo[]; hasMore: boolean }> {
    const maxCount = filter.maxCount || 1000;
    // %b (body) placed LAST because it can contain any character including our separators
    // %G? = signature status (G=good, B=bad, U=unknown, N=no sig, E=expired)
    // %GK = signer key
    const format = `${RECORD_SEP}%H${FIELD_SEP}%h${FIELD_SEP}%s${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%aI${FIELD_SEP}%at${FIELD_SEP}%cI${FIELD_SEP}%ct${FIELD_SEP}%P${FIELD_SEP}%D${FIELD_SEP}%G?${FIELD_SEP}%GK${FIELD_SEP}%b`;

    const args = [
      "log",
      `--format=${format}`,
      filter.sortOrder === "date" ? "--date-order" : "--topo-order",
      `--max-count=${maxCount + 1}`,
    ];

    if (filter.skip && filter.skip > 0) {
      args.push(`--skip=${filter.skip}`);
    }

    if (filter.branch) {
      args.push(filter.branch);
    } else {
      args.push("--all");
    }

    if (filter.author) {
      args.push(`--author=${filter.author}`);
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
      args.push("--", ...filter.paths);
    } else {
      // Always add -- to disambiguate revisions from file paths.
      // This is needed when branch/directory names overlap (e.g. a dir named "claude"
      // makes git think "claude/branch-name" is a path instead of a revision).
      args.push("--");
    }

    const output = await this.git(args);
    const records = output.split(RECORD_SEP).filter((r) => r.trim());

    const commits: CommitInfo[] = [];
    for (const record of records) {
      const commit = this._parseLogRecord(record);
      if (commit) {
        commits.push(commit);
      }
    }

    const hasMore = commits.length > maxCount;
    if (hasMore) {
      commits.pop();
    }

    return { commits, hasMore };
  }

  private _parseLogRecord(record: string): CommitInfo | null {
    const parts = record.split(FIELD_SEP);
    // First 13 fields are fixed; everything after is body (%b) which may contain FIELD_SEP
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
    // Body is everything from index 13 onward, re-joined in case it contained FIELD_SEP
    const body = parts.slice(13).join(FIELD_SEP);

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

  private _parseRefs(refStr: string): RefTag[] {
    if (!refStr.trim()) {
      return [];
    }
    const tags: RefTag[] = [];

    for (const part of refStr.split(",")) {
      const ref = part.trim();
      if (!ref) {
        continue;
      }

      if (ref.startsWith("HEAD -> ")) {
        tags.push({ name: "HEAD", type: "head" });
        tags.push({ name: ref.replace("HEAD -> ", ""), type: "local" });
      } else if (ref === "HEAD") {
        tags.push({ name: "HEAD", type: "head" });
      } else if (ref.startsWith("tag: ")) {
        tags.push({ name: ref.replace("tag: ", ""), type: "tag" });
      } else if (ref.includes("/")) {
        const slashIdx = ref.indexOf("/");
        tags.push({
          name: ref,
          type: "remote",
          remote: ref.substring(0, slashIdx),
        });
      } else {
        tags.push({ name: ref, type: "local" });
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
      "-M",
      hash,
    ]);
    return this._parseNameStatus(output, false);
  }

  async getCommitDiff(hash: string, filePath?: string): Promise<string> {
    const args = ["diff", `${hash}~1`, hash];
    if (filePath) {
      args.push("--", filePath);
    }
    try {
      return await this.git(args);
    } catch {
      // First commit has no parent
      return await this.git([
        "diff",
        "--empty-tree",
        hash,
        ...(filePath ? ["--", filePath] : []),
      ]);
    }
  }

  async getFileAtRevision(hash: string, filePath: string): Promise<string> {
    return this.git(["show", `${hash}:${filePath}`]);
  }

  async getFileFromIndex(filePath: string): Promise<string> {
    return this.git(["show", `:${filePath}`]);
  }

  async getCompareFiles(
    branch1: string,
    branch2: string,
  ): Promise<FileChange[]> {
    const output = await this.git([
      "diff",
      "--name-status",
      "-M",
      branch1,
      branch2,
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

  async pushBranch(
    remote: string,
    branch: string,
    force?: boolean,
    setUpstream?: boolean,
    remoteBranch?: string,
  ): Promise<string> {
    const args = ["push"];
    if (setUpstream) {
      args.push("-u");
    }
    if (force) {
      args.push("--force-with-lease");
    }
    const target =
      remoteBranch && remoteBranch !== branch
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
      );
  }

  async getCherryPickedCommits(
    compareBranch: string,
  ): Promise<Set<string>> {
    try {
      const current = await this.getCurrentBranch();
      const output = await this.gitAllowNonZero([
        "cherry",
        compareBranch,
        current,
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
    const gitignorePath = path.join(this._workspaceRoot, ".gitignore");
    let content = "";
    try {
      content = fs.readFileSync(gitignorePath, "utf-8");
    } catch {
      // File doesn't exist yet
    }
    if (!content.endsWith("\n") && content.length > 0) {
      content += "\n";
    }
    content += filePath + "\n";
    fs.writeFileSync(gitignorePath, content, "utf-8");
  }

  async getFileLog(
    filePath: string,
    maxCount: number = 500,
  ): Promise<{ commits: CommitInfo[]; hasMore: boolean }> {
    const format = `${RECORD_SEP}%H${FIELD_SEP}%h${FIELD_SEP}%s${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%aI${FIELD_SEP}%at${FIELD_SEP}%cI${FIELD_SEP}%ct${FIELD_SEP}%P${FIELD_SEP}%D${FIELD_SEP}%G?${FIELD_SEP}%GK${FIELD_SEP}%b`;
    const args = [
      "log",
      `--format=${format}`,
      "--topo-order",
      "--follow",
      `--max-count=${maxCount + 1}`,
      "--",
      filePath,
    ];

    const output = await this.git(args);
    const records = output.split(RECORD_SEP).filter((r) => r.trim());

    const commits: CommitInfo[] = [];
    for (const record of records) {
      const commit = this._parseLogRecord(record);
      if (commit) {
        commits.push(commit);
      }
    }

    const hasMore = commits.length > maxCount;
    if (hasMore) {
      commits.pop();
    }

    return { commits, hasMore };
  }

  // ── Status & Stage ──

  async getStatus(): Promise<{ staged: FileChange[]; unstaged: FileChange[] }> {
    const output = await this.git(["status", "--porcelain=v2", "-z"]);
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
        // Rename: 2 XY sub mH mI mW hH hI X<score> path\torigPath
        const parts = entry.split(" ");
        const xy = parts[1];
        const rest = parts.slice(9).join(" ");
        const [newPath] = rest.split("\t");
        i++;
        const origPath = entries[i];

        const indexStatus = xy[0];
        const workTreeStatus = xy[1];

        if (indexStatus === "R") {
          staged.push({
            path: newPath,
            oldPath: origPath,
            status: "renamed",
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
        // Unmerged
        const parts = entry.split(" ");
        const filePath = parts.slice(10).join(" ");
        unstaged.push({ path: filePath, status: "conflicted", staged: false });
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
    for (const line of output.split("\n").filter(Boolean)) {
      const match = line.match(/^([ADMRC])\d*\t(.+?)(?:\t(.+))?$/);
      if (!match) {
        continue;
      }
      const [, statusChar, path1, path2] = match;
      const isRenameLike = statusChar === "R" || statusChar === "C";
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
    await this.git(["add", "--", filePath]);
  }

  async unstageFile(filePath: string): Promise<void> {
    await this.git(["reset", "HEAD", "--", filePath]);
  }

  async stageFiles(filePaths: string[]): Promise<void> {
    if (filePaths.length === 0) return;
    await this.git(["add", "--", ...filePaths]);
  }

  async unstageFiles(filePaths: string[]): Promise<void> {
    if (filePaths.length === 0) return;
    await this.git(["reset", "HEAD", "--", ...filePaths]);
  }

  async stageAll(): Promise<void> {
    await this.git(["add", "-A"]);
  }

  async unstageAll(): Promise<void> {
    await this.git(["reset", "HEAD"]);
  }

  async revertFile(filePath: string): Promise<void> {
    const untracked = (
      await this.gitAllowNonZero([
        "ls-files",
        "--others",
        "--exclude-standard",
        "--",
        filePath,
      ])
    )
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);

    if (untracked.includes(filePath)) {
      const absPath = path.join(this._workspaceRoot, filePath);
      if (fs.existsSync(absPath)) {
        fs.rmSync(absPath, { recursive: true, force: true });
      }
      return;
    }

    await this.resetFileToHead(filePath);
  }

  async resetFileToHead(filePath: string): Promise<void> {
    const existsInHead = await this._fileExistsInHead(filePath);
    await this.gitAllowNonZero(["reset", "HEAD", "--", filePath]);
    if (existsInHead) {
      await this.gitAllowNonZero(["checkout", "--", filePath]);
      return;
    }

    const absPath = path.join(this._workspaceRoot, filePath);
    if (fs.existsSync(absPath)) {
      fs.rmSync(absPath, { recursive: true, force: true });
    }
  }

  // ── Commit ──

  async commit(
    message: string,
    amend: boolean = false,
    noVerify: boolean = false,
  ): Promise<string> {
    const args = ["commit", "-m", message];
    if (amend) {
      args.push("--amend");
    }
    if (noVerify) {
      args.push("--no-verify");
    }
    const output = await this.git(args);
    // Extract hash from output like "[branch abc1234] message"
    const match = output.match(/\[.+?\s+([a-f0-9]+)\]/);
    return match ? match[1] : "";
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
    const args = ["pull"];
    if (strategy === "rebase") {
      args.push("--rebase");
    }
    return this.git(args);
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

  async updateTrackingBranch(
    branchName: string,
    strategy: "merge" | "rebase" = "merge",
  ): Promise<void> {
    const upstream = await this.gitAllowNonZero([
      "rev-parse",
      "--abbrev-ref",
      "--symbolic-full-name",
      `${branchName}@{upstream}`,
    ]);
    const upstreamTrimmed = upstream.trim();
    if (!upstreamTrimmed || upstreamTrimmed === `${branchName}@{upstream}`) {
      throw new Error(`Branch '${branchName}' has no upstream configured`);
    }
    const remote = upstreamTrimmed.split("/")[0];
    await this.git(["fetch", remote]);
    const current = await this.getCurrentBranch();
    const restoreRef =
      current === "HEAD"
        ? (await this.git(["rev-parse", "HEAD"])).trim()
        : current;
    const switched = current !== branchName;
    if (switched) {
      await this.git(["checkout", branchName]);
    }

    let completed = false;
    try {
      if (strategy === "rebase") {
        await this.git(["rebase", upstreamTrimmed]);
      } else {
        await this.git(["merge", "--no-edit", upstreamTrimmed]);
      }
      completed = true;
    } finally {
      // Keep the updated branch checked out when Git stopped for conflicts.
      // On success, restore the branch (or detached commit) the user started on.
      if (switched && completed) {
        await this.git(["checkout", restoreRef]);
      }
    }
  }

  // ── Blame ──

  async getBlame(filePath: string): Promise<BlameInfo[]> {
    const absPath = path.isAbsolute(filePath)
      ? filePath
      : path.join(this._workspaceRoot, filePath);
    const relPath = path.relative(this._workspaceRoot, absPath);
    const output = await this.git(["blame", "--porcelain", "--", relPath]);
    return this._parseBlameOutput(output);
  }

  private _parseBlameOutput(output: string): BlameInfo[] {
    const blames: BlameInfo[] = [];
    let currentHash = "";
    let authorName = "";
    let authorTimestamp = 0;
    let summary = "";
    let lineNum = 0;

    for (const line of output.split("\n")) {
      const hashMatch = line.match(/^([a-f0-9]{40})\s+\d+\s+(\d+)/);
      if (hashMatch) {
        currentHash = hashMatch[1];
        lineNum = parseInt(hashMatch[2], 10);
      } else if (line.startsWith("author ")) {
        authorName = line.substring(7);
      } else if (line.startsWith("author-time ")) {
        authorTimestamp = parseInt(line.substring(12), 10);
      } else if (line.startsWith("summary ")) {
        summary = line.substring(8);
      } else if (line.startsWith("\t")) {
        const isUncommitted =
          currentHash === "0000000000000000000000000000000000000000";
        blames.push({
          hash: currentHash,
          shortHash: currentHash.substring(0, 8),
          authorName,
          authorDate: new Date(authorTimestamp * 1000).toISOString(),
          authorTimestamp,
          summary,
          lineNumber: lineNum,
          isUncommitted,
        });
      }
    }
    return blames;
  }

  // ── Diff ──

  async getWorkingDiff(filePath: string, staged: boolean): Promise<string> {
    const args = ["diff"];
    if (staged) {
      args.push("--cached");
    }
    args.push("--", filePath);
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
    return this.gitAllowNonZero(["diff", "HEAD", "--", filePath]);
  }

  // ── Cherry-pick / Revert / Reset ──

  async cherryPick(hash: string): Promise<void> {
    await this.git(["cherry-pick", hash]);
  }

  async revertCommit(hash: string): Promise<void> {
    await this.git(["revert", "--no-edit", hash]);
  }

  async extractChangesFromCommit(
    hash: string,
    filePaths: string[],
  ): Promise<void> {
    // Cherry-pick specific files from a commit using checkout
    for (const filePath of filePaths) {
      await this.git(["checkout", hash, "--", filePath]);
    }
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
    const format = `${RECORD_SEP}%H${FIELD_SEP}%h${FIELD_SEP}%s${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%aI${FIELD_SEP}%at${FIELD_SEP}%cI${FIELD_SEP}%ct${FIELD_SEP}%P${FIELD_SEP}%D${FIELD_SEP}%G?${FIELD_SEP}%GK${FIELD_SEP}%b`;
    const args = ["log", `--format=${format}`, "--max-count=1", hash, "--"];
    const output = await this.git(args);
    const records = output.split(RECORD_SEP).filter((r) => r.trim());

    const commits: CommitInfo[] = [];
    for (const record of records) {
      const commit = this._parseLogRecord(record);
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
      args.push("--", ...filePaths);
    }
    await this.git(args);
  }

  async stashPop(index: number = 0): Promise<void> {
    await this.git(["stash", "pop", `stash@{${index}}`]);
  }

  async stashApply(index: number = 0): Promise<void> {
    await this.git(["stash", "apply", `stash@{${index}}`]);
  }

  async stashDrop(index: number): Promise<void> {
    await this.git(["stash", "drop", `stash@{${index}}`]);
  }

  async stashClear(): Promise<void> {
    await this.git(["stash", "clear"]);
  }

  async stashShow(index: number = 0): Promise<FileChange[]> {
    const output = await this.git([
      "stash",
      "show",
      "--name-status",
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
    if (hash === headHash) {
      await this.git(["commit", "--amend", "-m", newMessage]);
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
  } {
    const gitDir = resolveGitDir(this._workspaceRoot);
    if (fs.existsSync(path.join(gitDir, "MERGE_HEAD"))) {
      return { type: "merge" };
    }
    if (
      fs.existsSync(path.join(gitDir, "rebase-merge")) ||
      fs.existsSync(path.join(gitDir, "rebase-apply"))
    ) {
      let detail: string | undefined;
      try {
        const msgPath = path.join(gitDir, "rebase-merge", "message");
        if (fs.existsSync(msgPath)) {
          detail = fs.readFileSync(msgPath, "utf-8").trim();
        }
      } catch {
        /* ignore */
      }
      return { type: "rebase", detail };
    }
    if (fs.existsSync(path.join(gitDir, "CHERRY_PICK_HEAD"))) {
      return { type: "cherry-pick" };
    }
    if (fs.existsSync(path.join(gitDir, "REVERT_HEAD"))) {
      return { type: "revert" };
    }
    return { type: "none" };
  }

  // ── Conflict Files ──

  async getConflictFiles(): Promise<FileChange[]> {
    const output = await this.git(["diff", "--name-only", "--diff-filter=U"]);
    return output
      .split("\n")
      .filter(Boolean)
      .map((p) => ({
        path: p.trim(),
        status: "conflicted" as FileStatus,
        staged: false,
      }));
  }

  async acceptTheirs(filePath: string): Promise<void> {
    await this.git(["checkout", "--theirs", "--", filePath]);
    await this.git(["add", "--", filePath]);
  }

  async acceptYours(filePath: string): Promise<void> {
    await this.git(["checkout", "--ours", "--", filePath]);
    await this.git(["add", "--", filePath]);
  }

  // ── Compare two commits ──

  async compareCommits(hash1: string, hash2: string): Promise<FileChange[]> {
    const output = await this.git([
      "diff",
      "--name-status",
      "-M",
      hash1,
      hash2,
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

  async pushUpToCommit(
    hash: string,
    remote: string = "origin",
    branch?: string,
  ): Promise<void> {
    const currentBranch = branch || (await this.getCurrentBranch());
    await this.git([
      "push",
      "--force-with-lease",
      remote,
      `${hash}:refs/heads/${currentBranch}`,
    ]);
  }

  // ── Patch ──

  async createPatch(filePaths?: string[], staged?: boolean): Promise<string> {
    const args = ["diff"];
    if (staged) {
      args.push("--cached");
    }
    if (filePaths && filePaths.length > 0) {
      args.push("--", ...filePaths);
    }
    return this.git(args);
  }

  async createPatchFromCommit(hash: string): Promise<string> {
    return this.git(["format-patch", "-1", hash, "--stdout"]);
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
    const format = `${RECORD_SEP}%H${FIELD_SEP}%h${FIELD_SEP}%s${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%aI${FIELD_SEP}%at${FIELD_SEP}%cI${FIELD_SEP}%ct${FIELD_SEP}%P${FIELD_SEP}%D${FIELD_SEP}%G?${FIELD_SEP}%GK${FIELD_SEP}%b`;
    const args = [
      "log",
      "--no-patch",
      `--format=${format}`,
      `-L${startLine},${endLine}:${filePath}`,
      `--max-count=${maxCount + 1}`,
    ];

    const output = await this.git(args);
    const records = output.split(RECORD_SEP).filter((r) => r.trim());

    const commits: CommitInfo[] = [];
    for (const record of records) {
      const commit = this._parseLogRecord(record);
      if (commit) {
        commits.push(commit);
      }
    }

    const hasMore = commits.length > maxCount;
    if (hasMore) {
      commits.pop();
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
    // Convert SSH URL to HTTPS
    const sshMatch = baseUrl.match(/^git@([^:]+):(.+?)(?:\.git)?$/);
    if (sshMatch) {
      baseUrl = `https://${sshMatch[1]}/${sshMatch[2]}`;
    } else {
      baseUrl = baseUrl.replace(/\.git$/, "");
    }

    if (!filePath && !hash) {
      return baseUrl;
    }

    const isGitHub = baseUrl.includes("github.com");
    const isGitLab = baseUrl.includes("gitlab");

    if (hash && !filePath) {
      // Link to commit
      if (isGitHub) return `${baseUrl}/commit/${hash}`;
      if (isGitLab) return `${baseUrl}/-/commit/${hash}`;
      return `${baseUrl}/commit/${hash}`;
    }

    if (filePath) {
      const ref = hash || "HEAD";
      const branch = ref === "HEAD" ? await this.getCurrentBranch() : ref;
      if (isGitHub) {
        let url = `${baseUrl}/blob/${branch}/${filePath}`;
        if (startLine) {
          url += `#L${startLine}`;
          if (endLine && endLine !== startLine) url += `-L${endLine}`;
        }
        return url;
      }
      if (isGitLab) {
        let url = `${baseUrl}/-/blob/${branch}/${filePath}`;
        if (startLine) {
          url += `#L${startLine}`;
          if (endLine && endLine !== startLine) url += `-${endLine}`;
        }
        return url;
      }
      return `${baseUrl}/blob/${branch}/${filePath}`;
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

  async getIgnoredFiles(): Promise<string[]> {
    try {
      const output = await this.gitAllowNonZero([
        "ls-files",
        "--others",
        "--ignored",
        "--exclude-standard",
        "-z",
      ]);
      return output
        .split("\0")
        .map((l) => l.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  // ── Line-level staging ──

  async stageLines(
    filePath: string,
    lineRefs: string[],
    isStaged: boolean,
  ): Promise<void> {
    // Get the diff for this file
    const diffArgs = isStaged
      ? ["diff", "--cached", "--", filePath]
      : ["diff", "--", filePath];
    const diff = await this.git(diffArgs);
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

    const finalizeHunk = () => {
      if (hunkHeaderIdx >= 0) {
        if (hunkSelectedCount === 0 && hunkStartIdx >= 0) {
          result.splice(hunkStartIdx);
          return;
        }
        hasSelectedHunk = true;
        // Rewrite the hunk header with correct counts
        result[hunkHeaderIdx] =
          `@@ -${hunkOldStart},${hunkOldCount} +${hunkNewStart},${hunkNewCount} @@`;
      }
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line === "" && i === lines.length - 1) {
        continue;
      }

      if (
        line.startsWith("diff ") ||
        line.startsWith("index ") ||
        line.startsWith("--- ") ||
        line.startsWith("+++ ")
      ) {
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
        if (lineSet.has(`${hunkIndex}:add:${currentNewLine}`)) {
          result.push(line);
          hunkNewCount++;
          hunkSelectedCount++;
        } else {
          // For reverse application the added line exists in the source
          // (the index), so keep it as context. For forward staging it does
          // not exist in the source and must be omitted.
          if (reverse) {
            result.push(" " + line.substring(1));
            hunkOldCount++;
            hunkNewCount++;
          }
        }
        currentNewLine++;
      } else if (line.startsWith("-")) {
        if (lineSet.has(`${hunkIndex}:del:${currentOldLine}`)) {
          result.push(line);
          hunkOldCount++;
          hunkSelectedCount++;
        } else {
          // Symmetric rule for deleted lines: they exist in the forward
          // source but not in the reverse source.
          if (!reverse) {
            result.push(" " + line.substring(1));
            hunkOldCount++;
            hunkNewCount++;
          }
        }
        currentOldLine++;
      } else if (line.startsWith("\\ No newline at end of file")) {
        result.push(line);
      } else {
        result.push(line);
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

    const patchText = `${result.join("\n")}\n`;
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
  ): Promise<CommitInfo[]> {
    const targetBranch = remoteBranch || branch;
    const remoteRef = `${remote}/${targetBranch}`;
    const format = `${RECORD_SEP}%H${FIELD_SEP}%h${FIELD_SEP}%s${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%aI${FIELD_SEP}%at${FIELD_SEP}%cI${FIELD_SEP}%ct${FIELD_SEP}%P${FIELD_SEP}%D${FIELD_SEP}%G?${FIELD_SEP}%GK${FIELD_SEP}%b`;
    const revisionRange = (await this._remoteRefExists(remoteRef))
      ? `${remoteRef}..${branch}`
      : branch;
    const output = await this.git(["log", `--format=${format}`, revisionRange, "--"]);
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

  async executeInteractiveRebase(
    onto: string,
    entries: Array<{ action: string; hash: string }>,
    autosquash?: boolean,
  ): Promise<void> {
    if (autosquash) {
      // GIT_SEQUENCE_EDITOR=: is a shell no-op, accepts the --autosquash-generated todo as-is
      const env = { ...process.env, GIT_SEQUENCE_EDITOR: ":" };
      await this.git(["rebase", "-i", "--autosquash", onto], undefined, env);
      return;
    }
    // Build the todo list for git rebase
    const todoContent =
      entries.map((e) => `${e.action} ${e.hash}`).join("\n") + "\n";

    // Write a GIT_SEQUENCE_EDITOR script that outputs our todo
    const rand = crypto.randomBytes(8).toString("hex");
    const gitDir = resolveGitDir(this._workspaceRoot);
    const tmpTodo = path.join(gitDir, `.intellij-git-rebase-todo-${rand}`);
    const tmpScript = path.join(gitDir, `.intellij-git-rebase-editor-${rand}.sh`);
    fs.writeFileSync(tmpTodo, todoContent, "utf8");
    // Shell-escape tmpTodo by wrapping in single quotes and escaping any single quotes inside
    const shellQuoted = `'${tmpTodo.replace(/'/g, "'\\''")}'`;
    fs.writeFileSync(tmpScript, `#!/bin/sh\ncat ${shellQuoted} > "$1"\n`, {
      mode: 0o755,
    });

    try {
      const env = { ...process.env, GIT_SEQUENCE_EDITOR: tmpScript };
      await this.git(["rebase", "-i", onto], undefined, env);
    } finally {
      try {
        fs.unlinkSync(tmpTodo);
      } catch {
        /* ignore */
      }
      try {
        fs.unlinkSync(tmpScript);
      } catch {
        /* ignore */
      }
    }
  }

  // ── Compare branches (file tree diff) ──

  async compareBranches(from: string, to: string): Promise<FileChange[]> {
    // Two-dot diff (direct tree comparison, not merge-base) with rename detection
    const output = await this.git([
      "diff",
      "--name-status",
      "-M",
      from,
      to,
    ]);
    return this._parseNameStatus(output, false);
  }

  // ── Compare branches (commit ranges, IntelliJ semantics) ──
  //
  // IntelliJ's "Compare with 'X'" opens a split log view where:
  //   - top    = commits reachable from `branch` but not from `otherBranch`  (= otherBranch..branch)
  //   - bottom = commits reachable from `otherBranch` but not from `branch`  (= branch..otherBranch)
  // We mirror that by returning two commit lists rather than a file diff.
  async compareBranchCommits(
    branch: string,
    otherBranch: string,
    maxCount: number = 500,
  ): Promise<{ onlyInBranch: CommitInfo[]; onlyInOther: CommitInfo[] }> {
    const fetch = async (range: string): Promise<CommitInfo[]> => {
      const format = `${RECORD_SEP}%H${FIELD_SEP}%h${FIELD_SEP}%s${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%aI${FIELD_SEP}%at${FIELD_SEP}%cI${FIELD_SEP}%ct${FIELD_SEP}%P${FIELD_SEP}%D${FIELD_SEP}%G?${FIELD_SEP}%GK${FIELD_SEP}%b`;
      const output = await this.git([
        "log",
        `--format=${format}`,
        "--topo-order",
        `--max-count=${maxCount}`,
        range,
        "--",
      ]).catch(() => "");
      const records = output.split(RECORD_SEP).filter((r) => r.trim());
      const commits: CommitInfo[] = [];
      for (const record of records) {
        const c = this._parseLogRecord(record);
        if (c) commits.push(c);
      }
      return commits;
    };
    const [onlyInBranch, onlyInOther] = await Promise.all([
      fetch(`${otherBranch}..${branch}`),
      fetch(`${branch}..${otherBranch}`),
    ]);
    return { onlyInBranch, onlyInOther };
  }

  // ── GPG Signed Commit ──

  async commitSigned(
    message: string,
    amend: boolean = false,
    noVerify: boolean = false,
  ): Promise<string> {
    const args = ["commit", "-S", "-m", message];
    if (amend) args.push("--amend");
    if (noVerify) args.push("--no-verify");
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

  private async _fileExistsInHead(filePath: string): Promise<boolean> {
    try {
      await this.git(["cat-file", "-e", `HEAD:${filePath}`]);
      return true;
    } catch {
      return false;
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
}

// ── Stash Entry Type ──

export interface StashEntry {
  index: number;
  ref: string;
  hash: string;
  message: string;
  date: string;
}
