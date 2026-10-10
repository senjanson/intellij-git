import { StashEntry as GitStashEntry } from "./git/GitService";

// ── Commit & Log ──

export interface CommitInfo {
  hash: string;
  shortHash: string;
  subject: string;
  body: string;
  authorName: string;
  authorEmail: string;
  authorDate: string; // ISO 8601
  authorTimestamp: number; // Unix seconds
  commitDate: string; // ISO 8601
  commitTimestamp: number;
  parents: string[];
  refs: RefTag[];
  // Graph columns set by GraphBuilder
  graphColumns?: GraphColumn[];
  graphLane?: number;
  graphColor?: number;
  // GPG signature status
  signatureStatus?: "good" | "bad" | "unknown" | "none";
  signatureKey?: string;
}

export interface RefTag {
  name: string;
  type: "head" | "local" | "remote" | "tag";
  remote?: string; // e.g. "origin"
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

// ── Branch ──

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

export interface BranchTreeNode {
  name: string;
  fullPath: string;
  type: "head" | "group" | "local" | "remote" | "tag";
  children?: BranchTreeNode[];
  branch?: BranchInfo;
  tag?: TagInfo;
  expanded?: boolean;
}

// ── File Changes ──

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
  oldPath?: string; // for renames
  status: FileStatus;
  staged: boolean;
  additions?: number;
  deletions?: number;
}

// ── Blame ──

export interface BlameInfo {
  hash: string;
  shortHash: string;
  authorName: string;
  authorDate: string;
  authorTimestamp: number;
  summary: string;
  lineNumber: number;
  isUncommitted: boolean;
}

// ── Shelf ──

export interface ShelfEntry {
  id: string;
  name: string;
  createdAt: number;
  files: FileChange[];
  patches: Record<string, ShelfPatchEntry>;
}

export type ShelfPatchEntry =
  | { kind: "patch"; content: string }
  | {
      kind: "untracked";
      content: string;
      /** "base64" for binary files, "utf-8" (default for legacy entries) otherwise */
      encoding?: "utf-8" | "base64";
      mode?: number;
      symlink?: boolean;
    };

// ── Log Filter ──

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

// ── Webview Messages ──

export type ExtensionToWebviewMessage =
  | { type: "commit-repository-changed"; workspaceRoot: string; generation: number }
  | { type: "git-log-repository-changed"; workspaceRoot: string; generation: number }
  | { type: "commit-status-error"; message: string }
  | { type: "staging-operation-finished"; requestId: number; error?: string }
  | {
      type: "git-log-loaded";
      commits: CommitInfo[];
      hasMore: boolean;
      append?: boolean;
    }
  | {
      type: "branches-loaded";
      branches: BranchInfo[];
      tags: TagInfo[];
      current: string;
      workspaceRoot?: string;
    }
  | { type: "commit-detail-loaded"; commit: CommitInfo; files: FileChange[]; requestId?: number }
  | { type: "commit-detail-error"; hash: string; requestId?: number; message: string }
  | { type: "commit-operation-finished"; requestId: number; error?: string }
  | {
      type: "staged-files-updated";
      staged: FileChange[];
      unstaged: FileChange[];
    }
  | {
      type: "commit-success";
      hash?: string;
      preserveDraft?: boolean;
      /** Set only when the commit finished after the panel switched repositories. */
      generation?: number;
    }
  | { type: "commit-error"; error: string }
  | { type: "loading"; loading: boolean }
  | { type: "error"; message: string }
  | { type: "config-updated"; config: Record<string, unknown> }
  | { type: "authors-loaded"; authors: string[] }
  | { type: "branches-containing-loaded"; hash: string; branches: string[] }
  | { type: "shelves-loaded"; shelves: ShelfEntry[] }
  | {
      type: "file-history-mode";
      filePath: string;
      commits: CommitInfo[];
      historyFilePath?: string;
      blockRange?: { startLine: number; endLine: number };
    }
  | { type: "select-commit"; hash: string }
  | { type: "commit-message-template"; template: string }
  | { type: "stash-list-loaded"; entries: GitStashEntry[] }
  | {
      type: "operation-state";
      state: {
        type: "none" | "merge" | "rebase" | "cherry-pick" | "revert";
        detail?: string;
        /** Git's prepared commit message (MERGE_MSG / SQUASH_MSG). */
        message?: string;
      };
    }
  | {
      type: "remotes-loaded";
      remotes: { name: string; fetchUrl: string; pushUrl: string }[];
    }
  | {
      type: "compare-commits-loaded";
      hash1: string;
      hash2: string;
      files: FileChange[];
    }
  | {
      type: "compare-branch-commits-loaded";
      branch: string;
      otherBranch: string;
      onlyInBranch: CommitInfo[];
      onlyInOther: CommitInfo[];
    }
  | { type: "merged-branches-loaded"; branches: string[] }
  | { type: "conflict-files-loaded"; files: FileChange[] }
  | {
      type: "file-diff-loaded";
      filePath: string;
      diff: string;
      staged: boolean;
      requestId?: number;
      error?: string;
    }
  // ── Console ──
  | {
      type: "console-output";
      entries: Array<{
        command: string;
        output: string;
        isError: boolean;
        timestamp: number;
      }>;
    }
  // ── Changelist ──
  | { type: "changelists-loaded"; changelists: Changelist[] }
  // ── Interactive Rebase ──
  | { type: "reword-dialog"; hash: string; message: string; author: string }
  | { type: "squash-commits-dialog"; hashes: string[]; message: string }
  | {
      type: "interactive-rebase-loaded";
      entries: RebaseEntry[];
      /** Parent of the selected commit; null when rebasing from the root. */
      onto: string | null;
      fromHash: string;
    }
  | { type: "interactive-rebase-done"; success: boolean; error?: string }
  // ── Push Dialog ──
  | {
      type: "push-preview-loaded";
      remote: string;
      branch: string;
      /** Branch on `remote` the push updates (may differ from the upstream's). */
      remoteBranch: string;
      upstream?: string;
      commits: CommitInfo[];
      /** "Push All up to Here…": push this commit instead of the branch tip. */
      upToHash?: string;
    }
  // ── GPG Config ──
  | {
      type: "gpg-config-loaded";
      signCommits: boolean;
      signingKey: string;
    }
  // ── Submodules ──
  | {
      type: "submodules-loaded";
      submodules: { path: string; hash: string; name: string }[];
      showDialog?: boolean;
    }
  // ── Worktrees ──
  | {
      type: "worktrees-loaded";
      worktrees: WorktreeInfo[];
      showDialog?: boolean;
    }
  // ── Bisect ──
  | { type: "bisect-output"; output: string }
  // ── Saved Filters ──
  | {
      type: "saved-filters-loaded";
      filters: { name: string; filter: LogFilter }[];
    }
  // ── Cherry-pick highlight ──
  | { type: "cherry-picked-loaded"; hashes: string[] }
  // ── Amend specific commit ──
  | {
      type: "recent-commits-loaded";
      /** HEAD first, then the commits that "Amend specific commit" offers. */
      commits: Array<{ hash: string; subject: string; date?: string; message?: string }>;
    }
  // ── Ignored files ──
  | { type: "ignored-files-loaded"; files: string[]; requestId?: number; error?: string }
  // ── Status bar branch sync (ahead/behind) ──
  | {
      type: "branch-sync-loaded";
      branch: string;
      ahead: number;
      behind: number;
      upstream?: string;
    };

// ── Changelist ──

export interface Changelist {
  id: string;
  name: string;
  isDefault: boolean;
  files: string[]; // file paths
}

/** IntelliJ commit options (gear popup): Author and Sign-off commit. */
export interface CommitOptionsPayload {
  author?: string;
  signOff?: boolean;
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

export type WebviewToExtensionMessage = {
  /** Commit panel snapshot identity; other webviews may omit these fields. */
  workspaceRoot?: string;
  repositoryGeneration?: number;
} & (
  | { type: "fetch-log"; filter: LogFilter }
  | { type: "fetch-more-log"; offset: number; filter: LogFilter }
  | { type: "fetch-branches" }
  | { type: "fetch-commit-detail"; hash: string; requestId?: number }
  | { type: "stage-file"; path: string; requestId?: number }
  | { type: "unstage-file"; path: string; requestId?: number }
  | { type: "stage-files"; paths: string[]; requestId?: number }
  | { type: "unstage-files"; paths: string[]; requestId?: number }
  | { type: "stage-all" }
  | { type: "unstage-all" }
  | { type: "commit"; message: string; amend: boolean } & CommitOptionsPayload
  | { type: "commit-and-push"; message: string; amend: boolean } & CommitOptionsPayload
  | { type: "checkout-branch"; name: string }
  | { type: "checkout-and-rebase"; name: string }
  | { type: "create-branch"; name: string; from: string }
  | { type: "delete-branch"; name: string; force: boolean }
  | {
      type: "open-diff";
      hash?: string;
      filePath: string;
      leftFilePath?: string;
      rightFilePath?: string;
      leftRef?: string;
      rightRef?: string;
      title?: string;
    }
  | { type: "copy-to-clipboard"; text: string }
  | { type: "cherry-pick"; hash: string }
  | { type: "cherry-pick-multiple"; hashes: string[] }
  | { type: "drop-commits"; hashes: string[] }
  /** Without `message` the extension validates and answers with "squash-commits-dialog". */
  | { type: "squash-commits"; hashes: string[]; message?: string }
  | { type: "browse-repo-at-revision"; hash: string }
  | { type: "compare-with-local"; hash: string }
  | { type: "revert-commit"; hash: string }
  | { type: "reset-to-commit"; hash: string; mode: "soft" | "mixed" | "hard" }
  | { type: "create-tag"; name: string; hash: string }
  | { type: "refresh" }
  | { type: "fetch-status" }
  | { type: "webview-ready" }
  | { type: "rename-branch"; oldName: string; newName: string }
  | { type: "merge-branch"; name: string }
  | { type: "rebase-onto"; name: string }
  | {
      type: "push-branch";
      name: string;
      remote: string;
      force: boolean;
      setUpstream: boolean;
      upstream?: string;
    }
  | { type: "set-upstream"; branch: string; upstream: string }
  | { type: "update-branch"; name: string; strategy?: "merge" | "rebase" }
  | { type: "compare-with-current"; name: string }
  | { type: "fetch-authors" }
  | { type: "fetch-branches-containing"; hash: string }
  | { type: "show-file-history"; filePath: string }
  | { type: "open-file-readonly"; hash: string; filePath: string }
  | { type: "diff-with-local"; hash: string; filePath: string }
  | { type: "copy-file-path"; path: string; relative: boolean }
  | { type: "ignore-file"; path: string }
  | { type: "shelve-files"; filePaths: string[]; name: string }
  | { type: "unshelve"; id: string }
  | { type: "apply-shelf"; id: string }
  | { type: "delete-shelf"; id: string }
  | { type: "rename-shelf"; id: string; name: string }
  | { type: "fetch-shelves" }
  | { type: "commit-no-verify"; message: string; amend: boolean } & CommitOptionsPayload
  | { type: "commit-and-push-no-verify"; message: string; amend: boolean } & CommitOptionsPayload
  | { type: "new-branch-from-branch"; from: string }
  | { type: "new-branch-from-commit"; from: string }
  | { type: "rename-branch-dialog"; name: string }
  | { type: "new-tag-at-commit"; hash: string }
  | { type: "sort-order"; order: "topo" | "date" }
  | { type: "go-to-hash"; hash: string }
  | { type: "fetch-commit-message-template" }
  // ── New messages for missing IntelliJ features ──
  | { type: "stash-push"; message?: string; filePaths?: string[] }
  | { type: "stash-pop"; index: number; hash?: string }
  | { type: "stash-apply"; index: number; hash?: string }
  | { type: "stash-drop"; index: number; hash?: string }
  | { type: "stash-clear" }
  | { type: "fetch-stash-list" }
  | { type: "uncommit" }
  /** Without `message` the extension validates and answers with "reword-dialog". */
  | { type: "reword-commit"; hash: string; message?: string }
  | { type: "drop-commit"; hash: string }
  | { type: "fixup-commit"; hash: string }
  | { type: "squash-commit"; hash: string }
  | { type: "cherry-pick-continue"; requestId?: number }
  | { type: "cherry-pick-abort"; requestId?: number }
  | { type: "rebase-continue"; requestId?: number }
  | { type: "rebase-abort"; requestId?: number }
  | { type: "rebase-skip"; requestId?: number }
  | { type: "complete-merge"; requestId?: number }
  | { type: "merge-abort"; requestId?: number }
  | { type: "revert-abort"; requestId?: number }
  | { type: "delete-tag"; name: string }
  | { type: "push-tag"; name: string; remote: string }
  | { type: "push-all-tags"; remote: string }
  | {
      type: "create-annotated-tag";
      name: string;
      hash: string;
      message: string;
    }
  | { type: "fetch-remotes" }
  | { type: "add-remote"; name: string; url: string }
  | { type: "remove-remote"; name: string }
  | { type: "rename-remote"; oldName: string; newName: string }
  | { type: "set-remote-url"; name: string; url: string }
  | { type: "fetch-operation-state" }
  | { type: "compare-two-commits"; hash1: string; hash2: string }
  | { type: "accept-theirs"; path: string }
  | { type: "accept-yours"; path: string }
  | { type: "fetch-conflict-files" }
  | { type: "cleanup-merged-branches" }
  | { type: "push-up-to-commit"; hash: string }
  | {
      type: "create-patch";
      filePaths?: string[];
      staged?: boolean;
      output?: "file" | "clipboard";
    }
  | { type: "create-patch-from-commit"; hash: string }
  | { type: "open-in-browser"; filePath?: string; hash?: string }
  | { type: "copy-web-link"; filePath?: string; hash?: string }
  | { type: "open-exclude-file" }
  | {
      type: "show-block-history";
      filePath: string;
      startLine: number;
      endLine: number;
    }
  | { type: "delete-remote-branch"; name: string; remote: string }
  | { type: "webview-focus"; focused: boolean }
  // ── Hunk-level staging ──
  | { type: "get-file-diff"; path: string; staged: boolean; requestId?: number }
  | { type: "stage-hunk"; path: string; patch: string; requestId?: number }
  | { type: "unstage-hunk"; path: string; patch: string; requestId?: number }
  // ── Line-level staging ──
  | { type: "stage-lines"; filePath: string; lineRefs: string[]; requestId?: number; expectedDiff?: string }
  | { type: "unstage-lines"; filePath: string; lineRefs: string[]; requestId?: number; expectedDiff?: string }
  // ── Changelist ──
  | { type: "fetch-changelists" }
  | { type: "create-changelist"; name: string }
  | { type: "remove-changelist"; id: string }
  | { type: "rename-changelist"; id: string; name: string }
  | { type: "move-to-changelist"; filePath: string; changelistId: string }
  | { type: "set-default-changelist"; id: string }
  // ── Console ──
  | { type: "fetch-console-log" }
  // ── Interactive Rebase ──
  /** IntelliJ "Interactively Rebase from Here…": `hash` is the oldest commit to edit. */
  | { type: "fetch-interactive-rebase"; hash: string }
  | {
      type: "execute-interactive-rebase";
      onto: string | null;
      entries: Array<{ action: string; hash: string; message?: string; overrideMessage?: boolean }>;
    }
  // ── Push Dialog ──
  | {
      type: "fetch-push-preview";
      remote: string;
      branch: string;
      upstream?: string;
      upToHash?: string;
    }
  | {
      type: "execute-push";
      remote: string;
      branch: string;
      force: boolean;
      setUpstream: boolean;
      upstream?: string;
      upToHash?: string;
    }
  // ── Compare branches ──
  | { type: "compare-branches"; from: string; to: string }
  // ── Merge with strategy ──
  | {
      type: "merge-branch-with-strategy";
      name: string;
      strategy: "default" | "no-ff" | "squash" | "ff-only";
      message?: string;
      noCommit?: boolean;
      noVerify?: boolean;
      allowUnrelatedHistories?: boolean;
    }
  // ── Pull with options ──
  | {
      type: "pull-with-options";
      remote?: string;
      branch?: string;
      strategy?: "merge" | "rebase" | "ff-only";
    }
  // ── Reset with mode selection ──
  | {
      type: "reset-to-commit-with-mode";
      hash: string;
      mode: "soft" | "mixed" | "hard" | "keep";
    }
  // ── GPG ──
  | {
      type: "commit-signed";
      message: string;
      amend: boolean;
      noVerify: boolean;
    } & CommitOptionsPayload
  | { type: "fetch-gpg-config" }
  | { type: "set-gpg-sign-commits"; enabled: boolean }
  | { type: "set-gpg-signing-key"; key: string }
  // ── Clone ──
  | {
      type: "clone-repo";
      url: string;
      directory: string;
      shallow?: boolean;
      branch?: string;
    }
  // ── Bisect ──
  | { type: "bisect-start"; bad?: string; good?: string }
  | { type: "bisect-bad"; ref?: string }
  | { type: "bisect-good"; ref?: string }
  | { type: "bisect-reset" }
  | { type: "bisect-log" }
  // ── Submodule ──
  | { type: "fetch-submodules" }
  | { type: "submodule-add"; url: string; path?: string }
  | { type: "submodule-update"; init?: boolean }
  | { type: "submodule-sync" }
  // ── Worktree ──
  | { type: "fetch-worktrees" }
  | { type: "worktree-add"; path: string; branch: string }
  | { type: "worktree-remove"; path: string }
  // ── Patch Import ──
  | { type: "apply-patch-file"; filePath: string }
  // ── Log filter persistence ──
  | { type: "save-log-filter"; name: string; filter: LogFilter }
  | { type: "fetch-saved-filters" }
  | { type: "delete-saved-filter"; name: string }
  // ── Quick toolbar actions ──
  | { type: "quick-fetch" }
  | { type: "quick-pull" }
  | { type: "quick-push" }
  // ── Status bar branch sync (ahead/behind) ──
  | { type: "fetch-branch-sync" }
  // ── Cherry-pick highlight ──
  | { type: "fetch-cherry-picked"; compareBranch: string }
  // ── Extract files from commit ──
  | { type: "extract-changes-from-commit"; hash: string; filePaths: string[] }
  // ── Amend specific commit ──
  | { type: "fetch-recent-commits" }
  | { type: "commit-amend-specific"; targetHash: string; message?: string }
  // ── Ignored files ──
  | { type: "fetch-ignored-files"; requestId?: number }
  // ── Rollback dialog ──
  /** IntelliJ staging Rollback: discard unstaged changes (`git checkout -- paths`). */
  | { type: "rollback-unstaged"; paths: string[] }
  /** Open the 3-way merge for a conflicted file. */
  | { type: "merge-conflict"; path: string }
  | { type: "stage-without-content"; paths: string[] }
  /** IntelliJ "Stash Files" / "Stash Silently" (no paths = everything). */
  | { type: "stash-files"; paths?: string[] }
  | { type: "delete-files"; paths: string[] }
  // ── Context menu actions ──
  | { type: "open-file-in-editor"; path: string }
  | { type: "commit-single-file"; path: string; message: string }
  // ── Dialog-first actions (backend prompts via showInputBox/showWarningMessage) ──
  | { type: "commit-file-dialog"; path: string }
  | { type: "new-changelist-dialog" }
  | { type: "edit-changelist-dialog"; id: string }
  | { type: "delete-changelist-dialog"; id: string }
  | { type: "shelve-file-dialog"; filePaths: string[] }
  | { type: "stash-file-dialog"; filePaths: string[] }
  | { type: "stash-all-dialog" }
  | { type: "rename-shelf-dialog"; id: string }
  | { type: "delete-shelf-dialog"; id: string }
  | { type: "reveal-file"; path: string }
  | { type: "close-panel" }
  // ── Git log dialog actions ──
  | { type: "go-to-hash-dialog" }
  | { type: "save-filter-dialog"; filter: LogFilter }
  | { type: "create-branch-dialog" }
);
