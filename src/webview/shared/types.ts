// Shared types for webview - subset of extension types that the webview needs
// These are duplicated here to avoid importing from the extension process

export interface CommitInfo {
  hash: string;
  /** File history: the file's path in this commit (it may have been renamed since). */
  historyPath?: string;
  shortHash: string;
  /** A log of several Git roots: the root of the commit (VcsLogRootColumn). */
  root?: string;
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
  graphRow?: GraphRow;
  graphLane?: number;
  graphColor?: number;
  signatureStatus?: "good" | "bad" | "unknown" | "none";
  signatureKey?: string;
  committerName?: string;
  committerEmail?: string;
}

export interface RefTag {
  name: string;
  type: "head" | "local" | "remote" | "tag";
  remote?: string;
}

/**
 * One commit-graph row (IntelliJ PrintElementGenerator output): the node
 * position plus half-lines towards the adjacent rows. Positions are element
 * indexes in the row; colors are DefaultColorGenerator color ids.
 */
export interface GraphLine {
  from: number;
  /** Position in the row below (dir 1) or above (dir -1). */
  to: number;
  dir: 1 | -1;
  color: number;
  /** Long-edge arrow (PrintElementGeneratorImpl.getArrowType). */
  arrow?: boolean;
  /** Edge cut off in the adjacent row: a short stub instead of a full half-line. */
  terminal?: boolean;
  /** GraphEdgeType.DOTTED: the edge replacing a collapsed linear branch. */
  dotted?: boolean;
  /** A dotted edge: its collapsed fragment ("upHash>downHash"), expanded by a click (LINEAR_EXPAND_CASE). */
  fragment?: string;
  /** An arrow: the commit at the other end of the long edge (GraphAnswer.getCommitToJump). */
  jump?: string;
}

export interface GraphRow {
  node: number;
  color: number;
  /** Number of element positions the row draws (graph column width). */
  width: number;
  lines: GraphLine[];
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
  /** GitWorkingTree.isCurrent */
  current?: boolean;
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
  /** Unmerged files: "both modified", "deleted by them", … (GitConflictsUtil.getConflictType). */
  conflictType?: string;
}

export interface LogFilter {
  /** VcsLogBranchFilter values: branch/tag names or "HEAD" (several = union). */
  branch?: string[];
  /** VcsLogUserFilter values; "me" stands for the configured Git user. */
  author?: string[];
  text?: string;
  textRegex?: boolean;
  textCaseSensitive?: boolean;
  dateFrom?: string;
  dateTo?: string;
  paths?: string[];
  maxCount?: number;
  skip?: number;
  sortOrder?: "topo" | "date";
  /** Graph Options: PermanentGraph.Options.FirstParent (`--first-parent`). */
  firstParent?: boolean;
  /** Graph Options: No Merges (VcsLogParentFilter, `--no-merges`). */
  noMerges?: boolean;
  /** VcsLogRootFilter: the visible Git roots of a log of several; all when omitted. */
  roots?: string[];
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
  recycled?: boolean;
  deleted?: boolean;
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
  /** Its repository (CommitRootInfo.path) when the project has several roots. */
  root?: string;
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
  /** The branch the operation runs on (IntelliJ "Rebasing {0}", "Merging {0}"). */
  branch?: string;
}

// ── Changelist ──

export interface Changelist {
  id: string;
  name: string;
  isDefault: boolean;
  files: string[];
  comment?: string;
  /** Partial changelists: files of other changelists with some changed lines in this one. */
  partial?: string[];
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
  id: number;
  /** The working directory printed as "[root]". */
  root: string;
  command: string;
  lines: Array<{ text: string; error: boolean }>;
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
