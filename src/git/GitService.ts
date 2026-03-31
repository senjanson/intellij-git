import { execFile } from "child_process";
import { promisify } from "util";
import * as path from "path";
import * as fs from "fs";
import {
  CommitInfo,
  BranchInfo,
  TagInfo,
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

export class GitService {
  constructor(private readonly _workspaceRoot: string) {}

  get workspaceRoot(): string {
    return this._workspaceRoot;
  }

  // ── Low-level ──

  async git(args: string[], cwd?: string): Promise<string> {
    const { stdout } = await execFileAsync("git", args, {
      cwd: cwd || this._workspaceRoot,
      maxBuffer: MAX_BUFFER,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return stdout;
  }

  // ── Log ──

  async getLog(
    filter: LogFilter = {},
  ): Promise<{ commits: CommitInfo[]; hasMore: boolean }> {
    const maxCount = filter.maxCount || 1000;
    // %b (body) placed LAST because it can contain any character including our separators
    const format = `${RECORD_SEP}%H${FIELD_SEP}%h${FIELD_SEP}%s${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%aI${FIELD_SEP}%at${FIELD_SEP}%cI${FIELD_SEP}%ct${FIELD_SEP}%P${FIELD_SEP}%D${FIELD_SEP}%b`;

    const args = [
      "log",
      `--format=${format}`,
      filter.sortOrder === "date" ? "--date-order" : "--topo-order",
      `--max-count=${maxCount + 1}`,
    ];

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
    // First 11 fields are fixed; everything after is body (%b) which may contain FIELD_SEP
    if (parts.length < 12) {
      return null;
    }

    const hash = parts[0].trim();
    if (!hash || hash.length < 40) {
      return null;
    }

    const refs = this._parseRefs(parts[10] || "");
    // Body is everything from index 11 onward, re-joined in case it contained FIELD_SEP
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

  async getCompareFiles(branch1: string, branch2: string): Promise<FileChange[]> {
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
      "%(refname:short)\t%(objectname:short)\t%(subject)\t%(upstream:short)\t%(upstream:track)";

    const [refOutput, currentOutput, remoteOutput, tagOutput] =
      await Promise.all([
        this.git(["for-each-ref", `--format=${format}`, "refs/heads/"]).catch(
          () => "",
        ),
        this.git(["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => ""),
        this.git([
          "for-each-ref",
          "--format=%(refname:short)\t%(objectname:short)",
          "refs/remotes/",
        ]).catch(() => ""),
        this.git([
          "for-each-ref",
          "--format=%(refname:short)\t%(objectname)",
          "refs/tags/",
        ]).catch(() => ""),
      ]);

    const current = currentOutput.trim();
    const branches: BranchInfo[] = [];

    // Local branches
    for (const line of refOutput.split("\n").filter(Boolean)) {
      const [name, hash, subject, upstream, track] = line.split("\t");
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
      const [name, hash] = line.split("\t");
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
      const [name, hash] = line.split("\t");
      tags.push({ name, hash });
    }

    return { branches, tags, current };
  }

  async checkoutBranch(name: string): Promise<void> {
    await this.git(["checkout", name]);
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

  async rebaseOnto(branchName: string): Promise<void> {
    await this.git(["rebase", branchName]);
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
  ): Promise<string> {
    const args = ["push"];
    if (setUpstream) {
      args.push("-u");
    }
    if (force) {
      args.push("--force-with-lease");
    }
    args.push(remote, branch);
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
      .filter((line) => !line.includes("HEAD detached"));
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
    const format = `${RECORD_SEP}%H${FIELD_SEP}%h${FIELD_SEP}%s${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%aI${FIELD_SEP}%at${FIELD_SEP}%cI${FIELD_SEP}%ct${FIELD_SEP}%P${FIELD_SEP}%D${FIELD_SEP}%b`;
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
      const [, statusChar, filePath, oldPath] = match;
      files.push({
        path: filePath,
        oldPath: oldPath || undefined,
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

  async stageAll(): Promise<void> {
    await this.git(["add", "-A"]);
  }

  async unstageAll(): Promise<void> {
    await this.git(["reset", "HEAD"]);
  }

  async revertFile(filePath: string): Promise<void> {
    await this.git(["checkout", "--", filePath]);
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

  async fetch(remote?: string): Promise<string> {
    const args = ["fetch", "--prune"];
    if (remote) {
      args.push(remote);
    } else {
      args.push("--all");
    }
    return this.git(args);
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

  // ── Cherry-pick / Revert / Reset ──

  async cherryPick(hash: string): Promise<void> {
    await this.git(["cherry-pick", hash]);
  }

  async revertCommit(hash: string): Promise<void> {
    await this.git(["revert", "--no-edit", hash]);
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

  // ── Single Commit Detail ──

  async getCommitDetail(
    hash: string,
  ): Promise<{ commits: CommitInfo[]; hasMore: boolean }> {
    const format = `${RECORD_SEP}%H${FIELD_SEP}%h${FIELD_SEP}%s${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%aI${FIELD_SEP}%at${FIELD_SEP}%cI${FIELD_SEP}%ct${FIELD_SEP}%P${FIELD_SEP}%D${FIELD_SEP}%b`;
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
          ? path.join(
              process.env.HOME || "",
              templatePath.substring(1),
            )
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
}
