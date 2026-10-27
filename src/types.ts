import { StashEntry as GitStashEntry, StashChangeGroup } from "./git/GitService";

// ── Commit & Log ──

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
  /** GitWorkingTree.isCurrent: the worktree this window shows. */
  current?: boolean;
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
  /** ShelvedChangeList.isRecycled: unshelved with "Remove successfully applied files" ("Already Unshelved"). */
  recycled?: boolean;
  /** ShelvedChangeList.isDeleted: under "Recently Deleted" until restored or deleted again. */
  deleted?: boolean;
}

/** A file of the Apply Patch / Unshelve dialog (AbstractFilePatchInProgress.PatchChange). */
export interface PatchDialogFile {
  path: string;
  oldPath?: string;
  status: FileStatus;
  /** Its base was found ("missing base" otherwise); invalid files cannot be included. */
  valid: boolean;
  /** Apply Patch: its paths were changed (patch.apply.stripped.description " stripped N", or the mapped base). */
  description?: string;
}

export type ShelfPatchEntry =
  | {
      kind: "patch";
      content: string;
      /** "base64" for a patch whose bytes are not UTF-8 (a Latin-1 file); text ("utf-8", the default) otherwise. */
      encoding?: "utf-8" | "base64";
    }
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
  /** VcsLogRootFilter: the visible Git roots of a log of several; all when omitted. */
  roots?: string[];
}

// ── Webview Messages ──

export type ExtensionToWebviewMessage =
  | { type: "commit-repository-changed"; workspaceRoot: string; generation: number }
  | { type: "git-log-repository-changed"; workspaceRoot: string; generation: number }
  /** Show the log with this filter (GitUpdateSession "View Commits"). */
  | { type: "apply-log-filter"; filter: LogFilter }
  /** VcsLogDirectoryHistoryProvider: a Log tab filtered to a folder, on HEAD, with "Show Only Affected Changes". */
  | { type: "open-log-tab"; filter: LogFilter; showOnlyAffectedChanges?: boolean }
  /** GitUpdateInfoAsLog: the "Update Info: <date>" Log tab of the updated ranges; selected by View Commits. */
  | { type: "open-update-info-tab"; filter: LogFilter; title: string; select: boolean }
  /** VcsLogColorManager: the roots of a log of several (none for one repository). */
  | { type: "log-roots"; roots: LogRootInfo[] }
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
      /** A log of several roots: the refs of every root (the branches pane's "Group by Repository"). */
      repositories?: Array<{ root: string; branches: BranchInfo[]; tags: TagInfo[]; current: string }>;
    }
  | {
      type: "commit-detail-loaded";
      commit: CommitInfo;
      files: FileChange[];
      requestId?: number;
      /** A log of several roots: the commit's repository (the request named it, or the one repository that has it). */
      root?: string;
      /** A merge commit: `files` are the merged conflicts; these are the changes to each parent. */
      changesToParents?: Array<{ parent: string; subject: string; files: FileChange[] }>;
    }
  | { type: "commit-detail-error"; hash: string; requestId?: number; message: string; /** As in commit-detail-loaded. */ root?: string }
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
      /** Several Git roots: file paths start with `CommitRootInfo.path` (RepositoryChangesGroupingPolicy). */
      roots?: CommitRootInfo[];
      /**
       * Workspace folders below the panel's directory (path prefixes): files outside them are
       * shown apart, like IntelliJ's non-project files.
       */
      scopes?: string[];
    }
  | {
      type: "commit-success";
      hash?: string;
      preserveDraft?: boolean;
      /** Set only when the commit finished after the panel switched repositories. */
      generation?: number;
    }
  | { type: "commit-error"; error: string }
  /** NonModalCommitWorkflowHandler.reportCommitCheckFailure: the commit stopped on these problems. */
  | { type: "commit-checks-failed"; problems: Array<{ text: string; detailsLink?: string; detailsUrl?: string }> }
  /** ChangesViewCommitPanel.activate: the Commit view takes the focus in the message (CheckinProject). */
  | { type: "focus-commit-message" }
  /** RollbackAction without a selection: RollbackChangesDialog with every change. */
  | { type: "show-rollback-dialog" }
  /** VcsConfiguration recent commit messages, changed by another commit dialog. */
  | { type: "message-history"; history: string[] }
  /** CheckinFiles ("Commit File…", changelists mode): only these files are included, the message focused. */
  | { type: "include-only-in-commit"; paths: string[] }
  | { type: "loading"; loading: boolean }
  | { type: "error"; message: string }
  | { type: "config-updated"; config: Record<string, unknown> }
  | { type: "authors-loaded"; authors: string[] }
  /** `root`: the commit's repository in a log of several roots (the branches of that repository). */
  | { type: "branches-containing-loaded"; hash: string; branches: string[]; root?: string }
  | { type: "shelves-loaded"; shelves: ShelfEntry[] }
  /** ApplyPatchDifferentiatedDialog (Apply Patch… / Apply Patch from Clipboard…); `patchPath` shows the "Patch file name" field. */
  | { type: "apply-patch-dialog"; title: string; patchPath?: string; files: PatchDialogFile[]; error?: string }
  /** CreatePatchCommitExecutor for local changes: the Patch File Settings dialog with its defaults. */
  | { type: "local-patch-settings"; filePaths: string[]; staged?: boolean; mixed?: boolean; file: string; basePath: string; toClipboard: boolean; /** Patch of shelved changes. */ shelfId?: string; /** Files with lines in several changelists: the changelists whose lines it acts on (ChangeListChange). */ changelists?: Record<string, string[]> }
  /** ShelveChanges.UnshelveWithDialog of a shelf, with some files preselected. */
  | { type: "show-unshelve-dialog"; id: string; filePaths?: string[] }
  | {
      type: "file-history-mode";
      filePath: string;
      commits: CommitInfo[];
      historyFilePath?: string;
      blockRange?: { startLine: number; endLine: number };
      /** History Up to Here: the revision the history starts from (tab "History: a.txt (hash)"). */
      revision?: string;
      /** FileHistoryFilterUi branch filter; empty = all branches. */
      branches?: string[];
      /** A log of several roots: the file's repository (the rows carry it too). */
      root?: string;
    }
  /** `root`: the commit's repository in a log of several roots (one hash can be a commit of several). */
  | { type: "select-commit"; hash: string; root?: string }
  /** Git.Pull ("Pull…") opens the Pull dialog of the log view. */
  | { type: "show-pull-dialog" }
  /** "Show VCS Console Tab" / "Show details in console". */
  | { type: "show-console-tab" }
  /** Git Log view "⋯" menu (intellijGit.log.* commands), run by the Log webview. */
  | { type: "log-menu-action"; action: GitLogMenuAction }
  /** intellijGit.dateFormat for the log's dates (DateTimeFormatManager). */
  | { type: "log-date-format"; format: GitLogDateFormat }
  /** `replace`: ChangesViewCommitWorkflowHandler.setCommitMessage (Undo Commit, Fixup…) overwrites the message. */
  | { type: "commit-message-template"; template: string; replace?: boolean }
  /** `root`: the stash's repository (CommitRootInfo.path) when the project has several roots. */
  | { type: "stash-list-loaded"; entries: Array<GitStashEntry & { root?: string }> }
  /** Stash tab: the files of the selected stash (SavedPatchesChangesBrowser). */
  | { type: "stash-changes-loaded"; hash: string; requestId: number; groups: StashChangeGroup[]; error?: string }
  /** GitStashDialog / GitUnstashAsDialog: "Current Branch:" and the Git root. */
  | { type: "stash-dialog-info"; requestId: number; branch: string; root: string }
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
      /** A log of several roots: the commits' repository ("__working__" is its working tree). */
      root?: string;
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
      /** The current branch: a pane of commits it already has offers no Cherry-Pick (VcsCherryPickAction). */
      currentBranch?: string;
      /** Several repositories: their roots, sorted (the root colors). */
      roots?: string[];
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
      /** VcsConsoleTabService: the project's console, every root (VcsConsoleEntry). */
      entries: Array<{
        id: number;
        root: string;
        command: string;
        lines: Array<{ text: string; error: boolean }>;
        isError: boolean;
        timestamp: number;
      }>;
    }
  // ── Changelist ──
  | { type: "changelists-loaded"; changelists: Changelist[] }
  /**
   * ChangeListManagerState.Frozen: an operation (Git Update, a checkout, a rebase…) freezes the
   * local changes; the changelists show `reason` ("Local changes are not available until Git
   * Update is finished") until it ends (no reason).
   */
  | { type: "changes-frozen"; reason?: string }
  /** Git.Stage.Enable / Git.Stage.Disable: the Commit view shows changelists instead of the staging area. */
  | { type: "local-changes-mode"; changelists: boolean }
  /** The active editor's file for Select Opened File (path relative to the root). */
  | { type: "select-file-in-tree"; path: string }
  /** Vcs.MoveChangedLinesToChangelist: ChangeListChooser "Move Lines to Another Changelist" for ranges of a file. */
  | { type: "show-move-lines-dialog"; filePath: string; ranges: Array<{ vcs: string; current: string; vcsLine1?: number; occurrence?: number; base?: string }>; affected: string[]; sameFile: string[] }
  /**
   * Commit view settings: Show on Double-Click (Diff / Source), Preview Diff of the Commit and
   * Stash tabs (shown while the view is horizontal), and the commit message inspections that
   * Reformat Commit Message applies.
   */
  | {
      type: "commit-view-settings";
      showDiffOnDoubleClick: boolean;
      previewDiff: boolean;
      stashPreviewDiff: boolean;
      messageInspections: { subjectBodySeparation: boolean; bodyLimit: boolean; bodyRightMargin: number };
    }
  // ── Interactive Rebase ──
  /** `root` (a log of several roots): the repository the dialog is for; its answers name it (repositoryRoot). */
  | { type: "reword-dialog"; hash: string; message: string; author: string; root?: string }
  | { type: "squash-commits-dialog"; hashes: string[]; message: string; root?: string }
  | {
      type: "interactive-rebase-loaded";
      entries: RebaseEntry[];
      /** Parent of the selected commit; null when rebasing from the root. */
      onto: string | null;
      fromHash: string;
      /** GitRebaseDialog "--update-refs": echoed by execute-interactive-rebase. */
      updateRefs?: boolean;
      /** A log of several roots: the repository rebased (execute-interactive-rebase names it). */
      root?: string;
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
      /** The repository has no remotes: GitPushTargetPanel shows "Define remote". */
      noRemote?: boolean;
      /** Repository.isFresh: GitPushTargetPanel shows "Empty repository" and nothing can be pushed. */
      emptyRepository?: boolean;
      /** GitPushSource.DetachedHead: `branch` is the short hash of `upToHash`. */
      detached?: boolean;
      /** GitPushSupport.isPrePushHookAvailable: "Run Git hooks" is shown only then. */
      prePushHook?: boolean;
      /** A log of several roots: the repository pushed (the dialog's messages name it). */
      root?: string;
    }
  /** VcsPushDialog of a project with several repositories. */
  | {
      type: "project-push-preview-loaded";
      repositories: PushRepositoryPreview[];
      protectedBranches: string[];
      prePushHook?: boolean;
    }
  /** The tab actions dropdown: Show History for <file> when an editor shows a file. */
  | { type: "log-tab-actions"; historyFile?: string }
  // ── GPG Config ──
  | {
      type: "gpg-config-loaded";
      signCommits: boolean;
      signingKey: string;
      /** The secret keys that can sign, or why they could not be read (GitGpgConfigDialog). */
      keys?: Array<{ id: string; description?: string }>;
      keysError?: string;
    }
  // ── Submodules ──
  | {
      type: "submodules-loaded";
      submodules: { path: string; hash: string; name: string }[];
      showDialog?: boolean;
    }
  /** CloneDvcsDialog: the folder picked for Directory. */
  | { type: "clone-directory-picked"; path: string }
  // ── Worktrees ──
  | {
      type: "worktrees-loaded";
      worktrees: WorktreeInfo[];
      showDialog?: boolean;
    }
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
  /** Git.Stage.ToggleCommitAll chosen in the view's options menu. */
  | { type: "set-commit-all"; enabled: boolean }
  /** Vcs.Show.Shelf / Git.Show.Stash. */
  /** `root`: GitStashUIHandler.showStashes(root) selects the first stash of that repository (null: the first one). */
  | { type: "select-toolwindow-tab"; tab: "shelf" | "stash"; root?: string | null }
  /** Git.Commit.And.Push.Executor (⌥⌘K): run the view's "Commit and Push…". */
  | { type: "run-commit-and-push" }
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
  /** Git.Show.My.Branches: the branches whose exclusive commits are all mine. */
  | { type: "my-branches-loaded"; branches: string[] }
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
      /** GitVcsSettings.shouldSwapSidesInCompareBranches. */
      swapSides?: boolean;
      /** The repository root's name: the module node of the changes. */
      repositoryName?: string;
    }
  // ── IntelliJ Git dialogs opened from commands (domain D) ──
  /** `root` (a log of several roots): the repository the dialog is for; its answers name it (repositoryRoot). */
  | { type: "show-git-dialog"; dialog: GitDialogRequest; root?: string }
  /** Git.ResolveConflicts: open the Commit panel's Conflicts dialog. */
  /** MultipleFileMergeDialog description, columns and per-file side statuses. */
  /** GitReferenceValidator result for a "Validate" button. */
  | { type: "revision-validated"; requestId: number; ok: boolean; text: string }
  // ── Git Log commit and changes actions ──
  /**
   * What the commit menu needs beyond the log: protected branch patterns
   * (GitCommitEditingActionBase), a recognized web hosting remote
   * (Git.Hosting.Open.In.Browser.Group) and local changes (GitAutoSquashCommitAction).
   */
  | { type: "log-actions-context"; protectedBranches: string[]; webHosting: boolean; hasLocalChanges: boolean }
  /** CreatePatchCommitExecutor: the Patch File Settings dialog with its defaults. */
  | {
      type: "patch-settings-dialog";
      hashes: string[];
      filePaths?: string[];
      file: string;
      basePath: string;
      toClipboard: boolean;
      /** A log of several roots: the commits' repository (create-patch-with-options names it). */
      root?: string;
    }
  /** A path chosen with the Patch File Settings browse buttons. */
  | { type: "patch-path-picked"; kind: "file" | "base"; path: string }
  /** GitExtractSelectedChangesAction: "New Commit Message" for the extracted changes. */
  | { type: "extract-changes-dialog"; hash: string; shortHash: string; author: string; message: string; filePaths: string[]; /** The commit's repository with several roots. */ root?: string }
  /** GitDropLogAction.askForConfirmation, with "Don't ask again". */
  | { type: "drop-confirm-dialog"; count: number; branch?: string }
  /** GitAutoSquashCommitAction: the "Commit Changes" dialog with "fixup!/squash! <subject>". */
  | {
      type: "autosquash-commit-dialog";
      hash: string;
      message: string;
      changes: FileChange[];
      canRebase: boolean;
      repositoryName: string;
      /** The "Commit Checks" group with Run Git hooks (GitSkipHooksConfigurationPanel). */
      hasCommitHooks?: boolean;
      /** Sign-off commit tooltip. */
      currentUser?: string;
      /** VcsConfiguration recent commit messages (Commit Message History), newest first. */
      messageHistory?: string[];
      /** A log of several roots: the repository committed to (the dialog's messages name it). */
      root?: string;
    }
  /** The Commit Changes dialog's changes again: its Refresh, or after its Rollback…. */
  | { type: "autosquash-changes"; changes: FileChange[] }
  /** The Commit Changes dialog's Diff: HEAD ↔ the local file of one change. */
  | {
      type: "autosquash-diff";
      requestId: number;
      left?: SelectionHistoryDiffSide;
      right?: SelectionHistoryDiffSide;
      fragments?: SelectionHistoryDiffFragment[];
      /** The HEAD side's path, shown gray after the revision (DiffEditorTitleDetails). */
      leftPath?: string;
      message?: string;
    }
  /** GitInteractiveRebaseDialog: the changes and details of the selected commit. */
  | { type: "rebase-commit-changes-loaded"; hash: string; commit: CommitInfo; files: FileChange[] }
  /** VcsSelectionHistoryDialog: the revisions (0 = Local Changes), the "Changes only" ones and the loading status. */
  | {
      type: "selection-history-state";
      revisions: SelectionHistoryRevision[];
      changed: number[];
      changesOnly: boolean;
      loadedBlocks: number;
      loading: boolean;
      loadingRevision?: string;
      error?: string;
    }
  /** VcsSelectionHistoryDialog.updateDiff: the block of two revisions, or a message (loading / cannot load). */
  | {
      type: "selection-history-diff";
      requestId: number;
      left?: SelectionHistoryDiffSide;
      right?: SelectionHistoryDiffSide;
      fragments?: SelectionHistoryDiffFragment[];
      message?: string;
    };

/** A row of History for Selection; `hash` is empty for the local revision. */
export interface SelectionHistoryRevision {
  hash: string;
  authorName: string;
  timestamp: number;
  message: string;
}

/** One side of the History for Selection diff: the block's lines from line `start` (0-based). */
export interface SelectionHistoryDiffSide {
  title: string | null;
  lines: string[];
  start: number;
}

export interface SelectionHistoryDiffFragment {
  startLine1: number;
  endLine1: number;
  startLine2: number;
  endLine2: number;
  inner?: Array<{ start1: number; end1: number; start2: number; end2: number }>;
}

/** Git Log view "⋯" menu actions the Log webview runs (its former More Actions popup). */
export type GitLogMenuAction =
  | "manageRemotes"
  | "newBranch"
  | "saveFilter"
  | "loadFilter"
  | "clearFilters"
  | "stashes"
  | "worktrees"
  | "submodules"
  | "gpgSigning";

/** intellijGit.dateFormat: pretty ("Today 5:20 PM"), the locale's date and time, or ISO-like. */
export type GitLogDateFormat = "relative" | "absolute" | "iso";

/** Dialogs the Git Log webview shows for commands and menus (IntelliJ git4idea dialogs). */
export type GitDialogRequest =
  | { kind: "new-tag" }
  | { kind: "reset-head" }
  /** GitNewBranchDialog; `from` is a ref or commit hash, HEAD when omitted. */
  | {
      kind: "new-branch";
      from?: string;
      /** Execute Branch Operations on All Roots: create the branch in these roots. */
      roots?: string[];
    }
  | { kind: "merge"; branch?: string }
  | { kind: "pull" }
  /** UpdateOptionsDialog: Merge or Rebase (the remembered method preselected). */
  | { kind: "update-project"; method: "merge" | "rebase" }
  | { kind: "rebase"; upstream?: string }
  /** GitStashDialog. */
  | { kind: "stash" }
  /** GitUnstashAsDialog for one stash. */
  | { kind: "unstash"; index: number; hash?: string }
  /**
   * GitRejectedPushUpdateDialog: "Push Rejected" with Merge / Rebase (the update method focused)
   * and "Remember the update method…"; answered with update-project-options.
   */
  | { kind: "push-rejected"; description: string; method: "merge" | "rebase" }
  /** GitRenameBranchAction: GitNewBranchDialog (RENAME); `roots` renames it in several. */
  | { kind: "rename-branch"; name: string; hasUpstream: boolean; roots?: string[] }
  /** GitCreateTagAction: Messages.showInputDialog "Create New Tag On <hash>". */
  | { kind: "new-tag-at-commit"; hash: string }
  /** GitWorkingTreeDialog ("New Worktree"); `ref` preselects "From branch:". */
  | { kind: "new-worktree"; ref?: string; parentPath: string; projectBase: string }
  /** Vcs.Log.ShowSettingsAction: Settings ▸ Version Control ▸ Log (VcsLogConfigurable). */
  | { kind: "log-settings" };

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
  /** NewEditChangelistPanel "Comment". */
  comment?: string;
  /** Partial changelists: files of other changelists with some changed lines in this one. */
  partial?: string[];
}

/** IntelliJ commit options (gear popup): Author and Sign-off commit. */
export interface CommitOptionsPayload {
  author?: string;
  signOff?: boolean;
  /** IntelliJ "Commit All": stage the tracked changes before committing. */
  commitAll?: boolean;
  /** GitStageRootInclusionModel: the roots (CommitRootInfo.path) checked in the tree; all when omitted. */
  roots?: string[];
  /** "Commit Anyway" after failed commit checks (NonModalCommitWorkflowHandler.willSkipCommitChecks). */
  skipCommitChecks?: boolean;
  /** Changelists mode: the changes included in the commit (checked in the tree). */
  changes?: string[];
  /** Partial changelists: the changelists whose lines of a file are included (checked under them). */
  partial?: Record<string, string[]>;
}

/** A Git root of the Commit view (RepositoryChangesBrowserNode). */
export interface CommitRootInfo {
  /** Directory from the panel's directory ("" for the directory itself), the prefix of its file paths. */
  path: string;
  /** VcsUtil.getShortVcsRootName. */
  name: string;
  /** Current branch, or a short hash when detached. */
  branch?: string;
  /** Index into IntelliJ's repository color palette. */
  color: number;
}

/** A repository node of the Push dialog of several repositories (PushController.MyRepoModel). */
export interface PushRepositoryPreview {
  root: string;
  /** DvcsUtil.getShortRepositoryName */
  name: string;
  color: number;
  /** The pushed branch, or the short hash of a detached HEAD. */
  branch: string;
  remote: string;
  remoteBranch: string;
  upstream?: string;
  commits: CommitInfo[];
  /** The repository's remotes and their branches (GitPushTargetPanel completion). */
  remotes: string[];
  remoteBranches: Record<string, string[]>;
  checked: boolean;
  noRemote?: boolean;
  emptyRepository?: boolean;
  detached?: boolean;
  /** A detached HEAD pushes this revision. */
  upToHash?: string;
  /** The outgoing commits could not be loaded. */
  error?: string;
}

/** A Git root of a log of several (VcsLogRootColumn, StructureFilterPopupComponent "Roots"). */
export interface LogRootInfo {
  path: string;
  /** VcsUtil.getShortVcsRootName */
  name: string;
  /** Index into IntelliJ's repository color palette, as in the Commit view. */
  color: number;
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
  /**
   * GitDefaultMergeDialogCustomizer's "Show Details" of each side: the commits of a range
   * (getTitleWithCommitsRangeDetailsCustomizer) or one commit (getTitleWithCommitDetailsCustomizer).
   */
  yoursDetails?: MergeSideDetails;
  theirsDetails?: MergeSideDetails;
}

export type MergeSideDetails = { range: [string, string] } | { commit: string };

export interface ConflictSideStatus {
  path: string;
  yours: "Modified" | "Deleted";
  theirs: "Modified" | "Deleted";
}

export type WebviewToExtensionMessage = {
  /** Commit panel snapshot identity; other webviews may omit these fields. */
  workspaceRoot?: string;
  repositoryGeneration?: number;
  /**
   * Git Log / Compare of several roots: the repository the message acts in — the row's of the
   * commits it names, a branches-pane action's (Group by Repository) or the dialog's. A message
   * naming a commit of several roots without it, or a repository not of the panel, is refused.
   */
  repositoryRoot?: string;
} & (
  | { type: "fetch-log"; filter: LogFilter }
  | { type: "fetch-more-log"; offset: number; filter: LogFilter }
  | { type: "fetch-branches" }
  | { type: "fetch-commit-detail"; hash: string; requestId?: number }
  /** The Update Project dialog: the chosen method, or nothing when cancelled. */
  | { type: "update-project-options"; method?: "merge" | "rebase"; dontShowAgain?: boolean }
  /** VcsPushDialog of several repositories: push the checked ones. */
  | {
      type: "execute-project-push";
      pushes: Array<{
        root: string;
        remote: string;
        branch: string;
        targetBranch: string;
        setUpstream: boolean;
        upToHash?: string;
      }>;
      force: boolean;
      tags?: "--tags" | "--follow-tags";
      noVerify?: boolean;
    }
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
      /** Vcs.Log.ShowDiffPreview: a preview editor that keeps the focus in the log. */
      preview?: boolean;
    }
  /** Diff.ShowDiff on several files (a node or a multiple selection): one diff that steps through them. */
  | {
      type: "open-diffs";
      title: string;
      diffs: Array<{ filePath: string; leftFilePath?: string; rightFilePath?: string; leftRef?: string; rightRef?: string }>;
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
  | {
      type: "rename-branch";
      oldName: string;
      newName: string;
      /** new.branch.dialog.unset.upstream.branch.checkbox */
      unsetUpstream?: boolean;
      /** The roots of a dialog opened for several (GitDialogRequest rename-branch). */
      roots?: string[];
    }
  | { type: "merge-branch"; name: string }
  | { type: "rebase-onto"; name: string }
  | { type: "set-upstream"; branch: string; upstream: string }
  | { type: "update-branch"; name: string; strategy?: "merge" | "rebase" }
  | { type: "compare-with-current"; name: string }
  | { type: "fetch-authors" }
  | { type: "fetch-branches-containing"; hash: string }
  | { type: "show-file-history"; filePath: string; branches?: string[] }
  | { type: "compare-three-versions"; filePath: string }
  /**
   * The Git tool window selected another Log / History tab: the extension
   * follows its filter for later refreshes (no reload).
   */
  | { type: "log-view-activated"; filter?: LogFilter; history?: boolean }
  | { type: "open-file-readonly"; hash: string; filePath: string }
  | { type: "diff-with-local"; hash: string; filePath: string; /** Local path when the file was renamed since. */ localPath?: string }
  | { type: "copy-file-path"; path: string; relative: boolean }
  | { type: "ignore-file"; path: string }
  /** Git.Ignore.File ▸ .gitignore / .git/info/exclude (IgnoreFileActionGroup) for the selected files. */
  | { type: "ignore-files"; paths: string[]; target: "gitignore" | "exclude" }
  | { type: "shelve-files"; filePaths: string[]; name: string; /** Files with lines in several changelists: the changelists whose lines it acts on (ChangeListChange). */ changelists?: Record<string, string[]> }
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
  | { type: "stash-pop"; index: number; hash?: string; root?: string }
  | { type: "stash-apply"; index: number; hash?: string; root?: string }
  | { type: "stash-drop"; index: number; hash?: string; root?: string }
  | { type: "stash-clear" }
  | { type: "fetch-stash-list" }
  | { type: "fetch-stash-changes"; hash: string; requestId: number; root?: string }
  | { type: "fetch-stash-dialog-info"; requestId: number; root?: string }
  /** Shelf tab Show Diff / Show Diff in a New Tab / Compare with Local for shelved files. */
  | { type: "open-shelf-diffs"; id: string; filePaths: string[]; beside?: boolean; withLocal?: boolean }
  /** `hash`: the commit the action was chosen on (the HEAD commit then; checked again when it runs). */
  | { type: "uncommit"; hash?: string }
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
  | { type: "push-up-to-commit"; hash: string }
  | {
      type: "create-patch";
      filePaths?: string[];
      staged?: boolean;
      /** Staged and unstaged rows together: HEAD ↔ local. */
      mixed?: boolean;
      /** "dialog": CreatePatchFromChangesAction$Dialog (Patch File Settings). */
      output?: "file" | "clipboard" | "dialog";
      /** Files with lines in several changelists: the changelists whose lines it acts on (ChangeListChange). */ changelists?: Record<string, string[]>;
    }
  /** Patch File Settings OK for local changes. */
  | {
      type: "create-local-patch";
      filePaths: string[];
      staged?: boolean;
      mixed?: boolean;
      toClipboard: boolean;
      file: string;
      basePath: string;
      reverse: boolean;
      encoding: string;
      /** Files with lines in several changelists: the changelists whose lines it acts on (ChangeListChange). */ changelists?: Record<string, string[]>;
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
  | { type: "stage-hunk"; path: string; patch: string; requestId?: number; expectedDiff?: string }
  | { type: "unstage-hunk"; path: string; patch: string; requestId?: number; expectedDiff?: string }
  /** Staged ↔ Local diff "Revert": discard one unstaged hunk from the working tree. */
  /** `expectedDiff`: the preview's diff the hunk was taken from (checked again when its turn comes). */
  | { type: "rollback-hunk"; path: string; patch: string; requestId?: number; expectedDiff?: string }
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
  /** NewEditChangelistPanel OK of New Changelist… (with the files to move into it). */
  | { type: "changelist-create"; name: string; comment?: string; setActive?: boolean; filePaths?: string[] }
  /** NewEditChangelistPanel OK of Edit Changelist…. */
  | { type: "changelist-edit"; id: string; name: string; comment?: string; setActive?: boolean }
  /** ChangeListChooser OK of Move to Another Changelist…: an existing list or a new name. */
  | { type: "changelist-move-files"; filePaths: string[]; changelistId?: string; newName?: string; setActive?: boolean; /** Files with lines in several changelists: the changelists whose lines it acts on (ChangeListChange). */ changelists?: Record<string, string[]> }
  /** RollbackChangesDialog OK (changelists mode): HEAD content back; added files unversioned or deleted. */
  | { type: "rollback-changes"; paths: string[]; deleteAdded: boolean; /** Files with lines in several changelists: the changelists whose lines it acts on (ChangeListChange). */ changelists?: Record<string, string[]> }
  /** The Commit view's Commit Message History (VcsConfiguration.saveCommitMessage). */
  | { type: "message-history-changed"; history: string[] }
  // ── Console ──
  | { type: "fetch-console-log" }
  /** ConsoleView "Clear All". */
  | { type: "clear-console-log" }
  /** CheckinProject (⌘K / Ctrl+K) pressed in a Git view: the Commit view takes the focus in its message. */
  | { type: "checkin-project" }
  /** CommitProblemWithDetails.showDetails: the help page of a failed commit check. */
  | { type: "open-commit-check-details"; url: string }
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
  /** GitPushTargetPanel "Define remote" (GitDefineRemoteDialog): add it, then preview the push again. */
  | {
      type: "push-define-remote";
      name: string;
      url: string;
      branch: string;
      upToHash?: string;
      /** A repository of the project Push dialog: the remote goes there and that dialog reloads. */
      root?: string;
      /** The checked repositories to keep checked when the project dialog reloads. */
      checkedRoots?: string[];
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
      /** "Merge into <branch>": merged into only while it is still the branch checked out. */
      into?: string;
    }
  // ── Pull with options ──
  | {
      type: "pull-with-options";
      remote?: string;
      branch?: string;
      strategy?: "merge" | "rebase" | "ff-only";
      /** GitPullDialog "Modify options"; replaces `strategy` when present. */
      options?: GitPullOptionFlag[];
      /**
       * The branch the dialog or menu named ("Pull to <branch>", "Pull into '<branch>'"): pulled
       * into only while it is still the branch checked out (checked in the repository's lock).
       */
      into?: string;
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
  /** Vcs.Log.ToolWindow.TabActions.DropDown: its items depend on the active editor's file. */
  | { type: "fetch-log-tab-actions" }
  | { type: "open-log-editor-tab" }
  | { type: "show-active-file-history" }
  | { type: "set-gpg-sign-commits"; enabled: boolean }
  | { type: "set-gpg-signing-key"; key: string }
  /** GitGpgConfigDialog OK: writeGitGpgConfig (a key: sign with it; none: commit.gpgSign false). */
  | { type: "write-gpg-config"; key: string | null }
  // ── Clone ──
  | {
      type: "clone-repo";
      url: string;
      directory: string;
      shallow?: boolean;
      branch?: string;
    }
  // ── Submodule ──
  | { type: "fetch-submodules" }
  | { type: "submodule-add"; url: string; path?: string }
  | { type: "submodule-update"; init?: boolean }
  | { type: "submodule-sync" }
  // ── Worktree ──
  | { type: "fetch-worktrees" }
  | { type: "worktree-add"; path: string; branch: string }
  | { type: "worktree-remove"; path: string }
  /** CloneDvcsDialog (Clone Repository panel): the folder chooser of Directory, Clone, Cancel. */
  | { type: "clone-browse-directory"; current: string }
  | { type: "clone-repository"; url: string; directory: string; depth?: number }
  | { type: "clone-cancel" }
  /** GitWorkingTreeDialog "Create and Open Worktree". */
  | { type: "worktree-create"; ref: string; newBranch?: string; path: string }
  /** Git.WorkingTrees.Prune / Git.WorkingTrees.ToggleLock. */
  | { type: "worktree-prune" }
  | { type: "worktree-lock"; path: string; lock: boolean }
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
  | { type: "fetch-recent-commits"; /** Echoed by recent-commits-loaded. */ requestId?: number; /** Included roots (several roots): their messages prefill an amend. */ roots?: string[] }
  | {
      type: "commit-amend-specific";
      targetHash: string;
      message?: string;
      /** As for "commit": Commit All in staging-area mode; the included changes (and lines) in changelists mode. */
      commitAll?: boolean;
      changes?: string[];
      partial?: Record<string, string[]>;
    }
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
  /** EditSource on a tree selection: opens every selected file. */
  | { type: "open-files-in-editor"; paths: string[] }
  /** The webview's "Commit All when Nothing Is Staged" setting, for the view's options menu. */
  | { type: "commit-all-changed"; enabled: boolean }
  | { type: "commit-single-file"; path: string; message: string }
  // ── Dialog-first actions (backend prompts via showInputBox/showWarningMessage) ──
  | { type: "commit-file-dialog"; path: string }
  | { type: "new-changelist-dialog" }
  | { type: "edit-changelist-dialog"; id: string }
  | { type: "delete-changelist-dialog"; id: string }
  | { type: "shelve-file-dialog"; filePaths: string[]; /** Files with lines in several changelists: the changelists whose lines it acts on (ChangeListChange). */ changelists?: Record<string, string[]> }
  | { type: "stash-file-dialog"; filePaths: string[] }
  | { type: "stash-all-dialog" }
  | { type: "rename-shelf-dialog"; id: string }
  | { type: "delete-shelf-dialog"; id: string }
  /** Unshelve Changes dialog OK / Vcs.Shelf.UnshelveChanges(AndRemove): some files (all when omitted). */
  | { type: "unshelve-changes"; id: string; filePaths?: string[]; removeFromShelf: boolean }
  /** ShelvedChanges.Restore of a "Recently Deleted" list. */
  | { type: "restore-shelf"; id: string }
  /** ShelvedChangesPopupMenu Create Patch… / Copy as Patch to Clipboard of a shelf's selected files (all when omitted). */
  | { type: "create-shelf-patch"; id: string; filePaths?: string[]; output: "dialog" | "clipboard" }
  /** Patch File Settings OK for shelved changes. */
  | { type: "save-shelf-patch"; id: string; filePaths?: string[]; toClipboard: boolean; file: string; reverse: boolean; encoding: string }
  /** $Delete in the Shelf with files selected: they move to "Recently Deleted". */
  | { type: "delete-shelf-files"; id: string; filePaths: string[] }
  /** ShelvedChanges.ImportPatches. */
  | { type: "import-patches" }
  /** LocalHistoryGroup ▸ Show History: the file's Timeline. */
  | { type: "show-local-history"; path: string }
  /** GitStagePanel HELP_ID "reference.VersionControl.Git.StagingArea". */
  | { type: "open-staging-area-help" }
  /** Git ▸ Revert Resolved (GitRevertResolvedAction) of the selected files. */
  | { type: "revert-resolved"; paths: string[] }
  /** Apply Patch dialog: browse for the patch file. */
  | { type: "apply-patch-browse" }
  /** Apply Patch dialog Show Diff: local ↔ patched. */
  | { type: "apply-patch-preview"; paths: string[] }
  /** Apply Patch dialog OK with the included files. */
  | { type: "apply-patch-ok"; paths: string[] }
  /** Apply Patch dialog closed. */
  | { type: "apply-patch-cancel" }
  /** ApplyPatchDifferentiatedDialog "Change Directory Paths": the selected files' paths. */
  | { type: "apply-patch-paths"; paths: string[]; action: "map" | "up" | "zero" | "down" | "reset" }
  | { type: "reveal-file"; path: string }
  /** ChangesView.SelectFile (SelectInChangesViewAction): select the active editor's file in the tree. */
  | { type: "select-opened-file" }
  | { type: "close-panel" }
  // ── Git log dialog actions ──
  | { type: "go-to-hash-dialog" }
  | { type: "save-filter-dialog"; filter: LogFilter }
  | { type: "create-branch-dialog" }
  // ── IntelliJ Git dialogs (domain D) ──
  /** GitReferenceValidator ("Validate" in the Tag and Reset Head dialogs). */
  | { type: "validate-revision"; requestId: number; revision: string }
  /** Git.ResolveConflicts from an operation banner or the Unmerged node (only `paths` when given). */
  | { type: "resolve-conflicts"; paths?: string[] }
  /** GitStashDialog: Keep index / Include untracked. */
  | { type: "stash-with-options"; message?: string; keepIndex: boolean; includeUntracked: boolean }
  /** GitUnstashAsDialog: Pop stash / Reinstate index / As new branch. */
  | { type: "unstash-with-options"; index: number; hash?: string; pop: boolean; keepIndex: boolean; branch?: string; root?: string }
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
      /** The roots of a dialog opened for several (GitDialogRequest new-branch). */
      roots?: string[];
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
      /** Without `branch`: the current branch the dialog showed, rebased only while it is still checked out. */
      current?: string;
    }
  /** GitCheckoutFromInputAction: detached checkout of a reference. */
  | { type: "checkout-revision"; reference: string }
  // ── Git Log commit table (IntelliJ Vcs.Log.ContextMenu, multi-selection) ──
  /** GitRevertAction with several commits; hashes newest first. */
  | { type: "revert-commits"; hashes: string[] }
  /** CreatePatchFromChangesAction for several commits; hashes oldest first. */
  | { type: "create-patch-from-commits"; hashes: string[] }
  /** VcsLogCommitSelectionListenerForDiff: changes of every selected commit. */
  | {
      type: "fetch-commits-changes";
      hashes: string[];
      requestId: number;
      /** A log of several roots: the repository of each commit (rows of several roots can be selected together). */
      roots?: string[];
    }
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
  /** Git.Show.My.Branches: calculate the "my" branches ("Calculating My Branches"). */
  | { type: "fetch-my-branches" }
  /** CompareBranchesDiffPanel "Swap branches": persisted like GitVcsOptions.SWAP_SIDES_IN_COMPARE_BRANCHES. */
  | { type: "set-branch-diff-swap-sides"; swapSides: boolean }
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
  // ── Git Log changes browser (Vcs.RepositoryChangesBrowserMenu) and patches ──
  /** RevertSelectedChangesAction: Revert (`reverse`) or Cherry-Pick Selected Changes into the working tree. */
  | { type: "apply-selected-changes"; hash: string; filePaths: string[]; reverse: boolean }
  /** ShowStandaloneDiffAction: "Show Diff in a New Tab". */
  | { type: "open-diff-in-new-tab"; hash: string; filePath: string; leftFilePath?: string }
  /** Vcs.Log.AnnotateRevisionAction: the file as of `hash`, annotated. */
  | { type: "annotate-file-at-revision"; hash: string; filePath: string }
  /** ShowDiffBeforeWithLocalAction: the version before `hash` against the local file. */
  | { type: "diff-before-with-local"; hash: string; filePath: string; localPath?: string }
  /** EditSourceFromChangesBrowserAction: the local file in an editor. */
  | { type: "edit-source"; filePath: string }
  /** TabbedShowHistoryForRevisionAction: "History Up to Here". */
  | { type: "show-file-history-up-to"; hash: string; filePath: string }
  /** CreatePatchFromChangesAction: Patch File Settings for commits (oldest first) or some of their files. */
  | { type: "create-patch-dialog"; hashes: string[]; filePaths?: string[] }
  /** Patch File Settings OK. */
  | {
      type: "create-patch-with-options";
      hashes: string[];
      filePaths?: string[];
      toClipboard: boolean;
      file: string;
      basePath: string;
      reverse: boolean;
      encoding: string;
    }
  /** Patch File Settings browse buttons ("To file", "Base path"). */
  | { type: "pick-patch-path"; kind: "file" | "base"; current: string }
  /** Extract Selected Changes to Separate Commit…; without `message` the dialog is asked for. */
  | { type: "extract-selected-changes"; hash: string; filePaths: string[]; message?: string }
  /** GitDropSelectedChangesAction. */
  | { type: "drop-selected-changes"; hash: string; filePaths: string[] }
  /** The Drop Commit confirmation's answer. */
  | { type: "drop-confirm-answer"; ok: boolean; dontAskAgain: boolean }
  /** Commit Changes dialog of Fixup… / Squash Into…: Commit, Commit and Push…, Commit and Rebase…. */
  | {
      type: "autosquash-commit";
      hash: string;
      message: string;
      filePaths: string[];
      then?: "push" | "rebase";
      /** The dialog's Git options (Author, Amend commit, Sign-off commit) and Run Git hooks. */
      options?: { author?: string; amend?: boolean; signOff?: boolean; noVerify?: boolean };
    }
  /** The Commit Changes dialog's Diff of one change. */
  | { type: "fetch-autosquash-diff"; requestId: number; filePath: string; oldPath?: string }
  /** The Commit Changes dialog's ChangesView.Refresh. */
  | { type: "autosquash-refresh" }
  /**
   * A dialog taller than the Log panel (IntelliJ shows it as its own window, e.g. GitStashDialog
   * with its JBUI.size(400, 60) message editor): `request` maximizes the panel while dialogs are
   * open; `request: false` with `restore` gives the panel its size back.
   */
  | { type: "dialog-space"; request: boolean; restore?: boolean }
  /** The Commit Changes dialog's RollbackDialogAction: the Rollback Changes dialog's choice. */
  | { type: "autosquash-rollback"; paths: string[]; deleteAdded: boolean }
  /** GitInteractiveRebaseDialog: a commit selected in the table. */
  | { type: "fetch-rebase-commit-changes"; hash: string }
  /** The answer of the "Move Lines to Another Changelist" chooser. */
  | {
      type: "changelist-move-lines";
      filePath: string;
      /**
       * The ranges by their first HEAD line and HEAD lines in the HEAD version `base` (the blob id of
       * HEAD:path when the dialog opened; partialChangelists.matchRangeKeys / migrateRangeKeys).
       */
      ranges: Array<{ vcs: string; current: string; vcsLine1?: number; occurrence?: number; base?: string }>;
      changelistId?: string;
      newName?: string;
      setActive?: boolean;
    }
  /** A toggle of the commit view (Preview Diff, Show on Double-Click): `intellijGit.<key>`. */
  | { type: "set-commit-view-setting"; key: "commit.previewDiff" | "stash.previewDiff" | "commit.showDiffOnDoubleClick"; value: boolean }
  // ── History for Selection (VcsSelectionHistoryDialog) ──
  | { type: "selection-history-ready" }
  /** The selected rows as indexes of the whole revision list (first ≤ last). */
  | { type: "selection-history-diff-request"; requestId: number; first: number; last: number }
  | { type: "selection-history-changes-only"; value: boolean }
  /** VcsSelectionHistoryDialog.Popup: Compare, Compare with Local, Show All Affected Files, Copy Revision Number, Show in Git Log. */
  | {
      type: "selection-history-action";
      action: "compare" | "compareWithLocal" | "showAllAffected" | "copyRevision" | "showInLog";
      first: number;
      last: number;
    }
);
