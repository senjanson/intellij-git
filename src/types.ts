import { StashEntry as GitStashEntry } from "./git/GitService";

// ── Commit & Log ──

export interface CommitInfo {
  hash: string;
  /** File history: the file's path in this commit (it may have been renamed since). */
  historyPath?: string;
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
  // Graph row set by GraphBuilder
  graphRow?: GraphRow;
  graphLane?: number;
  graphColor?: number;
  // GPG signature status
  signatureStatus?: "good" | "bad" | "unknown" | "none";
  signatureKey?: string;
  /** Present for Git Log table/details records (LOG_FORMAT_WITH_COMMITTER). */
  committerName?: string;
  committerEmail?: string;
}

export interface RefTag {
  name: string;
  type: "head" | "local" | "remote" | "tag";
  remote?: string; // e.g. "origin"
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
}

export interface GraphRow {
  node: number;
  color: number;
  /** Number of element positions the row draws (graph column width). */
  width: number;
  lines: GraphLine[];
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
  /** Unmerged files: "both modified", "deleted by them", … (GitConflictsUtil.getConflictType). */
  conflictType?: string;
}

// ── Blame ──

export interface BlameInfo {
  hash: string;
  shortHash: string;
  authorName: string;
  /** Without the angle brackets of `author-mail`; empty when unknown. */
  authorEmail?: string;
  authorDate: string;
  authorTimestamp: number;
  committerTimestamp?: number;
  summary: string;
  /** 1-based line in the annotated content. */
  lineNumber: number;
  /** 1-based line in `hash`'s version of the file (porcelain "orig line"). */
  originalLineNumber?: number;
  /** Repository-relative path of the file in `hash` (differs after renames). */
  filename?: string;
  /** Parent revision that last touched the line before `hash` ("previous"). */
  previousHash?: string;
  previousFilename?: string;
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
  /** Git Log multi-selection: the changes of each selected commit (merged in the webview). */
  | { type: "commits-changes-loaded"; requestId: number; changes: { hash: string; files: FileChange[] }[] }
  | { type: "commits-changes-error"; requestId: number; message: string }
  /** Configured Git user for the log's "me" filter and My Commits highlighter. */
  | { type: "log-current-user"; name: string; email: string }
  /** StructureFilterPopupComponent "Select in Tree…": repository-relative paths. */
  | { type: "log-filter-paths-picked"; paths: string[] }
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
  /** Git.Pull ("Pull…") opens the Pull dialog of the log view. */
  | { type: "show-pull-dialog" }
  /** "Show VCS Console Tab" / "Show details in console". */
  | { type: "show-console-tab" }
  | { type: "commit-message-template"; template: string }
  | { type: "stash-list-loaded"; entries: GitStashEntry[] }
  | {
      type: "operation-state";
      state: {
        type: "none" | "merge" | "rebase" | "cherry-pick" | "revert";
        detail?: string;
        /** Git's prepared commit message (MERGE_MSG / SQUASH_MSG). */
        message?: string;
        /** The branch the operation runs on (IntelliJ "Rebasing {0}", "Merging {0}"). */
        branch?: string;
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
      /** More commits exist than the pane shows. */
      truncatedBranch?: boolean;
      truncatedOther?: boolean;
      /** The pane Paths filters these lists were loaded with. */
      topPath?: string;
      bottomPath?: string;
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
      /** GitRebaseDialog "--update-refs": echoed by execute-interactive-rebase. */
      updateRefs?: boolean;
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
      /** GitSharedSettings protected branch patterns: Force Push is prohibited there. */
      protectedBranches?: string[];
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
      requestId?: number;
      /** The list could not be read: keep the current one. */
      failed?: boolean;
      /** HEAD first, then the commits that "Amend specific commit" offers. */
      commits: Array<{ hash: string; subject: string; date?: string; message?: string; author?: string }>;
      /** `user.name <user.email>`: an amended commit by this person leaves Author empty. */
      currentUser?: string;
    }
  // ── Commit panel: amended commit node and commit options ──
  | { type: "amend-commit-loaded"; hash: string; files: FileChange[]; error?: string }
  | { type: "commit-options-info"; hasCommitHooks: boolean; currentUser: string }
  // ── Ignored files ──
  | { type: "ignored-files-loaded"; files: string[]; requestId?: number; error?: string }
  // ── Status bar branch sync (ahead/behind) ──
  | {
      type: "branch-sync-loaded";
      branch: string;
      ahead: number;
      behind: number;
      upstream?: string;
    }
  // ── Branches pane (IntelliJ Branches dashboard) ──
  /** GitBranchManager favorites, including the predefined master/main ones. */
  | { type: "branch-favorites-loaded"; favorites: BranchFavorites }
  /** Linked worktrees, for "Open Worktree…" on a branch checked out elsewhere. */
  | { type: "branch-worktrees-loaded"; worktrees: WorktreeInfo[]; workspaceRoot: string }
  /** Compare pane reloaded with a Paths filter. */
  | {
      type: "compare-pane-commits-loaded";
      pane: "top" | "bottom";
      path: string;
      commits: CommitInfo[];
      truncated?: boolean;
      requestId?: number;
    }
  /** A pane Paths filter request failed; the pane keeps its shown path. */
  | { type: "compare-pane-commits-failed"; pane: "top" | "bottom"; requestId?: number; message: string }
  /** Show Diff with Working Tree tab (GitShowDiffWithBranchPanel). */
  | {
      type: "branch-diff-loaded";
      branch: string;
      current: string;
      files: FileChange[];
      error?: string;
    }
  // ── IntelliJ Git dialogs opened from commands (domain D) ──
  | { type: "show-git-dialog"; dialog: GitDialogRequest }
  /** Git.ResolveConflicts: open the Commit panel's Conflicts dialog. */
  | { type: "show-conflicts-dialog" }
  /** MultipleFileMergeDialog description, columns and per-file side statuses. */
  | { type: "conflict-context-loaded"; context: MergeConflictContext; statuses: ConflictSideStatus[] }
  /** GitReferenceValidator result for a "Validate" button. */
  | { type: "revision-validated"; requestId: number; ok: boolean; text: string };

/** Dialogs the Git Log webview shows for commands and menus (IntelliJ git4idea dialogs). */
export type GitDialogRequest =
  | { kind: "new-tag" }
  | { kind: "reset-head" }
  /** GitNewBranchDialog; `from` is a ref or commit hash, HEAD when omitted. */
  | { kind: "new-branch"; from?: string }
  | { kind: "merge"; branch?: string }
  | { kind: "pull" }
  | { kind: "rebase"; upstream?: string }
  /** GitStashDialog. */
  | { kind: "stash" }
  /** GitUnstashAsDialog for one stash. */
  | { kind: "unstash"; index: number; hash?: string };

/** GitPullOption flags. */
export type GitPullOptionFlag = "--rebase" | "--ff-only" | "--no-ff" | "--squash" | "--no-commit" | "--no-verify";

/** GitRebaseOption flags (SWITCH_BRANCH and ONTO carry their own fields). */
export type GitRebaseOptionFlag =
  | "--rebase-merges"
  | "--keep-empty"
  | "--root"
  | "--interactive"
  | "--update-refs"
  | "--autosquash";

/** Favorite ref names per IntelliJ ref type (GitBranchType.LOCAL/REMOTE, GitTagType). */
export interface BranchFavorites {
  local: string[];
  remote: string[];
  tag: string[];
}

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
  /** IntelliJ "Commit All": stage the tracked changes before committing. */
  commitAll?: boolean;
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

// ── Merge conflicts (IntelliJ GitDefaultMergeDialogCustomizer / GitMergeProvider) ──

export interface MergeConflictContext {
  /** During a rebase "Yours" is the replayed commit (Git's stage 3). */
  reversed: boolean;
  /** Conflicts dialog description, e.g. "Merging branch main into branch feature". */
  description: string;
  /** 3-way merge pane titles. */
  yoursTitle: string;
  theirsTitle: string;
  /** Conflicts dialog column headers, e.g. "Yours (feature)". */
  yoursColumn: string;
  theirsColumn: string;
}

export interface ConflictSideStatus {
  path: string;
  yours: "Modified" | "Deleted";
  theirs: "Modified" | "Deleted";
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
      /** Diff.ShowStandaloneDiff: open in a separate editor group. */
      beside?: boolean;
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
  | { type: "diff-with-local"; hash: string; filePath: string; /** Local path when the file was renamed since. */ localPath?: string }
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
  /** Staged ↔ Local diff "Revert": discard one unstaged hunk from the working tree. */
  | { type: "rollback-hunk"; path: string; patch: string; requestId?: number }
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
      updateRefs?: boolean;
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
      /** GitPushTargetPanel: the edited target branch on `remote`. */
      targetBranch?: string;
      /** GitPushOptionsPanel "Push tags": All (--tags) or Current Branch (--follow-tags). */
      tags?: "--tags" | "--follow-tags";
      /** GitPushOptionsPanel "Run Git hooks" unchecked. */
      noVerify?: boolean;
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
      /** GitPullDialog "Modify options"; replaces `strategy` when present. */
      options?: GitPullOptionFlag[];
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
  | {
      type: "extract-changes-from-commit";
      hash: string;
      filePaths: string[];
      /** File history Get: the current path that receives filePaths[0] of a renamed file. */
      targetPath?: string;
    }
  // ── Amend specific commit ──
  | { type: "fetch-recent-commits"; /** Echoed by recent-commits-loaded. */ requestId?: number }
  | { type: "commit-amend-specific"; targetHash: string; message?: string }
  // ── Ignored files ──
  | { type: "fetch-ignored-files"; requestId?: number }
  // ── Commit panel: amended commit node and commit options ──
  | { type: "fetch-amend-commit"; hash: string }
  | { type: "fetch-commit-options-info" }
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
  // ── IntelliJ Git dialogs (domain D) ──
  /** GitReferenceValidator ("Validate" in the Tag and Reset Head dialogs). */
  | { type: "validate-revision"; requestId: number; revision: string }
  | { type: "fetch-conflict-context" }
  /** Git.ResolveConflicts from the Git Log operation banner. */
  | { type: "resolve-conflicts" }
  /** GitStashDialog: Keep index / Include untracked. */
  | { type: "stash-with-options"; message?: string; keepIndex: boolean; includeUntracked: boolean }
  /** GitUnstashAsDialog: Pop stash / Reinstate index / As new branch. */
  | { type: "unstash-with-options"; index: number; hash?: string; pop: boolean; keepIndex: boolean; branch?: string }
  /** GitTagDialog: an annotated tag when `message` is not empty. */
  | { type: "create-tag-with-options"; name: string; commit?: string; message?: string; force: boolean }
  /** GitNewBranchDialog options. */
  | {
      type: "create-branch-with-options";
      name: string;
      from?: string;
      checkout: boolean;
      overwrite: boolean;
      track: boolean;
    }
  /** GitResetDialog (Reset HEAD…). */
  | { type: "reset-head-with-mode"; revision: string; mode: "mixed" | "soft" | "hard" }
  /** GitRebaseDialog: git rebase [options] [--onto newBase] [upstream] [branch]. */
  | {
      type: "rebase-with-options";
      upstream?: string;
      onto?: string;
      branch?: string;
      options: GitRebaseOptionFlag[];
    }
  /** GitCheckoutFromInputAction: detached checkout of a reference. */
  | { type: "checkout-revision"; reference: string }
  // ── Git Log commit table (IntelliJ Vcs.Log.ContextMenu, multi-selection) ──
  /** GitRevertAction with several commits; hashes newest first. */
  | { type: "revert-commits"; hashes: string[] }
  /** CreatePatchFromChangesAction for several commits; hashes oldest first. */
  | { type: "create-patch-from-commits"; hashes: string[] }
  /** VcsLogCommitSelectionListenerForDiff: changes of every selected commit. */
  | { type: "fetch-commits-changes"; hashes: string[]; requestId: number }
  /** Empty log "Commit local changes" link: focus the Commit tool window. */
  | { type: "open-commit-tool-window" }
  /** Paths filter "Select in Tree…": pick files/folders inside the repository. */
  | { type: "pick-log-filter-paths" }
  // ── Branches pane (IntelliJ Branches dashboard / Git.Branch actions) ──
  | { type: "toggle-branch-favorite"; refType: keyof BranchFavorites; name: string }
  /** GitCheckoutWithUpdateAction: checkout, then update from the tracked branch. */
  | { type: "checkout-and-update"; name: string }
  | { type: "fetch-branch-worktrees" }
  | { type: "open-worktree"; path: string }
  /** GitCreateWorkingTreeAction from a branch or tag. */
  | { type: "new-worktree-from-ref"; ref: string }
  /** GitShowDiffWithRefAction: opens the "Changes Between X and Current Working Tree" tab. */
  | { type: "show-diff-with-working-tree"; ref: string }
  /** Branch diff tab: swap sides / reload. */
  | { type: "fetch-branch-diff" }
  /** CompareBranchesDiffPanel "Get from Branch". */
  | { type: "get-from-branch"; filePaths: string[] }
  /** Compare pane Paths filter (`git log range -- path`). */
  | {
      type: "compare-pane-path-filter";
      pane: "top" | "bottom";
      path: string;
      /** Per-pane request number, echoed by the answer or the failure. */
      requestId?: number;
    }
  /** Multi-selection delete in the Branches pane (DeleteBranchAction). */
  | { type: "delete-refs"; localBranches: string[]; remoteBranches: string[]; tags: string[] }
  /** Multi-selection Update Selected (UpdateSelectedBranchAction). */
  | { type: "update-branches"; names: string[] }
  /** Branches pane: compare two selected branches (ShowArbitraryBranchesDiffAction). */
  | { type: "compare-two-branches"; branch: string; otherBranch: string }
  /** Branches pane: diff between two branch heads (ShowArbitraryBranchesFileDiffAction). */
  | { type: "show-branches-files-diff"; branch: string; otherBranch: string }
);
