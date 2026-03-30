import * as vscode from "vscode";
import { simpleGit, SimpleGit, SimpleGitOptions } from "simple-git";
import {
  CommitInfo,
  BranchInfo,
  TagInfo,
  FileChange,
  BlameInfo,
  LogFilter,
  RefInfo,
  GraphColumn,
  FileStatus,
  ShelfEntry,
} from "../types";
import { GraphBuilder } from "./GraphBuilder";

export class GitService {
  private git: SimpleGit;
  private _workspaceRoot: string;
  private _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChange = this._onDidChange.event;
  private fsWatcher: vscode.FileSystemWatcher | undefined;
  private _isGitRepo: boolean | undefined;

  fireChange(): void {
    this._onDidChange.fire();
  }

  constructor(workspaceRoot: string) {
    this._workspaceRoot = workspaceRoot;
    const options: Partial<SimpleGitOptions> = {
      baseDir: workspaceRoot,
      binary: "git",
      maxConcurrentProcesses: 6,
    };
    this.git = simpleGit(options);
    this.startWatching();
  }

  async isGitRepository(): Promise<boolean> {
    if (this._isGitRepo !== undefined) {
      return this._isGitRepo;
    }
    try {
      await this.git.raw(["rev-parse", "--git-dir"]);
      this._isGitRepo = true;
    } catch {
      this._isGitRepo = false;
    }
    return this._isGitRepo;
  }

  /** Returns true if the repo has at least one commit */
  private async hasCommits(): Promise<boolean> {
    try {
      await this.git.raw(["rev-parse", "--verify", "HEAD"]);
      return true;
    } catch {
      return false;
    }
  }

  get workspaceRoot(): string {
    return this._workspaceRoot;
  }

  private startWatching(): void {
    // Watch .git directory for changes
    const gitPattern = new vscode.RelativePattern(
      this._workspaceRoot,
      ".git/**",
    );
    this.fsWatcher = vscode.workspace.createFileSystemWatcher(gitPattern);
    const debounce = this.debounceNotify();
    this.fsWatcher.onDidChange(debounce);
    this.fsWatcher.onDidCreate(debounce);
    this.fsWatcher.onDidDelete(debounce);
  }

  private debounceNotify(): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return () => {
      if (timer) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        this._onDidChange.fire();
      }, 500);
    };
  }

  // ============ Log ============

  async getLog(
    filter: LogFilter = {},
  ): Promise<{ commits: CommitInfo[]; total: number; hasMore: boolean }> {
    const args = this.buildLogArgs(filter);
    const maxCount = filter.maxCount ?? 200;

    try {
      const result = await this.git.raw(args);
      // Records are separated by \x01 (record separator)
      const records = result.split("\x01").filter((l) => l.trim().length > 0);
      const rawCommits = records.map((record) =>
        this.parseLogLine(record.trim()),
      );
      const commits = GraphBuilder.buildGraph(rawCommits);

      return {
        commits: commits.slice(0, maxCount),
        total: commits.length,
        hasMore: commits.length > maxCount,
      };
    } catch (e: any) {
      console.error("Git log error:", e.message);
      return { commits: [], total: 0, hasMore: false };
    }
  }

  private buildLogArgs(filter: LogFilter): string[] {
    // Use %x01 as record separator and %x00 as field separator
    // This handles multi-line commit bodies correctly
    const format =
      "%x01%H%x00%h%x00%s%x00%b%x00%an%x00%ae%x00%aI%x00%at%x00%cI%x00%ct%x00%P%x00%D";
    const args = ["log", `--format=${format}`, "--topo-order"];

    const maxCount = filter.maxCount ?? 200;
    const skip = filter.skip ?? 0;
    args.push(`--max-count=${maxCount + 1}`); // +1 to check hasMore
    if (skip > 0) {
      args.push(`--skip=${skip}`);
    }

    if (filter.branch && filter.branch !== "all") {
      args.push(filter.branch);
    } else {
      args.push("--all");
    }

    if (filter.author) {
      args.push(`--author=${filter.author}`);
    }
    if (filter.dateFrom) {
      args.push(`--after=${filter.dateFrom}`);
    }
    if (filter.dateTo) {
      args.push(`--before=${filter.dateTo}`);
    }
    if (filter.searchText) {
      if (filter.searchRegex) {
        args.push(`--grep=${filter.searchText}`, "--extended-regexp");
      } else {
        args.push(`--grep=${filter.searchText}`, "--fixed-strings");
      }
      if (!filter.searchCaseSensitive) {
        args.push("--regexp-ignore-case");
      }
    }
    if (filter.path) {
      args.push("--", filter.path);
    }

    return args;
  }

  private parseLogLine(line: string): CommitInfo {
    const parts = line.split("\x00");
    // We expect exactly 12 fields. If body contained extra separators,
    // rejoin everything between subject and authorName
    let hash: string, shortHash: string, subject: string, body: string;
    let authorName: string, authorEmail: string;
    let authorDate: string, authorTimestamp: string;
    let commitDate: string, commitTimestamp: string;
    let parentStr: string, refStr: string;

    if (parts.length === 12) {
      [
        hash,
        shortHash,
        subject,
        body,
        authorName,
        authorEmail,
        authorDate,
        authorTimestamp,
        commitDate,
        commitTimestamp,
        parentStr,
        refStr,
      ] = parts as [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ];
    } else if (parts.length > 12) {
      // Body contained \x00 — reassemble it
      hash = parts[0] || "";
      shortHash = parts[1] || "";
      subject = parts[2] || "";
      // The last 8 fields are always: authorName, authorEmail, authorDate, authorTimestamp, commitDate, commitTimestamp, parentStr, refStr
      refStr = parts[parts.length - 1] || "";
      parentStr = parts[parts.length - 2] || "";
      commitTimestamp = parts[parts.length - 3] || "";
      commitDate = parts[parts.length - 4] || "";
      authorTimestamp = parts[parts.length - 5] || "";
      authorDate = parts[parts.length - 6] || "";
      authorEmail = parts[parts.length - 7] || "";
      authorName = parts[parts.length - 8] || "";
      body = parts.slice(3, parts.length - 8).join("\x00");
    } else {
      // Fewer than expected — fill with defaults
      hash = parts[0] || "";
      shortHash = parts[1] || "";
      subject = parts[2] || "";
      body = parts[3] || "";
      authorName = parts[4] || "";
      authorEmail = parts[5] || "";
      authorDate = parts[6] || "";
      authorTimestamp = parts[7] || "0";
      commitDate = parts[8] || "";
      commitTimestamp = parts[9] || "0";
      parentStr = parts[10] || "";
      refStr = parts[11] || "";
    }

    const parents = parentStr
      ? parentStr.trim().split(" ").filter(Boolean)
      : [];
    const refs = this.parseRefs(refStr || "");

    return {
      hash: hash || "",
      shortHash: shortHash || "",
      subject: subject || "",
      body: body || "",
      authorName: authorName || "",
      authorEmail: authorEmail || "",
      authorDate: authorDate || "",
      authorDateTimestamp: parseInt(authorTimestamp || "0", 10),
      commitDate: commitDate || "",
      commitDateTimestamp: parseInt(commitTimestamp || "0", 10),
      parents,
      refs,
      graphColumns: [], // will be filled by GraphBuilder
    };
  }

  private parseRefs(refStr: string): RefInfo[] {
    if (!refStr.trim()) {
      return [];
    }
    const refs: RefInfo[] = [];
    const parts = refStr
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    for (const part of parts) {
      if (part === "HEAD") {
        refs.push({ name: "HEAD", type: "head" });
      } else if (part.startsWith("HEAD -> ")) {
        refs.push({ name: "HEAD", type: "head" });
        const branchName = part.replace("HEAD -> ", "");
        refs.push({ name: branchName, type: "local-branch" });
      } else if (part.startsWith("tag: ")) {
        refs.push({ name: part.replace("tag: ", ""), type: "tag" });
      } else if (part.includes("/")) {
        const slashIdx = part.indexOf("/");
        const remote = part.substring(0, slashIdx);
        refs.push({ name: part, type: "remote-branch", remote });
      } else {
        refs.push({ name: part, type: "local-branch" });
      }
    }
    return refs;
  }

  // ============ Commit Detail ============

  async getCommitInfo(hash: string): Promise<CommitInfo | null> {
    const format =
      "%H%x00%h%x00%s%x00%b%x00%an%x00%ae%x00%aI%x00%at%x00%cI%x00%ct%x00%P%x00%D";
    try {
      const result = await this.git.raw([
        "log",
        "-1",
        `--format=${format}`,
        hash,
      ]);
      const line = result.trim();
      if (!line) {
        return null;
      }
      return this.parseLogLine(line);
    } catch {
      return null;
    }
  }

  async getCommitFiles(hash: string): Promise<FileChange[]> {
    try {
      const result = await this.git.raw([
        "diff-tree",
        "--root",
        "--no-commit-id",
        "-r",
        "--numstat",
        "-M",
        hash,
      ]);
      const nameResult = await this.git.raw([
        "diff-tree",
        "--root",
        "--no-commit-id",
        "-r",
        "--name-status",
        "-M",
        hash,
      ]);

      // Parse name-status for status info
      const statusMap = new Map<string, { status: FileStatus; oldPath?: string }>();
      for (const line of nameResult.trim().split("\n").filter(Boolean)) {
        const parts = line.split("\t");
        const statusChar = parts[0]![0]!;
        let status: FileStatus;
        let path = parts[1] || "";
        let oldPath: string | undefined;
        switch (statusChar) {
          case "A": status = "added"; break;
          case "M": status = "modified"; break;
          case "D": status = "deleted"; break;
          case "R": status = "renamed"; oldPath = parts[1]; path = parts[2] || ""; break;
          case "C": status = "copied"; oldPath = parts[1]; path = parts[2] || ""; break;
          default: status = "modified";
        }
        statusMap.set(path, { status, oldPath });
      }

      // Parse numstat for additions/deletions
      const files: FileChange[] = [];
      for (const line of result.trim().split("\n").filter(Boolean)) {
        const parts = line.split("\t");
        const additions = parts[0] === "-" ? undefined : parseInt(parts[0] || "0", 10);
        const deletions = parts[1] === "-" ? undefined : parseInt(parts[1] || "0", 10);
        let path = parts[2] || "";
        // For renames, numstat shows {old => new} or old\tnew
        if (parts.length === 4) {
          path = parts[3] || "";
        }
        const info = statusMap.get(path) || { status: "modified" as FileStatus };
        files.push({
          path,
          oldPath: info.oldPath,
          status: info.status,
          staged: false,
          additions,
          deletions,
        });
      }
      return files;
    } catch {
      return [];
    }
  }

  // ============ Branches & Tags ============

  async getBranches(): Promise<{
    local: BranchInfo[];
    remote: BranchInfo[];
    current: string;
  }> {
    try {
      // Use for-each-ref to get all branch info in a single git invocation
      // %(upstream:track) gives [ahead N, behind M] or empty
      const format = "%(refname:short)%09%(objectname:short)%09%(subject)%09%(upstream:short)%09%(upstream:track)";
      const [refResult, currentResult, remoteResult] = await Promise.all([
        this.git.raw(["for-each-ref", `--format=${format}`, "refs/heads/"]),
        this.git.raw(["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => ""),
        this.git.raw(["for-each-ref", `--format=%(refname:short)%09%(objectname:short)`, "refs/remotes/"]),
      ]);

      const current = currentResult.trim();
      const local: BranchInfo[] = [];

      for (const line of refResult.trim().split("\n").filter(Boolean)) {
        const [name, commit, subject, upstream, track] = line.split("\t");
        if (!name) { continue; }

        let ahead = 0;
        let behind = 0;
        if (track) {
          // Parse [ahead N, behind M] / [ahead N] / [behind M]
          const aheadMatch = track.match(/ahead (\d+)/);
          const behindMatch = track.match(/behind (\d+)/);
          ahead = aheadMatch ? parseInt(aheadMatch[1]!, 10) : 0;
          behind = behindMatch ? parseInt(behindMatch[1]!, 10) : 0;
        }

        local.push({
          name,
          current: name === current,
          upstream: upstream || undefined,
          ahead,
          behind,
          lastCommitHash: commit,
          lastCommitMessage: subject,
        });
      }

      const remote: BranchInfo[] = [];
      for (const line of remoteResult.trim().split("\n").filter(Boolean)) {
        const [name, commit] = line.split("\t");
        if (!name || name.includes("/HEAD")) { continue; }
        const slashIdx = name.indexOf("/");
        remote.push({
          name,
          current: false,
          remote: name.substring(0, slashIdx),
          ahead: 0,
          behind: 0,
          lastCommitHash: commit,
        });
      }

      return { local, remote, current };
    } catch {
      return { local: [], remote: [], current: "" };
    }
  }

  async getTags(): Promise<TagInfo[]> {
    try {
      const result = await this.git.raw([
        "tag",
        "-l",
        "--format=%(refname:short)%00%(objectname:short)%00%(contents:subject)",
      ]);
      return result
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [name, hash, message] = line.split("\x00");
          return { name: name || "", hash: hash || "", message };
        });
    } catch {
      return [];
    }
  }

  // ============ Status (for Commit Panel) ============

  async getStatus(): Promise<{ staged: FileChange[]; unstaged: FileChange[] }> {
    try {
      const result = await this.git.raw(["status", "--porcelain=v2", "-z"]);
      const staged: FileChange[] = [];
      const unstaged: FileChange[] = [];

      // Parse porcelain v2 output (null-byte separated)
      const entries = result.split("\0").filter(Boolean);
      let i = 0;
      while (i < entries.length) {
        const entry = entries[i]!;
        if (entry.startsWith("1 ") || entry.startsWith("2 ")) {
          // ordinary or renamed entry
          const parts = entry.split(" ");
          const xy = parts[1] || "";
          const stagedStatus = xy[0]!;
          const unstagedStatus = xy[1]!;

          let path: string;
          let oldPath: string | undefined;

          if (entry.startsWith("2 ")) {
            // rename: next entry has the original path
            path = parts[parts.length - 1] || "";
            i++;
            oldPath = entries[i];
          } else {
            path = parts[parts.length - 1] || "";
          }

          if (stagedStatus !== ".") {
            staged.push({
              path,
              oldPath,
              status: this.charToStatus(stagedStatus),
              staged: true,
            });
          }
          if (unstagedStatus !== ".") {
            unstaged.push({
              path,
              oldPath,
              status: this.charToStatus(unstagedStatus),
              staged: false,
            });
          }
        } else if (entry.startsWith("u ")) {
          // unmerged (conflict)
          const parts = entry.split(" ");
          const path = parts[parts.length - 1] || "";
          unstaged.push({ path, status: "conflict", staged: false });
        } else if (entry.startsWith("? ")) {
          // untracked
          const path = entry.substring(2);
          unstaged.push({ path, status: "untracked", staged: false });
        }
        i++;
      }

      return { staged, unstaged };
    } catch {
      return { staged: [], unstaged: [] };
    }
  }

  private charToStatus(c: string): FileStatus {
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
        return "conflict";
      default:
        return "modified";
    }
  }

  // ============ Stage / Unstage ============

  async stageFile(path: string): Promise<void> {
    await this.git.add(path);
    this._onDidChange.fire();
  }

  async stageAll(): Promise<void> {
    await this.git.raw(["add", "-A"]);
    this._onDidChange.fire();
  }

  async unstageFile(path: string): Promise<void> {
    if (await this.hasCommits()) {
      await this.git.raw(["reset", "HEAD", "--", path]);
    } else {
      await this.git.raw(["rm", "--cached", "--", path]);
    }
    this._onDidChange.fire();
  }

  async unstageAll(): Promise<void> {
    if (await this.hasCommits()) {
      await this.git.raw(["reset", "HEAD"]);
    } else {
      // No commits yet — unstage with rm --cached
      await this.git.raw(["rm", "--cached", "-r", "."]);
    }
    this._onDidChange.fire();
  }

  async discardFile(path: string): Promise<void> {
    // Check if file is tracked (ls-files returns output for tracked files)
    const tracked = await this.git.raw(["ls-files", "--", path]).catch(() => "");
    if (tracked.trim()) {
      // Tracked file: restore to HEAD version
      await this.git.checkout(["--", path]);
    } else {
      // Untracked file: delete it
      await this.git.clean("f", [path]);
    }
    this._onDidChange.fire();
  }

  // ============ Commit ============

  async commit(message: string, noVerify: boolean = false, amend: boolean = false): Promise<string> {
    const args = ["commit", "-m", message];
    if (noVerify) {
      args.push("--no-verify");
    }
    if (amend) {
      args.push("--amend");
    }
    const result = await this.git.raw(args);
    this._onDidChange.fire();
    // Extract hash from result
    const match = result.match(/\[[\w/.-]+ ([a-f0-9]+)\]/);
    return match ? match[1]! : "";
  }

  async commitAndPush(
    message: string,
    noVerify: boolean = false,
    amend: boolean = false,
  ): Promise<string> {
    const hash = await this.commit(message, noVerify, amend);
    if (amend) {
      await this.git.push(["--force-with-lease"]);
    } else {
      await this.git.push();
    }
    return hash;
  }

  // ============ Branch Operations ============

  async checkout(branchOrHash: string): Promise<void> {
    await this.git.checkout(branchOrHash);
    this._onDidChange.fire();
  }

  async createBranch(name: string, from?: string): Promise<void> {
    if (from) {
      await this.git.checkoutBranch(name, from);
    } else {
      await this.git.checkoutLocalBranch(name);
    }
    this._onDidChange.fire();
  }

  async deleteBranch(name: string, force: boolean = false): Promise<void> {
    await this.git.deleteLocalBranch(name, force);
    this._onDidChange.fire();
  }

  async deleteRemoteBranch(remote: string, branch: string): Promise<void> {
    await this.git.push(remote, `:${branch}`);
    this._onDidChange.fire();
  }

  async renameBranch(oldName: string, newName: string): Promise<void> {
    await this.git.raw(["branch", "-m", oldName, newName]);
    this._onDidChange.fire();
  }

  async mergeBranch(name: string): Promise<void> {
    await this.git.merge([name]);
    this._onDidChange.fire();
  }

  async rebaseOnto(name: string): Promise<void> {
    await this.git.rebase([name]);
    this._onDidChange.fire();
  }

  // ============ Remote Operations ============

  async fetch(): Promise<void> {
    await this.git.fetch(["--all", "--prune"]);
    this._onDidChange.fire();
  }

  async pull(strategy?: "merge" | "rebase"): Promise<void> {
    const args: string[] = [];
    if (strategy === "rebase") {
      args.push("--rebase");
    }
    await this.git.pull(undefined, undefined, args);
    this._onDidChange.fire();
  }

  async push(force: boolean = false): Promise<void> {
    const args: string[] = [];
    if (force) {
      args.push("--force-with-lease");
    }
    await this.git.push(undefined, undefined, args);
    this._onDidChange.fire();
  }

  async pushBranch(name: string): Promise<void> {
    await this.git.push("origin", name);
  }

  // ============ Stash ============

  async stashSave(message?: string): Promise<void> {
    const args = ["stash", "push"];
    if (message) {
      args.push("-m", message);
    }
    await this.git.raw(args);
    this._onDidChange.fire();
  }

  async stashPop(index: number = 0): Promise<void> {
    await this.git.raw(["stash", "pop", `stash@{${index}}`]);
    this._onDidChange.fire();
  }

  async stashApply(index: number = 0): Promise<void> {
    await this.git.raw(["stash", "apply", `stash@{${index}}`]);
    this._onDidChange.fire();
  }

  async stashDrop(index: number = 0): Promise<void> {
    await this.git.raw(["stash", "drop", `stash@{${index}}`]);
    this._onDidChange.fire();
  }

  async stashList(): Promise<{ index: number; message: string; date: string }[]> {
    try {
      const result = await this.git.raw(["stash", "list", "--format=%gd%x00%gs%x00%aI"]);
      return result.trim().split("\n").filter(Boolean).map((line) => {
        const [ref, message, date] = line.split("\x00");
        const index = parseInt((ref || "").replace(/stash@\{(\d+)\}/, "$1"), 10);
        return { index: isNaN(index) ? 0 : index, message: message || "", date: date || "" };
      });
    } catch {
      return [];
    }
  }

  // ============ Amend ============

  async getLastCommitMessage(): Promise<string> {
    try {
      const result = await this.git.raw(["log", "-1", "--format=%B"]);
      return result.trim();
    } catch {
      return "";
    }
  }

  // ============ Cherry-pick / Revert / Reset ============

  async cherryPick(hashes: string[]): Promise<void> {
    for (const hash of hashes) {
      await this.git.raw(["cherry-pick", hash]);
    }
    this._onDidChange.fire();
  }

  async revertCommit(hash: string): Promise<void> {
    await this.git.revert(hash);
    this._onDidChange.fire();
  }

  async resetToCommit(
    hash: string,
    mode: "soft" | "mixed" | "hard",
  ): Promise<void> {
    await this.git.reset([`--${mode}`, hash]);
    this._onDidChange.fire();
  }

  async createTag(name: string, hash: string, message?: string): Promise<void> {
    if (message) {
      await this.git.raw(["tag", "-a", name, hash, "-m", message]);
    } else {
      await this.git.raw(["tag", name, hash]);
    }
    this._onDidChange.fire();
  }

  // ============ Blame ============

  async getBlame(filePath: string): Promise<BlameInfo[]> {
    try {
      const result = await this.git.raw(["blame", "--porcelain", filePath]);
      return this.parseBlameOutput(result);
    } catch {
      return [];
    }
  }

  private parseBlameOutput(output: string): BlameInfo[] {
    const lines = output.split("\n");
    const blames: BlameInfo[] = [];
    let currentHash = "";
    let currentAuthor = "";
    let currentDate = "";
    let currentTimestamp = 0;
    let currentSummary = "";
    let lineNum = 0;

    for (const line of lines) {
      if (line.match(/^[a-f0-9]{40}\s/)) {
        const parts = line.split(" ");
        currentHash = parts[0]!;
        lineNum = parseInt(parts[2] || "0", 10);
      } else if (line.startsWith("author ")) {
        currentAuthor = line.substring(7);
      } else if (line.startsWith("author-time ")) {
        currentTimestamp = parseInt(line.substring(12), 10);
        currentDate = new Date(currentTimestamp * 1000).toISOString();
      } else if (line.startsWith("summary ")) {
        currentSummary = line.substring(8);
      } else if (line.startsWith("\t")) {
        // Content line — emit the blame info
        blames.push({
          hash: currentHash,
          shortHash: currentHash.substring(0, 8),
          authorName: currentAuthor,
          authorDate: currentDate,
          authorDateTimestamp: currentTimestamp,
          summary: currentSummary,
          lineNumber: lineNum,
        });
      }
    }
    return blames;
  }

  // ============ Diff ============

  async getFileDiff(hash: string, filePath: string): Promise<string> {
    try {
      return await this.git.raw(["diff", `${hash}~1`, hash, "--", filePath]);
    } catch {
      // First commit or other edge case
      try {
        return await this.git.raw([
          "diff",
          "--no-index",
          "/dev/null",
          filePath,
        ]);
      } catch {
        return "";
      }
    }
  }

  async getWorkingDiff(filePath: string, staged: boolean): Promise<string> {
    const args = ["diff"];
    if (staged) {
      args.push("--cached");
    }
    args.push("--", filePath);
    return this.git.raw(args);
  }

  async showFileAtCommit(hash: string, filePath: string): Promise<string> {
    try {
      return await this.git.raw(["show", `${hash}:${filePath}`]);
    } catch {
      return "";
    }
  }

  // ============ Authors (for filter dropdown) ============

  async getAuthors(): Promise<string[]> {
    try {
      const result = await this.git.raw([
        "log",
        "--all",
        "--format=%an",
        "--no-merges",
      ]);
      const authors = [...new Set(result.trim().split("\n").filter(Boolean))];
      return authors.sort();
    } catch {
      return [];
    }
  }

  // ============ Current branch info ============

  async getCurrentBranch(): Promise<string> {
    try {
      const result = await this.git.raw(["rev-parse", "--abbrev-ref", "HEAD"]);
      return result.trim();
    } catch {
      return "";
    }
  }

  async getAheadBehind(): Promise<{ ahead: number; behind: number }> {
    try {
      const result = await this.git.raw([
        "rev-list",
        "--left-right",
        "--count",
        "HEAD...@{upstream}",
      ]);
      const [ahead, behind] = result.trim().split("\t").map(Number);
      return { ahead: ahead || 0, behind: behind || 0 };
    } catch {
      return { ahead: 0, behind: 0 };
    }
  }

  // ============ Commit message history ============

  async getRecentCommitMessages(count: number = 20): Promise<string[]> {
    try {
      const result = await this.git.raw([
        "log",
        `--max-count=${count}`,
        "--format=%s",
      ]);
      return result.trim().split("\n").filter(Boolean);
    } catch {
      return [];
    }
  }

  // ============ Dispose ============

  dispose(): void {
    this.fsWatcher?.dispose();
    this._onDidChange.dispose();
  }
}
