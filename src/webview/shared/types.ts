// Shared types for webview - subset of extension types that the webview needs
// These are duplicated here to avoid importing from the extension process

export interface CommitInfo {
  hash: string;
  shortHash: string;
  subject: string;
  body: string;
  authorName: string;
  authorEmail: string;
  authorDate: string;
  authorTimestamp: number;
  commitDate: string;
  commitTimestamp: number;
  parents: string[];
  refs: RefTag[];
  graphColumns?: GraphColumn[];
  graphLane?: number;
  graphColor?: number;
  signatureStatus?: "good" | "bad" | "unknown" | "none";
  signatureKey?: string;
}

export interface RefTag {
  name: string;
  type: "head" | "local" | "remote" | "tag";
  remote?: string;
}

export interface GraphColumn {
  type:
    | "commit"
    | "pass-through"
    | "merge-left"
    | "merge-right"
    | "fork-left"
    | "fork-right"
    | "empty";
  color: number;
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
}

export interface WorktreeInfo {
  path: string;
  head: string;
  branch: string;
  isMain?: boolean;
  detached?: boolean;
  locked?: boolean;
  lockedReason?: string;
  prunable?: boolean;
  prunableReason?: string;
}

export type FileStatus =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "untracked"
  | "conflicted";

export interface FileChange {
  path: string;
  oldPath?: string;
  status: FileStatus;
  staged: boolean;
  additions?: number;
  deletions?: number;
}

export interface LogFilter {
  branch?: string;
  author?: string;
  text?: string;
  textRegex?: boolean;
  textCaseSensitive?: boolean;
  dateFrom?: string;
  dateTo?: string;
  paths?: string[];
  maxCount?: number;
  skip?: number;
  sortOrder?: "topo" | "date";
}

export interface BranchTreeNode {
  name: string;
  fullPath: string;
  type: "head" | "group" | "local" | "remote" | "tag";
  children?: BranchTreeNode[];
  branch?: BranchInfo;
  tag?: TagInfo;
  expanded?: boolean;
}

export interface ShelfEntry {
  id: string;
  name: string;
  createdAt: number;
  files: FileChange[];
  patches: Record<string, ShelfPatchEntry>;
}

export type ShelfPatchEntry =
  | { kind: "patch"; content: string }
  | { kind: "untracked"; content: string };

export interface StashEntry {
  index: number;
  ref: string;
  hash: string;
  message: string;
  date: string;
}

export interface RemoteInfo {
  name: string;
  fetchUrl: string;
  pushUrl: string;
}

export interface OperationState {
  type: "none" | "merge" | "rebase" | "cherry-pick" | "revert";
  detail?: string;
  /** Git's prepared commit message (MERGE_MSG / SQUASH_MSG). */
  message?: string;
}

// ── Changelist ──

export interface Changelist {
  id: string;
  name: string;
  isDefault: boolean;
  files: string[];
}

// ── Interactive Rebase ──

export interface RebaseEntry {
  hash: string;
  shortHash: string;
  subject: string;
  /** Full commit message, the default for reword and squash. */
  message: string;
  action: "pick" | "reword" | "edit" | "squash" | "fixup" | "drop";
  /** Git `fixup -C`: an `amend!` commit's message replaces the target's. */
  overrideMessage?: boolean;
  /** Message chosen in the dialog for a reworded commit or a squash chain head. */
  newMessage?: string;
}

// ── Console ──

export interface ConsoleEntry {
  command: string;
  output: string;
  isError: boolean;
  timestamp: number;
}

// VS Code API type for the webview
declare global {
  function acquireVsCodeApi(): {
    postMessage(msg: any): void;
    getState(): any;
    setState(state: any): void;
  };
}
