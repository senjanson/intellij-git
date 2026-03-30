// Shared types between Extension host and Webview

// ============ Git Data Types ============

export interface CommitInfo {
  hash: string;
  shortHash: string;
  subject: string;
  body: string;
  authorName: string;
  authorEmail: string;
  authorDate: string;
  authorDateTimestamp: number;
  commitDate: string;
  commitDateTimestamp: number;
  parents: string[];
  refs: RefInfo[];
  graphColumns: GraphColumn[];
}

export interface RefInfo {
  name: string;
  type: "local-branch" | "remote-branch" | "tag" | "head";
  remote?: string;
}

export interface GraphColumn {
  color: number; // index into color palette
  type:
    | "commit"
    | "pass-through"
    | "merge-left"
    | "merge-right"
    | "fork-left"
    | "fork-right"
    | "empty";
}

export interface BranchInfo {
  name: string;
  current: boolean;
  remote?: string;
  upstream?: string;
  ahead: number;
  behind: number;
  lastCommitHash?: string;
  lastCommitMessage?: string;
}

export interface TagInfo {
  name: string;
  hash: string;
  message?: string;
}

export interface FileChange {
  path: string;
  oldPath?: string; // for renames
  status: FileStatus;
  staged: boolean;
  additions?: number;
  deletions?: number;
}

export type FileStatus =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "untracked"
  | "conflict";

export interface FileTreeNode {
  name: string;
  path: string;
  type: "file" | "directory";
  status?: FileStatus;
  children?: FileTreeNode[];
  fileCount?: number;
  additions?: number;
  deletions?: number;
}

export interface BlameInfo {
  hash: string;
  shortHash: string;
  authorName: string;
  authorDate: string;
  authorDateTimestamp: number;
  summary: string;
  lineNumber: number;
}

export interface ShelfEntry {
  id: string;
  name: string;
  createdAt: string;
  files: FileChange[];
  patches: Record<string, string>; // path -> patch content
}

// ============ Log Filter ============

export interface LogFilter {
  branch?: string;
  author?: string;
  dateFrom?: string;
  dateTo?: string;
  path?: string;
  searchText?: string;
  searchRegex?: boolean;
  searchCaseSensitive?: boolean;
  maxCount?: number;
  skip?: number;
}

// ============ Messages: Extension <-> Webview ============

// -- Git Log Messages --

export type GitLogWebviewMessage =
  | { type: "ready" }
  | { type: "fetch-log"; filter: LogFilter }
  | { type: "fetch-more-log"; skip: number; filter: LogFilter }
  | { type: "select-commit"; hash: string }
  | { type: "open-diff"; hash: string; filePath: string }
  | { type: "open-file-at-commit"; hash: string; filePath: string }
  | { type: "checkout-branch"; name: string }
  | { type: "checkout-commit"; hash: string }
  | { type: "create-branch"; fromHash: string; name: string }
  | { type: "create-tag"; hash: string; name: string; message?: string }
  | { type: "cherry-pick"; hashes: string[] }
  | { type: "revert-commit"; hash: string }
  | { type: "reset-to-commit"; hash: string; mode: "soft" | "mixed" | "hard" }
  | { type: "rebase-interactive"; hash: string }
  | { type: "copy-text"; text: string }
  | { type: "show-file-history"; filePath: string }
  | { type: "diff-with-local"; hash: string; filePath: string }
  | { type: "fetch-branches" }
  | { type: "rename-branch"; oldName: string; newName: string }
  | { type: "delete-branch"; name: string; remote?: string }
  | { type: "merge-branch"; name: string }
  | { type: "rebase-onto"; name: string }
  | { type: "push-branch"; name: string }
  | { type: "compare-with-current"; name: string }
  | { type: "refresh" };

export type GitLogExtensionMessage =
  | {
      type: "log-loaded";
      commits: CommitInfo[];
      total: number;
      hasMore: boolean;
    }
  | { type: "more-log-loaded"; commits: CommitInfo[]; hasMore: boolean }
  | { type: "commit-detail"; commit: CommitInfo; files: FileChange[] }
  | {
      type: "branches-loaded";
      local: BranchInfo[];
      remote: BranchInfo[];
      tags: TagInfo[];
      current: string;
    }
  | { type: "error"; message: string }
  | { type: "info"; message: string }
  | { type: "refresh-complete" }
  | { type: "authors-loaded"; authors: string[] }
  | { type: "filter-by-file"; filePath: string };

// -- Commit Panel Messages --

export type CommitPanelWebviewMessage =
  | { type: "ready" }
  | { type: "stage-file"; path: string }
  | { type: "stage-all" }
  | { type: "unstage-file"; path: string }
  | { type: "unstage-all" }
  | { type: "discard-file"; path: string }
  | { type: "open-diff"; path: string; staged: boolean }
  | { type: "commit"; message: string; noVerify: boolean; amend: boolean }
  | { type: "commit-and-push"; message: string; noVerify: boolean; amend: boolean }
  | { type: "shelve-files"; paths: string[]; name: string }
  | { type: "stash-save"; message?: string }
  | { type: "stash-pop"; index: number }
  | { type: "stash-apply"; index: number }
  | { type: "stash-drop"; index: number }
  | { type: "stash-list" }
  | { type: "get-last-commit-message" }
  | { type: "refresh" }
  | { type: "get-commit-history" };

export type CommitPanelExtensionMessage =
  | {
      type: "status-updated";
      staged: FileChange[];
      unstaged: FileChange[];
      branch: string;
      ahead: number;
      behind: number;
    }
  | { type: "commit-success"; hash: string }
  | { type: "commit-history"; messages: string[] }
  | { type: "last-commit-message"; message: string }
  | { type: "stash-list-loaded"; stashes: { index: number; message: string; date: string }[] }
  | { type: "error"; message: string }
  | { type: "info"; message: string };

// ============ Graph Colors ============

export const GRAPH_COLORS = [
  "#4ec9b0", // teal
  "#569cd6", // blue
  "#c586c0", // purple
  "#ce9178", // orange
  "#dcdcaa", // yellow
  "#d16969", // red
  "#6a9955", // green
  "#4fc1ff", // light blue
];
