import {
  CommitInfo,
  BranchInfo,
  TagInfo,
  FileChange,
  LogFilter,
  BranchTreeNode,
  StashEntry,
  OperationState,
  ConsoleEntry,
  RebaseEntry,
  WorktreeInfo,
  RemoteInfo,
  RefTag,
  GraphRow,
} from "../shared/types";

import type {
  WebviewToExtensionMessage,
  GitDialogRequest,
  GitPullOptionFlag,
  GitRebaseOptionFlag,
} from "../../types";
import { GraphBuilder, graphColor } from "../../git/GraphBuilder";

const vscodeApi = acquireVsCodeApi();
let repositoryIdentity: { workspaceRoot: string; repositoryGeneration: number } | undefined;
const vscode = {
  getState: () => vscodeApi.getState(),
  setState: (value: unknown) => vscodeApi.setState(value),
  postMessage: (message: WebviewToExtensionMessage) =>
    vscodeApi.postMessage({ ...message, ...repositoryIdentity }),
};
let commitDetailRequestSequence = 0;

type PersistedLogUiState = {
  expandedBranchKeys?: Record<string, boolean>;
  selectedBranch?: string;
  refsPanelWidth?: number;
  changesSplitProportion?: number;
  detailsSplitProportion?: number;
  compactRefs?: boolean;
  showTagNames?: boolean;
  labelsLeftAligned?: boolean;
  refsVisible?: boolean;
  showAuthorColumn?: boolean;
  showDateColumn?: boolean;
  showHashColumn?: boolean;
  hashColumnWidth?: number;
  showLongEdges?: boolean;
  preferCommitDate?: boolean;
  highlightMyCommits?: boolean;
  highlightMergeCommits?: boolean;
  highlightCurrentBranch?: boolean;
  recentFilters?: { branch?: string[][]; user?: string[][]; paths?: string[][] };
  authorColumnWidth?: number;
  dateColumnWidth?: number;
  fileViewMode?: "tree" | "flat";
  detailsVisible?: boolean;
  compareDetailsWidth?: number;
  compareSplitPercent?: number;
  /** Branches pane settings (Git.Log.Branches.Settings). */
  branchesSelectionAction?: "" | "filter" | "navigate";
  branchesGroupByDirectory?: boolean;
  branchesShowTags?: boolean;
  /** IntelliJ GitVcsSettings.resetMode: the Git Reset dialog remembers the last mode. */
  resetMode?: "soft" | "mixed" | "hard" | "keep";
};

const persistedUiState = (vscode.getState() || {}) as PersistedLogUiState;
let lastResetMode: "soft" | "mixed" | "hard" | "keep" = persistedUiState.resetMode ?? "mixed";

// ── State ──
let state = {
  commits: [] as CommitInfo[],
  branches: [] as BranchInfo[],
  tags: [] as TagInfo[],
  currentBranch: "",
  // Latest ahead/behind for the current branch, refreshed independently of
  // `branches-loaded` (e.g. after fetch/pull/push and on a periodic poll).
  // Refs tracking badges prefer this when its `branch` matches `currentBranch`.
  statusBarSync: null as
    | { branch: string; ahead: number; behind: number; upstream?: string }
    | null,
  currentRepositoryName: "",
  selectedCommit: null as CommitInfo | null,
  selectedFiles: [] as FileChange[],
  requestedCommitDetailHash: null as string | null,
  requestedCommitDetailId: null as number | null,
  filter: { sortOrder: "topo" } as LogFilter,
  loading: false,
  errorMessage: "",
  hasMore: false,
  /** A page request is in flight (IntelliJ loads more rows while scrolling). */
  loadingMore: false,
  branchSearchText: "",
  // New state fields
  authors: [] as string[],
  selectedIndex: -1,
  branchesContaining: {} as Record<string, string[]>,
  fileViewMode: "tree" as "tree" | "flat",
  /** Merged changes of a multi-selection (A14), keyed by the selected hashes. */
  multiChanges: null as null | { key: string; loading: boolean; files: FileChange[]; requestId?: number },
  branchesContainingExpanded: false,
  selectedDetailFilePath: "",
  detailLoading: false,
  fileHistoryMode: false,
  fileHistoryFilePath: "",
  fileHistorySourcePath: "",
  fileHistoryBlockRange: null as { startLine: number; endLine: number } | null,
  /** Vcs.Log.ShowAllAffected: list every file of the commit instead of the history file. */
  fileHistoryAllFiles: false,
  /** Commit to select once the log arrives ("Show in Git Log"). */
  pendingSelectHash: null as string | null,
  // Additional state for new features
  operationState: { type: "none" } as OperationState,
  conflictFiles: [] as FileChange[],
  showingConflicts: false,
  stashes: [] as StashEntry[],
  compareHash: null as string | null, // for compare-two-commits
  selectedCommits: new Set<string>(), // multi-select hashes for batch operations
  inCurrentBranchHashes: new Set<string>(), // commits reachable from HEAD (visible subset)
  pendingAction: null as null | {
    kind: "diff-first-file";
    hash: string;
  },
  // Feature state
  activeTab: "log" as "log" | "console",
  compare: null as null | {
    branch: string;
    otherBranch: string;
    onlyInBranch: CommitInfo[];
    onlyInOther: CommitInfo[];
    selectedHash: string | null;
    topFilter: string;
    bottomFilter: string;
    topUser: string;
    bottomUser: string;
    topDate: "" | "today" | "week" | "month";
    bottomDate: "" | "today" | "week" | "month";
    /** Paths filter per pane, applied by the host (`git log range -- path`). */
    topPath: string;
    bottomPath: string;
    /** The last Paths filter requested per pane (its answer may be pending). */
    topRequestedPath?: string;
    bottomRequestedPath?: string;
    topTruncated: boolean;
    bottomTruncated: boolean;
  },
  consoleEntries: [] as ConsoleEntry[],
  columnWidths: {
    graph: 80,
    message: 0,
    author: persistedUiState.authorColumnWidth || 120,
    date: persistedUiState.dateColumnWidth || 100,
    hash: persistedUiState.hashColumnWidth || 70,
  },
  searchHighlight: "",
  rebaseEntries: [] as RebaseEntry[],
  rebaseOnto: "",
  /** The open Interactive Rebase dialog was started with --update-refs. */
  rebaseUpdateRefs: false,
  pushPreview: null as null | {
    remote: string;
    branch: string;
    remoteBranch?: string;
    upstream?: string;
    commits: CommitInfo[];
    upToHash?: string;
    protectedBranches?: string[];
  },
  remotes: [] as RemoteInfo[],
  remotesDialogOpen: false,
  cherryHighlightEnabled: false,
  cherryHighlightBranch: "" as string,
  cherryPickedHashes: new Set<string>(),
  // UI-only state survives webview reloads. IntelliJ restores the branches
  // tree and splitters, so the log should not jump back to defaults either.
  expandedBranchKeys: persistedUiState.expandedBranchKeys || {
    "group:local": true,
    "group:remote": false,
    "group:tags": false,
  },
  selectedBranch: persistedUiState.selectedBranch || "",
  refsPanelWidth: persistedUiState.refsPanelWidth || 220,
  changesSplitProportion: persistedUiState.changesSplitProportion || 0.7,
  detailsSplitProportion: persistedUiState.detailsSplitProportion || 0.7,
  compactRefs: persistedUiState.compactRefs !== false,
  // VcsLogApplicationSettings defaults: Tag Names off, References on the Left off.
  showTagNames: persistedUiState.showTagNames === true,
  labelsLeftAligned: persistedUiState.labelsLeftAligned === true,
  refsVisible: persistedUiState.refsVisible !== false,
  showAuthorColumn: persistedUiState.showAuthorColumn !== false,
  showDateColumn: persistedUiState.showDateColumn !== false,
  // VcsLogColumnManager: Hash is hidden until toggled; Commit Timestamp off.
  showHashColumn: persistedUiState.showHashColumn === true,
  // MainVcsLogUiProperties.SHOW_LONG_EDGES: off by default.
  showLongEdges: persistedUiState.showLongEdges === true,
  preferCommitDate: persistedUiState.preferCommitDate === true,
  // VcsLogUiPropertiesImpl: highlighters are enabled by default.
  highlightMyCommits: persistedUiState.highlightMyCommits !== false,
  highlightMergeCommits: persistedUiState.highlightMergeCommits !== false,
  highlightCurrentBranch: persistedUiState.highlightCurrentBranch !== false,
  recentFilters: persistedUiState.recentFilters || {},
  /** `user.name` / `user.email` (VcsLogData current user) for "me" and My Commits. */
  currentUser: null as null | { name: string; email: string },
  detailsVisible: persistedUiState.detailsVisible !== false,
  compareDetailsWidth: persistedUiState.compareDetailsWidth || 340,
  compareSplitPercent: persistedUiState.compareSplitPercent || 50,
  logScrollTop: 0,
};

state.fileViewMode = persistedUiState.fileViewMode || "tree";

function persistUiState(): void {
  vscode.setState({
    expandedBranchKeys: state.expandedBranchKeys,
    selectedBranch: state.selectedBranch,
    refsPanelWidth: state.refsPanelWidth,
    changesSplitProportion: state.changesSplitProportion,
    detailsSplitProportion: state.detailsSplitProportion,
    compactRefs: state.compactRefs,
    showTagNames: state.showTagNames,
    labelsLeftAligned: state.labelsLeftAligned,
    refsVisible: state.refsVisible,
    showAuthorColumn: state.showAuthorColumn,
    showDateColumn: state.showDateColumn,
    showHashColumn: state.showHashColumn,
    hashColumnWidth: state.columnWidths.hash,
    showLongEdges: state.showLongEdges,
    preferCommitDate: state.preferCommitDate,
    highlightMyCommits: state.highlightMyCommits,
    highlightMergeCommits: state.highlightMergeCommits,
    highlightCurrentBranch: state.highlightCurrentBranch,
    recentFilters: state.recentFilters,
    authorColumnWidth: state.columnWidths.author,
    dateColumnWidth: state.columnWidths.date,
    fileViewMode: state.fileViewMode,
    detailsVisible: state.detailsVisible,
    compareDetailsWidth: state.compareDetailsWidth,
    compareSplitPercent: state.compareSplitPercent,
    resetMode: lastResetMode,
    ...getBranchesPanePersistedState(),
  } satisfies PersistedLogUiState);
}

// Module-level references for virtual scroll
let _scrollEl: HTMLElement | null = null;
let _contentEl: Element | null = null;
let _lastClickedIndex = -1; // for Shift+click range selection
let _isDragSelecting = false; // for Cmd+drag multi-select
let _layoutResizeObserver: ResizeObserver | null = null;
let _contextMenuReturnFocus: HTMLElement | null = null;
let _subjectColumnWidth = 0;
/** JBUI.CurrentTheme.VersionControl.Log.rowHeight(): 26 in the new UI. */
const ROW_HEIGHT = 26;

// When the bundle is loaded by `CompareBranchesPanel` (an editor-area webview),
// the host page sets `window.__IG_COMPARE__ = { branch, otherBranch }` before
// our script runs. We detect that and render only the compare layout — no
// Refs / Log / status bar / branch tree.
type CompareInit = { branch: string; otherBranch: string };
const _compareInit: CompareInit | null =
  (window as { __IG_COMPARE__?: CompareInit }).__IG_COMPARE__ ?? null;
const _isComparePanel = _compareInit !== null;

// ── Init ──
document.addEventListener("DOMContentLoaded", () => {
  setupGlobalUiBehavior();
  if (_isComparePanel || _branchDiffInit) {
    // Compare-only init: render shell, ask host for compare data, skip all
    // the bottom-panel fetches (refs/stash/branch-sync) — they don't apply.
    render();
    vscode.postMessage({ type: "webview-ready" });
    return;
  }
  render();
  setupFocusTracking();
  vscode.postMessage({ type: "webview-ready" });
  vscode.postMessage({ type: "fetch-authors" });
  vscode.postMessage({ type: "fetch-operation-state" });
  vscode.postMessage({ type: "fetch-stash-list" });
  // Initial refs ahead/behind, then refresh on a 30s poll while mounted.
  vscode.postMessage({ type: "fetch-branch-sync" });
  // Pause the poll while the webview is hidden so we don't accumulate stale
  // intervals across show/hide cycles when retainContextWhenHidden=true.
  let _branchSyncTimer: number | null = null;
  const startSyncPoll = () => {
    if (_branchSyncTimer !== null) return;
    _branchSyncTimer = window.setInterval(() => {
      vscode.postMessage({ type: "fetch-branch-sync" });
    }, 30000);
  };
  const stopSyncPoll = () => {
    if (_branchSyncTimer === null) return;
    window.clearInterval(_branchSyncTimer);
    _branchSyncTimer = null;
  };
  startSyncPoll();
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopSyncPoll();
    else {
      startSyncPoll();
      vscode.postMessage({ type: "fetch-branch-sync" });
    }
  });
});

window.addEventListener("message", (event) => {
  const msg = event.data;
  switch (msg.type) {
    case "git-log-repository-changed": {
      const changed = repositoryIdentity !== undefined && (
        repositoryIdentity.workspaceRoot !== msg.workspaceRoot ||
        repositoryIdentity.repositoryGeneration !== msg.generation
      );
      // Keep the same object for an unchanged identity: pending debounced
      // filter input compares identities by reference.
      if (repositoryIdentity === undefined || changed) {
        repositoryIdentity = { workspaceRoot: msg.workspaceRoot, repositoryGeneration: msg.generation };
      }
      if (!changed) break;
      closeDangerConfirm?.();
      removeContextMenu();
      document.querySelectorAll(".modal-overlay").forEach((overlay) => overlay.remove());
      state.commits = [];
      state.branches = [];
      state.tags = [];
      state.currentBranch = "";
      state.statusBarSync = null;
      state.currentRepositoryName = getRepositoryName(msg.workspaceRoot);
      state.selectedCommit = null;
      state.selectedFiles = [];
      state.selectedDetailFilePath = "";
      state.requestedCommitDetailHash = null;
      state.requestedCommitDetailId = null;
      state.detailLoading = false;
      state.pendingAction = null;
      state.filter = { sortOrder: "topo" };
      state.loading = false;
      state.errorMessage = "";
      state.hasMore = false;
      state.loadingMore = false;
      state.authors = [];
      state.selectedIndex = -1;
      state.branchesContaining = {};
      state.fileHistoryMode = false;
      state.fileHistoryFilePath = "";
      state.fileHistorySourcePath = "";
      state.fileHistoryBlockRange = null;
      state.operationState = { type: "none" };
      state.conflictFiles = [];
      state.showingConflicts = false;
      state.stashes = [];
      state.compareHash = null;
      state.selectedCommits.clear();
      state.inCurrentBranchHashes.clear();
      state.activeTab = "log";
      state.compare = null;
      state.consoleEntries = [];
      state.rebaseEntries = [];
      state.rebaseOnto = "";
      state.rebaseUpdateRefs = false;
      state.pushPreview = null;
      state.remotes = [];
      state.remotesDialogOpen = false;
      state.cherryPickedHashes.clear();
      state.cherryHighlightEnabled = false;
      state.cherryHighlightBranch = "";
      state.branchSearchText = "";
      state.selectedBranch = "";
      branchesPane.selectedKeys.clear();
      branchesPane.favorites = { local: [], remote: [], tag: [] };
      branchesPane.worktrees = [];
      state.searchHighlight = "";
      state.logScrollTop = 0;
      _lastClickedIndex = -1;
      persistUiState();
      render();
      vscode.postMessage({ type: "fetch-authors" });
      break;
    }
    case "git-log-loaded":
      state.loadingMore = false;
      state.errorMessage = "";
      state.commits = msg.append
        ? [...state.commits, ...msg.commits]
        : msg.commits;
      // The webview owns the graph options (Long Edges), so it lays out every page itself.
      GraphBuilder.buildGraph(state.commits, { showLongEdges: state.showLongEdges });
      state.hasMore = msg.hasMore;
      if (!msg.append && state.fileHistoryMode) {
        // The extension only sends the full log after leaving history mode
        // (e.g. a history reload failed); don't show it under the history title.
        state.fileHistoryMode = false;
        state.fileHistoryFilePath = "";
        state.fileHistorySourcePath = "";
        state.fileHistoryBlockRange = null;
      }
      // Appended rows keep existing indexes, so the Shift+click anchor stays valid.
      syncSelectionWithCommitList(msg.append === true);
      recomputeInCurrentBranch();
      render();
      if (!msg.append && state.pendingSelectHash) {
        const target = state.pendingSelectHash;
        state.pendingSelectHash = null;
        goToCommit(target);
      }
      break;
    case "branches-loaded":
      state.branches = msg.branches;
      state.tags = msg.tags;
      state.currentBranch = msg.current;
      state.currentRepositoryName = getRepositoryName(msg.workspaceRoot);
      recomputeInCurrentBranch();
      renderBranchTree();
      render();
      // Re-align the refs ahead/behind in case branches list and the
      // fast sync fetcher diverged (e.g. fresh fetch happened in between).
      vscode.postMessage({ type: "fetch-branch-sync" });
      break;
    case "branch-diff-loaded":
      branchDiff.loaded = true;
      branchDiff.current = msg.current;
      branchDiff.files = msg.files;
      branchDiff.error = msg.error ?? "";
      render();
      break;
    case "branch-favorites-loaded":
      branchesPane.favorites = msg.favorites;
      renderBranchTree();
      break;
    case "branch-worktrees-loaded":
      branchesPane.worktrees = msg.worktrees;
      branchesPane.workspaceRoot = msg.workspaceRoot;
      break;
    case "branch-sync-loaded": {
      state.statusBarSync = {
        branch: msg.branch,
        ahead: msg.ahead,
        behind: msg.behind,
        upstream: msg.upstream,
      };
      // Patch the matching entry in state.branches so the Refs panel ↑/↓
      // tracking bar stays in sync without waiting for branches-loaded.
      if (msg.branch && msg.branch === state.currentBranch) {
        const idx = state.branches.findIndex((b) => b.name === msg.branch && !b.remote);
        if (idx !== -1) {
          state.branches[idx] = {
            ...state.branches[idx],
            ahead: msg.ahead,
            behind: msg.behind,
            upstream: msg.upstream ?? state.branches[idx].upstream,
          };
        }
      }
      renderBranchTree();
      break;
    }
    case "commit-detail-loaded":
      // The request id identifies the response; the requested "hash" may be a
      // branch, tag, HEAD~1 or an upper-case abbreviation from Go to Hash.
      if (
        !state.requestedCommitDetailHash ||
        (msg.requestId !== undefined
          ? msg.requestId !== state.requestedCommitDetailId
          : !msg.commit.hash.startsWith(state.requestedCommitDetailHash.toLowerCase()))
      ) {
        break;
      }
      const unresolvedSelection = state.selectedIndex < 0;
      if (unresolvedSelection) {
        // selectCommit could not resolve the full hash that branch membership
        // is keyed by; request it now that the commit is known.
        vscode.postMessage({ type: "fetch-branches-containing", hash: msg.commit.hash });
      }
      state.selectedCommit = msg.commit;
      state.selectedIndex = state.commits.findIndex((commit) => commit.hash === msg.commit.hash);
      if (unresolvedSelection && state.selectedIndex >= 0) ensureRowVisible(state.selectedIndex);
      renderVisible();
      state.selectedFiles = msg.files;
      state.selectedDetailFilePath = "";
      state.detailLoading = false;
      state.requestedCommitDetailHash = null;
      state.requestedCommitDetailId = null;
      renderCommitDetail();
      if (
        state.pendingAction &&
        state.pendingAction.hash === msg.commit.hash
      ) {
        if (msg.files.length === 0) { state.pendingAction = null; break; }
        const first = (state.fileHistoryMode && getHistoryFileChange(msg.files)) || msg.files[0];
        const filePath = first.path;
        vscode.postMessage({
          type: "open-diff",
          hash: msg.commit.hash,
          filePath,
          leftFilePath: first.oldPath || filePath,
          rightFilePath: filePath,
        });
        state.pendingAction = null;
      }
      break;
    case "commits-changes-loaded":
    case "commits-changes-error":
      if (!state.multiChanges || state.multiChanges.requestId !== msg.requestId) break;
      state.multiChanges = {
        ...state.multiChanges,
        loading: false,
        files: msg.type === "commits-changes-loaded" ? mergeCommitChanges(msg.changes) : [],
      };
      if (msg.type === "commits-changes-error") showError(msg.message);
      renderCommitDetail();
      break;
    case "commit-detail-error":
      if (msg.hash !== state.requestedCommitDetailHash ||
          (msg.requestId !== undefined && msg.requestId !== state.requestedCommitDetailId)) break;
      state.detailLoading = false;
      state.requestedCommitDetailHash = null;
      state.requestedCommitDetailId = null;
      state.pendingAction = null;
      renderCommitDetail();
      showError(msg.message);
      break;
    case "loading":
      state.loading = msg.loading;
      if (msg.loading) state.errorMessage = "";
      renderLoading();
      break;
    case "error":
      state.loadingMore = false;
      state.errorMessage = msg.message;
      showError(msg.message);
      if (state.commits.length === 0) renderCommitList();
      if (_isComparePanel) render();
      break;
    case "authors-loaded":
      state.authors = msg.authors;
      updateAuthorDropdown();
      break;
    case "log-current-user":
      state.currentUser = msg.name || msg.email ? { name: msg.name, email: msg.email } : null;
      renderVisible();
      break;
    case "log-filter-paths-picked":
      if (msg.paths.length > 0) {
        rememberRecentFilter("paths", msg.paths);
        applyLogFilter({ paths: msg.paths });
      }
      break;
    case "branches-containing-loaded":
      state.branchesContaining[msg.hash] = msg.branches;
      renderBranchesContaining();
      break;
    case "cherry-picked-loaded":
      state.cherryPickedHashes = new Set(msg.hashes);
      renderCommitList();
      break;
    case "file-history-mode":
      state.fileHistoryMode = true;
      state.fileHistoryAllFiles = false;
      state.fileHistoryFilePath = msg.filePath;
      state.fileHistorySourcePath = msg.historyFilePath || msg.filePath;
      state.fileHistoryBlockRange = msg.blockRange || null;
      state.commits = msg.commits;
      GraphBuilder.buildGraph(state.commits, { showLongEdges: state.showLongEdges });
      state.hasMore = false;
      state.loadingMore = false;
      syncSelectionWithCommitList();
      render();
      break;
    case "select-commit":
      selectCommit(msg.hash);
      if (state.selectedIndex >= 0) ensureRowVisible(state.selectedIndex);
      break;
    case "show-pull-dialog":
      showPullDialog();
      break;
    case "show-git-dialog":
      showGitDialog(msg.dialog);
      break;
    case "revision-validated":
      handleRevisionValidated(msg.requestId, msg.ok, msg.text);
      break;
    case "show-console-tab":
      state.activeTab = "console";
      vscode.postMessage({ type: "fetch-console-log" });
      render();
      break;
    case "operation-state":
      state.operationState = msg.state;
      if (msg.state.type === "none") {
        clearConflictPresentation();
      } else {
        vscode.postMessage({ type: "fetch-conflict-files" });
      }
      renderOperationBanner();
      break;
    case "stash-list-loaded":
      state.stashes = msg.entries;
      renderStashSection();
      break;
    case "compare-commits-loaded":
      showCompareResult(msg.hash1, msg.hash2, msg.files);
      break;
    case "compare-branch-commits-loaded":
      state.compare = {
        branch: msg.branch,
        otherBranch: msg.otherBranch,
        onlyInBranch: msg.onlyInBranch,
        onlyInOther: msg.onlyInOther,
        selectedHash: state.compare?.selectedHash ?? null,
        topFilter: state.compare?.topFilter ?? "",
        bottomFilter: state.compare?.bottomFilter ?? "",
        topUser: state.compare?.topUser ?? "",
        bottomUser: state.compare?.bottomUser ?? "",
        topDate: state.compare?.topDate ?? "",
        bottomDate: state.compare?.bottomDate ?? "",
        // The paths the host loaded these lists with.
        topPath: msg.topPath ?? state.compare?.topPath ?? "",
        bottomPath: msg.bottomPath ?? state.compare?.bottomPath ?? "",
        topRequestedPath: state.compare?.topRequestedPath,
        bottomRequestedPath: state.compare?.bottomRequestedPath,
        topTruncated: msg.truncatedBranch === true,
        bottomTruncated: msg.truncatedOther === true,
      };
      // Only CompareBranchesPanel (an editor tab) receives compare results.
      render();
      break;
    case "compare-pane-commits-failed":
      // Only the pane's latest request: an older failure must not undo the
      // state of a newer request. The pane keeps its shown path, which the
      // same filter can be retried against.
      {
        const pane: "top" | "bottom" = msg.pane === "top" ? "top" : "bottom";
        if (!state.compare || msg.requestId !== comparePathRequests[pane]) break;
        if (pane === "top") state.compare.topRequestedPath = undefined;
        else state.compare.bottomRequestedPath = undefined;
        rerenderComparePane(pane);
      }
      break;
    case "compare-pane-commits-loaded":
      if (!state.compare) break;
      if (msg.pane === "top") {
        state.compare.onlyInBranch = msg.commits;
        state.compare.topPath = msg.path;
        state.compare.topTruncated = msg.truncated === true;
      } else {
        state.compare.onlyInOther = msg.commits;
        state.compare.bottomPath = msg.path;
        state.compare.bottomTruncated = msg.truncated === true;
      }
      rerenderComparePane(msg.pane);
      break;
    case "conflict-files-loaded":
      // A conflict fetch can finish after the operation itself has ended. Do
      // not let that stale response resurrect the conflict detail panel.
      if (state.operationState.type === "none" || msg.files.length === 0) {
        clearConflictPresentation();
        renderOperationBanner();
        break;
      }
      state.conflictFiles = msg.files;
      state.showingConflicts = true;
      renderOperationBanner();
      showConflictFiles(msg.files);
      break;
    case "console-output":
      state.consoleEntries = msg.entries;
      if (state.activeTab === "console") renderConsoleTab();
      break;
    case "reword-dialog":
      showRewordDialog(msg.hash, msg.message, msg.author);
      break;
    case "squash-commits-dialog":
      showRewordDialog(msg.hashes[0], msg.message, "", msg.hashes);
      break;
    case "interactive-rebase-loaded":
      state.rebaseEntries = msg.entries;
      state.rebaseOnto = msg.onto ?? "";
      state.rebaseUpdateRefs = msg.updateRefs === true;
      showInteractiveRebaseDialog();
      break;
    case "interactive-rebase-done":
      if (!msg.success) {
        showError(msg.error || "Interactive rebase failed");
      }
      break;
    case "push-preview-loaded":
      state.pushPreview = {
        remote: msg.remote,
        branch: msg.branch,
        remoteBranch: msg.remoteBranch,
        upstream: msg.upstream,
        commits: msg.commits,
        upToHash: msg.upToHash,
        protectedBranches: msg.protectedBranches,
      };
      showPushDialog();
      break;
    case "remotes-loaded":
      state.remotes = msg.remotes;
      if (state.remotesDialogOpen) {
        showRemotesDialog();
      }
      if (branchesPane.pendingEditRemote) openEditRemoteDialog(branchesPane.pendingEditRemote);
      break;
    case "gpg-config-loaded":
      showGpgConfigInfo(msg.signCommits, msg.signingKey);
      break;
    case "submodules-loaded":
      if (msg.showDialog || document.getElementById("submodules-dialog")) {
        showSubmodulesInfo(msg.submodules);
      }
      break;
    case "worktrees-loaded":
      if (msg.showDialog || document.getElementById("worktrees-dialog")) {
        showWorktreesInfo(msg.worktrees);
      }
      break;
    case "bisect-output":
      showBisectOutput(msg.output);
      break;
    case "saved-filters-loaded":
      renderSavedFilters(msg.filters);
      break;
  }
});

function setupGlobalUiBehavior(): void {
  const returnFocus = new WeakMap<HTMLElement, HTMLElement>();
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of Array.from(record.addedNodes)) {
        if (!(node instanceof HTMLElement)) continue;
        const overlays = node.matches(".modal-overlay")
          ? [node]
          : Array.from(node.querySelectorAll<HTMLElement>(".modal-overlay"));
        for (const overlay of overlays) {
          const previouslyFocused = document.activeElement;
          if (previouslyFocused instanceof HTMLElement) {
            returnFocus.set(overlay, previouslyFocused);
          }
          const dialog = overlay.querySelector<HTMLElement>(".modal-dialog");
          if (!dialog) continue;
          dialog.setAttribute("role", "dialog");
          dialog.setAttribute("aria-modal", "true");
          dialog.setAttribute("tabindex", "-1");
          const title = dialog.querySelector<HTMLElement>(".modal-header > span");
          if (title && !title.id) {
            title.id = `dialog-title-${Math.random().toString(36).slice(2)}`;
            dialog.setAttribute("aria-labelledby", title.id);
          }
          dialog
            .querySelectorAll<HTMLButtonElement>(
              ".modal-close, button[id^='btn-close']",
            )
            .forEach((button) => {
              if (!button.getAttribute("aria-label")) {
                button.setAttribute("aria-label", "Close dialog");
              }
              if (!button.title) button.title = "Close";
            });
          queueMicrotask(() => {
            const preferred = dialog.querySelector<HTMLElement>(
              "input:not([disabled]), select:not([disabled]), button.btn-primary:not([disabled]), button:not([disabled])",
            );
            (preferred || dialog).focus();
          });
        }
      }
      for (const node of Array.from(record.removedNodes)) {
        if (!(node instanceof HTMLElement)) continue;
        const overlays = node.matches(".modal-overlay")
          ? [node]
          : Array.from(node.querySelectorAll<HTMLElement>(".modal-overlay"));
        for (const overlay of overlays) {
          const target = returnFocus.get(overlay);
          if (target?.isConnected) queueMicrotask(() => target.focus());
        }
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });

  document.addEventListener("keydown", (event) => {
    const overlays = Array.from(
      document.querySelectorAll<HTMLElement>(".modal-overlay"),
    );
    const overlay = overlays[overlays.length - 1];
    if (!overlay) {
      if (event.key === "Escape") {
        const savedFilters = document.getElementById("saved-filters-list");
        if (savedFilters?.style.display === "block") {
          savedFilters.style.display = "none";
          event.preventDefault();
        }
      }
      return;
    }

    if (event.key === "Escape") {
      const closeButton = overlay.querySelector<HTMLElement>(
        ".modal-close, [id^='btn-cancel'], [id^='btn-close']",
      );
      if (closeButton) closeButton.click();
      else overlay.remove();
      if (overlay.id === "remote-dialog") state.remotesDialogOpen = false;
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    if (event.key !== "Tab") return;
    const focusable = Array.from(
      overlay.querySelectorAll<HTMLElement>(
        "button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])",
      ),
    ).filter((element) => element.offsetParent !== null);
    if (focusable.length === 0) {
      event.preventDefault();
      return;
    }
    const current = focusable.indexOf(document.activeElement as HTMLElement);
    if (event.shiftKey && current <= 0) {
      focusable[focusable.length - 1].focus();
      event.preventDefault();
    } else if (!event.shiftKey && current === focusable.length - 1) {
      focusable[0].focus();
      event.preventDefault();
    }
  });

  document.addEventListener("click", (event) => {
    const overlay = event.target as HTMLElement | null;
    if (!overlay?.classList.contains("modal-overlay")) return;
    overlay
      .querySelector<HTMLElement>(".modal-close, [id^='btn-cancel'], [id^='btn-close']")
      ?.click();
  });
}

// Lane palette of the Compare Branches panes (single-lane commit lists).
const GRAPH_COLORS = [
  "var(--ig-lane-1)",
  "var(--ig-lane-2)",
  "var(--ig-lane-3)",
  "var(--ig-lane-4)",
  "var(--ig-lane-5)",
  "var(--ig-lane-6)",
];

// ── Render ──
function render(): void {
  // If the user has a modal open (push dialog, danger confirm, rebase editor,
  // remotes/GPG/submodule/worktree manager, etc.) a background data push must
  // not blow away the dialog DOM. Do a partial refresh of the surfaces that
  // matter and bail out before innerHTML rewrites the whole shell.
  const hasOpenModal = document.querySelector(".modal-overlay") !== null;
  if (hasOpenModal && !_isComparePanel) {
    renderBranchTree();
    renderVisible();
    renderCommitDetail();
    return;
  }
  // Clean up any leftover context menus from previous renders
  if (document.querySelector(".context-menu")) removeContextMenu();
  const root = document.getElementById("root")!;

  // Compare-panel mode: editor-area webview, no Refs / Log / status bar.
  if (_isComparePanel) {
    renderCompareOnly(root);
    return;
  }
  // Branch diff tab (BranchDiffPanel): only the changed files.
  if (_branchDiffInit) {
    renderBranchDiffOnly(root);
    return;
  }

  const renderedRefsWidth = Math.min(
    state.refsPanelWidth,
    Math.max(148, window.innerWidth - 300),
  );

  root.innerHTML = `
    <div class="toolwindow-shell">
      <div class="git-log-container main-log-layout ${state.refsVisible && !state.fileHistoryMode ? "" : "refs-hidden"} ${state.fileHistoryMode ? "file-history-layout" : ""}">
        ${renderBranchesPane(renderedRefsWidth)}
        <div class="resize-handle" id="resize-left" role="separator" tabindex="0" aria-orientation="vertical" aria-label="Resize refs panel" aria-valuemin="148" aria-valuemax="${Math.max(148, Math.min(420, window.innerWidth - 300))}" aria-valuenow="${Math.round(renderedRefsWidth)}"></div>
        <main class="log-main">
          <!-- MainFrame: toolbar + table on the left, changes browser over the
               commit details on the right (OnePixelSplitter, proportion 0.7). -->
          <div class="log-split ${state.activeTab === "console" ? "details-hidden" : ""}">
            <div class="log-table-pane" style="flex:${(getChangesSplitProportion() * 100).toFixed(2)} 1 0">
              ${state.activeTab === "log" ? renderFilterToolbar() : renderAuxToolbar()}
              <div id="operation-banner"></div>
              <div class="log-primary">
                <div class="commit-list-panel">
                  <div class="commit-list" id="commit-list"></div>
                </div>
              </div>
            </div>
            <div class="details-resize-handle" id="resize-details" role="separator" tabindex="0" aria-orientation="vertical" aria-label="Resize changes and commit details" aria-valuemin="20" aria-valuemax="85" aria-valuenow="${Math.round(getChangesSplitProportion() * 100)}"></div>
            <section class="detail-panel main-detail" id="detail-panel" style="flex:${((1 - getChangesSplitProportion()) * 100).toFixed(2)} 1 0">
              <div id="commit-detail" class="commit-detail"></div>
            </section>
          </div>
        </main>
      </div>
    </div>
  `;

  setupBranchSearch();
  setupBranchesToolbar();
  renderBranchTree();
  if (state.activeTab === "console") {
    renderConsoleTab();
  } else {
    renderCommitList();
  }
  if (state.activeTab === "log") setupFilterHandlers();
  setupResizeHandles();
  setupResponsiveLayout();
  renderOperationBanner();
  setupAuxToolbarHandlers();
  if (
    !(state.selectedCommit && findCommitByHash(state.selectedCommit.hash)) &&
    state.showingConflicts &&
    state.conflictFiles.length > 0
  ) {
    showConflictFiles(state.conflictFiles);
  } else {
    renderCommitDetail();
  }
  renderLoading();
}

function refreshFileHistoryView(): void {
  if (state.fileHistoryBlockRange && state.fileHistorySourcePath) {
    vscode.postMessage({
      type: "show-block-history",
      filePath: state.fileHistorySourcePath,
      startLine: state.fileHistoryBlockRange.startLine,
      endLine: state.fileHistoryBlockRange.endLine,
    });
    return;
  }

  if (state.fileHistorySourcePath) {
    vscode.postMessage({
      type: "show-file-history",
      filePath: state.fileHistorySourcePath,
    });
  }
}

function renderFilterToolbar(): string {
  if (state.fileHistoryMode) return renderFileHistoryToolbar();
  return `
    <div class="filter-toolbar" role="toolbar" aria-label="Git log toolbar">
      <div class="text-filter-control" title="Filter by Commit Message or Hashes">
        <span class="codicon codicon-search"></span>
        <input type="text" class="text-filter-input" id="text-filter"
          aria-label="Filter commits by text or hash" placeholder="Text or hash" value="${escapeHtml(state.filter.text || "")}">
        <button class="text-option-btn ${state.filter.textRegex ? "active" : ""}"
          id="btn-regex" title="Regex" aria-pressed="${Boolean(state.filter.textRegex)}">.*</button>
        <button class="text-option-btn ${state.filter.textCaseSensitive ? "active" : ""}"
          id="btn-case" title="Match Case" aria-pressed="${Boolean(state.filter.textCaseSensitive)}">Aa</button>
      </div>
      <div class="filter-popup-strip">
        ${renderFilterChip("branch", "Branch", getBranchFilterText())}
        ${renderFilterChip("user", "User", getUserFilterText())}
        ${renderFilterChip("date", "Date", getDateFilterText())}
        ${renderFilterChip("paths", "Paths", getPathsFilterText())}
        <button class="icon-btn graph-options-btn" id="btn-graph-options" title="Graph Options" aria-haspopup="menu" aria-expanded="false">${INLINE_ICONS.intellisort}${hasNonDefaultGraphOptions() ? '<span class="icon-badge" aria-hidden="true"></span>' : ""}</button>
      </div>
      <div class="filter-actions">
        <button class="icon-btn compact-filter-btn" id="btn-compact-filters" title="Edit Filters" aria-label="Edit branch, user, date, and path filters" aria-haspopup="dialog" aria-expanded="false"><span class="codicon codicon-filter"></span></button>
        <button class="icon-btn" id="btn-refresh" title="Refresh"><span class="codicon codicon-refresh"></span></button>
        <button class="icon-btn" id="btn-toolbar-cherry-pick" title="Cherry-Pick" ${canCherryPickSelection() ? "" : "disabled"}>${INLINE_ICONS["cherry-pick"]}</button>
        <button class="icon-btn" id="btn-view-options" title="View Options" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-eye"></span></button>
        <button class="icon-btn" id="btn-go-to-hash" title="Go To Hash/Branch/Tag"><span class="codicon codicon-search"></span></button>
        <span class="toolbar-separator" aria-hidden="true"></span>
        <button class="icon-btn ${state.refsVisible ? "active" : ""}" id="btn-toggle-refs" title="${state.refsVisible ? "Hide" : "Show"} Git Branches" aria-pressed="${state.refsVisible}"><span class="codicon codicon-git-branch"></span></button>
        <button class="icon-btn" id="btn-more-actions" title="More Actions" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-ellipsis"></span></button>
      </div>
      <div id="saved-filters-list" style="display:none;position:absolute;right:0;top:100%;background:var(--vscode-dropdown-background);border:1px solid var(--vscode-dropdown-border);z-index:100;min-width:200px;box-shadow:0 2px 8px rgba(0,0,0,0.3)"></div>
    </div>
  `;
}

/** The file whose history is shown, relative to the repository root. */
function getHistoryRelativePath(): string {
  const source = state.fileHistorySourcePath || state.fileHistoryFilePath;
  const root = repositoryIdentity?.workspaceRoot?.replace(/[\\/]+$/, "");
  const normalized = source.replace(/\\/g, "/");
  if (root && normalized.startsWith(`${root.replace(/\\/g, "/")}/`)) {
    return normalized.slice(root.length + 1);
  }
  return normalized;
}

/** The history file's change in the selected commit (falls back to its first change). */
function getHistoryFileChange(files: FileChange[], hash = state.selectedCommit?.hash): FileChange | undefined {
  // The file's name in that commit, which a later rename changed.
  const historyPath = hash ? findCommitByHash(hash)?.historyPath : undefined;
  const atRevision = historyPath ? files.find((file) => file.path === historyPath || file.oldPath === historyPath) : undefined;
  if (atRevision) return atRevision;
  const path = getHistoryRelativePath();
  return files.find((file) => file.path === path || file.oldPath === path) ??
    files.find((file) => path.endsWith(`/${file.path}`) || file.path.endsWith(`/${path}`));
}

/** Vcs.FileHistory.Toolbar + Vcs.FileHistory.Toolbar.RightCorner. */
function renderFileHistoryToolbar(): string {
  const fileName = state.fileHistoryFilePath.split(/[\\/]/).pop() || state.fileHistoryFilePath;
  const hasCommit = Boolean(state.selectedCommit);
  return `
    <div class="filter-toolbar file-history-toolbar" role="toolbar" aria-label="File history toolbar">
      <button class="icon-btn" id="btn-exit-file-history" title="Back to Log"><span class="codicon codicon-arrow-left"></span></button>
      <span class="file-history-title" title="${escapeHtml(state.fileHistoryFilePath)}">History: <strong>${escapeHtml(fileName)}</strong></span>
      <span class="toolbar-separator" aria-hidden="true"></span>
      <button class="icon-btn" id="btn-refresh" title="Refresh"><span class="codicon codicon-refresh"></span></button>
      <button class="icon-btn" id="btn-history-show-diff" title="Show Diff" ${hasCommit ? "" : "disabled"}><span class="codicon codicon-diff"></span></button>
      <button class="icon-btn ${state.fileHistoryAllFiles ? "active" : ""}" id="btn-history-all-affected" title="Show All Affected Files" aria-pressed="${state.fileHistoryAllFiles}" ${hasCommit ? "" : "disabled"}><span class="codicon codicon-list-unordered"></span></button>
      <span class="toolbar-separator" aria-hidden="true"></span>
      <button class="icon-btn" id="btn-history-view-options" title="View Options" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-eye"></span></button>
      <span class="aux-toolbar-spacer"></span>
      <button class="icon-btn" id="btn-history-select-in-log" title="Show in Git Log" ${hasCommit ? "" : "disabled"}><span class="codicon codicon-git-commit"></span></button>
    </div>
  `;
}

function setupFileHistoryToolbarHandlers(): void {
  document.getElementById("btn-history-show-diff")?.addEventListener("click", () => {
    if (state.selectedCommit) openCommitFirstDiff(state.selectedCommit.hash);
  });
  document.getElementById("btn-history-all-affected")?.addEventListener("click", () => {
    state.fileHistoryAllFiles = !state.fileHistoryAllFiles;
    render();
  });
  document.getElementById("btn-history-view-options")?.addEventListener("click", (e) => {
    showFileHistoryViewOptionsMenu(e.currentTarget as HTMLElement);
  });
  document.getElementById("btn-history-select-in-log")?.addEventListener("click", () => {
    if (state.selectedCommit) showCommitInMainLog(state.selectedCommit.hash);
  });
}

/** Vcs.FileHistory.PresentationSettings: Commit Timestamp, Columns, Layout. */
function showFileHistoryViewOptionsMenu(anchor: HTMLElement): void {
  anchor.setAttribute("aria-expanded", "true");
  const rect = anchor.getBoundingClientRect();
  const toggle = (label: string, checked: boolean, apply: () => void): MenuItem => ({
    label,
    checked,
    action: () => {
      apply();
      persistUiState();
      render();
    },
  });
  showContextMenu(rect.left, rect.bottom + 2, [
    { kind: "group", label: "Show" },
    toggle("Commit Timestamp", state.preferCommitDate, () => (state.preferCommitDate = !state.preferCommitDate)),
    { kind: "group", label: "Columns" },
    toggle("Author", state.showAuthorColumn, () => (state.showAuthorColumn = !state.showAuthorColumn)),
    toggle("Hash", state.showHashColumn, () => (state.showHashColumn = !state.showHashColumn)),
    toggle("Date", state.showDateColumn, () => (state.showDateColumn = !state.showDateColumn)),
    { kind: "group", label: "Layout" },
    toggle("Show Details", state.detailsVisible, () => (state.detailsVisible = !state.detailsVisible)),
  ], { caption: "View Options" });
}

/** Vcs.Log.SelectInLog ("Show in Git Log"): leave the history and select the commit in the log. */
function showCommitInMainLog(hash: string): void {
  state.fileHistoryMode = false;
  state.fileHistoryFilePath = "";
  state.fileHistorySourcePath = "";
  state.fileHistoryBlockRange = null;
  state.fileHistoryAllFiles = false;
  state.pendingSelectHash = hash;
  vscode.postMessage({ type: "fetch-log", filter: state.filter });
}

/** Vcs.FileHistory.ContextMenu + Dvcs.FileHistory.ContextMenu + Git.FileHistory.ContextMenu. */
function showFileHistoryContextMenu(e: MouseEvent, hash: string): void {
  removeContextMenu();
  const commit = findCommitByHash(hash);
  if (!commit) return;
  const multiSelected = state.selectedCommits.size > 1 && state.selectedCommits.has(hash);
  const selected = multiSelected
    ? state.commits.filter((c) => state.selectedCommits.has(c.hash)).reverse()
    : [commit];
  const selectedHashes = selected.map((c) => c.hash);
  const filePath = getHistoryRelativePath();
  const fileChange = state.selectedCommit?.hash === hash ? getHistoryFileChange(state.selectedFiles) : undefined;
  const pathAtRevision = commit.historyPath ?? fileChange?.path ?? filePath;
  // Without the file's path in that commit, actions reading or writing the
  // file could pick a missing path (and Get would delete the file).
  const pathKnown = commit.historyPath !== undefined || fileChange !== undefined;
  const hasMerge = selected.some((c) => c.parents.length > 1);
  const items: MenuItem[] = [
    {
      label: "Copy Revision Number",
      icon: "copy",
      kbd: "⌥⇧⌘C",
      action: () => vscode.postMessage({ type: "copy-to-clipboard", text: selectedHashes.slice().reverse().join(" ") }),
    },
    {
      label: "Create Patch…",
      icon: "diff-single",
      action: () =>
        multiSelected
          ? vscode.postMessage({ type: "create-patch-from-commits", hashes: selectedHashes })
          : vscode.postMessage({ type: "create-patch-from-commit", hash }),
    },
    {
      label: "Cherry-Pick",
      icon: "cherry-pick",
      action: () =>
        multiSelected
          ? vscode.postMessage({ type: "cherry-pick-multiple", hashes: selectedHashes })
          : vscode.postMessage({ type: "cherry-pick", hash }),
    },
    { kind: "separator" },
    {
      label: "Get",
      icon: "desktop-download",
      disabled: multiSelected || !pathKnown,
      action: () => vscode.postMessage({ type: "extract-changes-from-commit", hash, filePaths: [pathAtRevision], targetPath: filePath }),
    },
    {
      label: "Show File at Revision",
      disabled: multiSelected || !pathKnown,
      action: () => vscode.postMessage({ type: "open-file-readonly", hash, filePath: pathAtRevision }),
    },
    {
      label: "Compare with Local",
      disabled: multiSelected || !pathKnown,
      action: () => vscode.postMessage({ type: "diff-with-local", hash, filePath: pathAtRevision, localPath: filePath }),
    },
    {
      label: "Show Diff",
      icon: "diff",
      disabled: multiSelected,
      action: () => openCommitFirstDiff(hash),
    },
    {
      label: "Show All Affected Files",
      icon: "list-unordered",
      disabled: multiSelected,
      action: () => {
        state.fileHistoryAllFiles = true;
        render();
      },
    },
    {
      label: "Show in Git Log",
      disabled: multiSelected,
      action: () => showCommitInMainLog(hash),
    },
    { kind: "separator" },
    {
      label: selected.length > 1 ? "Revert Commits" : "Revert Commit",
      disabled: hasMerge,
      description: hasMerge ? "Cannot revert a merge commit" : undefined,
      action: () =>
        multiSelected
          ? vscode.postMessage({ type: "revert-commits", hashes: selectedHashes.slice().reverse() })
          : vscode.postMessage({ type: "revert-commit", hash }),
    },
    {
      label: "Fixup…",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "fixup-commit", hash }),
    },
    {
      label: "Squash Into…",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "squash-commit", hash }),
    },
    { kind: "separator" },
    {
      label: "New Tag…",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "new-tag-at-commit", hash }),
    },
    { kind: "separator" },
    {
      label: "Open in Browser",
      icon: "globe",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "open-in-browser", hash }),
    },
  ];
  showContextMenu(e.clientX, e.clientY, items, { caption: `Revision ${commit.shortHash}` });
}

function renderAuxToolbar(): string {
  const title = state.activeTab === "console" ? "Git Console" : "Git Log";
  return `
    <div class="filter-toolbar aux-toolbar" role="toolbar" aria-label="Git log view toolbar">
      <button class="icon-btn" id="btn-back-log" title="Back to Log"><span class="codicon codicon-arrow-left"></span></button>
      <span class="aux-toolbar-title">${escapeHtml(title)}</span>
      <span class="aux-toolbar-spacer"></span>
      <button class="icon-btn ${state.refsVisible ? "active" : ""}" id="btn-toggle-refs" title="${state.refsVisible ? "Hide" : "Show"} Git Branches" aria-pressed="${state.refsVisible}"><span class="codicon codicon-git-branch"></span></button>
      <button class="icon-btn" id="btn-aux-refresh" title="Refresh"><span class="codicon codicon-refresh"></span></button>
      <button class="icon-btn" id="btn-more-actions" title="More Actions" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-ellipsis"></span></button>
    </div>
  `;
}

/** New UI icons without a codicon counterpart (fill follows the text color). */
const INLINE_ICONS: Record<string, string> = {
  // platform/vcs-log icons/new/intelliSort.svg
  intellisort: '<svg class="inline-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path fill="currentColor" fill-rule="evenodd" d="M1.146 10.654a.5.5 0 0 1 .708-.708L4 12.093V2.5a.5.5 0 0 1 1 0v9.593l2.146-2.147a.5.5 0 1 1 .708.708l-3 3-.354.353-.354-.353-3-3ZM11 2.5a.5.5 0 0 1 1 0v1l-.004.062a2 2 0 0 1 0 3.876L12 7.5v1l-.004.062a2 2 0 0 1 0 3.876L12 12.5v1a.5.5 0 0 1-1 0v-1l.004-.062a2 2 0 0 1 0-3.876L11 8.5v-1l.004-.062a2 2 0 0 1 0-3.876L11 3.5v-1Zm.5 4a1 1 0 1 0 0-2 1 1 0 0 0 0 2Zm1 4a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z"/></svg>',
  // platform/dvcs-impl icons/new/cherryPick.svg
  "cherry-pick": '<svg class="inline-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path fill="currentColor" fill-rule="evenodd" d="M6.5 11a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm-2 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm9-3a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm-2 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z"/><path fill="currentColor" fill-rule="evenodd" d="M11.854 1.146a.5.5 0 0 0-.394-.144C8.893 1.216 7.107 2.514 5.93 4.031 4.762 5.537 4.183 7.27 4.006 8.424a.5.5 0 0 0 .988.152c.156-1.012.677-2.58 1.726-3.932.714-.92 1.666-1.736 2.916-2.217l1.197-.554-.682.613c-.514.972-.665 1.996-.613 2.942.076 1.38.584 2.61 1.038 3.337a.5.5 0 0 0 .848-.53c-.379-.607-.822-1.676-.887-2.863-.065-1.171.237-2.439 1.317-3.519a.5.5 0 0 0 0-.707Z"/></svg>',
};

type LogFilterKind = "branch" | "user" | "date" | "paths";

/** FilterComponent (new UI): "Branch ▾" when empty, "Branch: main ×" when set. */
function renderFilterChip(kind: LogFilterKind, label: string, value: string): string {
  const selected = value !== "";
  return `<div class="filter-chip ${selected ? "active" : ""}" id="filter-${kind}" data-filter="${kind}" role="button" tabindex="0"
      aria-haspopup="menu" aria-expanded="false" title="${escapeHtml(selected ? `${label}: ${value}` : `Filter by ${label === "Paths" ? "Paths" : label}`)}">
      <span class="chip-name">${label}${selected ? ":" : ""}</span>${selected ? `<span class="chip-value">${escapeHtml(value)}</span>` : ""}
      <span class="chip-action codicon ${selected ? "codicon-close" : "codicon-chevron-down"}" ${selected ? `data-clear-filter="${kind}" title="Clear" role="button" aria-label="Clear ${label} filter"` : 'aria-hidden="true"'}></span>
    </div>`;
}

function getBranchFilterText(): string {
  return (state.filter.branch ?? []).join(", ");
}

function getUserFilterText(): string {
  return (state.filter.author ?? []).join(", ");
}

function getPathsFilterText(): string {
  return (state.filter.paths ?? []).map((path) => path.split("/").filter(Boolean).pop() || path).join(", ");
}

/** DateFilterPopupComponent.getText */
function getDateFilterText(): string {
  const after = state.filter.dateFrom ? new Date(state.filter.dateFrom) : undefined;
  const before = state.filter.dateTo ? new Date(state.filter.dateTo) : undefined;
  const format = (date: Date) => `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
  if (after && before) return `${format(after)}-${format(before)}`;
  if (after) return `Since ${format(after)}`;
  if (before) return `Until ${format(before)}`;
  return "";
}

function hasNonDefaultGraphOptions(): boolean {
  return state.filter.sortOrder === "date" || Boolean(state.filter.firstParent) || Boolean(state.filter.noMerges);
}

function canCherryPickSelection(): boolean {
  const hashes = state.selectedCommits.size > 1
    ? Array.from(state.selectedCommits)
    : state.selectedCommit ? [state.selectedCommit.hash] : [];
  return hashes.length > 0 && hashes.every((hash) => !state.inCurrentBranchHashes.has(hash));
}

function hasActiveLogFilter(): boolean {
  return Boolean(
    state.filter.branch?.length ||
      state.filter.author?.length ||
      state.filter.text ||
      state.filter.dateFrom ||
      state.filter.dateTo ||
      state.filter.paths?.length,
  );
}

/** Old saved filters stored single strings; the log filter now holds lists. */
function normalizeLogFilter(filter: LogFilter): LogFilter {
  const list = (value: unknown) =>
    Array.isArray(value) ? value.filter((item) => typeof item === "string" && item) as string[]
      : typeof value === "string" && value ? [value] : undefined;
  const branch = list(filter.branch);
  const author = list(filter.author);
  const paths = list(filter.paths);
  return {
    ...filter,
    branch: branch?.length ? branch : undefined,
    author: author?.length ? author : undefined,
    paths: paths?.length ? paths : undefined,
  };
}

function applyLogFilter(change: Partial<LogFilter>): void {
  state.filter = normalizeLogFilter({ ...state.filter, ...change });
  vscode.postMessage({ type: "fetch-log", filter: state.filter });
  render();
}

function rememberRecentFilter(kind: "branch" | "user" | "paths", values: string[]): void {
  if (values.length === 0) return;
  const key = values.join("\n");
  const recent = (state.recentFilters[kind] ?? []).filter((item) => item.join("\n") !== key);
  state.recentFilters = { ...state.recentFilters, [kind]: [values, ...recent].slice(0, 5) };
  persistUiState();
}

/** MultipleValueFilterPopupComponent "Select…": several values, one per line or comma separated. */
async function selectFilterValues(title: string, current: string[], placeholder: string): Promise<string[] | undefined> {
  const values = await showInputDialog({
    title,
    primaryLabel: "OK",
    fields: [{ key: "values", label: "Values separated with commas or new lines", value: current.join(", "), placeholder }],
  });
  if (!values) return undefined;
  return values.values.split(/[\n,]/).map((value) => value.trim()).filter(Boolean);
}

function showBranchFilterPopup(anchor: HTMLElement): void {
  const current = state.filter.branch ?? [];
  const setBranches = (values: string[]) => {
    rememberRecentFilter("branch", values);
    applyLogFilter({ branch: values });
  };
  const value = (name: string): MenuItem => ({
    label: name,
    checked: current.length === 1 && current[0] === name ? true : undefined,
    action: () => setBranches([name]),
  });
  const locals = state.branches.filter((branch) => !branch.remote).map((branch) => branch.name);
  const remotes = state.branches.filter((branch) => branch.remote).map((branch) => branch.name);
  const favorites = [...branchesPane.favorites.local, ...branchesPane.favorites.remote];
  const recent = state.recentFilters.branch ?? [];
  const items: MenuItem[] = [
    {
      label: "Select…",
      action: async () => {
        const values = await selectFilterValues("Filter by Branch", current, "main, origin/main");
        if (values) setBranches(values);
      },
    },
    value("HEAD"),
    ...(recent.length > 0
      ? [{ kind: "submenu", label: "Recent", items: recent.map((values): MenuItem => ({ label: values.join(", "), action: () => setBranches(values) })) } as MenuItem]
      : []),
    ...(favorites.length > 1 ? [{ label: "Favorites", action: () => setBranches(favorites) } as MenuItem] : []),
    ...favorites.map(value),
    { kind: "separator" },
    ...(locals.length > 0 ? [{ kind: "submenu", label: "Local", items: locals.map(value) } as MenuItem] : []),
    ...(remotes.length > 0 ? [{ kind: "submenu", label: "Remote", items: remotes.map(value) } as MenuItem] : []),
    ...(state.tags.length > 0 ? [{ kind: "submenu", label: "Tags", items: state.tags.map((tag) => value(tag.name)) } as MenuItem] : []),
  ];
  showFilterPopup(anchor, items, "branch");
}

function showUserFilterPopup(anchor: HTMLElement): void {
  const current = state.filter.author ?? [];
  const setUsers = (values: string[]) => {
    rememberRecentFilter("user", values);
    applyLogFilter({ author: values });
  };
  const recent = state.recentFilters.user ?? [];
  const items: MenuItem[] = [
    {
      label: "Select…",
      action: async () => {
        const values = await selectFilterValues("Filter by User", current, "me, Alice");
        if (values) setUsers(values);
      },
    },
    ...(state.currentUser ? [{ label: "me", checked: current.length === 1 && current[0] === "me" ? true : undefined, action: () => setUsers(["me"]) } as MenuItem] : []),
    ...(recent.length > 0 ? [{ kind: "group", label: "Recent" } as MenuItem] : []),
    ...recent.map((values): MenuItem => ({ label: values.join(", "), action: () => setUsers(values) })),
    ...(state.authors.length > 0
      ? [{ kind: "separator" } as MenuItem, ...state.authors.map((author): MenuItem => ({
          label: author,
          checked: current.length === 1 && current[0] === author ? true : undefined,
          action: () => setUsers([author]),
        }))]
      : []),
  ];
  showFilterPopup(anchor, items, "user");
}

function showDateFilterPopup(anchor: HTMLElement): void {
  const since = (days: number) => {
    const date = new Date();
    date.setDate(date.getDate() - days);
    applyLogFilter({ dateFrom: date.toISOString(), dateTo: undefined });
  };
  showFilterPopup(anchor, [
    { label: "Select…", action: () => showDateRangeDialog() },
    { label: "Last 24 hours", action: () => since(1) },
    { label: "Last 7 days", action: () => since(7) },
  ], "date");
}

/** DateFilterPopupComponent.SelectAction: "Select Period" with After/Before dates. */
function showDateRangeDialog(): void {
  const toInput = (iso?: string) => {
    if (!iso) return "";
    const date = new Date(iso);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  };
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal-dialog" style="width:360px;max-width:calc(100vw - 24px)">
      <div class="modal-header"><span>Select Period</span><button class="modal-close" id="btn-close-date-range">×</button></div>
      <div class="modal-body"><div class="dialog-cols">
        <div class="dialog-col"><label class="dialog-label" for="date-range-after">After</label><input type="date" class="dialog-input" id="date-range-after" value="${toInput(state.filter.dateFrom)}"></div>
        <div class="dialog-col"><label class="dialog-label" for="date-range-before">Before</label><input type="date" class="dialog-input" id="date-range-before" value="${toInput(state.filter.dateTo)}"></div>
      </div></div>
      <div class="modal-footer"><button class="btn btn-primary" id="btn-apply-date-range">OK</button><button class="btn" id="btn-cancel-date-range">Cancel</button></div>
    </div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.querySelector("#btn-close-date-range")?.addEventListener("click", close);
  overlay.querySelector("#btn-cancel-date-range")?.addEventListener("click", close);
  overlay.querySelector("#btn-apply-date-range")?.addEventListener("click", () => {
    const after = (overlay.querySelector("#date-range-after") as HTMLInputElement).value;
    const before = (overlay.querySelector("#date-range-before") as HTMLInputElement).value;
    const toIso = (value: string, endOfDay: boolean) => {
      if (!value) return undefined;
      const [year, month, day] = value.split("-").map(Number);
      return new Date(year, month - 1, day, endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0).toISOString();
    };
    close();
    applyLogFilter({ dateFrom: toIso(after, false), dateTo: toIso(before, true) });
  });
}

function showPathsFilterPopup(anchor: HTMLElement): void {
  const current = state.filter.paths ?? [];
  const setPaths = (values: string[]) => {
    rememberRecentFilter("paths", values);
    applyLogFilter({ paths: values });
  };
  const recent = state.recentFilters.paths ?? [];
  showFilterPopup(anchor, [
    { label: "Select in Tree…", action: () => vscode.postMessage({ type: "pick-log-filter-paths" }) },
    {
      label: "Select…",
      action: async () => {
        const values = await selectFilterValues("Filter by Paths", current, "src/feature, README.md");
        if (values) setPaths(values);
      },
    },
    ...(recent.length > 0 ? [{ kind: "group", label: "Recent" } as MenuItem] : []),
    ...recent.map((values): MenuItem => ({ label: values.join(", "), action: () => setPaths(values) })),
  ], "paths");
}

function showFilterPopup(anchor: HTMLElement, items: MenuItem[], kind: LogFilterKind): void {
  anchor.setAttribute("aria-expanded", "true");
  const rect = anchor.getBoundingClientRect();
  showContextMenu(rect.left, rect.bottom + 2, items, { caption: `Filter by ${kind}` });
}

function clearLogFilter(kind: LogFilterKind): void {
  if (kind === "branch") applyLogFilter({ branch: undefined });
  else if (kind === "user") applyLogFilter({ author: undefined });
  else if (kind === "date") applyLogFilter({ dateFrom: undefined, dateTo: undefined });
  else applyLogFilter({ paths: undefined });
}

function showLogFilterPopup(kind: LogFilterKind, anchor: HTMLElement): void {
  if (kind === "branch") showBranchFilterPopup(anchor);
  else if (kind === "user") showUserFilterPopup(anchor);
  else if (kind === "date") showDateFilterPopup(anchor);
  else showPathsFilterPopup(anchor);
}

/** VcsLogGraphOptionsChooserGroup: Sort, then Options. */
function showGraphOptionsMenu(anchor: HTMLElement): void {
  anchor.setAttribute("aria-expanded", "true");
  const rect = anchor.getBoundingClientRect();
  showContextMenu(rect.left, rect.bottom + 2, [
    { kind: "group", label: "Sort" },
    {
      label: "Standard",
      description: "Sort commits topologically",
      checked: state.filter.sortOrder !== "date",
      action: () => applyLogFilter({ sortOrder: "topo" }),
    },
    {
      label: "Off",
      description: "Sort commits by date",
      checked: state.filter.sortOrder === "date",
      action: () => applyLogFilter({ sortOrder: "date" }),
    },
    { kind: "group", label: "Options" },
    {
      label: "First Parent",
      description: "Follow only the first parent commit upon seeing a merge commit",
      checked: Boolean(state.filter.firstParent),
      action: () => applyLogFilter({ firstParent: !state.filter.firstParent || undefined }),
    },
    {
      label: "No Merges",
      checked: Boolean(state.filter.noMerges),
      action: () => applyLogFilter({ noMerges: !state.filter.noMerges || undefined }),
    },
  ], { caption: "Graph Options" });
}

function showLogFiltersDialog(): void {
  const trigger = document.getElementById("btn-compact-filters");
  trigger?.setAttribute("aria-expanded", "true");
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal-dialog" style="width:460px;max-width:calc(100vw - 24px)">
      <div class="modal-header"><span>Git Log Filters</span><button class="modal-close" id="btn-close-log-filters">×</button></div>
      <div class="modal-body"><div class="dialog-stack">
        <div><label class="dialog-label" for="dialog-branch-filter">Branch</label><input class="dialog-input" id="dialog-branch-filter" value="${escapeHtml((state.filter.branch ?? []).join(", "))}" placeholder="All"></div>
        <div><label class="dialog-label" for="dialog-user-filter">User</label><input class="dialog-input" id="dialog-user-filter" value="${escapeHtml((state.filter.author ?? []).join(", "))}" placeholder="All"></div>
        <div><label class="dialog-label" for="dialog-path-filter">Paths</label><input class="dialog-input" id="dialog-path-filter" value="${escapeHtml((state.filter.paths ?? []).join(", "))}" placeholder="All"></div>
      </div></div>
      <div class="modal-footer"><button class="btn" id="btn-clear-log-filter-dialog" style="margin-right:auto">Clear All</button><button class="btn btn-primary" id="btn-apply-log-filters">Apply</button><button class="btn" id="btn-cancel-log-filters">Cancel</button></div>
    </div>`;
  document.body.appendChild(overlay);
  const close = () => {
    trigger?.setAttribute("aria-expanded", "false");
    overlay.remove();
  };
  overlay.querySelector("#btn-close-log-filters")?.addEventListener("click", close);
  overlay.querySelector("#btn-cancel-log-filters")?.addEventListener("click", close);
  overlay.querySelector("#btn-clear-log-filter-dialog")?.addEventListener("click", () => {
    close();
    applyLogFilter({ branch: undefined, author: undefined, paths: undefined, dateFrom: undefined, dateTo: undefined, text: undefined });
  });
  overlay.querySelector("#btn-apply-log-filters")?.addEventListener("click", () => {
    const list = (id: string) =>
      (overlay.querySelector(id) as HTMLInputElement).value.split(/[\n,]/).map((value) => value.trim()).filter(Boolean);
    close();
    applyLogFilter({
      branch: list("#dialog-branch-filter"),
      author: list("#dialog-user-filter"),
      paths: list("#dialog-path-filter"),
    });
  });
}

function renderCommitList(): void {
  const container = document.getElementById("commit-list");
  if (!container) return;

  if (state.commits.length === 0) {
    if (state.loading) {
      container.innerHTML = `
        <div class="log-state-view" role="status" aria-live="polite">
          <span class="state-spinner" aria-hidden="true"></span>
          <span>Loading commits…</span>
        </div>`;
      return;
    }
    if (state.errorMessage) {
      container.innerHTML = `
        <div class="log-state-view log-error-state" role="alert">
          <span class="codicon codicon-error" aria-hidden="true"></span>
          <strong>Error loading commits</strong>
          <span>${escapeHtml(state.errorMessage)}</span>
          <button class="btn" id="btn-retry-log">Retry</button>
        </div>`;
      document.getElementById("btn-retry-log")?.addEventListener("click", () => {
        state.errorMessage = "";
        vscode.postMessage({ type: "fetch-log", filter: state.filter });
      });
      return;
    }
    // VcsLogBundle: vcs.log.no.commits.matching.status / vcs.log.reset.filters.status.action,
    // vcs.log.no.commits.status / vcs.log.commit.status.action.
    container.innerHTML = `
      <div class="log-state-view" role="status">
        <span>${hasActiveLogFilter() ? "No commits matching filters" : "No changes committed."}</span>
        ${hasActiveLogFilter()
          ? '<a href="#" class="detail-link" id="btn-empty-clear-filters">Reset filters</a>'
          : '<a href="#" class="detail-link" id="btn-empty-commit">Commit local changes</a>'}
      </div>`;
    document
      .getElementById("btn-empty-clear-filters")
      ?.addEventListener("click", (event) => {
        event.preventDefault();
        state.filter = { sortOrder: state.filter.sortOrder || "topo" };
        vscode.postMessage({ type: "fetch-log", filter: state.filter });
        render();
      });
    document.getElementById("btn-empty-commit")?.addEventListener("click", (event) => {
      event.preventDefault();
      vscode.postMessage({ type: "open-commit-tool-window" });
    });
    return;
  }

  // Virtual scroll container
  const totalHeight =
    state.commits.length * ROW_HEIGHT + (state.hasMore ? 36 : 0);
  container.innerHTML = `
    <div class="commit-list-header">
      <div class="col-subject">Subject</div>
      ${state.showAuthorColumn ? `<div class="col-author" style="width:${state.columnWidths.author}px;min-width:${state.columnWidths.author}px">Author</div><div class="col-resizer" data-col="author"></div>` : ""}
      ${state.showDateColumn ? `<div class="col-date" style="width:${state.columnWidths.date}px;min-width:${state.columnWidths.date}px">Date</div><div class="col-resizer" data-col="date"></div>` : ""}
      ${state.showHashColumn ? `<div class="col-hash" style="width:${state.columnWidths.hash}px;min-width:${state.columnWidths.hash}px">Hash</div><div class="col-resizer" data-col="hash"></div>` : ""}
    </div>
    <div class="virtual-scroll" id="virtual-scroll" tabindex="0" role="listbox" aria-label="Git commits" aria-multiselectable="true"${state.selectedCommit ? ` aria-activedescendant="commit-row-${escapeHtml(state.selectedCommit.hash)}"` : ""} style="overflow-y: auto;">
      <div class="scroll-content" style="height: ${totalHeight}px; position: relative;">
      </div>
    </div>
  `;

  _scrollEl = document.getElementById("virtual-scroll")!;
  _contentEl = _scrollEl.querySelector(".scroll-content")!;
  _scrollEl.scrollTop = Math.max(0, state.logScrollTop);

  _scrollEl.addEventListener("scroll", () => {
    state.logScrollTop = _scrollEl?.scrollTop || 0;
    renderVisible();
  });

  // Keyboard navigation
  _scrollEl.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const delta = e.key === "ArrowDown" ? 1 : -1;
      const start = state.selectedIndex < 0 ? (delta > 0 ? -1 : state.commits.length) : state.selectedIndex;
      const newIdx = Math.max(0, Math.min(state.commits.length - 1, start + delta));
      if (e.shiftKey && state.selectedIndex >= 0) {
        // JTable selection: Shift extends the range from the anchor row.
        const anchor = _lastClickedIndex >= 0 ? _lastClickedIndex : state.selectedIndex;
        _lastClickedIndex = anchor;
        state.selectedCommits.clear();
        for (let i = Math.min(anchor, newIdx); i <= Math.max(anchor, newIdx); i++) {
          state.selectedCommits.add(state.commits[i].hash);
        }
      } else if (!e.metaKey && !e.ctrlKey) {
        state.selectedCommits.clear();
        _lastClickedIndex = newIdx;
      }
      selectCommit(state.commits[newIdx].hash);
      ensureRowVisible(newIdx);
      updateMultiSelectVisuals();
    } else if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      // Vcs.Log.GoToParent (→) / Vcs.Log.GoToChild (←)
      e.preventDefault();
      goToAdjacentCommit(e.key === "ArrowRight");
    } else if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "a") {
      // Select all loaded rows.
      e.preventDefault();
      state.selectedCommits = new Set(state.commits.map((commit) => commit.hash));
      if (!state.selectedCommit && state.commits.length > 0) selectCommit(state.commits[0].hash);
      else renderCommitDetail();
      updateMultiSelectVisuals();
    } else if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "c") {
      e.preventDefault();
      copySelectedCommitRows();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      const newIdx = e.key === "Home" ? 0 : state.commits.length - 1;
      state.selectedCommits.clear();
      selectCommit(state.commits[newIdx].hash);
      ensureRowVisible(newIdx);
    } else if (e.key === "PageDown" || e.key === "PageUp") {
      e.preventDefault();
      const visibleRows = Math.max(1, Math.floor(_scrollEl!.clientHeight / ROW_HEIGHT) - 1);
      const delta = e.key === "PageDown" ? visibleRows : -visibleRows;
      const newIdx = Math.max(0, Math.min(state.commits.length - 1, Math.max(0, state.selectedIndex) + delta));
      state.selectedCommits.clear();
      selectCommit(state.commits[newIdx].hash);
      ensureRowVisible(newIdx);
    } else if (e.key === "Enter" && state.selectedCommit) {
      e.preventDefault();
      openCommitFirstDiff(state.selectedCommit.hash);
    } else if ((e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) && state.selectedCommit) {
      e.preventDefault();
      const row = _contentEl?.querySelector<HTMLElement>(`.commit-row[data-hash="${CSS.escape(state.selectedCommit.hash)}"]`);
      const rect = row?.getBoundingClientRect();
      if (state.fileHistoryMode) {
        showFileHistoryContextMenu({ clientX: rect?.left ?? 16, clientY: rect?.bottom ?? 36 } as MouseEvent, state.selectedCommit.hash);
      } else {
        showCommitContextMenuAt(rect?.left ?? 16, rect?.bottom ?? 36, state.selectedCommit.hash);
      }
    }
  });

  renderVisible();

  // Setup column resize
  setupColumnResize();
}

function renderVisible(): void {
  if (!_scrollEl || !_contentEl) return;
  _subjectColumnWidth =
    document.querySelector<HTMLElement>(".commit-list-header .col-subject")?.offsetWidth || _scrollEl.clientWidth;
  const scrollTop = _scrollEl.scrollTop;
  const viewHeight = _scrollEl.clientHeight;
  const startIdx = Math.floor(scrollTop / ROW_HEIGHT);
  const endIdx = Math.min(
    startIdx + Math.ceil(viewHeight / ROW_HEIGHT) + 5,
    state.commits.length,
  );

  const rows: string[] = [];
  for (let i = startIdx; i < endIdx; i++) {
    const commit = state.commits[i];
    const isSelected = state.selectedCommit?.hash === commit.hash;
    rows.push(renderCommitRow(commit, i, isSelected));
  }

  // IntelliJ has no "Load More" button: the next page is requested as the
  // last loaded rows come into view.
  if (state.hasMore) {
    const loadMoreY = state.commits.length * ROW_HEIGHT;
    rows.push(`
      <div class="load-more-row" style="position: absolute; top: ${loadMoreY}px; height: 36px; left: 0; right: 0;" role="status">
        <span class="codicon codicon-loading codicon-modifier-spin" aria-hidden="true"></span>
        <span>Loading more commits…</span>
      </div>
    `);
    const prefetchRows = Math.ceil(viewHeight / ROW_HEIGHT) * 2;
    if (!state.loadingMore && endIdx >= state.commits.length - prefetchRows) {
      state.loadingMore = true;
      vscode.postMessage({
        type: "fetch-more-log",
        offset: state.commits.length,
        filter: state.filter,
      });
    }
  }

  _contentEl.innerHTML = rows.join("");
  const activeRow = state.selectedCommit
    ? _contentEl.querySelector<HTMLElement>(
        `#commit-row-${CSS.escape(state.selectedCommit.hash)}`,
      )
    : null;
  if (activeRow) {
    _scrollEl.setAttribute("aria-activedescendant", activeRow.id);
  } else {
    _scrollEl.removeAttribute("aria-activedescendant");
  }

  // Re-apply multi-select visual state — renderCommitRow only emits .selected,
  // so newly-rendered rows would otherwise lose .multi-selected on scroll/drag.
  if (state.selectedCommits.size > 0) {
    updateMultiSelectVisuals();
  }

  // Attach click handlers
  _contentEl.querySelectorAll(".commit-row").forEach((row) => {
    row.addEventListener("mousedown", (e) => {
      const hash = (row as HTMLElement).dataset.hash!;
      const evt = e as MouseEvent;
      // Only handle left mouse button; ignore right-click (button=2)
      if (evt.button !== 0) return;
      const idx = state.commits.findIndex((c) => c.hash === hash);

      if (evt.shiftKey && _lastClickedIndex >= 0) {
        // Shift+click: range select from last clicked to current
        e.preventDefault();
        const start = Math.min(_lastClickedIndex, idx);
        const end = Math.max(_lastClickedIndex, idx);
        if (!evt.ctrlKey && !evt.metaKey) {
          state.selectedCommits.clear();
        }
        for (let i = start; i <= end; i++) {
          state.selectedCommits.add(state.commits[i].hash);
        }
        selectCommit(hash);
        updateMultiSelectVisuals();
      } else if (evt.ctrlKey || evt.metaKey) {
        // Cmd/Ctrl+click: toggle single item in multi-select, start drag mode
        e.preventDefault();
        // When entering multi-select from a single selection, seed the
        // anchor commit so the previously-selected row is preserved.
        if (
          state.selectedCommits.size === 0 &&
          state.selectedCommit &&
          state.selectedCommit.hash !== hash
        ) {
          state.selectedCommits.add(state.selectedCommit.hash);
        }
        if (state.selectedCommits.has(hash)) {
          state.selectedCommits.delete(hash);
        } else {
          state.selectedCommits.add(hash);
        }
        _lastClickedIndex = idx;
        _isDragSelecting = true;
        selectCommit(hash);
        updateMultiSelectVisuals();
      } else {
        // Normal click
        state.selectedCommits.clear();
        _lastClickedIndex = idx;
        selectCommit(hash);
        updateMultiSelectVisuals();
      }
    });
    // Cmd+drag: select rows as mouse moves over them
    row.addEventListener("mouseenter", (e) => {
      if (!_isDragSelecting) return;
      const evt = e as MouseEvent;
      if (!(evt.buttons & 1)) {
        _isDragSelecting = false;
        return;
      }
      const hash = (row as HTMLElement).dataset.hash!;
      state.selectedCommits.add(hash);
      selectCommit(hash);
      row.classList.add("multi-selected");
    });
    row.addEventListener("dblclick", () => {
      const hash = (row as HTMLElement).dataset.hash!;
      openCommitFirstDiff(hash);
    });
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const hash = (row as HTMLElement).dataset.hash!;
      if (!state.selectedCommits.has(hash) && state.selectedCommit?.hash !== hash) {
        state.selectedCommits.clear();
        selectCommit(hash);
      }
      if (state.fileHistoryMode) showFileHistoryContextMenu(e as MouseEvent, hash);
      else showCommitContextMenu(e as MouseEvent, hash);
    });
  });
}

function openCommitFirstDiff(hash: string): void {
  if (state.selectedCommit?.hash === hash && !state.detailLoading && state.selectedFiles.length > 0) {
    // File history: Diff.ShowDiff opens the history file's change.
    const file = (state.fileHistoryMode && getHistoryFileChange(state.selectedFiles)) || state.selectedFiles[0];
    openDetailFileDiff(hash, file.path, state.selectedFiles);
    return;
  }
  state.pendingAction = { kind: "diff-first-file", hash };
  selectCommit(hash);
}

// End Cmd+drag on mouseup anywhere
document.addEventListener("mouseup", () => {
  _isDragSelecting = false;
});

function updateMultiSelectVisuals(): void {
  _contentEl?.querySelectorAll(".commit-row").forEach((r) => {
    const h = (r as HTMLElement).dataset.hash!;
    r.classList.toggle("multi-selected", state.selectedCommits.has(h));
    r.setAttribute(
      "aria-selected",
      state.selectedCommits.has(h) || state.selectedCommit?.hash === h
        ? "true"
        : "false",
    );
  });
}

// Compute the set of visible commits reachable from the current branch's tip.
// Mirrors IntelliJ's CurrentBranchHighlighter: BFS from HEAD through parents,
// constrained to commits actually loaded in the log. Out-of-window ancestors
// won't be tagged, but that's acceptable visual approximation.
function recomputeInCurrentBranch(): void {
  const set = new Set<string>();
  if (state.commits.length === 0 || !state.currentBranch) {
    state.inCurrentBranchHashes = set;
    return;
  }
  const byHash = new Map<string, CommitInfo>();
  for (const c of state.commits) byHash.set(c.hash, c);

  // Find HEAD's full hash from the visible log first (commit ref typed "head").
  // That avoids a hash-format mismatch — branches API returns 7-char short
  // hashes (`%(objectname:short)`), but commit.hash is the full 40-char SHA.
  let headHash: string | undefined = state.commits.find((c) =>
    c.refs.some((r) => r.type === "head"),
  )?.hash;

  // Fallback 1: a local-branch ref matching state.currentBranch.
  if (!headHash) {
    headHash = state.commits.find((c) =>
      c.refs.some((r) => r.type === "local" && r.name === state.currentBranch),
    )?.hash;
  }

  // Fallback 2: prefix-match the short hash from BranchInfo.
  if (!headHash) {
    const shortHead = state.branches.find(
      (b) => b.name === state.currentBranch,
    )?.lastCommitHash;
    if (shortHead) {
      headHash = state.commits.find((c) => c.hash.startsWith(shortHead))?.hash;
    }
  }

  if (!headHash) {
    state.inCurrentBranchHashes = set;
    return;
  }

  const stack: string[] = [headHash];
  while (stack.length > 0) {
    const h = stack.pop()!;
    if (set.has(h)) continue;
    set.add(h);
    const c = byHash.get(h);
    if (!c) continue;
    for (const p of c.parents) {
      if (!set.has(p)) stack.push(p);
    }
  }
  state.inCurrentBranchHashes = set;
}

// Highlight is suppressed when the user explicitly filters to the current
// branch — every visible commit would be in HEAD, so the tint adds no info.
function shouldHighlightCurrentBranch(): boolean {
  if (!state.highlightCurrentBranch) return false;
  if (!state.currentBranch) return false;
  if (state.inCurrentBranchHashes.size === 0) return false;
  // CurrentBranchHighlighter.update: a single filtered branch that is HEAD or the current branch.
  const branches = state.filter.branch ?? [];
  if (branches.length === 1 && (branches[0] === "HEAD" || branches[0] === state.currentBranch)) {
    return false;
  }
  return true;
}

/** Date column value: commit time with "Commit Timestamp", author time otherwise. */
function getDisplayTimestamp(commit: CommitInfo): number {
  return state.preferCommitDate ? commit.commitTimestamp : commit.authorTimestamp;
}

function ensureRowVisible(index: number): void {
  if (!_scrollEl) return;
  const rowTop = index * ROW_HEIGHT;
  const rowBottom = rowTop + ROW_HEIGHT;
  const viewTop = _scrollEl.scrollTop;
  const viewBottom = viewTop + _scrollEl.clientHeight;
  if (rowTop < viewTop) {
    _scrollEl.scrollTop = rowTop;
  } else if (rowBottom > viewBottom) {
    _scrollEl.scrollTop = rowBottom - _scrollEl.clientHeight;
  }
}

// ── Reference labels (IntelliJ LabelPainter / GitRefManager.groupForTable) ──

type RefLabelGroup = { name: string; refs: RefTag[]; detached?: boolean };
type RefLabelPresentation = { text: string; colors: string[]; detached?: boolean; title: string };

const REF_TYPE_ORDER: Record<RefTag["type"], number> = { head: 0, local: 1, remote: 2, tag: 3 };
const REF_LABEL_MAX_LENGTH = 22;
const REF_LABEL_SIDE_PADDING = 4;
const REF_LABEL_MIDDLE_PADDING = 12;
const REF_LABEL_COMPACT_MIDDLE_PADDING = 6;
const REF_LABEL_ICON_SIZE = 14;
const REF_LABEL_FONT_SIZE = 11;

function refTypeColor(type: RefTag["type"]): string {
  return `var(--ig-ref-${type})`;
}

function isDetachedHead(): boolean {
  // "" means the branch is unknown (not loaded yet, or the Compare tab), not detached.
  return state.currentBranch === "HEAD";
}

/** GitRefManager.groupForTable: tracked pairs, current branch, then the rest. */
function groupRefsForTable(refs: RefTag[], compact: boolean, showTagNames: boolean): RefLabelGroup[] {
  if (refs.length === 0) return [];
  const sorted = refs
    .map((ref, index) => ({ ref, index }))
    .sort((a, b) => REF_TYPE_ORDER[a.ref.type] - REF_TYPE_ORDER[b.ref.type] || a.index - b.index)
    .map(({ ref }) => ref);
  const headRefs = sorted.filter((ref) => ref.type === "head");
  const locals = sorted.filter((ref) => ref.type === "local");
  const remotes = sorted.filter((ref) => ref.type === "remote");
  const tags = sorted.filter((ref) => ref.type === "tag");

  const tracked: RefLabelGroup[] = [];
  for (const local of [...locals]) {
    const upstream = state.branches.find((branch) => !branch.remote && branch.name === local.name)?.upstream;
    const remote =
      (upstream ? remotes.find((ref) => ref.name === upstream) : undefined) ??
      remotes.find((ref) => ref.remote && ref.name === `${ref.remote}/${local.name}`);
    if (!remote) continue;
    locals.splice(locals.indexOf(local), 1);
    remotes.splice(remotes.indexOf(remote), 1);
    tracked.push({ name: `${remote.remote ?? remote.name.split("/")[0]} & ${local.name}`, refs: [local, remote] });
  }
  const currentIndex = locals.findIndex((ref) => ref.name === state.currentBranch);
  const current = currentIndex >= 0 ? locals.splice(currentIndex, 1)[0] : undefined;
  const base: RefLabelGroup[] = [...(current ? [{ name: current.name, refs: [current] }] : []), ...tracked];

  // SimpleRefGroup.buildGroups
  const rest = [...locals, ...remotes, ...tags];
  let groups: RefLabelGroup[];
  if (rest.length === 0) {
    groups = base;
  } else if (compact) {
    groups = base.length === 0
      ? [{ name: rest[0].type !== "tag" || showTagNames ? rest[0].name : "", refs: rest }]
      : [{ name: base[0].name, refs: [...base.flatMap((group) => group.refs), ...rest] }];
  } else {
    groups = [
      ...base,
      ...[...locals, ...remotes].map((ref) => ({ name: ref.name, refs: [ref] })),
      ...(tags.length > 0 ? [{ name: showTagNames ? tags[0].name : "", refs: tags }] : []),
    ];
  }

  if (headRefs.length === 0) return groups;
  if (isDetachedHead()) return [{ name: "Detached HEAD", refs: headRefs, detached: true }, ...groups];
  if (groups.length === 0) return [{ name: "", refs: headRefs }];
  groups[0] = { name: groups[0].name, refs: [...headRefs, ...groups[0].refs] };
  return groups;
}

/** SimpleRefGroup.getColors: one color per ref type, doubled when the type repeats. */
function refGroupColors(refs: RefTag[]): string[] {
  const counts = new Map<RefTag["type"], number>();
  for (const ref of refs) counts.set(ref.type, (counts.get(ref.type) ?? 0) + 1);
  return Array.from(counts.entries()).flatMap(([type, count]) =>
    count > 1 ? [refTypeColor(type), refTypeColor(type)] : [refTypeColor(type)],
  );
}

const REF_TAG_PATH =
  "M13.4495 7.5001L7.01028 13.9394C6.81502 14.1347 6.49843 14.1347 6.30317 13.9394L2.06053 9.69679" +
  "C1.86527 9.50152 1.86527 9.18494 2.06053 8.98968L8.49978 2.55035C8.61106 2.43907 8.76824 2.38667 8.92404 2.40893" +
  "L12.6363 2.93926C12.8563 2.97069 13.0292 3.14354 13.0606 3.36352L13.5909 7.07584" +
  "C13.6132 7.23163 13.5608 7.38882 13.4495 7.5001Z";

function refIconWidth(colorCount: number, size = REF_LABEL_ICON_SIZE): number {
  return Math.round((6.25 + 2 * (Math.max(1, colorCount) - 1)) * (size / 6.25));
}

/** LabelIcon.paintTagsForNewUi: overlapping tag outlines, the front one with a dot. */
function renderRefIcon(colors: string[], size = REF_LABEL_ICON_SIZE): string {
  const count = Math.max(1, colors.length);
  const step = (2 * 16) / 6.25;
  const parts: string[] = [];
  for (let i = 0; i < count; i++) {
    const color = colors[count - 1 - i] ?? "var(--ig-ref-tag)";
    const last = i === count - 1;
    parts.push(
      `<path transform="translate(${(step * i).toFixed(2)} 0)" d="${REF_TAG_PATH}" class="ref-icon-fill" stroke="${color}" stroke-width="1" stroke-linejoin="round"/>`,
    );
    if (last) {
      parts.push(`<circle cx="${(step * i + 10.5).toFixed(2)}" cy="5.5" r="1" fill="${color}"/>`);
    } else {
      const maskX = step * i + step - Math.SQRT2;
      parts.push(
        `<path transform="translate(${maskX.toFixed(2)} 0)" d="${REF_TAG_PATH}" class="ref-icon-mask" stroke-width="1" stroke-linejoin="round"/>`,
      );
    }
  }
  const viewWidth = 16 + step * (count - 1);
  return `<svg class="ref-icon" width="${refIconWidth(count, size)}" height="${size}" viewBox="0 0 ${viewWidth.toFixed(2)} 16" aria-hidden="true" focusable="false">${parts.join("")}</svg>`;
}

let _measureContext: CanvasRenderingContext2D | null | undefined;
let _measureFontFamily = "";

function measureTextWidth(text: string, fontSize: number): number {
  if (!text) return 0;
  if (_measureContext === undefined) {
    try {
      _measureContext = document.createElement("canvas").getContext("2d");
      _measureFontFamily = getComputedStyle(document.body).fontFamily || "sans-serif";
    } catch {
      _measureContext = null;
    }
  }
  if (!_measureContext) return text.length * fontSize * 0.55;
  _measureContext.font = `${fontSize}px ${_measureFontFamily}`;
  return _measureContext.measureText(text).width;
}

/** LabelPainter.shortenRefName + VcsLogUiUtil.shortenTextToFit. */
function shortenRefName(refName: string, availableWidth: number): string {
  if (measureTextWidth(refName, REF_LABEL_FONT_SIZE) <= availableWidth || refName.length <= REF_LABEL_MAX_LENGTH) {
    return refName;
  }
  let name = refName;
  const separatorIndex = name.indexOf("/");
  if (separatorIndex > 2) name = `..${name.slice(separatorIndex)}`;
  const withEllipsis = (length: number) => (name.length <= length ? name : `${name.slice(0, length - 1)}…`);
  if (availableWidth > 0) {
    if (measureTextWidth(name, REF_LABEL_FONT_SIZE) <= availableWidth) return name;
    for (let length = name.length; length > REF_LABEL_MAX_LENGTH; length--) {
      const candidate = withEllipsis(length);
      if (measureTextWidth(candidate, REF_LABEL_FONT_SIZE) <= availableWidth) return candidate;
    }
  }
  return withEllipsis(REF_LABEL_MAX_LENGTH);
}

/** LabelPainter.calculatePresentation: fits groups into `availableWidth`, merging the overflow into one icon. */
function presentRefLabels(refs: RefTag[], availableWidth: number, compact: boolean): RefLabelPresentation[] {
  const groups = groupRefsForTable(refs, compact, state.showTagNames);
  if (groups.length === 0) return [];
  const middle = compact ? REF_LABEL_COMPACT_MIDDLE_PADDING : REF_LABEL_MIDDLE_PADDING;
  const result: RefLabelPresentation[] = [];
  const titleOf = (group: RefLabelGroup) => group.refs.map((ref) => ref.name).join(", ");
  let remaining = availableWidth - REF_LABEL_SIDE_PADDING * 2;
  const detached = groups[0].detached ? groups.shift()! : undefined;
  if (detached) {
    result.push({ text: detached.name, colors: [], detached: true, title: "Detached HEAD" });
    remaining -= 16 + measureTextWidth(detached.name, REF_LABEL_FONT_SIZE) + middle;
  }
  let used = 0;
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    const colors = refGroupColors(group.refs);
    const isLast = i === groups.length - 1;
    const doNotFit = !compact && !isLast
      ? refIconWidth(refGroupColors(groups.slice(i + 1).flatMap((g) => g.refs)).length)
      : 0;
    let width = used + refIconWidth(colors.length) + (isLast ? 0 : middle);
    const text = shortenRefName(group.name, remaining - width - doNotFit);
    width += text ? measureTextWidth(text, REF_LABEL_FONT_SIZE) + 1 : 0;
    if (!compact && remaining - width - doNotFit < 0) {
      const rest = groups.slice(i);
      result.push({
        text: result.length === 0 || (detached && result.length === 1) ? text : "",
        colors: refGroupColors(rest.flatMap((g) => g.refs)),
        title: rest.map(titleOf).join(", "),
      });
      break;
    }
    result.push({ text, colors, title: titleOf(group) });
    used = width;
  }
  return result;
}

function renderRefLabelPresentations(labels: RefLabelPresentation[], compact: boolean): string {
  if (labels.length === 0) return "";
  return `<span class="ref-labels${compact ? " compact" : ""}">${labels
    .map((label) =>
      label.detached
        ? `<span class="ref-label detached" title="${escapeHtml(label.title)}"><span class="codicon codicon-warning" aria-hidden="true"></span><span class="ref-name">${escapeHtml(label.text)}</span></span>`
        : `<span class="ref-label" title="${escapeHtml(label.title)}">${renderRefIcon(label.colors)}${label.text ? `<span class="ref-name">${escapeHtml(label.text)}</span>` : ""}</span>`,
    )
    .join("")}</span>`;
}

/** Labels for one commit row; `availableWidth` follows GraphCommitCellRenderer.getAvailableWidth. */
function renderRefTags(refs: RefTag[], availableWidth = Number.POSITIVE_INFINITY): string {
  return renderRefLabelPresentations(presentRefLabels(refs, availableWidth, state.compactRefs), state.compactRefs);
}

// ── Commit graph painting (SimpleGraphCellPainter / HeadNodePainter) ──
// PaintParameters are defined for a 22px row and scale with the row height;
// values below are the 26px new UI row aligned like PaintUtil does at 2x.
const GRAPH_ELEMENT_WIDTH = 18.5;
const GRAPH_ELEMENT_CENTER = 9;
const GRAPH_ROW_CENTER = 13;
const GRAPH_LINE_WIDTH = 1.5;
const GRAPH_CIRCLE_RADIUS = 4.25;
const GRAPH_HEAD_RADIUS = 6.75;
const GRAPH_HEAD_DELTA = 2;
const GRAPH_TEXT_GAP = Math.floor((2 * ROW_HEIGHT) / 22);
const GRAPH_ARROW_LENGTH = 0.3 * ROW_HEIGHT;
const GRAPH_ARROW_COS = Math.sqrt(0.7);
const GRAPH_ARROW_SIN = Math.sqrt(1 - 0.7);

/** VersionControl.Log.Graph.saturation / brightness of the Islands themes. */
function graphPaletteColor(colorId: number): string {
  const light = document.body.classList.contains("vscode-light") ||
    document.body.classList.contains("vscode-high-contrast-light");
  return graphColor(colorId, 0.6, light ? 0.7 : 0.6);
}

function graphX(position: number): number {
  return GRAPH_ELEMENT_WIDTH * position + GRAPH_ELEMENT_CENTER;
}

function graphPixelWidth(row: GraphRow | undefined): number {
  return Math.floor((row?.width ?? 1) * GRAPH_ELEMENT_WIDTH) + GRAPH_TEXT_GAP;
}

function renderGraphSvg(row: GraphRow, isHead: boolean): string {
  const parts: string[] = [];
  const fmt = (value: number) => Number(value.toFixed(2));
  const arrowGap = GRAPH_CIRCLE_RADIUS / 2 + 1;
  for (const line of row.lines) {
    const color = graphPaletteColor(line.color);
    const x1 = graphX(line.from);
    const y1 = GRAPH_ROW_CENTER;
    let x2: number;
    let y2: number;
    let tipX: number;
    let tipY: number;
    if (line.terminal || line.from === line.to) {
      x2 = x1;
      y2 = line.dir === 1 ? (line.terminal ? ROW_HEIGHT - arrowGap : ROW_HEIGHT) : line.terminal ? arrowGap : 0;
      tipX = x2;
      tipY = y2;
    } else {
      // Non-vertical edges are painted twice as long so the halves of both rows meet.
      x2 = graphX(line.to);
      y2 = GRAPH_ROW_CENTER + line.dir * ROW_HEIGHT;
      tipX = (x1 + x2) / 2;
      tipY = (y1 + y2) / 2;
    }
    parts.push(`<line x1="${fmt(x1)}" y1="${y1}" x2="${fmt(x2)}" y2="${fmt(y2)}" stroke="${color}" stroke-width="${GRAPH_LINE_WIDTH}" stroke-linecap="round"/>`);
    if (line.arrow) {
      const dx = x1 - tipX;
      const dy = y1 - tipY;
      const length = Math.hypot(dx, dy) || 1;
      for (const sin of [GRAPH_ARROW_SIN, -GRAPH_ARROW_SIN]) {
        const sx = (GRAPH_ARROW_LENGTH * dx) / length;
        const sy = (GRAPH_ARROW_LENGTH * dy) / length;
        const ax = sx * GRAPH_ARROW_COS - sy * sin + tipX;
        const ay = sx * sin + sy * GRAPH_ARROW_COS + tipY;
        parts.push(`<line x1="${fmt(tipX)}" y1="${fmt(tipY)}" x2="${fmt(ax)}" y2="${fmt(ay)}" stroke="${color}" stroke-width="${GRAPH_LINE_WIDTH}" stroke-linecap="round"/>`);
      }
    }
  }
  const cx = graphX(row.node);
  const nodeColor = graphPaletteColor(row.color);
  if (isHead) {
    parts.push(
      `<circle cx="${cx}" cy="${GRAPH_ROW_CENTER}" r="${GRAPH_HEAD_RADIUS}" fill="${nodeColor}"/>`,
      `<circle class="graph-head-gap" cx="${cx}" cy="${GRAPH_ROW_CENTER}" r="${GRAPH_HEAD_RADIUS - GRAPH_HEAD_DELTA}"/>`,
      `<circle cx="${cx}" cy="${GRAPH_ROW_CENTER}" r="${GRAPH_HEAD_RADIUS - 2 * GRAPH_HEAD_DELTA}" fill="${nodeColor}"/>`,
    );
  } else {
    parts.push(`<circle cx="${cx}" cy="${GRAPH_ROW_CENTER}" r="${GRAPH_CIRCLE_RADIUS}" fill="${nodeColor}"/>`);
  }
  return `<svg class="graph-svg" width="${graphPixelWidth(row)}" height="${ROW_HEIGHT}" aria-hidden="true" focusable="false">${parts.join("")}</svg>`;
}

function isMyCommit(commit: CommitInfo): boolean {
  const user = state.currentUser;
  if (!user || !state.highlightMyCommits || state.authors.length <= 1) return false;
  // VcsLogCommitsHighlighter: off while the log is already filtered by "me".
  const authors = state.filter.author ?? [];
  if (authors.length > 0 && authors.every((author) => author === "me")) return false;
  return isSameVcsUser(commit.authorName, commit.authorEmail, user.name, user.email);
}

function renderCommitRow(
  commit: CommitInfo,
  _index: number,
  isSelected: boolean,
): string {
  const y = _index * ROW_HEIGHT;
  const isHeadCommit = commit.refs.some((ref) => ref.type === "head");
  const graphWidth = graphPixelWidth(commit.graphRow);
  const graphSvg = commit.graphRow ? renderGraphSvg(commit.graphRow, isHeadCommit) : "";

  // GraphCommitCellRenderer.getAvailableWidth: labels get the free space
  // (compact: at most a third of the column), otherwise up to half of it.
  const textAndLabelsWidth = Math.max(0, _subjectColumnWidth - graphWidth);
  const freeSpace = textAndLabelsWidth - measureTextWidth(commit.subject, 12);
  const labelsWidth = Math.max(0, state.compactRefs
    ? Math.min(freeSpace, textAndLabelsWidth / 3)
    : Math.max(freeSpace, Math.max(textAndLabelsWidth / 2, textAndLabelsWidth - 80)));
  const refTags = renderRefTags(commit.refs, labelsWidth);
  const sigBadge = renderSignatureBadge(commit);

  const date = formatDate(getDisplayTimestamp(commit));
  const searchQ = state.filter.text || "";

  const inCurrentBranch =
    shouldHighlightCurrentBranch() &&
    state.inCurrentBranchHashes.has(commit.hash);
  // MergeCommitsHighlighter / CherryPickedCommitsHighlighter: unmatched foreground.
  const unmatched =
    (state.highlightMergeCommits && commit.parents.length >= 2) ||
    (state.cherryHighlightEnabled && state.cherryPickedHashes.has(commit.hash));
  const rowClasses = [
    "commit-row",
    isSelected ? "selected" : "",
    inCurrentBranch ? "in-current-branch" : "",
    unmatched ? "unmatched" : "",
  ].filter(Boolean).join(" ");
  const author = getAuthorPresentation(commit);

  return `
    <div class="${rowClasses}" id="commit-row-${escapeHtml(commit.hash)}"
      data-hash="${commit.hash}"
      role="option" aria-selected="${isSelected || state.selectedCommits.has(commit.hash) ? "true" : "false"}"
      style="position: absolute; top: ${y}px; height: ${ROW_HEIGHT}px; left: 0; right: 0;">
      <div class="col-subject">
        <span class="subject-graph" style="width:${graphWidth}px">${graphSvg}</span>
        ${state.labelsLeftAligned ? refTags : ""}
        ${sigBadge}
        <span class="commit-subject" title="${escapeHtml(commit.subject)}">${highlightText(commit.subject, searchQ)}</span>
        ${state.labelsLeftAligned ? "" : refTags}
      </div>
      ${state.showAuthorColumn ? `<div class="col-author${isMyCommit(commit) ? " my-commit" : ""}" style="width:${state.columnWidths.author}px;min-width:${state.columnWidths.author}px" title="${escapeHtml(author)}">
        ${highlightText(author, searchQ)}
      </div>` : ""}
      ${state.showDateColumn ? `<div class="col-date" style="width:${state.columnWidths.date}px;min-width:${state.columnWidths.date}px">${date}</div>` : ""}
      ${state.showHashColumn ? `<div class="col-hash" style="width:${state.columnWidths.hash}px;min-width:${state.columnWidths.hash}px">${highlightText(commit.shortHash, searchQ)}</div>` : ""}
    </div>
  `;
}

// ── Branches pane (IntelliJ BranchesDashboard: BranchesTree.kt, BranchesTreeModel.kt) ──

type BranchRefKind = "local" | "remote" | "tag";

type BranchesNode = {
  key: string;
  kind: "head" | "top" | "remote-group" | "group" | "ref";
  label: string;
  /** FilteringBranchesTreeBase.getText: the full ref name or the remote name. */
  searchText?: string;
  refKind?: BranchRefKind;
  refName?: string;
  remoteName?: string;
  branch?: BranchInfo;
  tag?: TagInfo;
  current?: boolean;
  favorite?: boolean;
  hasFavorites?: boolean;
  children?: BranchesNode[];
};

/** group.Git.HEAD.Branch.Filter.title */
const HEAD_NODE_LABEL = "HEAD (Current Branch)";
const BRANCHES_TOP_LABELS: Record<BranchRefKind, string> = { local: "Local", remote: "Remote", tag: "Tags" };

const branchesPane = {
  favorites: { local: [] as string[], remote: [] as string[], tag: [] as string[] },
  worktrees: [] as WorktreeInfo[],
  workspaceRoot: "",
  /** BranchesDashboardTreeSelectionHandler.SelectionAction ("On Single Click"). */
  selectionAction: (persistedUiState.branchesSelectionAction ?? "") as "" | "filter" | "navigate",
  groupByDirectory: persistedUiState.branchesGroupByDirectory !== false,
  showTags: persistedUiState.branchesShowTags !== false,
  selectedKeys: new Set<string>(state.selectedBranch ? [state.selectedBranch] : []),
  anchorKey: state.selectedBranch,
  nodesByKey: new Map<string, BranchesNode>(),
  parentByKey: new Map<string, string>(),
  lastPattern: "",
  pendingEditRemote: "",
};

function getBranchesPanePersistedState(): Pick<
  PersistedLogUiState,
  "branchesSelectionAction" | "branchesGroupByDirectory" | "branchesShowTags"
> {
  return {
    branchesSelectionAction: branchesPane.selectionAction,
    branchesGroupByDirectory: branchesPane.groupByDirectory,
    branchesShowTags: branchesPane.showTags,
  };
}

const branchNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** BranchTreeNodeComparator: current, favorites, groups with favorites, groups, the rest. */
function branchNodeWeight(node: BranchesNode): number {
  if (node.kind === "ref" && node.current) return 0;
  if (node.kind === "ref" && node.favorite) return 1;
  if (node.kind === "group" && node.hasFavorites) return 2;
  if (node.kind === "group") return 3;
  return 4;
}

function compareBranchNodes(a: BranchesNode, b: BranchesNode): number {
  return branchNodeWeight(a) - branchNodeWeight(b) ||
    branchNameCollator.compare(a.label, b.label) ||
    (a.label < b.label ? -1 : a.label > b.label ? 1 : 0);
}

function isFavoriteRef(kind: BranchRefKind, name: string): boolean {
  return branchesPane.favorites[kind].includes(name);
}

function isCurrentRef(kind: BranchRefKind, name: string): boolean {
  if (kind === "local") return name === state.currentBranch;
  // GitRepository.isCurrentTag: a tag is current when HEAD is detached on it.
  if (kind === "tag" && state.currentBranch === "HEAD") {
    const tag = state.tags.find((candidate) => candidate.name === name);
    const head = state.commits.find((commit) => commit.refs.some((ref) => ref.type === "head"));
    return Boolean(tag && head && head.hash === tag.hash);
  }
  return false;
}

function makeRefNode(kind: BranchRefKind, refName: string, label: string, branch?: BranchInfo, tag?: TagInfo): BranchesNode {
  return {
    key: `ref:${kind}:${refName}`,
    kind: "ref",
    label,
    searchText: refName,
    refKind: kind,
    refName,
    branch,
    tag,
    current: isCurrentRef(kind, refName),
    favorite: isFavoriteRef(kind, refName),
  };
}

type BranchLeaf = { path: string[]; make: (label: string) => BranchesNode };

/** NodeDescriptorsModel.groupByPrefix: one folder per path segment, recursively. */
function buildDirectoryNodes(leaves: BranchLeaf[], parentKey: string, depth = 0): BranchesNode[] {
  const nodes: BranchesNode[] = [];
  const groups = new Map<string, BranchLeaf[]>();
  for (const leaf of leaves) {
    const segment = leaf.path[depth];
    if (depth >= leaf.path.length - 1) {
      nodes.push(leaf.make(segment));
    } else {
      const group = groups.get(segment);
      if (group) group.push(leaf);
      else groups.set(segment, [leaf]);
    }
  }
  for (const [segment, groupLeaves] of groups) {
    const key = `${parentKey}/dir:${segment}`;
    const children = buildDirectoryNodes(groupLeaves, key, depth + 1);
    nodes.push({
      key,
      kind: "group",
      label: segment,
      children,
      hasFavorites: children.some((child) =>
        (child.kind === "ref" && child.favorite) || (child.kind === "group" && child.hasFavorites)),
    });
  }
  return nodes.sort(compareBranchNodes);
}

function buildRefNodes(kind: BranchRefKind, refs: Array<{ name: string; branch?: BranchInfo; tag?: TagInfo }>, parentKey: string, prefix = ""): BranchesNode[] {
  if (!branchesPane.groupByDirectory) {
    return refs.map((ref) => makeRefNode(kind, ref.name, ref.name, ref.branch, ref.tag)).sort(compareBranchNodes);
  }
  return buildDirectoryNodes(
    refs.map((ref) => ({
      path: ref.name.slice(prefix.length).split("/"),
      make: (label: string) => makeRefNode(kind, ref.name, label, ref.branch, ref.tag),
    })),
    parentKey,
  );
}

/**
 * NodeDescriptorsModel.buildTreeNodes: HEAD, then Local / Remote / Tags.
 * With "Group by Directory" remote branches go under one node per remote.
 */
function buildBranchTree(): BranchesNode[] {
  const tree: BranchesNode[] = [{ key: "head", kind: "head", label: HEAD_NODE_LABEL }];
  const pushTop = (kind: BranchRefKind, children: BranchesNode[]) => {
    if (children.length === 0) return;
    tree.push({ key: `top:${kind}`, kind: "top", refKind: kind, label: BRANCHES_TOP_LABELS[kind], children });
  };

  pushTop("local", buildRefNodes(
    "local",
    state.branches.filter((branch) => !branch.remote).map((branch) => ({ name: branch.name, branch })),
    "top:local",
  ));

  const remoteBranches = state.branches.filter((branch) => Boolean(branch.remote));
  if (branchesPane.groupByDirectory) {
    const byRemote = new Map<string, BranchInfo[]>();
    for (const branch of remoteBranches) {
      const remote = branch.remote!;
      const list = byRemote.get(remote);
      if (list) list.push(branch);
      else byRemote.set(remote, [branch]);
    }
    const remoteGroups: BranchesNode[] = [];
    for (const [remote, branches] of byRemote) {
      const key = `remote:${remote}`;
      remoteGroups.push({
        key,
        kind: "remote-group",
        label: remote,
        searchText: remote,
        remoteName: remote,
        children: buildRefNodes("remote", branches.map((branch) => ({ name: branch.name, branch })), key, `${remote}/`),
      });
    }
    pushTop("remote", remoteGroups.sort(compareBranchNodes));
  } else {
    pushTop("remote", buildRefNodes("remote", remoteBranches.map((branch) => ({ name: branch.name, branch })), "top:remote"));
  }

  if (branchesPane.showTags) {
    pushTop("tag", buildRefNodes("tag", state.tags.map((tag) => ({ name: tag.name, tag })), "top:tag"));
  }
  return tree;
}

// ── Speed search (BranchesTreeMatcher: "*word" per space separated word) ──

type BranchMatchRange = [number, number];

function isBranchWordStart(text: string, index: number): boolean {
  if (index === 0) return true;
  const previous = text[index - 1];
  const char = text[index];
  if (!/[A-Za-z0-9]/.test(previous)) return true;
  if (/[a-z]/.test(previous) && /[A-Z]/.test(char)) return true;
  return /[A-Za-z]/.test(previous) && /[0-9]/.test(char);
}

/**
 * MinusculeMatcher for "*word", case-insensitive: the first fragment may
 * start anywhere, later fragments continue it or start a new word.
 */
function matchBranchWord(text: string, word: string): BranchMatchRange[] | null {
  const lowerText = text.toLowerCase();
  const pattern = word.toLowerCase();
  if (!pattern) return [];
  const match = (patternIndex: number, from: number, first: boolean): BranchMatchRange[] | null => {
    if (patternIndex === pattern.length) return [];
    for (let index = from; index < lowerText.length; index++) {
      if (lowerText[index] !== pattern[patternIndex]) continue;
      if (!first && !isBranchWordStart(text, index)) continue;
      let length = 1;
      while (
        patternIndex + length < pattern.length &&
        index + length < lowerText.length &&
        lowerText[index + length] === pattern[patternIndex + length]
      ) length++;
      for (let fragment = length; fragment >= 1; fragment--) {
        const rest = match(patternIndex + fragment, index + fragment, false);
        if (rest) return [[index, index + fragment], ...rest];
      }
    }
    return null;
  };
  return match(0, 0, true);
}

/** BranchesTreeMatcher: any word may match; the longest match wins. */
function matchBranchText(text: string, pattern: string): BranchMatchRange[] | null {
  const words = pattern.split(" ").map((word) => word.trim()).filter(Boolean);
  if (words.length === 0) return [];
  let best: BranchMatchRange[] | null = null;
  const total = (ranges: BranchMatchRange[]) => ranges.reduce((sum, [start, end]) => sum + end - start, 0);
  for (const word of words) {
    const ranges = matchBranchWord(text, word);
    if (ranges && (!best || total(ranges) > total(best))) best = ranges;
  }
  return best;
}

function branchMatchDegree(text: string, pattern: string, ranges: BranchMatchRange[]): number {
  let degree = ranges.reduce((sum, [start, end]) => sum + (end - start) * 10, 0) - ranges.length;
  if (ranges[0]?.[0] === 0) degree += 100;
  if (text.toLowerCase() === pattern.trim().toLowerCase()) degree += 1000;
  return degree - text.length / 1000;
}

function filterBranchNodes(nodes: BranchesNode[], pattern: string): BranchesNode[] {
  const result: BranchesNode[] = [];
  for (const node of nodes) {
    if (node.kind === "head") {
      // Nodes without text always match (FilteringBranchesTreeBase.getText).
      result.push(node);
    } else if (node.kind === "ref") {
      if (matchBranchText(node.searchText ?? node.label, pattern)) result.push(node);
    } else {
      const children = filterBranchNodes(node.children ?? [], pattern);
      if (children.length > 0) result.push({ ...node, children });
    }
  }
  return result;
}

function highlightBranchLabel(label: string, pattern: string): string {
  if (!pattern.trim()) return escapeHtml(label);
  const ranges = matchBranchText(label, pattern);
  if (!ranges || ranges.length === 0) return escapeHtml(label);
  let html = "";
  let position = 0;
  for (const [start, end] of ranges) {
    html += escapeHtml(label.slice(position, start));
    html += `<span class="branch-search-hit">${escapeHtml(label.slice(start, end))}</span>`;
    position = end;
  }
  return html + escapeHtml(label.slice(position));
}

// ── Rendering ──

function renderBranchesPane(width: number): string {
  const hidden = !state.refsVisible || state.fileHistoryMode;
  const stripe = hidden && !state.fileHistoryMode
    ? `<button class="branches-stripe" id="branches-stripe" title="Branches" aria-label="Show Branches"><span class="codicon codicon-chevron-right"></span><span class="branches-stripe-text">Branches</span></button>`
    : "";
  return `${stripe}
        <aside class="branch-panel" id="branch-panel" style="width:${width}px;min-width:${width}px;max-width:${width}px">
          <div class="branches-toolbar" id="branches-toolbar" role="toolbar" aria-orientation="vertical" aria-label="Branches pane actions">
            <button class="icon-btn" data-branches-action="hide" title="Hide Git Branches"><span class="codicon codicon-chevron-left"></span></button>
            <span class="branches-toolbar-separator" role="separator"></span>
            <button class="icon-btn" data-branches-action="new-branch" title="New Branch"><span class="codicon codicon-add"></span></button>
            <button class="icon-btn" data-branches-action="update" title="Update Selected"><span class="codicon codicon-arrow-down"></span></button>
            <button class="icon-btn" data-branches-action="delete" title="Delete Branch"><span class="codicon codicon-trash"></span></button>
            <button class="icon-btn" data-branches-action="compare" title="Compare with Current"><span class="codicon codicon-diff"></span></button>
            <button class="icon-btn" data-branches-action="fetch" title="Fetch"><span class="codicon codicon-repo-fetch"></span></button>
            <button class="icon-btn" data-branches-action="favorite" title="Mark/Unmark As Favorite"><span class="codicon codicon-star-empty"></span></button>
            <button class="icon-btn" data-branches-action="navigate" title="Navigate Log to Selected Branch Head"><span class="codicon codicon-target"></span></button>
            <span class="branches-toolbar-separator" role="separator"></span>
            <button class="icon-btn" data-branches-action="settings" title="Branches Pane Settings" aria-haspopup="menu"><span class="codicon codicon-gear"></span></button>
            <button class="icon-btn" data-branches-action="expand-all" title="Expand All"><span class="codicon codicon-expand-all"></span></button>
            <button class="icon-btn" data-branches-action="collapse-all" title="Collapse All"><span class="codicon codicon-collapse-all"></span></button>
          </div>
          <div class="branches-main">
            <div class="refs-toolbar" title="${escapeHtml(getPanelSubtitle())}">
              <div class="refs-search-wrap" id="branch-search-wrap">
                <span class="codicon codicon-search"></span>
                <input type="text" class="refs-search" id="branch-search"
                  aria-label="Git branches search" placeholder="Branch or tag" value="${escapeHtml(state.branchSearchText)}">
              </div>
            </div>
            <div class="branch-tree" id="branch-tree" role="tree" aria-multiselectable="true" aria-label="Git branches"></div>
          </div>
        </aside>`;
}

function renderBranchTree(): void {
  const container = document.getElementById("branch-tree");
  if (!container) return;
  const previouslyFocused = document.activeElement instanceof HTMLElement &&
    container.contains(document.activeElement)
    ? document.activeElement.closest<HTMLElement>(".tree-node-label")
    : null;
  const previouslyFocusedKey = previouslyFocused?.dataset.nodeKey;

  const pattern = state.branchSearchText.trim();
  const fullTree = buildBranchTree();
  const tree = pattern ? filterBranchNodes(fullTree, pattern) : fullTree;
  indexBranchNodes(tree);
  const patternChanged = pattern !== branchesPane.lastPattern;
  branchesPane.lastPattern = pattern;
  if (pattern && patternChanged) selectBestBranchMatch(pattern);
  // Drop selected nodes that no longer exist (deleted refs, filtered out).
  for (const key of Array.from(branchesPane.selectedKeys)) {
    if (!branchesPane.nodesByKey.has(key)) branchesPane.selectedKeys.delete(key);
  }

  container.innerHTML = tree.map((node) => renderTreeNode(node, 0, pattern)).join("");
  document.getElementById("branch-search-wrap")?.classList.toggle(
    "no-hits",
    Boolean(pattern) && !tree.some((node) => node.kind !== "head"),
  );

  const visibleLabels = getVisibleBranchTreeLabels(container);
  const restoredLabel = previouslyFocusedKey
    ? visibleLabels.find((label) => label.dataset.nodeKey === previouslyFocusedKey)
    : undefined;
  updateBranchTreeAccessibility(container, restoredLabel);
  if (previouslyFocused && restoredLabel) restoredLabel.focus();
  if (pattern && patternChanged) {
    container.querySelector<HTMLElement>(".tree-node-label.selected")?.scrollIntoView({ block: "nearest" });
  }
  updateBranchesToolbarState();

  container.querySelectorAll<HTMLElement>(".tree-node-label").forEach((label) => {
    label.addEventListener("click", (e) => {
      e.stopPropagation();
      const event = e as MouseEvent;
      if (event.metaKey || event.ctrlKey) {
        toggleBranchSelection(label);
      } else if (event.shiftKey) {
        extendBranchSelectionTo(label);
      } else {
        selectBranchTreeLabel(label);
      }
      applyBranchSelectionAction(label);
    });
    label.addEventListener("dblclick", (e) => {
      e.preventDefault();
      if (label.dataset.nodeType === "group") {
        toggleBranchTreeNode(label.closest(".tree-node") as HTMLElement | null);
      } else {
        activateBranchTreeLabel(label);
      }
    });
    label.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!branchesPane.selectedKeys.has(label.dataset.nodeKey ?? "")) selectBranchTreeLabel(label);
      else focusBranchTreeLabel(label);
      showBranchesSelectionMenu((e as MouseEvent).clientX, (e as MouseEvent).clientY);
    });
  });

  container.querySelectorAll(".tree-toggle").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleBranchTreeNode((el as HTMLElement).closest(".tree-node") as HTMLElement | null);
    });
  });

  container.onkeydown = (e: KeyboardEvent) => {
    const labels = getVisibleBranchTreeLabels(container);
    if (labels.length === 0) return;
    const focused = document.activeElement instanceof HTMLElement
      ? labels.indexOf(document.activeElement)
      : -1;
    const selected = labels.findIndex((label) => label.classList.contains("selected"));
    const current = focused >= 0 ? focused : selected;
    const mod = e.metaKey || e.ctrlKey;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const delta = e.key === "ArrowDown" ? 1 : -1;
      const next = Math.max(0, Math.min(labels.length - 1, current < 0 ? 0 : current + delta));
      if (e.shiftKey) extendBranchSelectionTo(labels[next]);
      else selectBranchTreeLabel(labels[next]);
      applyBranchSelectionAction(labels[next]);
      labels[next].scrollIntoView({ block: "nearest" });
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      const next = e.key === "Home" ? 0 : labels.length - 1;
      selectBranchTreeLabel(labels[next]);
      labels[next].scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter" && current >= 0) {
      // Git.Log.Branches.Change.Branch.Filter (Enter / double-click).
      e.preventDefault();
      if (labels[current].dataset.nodeType === "group") {
        toggleBranchTreeNode(labels[current].closest(".tree-node") as HTMLElement | null);
      } else {
        activateBranchTreeLabel(labels[current]);
      }
    } else if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && current >= 0) {
      const label = labels[current];
      const node = label.closest(".tree-node") as HTMLElement | null;
      const isGroup = label.dataset.nodeType === "group";
      const isCollapsed = node?.classList.contains("collapsed") ?? false;
      e.preventDefault();
      if (e.key === "ArrowRight") {
        if (isGroup && isCollapsed) toggleBranchTreeNode(node);
        else if (isGroup && labels[current + 1]) selectBranchTreeLabel(labels[current + 1]);
      } else if (isGroup && !isCollapsed) {
        toggleBranchTreeNode(node);
      } else {
        const parentKey = branchesPane.parentByKey.get(label.dataset.nodeKey ?? "");
        const parent = labels.find((candidate) => candidate.dataset.nodeKey === parentKey);
        if (parent) selectBranchTreeLabel(parent);
      }
    } else if ((e.key === "Delete" && !mod) || (e.key === "Backspace" && e.metaKey)) {
      // DeleteBranchAction: SafeDelete / EditorDeleteToLineStart shortcuts.
      e.preventDefault();
      runBranchesToolbarAction("delete");
    } else if (mod && e.key.toLowerCase() === "d") {
      // ShowBranchDiffAction: Diff.ShowDiff shortcut.
      e.preventDefault();
      runBranchesToolbarAction("compare");
    } else if (mod && e.key.toLowerCase() === "f") {
      e.preventDefault();
      document.getElementById("branch-search")?.focus();
    } else if ((e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) && current >= 0) {
      e.preventDefault();
      const rect = labels[current].getBoundingClientRect();
      showBranchesSelectionMenu(rect.left + 12, rect.bottom);
    } else if (e.key.length === 1 && !mod && !e.altKey && e.key !== " ") {
      // Typing in the tree starts the speed search in the search field.
      e.preventDefault();
      const input = document.getElementById("branch-search") as HTMLInputElement | null;
      if (!input) return;
      input.focus();
      input.value += e.key;
      input.dispatchEvent(new Event("input"));
    }
  };
}

function indexBranchNodes(nodes: BranchesNode[], parentKey = ""): void {
  if (!parentKey) {
    branchesPane.nodesByKey.clear();
    branchesPane.parentByKey.clear();
  }
  for (const node of nodes) {
    branchesPane.nodesByKey.set(node.key, node);
    if (parentKey) branchesPane.parentByKey.set(node.key, parentKey);
    if (node.children) indexBranchNodes(node.children, node.key);
  }
}

/** BranchesFilteringSpeedSearch.updateSelection: select the best match. */
function selectBestBranchMatch(pattern: string): void {
  let best: { key: string; degree: number } | null = null;
  const lead = branchesPane.nodesByKey.get(state.selectedBranch);
  const degreeOf = (node: BranchesNode): number | null => {
    if (node.kind !== "ref") return null;
    const text = node.searchText ?? node.label;
    const ranges = matchBranchText(text, pattern);
    return ranges ? branchMatchDegree(text, pattern, ranges) : null;
  };
  for (const node of branchesPane.nodesByKey.values()) {
    const degree = degreeOf(node);
    if (degree !== null && (!best || degree > best.degree)) best = { key: node.key, degree };
  }
  if (!best) return;
  const leadDegree = lead ? degreeOf(lead) : null;
  if (leadDegree !== null && leadDegree >= best.degree) return;
  branchesPane.selectedKeys = new Set([best.key]);
  branchesPane.anchorKey = best.key;
  state.selectedBranch = best.key;
  persistUiState();
}

function getVisibleBranchTreeLabels(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(".tree-node-label"),
  ).filter((label) => !label.closest(".tree-children.hidden"));
}

function updateBranchTreeAccessibility(
  container: HTMLElement,
  preferredFocus?: HTMLElement,
): void {
  const labels = Array.from(
    container.querySelectorAll<HTMLElement>(".tree-node-label"),
  );
  labels.forEach((label) => {
    const selected = branchesPane.selectedKeys.has(label.dataset.nodeKey ?? "");
    label.classList.toggle("selected", selected);
    label.setAttribute("aria-selected", selected ? "true" : "false");
    label.tabIndex = -1;
  });

  const visibleLabels = getVisibleBranchTreeLabels(container);
  const leadLabel = visibleLabels.find((label) => label.dataset.nodeKey === state.selectedBranch);
  const rovingLabel = preferredFocus && visibleLabels.includes(preferredFocus)
    ? preferredFocus
    : leadLabel || visibleLabels.find((label) => label.classList.contains("selected")) || visibleLabels[0];
  if (rovingLabel) rovingLabel.tabIndex = 0;
}

function focusBranchTreeLabel(label: HTMLElement): void {
  const container = label.closest<HTMLElement>(".branch-tree");
  if (!container) return;
  updateBranchTreeAccessibility(container, label);
  label.focus();
}

function setBranchSelection(keys: string[], lead: string): void {
  branchesPane.selectedKeys = new Set(keys);
  state.selectedBranch = lead;
  persistUiState();
  updateBranchesToolbarState();
}

function selectBranchTreeLabel(label: HTMLElement): void {
  const key = label.dataset.nodeKey;
  if (!key) return;
  branchesPane.anchorKey = key;
  setBranchSelection([key], key);
  focusBranchTreeLabel(label);
}

function toggleBranchSelection(label: HTMLElement): void {
  const key = label.dataset.nodeKey;
  if (!key) return;
  const keys = new Set(branchesPane.selectedKeys);
  if (keys.has(key)) keys.delete(key);
  else keys.add(key);
  branchesPane.anchorKey = key;
  setBranchSelection(Array.from(keys), key);
  focusBranchTreeLabel(label);
}

function extendBranchSelectionTo(label: HTMLElement): void {
  const container = label.closest<HTMLElement>(".branch-tree");
  const key = label.dataset.nodeKey;
  if (!container || !key) return;
  const labels = getVisibleBranchTreeLabels(container);
  const anchorIndex = labels.findIndex((candidate) => candidate.dataset.nodeKey === branchesPane.anchorKey);
  const targetIndex = labels.indexOf(label);
  if (anchorIndex < 0 || targetIndex < 0) {
    selectBranchTreeLabel(label);
    return;
  }
  const [from, to] = anchorIndex < targetIndex ? [anchorIndex, targetIndex] : [targetIndex, anchorIndex];
  setBranchSelection(labels.slice(from, to + 1).map((candidate) => candidate.dataset.nodeKey!).filter(Boolean), key);
  focusBranchTreeLabel(label);
}

/** BranchesTreeSelection.selectedBranchFilters (HEAD and refs). */
function getSelectedBranchFilters(): string[] {
  const filters: string[] = [];
  for (const key of branchesPane.selectedKeys) {
    const node = branchesPane.nodesByKey.get(key);
    if (node?.kind === "head") filters.push("HEAD");
    else if (node?.kind === "ref" && node.refName) filters.push(node.refName);
  }
  return filters;
}

/** Git.Log.Branches.Change.Branch.Filter / UpdateBranchFilterInLogAction. */
function activateBranchTreeLabel(label: HTMLElement): void {
  if (!branchesPane.selectedKeys.has(label.dataset.nodeKey ?? "")) selectBranchTreeLabel(label);
  updateLogBranchFilterFromSelection();
}

/** VcsLogFilterUiEx.filterBy(branches): the selected HEAD/refs replace the branch filter. */
function updateLogBranchFilterFromSelection(): void {
  const branches = getSelectedBranchFilters();
  if (branches.length === 0) return;
  state.filter.branch = branches;
  vscode.postMessage({ type: "fetch-log", filter: state.filter });
  render();
}

/** BranchesDashboardTreeController selection listener ("On Single Click"). */
function applyBranchSelectionAction(label: HTMLElement): void {
  if (label.dataset.nodeType === "group") return;
  if (branchesPane.selectionAction === "filter") updateLogBranchFilterFromSelection();
  else if (branchesPane.selectionAction === "navigate" && branchesPane.selectedKeys.size === 1) navigateLogToSelectedRef();
}

function getBranchNodeHash(node: BranchesNode | undefined): string | undefined {
  if (!node) return undefined;
  if (node.kind === "head") {
    return state.branches.find((branch) => !branch.remote && branch.name === state.currentBranch)?.lastCommitHash ??
      state.commits.find((commit) => commit.refs.some((ref) => ref.type === "head"))?.hash;
  }
  return node.branch?.lastCommitHash ?? node.tag?.hash;
}

/** NavigateLogToSelectedBranchAction: jump to the selected branch head. */
function navigateLogToSelectedRef(): void {
  const hash = getBranchNodeHash(branchesPane.nodesByKey.get(state.selectedBranch));
  if (!hash) return;
  goToCommit(hash);
}

function toggleBranchTreeNode(node: HTMLElement | null): void {
  if (!node) return;
  const key = node.dataset.nodeKey;
  if (!key) return;
  state.expandedBranchKeys[key] = node.classList.contains("collapsed");
  persistUiState();
  renderBranchTree();
}

function setAllBranchNodesExpanded(expanded: boolean): void {
  const visit = (nodes: BranchesNode[]) => {
    for (const node of nodes) {
      if (node.children?.length) {
        state.expandedBranchKeys[node.key] = expanded;
        visit(node.children);
      }
    }
  };
  visit(buildBranchTree());
  persistUiState();
  renderBranchTree();
}

function getBranchNodeIcon(node: BranchesNode): string {
  // GitBranchesTreeIconProvider: current label, favorite star, branch, tag label, folder.
  switch (node.kind) {
    case "head":
      return "";
    case "top":
      return "";
    case "group":
    case "remote-group":
      return '<span class="tree-icon codicon codicon-folder group-icon" aria-hidden="true"></span>';
    case "ref":
      if (node.current) return '<span class="tree-icon codicon codicon-tag current-ref-icon" aria-hidden="true"></span>';
      if (node.favorite) return '<span class="tree-icon codicon codicon-star-full favorite-ref-icon" aria-hidden="true"></span>';
      if (node.refKind === "tag") return '<span class="tree-icon codicon codicon-tag ref-icon" aria-hidden="true"></span>';
      return '<span class="tree-icon codicon codicon-git-branch ref-icon" aria-hidden="true"></span>';
  }
}

function renderTreeNode(node: BranchesNode, depth: number, pattern: string): string {
  const indent = depth * 14;
  const hasChildren = Boolean(node.children && node.children.length > 0);
  const isExpanded = pattern ? true : state.expandedBranchKeys[node.key] ?? true;
  const isCollapsed = hasChildren && !isExpanded;
  const selected = branchesPane.selectedKeys.has(node.key);
  const nodeType = node.kind === "head"
    ? "head"
    : node.kind === "ref"
      ? node.refKind
      : "group";
  const groupKind = node.kind === "top" ? "top" : node.kind === "remote-group" ? "remote" : node.kind === "group" ? "dir" : "";
  const dataBranch = node.kind === "head" ? "HEAD" : node.refName ?? node.remoteName ?? node.label;
  const tracking = node.branch && !node.branch.remote ? renderTrackingProgress(node.branch) : "";
  const tooltip = node.branch && !node.branch.remote ? getTrackingTooltip(node.branch) : "";
  const label = node.kind === "ref" || node.kind === "remote-group"
    ? highlightBranchLabel(node.label, pattern)
    : escapeHtml(node.label);

  let html = `
    <div class="tree-node ${isCollapsed ? "collapsed" : ""}" data-node-key="${escapeHtml(node.key)}" role="none" style="padding-left: ${indent}px;">
      ${hasChildren ? `<span class="tree-toggle codicon ${isCollapsed ? "codicon-chevron-right" : "codicon-chevron-down"}"></span>` : '<span class="tree-spacer"></span>'}
      <span class="tree-node-label ${selected ? "selected" : ""}"
        data-branch="${escapeHtml(dataBranch)}" data-node-key="${escapeHtml(node.key)}"
        data-node-type="${nodeType}"${groupKind ? ` data-group-kind="${groupKind}"` : ""}${node.refKind ? ` data-ref-kind="${node.refKind}"` : ""}
        tabindex="-1" role="treeitem" aria-level="${depth + 1}" aria-selected="${selected ? "true" : "false"}"${hasChildren ? ` aria-expanded="${!isCollapsed}"` : ""}${tooltip ? ` title="${escapeHtml(tooltip)}"` : ""}>
        ${getBranchNodeIcon(node)}
        <span class="tree-node-name">${label}</span>
        ${tracking}
      </span>
    </div>
  `;

  if (hasChildren) {
    html += `<div class="tree-children ${isCollapsed ? "hidden" : ""}" role="group">`;
    for (const child of node.children!) {
      html += renderTreeNode(child, depth + 1, pattern);
    }
    html += "</div>";
  }

  return html;
}

// ── Toolbar (BranchesDashboardTreeComponent.createActionGroup) ──

type BranchesToolbarAction =
  | "hide" | "new-branch" | "update" | "delete" | "compare" | "fetch"
  | "favorite" | "navigate" | "settings" | "expand-all" | "collapse-all";

function getSelectedBranchNodes(): BranchesNode[] {
  return Array.from(branchesPane.selectedKeys)
    .map((key) => branchesPane.nodesByKey.get(key))
    .filter((node): node is BranchesNode => Boolean(node));
}

function getSelectedRefNodes(): BranchesNode[] {
  return getSelectedBranchNodes().filter((node) => node.kind === "ref");
}

function hasAnyRemote(): boolean {
  return state.branches.some((branch) => Boolean(branch.remote) || Boolean(branch.upstream));
}

function updateBranchesToolbarState(): void {
  const toolbar = document.getElementById("branches-toolbar");
  if (!toolbar) return;
  const nodes = getSelectedBranchNodes();
  const refs = nodes.filter((node) => node.kind === "ref");
  const branches = refs.filter((node) => node.refKind !== "tag");
  const headSelected = nodes.some((node) => node.kind === "head");
  const set = (action: BranchesToolbarAction, enabled: boolean, title?: string, visible = true) => {
    const button = toolbar.querySelector<HTMLButtonElement>(`[data-branches-action="${action}"]`);
    if (!button) return;
    button.disabled = !enabled;
    button.hidden = !visible;
    if (title) button.title = title;
  };
  set("new-branch", headSelected ? nodes.length === 1 : branches.length === 1 && nodes.length === 1);
  const updatable = branches.filter((node) => node.refKind === "local" && node.branch?.upstream);
  set("update", updatable.length > 0 && updatable.length === branches.length && branches.length === nodes.length,
    undefined, hasAnyRemote());
  const allBranches = refs.length > 0 && refs.every((node) => node.refKind !== "tag");
  set("delete",
    refs.length > 0 && refs.length === nodes.length && refs.every((node) => !node.current),
    allBranches ? (refs.length > 1 ? "Delete Branches" : "Delete Branch") : "Delete");
  set("compare", branches.some((node) => !node.current));
  set("favorite", refs.length > 0);
  set("navigate", nodes.length === 1 && Boolean(getBranchNodeHash(nodes[0])));
}

function setupBranchesToolbar(): void {
  document.querySelectorAll<HTMLButtonElement>("[data-branches-action]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      runBranchesToolbarAction(button.dataset.branchesAction as BranchesToolbarAction, button);
    });
  });
  document.getElementById("branches-stripe")?.addEventListener("click", () => {
    state.refsVisible = true;
    persistUiState();
    render();
  });
}

function runBranchesToolbarAction(action: BranchesToolbarAction, button?: HTMLElement): void {
  const toolbarButton = button ?? document.querySelector<HTMLButtonElement>(`[data-branches-action="${action}"]`);
  if (toolbarButton instanceof HTMLButtonElement && toolbarButton.disabled) return;
  const nodes = getSelectedBranchNodes();
  const refs = nodes.filter((node) => node.kind === "ref");
  switch (action) {
    case "hide":
      state.refsVisible = false;
      persistUiState();
      render();
      break;
    case "new-branch": {
      // BranchesDashboardActions.NewBranchAction: from HEAD or the selected branch.
      const branch = refs.find((node) => node.refKind !== "tag");
      if (nodes.some((node) => node.kind === "head") || !branch?.refName) {
        vscode.postMessage({ type: "create-branch-dialog" });
      } else {
        vscode.postMessage({ type: "new-branch-from-branch", from: branch.refName });
      }
      break;
    }
    case "update": {
      const names = refs.filter((node) => node.refKind === "local" && node.refName).map((node) => node.refName!);
      if (names.length === 1) vscode.postMessage({ type: "update-branch", name: names[0], strategy: "merge" });
      else if (names.length > 1) vscode.postMessage({ type: "update-branches", names });
      break;
    }
    case "delete":
      deleteSelectedRefs(refs);
      break;
    case "compare":
      for (const node of refs) {
        if (node.refKind !== "tag" && !node.current && node.refName) {
          vscode.postMessage({ type: "compare-with-current", name: node.refName });
        }
      }
      break;
    case "fetch":
      vscode.postMessage({ type: "quick-fetch" });
      break;
    case "favorite":
      for (const node of refs) {
        if (node.refKind && node.refName) {
          vscode.postMessage({ type: "toggle-branch-favorite", refType: node.refKind, name: node.refName });
        }
      }
      break;
    case "navigate":
      navigateLogToSelectedRef();
      break;
    case "settings": {
      const rect = (toolbarButton ?? document.body).getBoundingClientRect();
      showBranchesSettingsMenu(rect.right, rect.top);
      break;
    }
    case "expand-all":
      setAllBranchNodesExpanded(true);
      break;
    case "collapse-all":
      setAllBranchNodesExpanded(false);
      break;
  }
}

function persistBranchesPaneSettings(): void {
  persistUiState();
  renderBranchTree();
}

/** Git.Log.Branches.Settings ("Branches Pane Settings"). */
function showBranchesSettingsMenu(x: number, y: number): void {
  removeContextMenu();
  const setSelectionAction = (mode: "filter" | "navigate") => {
    branchesPane.selectionAction = branchesPane.selectionAction === mode ? "" : mode;
    persistBranchesPaneSettings();
  };
  showContextMenu(x, y, [
    { kind: "group", label: "On Single Click" },
    {
      label: "Update Branch Filter",
      checked: branchesPane.selectionAction === "filter",
      description: "When a branch is selected, filter the log by this branch",
      action: () => setSelectionAction("filter"),
    },
    {
      label: "Navigate Log to Branch Head",
      checked: branchesPane.selectionAction === "navigate",
      description: "When a branch is selected, navigate the log to this branch head",
      action: () => setSelectionAction("navigate"),
    },
    { kind: "separator" },
    {
      label: "Group by Directory",
      checked: branchesPane.groupByDirectory,
      action: () => {
        branchesPane.groupByDirectory = !branchesPane.groupByDirectory;
        persistBranchesPaneSettings();
      },
    },
    {
      label: "Show Tags",
      checked: branchesPane.showTags,
      action: () => {
        branchesPane.showTags = !branchesPane.showTags;
        persistBranchesPaneSettings();
      },
    },
  ], { caption: "Branches Pane Settings" });
}

/** DeleteBranchAction: local branches first, then remote branches; tags too. */
function deleteSelectedRefs(refs: BranchesNode[]): void {
  if (refs.length === 0 || refs.some((node) => node.current)) return;
  if (refs.length === 1) {
    const [node] = refs;
    if (node.refKind === "tag") deleteTagLikeIntelliJ(node.refName!);
    else deleteBranchLikeIntelliJ(node.refName!);
    return;
  }
  vscode.postMessage({
    type: "delete-refs",
    localBranches: refs.filter((node) => node.refKind === "local").map((node) => node.refName!),
    remoteBranches: refs.filter((node) => node.refKind === "remote").map((node) => node.refName!),
    tags: refs.filter((node) => node.refKind === "tag").map((node) => node.refName!),
  });
}

// ── Context menus (BranchesDashboardActions.BranchActionsBuilder) ──

function showBranchesSelectionMenu(x: number, y: number): void {
  removeContextMenu();
  const nodes = getSelectedBranchNodes();
  const refs = nodes.filter((node) => node.kind === "ref");
  const headSelected = nodes.some((node) => node.kind === "head");
  const remoteGroups = nodes.filter((node) => node.kind === "remote-group");
  let items: MenuItem[] = [];
  if (nodes.length === 1 && (refs.length === 1 || headSelected)) {
    // GitSingleRefActions.getSingleRefActionGroup; HEAD means the current branch.
    const node = nodes[0];
    if (node.kind === "head") {
      if (!state.currentBranch || state.currentBranch === "HEAD") return;
      items = buildBranchMenuItems(state.currentBranch);
    } else if (node.refKind === "tag") {
      items = buildTagMenuItems(node.refName!);
    } else {
      items = buildBranchMenuItems(node.refName!);
    }
  } else if (nodes.length === 2 && refs.length === 1 && headSelected && refs[0].refKind !== "tag") {
    items = buildBranchPairMenuItems(refs[0].refName!, state.currentBranch);
  } else if (refs.length === nodes.length && refs.length > 1) {
    items = buildMultipleRefsMenuItems(refs);
  } else if (nodes.length > 0 && remoteGroups.length === nodes.length) {
    items = buildRemoteGroupMenuItems(remoteGroups.map((node) => node.remoteName!));
  } else if (nodes.length === 1 && nodes[0].kind === "top" && nodes[0].refKind === "remote") {
    // RemoteGlobalActions: Git.Configure.Remotes.
    items = [{
      label: "Manage Remotes…",
      action: () => {
        state.remotesDialogOpen = true;
        vscode.postMessage({ type: "fetch-remotes" });
      },
    }];
  }
  if (items.length === 0) return;
  showContextMenu(x, y, items, { caption: "Branches" });
}

/** HeadAndBranchActions / MultipleLocalBranchActions pair actions. */
function buildBranchPairMenuItems(branch: string, otherBranch: string): MenuItem[] {
  const disabled = !otherBranch || otherBranch === "HEAD" || branch === otherBranch;
  return [
    {
      label: "Compare Branches",
      icon: "diff",
      disabled,
      description: disabled ? "Select branches from the same repository" : "Compare selected branches with each other",
      action: () => vscode.postMessage({ type: "compare-two-branches", branch, otherBranch }),
    },
    {
      label: "Show Files Diff",
      disabled,
      description: "Show diff between the selected branch heads",
      action: () => vscode.postMessage({ type: "show-branches-files-diff", branch, otherBranch }),
    },
  ];
}

function buildMultipleRefsMenuItems(refs: BranchesNode[]): MenuItem[] {
  const items: MenuItem[] = [];
  const branches = refs.filter((node) => node.refKind !== "tag");
  if (refs.length === 2 && branches.length === 2) {
    items.push(...buildBranchPairMenuItems(branches[0].refName!, branches[1].refName!));
  }
  const locals = branches.filter((node) => node.refKind === "local");
  if (hasAnyRemote() && branches.length === refs.length) {
    const tracked = locals.filter((node) => node.branch?.upstream);
    items.push({
      label: "Update Selected",
      disabled: tracked.length === 0 || tracked.length !== branches.length,
      description: tracked.length === branches.length
        ? `Fetch and fast-forward the ${branches.length} selected branches`
        : `Tracking branch is not configured for some of the ${branches.length} selected branches`,
      action: () => vscode.postMessage({ type: "update-branches", names: tracked.map((node) => node.refName!) }),
    });
  }
  const allBranches = branches.length === refs.length;
  items.push({
    label: allBranches ? "Delete Branches" : "Delete",
    kbd: "⌦",
    disabled: refs.some((node) => node.current),
    action: () => deleteSelectedRefs(refs),
  });
  return items;
}

/** GroupActions / MultipleGroupActions: Edit Remote, Remove Remote(s). */
function buildRemoteGroupMenuItems(remotes: string[]): MenuItem[] {
  const items: MenuItem[] = [];
  if (remotes.length === 1) {
    items.push({ label: "Edit Remote", action: () => openEditRemoteDialog(remotes[0]) });
  }
  items.push({
    label: remotes.length === 1 ? "Remove Remote" : "Remove Remotes",
    action: async () => {
      const confirmed = await showDangerConfirmDialog({
        title: remotes.length === 1 ? "Remove Remote" : "Remove Remotes",
        primaryLabel: "Remove",
        message: remotes.length === 1 ? "Remove remote" : "Remove remotes",
        ref: remotes.join(", "),
      });
      if (!confirmed) return;
      for (const name of remotes) vscode.postMessage({ type: "remove-remote", name });
    },
  });
  return items;
}

/** EditRemoteAction (git4idea.remote.editRemote): name and URL. */
function openEditRemoteDialog(name: string): void {
  const remote = state.remotes.find((candidate) => candidate.name === name);
  if (!remote) {
    branchesPane.pendingEditRemote = name;
    vscode.postMessage({ type: "fetch-remotes" });
    return;
  }
  branchesPane.pendingEditRemote = "";
  void showInputDialog({
    title: "Edit Remote",
    primaryLabel: "OK",
    fields: [
      { key: "name", label: "Name:", value: remote.name },
      { key: "url", label: "URL:", value: remote.fetchUrl },
    ],
  }).then((values) => {
    if (!values) return;
    const newName = values.name.trim();
    const newUrl = values.url.trim();
    if (newUrl && newUrl !== remote.fetchUrl) {
      vscode.postMessage({ type: "set-remote-url", name: remote.name, url: newUrl });
    }
    if (newName && newName !== remote.name) {
      vscode.postMessage({ type: "rename-remote", oldName: remote.name, newName });
    }
  });
}

/** VcsLogCommitSelectionListenerForDetails.MAX_COMMITS_TO_LOAD */
const MAX_DETAIL_COMMITS = 50;

/** Commits shown in the details/changes pane: the multi-selection (table order) or the selected commit. */
function getDetailCommits(): CommitInfo[] {
  if (state.selectedCommits.size > 1) {
    return state.commits.filter((commit) => state.selectedCommits.has(commit.hash));
  }
  return state.selectedCommit ? [state.selectedCommit] : [];
}

type MergedChange = FileChange & { leftRef: string; rightRef: string; leftPath: string };

/**
 * Changes of several commits merged per file (CommittedChangesTreeBrowser /
 * ChangesUtil): before = oldest commit's parent, after = newest commit.
 */
function mergeCommitChanges(changes: { hash: string; files: FileChange[] }[]): MergedChange[] {
  const byHash = new Map(state.commits.map((commit) => [commit.hash, commit]));
  const ordered = [...changes].sort(
    (a, b) => state.commits.findIndex((c) => c.hash === b.hash) - state.commits.findIndex((c) => c.hash === a.hash),
  );
  const entries = new Map<string, { path: string; leftPath: string; first: string; last: string; firstStatus: string; lastStatus: string }>();
  for (const { hash, files } of ordered) {
    for (const file of files) {
      const previous = (file.oldPath && entries.get(file.oldPath)) || entries.get(file.path);
      if (previous) {
        entries.delete(previous.path);
        entries.set(file.path, { ...previous, path: file.path, last: hash, lastStatus: file.status });
      } else {
        entries.set(file.path, {
          path: file.path,
          leftPath: file.oldPath || file.path,
          first: hash,
          last: hash,
          firstStatus: file.status,
          lastStatus: file.status,
        });
      }
    }
  }
  const result: MergedChange[] = [];
  for (const entry of entries.values()) {
    if (entry.firstStatus === "added" && entry.lastStatus === "deleted") continue;
    const status: FileChange["status"] =
      entry.firstStatus === "added" ? "added"
        : entry.lastStatus === "deleted" ? "deleted"
          : entry.leftPath !== entry.path ? "renamed"
            : "modified";
    result.push({
      path: entry.path,
      oldPath: entry.leftPath !== entry.path ? entry.leftPath : undefined,
      status,
      staged: false,
      leftRef: byHash.get(entry.first)?.parents[0] || "__empty__",
      rightRef: entry.last,
      leftPath: entry.leftPath,
    });
  }
  return result.sort((a, b) => a.path.localeCompare(b.path));
}

let _multiChangesTimer: number | null = null;
let _multiChangesRequestId = 0;

/** Loads the merged changes of the multi-selection (VcsLogCommitSelectionListenerForDiff). */
function requestMultiSelectionChanges(commits: CommitInfo[]): void {
  const hashes = commits.slice(0, MAX_DETAIL_COMMITS).map((commit) => commit.hash);
  const key = hashes.join(",");
  if (state.multiChanges?.key === key) return;
  state.multiChanges = { key, loading: true, files: [] };
  if (_multiChangesTimer !== null) window.clearTimeout(_multiChangesTimer);
  _multiChangesTimer = window.setTimeout(() => {
    _multiChangesTimer = null;
    if (state.multiChanges?.key !== key) return;
    state.multiChanges.requestId = ++_multiChangesRequestId;
    vscode.postMessage({ type: "fetch-commits-changes", hashes, requestId: state.multiChanges.requestId });
  }, 120);
}

function formatDetailDate(timestamp: number): string {
  const date = new Date(timestamp * 1000);
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}

function formatDetailTime(timestamp: number): string {
  const date = new Date(timestamp * 1000);
  return `${date.getHours().toString().padStart(2, "0")}:${date.getMinutes().toString().padStart(2, "0")}`;
}

function isSameVcsUser(name1: string, email1: string, name2?: string, email2?: string): boolean {
  if (name2 === undefined) return true;
  const normalize = (value: string) => value.trim().toLowerCase();
  return normalize(name1) === normalize(name2) || (!!email2 && normalize(email1) === normalize(email2));
}

/** CommitPresentationUtil.formatCommitText: bold subject, body, links for loaded hashes and URLs. */
function formatCommitMessageHtml(text: string): string {
  const pattern = /(https?:\/\/[^\s<>"']+)|\b([0-9a-fA-F]{7,64})\b/g;
  let result = "";
  let offset = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    result += escapeHtml(text.slice(offset, index));
    if (match[1]) {
      result += `<a class="detail-link" href="${escapeHtml(match[1])}">${escapeHtml(match[1])}</a>`;
    } else {
      const hash = match[2].toLowerCase();
      const target = state.commits.find((commit) => commit.hash.startsWith(hash));
      result += target
        ? `<a class="detail-link go-to-hash" href="#" data-hash="${target.hash}">${escapeHtml(match[2])}</a>`
        : escapeHtml(match[2]);
    }
    offset = index + match[0].length;
  }
  return result + escapeHtml(text.slice(offset));
}

/** ReferencesPanel: one label (tag icon + name) per reference. */
function renderDetailReferences(refs: RefTag[]): string {
  if (refs.length === 0) return "";
  return `<div class="detail-references">${refs
    .map((ref) => `<span class="ref-label">${renderRefIcon([refTypeColor(ref.type)])}<span class="ref-name">${escapeHtml(ref.name)}</span></span>`)
    .join("")}</div>`;
}

/** CommitDetailsPanel: message, hash + author, branches, tags, containing branches. */
function renderCommitDetailsPanel(commit: CommitInfo, withContainingBranches: boolean): string {
  const author = `${escapeHtml(commit.authorName)}${commit.authorEmail ? ` <a class="detail-link" href="mailto:${escapeHtml(commit.authorEmail)}">&lt;${escapeHtml(commit.authorEmail)}&gt;</a>` : ""}`;
  const sameCommitter = isSameVcsUser(commit.authorName, commit.authorEmail, commit.committerName, commit.committerEmail);
  let committed = "";
  if (!sameCommitter) {
    const by = `${escapeHtml(commit.committerName || "")}${commit.committerEmail ? ` <a class="detail-link" href="mailto:${escapeHtml(commit.committerEmail)}">&lt;${escapeHtml(commit.committerEmail)}&gt;</a>` : ""}`;
    committed = commit.commitTimestamp !== commit.authorTimestamp
      ? `committed by ${by} on ${formatDetailDate(commit.commitTimestamp)} at ${formatDetailTime(commit.commitTimestamp)}`
      : `committed by ${by}`;
  } else if (commit.commitTimestamp !== commit.authorTimestamp) {
    committed = `committed on ${formatDetailDate(commit.commitTimestamp)} at ${formatDetailTime(commit.commitTimestamp)}`;
  }
  const signature = commit.signatureStatus && commit.signatureStatus !== "none"
    ? `<span class="detail-signature">${renderSignatureBadge(commit)}<span class="sig-label">${commit.signatureStatus === "good" ? "Verified" : commit.signatureStatus === "bad" ? "Bad Signature" : "Unknown"}</span>${commit.signatureKey ? `<span class="sig-key">Key ${escapeHtml(commit.signatureKey)}</span>` : ""}</span>`
    : "";
  const message = (commit.body ? `${commit.subject}\n\n${commit.body}` : commit.subject).replace(/\s+$/, "");
  const newline = message.indexOf("\n");
  const subject = newline >= 0 ? message.slice(0, newline) : message;
  const description = newline >= 0 ? message.slice(newline + 1).replace(/^\n+/, "") : "";
  const branches = commit.refs.filter((ref) => ref.type !== "tag");
  const tags = commit.refs.filter((ref) => ref.type === "tag");
  return `
    <div class="commit-details-panel" data-hash="${commit.hash}">
      <div class="detail-message">
        <div class="detail-subject">${formatCommitMessageHtml(subject)}</div>
        ${description ? `<div class="detail-body">${formatCommitMessageHtml(description)}</div>` : ""}
      </div>
      <div class="detail-hash-author">
        <span class="detail-hash" title="Copy Revision Number" data-copy-hash="${commit.hash}" role="button" tabindex="0">${escapeHtml(commit.shortHash)}</span>
        ${author} on ${formatDetailDate(commit.authorTimestamp)} at ${formatDetailTime(commit.authorTimestamp)}${signature}
        ${committed ? `<div class="detail-committer">${committed}</div>` : ""}
      </div>
      ${renderDetailReferences(branches)}
      ${renderDetailReferences(tags)}
      ${withContainingBranches ? '<div id="branches-containing" class="detail-containing"></div>' : ""}
    </div>`;
}

// ── Branch diff tab (GitShowDiffWithBranchPanel / CompareBranchesDiffPanel) ──

type BranchDiffInit = { branch: string; otherBranch: string | null };
const _branchDiffInit: BranchDiffInit | null =
  (window as { __IG_BRANCH_DIFF__?: BranchDiffInit }).__IG_BRANCH_DIFF__ ?? null;

const branchDiff = {
  loaded: false,
  current: "",
  files: [] as FileChange[],
  error: "",
  /** GitVcsSettings.shouldSwapSidesInCompareBranches */
  swapped: false,
  selectedPath: "",
};

function getBranchDiffSides(file: FileChange): { left: string; right: string; leftPath: string; rightPath: string } {
  const init = _branchDiffInit!;
  const branchRef = init.branch;
  const otherRef = init.otherBranch ?? "__working__";
  // Statuses are "branch → other": an added file has no branch side.
  let left = file.status === "added" ? "__empty__" : branchRef;
  let right = file.status === "deleted" ? "__empty__" : otherRef;
  let leftPath = file.oldPath || file.path;
  let rightPath = file.path;
  if (branchDiff.swapped) {
    [left, right] = [right, left];
    [leftPath, rightPath] = [rightPath, leftPath];
  }
  return { left, right, leftPath, rightPath };
}

function openBranchDiffFile(filePath: string): void {
  const file = branchDiff.files.find((candidate) => candidate.path === filePath);
  if (!file) return;
  const sides = getBranchDiffSides(file);
  const sideLabel = (ref: string) =>
    ref === "__working__" ? "Working Tree" : ref === "__empty__" ? "Missing" : ref;
  vscode.postMessage({
    type: "open-diff",
    filePath,
    leftRef: sides.left,
    rightRef: sides.right,
    leftFilePath: sides.leftPath,
    rightFilePath: sides.rightPath,
    title: `${filePath} (${sideLabel(sides.left)} ↔ ${sideLabel(sides.right)})`,
  });
}

function renderBranchDiffOnly(root: HTMLElement): void {
  const init = _branchDiffInit!;
  const strong = (value: string) => `<strong>${escapeHtml(value)}</strong>`;
  // DvcsBundle compare.branches.diff.panel.* labels.
  const label = init.otherBranch
    ? `Changes between ${strong(init.branch)} and ${strong(init.otherBranch)}:`
    : branchDiff.swapped
      ? `Difference between current working tree on ${strong(branchDiff.current)} and files in ${strong(init.branch)}:`
      : `Difference between files in ${strong(init.branch)} and current working tree on ${strong(branchDiff.current)}:`;
  const body = !branchDiff.loaded
    ? '<div class="log-state-view" role="status"><span class="state-spinner"></span><span>Loading…</span></div>'
    : branchDiff.error
      ? `<div class="log-state-view log-error-state" role="alert"><span class="codicon codicon-error"></span><span>${escapeHtml(branchDiff.error)}</span></div>`
      : branchDiff.files.length === 0
        ? '<div class="log-state-view" role="status"><span>No differences</span></div>'
        : `<div class="file-tree" id="branch-diff-tree" role="tree" tabindex="0" aria-label="Changed files">${renderFileTree(buildFileTree(branchDiff.files), 0)}</div>`;
  root.innerHTML = `
    <div class="toolwindow-shell branch-diff-shell">
      <div class="branch-diff-header">
        <span class="branch-diff-label">${branchDiff.loaded ? label : ""}</span>
        ${init.otherBranch || !branchDiff.loaded ? "" : '<button class="btn-link" id="branch-diff-swap">Swap branches</button>'}
        <span class="aux-toolbar-spacer"></span>
        <button class="icon-btn" id="branch-diff-refresh" title="Refresh"><span class="codicon codicon-refresh"></span></button>
      </div>
      <div class="branch-diff-body">${body}</div>
    </div>`;

  root.querySelector("#branch-diff-swap")?.addEventListener("click", () => {
    branchDiff.swapped = !branchDiff.swapped;
    render();
  });
  root.querySelector("#branch-diff-refresh")?.addEventListener("click", () => {
    vscode.postMessage({ type: "fetch-branch-diff" });
  });
  const tree = root.querySelector<HTMLElement>("#branch-diff-tree");
  if (!tree) return;
  tree.querySelectorAll<HTMLElement>(".tree-dir").forEach((dir) => {
    dir.addEventListener("click", () => {
      const children = dir.nextElementSibling as HTMLElement | null;
      const collapsed = children?.classList.toggle("hidden") ?? false;
      const toggle = dir.querySelector(".tree-toggle");
      toggle?.classList.toggle("codicon-chevron-down", !collapsed);
      toggle?.classList.toggle("codicon-chevron-right", collapsed);
    });
  });
  const files = Array.from(tree.querySelectorAll<HTMLElement>(".file-node"));
  const select = (node: HTMLElement) => {
    files.forEach((candidate) => {
      const selected = candidate === node;
      candidate.classList.toggle("selected", selected);
      candidate.setAttribute("aria-selected", selected ? "true" : "false");
      candidate.tabIndex = selected ? 0 : -1;
    });
    branchDiff.selectedPath = node.dataset.path ?? "";
    node.focus();
  };
  const restored = files.find((node) => node.dataset.path === branchDiff.selectedPath);
  files.forEach((node) => {
    node.classList.toggle("selected", node === restored);
    node.addEventListener("click", () => select(node));
    node.addEventListener("dblclick", () => openBranchDiffFile(node.dataset.path!));
    node.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      select(node);
      showBranchDiffFileMenu(event as MouseEvent, node.dataset.path!);
    });
  });
  tree.addEventListener("keydown", (event) => {
    const current = files.findIndex((node) => node.classList.contains("selected"));
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = files[Math.max(0, Math.min(files.length - 1, current + (event.key === "ArrowDown" ? 1 : -1)))];
      if (next) select(next);
    } else if (current >= 0 && (event.key === "Enter" || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "d"))) {
      event.preventDefault();
      openBranchDiffFile(files[current].dataset.path!);
    } else if (current >= 0 && event.key === "F4" && !_branchDiffInit?.otherBranch) {
      event.preventDefault();
      vscode.postMessage({ type: "open-file-in-editor", path: files[current].dataset.path! });
    }
  });
}

function showBranchDiffFileMenu(event: MouseEvent, filePath: string): void {
  removeContextMenu();
  const init = _branchDiffInit!;
  const file = branchDiff.files.find((candidate) => candidate.path === filePath);
  const items: MenuItem[] = [
    { label: "Show Diff", icon: "diff", kbd: "⌘D", action: () => openBranchDiffFile(filePath) },
  ];
  if (!init.otherBranch) {
    items.push(
      {
        label: "Jump to Source",
        kbd: "F4",
        disabled: file?.status === "deleted",
        action: () => vscode.postMessage({ type: "open-file-in-editor", path: filePath }),
      },
      { kind: "separator" },
      {
        // compare.branches.diff.panel.get.from.branch.action
        label: "Get from Branch",
        description: `Replace file content with its version from branch ${init.branch}`,
        action: () => vscode.postMessage({ type: "get-from-branch", filePaths: [filePath] }),
      },
    );
  }
  items.push(
    { kind: "separator" },
    { label: "Copy Path", action: () => vscode.postMessage({ type: "copy-file-path", path: filePath, relative: true }) },
  );
  showContextMenu(event.clientX, event.clientY, items, { caption: "Changes" });
}

function renderCommitDetail(): void {
  const container = document.getElementById("commit-detail");
  const panel = document.getElementById("detail-panel");
  const resizeHandle = document.getElementById("resize-details");
  if (!container) return;

  // CompareBranchesPanel keeps its show-on-selection side panel.
  if (_isComparePanel) {
    if (!state.selectedCommit) {
      panel?.classList.add("is-empty");
      resizeHandle?.classList.add("hidden");
      container.innerHTML = "";
      return;
    }
    panel?.classList.remove("is-empty");
    resizeHandle?.classList.remove("hidden");
  } else if (state.activeTab === "console") {
    container.innerHTML = "";
    return;
  }

  const commits = getDetailCommits();
  const multi = commits.length > 1;
  const commit = commits[0];
  let files: FileChange[] = state.selectedFiles;
  if (state.fileHistoryMode && !state.fileHistoryAllFiles && !_isComparePanel) {
    const change = getHistoryFileChange(files);
    if (change) files = [change];
  }
  let changesLoading = state.detailLoading;
  if (multi) {
    requestMultiSelectionChanges(commits);
    files = state.multiChanges?.files ?? [];
    changesLoading = state.multiChanges?.loading !== false;
  }
  const fileTree = buildFileTree(files);
  const showDetails = state.detailsVisible || _isComparePanel;
  const detailProportion = getDetailsSplitProportion();
  const shownCommits = commits.slice(0, MAX_DETAIL_COMMITS);
  const filesStyle = !_isComparePanel && showDetails ? ` style="flex:${(detailProportion * 100).toFixed(2)} 1 0"` : "";
  const metaStyle = !_isComparePanel ? ` style="flex:${((1 - detailProportion) * 100).toFixed(2)} 1 0"` : "";

  container.innerHTML = `
    <div class="commit-detail-layout">
      <section class="detail-files"${filesStyle}>
        <div class="files-header" role="toolbar" aria-label="Changes toolbar">
          <button class="icon-btn" id="btn-show-diff" title="Show Diff" ${files.length === 0 ? "disabled" : ""}><span class="codicon codicon-diff"></span></button>
          <span class="files-toolbar-spacer"></span>
          <button class="icon-btn" id="btn-changes-options" title="View Options" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-settings-gear"></span></button>
        </div>
        <div class="file-tree" id="file-tree" role="tree" tabindex="0" aria-label="Changed files">
          ${
            !commit
              ? '<div class="detail-empty-status">Select commit to view changes</div>'
              : changesLoading
                ? '<div class="detail-loading" role="status"><span class="state-spinner" aria-hidden="true"></span><span>Loading…</span></div>'
                : files.length === 0
                  ? '<div class="detail-empty-status">No changes</div>'
                  : state.fileViewMode === "tree"
                    ? renderFileTree(fileTree, 0)
                    : renderFlatFileList(files)
          }
        </div>
      </section>
      ${showDetails && !_isComparePanel ? '<div class="changes-details-resize" id="resize-changes-details" role="separator" tabindex="0" aria-orientation="horizontal" aria-label="Resize changes and details" aria-valuemin="10" aria-valuemax="90" aria-valuenow="' + Math.round(detailProportion * 100) + '"></div>' : ""}
      ${showDetails ? `<section class="detail-meta"${metaStyle}>
        ${
          !commit
            ? '<div class="detail-empty-status">No commits selected</div>'
            : shownCommits.map((item) => renderCommitDetailsPanel(item, !multi)).join('<div class="detail-separator"></div>') +
              (commits.length > MAX_DETAIL_COMMITS
                ? `<div class="detail-separator"></div><div class="detail-overflow">(showing ${MAX_DETAIL_COMMITS} of ${commits.length} selected commits)</div>`
                : "")
        }
      </section>` : ""}
    </div>
  `;

  const changesResize = document.getElementById("resize-changes-details");
  if (changesResize) {
    setupProportionSplitter(
      changesResize,
      () => container.querySelector<HTMLElement>(".commit-detail-layout"),
      true,
      () => ({ min: 0.1, max: 0.9 }),
      applyDetailsSplit,
      getDetailsSplitProportion,
    );
  }

  container.querySelectorAll<HTMLElement>("[data-copy-hash]").forEach((el) => {
    const copy = () => vscode.postMessage({ type: "copy-to-clipboard", text: el.dataset.copyHash! });
    el.addEventListener("click", copy);
    el.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        copy();
      }
    });
  });

  container.querySelectorAll<HTMLElement>(".go-to-hash").forEach((el) => {
    el.addEventListener("click", (event) => {
      event.preventDefault();
      goToCommit(el.dataset.hash!);
    });
  });

  const openFileDiff = (filePath: string) => {
    if (!commit) return;
    if (!multi) {
      openDetailFileDiff(commit.hash, filePath, files);
      return;
    }
    const change = (files as MergedChange[]).find((candidate) => candidate.path === filePath);
    if (!change) return;
    vscode.postMessage({
      type: "open-diff",
      filePath,
      leftRef: change.leftRef,
      rightRef: change.rightRef,
      leftFilePath: change.leftPath,
      rightFilePath: filePath,
    });
  };

  document.getElementById("btn-show-diff")?.addEventListener("click", () => {
    const target = state.selectedDetailFilePath || files[0]?.path;
    if (target) openFileDiff(target);
  });
  document.getElementById("btn-changes-options")?.addEventListener("click", (event) => {
    showChangesViewOptionsMenu(event.currentTarget as HTMLElement);
  });

  container.querySelectorAll(".tree-dir .tree-toggle").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const dir = (el as HTMLElement).closest(".tree-dir")!;
      const children = dir.nextElementSibling;
      if (children?.classList.contains("tree-children")) {
        children.classList.toggle("hidden");
        const collapsed = children.classList.contains("hidden");
        el.classList.toggle("codicon-chevron-right", collapsed);
        el.classList.toggle("codicon-chevron-down", !collapsed);
        const folderIcon = dir.querySelector(".dir-icon");
        folderIcon?.classList.toggle("codicon-folder", collapsed);
        folderIcon?.classList.toggle("codicon-folder-opened", !collapsed);
      }
    });
  });

  container.querySelectorAll(".file-node").forEach((el) => {
    el.addEventListener("click", () => {
      const filePath = (el as HTMLElement).dataset.path!;
      state.selectedDetailFilePath = filePath;
      container.querySelectorAll<HTMLElement>(".file-node").forEach((node) => {
        node.classList.remove("selected");
        node.setAttribute("aria-selected", "false");
        node.tabIndex = -1;
      });
      el.classList.add("selected");
      el.setAttribute("aria-selected", "true");
      (el as HTMLElement).tabIndex = 0;
      (el as HTMLElement).focus();
    });
    el.addEventListener("dblclick", () => {
      openFileDiff((el as HTMLElement).dataset.path!);
    });
    el.addEventListener("keydown", (event) => {
      const keyboardEvent = event as KeyboardEvent;
      if (keyboardEvent.key === "Enter") {
        keyboardEvent.preventDefault();
        openFileDiff((el as HTMLElement).dataset.path!);
        return;
      }
      if (keyboardEvent.key !== "ArrowDown" && keyboardEvent.key !== "ArrowUp") return;
      keyboardEvent.preventDefault();
      const nodes = Array.from(container.querySelectorAll<HTMLElement>(".file-node"));
      const index = nodes.indexOf(el as HTMLElement);
      const next = Math.max(0, Math.min(nodes.length - 1, index + (keyboardEvent.key === "ArrowDown" ? 1 : -1)));
      nodes[next]?.click();
    });
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (!commit) return;
      const filePath = (el as HTMLElement).dataset.path!;
      const file = files.find((candidate) => candidate.path === filePath);
      const hash = multi ? (file as MergedChange | undefined)?.rightRef ?? commit.hash : commit.hash;
      showFileContextMenu(e as MouseEvent, hash, filePath, file?.oldPath);
    });
  });

  const detailFileTree = document.getElementById("file-tree");
  const detailFileNodes = Array.from(
    container.querySelectorAll<HTMLElement>(".file-node"),
  );
  const initialDetailFile =
    detailFileNodes.find((node) => node.dataset.path === state.selectedDetailFilePath) ||
    detailFileNodes[0];
  if (initialDetailFile) initialDetailFile.tabIndex = 0;
  detailFileTree?.addEventListener("keydown", (event) => {
    if (event.target !== detailFileTree) return;
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Enter") return;
    const target = initialDetailFile || detailFileNodes[0];
    if (!target) return;
    target.focus();
    if (event.key === "Enter") target.click();
    event.preventDefault();
  });

  // Render branches containing if available
  if (!multi) renderBranchesContaining();
}

/** Vcs.Log.ChangesBrowser.PresentationSettings: Group By, then Configure Layout. */
function showChangesViewOptionsMenu(anchor: HTMLElement): void {
  anchor.setAttribute("aria-expanded", "true");
  const rect = anchor.getBoundingClientRect();
  showContextMenu(rect.left, rect.bottom, [
    { kind: "group", label: "Group By" },
    {
      label: "Directory",
      checked: state.fileViewMode === "tree",
      action: () => {
        state.fileViewMode = state.fileViewMode === "tree" ? "flat" : "tree";
        persistUiState();
        renderCommitDetail();
      },
    },
    { kind: "group", label: "Layout" },
    {
      label: "Show Details",
      checked: state.detailsVisible,
      action: () => {
        state.detailsVisible = !state.detailsVisible;
        persistUiState();
        renderCommitDetail();
      },
    },
  ], { caption: "View Options" });
}

function openDetailFileDiff(
  hash: string,
  filePath: string,
  files: FileChange[],
): void {
  const file = files.find((candidate) => candidate.path === filePath);
  vscode.postMessage({
    type: "open-diff",
    hash,
    filePath,
    leftFilePath: file?.oldPath || filePath,
    rightFilePath: filePath,
  });
}

interface FileTreeNode {
  name: string;
  path: string;
  isDir: boolean;
  children: FileTreeNode[];
  file?: FileChange;
  fileCount: number;
}

function buildFileTree(files: FileChange[]): FileTreeNode[] {
  const root: FileTreeNode = {
    name: "",
    path: "",
    isDir: true,
    children: [],
    fileCount: 0,
  };

  for (const file of files) {
    const parts = file.path.split("/");
    let current = root;
    let pathSoFar = "";

    for (let i = 0; i < parts.length; i++) {
      pathSoFar += (i > 0 ? "/" : "") + parts[i];
      const isLast = i === parts.length - 1;

      if (isLast) {
        current.children.push({
          name: parts[i],
          path: file.path,
          isDir: false,
          children: [],
          file,
          fileCount: 0,
        });
      } else {
        let existing = current.children.find(
          (c) => c.name === parts[i] && c.isDir,
        );
        if (!existing) {
          existing = {
            name: parts[i],
            path: pathSoFar,
            isDir: true,
            children: [],
            fileCount: 0,
          };
          current.children.push(existing);
        }
        current = existing;
      }
    }
  }

  // Compute file counts
  function countFiles(node: FileTreeNode): number {
    if (!node.isDir) return 1;
    node.fileCount = node.children.reduce((sum, c) => sum + countFiles(c), 0);
    return node.fileCount;
  }
  countFiles(root);

  // Collapse single-child directories
  function collapse(nodes: FileTreeNode[]): FileTreeNode[] {
    return nodes.map((node) => {
      if (node.isDir && node.children.length === 1 && node.children[0].isDir) {
        const child = node.children[0];
        return collapse([
          {
            ...child,
            name: `${node.name}/${child.name}`,
            fileCount: child.fileCount,
          },
        ])[0];
      }
      if (node.isDir) {
        node.children = collapse(node.children);
      }
      return node;
    });
  }

  return collapse(root.children);
}

function renderFileTree(nodes: FileTreeNode[], depth: number): string {
  return nodes
    .map((node) => {
      const indent = depth * 16;
      if (node.isDir) {
        return `
        <div class="tree-dir" style="padding-left: ${indent}px;">
          <span class="tree-toggle codicon codicon-chevron-down"></span>
          <span class="dir-icon codicon codicon-folder-opened"></span>
          <span class="dir-name">${escapeHtml(node.name)}</span>
          <span class="file-count">${node.fileCount} file${node.fileCount > 1 ? "s" : ""}</span>
        </div>
        <div class="tree-children">${renderFileTree(node.children, depth + 1)}</div>
      `;
      }
      const statusClass = `file-status-${node.file?.status || "modified"}`;
      const selectedClass = state.selectedDetailFilePath === node.path ? " selected" : "";
      return `
      <div class="file-node ${statusClass}${selectedClass}" style="padding-left: ${indent}px;"
        data-path="${escapeHtml(node.path)}" tabindex="-1" role="treeitem" aria-selected="${selectedClass ? "true" : "false"}">
        <span class="file-icon">${getFileIcon(node.name)}</span>
        <span class="file-name">${escapeHtml(node.name)}</span>
      </div>
    `;
    })
    .join("");
}

// ── Context Menus ──

function showCompareCommitContextMenuAt(x: number, y: number, hash: string): void {
  showCompareCommitContextMenu(
    { clientX: x, clientY: y } as MouseEvent,
    hash,
  );
}

/**
 * CompareBranchesPanel has a deliberately small message surface. Keep this
 * menu limited to commit inspection actions that its host routes; branch,
 * history-rewrite, reset, apply and browser actions belong to the main Log.
 */
function showCompareCommitContextMenu(e: MouseEvent, hash: string): void {
  removeContextMenu();
  const commit = findCommitByHash(hash);
  if (!commit) return;

  const items: MenuItem[] = [
    { kind: "group", label: "Copy" },
    {
      label: "Copy Commit Hash",
      icon: "⧉",
      action: () =>
        vscode.postMessage({ type: "copy-to-clipboard", text: hash }),
    },
    {
      label: "Copy Revision Number",
      icon: "⧉",
      action: () =>
        vscode.postMessage({
          type: "copy-to-clipboard",
          text: commit.shortHash,
        }),
    },
    {
      label: "Copy Commit Message",
      icon: "⌶",
      action: () =>
        vscode.postMessage({
          type: "copy-to-clipboard",
          text: commit.subject,
        }),
    },
    { kind: "separator" },
    { kind: "group", label: "Inspect" },
    {
      label: "Show Commit Details",
      icon: "⌶",
      action: () => selectCommit(hash),
    },
    {
      label: "Show Diff",
      icon: "⇆",
      action: () => openCommitFirstDiff(hash),
    },
    {
      label: "Compare with Local",
      icon: "⇆",
      action: () => vscode.postMessage({ type: "compare-with-local", hash }),
    },
  ];

  showContextMenu(e.clientX, e.clientY, items, {
    hash: commit.shortHash,
    subject: commit.subject,
  });
}

function showCommitContextMenuAt(x: number, y: number, hash: string): void {
  showCommitContextMenu({ clientX: x, clientY: y } as MouseEvent, hash);
}

function showCommitContextMenu(e: MouseEvent, hash: string): void {
  removeContextMenu();
  const commit = findCommitByHash(hash);
  if (!commit) return;

  const isHead = commit.refs.some((r) => r.type === "head");
  const multiSelected =
    state.selectedCommits.size > 1 && state.selectedCommits.has(hash);
  // Oldest first, as IntelliJ applies multi-commit operations.
  const selected = multiSelected
    ? state.commits.filter((c) => state.selectedCommits.has(c.hash)).reverse()
    : [commit];
  const selectedHashes = selected.map((c) => c.hash);
  const child = state.commits.find((candidate) => candidate.parents.includes(hash));
  const parent = commit.parents[0];
  const hasMerge = selected.some((c) => c.parents.length > 1);
  const items: MenuItem[] = [];

  // ── Vcs.Log.ContextMenu + Dvcs.Log.ContextMenu (IntelliJ order) ──
  items.push(
    {
      label: "Copy Revision Number",
      icon: "copy",
      kbd: "⌥⇧⌘C",
      action: () =>
        vscode.postMessage({ type: "copy-to-clipboard", text: selectedHashes.slice().reverse().join(" ") }),
    },
    {
      label: "Create Patch…",
      icon: "diff-single",
      action: () =>
        multiSelected
          ? vscode.postMessage({ type: "create-patch-from-commits", hashes: selectedHashes })
          : vscode.postMessage({ type: "create-patch-from-commit", hash }),
    },
    {
      label: "Cherry-Pick",
      icon: "cherry-pick",
      action: () => {
        if (multiSelected) {
          vscode.postMessage({ type: "cherry-pick-multiple", hashes: selectedHashes });
          state.selectedCommits.clear();
        } else {
          vscode.postMessage({ type: "cherry-pick", hash });
        }
      },
    },
    { kind: "separator" },
  );
  if (!multiSelected) {
    // Git.Log.ContextMenu.CheckoutBrowse: GitCheckoutActionGroup turns into a
    // "Checkout" popup when local branches (other than the current) point here.
    const checkoutBranches = commit.refs
      .filter((ref) => ref.type === "local" && ref.name !== state.currentBranch)
      .map((ref) => ref.name);
    const checkoutRevision = (label: string): MenuItem => ({
      label,
      action: () => vscode.postMessage({ type: "checkout-branch", name: hash }),
    });
    if (checkoutBranches.length > 0) {
      items.push({
        kind: "submenu",
        label: "Checkout",
        items: [
          ...checkoutBranches.map((name): MenuItem => ({
            label: name,
            action: () => vscode.postMessage({ type: "checkout-branch", name }),
          })),
          checkoutRevision(`Revision '${commit.shortHash}'`),
        ],
      });
    } else {
      items.push(checkoutRevision(`Checkout Revision '${commit.shortHash}'`));
    }
    items.push({
      label: "Show Repository at Revision",
      action: () => vscode.postMessage({ type: "browse-repo-at-revision", hash }),
    });
  }
  if (selected.length === 2) {
    items.push({
      label: "Compare Versions",
      icon: "diff",
      action: () =>
        vscode.postMessage({
          type: "compare-two-commits",
          hash1: selectedHashes[0],
          hash2: selectedHashes[1],
        }),
    });
  }
  if (!multiSelected) {
    items.push({
      label: "Compare with Local",
      action: () => vscode.postMessage({ type: "compare-with-local", hash }),
    });
  }
  items.push({ kind: "separator" });

  // ── Git.Log.ContextMenu ──
  items.push(
    {
      label: "Reset Current Branch to Here…",
      icon: "discard",
      disabled: multiSelected,
      action: () => showResetDialog(commit),
    },
    {
      // GitRevertAction: "Revert {0,choice,1#Commit|2#Commits}", merges excluded.
      label: selected.length > 1 ? "Revert Commits" : "Revert Commit",
      disabled: hasMerge,
      description: hasMerge ? "Cannot revert a merge commit" : undefined,
      action: () =>
        multiSelected
          ? vscode.postMessage({ type: "revert-commits", hashes: selectedHashes.slice().reverse() })
          : vscode.postMessage({ type: "revert-commit", hash }),
    },
    {
      label: "Undo Commit…",
      disabled: multiSelected || !isHead,
      action: () => vscode.postMessage({ type: "uncommit" }),
    },
    { kind: "separator" },
    {
      label: "Edit Commit Message…",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "reword-commit", hash }),
    },
    {
      label: "Fixup…",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "fixup-commit", hash }),
    },
    {
      label: "Squash Into…",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "squash-commit", hash }),
    },
    {
      // GitDropLogAction: the extension checks the history first and asks
      // for confirmation only when the commits can be dropped.
      label: selected.length > 1 ? "Drop Commits" : "Drop Commit",
      danger: true,
      action: () => {
        if (selected.length > 1) {
          vscode.postMessage({ type: "drop-commits", hashes: selectedHashes });
        } else {
          vscode.postMessage({ type: "drop-commit", hash });
        }
      },
    },
    {
      label: "Squash Commits…",
      disabled: selected.length < 2,
      action: () => vscode.postMessage({ type: "squash-commits", hashes: selectedHashes }),
    },
    {
      label: "Interactively Rebase from Here…",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "fetch-interactive-rebase", hash }),
    },
    {
      label: "Push All up to Here…",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "push-up-to-commit", hash }),
    },
    { kind: "separator" },
  );
  if (!multiSelected) items.push(...buildCommitRefOperationItems(commit));
  items.push(
    {
      label: "New Branch…",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "new-branch-from-commit", from: hash }),
    },
    {
      label: "New Tag…",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "new-tag-at-commit", hash }),
    },
    { kind: "separator" },
    {
      label: "Go to Child Commit",
      kbd: "←",
      disabled: multiSelected || !child,
      action: () => goToAdjacentCommit(false, { x: e.clientX, y: e.clientY }),
    },
    {
      label: "Go to Parent Commit",
      kbd: "→",
      disabled: multiSelected || !parent,
      action: () => goToAdjacentCommit(true, { x: e.clientX, y: e.clientY }),
    },
    { kind: "separator" },
    {
      label: "Open in Browser",
      icon: "globe",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "open-in-browser", hash }),
    },
    {
      label: "Copy Web Link",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "copy-web-link", hash }),
    },
  );

  showContextMenu(e.clientX, e.clientY, items, {
    caption: multiSelected ? `${selected.length} commits` : `Commit ${commit.shortHash}`,
  });
}

/**
 * GitLogBranchOperationsActionGroup: "Branch 'x' ▸" / "Tag 'y' ▸" popups with
 * the Refs-panel actions for the refs on this commit (popup "Branches ▸" when
 * more than 2 branches, "Tags ▸" when more than 1 tag). Without branches,
 * GitRebaseOntoCommitAction offers rebasing the current branch onto it.
 */
function buildCommitRefOperationItems(commit: CommitInfo): MenuItem[] {
  const branchRefs = commit.refs.filter(
    (ref) => (ref.type === "local" && ref.name !== state.currentBranch) || ref.type === "remote",
  );
  const tagRefs = commit.refs.filter((ref) => ref.type === "tag");
  const result: MenuItem[] = [];

  if (branchRefs.length > 0) {
    const grouped = branchRefs.length > 2;
    const branchMenus = branchRefs
      .map((ref): MenuItem | null => {
        const branchItems = buildBranchMenuItems(ref.name);
        if (branchItems.length === 0) return null;
        return { kind: "submenu", label: grouped ? ref.name : `Branch '${ref.name}'`, items: branchItems };
      })
      .filter((item): item is MenuItem => item !== null);
    if (grouped) result.push({ kind: "submenu", label: "Branches", items: branchMenus });
    else result.push(...branchMenus);
  } else if (state.currentBranch && !state.inCurrentBranchHashes.has(commit.hash)) {
    result.push({
      label: `Rebase '${state.currentBranch}' onto Selected Commit`,
      description: `Rebase '${state.currentBranch}' onto ${commit.shortHash} "${commit.subject}"`,
      action: () => vscode.postMessage({ type: "rebase-onto", name: commit.hash }),
    });
  }

  if (tagRefs.length > 0) {
    const grouped = tagRefs.length > 1;
    const tagMenus = tagRefs
      .map((ref): MenuItem | null => {
        const tagItems = buildTagMenuItems(ref.name);
        if (tagItems.length === 0) return null;
        return { kind: "submenu", label: grouped ? ref.name : `Tag '${ref.name}'`, items: tagItems };
      })
      .filter((item): item is MenuItem => item !== null);
    if (grouped) result.push({ kind: "submenu", label: "Tags", items: tagMenus });
    else result.push(...tagMenus);
  }
  return result;
}

/** VcsLogGraphTable.performCopy: one line per selected row with the visible columns. */
function copySelectedCommitRows(): void {
  const rows = state.selectedCommits.size > 1
    ? state.commits.filter((commit) => state.selectedCommits.has(commit.hash))
    : state.selectedCommit ? [state.selectedCommit] : [];
  if (rows.length === 0) return;
  const text = rows
    .slice(0, 1000)
    .map((commit) => [
      commit.subject,
      ...(state.showAuthorColumn ? [getAuthorPresentation(commit)] : []),
      ...(state.showDateColumn ? [formatDate(getDisplayTimestamp(commit))] : []),
      ...(state.showHashColumn ? [commit.shortHash] : []),
    ].join(" "))
    .join("\n");
  vscode.postMessage({ type: "copy-to-clipboard", text });
}

/**
 * GoToParentOrChildAction: with one target jump to it, with several show the
 * "Select Parent/Child to Navigate" popup.
 */
function goToAdjacentCommit(parent: boolean, anchor?: { x: number; y: number }): void {
  if (state.selectedCommits.size > 1 || !state.selectedCommit) return;
  const commit = state.selectedCommit;
  const targets = parent
    ? commit.parents
    : state.commits.filter((candidate) => candidate.parents.includes(commit.hash)).map((candidate) => candidate.hash);
  if (targets.length === 0) return;
  if (targets.length === 1) {
    goToCommit(targets[0]);
    return;
  }
  const row = _contentEl?.querySelector<HTMLElement>(`.commit-row[data-hash="${CSS.escape(commit.hash)}"]`);
  const rect = row?.getBoundingClientRect();
  const items: MenuItem[] = [
    { kind: "group", label: parent ? "Select Parent to Navigate" : "Select Child to Navigate" },
    ...targets.map((hash, index): MenuItem => {
      const target = state.commits.find((candidate) => candidate.hash === hash);
      const subject = target ? `"${target.subject.length > 40 ? `${target.subject.slice(0, 37)}...` : target.subject}"` : "";
      const label = target
        ? `${target.shortHash} ${subject} by ${getAuthorPresentation(target)} on ${formatDetailDate(target.authorTimestamp)} at ${formatDetailTime(target.authorTimestamp)}`
        : hash.slice(0, 7);
      return { label: `${index + 1}. ${label}`, action: () => goToCommit(hash) };
    }),
  ];
  showContextMenu(anchor?.x ?? rect?.left ?? 16, anchor?.y ?? rect?.bottom ?? 36, items, {
    caption: parent ? "Select Parent to Navigate" : "Select Child to Navigate",
  });
}

/** Vcs.Log.GoToParent / GoToChild: select a commit, loading it if needed. */
function goToCommit(hash: string): void {
  state.selectedCommits.clear();
  selectCommit(hash);
  if (state.selectedIndex >= 0) ensureRowVisible(state.selectedIndex);
}

/** IntelliJ GitNewResetDialog: "<branch> -> <commit>", the description and the four modes. */
function showResetDialog(commit: CommitInfo): void {
  removeContextMenu();
  document.getElementById("reset-dialog")?.remove();
  // git.reset.mode.* (GitResetMode order).
  const modes: Array<{ value: "soft" | "mixed" | "hard" | "keep"; label: string; description: string }> = [
    { value: "soft", label: "Soft", description: "Files won't change, differences will be staged for commit." },
    { value: "mixed", label: "Mixed", description: "Files won't change, differences won't be staged." },
    { value: "hard", label: "Hard", description: "Files will be reverted to the state of the selected commit.<br>Warning: any local changes will be lost." },
    { value: "keep", label: "Keep", description: "Files will be reverted to the state of the selected commit,<br>but local changes will be kept intact." },
  ];
  const ellipsize = (text: string) => (text.length > 40 ? `${text.slice(0, 39)}…` : text);
  const source = state.currentBranch && state.currentBranch !== "HEAD" ? state.currentBranch : "HEAD";
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "reset-dialog";
  overlay.innerHTML = `
    <div class="modal-dialog" style="width:500px;max-width:calc(100vw - 24px)" role="dialog" aria-labelledby="reset-title">
      <div class="modal-header"><span id="reset-title">Git Reset</span><button class="modal-close" id="reset-close" aria-label="Close">×</button></div>
      <div class="modal-body"><div class="dialog-stack">
        <div class="reset-target"><b>${escapeHtml(source)}</b> -&gt; <b>${escapeHtml(commit.shortHash)}</b> "${escapeHtml(ellipsize(commit.subject))}" by <code>${escapeHtml(ellipsize(commit.authorName))}</code></div>
        <div class="reset-description">This will reset the current branch head to the selected commit,<br>and update the working tree and the index according to the selected mode:</div>
        <div class="reset-modes" role="radiogroup" aria-label="Reset mode">
          ${modes.map((mode) => `
            <label class="reset-mode">
              <input type="radio" name="reset-mode" value="${mode.value}" ${mode.value === lastResetMode ? "checked" : ""}>
              <span class="reset-mode-label">${mode.label}</span>
              <span class="reset-mode-description">${mode.description}</span>
            </label>`).join("")}
        </div>
      </div></div>
      <div class="modal-footer"><button class="btn btn-primary" id="reset-confirm">Reset</button><button class="btn" id="reset-cancel">Cancel</button></div>
    </div>`;
  document.body.appendChild(overlay);
  const confirm = overlay.querySelector<HTMLButtonElement>("#reset-confirm")!;
  const selectedMode = () =>
    (overlay.querySelector<HTMLInputElement>('input[name="reset-mode"]:checked')?.value ?? "mixed") as
      "soft" | "mixed" | "hard" | "keep";
  const close = () => overlay.remove();
  overlay.addEventListener("keydown", (event) => {
    if (event.key === "Escape") close();
    if (event.key === "Enter" && !(event.target instanceof HTMLButtonElement)) {
      event.preventDefault();
      confirm.click();
    }
  });
  confirm.addEventListener("click", () => {
    lastResetMode = selectedMode();
    persistUiState();
    vscode.postMessage({ type: "reset-to-commit-with-mode", hash: commit.hash, mode: lastResetMode });
    close();
  });
  overlay.querySelector("#reset-cancel")?.addEventListener("click", close);
  overlay.querySelector("#reset-close")?.addEventListener("click", close);
  ijFocus(overlay.querySelector<HTMLInputElement>('input[name="reset-mode"]:checked'));
}

/** GitBranchPopupActions.truncateBranchName (MAX_BRANCH_NAME_LENGTH = 40). */
function truncateBranchNameForMenu(name: string): string {
  return name.length <= 40 ? name : `${name.slice(0, 19)}…${name.slice(-20)}`;
}

/** GitBranchPopupActions.getCurrentBranchPresentation: the branch, or the short hash when detached. */
function getCurrentBranchMenuName(): string {
  if (state.currentBranch && state.currentBranch !== "HEAD") return state.currentBranch;
  const head = state.commits.find((commit) => commit.refs.some((ref) => ref.type === "head"));
  return head?.shortHash || "HEAD";
}

function getKnownRemoteNames(): string[] {
  const names = new Set<string>();
  for (const remote of state.remotes) names.add(remote.name);
  for (const branch of state.branches) {
    if (branch.remote) names.add(branch.remote);
    const upstreamRemote = getUpstreamRemote(branch.upstream);
    if (upstreamRemote) names.add(upstreamRemote);
  }
  return Array.from(names).sort((a, b) => branchNameCollator.compare(a, b));
}

/** GitSingleRefAction.findCheckedOutWorkingTrees (skipping the current worktree). */
function getOtherWorktreesFor(branchName: string): WorktreeInfo[] {
  return branchesPane.worktrees.filter((worktree) => worktree.branch === branchName && !worktree.prunable);
}

function deleteBranchLikeIntelliJ(branchName: string): void {
  const info = state.branches.find((branch) => branch.name === branchName);
  if (info?.remote) {
    // GitDeleteRemoteBranchOperation asks once (in the extension host).
    vscode.postMessage({ type: "delete-remote-branch", name: branchName.slice(info.remote.length + 1), remote: info.remote });
  } else {
    // GitDeleteBranchOperation: no confirmation, the notification offers Restore.
    vscode.postMessage({ type: "delete-branch", name: branchName, force: false });
  }
}

/** GitDeleteTagOperation: no confirmation, the notification offers Restore. */
function deleteTagLikeIntelliJ(tagName: string): void {
  vscode.postMessage({ type: "delete-tag", name: tagName });
}

/**
 * The `Git.Branch` action group for one branch (GitSingleRefActions), as the
 * Branches pane, the Git Branches popup and the log commit menu show it.
 */
function buildBranchMenuItems(branchName: string, includeTracked = true): MenuItem[] {
  const branchInfo = state.branches.find((b) => b.name === branchName);
  const isRemote = !!branchInfo?.remote;
  const isCurrent = !isRemote && branchName === state.currentBranch;
  const detached = !state.currentBranch || state.currentBranch === "HEAD";
  const quoted = (name: string) => `'${truncateBranchNameForMenu(name)}'`;
  const current = getCurrentBranchMenuName();
  const otherWorktrees = isRemote ? [] : getOtherWorktreesFor(branchName);
  const hasRemotes = hasAnyRemote();
  const pushRemote = getUpstreamRemote(branchInfo?.upstream) || "origin";
  const items: MenuItem[] = [];

  // Git.Branch.Backend.Checkout + Git.Checkout.Update
  if (!isCurrent) {
    items.push({
      label: "Checkout",
      action: () => vscode.postMessage({ type: "checkout-branch", name: branchName }),
    });
  }
  if (otherWorktrees.length > 0) {
    items.push({
      label: "Open Worktree…",
      action: () => vscode.postMessage({ type: "open-worktree", path: otherWorktrees[0].path }),
    });
  }
  items.push({
    label: `New Branch from ${quoted(branchName)}…`,
    icon: "+",
    description: `Create new branch from '${branchName}'`,
    action: () => vscode.postMessage({ type: "new-branch-from-branch", from: branchName }),
  });
  if (!isCurrent && otherWorktrees.length === 0) {
    items.push({
      label: `Checkout and Rebase onto ${quoted(current)}`,
      description: `Checkout '${branchName}', and rebase it onto '${current}' in one step (like \`git rebase HEAD ${branchName}\`)`,
      action: () => vscode.postMessage({ type: "checkout-and-rebase", name: branchName }),
    });
  }
  if (!isRemote && !isCurrent && hasRemotes) {
    items.push({
      label: "Checkout and Update",
      disabled: !branchInfo?.upstream,
      description: branchInfo?.upstream
        ? `Checkout '${branchName}', fetch its tracked branch '${branchInfo.upstream}', and update it in one step`
        : `Tracking branch doesn't configured for '${branchName}'`,
      action: () => vscode.postMessage({ type: "checkout-and-update", name: branchName }),
    });
  }

  // Git.Branch.Backend
  items.push({ kind: "separator" });
  if (!isCurrent) {
    items.push({
      label: `Compare with ${quoted(current)}`,
      icon: "diff",
      description: `Show commits in '${branchName}' that are missing in '${current}'`,
      action: () => vscode.postMessage({ type: "compare-with-current", name: branchName }),
    });
  }
  items.push({
    label: "Show Diff with Working Tree",
    icon: "diff",
    description: `Compare the current working tree with the tree in '${branchName}'`,
    action: () => vscode.postMessage({ type: "show-diff-with-working-tree", ref: branchName }),
  });
  items.push({ kind: "separator" });
  if (!isCurrent) {
    items.push(
      {
        label: `Rebase ${quoted(current)} onto ${quoted(branchName)}`,
        disabled: detached,
        description: detached
          ? "Rebase is not possible in the detached HEAD state"
          : `Rebase '${current}' onto '${branchName}'`,
        action: () => vscode.postMessage({ type: "rebase-onto", name: branchName }),
      },
      {
        label: `Merge ${quoted(branchName)} into ${quoted(current)}`,
        description: `Merge '${branchName}' into '${current}'`,
        action: () => vscode.postMessage({ type: "merge-branch", name: branchName }),
      },
    );
  }
  if (!isRemote) {
    items.push(
      { kind: "separator" },
      {
        label: `New Worktree from ${quoted(branchName)}…`,
        description: `Create a new Git worktree from the '${branchName}' branch of the current repository`,
        action: () => vscode.postMessage({ type: "new-worktree-from-ref", ref: branchName }),
      },
    );
  }

  items.push({ kind: "separator" });
  if (isRemote) {
    if (!detached) {
      const remote = branchInfo!.remote!;
      const pull = (strategy: "rebase" | "merge") =>
        vscode.postMessage({
          type: "pull-with-options",
          remote,
          branch: branchName.slice(remote.length + 1),
          strategy,
        });
      items.push(
        { label: `Pull into ${quoted(current)} Using Rebase`, description: `Pull into '${current}' Using Rebase`, action: () => pull("rebase") },
        { label: `Pull into ${quoted(current)} Using Merge`, description: `Pull into '${current}' Using Merge`, action: () => pull("merge") },
      );
    }
  } else {
    if (hasRemotes) {
      items.push({
        label: "Update",
        disabled: !branchInfo?.upstream,
        description: branchInfo?.upstream
          ? otherWorktrees.length > 0
            ? `Branch is checked out in the worktree at ${otherWorktrees[0].path} and will be fast-forwarded there`
            : "Fetch and fast-forward the selected branch"
          : `Tracking branch doesn't configured for '${branchName}'`,
        action: () => vscode.postMessage({ type: "update-branch", name: branchName, strategy: "merge" }),
      });
    }
    items.push({
      label: "Push…",
      kbd: "⌘⇧K",
      action: () =>
        vscode.postMessage({
          type: "fetch-push-preview",
          remote: pushRemote,
          branch: branchName,
          upstream: branchInfo?.upstream,
        }),
    });
    // GitTrackedBranchActionGroup: the same actions for the tracked branch.
    const tracked = branchInfo?.upstream;
    if (includeTracked && tracked && state.branches.some((branch) => branch.remote && branch.name === tracked)) {
      items.push({
        kind: "submenu",
        label: `Tracked Branch '${tracked}'`,
        items: buildBranchMenuItems(tracked, false),
      });
    }
    items.push(
      { kind: "separator" },
      {
        label: "Rename…",
        action: () => vscode.postMessage({ type: "rename-branch-dialog", name: branchName }),
      },
    );
  }

  if (!isCurrent) {
    items.push({
      label: "Delete",
      danger: true,
      action: () => deleteBranchLikeIntelliJ(branchName),
    });
  }
  return items;
}

function showBranchContextMenu(e: MouseEvent, branchName: string): void {
  removeContextMenu();
  const branchInfo = state.branches.find((b) => b.name === branchName);
  showContextMenu(e.clientX, e.clientY, buildBranchMenuItems(branchName), {
    caption: branchInfo?.remote ? "Remote Branch" : "Local Branch",
    branch: branchName,
  });
}

/** The `Git.Branch` group for a tag: tag-capable actions plus Push Tag. */
function buildTagMenuItems(tagName: string): MenuItem[] {
  const quoted = (name: string) => `'${truncateBranchNameForMenu(name)}'`;
  const current = getCurrentBranchMenuName();
  const isCurrent = isCurrentRef("tag", tagName);
  const items: MenuItem[] = [];
  if (!isCurrent) {
    items.push({
      label: "Checkout",
      action: () => vscode.postMessage({ type: "checkout-branch", name: tagName }),
    });
  }
  items.push(
    { kind: "separator" },
    {
      label: "Show Diff with Working Tree",
      icon: "diff",
      description: `Compare the current working tree with the tree in '${tagName}'`,
      action: () => vscode.postMessage({ type: "show-diff-with-working-tree", ref: tagName }),
    },
    { kind: "separator" },
  );
  if (!isCurrent) {
    items.push({
      label: `Merge ${quoted(tagName)} into ${quoted(current)}`,
      description: `Merge '${tagName}' into '${current}'`,
      action: () => vscode.postMessage({ type: "merge-branch", name: tagName }),
    });
  }
  items.push(
    { kind: "separator" },
    {
      label: `New Worktree from ${quoted(tagName)}…`,
      description: `Create a new Git worktree from the '${tagName}' tag of the current repository`,
      action: () => vscode.postMessage({ type: "new-worktree-from-ref", ref: tagName }),
    },
    { kind: "separator" },
  );
  // GitPushTagsActionGroup: one "Push to <remote>" per remote, a popup from 6.
  const pushItems: MenuItem[] = getKnownRemoteNames().map((remote) => ({
    label: `Push to ${remote}`,
    action: () => vscode.postMessage({ type: "push-tag", name: tagName, remote }),
  }));
  if (pushItems.length >= 6) items.push({ kind: "submenu", label: "Push Tag", items: pushItems });
  else items.push(...pushItems);
  if (!isCurrent) {
    items.push(
      { kind: "separator" },
      { label: "Delete", danger: true, action: () => deleteTagLikeIntelliJ(tagName) },
    );
  }
  return items;
}

function showTagContextMenu(e: MouseEvent, tagName: string): void {
  removeContextMenu();
  showContextMenu(e.clientX, e.clientY, buildTagMenuItems(tagName), {
    caption: "Tag",
    branch: tagName,
  });
}

/**
 * Popup menu model shared by every Git Log menu (IntelliJ ActionPopupMenu).
 * - `icon`: a glyph from GLYPH_TO_CODICON or a codicon name ("diff"). IntelliJ
 *   shows icons only for actions that declare one, so most items have none.
 * - `checked`: toggle action state; rendered as a check mark in the icon slot.
 * - `danger`: kept for semantics only. IntelliJ never colors menu items red.
 * - `kind: "submenu"`: nested popup ("Checkout ▸", "Branch 'main' ▸").
 * - `kind: "group"`: titled separator (IntelliJ `<separator key=…>`).
 * Leading, trailing and repeated separators are dropped like IntelliJ does.
 */
type MenuActionItem = {
  kind?: "item";
  label: string;
  icon?: string;
  kbd?: string;
  danger?: boolean;
  disabled?: boolean;
  checked?: boolean;
  description?: string;
  submenuArrow?: boolean;
  action: () => void;
};

type MenuSubmenuItem = {
  kind: "submenu";
  label: string;
  icon?: string;
  disabled?: boolean;
  description?: string;
  items: MenuItem[];
};

type MenuItem =
  | MenuActionItem
  | MenuSubmenuItem
  | { kind: "separator" }
  | { kind: "group"; label: string };

type MenuHeader = {
  hash?: string;
  subject?: string;
  branch?: string;
  caption?: string;
};

type LegacyMenuItem = { label: string; action: () => void };

// Map menu/dialog unicode glyphs onto VS Code codicons. Falls back to the
// raw glyph if no mapping exists.
const GLYPH_TO_CODICON: Record<string, string> = {
  "↧": "arrow-circle-down", // checkout
  "↥": "arrow-circle-up",
  "↑": "arrow-up", // push
  "+": "add",
  "✎": "edit",
  "✕": "trash",
  "⤳": "git-merge",
  "↻": "sync",
  "⇆": "git-compare",
  "⌘": "repo-pull", // cherry-pick: "pull a single commit over"
  "⧉": "copy",
  "⌶": "comment",
  "↶": "discard",
  "→": "arrow-right",
  "⌖": "target",
  "⎇": "git-branch",
  "⇡": "cloud",
  "▷": "tag",
};

function iconToHtml(icon: string | undefined): string {
  if (!icon) return "";
  if (INLINE_ICONS[icon]) return INLINE_ICONS[icon];
  const codicon = GLYPH_TO_CODICON[icon] ?? (/^[a-z][a-z0-9-]+$/.test(icon) ? icon : undefined);
  if (codicon) return `<span class="codicon codicon-${codicon}"></span>`;
  return escapeHtml(icon);
}

function showContextMenu(
  x: number,
  y: number,
  items: (MenuItem | LegacyMenuItem)[],
  header?: MenuHeader,
): void {
  if (!document.querySelector(".context-menu")) {
    _contextMenuReturnFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
  } else {
    closeContextMenuLevels(0);
  }
  // IntelliJ popup menus have no header; `header` only names the menu for
  // assistive technology.
  const menu = buildContextMenuElement(
    items,
    0,
    header?.caption || header?.branch || header?.subject || "Actions",
  );
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  document.body.appendChild(menu);
  clampContextMenuToViewport(menu, x, y);
  menu.querySelector<HTMLElement>(".context-menu-item:not(.disabled)")?.focus();
  // Use mousedown (not click) so dismissal works even if DOM is rebuilt during the event
  document.addEventListener("mousedown", removeContextMenu, { once: true });
  document.addEventListener("keydown", _onContextMenuKeyDown);
}

let _submenuHoverTimer: number | null = null;
const _submenuAnchors = new WeakMap<HTMLElement, HTMLElement>();

function isMenuSeparatorLike(item: MenuItem | LegacyMenuItem): boolean {
  return ("kind" in item && (item.kind === "separator" || item.kind === "group")) ||
    (!("kind" in item) && (item as LegacyMenuItem).label === "─");
}

/** Drops leading/trailing/repeated separators; a titled group replaces a plain separator. */
function normalizeMenuItems(items: (MenuItem | LegacyMenuItem)[]): (MenuItem | LegacyMenuItem)[] {
  const result: (MenuItem | LegacyMenuItem)[] = [];
  for (const item of items) {
    if (isMenuSeparatorLike(item)) {
      const isGroup = "kind" in item && item.kind === "group";
      const previous = result[result.length - 1];
      if (!previous) {
        if (isGroup) result.push(item);
        continue;
      }
      if (isMenuSeparatorLike(previous)) {
        if (isGroup) result[result.length - 1] = item;
        continue;
      }
      result.push(item);
      continue;
    }
    result.push(item);
  }
  while (result.length > 0 && isMenuSeparatorLike(result[result.length - 1])) result.pop();
  return result;
}

function menuLevelOf(menu: Element | null): number {
  return Number((menu as HTMLElement | null)?.dataset.level ?? 0);
}

function closeContextMenuLevels(fromLevel: number): void {
  document.querySelectorAll<HTMLElement>(".context-menu").forEach((menu) => {
    if (menuLevelOf(menu) < fromLevel) return;
    _submenuAnchors.get(menu)?.setAttribute("aria-expanded", "false");
    menu.remove();
  });
}

function scheduleSubmenuHover(run: () => void): void {
  if (_submenuHoverTimer !== null) window.clearTimeout(_submenuHoverTimer);
  _submenuHoverTimer = window.setTimeout(() => {
    _submenuHoverTimer = null;
    run();
  }, 120);
}

function cancelSubmenuHover(): void {
  if (_submenuHoverTimer === null) return;
  window.clearTimeout(_submenuHoverTimer);
  _submenuHoverTimer = null;
}

function openContextSubmenu(anchor: HTMLElement, submenu: MenuSubmenuItem, level: number, focusFirst: boolean): void {
  cancelSubmenuHover();
  const open = document.querySelector<HTMLElement>(`.context-menu[data-level="${level}"]`);
  if (open && _submenuAnchors.get(open) === anchor) {
    if (focusFirst) open.querySelector<HTMLElement>(".context-menu-item:not(.disabled)")?.focus();
    return;
  }
  closeContextMenuLevels(level);
  const menu = buildContextMenuElement(submenu.items, level, submenu.label);
  _submenuAnchors.set(menu, anchor);
  document.body.appendChild(menu);
  const margin = 4;
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  const anchorRect = anchor.getBoundingClientRect();
  const rect = menu.getBoundingClientRect();
  let left = anchorRect.right - 2;
  if (left + rect.width + margin > vw) left = Math.max(margin, anchorRect.left - rect.width + 2);
  let top = anchorRect.top - 4;
  if (top + rect.height + margin > vh) top = Math.max(margin, vh - rect.height - margin);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  anchor.setAttribute("aria-expanded", "true");
  if (focusFirst) menu.querySelector<HTMLElement>(".context-menu-item:not(.disabled)")?.focus();
}

function buildContextMenuElement(
  items: (MenuItem | LegacyMenuItem)[],
  level: number,
  ariaLabel: string,
): HTMLElement {
  const menu = document.createElement("div");
  menu.className = level === 0 ? "context-menu" : "context-menu context-submenu";
  menu.dataset.level = String(level);
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", ariaLabel);
  // Clicks on padding/separators must not reach the document dismiss handler.
  menu.addEventListener("mousedown", (e) => e.stopPropagation());
  menu.addEventListener("mouseenter", () => {
    // Moving into a submenu keeps it (and its anchor) open.
    if (level > 0) cancelSubmenuHover();
  });

  for (const item of normalizeMenuItems(items)) {
    if (isMenuSeparatorLike(item)) {
      if ("kind" in item && item.kind === "group") {
        const g = document.createElement("div");
        g.className = "context-menu-group-title";
        g.setAttribute("role", "presentation");
        g.textContent = item.label;
        menu.appendChild(g);
      } else {
        const sep = document.createElement("div");
        sep.className = "context-menu-separator";
        sep.setAttribute("role", "separator");
        menu.appendChild(sep);
      }
      continue;
    }

    const isSubmenu = "kind" in item && item.kind === "submenu";
    const it = item as MenuActionItem | MenuSubmenuItem | LegacyMenuItem;
    const disabled = (it as { disabled?: boolean }).disabled === true;
    const checked = (it as { checked?: boolean }).checked;
    const icon = (it as { icon?: string }).icon;
    const kbd = (it as { kbd?: string }).kbd;
    const description = (it as { description?: string }).description;
    const danger = (it as { danger?: boolean }).danger === true;
    const showArrow = isSubmenu || (it as { submenuArrow?: boolean }).submenuArrow === true;

    const el = document.createElement("div");
    el.className = "context-menu-item" + (danger ? " danger" : "") + (disabled ? " disabled" : "") +
      (isSubmenu ? " has-submenu" : "");
    el.setAttribute("role", checked === undefined ? "menuitem" : "menuitemcheckbox");
    if (checked !== undefined) el.setAttribute("aria-checked", String(checked));
    el.setAttribute("tabindex", "-1");
    if (disabled) el.setAttribute("aria-disabled", "true");
    if (description) el.title = description;
    if (isSubmenu) {
      el.setAttribute("aria-haspopup", "menu");
      el.setAttribute("aria-expanded", "false");
    }

    const iconSpan = document.createElement("span");
    iconSpan.className = "menu-icon";
    iconSpan.innerHTML = checked ? '<span class="codicon codicon-check"></span>' : iconToHtml(icon);
    el.appendChild(iconSpan);

    const labelSpan = document.createElement("span");
    labelSpan.className = "menu-label";
    labelSpan.textContent = it.label;
    el.appendChild(labelSpan);

    if (kbd) {
      const kbdSpan = document.createElement("span");
      kbdSpan.className = "menu-kbd";
      kbdSpan.textContent = kbd;
      el.appendChild(kbdSpan);
    }

    if (showArrow) {
      const arrow = document.createElement("span");
      arrow.className = "menu-arrow codicon codicon-chevron-right";
      arrow.setAttribute("aria-hidden", "true");
      el.appendChild(arrow);
    }

    el.addEventListener("mouseenter", () => {
      if (!el.isConnected) return;
      el.focus({ preventScroll: true });
      if (isSubmenu && !disabled) {
        scheduleSubmenuHover(() => openContextSubmenu(el, it as MenuSubmenuItem, level + 1, false));
      } else {
        scheduleSubmenuHover(() => closeContextMenuLevels(level + 1));
      }
    });

    el.addEventListener("mousedown", (e) => {
      e.stopPropagation(); // prevent document mousedown from removing menu before action runs
      if (disabled) return;
      if (isSubmenu) {
        openContextSubmenu(el, it as MenuSubmenuItem, level + 1, true);
        return;
      }
      removeContextMenu();
      (it as MenuActionItem | LegacyMenuItem).action();
    });
    menu.appendChild(el);
  }
  return menu;
}

// Reposition the menu so it stays inside the viewport. If it would overflow
// the bottom, flip upward (anchor bottom at click). If it would overflow the
// right, flip left. Mirrors how IntelliJ keeps menus on screen.
function clampContextMenuToViewport(
  menu: HTMLElement,
  clickX: number,
  clickY: number,
): void {
  const margin = 4;
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  const r = menu.getBoundingClientRect();
  let nx = clickX;
  let ny = clickY;
  if (nx + r.width + margin > vw) {
    nx = Math.max(margin, clickX - r.width);
  }
  if (ny + r.height + margin > vh) {
    // Prefer flipping above the click point; fall back to bottom-clamped.
    if (clickY - r.height >= margin) {
      ny = clickY - r.height;
    } else {
      ny = Math.max(margin, vh - r.height - margin);
    }
  }
  menu.style.left = `${nx}px`;
  menu.style.top = `${ny}px`;
}

function _onContextMenuKeyDown(e: KeyboardEvent): void {
  const menus = Array.from(document.querySelectorAll<HTMLElement>(".context-menu"));
  if (menus.length === 0) return;
  const focused = document.activeElement instanceof HTMLElement
    ? document.activeElement.closest<HTMLElement>(".context-menu")
    : null;
  const menu = focused ?? menus.reduce((a, b) => (menuLevelOf(b) > menuLevelOf(a) ? b : a));
  const level = menuLevelOf(menu);
  if (e.key === "Escape" || (e.key === "ArrowLeft" && level > 0)) {
    e.preventDefault();
    e.stopPropagation();
    if (level > 0) {
      const anchor = _submenuAnchors.get(menu);
      closeContextMenuLevels(level);
      anchor?.focus();
    } else if (e.key === "Escape") {
      removeContextMenu();
    }
    return;
  }
  const items = Array.from(menu.querySelectorAll<HTMLElement>(".context-menu-item:not(.disabled)"));
  if (items.length === 0) return;
  const current = items.indexOf(document.activeElement as HTMLElement);
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    const delta = e.key === "ArrowDown" ? 1 : -1;
    const start = current < 0 ? (delta > 0 ? -1 : 0) : current;
    items[(start + delta + items.length) % items.length].focus();
    e.preventDefault();
  } else if (e.key === "Home" || e.key === "End") {
    items[e.key === "Home" ? 0 : items.length - 1].focus();
    e.preventDefault();
  } else if (e.key === "ArrowRight") {
    const target = current >= 0 ? items[current] : null;
    if (target?.classList.contains("has-submenu")) {
      target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      e.preventDefault();
    }
  } else if (e.key === "Enter" || e.key === " ") {
    const target = current >= 0 ? items[current] : items[0];
    target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    e.preventDefault();
  } else if (e.key === "Tab") {
    removeContextMenu();
  }
}

function removeContextMenu(): void {
  cancelSubmenuHover();
  document.querySelectorAll(".context-menu").forEach((menu) => menu.remove());
  document.removeEventListener("keydown", _onContextMenuKeyDown);
  document.removeEventListener("mousedown", removeContextMenu);
  document
    .querySelectorAll<HTMLElement>("[aria-expanded='true']")
    .forEach((trigger) => trigger.setAttribute("aria-expanded", "false"));
  const target = _contextMenuReturnFocus;
  _contextMenuReturnFocus = null;
  if (target?.isConnected) target.focus();
}

// ── Filter Handlers ──

// Typed filter text is recorded immediately and only the request is
// debounced: render() rebuilds the inputs from state.filter, which would
// otherwise discard text typed within the debounce window. One shared timer
// survives those rebuilds.
const fetchFilteredLog = debounce(() => {
  vscode.postMessage({ type: "fetch-log", filter: state.filter });
}, 500);

function setupFilterHandlers(): void {
  document.getElementById("text-filter")?.addEventListener("input", (e) => {
    state.filter.text = (e.target as HTMLInputElement).value || undefined;
    fetchFilteredLog();
  });

  document.getElementById("btn-regex")?.addEventListener("click", () => {
    state.filter.textRegex = !state.filter.textRegex;
    vscode.postMessage({ type: "fetch-log", filter: state.filter });
    render();
  });

  document.getElementById("btn-case")?.addEventListener("click", () => {
    state.filter.textCaseSensitive = !state.filter.textCaseSensitive;
    vscode.postMessage({ type: "fetch-log", filter: state.filter });
    render();
  });

  // FilterComponent: click opens the popup, × (or Delete) resets the filter.
  document.querySelectorAll<HTMLElement>(".filter-chip").forEach((chip) => {
    const kind = chip.dataset.filter as LogFilterKind;
    chip.addEventListener("click", (event) => {
      if ((event.target as HTMLElement).closest("[data-clear-filter]")) {
        event.stopPropagation();
        clearLogFilter(kind);
        return;
      }
      showLogFilterPopup(kind, chip);
    });
    chip.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === "ArrowDown" || event.key === " ") {
        event.preventDefault();
        showLogFilterPopup(kind, chip);
      } else if ((event.key === "Delete" || event.key === "Backspace") && chip.classList.contains("active")) {
        event.preventDefault();
        clearLogFilter(kind);
      }
    });
  });

  document.getElementById("btn-graph-options")?.addEventListener("click", (e) => {
    showGraphOptionsMenu(e.currentTarget as HTMLElement);
  });

  document.getElementById("btn-view-options")?.addEventListener("click", (e) => {
    showViewOptionsMenu(e.currentTarget as HTMLElement);
  });

  document.getElementById("btn-toolbar-cherry-pick")?.addEventListener("click", () => {
    if (!canCherryPickSelection()) return;
    const hashes = state.selectedCommits.size > 1
      ? state.commits.filter((commit) => state.selectedCommits.has(commit.hash)).reverse().map((commit) => commit.hash)
      : state.selectedCommit ? [state.selectedCommit.hash] : [];
    if (hashes.length > 1) vscode.postMessage({ type: "cherry-pick-multiple", hashes });
    else if (hashes.length === 1) vscode.postMessage({ type: "cherry-pick", hash: hashes[0] });
  });

  document.getElementById("btn-refresh")?.addEventListener("click", () => {
    if (state.fileHistoryMode) refreshFileHistoryView();
    else vscode.postMessage({ type: "refresh" });
  });

  document.getElementById("btn-toggle-refs")?.addEventListener("click", () => {
    state.refsVisible = !state.refsVisible;
    persistUiState();
    render();
  });

  document.getElementById("btn-compact-filters")?.addEventListener("click", () => {
    showLogFiltersDialog();
  });

  document.getElementById("btn-more-actions")?.addEventListener("click", (e) => {
    showMoreActionsMenu(e.currentTarget as HTMLElement);
  });

  document.getElementById("btn-go-to-hash")?.addEventListener("click", () => {
    state.pendingAction = null;
    vscode.postMessage({ type: "go-to-hash-dialog" });
  });

  // ── Save / Load Filter ──
  document.getElementById("btn-save-filter")?.addEventListener("click", () => {
    vscode.postMessage({ type: "save-filter-dialog", filter: state.filter });
  });

  document.getElementById("btn-load-filter")?.addEventListener("click", () => {
    const list = document.getElementById("saved-filters-list");
    if (!list) return;
    if (list.style.display === "none") {
      list.style.display = "block";
      vscode.postMessage({ type: "fetch-saved-filters" });
    } else {
      list.style.display = "none";
    }
  });

  setupFileHistoryToolbarHandlers();

  // File history exit button
  document
    .getElementById("btn-exit-file-history")
    ?.addEventListener("click", () => {
      state.fileHistoryAllFiles = false;
      state.fileHistoryMode = false;
      state.fileHistoryFilePath = "";
      state.fileHistorySourcePath = "";
      state.fileHistoryBlockRange = null;
      vscode.postMessage({ type: "fetch-log", filter: state.filter });
    });

  // Cherry-pick highlight button
  document.getElementById("btn-cherry-highlight")?.addEventListener("click", () => {
    if (state.cherryHighlightEnabled) {
      // Toggle off
      state.cherryHighlightEnabled = false;
      state.cherryHighlightBranch = "";
      state.cherryPickedHashes = new Set();
      renderCommitList();
      render(); // re-render toolbar to update active state
      return;
    }
    // Pick comparison branch
    const branches = state.branches.filter(
      (b) => b.name !== state.currentBranch
    );
    if (branches.length === 0) {
      return;
    }
    // Show a quick picker via a small inline dropdown modal
    showCherryBranchPicker(branches.map((b) => b.name));
  });
}

function setupAuxToolbarHandlers(): void {
  document.getElementById("btn-back-log")?.addEventListener("click", () => {
    state.activeTab = "log";
    render();
  });
  document.getElementById("btn-aux-refresh")?.addEventListener("click", () => {
    if (state.activeTab === "console") {
      vscode.postMessage({ type: "fetch-console-log" });
    } else {
      vscode.postMessage({ type: "refresh" });
    }
  });
  // The log tab's filter toolbar binds these buttons in setupFilterHandlers;
  // binding them twice opened two menus and made the refs toggle a no-op.
  if (state.activeTab === "log") return;
  document.getElementById("btn-toggle-refs")?.addEventListener("click", () => {
    state.refsVisible = !state.refsVisible;
    persistUiState();
    render();
  });
  document.getElementById("btn-more-actions")?.addEventListener("click", (e) => {
    showMoreActionsMenu(e.currentTarget as HTMLElement);
  });
}

/** Vcs.Log.PresentationSettings ("View Options"): Show, Columns, Highlight. */
function showViewOptionsMenu(anchor: HTMLElement): void {
  anchor.setAttribute("aria-expanded", "true");
  const rect = anchor.getBoundingClientRect();
  const toggle = (label: string, checked: boolean, apply: () => void): MenuItem => ({
    label,
    checked,
    action: () => {
      apply();
      persistUiState();
      renderCommitList();
    },
  });
  showContextMenu(rect.right, rect.bottom + 2, [
    { kind: "group", label: "Show" },
    toggle("Compact References View", state.compactRefs, () => (state.compactRefs = !state.compactRefs)),
    toggle("Tag Names", state.showTagNames, () => (state.showTagNames = !state.showTagNames)),
    toggle("Long Edges", state.showLongEdges, () => {
      state.showLongEdges = !state.showLongEdges;
      GraphBuilder.buildGraph(state.commits, { showLongEdges: state.showLongEdges });
    }),
    toggle("Commit Timestamp", state.preferCommitDate, () => (state.preferCommitDate = !state.preferCommitDate)),
    toggle("References on the Left", state.labelsLeftAligned, () => (state.labelsLeftAligned = !state.labelsLeftAligned)),
    {
      kind: "submenu",
      label: "Columns",
      items: [
        toggle("Author", state.showAuthorColumn, () => (state.showAuthorColumn = !state.showAuthorColumn)),
        toggle("Hash", state.showHashColumn, () => (state.showHashColumn = !state.showHashColumn)),
        toggle("Date", state.showDateColumn, () => (state.showDateColumn = !state.showDateColumn)),
      ],
    },
    { kind: "separator" },
    { kind: "group", label: "Highlight" },
    toggle("My Commits", state.highlightMyCommits, () => (state.highlightMyCommits = !state.highlightMyCommits)),
    toggle("Merge Commits", state.highlightMergeCommits, () => (state.highlightMergeCommits = !state.highlightMergeCommits)),
    toggle("Current Branch", state.highlightCurrentBranch, () => (state.highlightCurrentBranch = !state.highlightCurrentBranch)),
    {
      label: "Not Cherry-Picked Commits",
      description: "Highlights commits which have not been cherry-picked to the current branch",
      checked: state.cherryHighlightEnabled,
      action: () => toggleCherryHighlight(),
    },
  ], { caption: "View Options" });
}

/**
 * HighlightCherryPickedCommitsAction: compare the single filtered branch with
 * the current one; without such a filter pick the source branch and filter by it.
 */
function toggleCherryHighlight(): void {
  if (state.cherryHighlightEnabled) {
    state.cherryHighlightEnabled = false;
    state.cherryHighlightBranch = "";
    state.cherryPickedHashes = new Set();
    render();
    return;
  }
  const start = (branch: string) => {
    state.cherryHighlightEnabled = true;
    state.cherryHighlightBranch = branch;
    vscode.postMessage({ type: "fetch-cherry-picked", compareBranch: branch });
  };
  const filtered = state.filter.branch ?? [];
  if (filtered.length === 1 && filtered[0] !== "HEAD" && filtered[0] !== state.currentBranch) {
    start(filtered[0]);
    render();
    return;
  }
  const branches = state.branches
    .filter((branch) => branch.name !== state.currentBranch)
    .map((branch) => branch.name);
  if (branches.length === 0) return;
  const rect = document.getElementById("btn-view-options")?.getBoundingClientRect();
  showContextMenu(rect?.right ?? 200, (rect?.bottom ?? 30) + 2, [
    { kind: "group", label: "Select Source Branch" },
    ...branches.map((branch): MenuItem => ({
      label: branch,
      action: () => {
        start(branch);
        applyLogFilter({ branch: [branch] });
      },
    })),
  ], { caption: "Select Source Branch" });
}

function showMoreActionsMenu(anchor: HTMLElement): void {
  anchor.setAttribute("aria-expanded", "true");
  const rect = anchor.getBoundingClientRect();
  const items: MenuItem[] = [
    { kind: "group", label: "Repository" },
    { label: "Fetch", icon: "↓", action: () => vscode.postMessage({ type: "quick-fetch" }) },
    { label: "Pull", icon: "↧", action: () => vscode.postMessage({ type: "quick-pull" }) },
    { label: "Pull with Options…", action: () => showPullDialog() },
    { label: "Push", icon: "↑", action: () => vscode.postMessage({ type: "quick-push" }) },
    {
      label: "Push with Preview…",
      icon: "↑",
      action: () => {
        const branchInfo = state.branches.find((branch) => branch.name === state.currentBranch && !branch.remote);
        const remote = getUpstreamRemote(branchInfo?.upstream) || "origin";
        vscode.postMessage({
          type: "fetch-push-preview",
          remote,
          branch: state.currentBranch,
          upstream: branchInfo?.upstream,
        });
      },
    },
    {
      label: "Manage Remotes…",
      action: () => {
        state.remotesDialogOpen = true;
        vscode.postMessage({ type: "fetch-remotes" });
      },
    },
    { kind: "separator" },
    { kind: "group", label: "Branches" },
    { label: "New Branch…", icon: "+", action: () => vscode.postMessage({ type: "create-branch-dialog" }) },
    { label: "Merge into Current…", icon: "⤳", action: () => showMergeDialog() },
    {
      label: "Update Current Branch (Merge)",
      action: () => state.currentBranch && vscode.postMessage({ type: "update-branch", name: state.currentBranch, strategy: "merge" }),
    },
    {
      label: "Update Current Branch (Rebase)",
      action: () => state.currentBranch && vscode.postMessage({ type: "update-branch", name: state.currentBranch, strategy: "rebase" }),
    },
    { label: "Clean Up Merged Branches…", action: () => vscode.postMessage({ type: "cleanup-merged-branches" }) },
    { kind: "separator" },
    { kind: "group", label: "Log" },
    {
      label: "Go to Hash…",
      icon: "→",
      action: () => vscode.postMessage({ type: "go-to-hash-dialog" }),
    },
    {
      label: "Filter by Path…",
      action: async () => {
        const values = await showInputDialog({
          title: "Filter Log by Path",
          primaryLabel: "Apply",
          fields: [{ key: "path", label: "Repository-relative Path", value: state.filter.paths?.[0] || "", placeholder: "src/feature/file.ts" }],
        });
        if (!values) return;
        state.filter.paths = values.path ? [values.path] : undefined;
        vscode.postMessage({ type: "fetch-log", filter: state.filter });
        render();
      },
    },
    {
      label: "Clear All Filters",
      disabled: !hasActiveLogFilter(),
      action: () => {
        state.filter = { sortOrder: state.filter.sortOrder || "topo" };
        vscode.postMessage({ type: "fetch-log", filter: state.filter });
        render();
      },
    },
    {
      label: "Save Current Filter…",
      action: () => vscode.postMessage({ type: "save-filter-dialog", filter: state.filter }),
    },
  ];

  if (state.activeTab === "log") {
    items.push({
      label: "Load Saved Filter…",
      action: () => {
        const list = document.getElementById("saved-filters-list");
        if (!list) return;
        list.style.display = "block";
        vscode.postMessage({ type: "fetch-saved-filters" });
      },
    });
  }

  items.push(
    { kind: "separator" },
    { kind: "group", label: "Git Tools" },
    {
      label: state.activeTab === "console" ? "Back to Log" : "Git Console",
      action: () => {
        state.activeTab = state.activeTab === "console" ? "log" : "console";
        if (state.activeTab === "console") vscode.postMessage({ type: "fetch-console-log" });
        render();
      },
    },
    {
      label: `Stashes… (${state.stashes.length})`,
      action: () => showStashManagerDialog(),
    },
    { label: "Worktrees…", action: () => vscode.postMessage({ type: "fetch-worktrees" }) },
    { label: "Submodules…", action: () => vscode.postMessage({ type: "fetch-submodules" }) },
    { label: "GPG Signing…", action: () => vscode.postMessage({ type: "fetch-gpg-config" }) },
    { kind: "separator" },
    { kind: "group", label: "Bisect" },
    { label: "Start Bisect…", action: () => showBisectStartDialog() },
    { label: "Show Bisect Log", action: () => vscode.postMessage({ type: "bisect-log" }) },
    { label: "End Bisect", action: () => vscode.postMessage({ type: "bisect-reset" }) },
  );

  showContextMenu(rect.right, rect.bottom, items);
}

function showStashManagerDialog(): void {
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal-dialog stash-manager-dialog" style="width:560px;max-height:70vh">
      <div class="modal-header">
        <span>Stashes</span>
        <button class="modal-close" id="btn-close-stashes">×</button>
      </div>
      <div class="modal-body"><div id="stash-section" class="stash-manager-content"></div></div>
      <div class="modal-footer"><button class="btn" id="btn-done-stashes">Close</button></div>
    </div>
  `;
  document.body.appendChild(overlay);
  renderStashSection();
  const close = () => overlay.remove();
  overlay.querySelector("#btn-close-stashes")?.addEventListener("click", close);
  overlay.querySelector("#btn-done-stashes")?.addEventListener("click", close);
}

function showBisectStartDialog(): void {
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal-dialog" style="width:420px;max-width:calc(100vw - 24px)">
      <div class="modal-header"><span>Start Git Bisect</span><button class="modal-close" id="btn-close-bisect-start">×</button></div>
      <div class="modal-body">
        <div class="dialog-stack">
          <div><label class="dialog-label" for="bisect-bad-ref">Known Bad Revision</label><input class="dialog-input" id="bisect-bad-ref" value="HEAD" placeholder="HEAD, branch, tag, or hash"></div>
          <div><label class="dialog-label" for="bisect-good-ref">Known Good Revision</label><input class="dialog-input" id="bisect-good-ref" placeholder="branch, tag, or hash"></div>
          <div class="dialog-hint">Git checks out commits between these revisions so each can be marked Good or Bad.</div>
        </div>
      </div>
      <div class="modal-footer"><button class="btn btn-primary" id="btn-do-bisect-start">Start</button><button class="btn" id="btn-cancel-bisect-start">Cancel</button></div>
    </div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.querySelector("#btn-close-bisect-start")?.addEventListener("click", close);
  overlay.querySelector("#btn-cancel-bisect-start")?.addEventListener("click", close);
  overlay.querySelector("#btn-do-bisect-start")?.addEventListener("click", () => {
    const bad = (overlay.querySelector("#bisect-bad-ref") as HTMLInputElement).value.trim();
    const good = (overlay.querySelector("#bisect-good-ref") as HTMLInputElement).value.trim();
    vscode.postMessage({ type: "bisect-start", bad: bad || undefined, good: good || undefined });
    close();
  });
}

function setupBranchSearch(): void {
  const input = document.getElementById("branch-search") as HTMLInputElement | null;
  input?.addEventListener("input", (e) => {
    state.branchSearchText = (e.target as HTMLInputElement).value;
    renderBranchTree();
  });
  input?.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && state.branchSearchText) {
      state.branchSearchText = "";
      input.value = "";
      renderBranchTree();
      event.preventDefault();
    } else if (event.key === "Escape" || event.key === "ArrowDown" || event.key === "ArrowUp") {
      // BranchesTreeSearchField: Up/Down (and Esc on an empty field) go to the tree.
      event.preventDefault();
      const tree = document.getElementById("branch-tree");
      if (!tree) return;
      const labels = getVisibleBranchTreeLabels(tree);
      const selected = labels.find((label) => label.classList.contains("selected"));
      if (event.key === "Escape" || !selected) {
        if (selected) focusBranchTreeLabel(selected);
        else if (labels[0]) selectBranchTreeLabel(labels[0]);
        return;
      }
      const next = labels[Math.max(0, Math.min(labels.length - 1, labels.indexOf(selected) + (event.key === "ArrowDown" ? 1 : -1)))];
      selectBranchTreeLabel(next);
      next.scrollIntoView({ block: "nearest" });
    }
  });
}

// ── Resize Handles ──

function setupResizeHandles(): void {
  const leftHandle = document.getElementById("resize-left");
  const rightHandle = document.getElementById("resize-right");
  const detailsHandle = document.getElementById("resize-details");
  const branchPanel = document.getElementById("branch-panel");
  const detailPanel = document.getElementById("detail-panel");

  if (leftHandle && branchPanel) {
    setupHorizontalResize(
      leftHandle,
      branchPanel,
      148,
      Math.max(148, Math.min(420, window.innerWidth - 300)),
      false,
      (width) => {
      state.refsPanelWidth = width;
      persistUiState();
      },
    );
  }
  if (rightHandle && detailPanel) {
    setupHorizontalResize(rightHandle, detailPanel, 200, 600, true, (width) => {
      if (_isComparePanel) {
        state.compareDetailsWidth = width;
        persistUiState();
      }
    });
  }
  if (detailsHandle && detailPanel && !_isComparePanel) {
    setupProportionSplitter(
      detailsHandle,
      () => document.querySelector<HTMLElement>(".log-split"),
      false,
      getChangesSplitBounds,
      applyChangesSplit,
      getChangesSplitProportion,
    );
  }
}

function setupResponsiveLayout(): void {
  _layoutResizeObserver?.disconnect();
  const main = document.querySelector<HTMLElement>(".log-main");
  if (!main || typeof ResizeObserver === "undefined") return;
  // The log toolbar spans only the table pane (MainFrame toolbarsAndTable).
  const tablePane = main.querySelector<HTMLElement>(".log-table-pane") ?? main;
  const apply = () => {
    const width = tablePane.getBoundingClientRect().width;
    main.classList.toggle("toolbar-compact", width < 600);
    main.classList.toggle("toolbar-very-compact", width < 460);
    if (_scrollEl) renderVisible();
  };
  apply();
  _layoutResizeObserver = new ResizeObserver(apply);
  _layoutResizeObserver.observe(tablePane);
}

function setupHorizontalResize(
  handle: HTMLElement,
  panel: HTMLElement,
  min: number,
  max: number,
  reverse = false,
  onComplete?: (width: number) => void,
): void {
  let startX: number;
  let startWidth: number;
  const applyWidth = (width: number) => {
    const nextWidth = Math.max(min, Math.min(max, width));
    panel.style.width = `${nextWidth}px`;
    panel.style.minWidth = `${nextWidth}px`;
    panel.style.maxWidth = `${nextWidth}px`;
    handle.setAttribute("aria-valuenow", String(Math.round(nextWidth)));
    return nextWidth;
  };

  handle.addEventListener("mousedown", (e: MouseEvent) => {
    startX = e.clientX;
    startWidth = panel.getBoundingClientRect().width;
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    document.body.style.cursor = "col-resize";
    e.preventDefault();
  });

  function onMouseMove(e: MouseEvent) {
    const delta = reverse ? startX - e.clientX : e.clientX - startX;
    applyWidth(startWidth + delta);
  }

  function onMouseUp() {
    document.removeEventListener("mousemove", onMouseMove);
    document.removeEventListener("mouseup", onMouseUp);
    document.body.style.cursor = "";
    onComplete?.(Math.round(panel.getBoundingClientRect().width));
  }

  handle.addEventListener("keydown", (event) => {
    const current = panel.getBoundingClientRect().width;
    let next: number | null = null;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const physicalDelta = event.key === "ArrowRight" ? 8 : -8;
      next = current + (reverse ? -physicalDelta : physicalDelta);
    } else if (event.key === "Home") {
      next = reverse ? max : min;
    } else if (event.key === "End") {
      next = reverse ? min : max;
    }
    if (next === null) return;
    const width = applyWidth(next);
    onComplete?.(Math.round(width));
    event.preventDefault();
  });
}

/** MainFrame CHANGES_SPLITTER_PROPORTION: the table's share of the width (default 0.7). */
function getChangesSplitProportion(): number {
  return Math.max(0.2, Math.min(0.85, state.changesSplitProportion || 0.7));
}

/** MainFrame DETAILS_SPLITTER_PROPORTION: the changes tree's share of the right pane (default 0.7). */
function getDetailsSplitProportion(): number {
  return Math.max(0.1, Math.min(0.9, state.detailsSplitProportion || 0.7));
}

/**
 * OnePixelSplitter between two flex panes. `container` spans both panes;
 * `apply` receives the first pane's proportion and lays the panes out.
 */
function setupProportionSplitter(
  handle: HTMLElement,
  container: () => HTMLElement | null,
  vertical: boolean,
  bounds: () => { min: number; max: number },
  apply: (proportion: number) => void,
  current: () => number,
): void {
  const clamp = (value: number) => {
    const { min, max } = bounds();
    return Math.max(min, Math.min(max, value));
  };
  const update = (proportion: number) => {
    const next = clamp(proportion);
    apply(next);
    handle.setAttribute("aria-valuenow", String(Math.round(next * 100)));
  };
  const onMouseMove = (event: MouseEvent) => {
    const box = container()?.getBoundingClientRect();
    if (!box || (vertical ? box.height : box.width) <= 0) return;
    update(vertical ? (event.clientY - box.top) / box.height : (event.clientX - box.left) / box.width);
  };
  const onMouseUp = () => {
    document.removeEventListener("mousemove", onMouseMove);
    document.removeEventListener("mouseup", onMouseUp);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    persistUiState();
  };
  handle.addEventListener("mousedown", (event: MouseEvent) => {
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    document.body.style.cursor = vertical ? "row-resize" : "col-resize";
    document.body.style.userSelect = "none";
    event.preventDefault();
  });
  handle.addEventListener("keydown", (event) => {
    const step = 0.02;
    const back = vertical ? "ArrowUp" : "ArrowLeft";
    const forward = vertical ? "ArrowDown" : "ArrowRight";
    let next: number | null = null;
    if (event.key === back) next = current() - step;
    else if (event.key === forward) next = current() + step;
    else if (event.key === "Home") next = bounds().min;
    else if (event.key === "End") next = bounds().max;
    if (next === null) return;
    update(next);
    persistUiState();
    event.preventDefault();
  });
}

/** Pixel minimums (table 280px, right pane 200px) as proportions of the split. */
function getChangesSplitBounds(): { min: number; max: number } {
  const width = document.querySelector<HTMLElement>(".log-split")?.getBoundingClientRect().width || window.innerWidth;
  return {
    min: Math.max(0.2, Math.min(0.85, 280 / Math.max(width, 1))),
    max: Math.min(0.85, Math.max(0.2, 1 - 200 / Math.max(width, 1))),
  };
}

function applyChangesSplit(proportion: number): void {
  state.changesSplitProportion = proportion;
  const table = document.querySelector<HTMLElement>(".log-table-pane");
  const details = document.getElementById("detail-panel");
  if (table) table.style.flex = `${(proportion * 100).toFixed(2)} 1 0`;
  if (details) details.style.flex = `${((1 - proportion) * 100).toFixed(2)} 1 0`;
  if (_scrollEl) renderVisible();
}

function applyDetailsSplit(proportion: number): void {
  state.detailsSplitProportion = proportion;
  const files = document.querySelector<HTMLElement>(".main-detail .detail-files");
  const meta = document.querySelector<HTMLElement>(".main-detail .detail-meta");
  if (files) files.style.flex = `${(proportion * 100).toFixed(2)} 1 0`;
  if (meta) meta.style.flex = `${((1 - proportion) * 100).toFixed(2)} 1 0`;
}


// ── Helpers ──

function syncSelectionWithCommitList(preserveClickAnchor = false): void {
  if (!preserveClickAnchor) _lastClickedIndex = -1;
  _isDragSelecting = false;
  const visibleHashes = new Set(state.commits.map((commit) => commit.hash));
  state.selectedCommits = new Set(
    Array.from(state.selectedCommits).filter((hash) => visibleHashes.has(hash)),
  );

  if (!state.selectedCommit) {
    state.selectedIndex = -1;
    state.selectedFiles = [];
    return;
  }

  const updatedSelected = state.commits.find(
    (commit) => commit.hash === state.selectedCommit?.hash,
  );
  if (updatedSelected) {
    state.selectedCommit = updatedSelected;
    state.selectedIndex = state.commits.indexOf(updatedSelected);
    return;
  }

  state.selectedCommit = null;
  state.selectedFiles = [];
  state.selectedIndex = -1;
  state.requestedCommitDetailHash = null;
}

function getUpstreamRemote(upstream?: string): string | null {
  if (!upstream) {
    return null;
  }
  const slashIndex = upstream.indexOf("/");
  if (slashIndex <= 0) {
    return null;
  }
  return upstream.slice(0, slashIndex);
}

function getRepositoryName(workspaceRoot?: string): string {
  if (!workspaceRoot) {
    return "";
  }
  const normalized = workspaceRoot.replace(/[\\/]+$/, "");
  const parts = normalized.split(/[\\/]/);
  return parts[parts.length - 1] || normalized;
}

function getPanelSubtitle(): string {
  const branch = state.currentBranch || "All";
  return state.currentRepositoryName
    ? `${branch} • ${state.currentRepositoryName}`
    : branch;
}

/** Paths filter requests sent per compare pane (see compare-pane-commits-failed). */
const comparePathRequests = { top: 0, bottom: 0 };

function findCommitByHash(hash: string): CommitInfo | undefined {
  return (
    state.commits.find((commit) => commit.hash === hash) ||
    state.compare?.onlyInBranch.find((commit) => commit.hash === hash) ||
    state.compare?.onlyInOther.find((commit) => commit.hash === hash)
  );
}

function selectCommit(hash: string): void {
  if (state.pendingAction?.hash !== hash) state.pendingAction = null;
  // In compare-panel mode `state.commits` is empty — the diverged commits live
  // on `state.compare`. Look there too so things like clicking a parent hash
  // in the detail panel don't blow away the current selection.
  const commit = findCommitByHash(hash);
  if (state.selectedCommit?.hash !== hash) state.branchesContainingExpanded = false;
  if (commit) {
    state.showingConflicts = false;
    state.selectedCommit = commit;
    state.selectedFiles = [];
    state.selectedDetailFilePath = "";
    state.detailLoading = true;
    state.selectedIndex = state.commits.indexOf(commit);
    state.requestedCommitDetailHash = hash;
  } else {
    state.selectedIndex = -1;
    state.selectedCommit = null;
    state.selectedFiles = [];
    state.selectedDetailFilePath = "";
    state.detailLoading = true;
    state.requestedCommitDetailHash = hash;
  }
  state.requestedCommitDetailId = ++commitDetailRequestSequence;
  vscode.postMessage({ type: "fetch-commit-detail", hash, requestId: state.requestedCommitDetailId });
  // An unresolved name is fetched by full hash once the detail arrives.
  if (commit) vscode.postMessage({ type: "fetch-branches-containing", hash: commit.hash });
  renderVisible();
  renderCommitDetail();
}

/**
 * DateFormatUtil.formatPrettyDateTime: "N minutes ago" within the last hour,
 * then "Today"/"Yesterday" by calendar day, otherwise the full date and time.
 */
function formatDate(timestamp: number): string {
  const date = new Date(timestamp * 1000);
  const now = new Date();
  const delta = now.getTime() - date.getTime();
  if (delta >= 0 && delta <= 3660000) {
    const minutes = Math.round(delta / 60000);
    // UtilBundle date.format.minutes.ago: {0,choice,0#Moments|1#A minute|2#{0} minutes|60#1 hour} ago
    const amount = minutes >= 60 ? "1 hour" : minutes >= 2 ? `${minutes} minutes` : minutes === 1 ? "A minute" : "Moments";
    return `${amount} ago`;
  }
  const time = `${date.getHours().toString().padStart(2, "0")}:${date.getMinutes().toString().padStart(2, "0")}`;
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(date, now)) return `Today ${time}`;
  if (sameDay(date, yesterday)) return `Yesterday ${time}`;
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} ${time}`;
}

/** CommitPresentationUtil.getAuthorPresentation: "*" when someone else committed it. */
function getAuthorPresentation(commit: CommitInfo): string {
  return commit.authorName +
    (isSameVcsUser(commit.authorName, commit.authorEmail, commit.committerName, commit.committerEmail) ? "" : "*");
}

function formatDateFull(timestamp: number): string {
  const date = new Date(timestamp * 1000);
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} at ${date.getHours().toString().padStart(2, "0")}:${date.getMinutes().toString().padStart(2, "0")}`;
}

function getFileIcon(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "ts":
    case "tsx":
      return '<span class="codicon codicon-symbol-class"></span>';
    case "js":
    case "jsx":
      return '<span class="codicon codicon-symbol-method"></span>';
    case "dart":
      return '<span class="codicon codicon-symbol-color dart-file-icon"></span>';
    case "json":
      return '<span class="codicon codicon-symbol-key"></span>';
    case "md":
      return '<span class="codicon codicon-markdown"></span>';
    case "css":
    case "scss":
      return '<span class="codicon codicon-symbol-color"></span>';
    case "html":
      return '<span class="codicon codicon-code"></span>';
    case "svg":
      return '<span class="codicon codicon-symbol-file"></span>';
    case "yaml":
    case "yml":
      return '<span class="codicon codicon-settings-gear"></span>';
    default:
      return '<span class="codicon codicon-file"></span>';
  }
}

function escapeHtml(text: string): string {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML.replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function showError(message: string): void {
  const root = document.getElementById("root");
  if (root) {
    const errEl = document.createElement("div");
    errEl.className = "error-toast";
    errEl.setAttribute("role", "alert");
    errEl.setAttribute("aria-live", "assertive");
    errEl.textContent = message;
    root.appendChild(errEl);
    setTimeout(() => errEl.remove(), 5000);
  }
}

function renderLoading(): void {
  const existing = document.querySelector(".loading-bar");
  if (state.loading && !existing) {
    const bar = document.createElement("div");
    bar.className = "loading-bar";
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-label", "Loading Git history");
    document.getElementById("root")?.prepend(bar);
  } else if (!state.loading && existing) {
    existing.remove();
  }
}

function debounce<T extends (...args: any[]) => void>(fn: T, ms: number): T {
  let timer: ReturnType<typeof setTimeout>;
  return ((...args: any[]) => {
    clearTimeout(timer);
    const identity = repositoryIdentity;
    timer = setTimeout(() => {
      if (repositoryIdentity !== identity) return;
      const target = args[0] instanceof Event ? args[0].target : undefined;
      if (target instanceof HTMLElement && !target.isConnected) return;
      fn(...args);
    }, ms);
  }) as unknown as T;
}

// ── Operation State Banner ──

/**
 * IntelliJ GitMergeRebaseWidget (GitMergeRebaseWidgetGroup) with the
 * git.status.bar.widget.text.* state: resolve/continue actions in green,
 * abort actions in red.
 */
function renderOperationBanner(): void {
  const container = document.getElementById("operation-banner");
  if (!container) return;

  if (state.operationState.type === "none") {
    container.innerHTML = "";
    return;
  }

  const opType = state.operationState.type;
  const branch = state.operationState.branch || "HEAD";
  const labels: Record<string, string> = {
    merge: `Merging ${branch}`,
    rebase: `Rebasing ${branch}`,
    "cherry-pick": `Cherry-picking in ${branch}`,
    revert: `Reverting in ${branch}`,
  };
  const hasConflicts = state.conflictFiles.length > 0;
  type BannerAction = { id: string; label: string; kind: "resolve" | "abort" | "plain"; run: () => void };
  const post = (type: string) => () => vscode.postMessage({ type } as WebviewToExtensionMessage);
  const resolve: BannerAction = {
    id: "op-resolve", label: "Resolve Conflicts…", kind: "resolve",
    run: () => vscode.postMessage({ type: "resolve-conflicts" }),
  };
  const actions: BannerAction[] = [];
  if (opType === "merge") {
    actions.push(hasConflicts ? resolve : { id: "op-complete", label: "Commit merge", kind: "resolve", run: post("complete-merge") });
    actions.push({ id: "op-abort", label: "Abort Merge", kind: "abort", run: post("merge-abort") });
  } else if (opType === "rebase") {
    // Continue Rebase resolves conflicts first, so the widget hides Resolve.
    actions.push(
      { id: "op-continue", label: "Continue Rebase", kind: "resolve", run: post("rebase-continue") },
      { id: "op-skip", label: "Skip Commit", kind: "plain", run: post("rebase-skip") },
      { id: "op-abort", label: "Abort Rebase", kind: "abort", run: post("rebase-abort") },
    );
  } else if (opType === "cherry-pick") {
    if (hasConflicts) actions.push(resolve);
    actions.push(
      { id: "op-continue", label: "Continue Cherry-Pick", kind: hasConflicts ? "plain" : "resolve", run: post("cherry-pick-continue") },
      { id: "op-abort", label: "Abort Cherry-Pick", kind: "abort", run: post("cherry-pick-abort") },
    );
  } else if (opType === "revert") {
    if (hasConflicts) actions.push(resolve);
    actions.push({ id: "op-abort", label: "Abort Revert", kind: "abort", run: post("revert-abort") });
  }

  container.innerHTML = `
    <div class="operation-banner op-${opType}" role="status" aria-live="polite">
      <span class="op-label">${escapeHtml(labels[opType] || opType)}</span>
      <div class="op-actions">${actions
        .map((action) => `<button class="op-btn${action.kind === "abort" ? " op-btn-danger" : action.kind === "resolve" ? " op-btn-resolve" : ""}" id="${action.id}">${escapeHtml(action.label)}</button>`)
        .join("")}</div>
    </div>
  `;
  for (const action of actions) {
    document.getElementById(action.id)?.addEventListener("click", action.run);
  }
}

// ── Stash Section (in branch panel) ──

function renderStashSection(): void {
  const container = document.getElementById("stash-section");
  if (!container) return;

  if (state.stashes.length === 0) {
    container.innerHTML = `
      <div class="stash-section">
        <div class="section-header">
          <span class="section-title">Stashes (0)</span>
          <button class="icon-btn" id="btn-stash-push" title="Stash Changes"><span class="codicon codicon-add"></span></button>
        </div>
      </div>
    `;
  } else {
    container.innerHTML = `
      <div class="stash-section">
        <div class="section-header">
          <span class="section-title">Stashes (${state.stashes.length})</span>
          <div class="section-actions">
            <button class="icon-btn" id="btn-stash-push" title="Stash Changes"><span class="codicon codicon-add"></span></button>
            <button class="icon-btn" id="btn-stash-clear" title="Clear All Stashes"><span class="codicon codicon-clear-all"></span></button>
          </div>
        </div>
        <div class="stash-list">
          ${state.stashes
            .map(
              (s) => `
            <div class="stash-entry" data-index="${s.index}" data-hash="${escapeHtml(s.hash)}" tabindex="0" role="group" aria-label="Stash ${s.index}: ${escapeHtml(s.message || `stash@{${s.index}}`)}">
              <span class="stash-name" title="${escapeHtml(s.message)}">${escapeHtml(s.message || `stash@{${s.index}}`)}</span>
              <div class="stash-actions">
                <button class="icon-btn stash-apply-btn" data-index="${s.index}" data-hash="${escapeHtml(s.hash)}" title="Apply" aria-label="Apply stash ${s.index}"><span class="codicon codicon-run"></span></button>
                <button class="icon-btn stash-pop-btn" data-index="${s.index}" data-hash="${escapeHtml(s.hash)}" title="Pop" aria-label="Pop stash ${s.index}"><span class="codicon codicon-reply"></span></button>
                <button class="icon-btn stash-drop-btn" data-index="${s.index}" data-hash="${escapeHtml(s.hash)}" title="Drop" aria-label="Drop stash ${s.index}"><span class="codicon codicon-close"></span></button>
              </div>
            </div>
          `,
            )
            .join("")}
        </div>
      </div>
    `;
  }

  // Git.Stash: GitStashDialog.
  document.getElementById("btn-stash-push")?.addEventListener("click", () => {
    showStashDialog();
  });

  // Stash clear
  // GitClearStashesAction: the extension asks "Remove All Stashes?".
  document.getElementById("btn-stash-clear")?.addEventListener("click", () => {
    vscode.postMessage({ type: "stash-clear" });
  });

  // Individual stash actions
  container.querySelectorAll(".stash-apply-btn").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const index = parseInt((el as HTMLElement).dataset.index!, 10);
      const hash = (el as HTMLElement).dataset.hash;
      vscode.postMessage({ type: "stash-apply", index, hash });
    });
  });

  container.querySelectorAll(".stash-pop-btn").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const index = parseInt((el as HTMLElement).dataset.index!, 10);
      const hash = (el as HTMLElement).dataset.hash;
      vscode.postMessage({ type: "stash-pop", index, hash });
    });
  });

  // GitDropStashAction: the extension asks "Remove Stash stash@{n}?".
  container.querySelectorAll(".stash-drop-btn").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const index = parseInt((el as HTMLElement).dataset.index!, 10);
      const hash = (el as HTMLElement).dataset.hash;
      vscode.postMessage({ type: "stash-drop", index, hash });
    });
  });

  // Stash entry context menu
  container.querySelectorAll(".stash-entry").forEach((el) => {
    el.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      const index = parseInt((el as HTMLElement).dataset.index!, 10);
      showStashContextMenu(ev as MouseEvent, index);
    });
    el.addEventListener("keydown", (event) => {
      const keyboardEvent = event as KeyboardEvent;
      const entry = el as HTMLElement;
      // Let the focused Apply / Pop / Drop button handle Enter and Space.
      // The parent row must not intercept and move focus back to Apply.
      if ((event.target as HTMLElement | null)?.closest("button")) return;
      if (keyboardEvent.key === "Enter" || keyboardEvent.key === "ArrowRight") {
        entry.querySelector<HTMLElement>(".stash-apply-btn")?.focus();
        keyboardEvent.preventDefault();
      } else if (
        keyboardEvent.key === "ContextMenu" ||
        (keyboardEvent.shiftKey && keyboardEvent.key === "F10")
      ) {
        const rect = entry.getBoundingClientRect();
        showStashContextMenu(
          new MouseEvent("contextmenu", {
            clientX: rect.left,
            clientY: rect.bottom,
          }),
          parseInt(entry.dataset.index!, 10),
        );
        keyboardEvent.preventDefault();
      }
    });
  });
}

/** Git.Stash.Operations.ContextMenu: Pop, Apply, Unstash…, Drop, Clear. */
function showStashContextMenu(e: MouseEvent, index: number): void {
  removeContextMenu();
  const hash = state.stashes.find((stash) => stash.index === index)?.hash;
  const items: MenuItem[] = [
    { label: "Pop", action: () => vscode.postMessage({ type: "stash-pop", index, hash }) },
    { label: "Apply", action: () => vscode.postMessage({ type: "stash-apply", index, hash }) },
    { label: "Unstash…", action: () => showUnstashDialog(index, hash) },
    { label: "Drop", action: () => vscode.postMessage({ type: "stash-drop", index, hash }) },
    { label: "Clear", action: () => vscode.postMessage({ type: "stash-clear" }) },
  ];
  showContextMenu(e.clientX, e.clientY, items);
}

// ── Tag Context Menu ──

// ── Compare Result ──

function showCompareResult(
  hash1: string,
  hash2: string,
  files: FileChange[],
): void {
  const container = document.getElementById("commit-detail");
  if (!container) return;
  state.detailsVisible = true;
  persistUiState();
  document.getElementById("detail-panel")?.classList.remove("is-empty");
  document.getElementById("resize-details")?.classList.remove("hidden");
  const leftLabel = formatRefLabel(hash1);
  const rightLabel = formatRefLabel(hash2);
  container.innerHTML = `
    <div class="detail-meta">
      <div class="detail-subject">Comparing ${escapeHtml(leftLabel)} ↔ ${escapeHtml(rightLabel)}</div>
      <div class="detail-info">
        <span>${files.length} file(s) changed</span>
      </div>
    </div>
    <div class="detail-files">
      <div class="files-header">
        <span class="files-title">Changed Files (${files.length})</span>
      </div>
      <div class="file-tree" id="file-tree" role="tree" tabindex="0" aria-label="Compared files">
        ${renderFlatFileList(files)}
      </div>
    </div>
  `;

  container.querySelectorAll(".file-node").forEach((el) => {
    el.addEventListener("click", () => {
      container.querySelectorAll<HTMLElement>(".file-node").forEach((node) => {
        node.classList.remove("selected");
        node.setAttribute("aria-selected", "false");
        node.tabIndex = -1;
      });
      el.classList.add("selected");
      el.setAttribute("aria-selected", "true");
      (el as HTMLElement).tabIndex = 0;
      (el as HTMLElement).focus();
    });
    const openDiff = () => {
      const filePath = (el as HTMLElement).dataset.path!;
      const file = files.find((candidate) => candidate.path === filePath);
      const missingLocally = hash2 === "__working__" && file?.status === "deleted";
      vscode.postMessage({
        type: "open-diff",
        leftRef: hash1,
        rightRef: missingLocally ? "__empty__" : hash2,
        title: `${filePath} (${leftLabel} ↔ ${rightLabel})`,
        filePath,
        leftFilePath: file?.oldPath || filePath,
        rightFilePath: filePath,
      });
    };
    el.addEventListener("dblclick", openDiff);
    el.addEventListener("keydown", (event) => {
      if ((event as KeyboardEvent).key === "Enter") {
        event.preventDefault();
        openDiff();
      }
    });
  });
  const comparedFileTree = container.querySelector<HTMLElement>("#file-tree");
  const comparedFiles = Array.from(
    container.querySelectorAll<HTMLElement>(".file-node"),
  );
  if (comparedFiles[0]) comparedFiles[0].tabIndex = 0;
  comparedFileTree?.addEventListener("keydown", (event) => {
    if (event.target !== comparedFileTree) return;
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Enter") return;
    const target = comparedFiles[0];
    if (!target) return;
    target.focus();
    if (event.key === "Enter") target.click();
    event.preventDefault();
  });
  comparedFiles.forEach((file, index) => {
    file.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      comparedFiles[
        Math.max(
          0,
          Math.min(
            comparedFiles.length - 1,
            index + (event.key === "ArrowDown" ? 1 : -1),
          ),
        )
      ]?.click();
      event.preventDefault();
    });
  });
}

// IntelliJ-style "Compare with 'X'" — full tab with split-pane log views.
// Mirrors GitCompareBranchesUi.kt: top pane = otherBranch..branch, bottom pane
// = branch..otherBranch. Each pane has its own filter toolbar so the user can
// search inside one side without affecting the other.
// Render the compare-only chrome used when this bundle is hosted by
// CompareBranchesPanel (an editor-area webview). Layout:
//   [ split commit panes ]   [ detail panel ]
// No Refs / Log / Console / status bar — IntelliJ shows the same minimal
// chrome for its compare view, so we mirror that.
function renderCompareOnly(root: HTMLElement): void {
  const cmp = state.compare;
  if (!cmp) {
    // Pre-data state: render an empty shell so the layout doesn't flash.
    root.innerHTML = `
      <div class="toolwindow-shell">
        <div class="git-log-container compare-layout">
          <div class="commit-list-panel cmp-panel">
            <div class="cmp-summary">${state.errorMessage ? "Comparison failed" : "Loading comparison"}${_compareInit ? ` <span class="cmp-branch-current">${escapeHtml(_compareInit.branch)}</span> ↔ <span class="cmp-branch-other">${escapeHtml(_compareInit.otherBranch)}</span>` : ""}</div>
            ${state.errorMessage ? `<div class="log-state-view log-error-state" role="alert"><span class="codicon codicon-error"></span><strong>Could not compare branches</strong><span>${escapeHtml(state.errorMessage)}</span><button class="btn" id="btn-retry-compare">Retry</button></div>` : '<div class="log-state-view" role="status"><span class="state-spinner"></span><span>Loading diverging commits…</span></div>'}
          </div>
          <div class="resize-handle" id="resize-right" role="separator" tabindex="0" aria-orientation="vertical" aria-label="Resize comparison details" aria-valuemin="200" aria-valuemax="600" aria-valuenow="${Math.round(state.compareDetailsWidth)}"></div>
          <div class="detail-panel is-empty" id="detail-panel" style="width:${state.compareDetailsWidth}px;min-width:${state.compareDetailsWidth}px;max-width:${state.compareDetailsWidth}px">
            <div id="commit-detail" class="commit-detail">
              <div class="empty-state">
                <div class="empty-state-icon codicon codicon-git-commit"></div>
                <div>Loading…</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;
    document.getElementById("btn-retry-compare")?.addEventListener("click", () => {
      if (!_compareInit) return;
      state.errorMessage = "";
      vscode.postMessage({ type: "compare-with-current", name: _compareInit.otherBranch });
      renderCompareOnly(root);
    });
    return;
  }
  root.innerHTML = `
    <div class="toolwindow-shell">
      <div class="git-log-container compare-layout">
        ${renderComparePanel(cmp)}
        <div class="resize-handle" id="resize-right" role="separator" tabindex="0" aria-orientation="vertical" aria-label="Resize comparison details" aria-valuemin="200" aria-valuemax="600" aria-valuenow="${Math.round(state.compareDetailsWidth)}"></div>
        <div class="detail-panel ${state.selectedCommit ? "" : "is-empty"}" id="detail-panel" style="width:${state.compareDetailsWidth}px;min-width:${state.compareDetailsWidth}px;max-width:${state.compareDetailsWidth}px">
          <div id="commit-detail" class="commit-detail">
            <div class="empty-state">
              <div class="empty-state-icon codicon codicon-git-commit"></div>
              <div>Select a commit to inspect details</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;
  setupCompareHandlers();
  setupResizeHandles();
  if (
    state.selectedCommit &&
    (cmp.onlyInBranch.some((c) => c.hash === state.selectedCommit?.hash) ||
      cmp.onlyInOther.some((c) => c.hash === state.selectedCommit?.hash))
  ) {
    renderCommitDetail();
  }
}

/**
 * GitCompareBranchesUi: two log panes, the upper one `otherBranch..branch`
 * ("Commits that exist in branch but don't exist in otherBranch"), the lower
 * one reversed.
 */
function renderComparePanel(cmp: NonNullable<typeof state.compare>): string {
  return `
    <div class="commit-list-panel cmp-panel">
      <div class="cmp-split">
        ${renderComparePane("top", cmp.branch, cmp.otherBranch, cmp.onlyInBranch, cmp.selectedHash)}
        <div class="cmp-pane-resize" id="resize-compare-panes" role="separator" tabindex="0" aria-orientation="horizontal" aria-label="Resize comparison panes" aria-valuemin="25" aria-valuemax="75" aria-valuenow="${Math.round(state.compareSplitPercent)}"></div>
        ${renderComparePane("bottom", cmp.otherBranch, cmp.branch, cmp.onlyInOther, cmp.selectedHash)}
      </div>
    </div>
  `;
}

function filterCompareCommits(
  commits: CommitInfo[],
  filter: string,
  user: string,
  datePreset: "" | "today" | "week" | "month",
): CommitInfo[] {
  const q = filter.toLowerCase();
  const nowSeconds = Date.now() / 1000;
  const cutoff = datePreset === "today"
    ? nowSeconds - 86400
    : datePreset === "week"
      ? nowSeconds - 7 * 86400
      : datePreset === "month"
        ? nowSeconds - 31 * 86400
        : 0;
  return commits.filter((c) => {
    const matchesText = !q || c.hash.toLowerCase().includes(q) || c.shortHash.toLowerCase().includes(q) || c.subject.toLowerCase().includes(q) || c.authorName.toLowerCase().includes(q);
    return matchesText && (!user || c.authorName === user) && (!cutoff || c.authorTimestamp >= cutoff);
  });
}

function renderComparePane(
  paneId: "top" | "bottom",
  existIn: string,
  dontExist: string,
  commits: CommitInfo[],
  selectedHash: string | null,
): string {
  const cmp = state.compare!;
  const filter = paneId === "top" ? cmp.topFilter : cmp.bottomFilter;
  const user = paneId === "top" ? cmp.topUser : cmp.bottomUser;
  const datePreset = paneId === "top" ? cmp.topDate : cmp.bottomDate;
  const pathFilter = paneId === "top" ? cmp.topPath : cmp.bottomPath;
  const truncated = paneId === "top" ? cmp.topTruncated : cmp.bottomTruncated;
  const filtered = filterCompareCommits(commits, filter, user, datePreset);
  const users = Array.from(new Set(commits.map((commit) => commit.authorName))).sort((a, b) => a.localeCompare(b));
  const hasFilter = Boolean(filter || user || datePreset || pathFilter);
  const paneHasSelection = filtered.some((commit) => commit.hash === selectedHash);
  // MyFilterUi.setCustomEmptyText: "{start} contains all commits from {end}".
  const emptyText = hasFilter
    ? "No commits matching filters"
    : `${escapeHtml(dontExist)} contains all commits from ${escapeHtml(existIn)}`;
  return `
    <div class="cmp-pane" data-pane="${paneId}" style="${paneId === "top" ? `flex:0 0 ${state.compareSplitPercent}%` : "flex:1 1 auto"}">
      <div class="cmp-pane-toolbar" role="toolbar" aria-label="${paneId === "top" ? "Upper" : "Lower"} comparison filters">
        <div class="cmp-filter-group">
          <input type="text" class="search-input cmp-filter-input"
            data-pane="${paneId}"
            aria-label="Filter ${paneId === "top" ? "upper" : "lower"} comparison by text or hash"
            placeholder="Text or hash" value="${escapeHtml(filter)}">
        </div>
        <div class="cmp-filter-group">
          <label class="cmp-select-wrap ${user ? "active" : ""}"><span>User</span><select class="cmp-user-filter" data-pane="${paneId}" aria-label="Filter comparison by author"><option value="">All</option>${users.map((name) => `<option value="${escapeHtml(name)}" ${name === user ? "selected" : ""}>${escapeHtml(name)}</option>`).join("")}</select></label>
          <label class="cmp-select-wrap ${datePreset ? "active" : ""}"><span>Date</span><select class="cmp-date-filter" data-pane="${paneId}" aria-label="Filter comparison by date"><option value="" ${!datePreset ? "selected" : ""}>Any</option><option value="today" ${datePreset === "today" ? "selected" : ""}>Today</option><option value="week" ${datePreset === "week" ? "selected" : ""}>This Week</option><option value="month" ${datePreset === "month" ? "selected" : ""}>This Month</option></select></label>
          <label class="cmp-select-wrap cmp-path-wrap ${pathFilter ? "active" : ""}"><span>Paths</span><input type="text" class="cmp-path-filter" data-pane="${paneId}" aria-label="Filter comparison by path" placeholder="All" value="${escapeHtml(pathFilter)}"></label>
        </div>
        <div class="cmp-toolbar-spacer"></div>
        <button class="icon-btn cmp-pane-refresh" data-pane="${paneId}" title="Refresh">
          <span class="codicon codicon-refresh"></span>
        </button>
      </div>
      <div class="cmp-pane-header">
        <span class="cmp-pane-title">Commits that exist in <code><strong>${escapeHtml(existIn)}</strong></code> but don&#39;t exist in <code><strong>${escapeHtml(dontExist)}</strong></code></span>
        ${truncated ? `<span class="cmp-pane-count" title="Narrow the filters to see the rest">Showing the first ${commits.length} commits</span>` : ""}
      </div>
      ${
        filtered.length === 0
          ? `<div class="cmp-pane-empty">${emptyText}</div>`
          : (() => {
              // Single-lane graph column: each pane shows a linear sequence of
              // diverged commits, so we draw a dot + connector lines matching
              // the main log graph's visual language.
              const laneColor =
                paneId === "top" ? GRAPH_COLORS[0] : GRAPH_COLORS[1];
              const lastIdx = filtered.length - 1;
              const renderGraphCell = (i: number): string => {
                const top =
                  i > 0
                    ? `<line x1="8" y1="0" x2="8" y2="7" stroke="${laneColor}" stroke-width="1.5" />`
                    : "";
                const bottom =
                  i < lastIdx
                    ? `<line x1="8" y1="15" x2="8" y2="22" stroke="${laneColor}" stroke-width="1.5" />`
                    : "";
                const selected = selectedHash === filtered[i]?.hash;
                const dot = `<circle class="graph-node graph-node-filled" cx="8" cy="11" r="4" fill="${laneColor}" stroke="${laneColor}" stroke-width="${selected ? 2.5 : 1.5}" />`;
                return `<svg class="graph-svg" width="16" height="22" aria-hidden="true" focusable="false">${top}${bottom}${dot}</svg>`;
              };
              // IntelliJ log columns: Subject (graph + refs), Author, Date.
              return `
        <div class="cmp-pane-list-header">
          <span class="cmp-col-graph" aria-label="Graph"></span>
          <span class="cmp-col-subject">Subject</span>
          <span class="cmp-col-author">Author</span>
          <span class="cmp-col-date">Date</span>
        </div>
        <div class="cmp-pane-body" data-pane-body="${paneId}" role="listbox" aria-label="Diverging commits">
          ${filtered
            .map((c, i) => {
              const date = formatDate(c.authorTimestamp);
              const isSel = selectedHash === c.hash;
              const refTags = c.refs?.length ? renderRefTags(c.refs) : "";
              return `
                <div class="cmp-commit-row${isSel ? " selected" : ""}" data-hash="${escapeHtml(c.hash)}" title="${escapeHtml(c.subject)}" role="option" aria-selected="${isSel}" tabindex="${isSel || (!paneHasSelection && i === 0) ? "0" : "-1"}">
                  <span class="cmp-col-graph">${renderGraphCell(i)}</span>
                  <span class="cmp-col-subject">${refTags ? `<span class="ref-labels">${refTags}</span>` : ""}<span class="cmp-subject-text">${escapeHtml(c.subject)}</span></span>
                  <span class="cmp-col-author">${escapeHtml(c.authorName)}</span>
                  <span class="cmp-col-date">${escapeHtml(date)}</span>
                </div>
              `;
            })
            .join("")}
        </div>
      `;
            })()
      }
    </div>
  `;
}

// `scope` defaults to the whole document for full re-renders. When called from
// `rerenderComparePane` we pass just the replaced pane element so we don't
// double-bind listeners on the un-replaced pane's surviving DOM nodes — every
// keystroke would otherwise stack one more click handler per commit row.
function setupCompareHandlers(scope: ParentNode = document): void {
  // Click a commit row → select & populate detail panel.
  scope.querySelectorAll(".cmp-commit-row").forEach((el) => {
    el.addEventListener("click", () => {
      const hash = (el as HTMLElement).dataset.hash;
      if (!hash || !state.compare) return;
      state.compare.selectedHash = hash;
      const fromBranch = state.compare.onlyInBranch.find((c) => c.hash === hash);
      const fromOther = state.compare.onlyInOther.find((c) => c.hash === hash);
      const commit = fromBranch || fromOther;
      if (!commit) return;

      state.selectedCommit = commit;
      state.selectedFiles = [];
      state.selectedDetailFilePath = "";
      state.detailLoading = true;
      state.requestedCommitDetailHash = hash;
      state.requestedCommitDetailId = ++commitDetailRequestSequence;
      vscode.postMessage({ type: "fetch-commit-detail", hash, requestId: state.requestedCommitDetailId });
      vscode.postMessage({ type: "fetch-branches-containing", hash });

      // Selection class toggle still runs across the whole document — both
      // panes share the single-selection invariant.
      document.querySelectorAll<HTMLElement>(".cmp-pane-body").forEach((body) => {
        const rows = Array.from(
          body.querySelectorAll<HTMLElement>(".cmp-commit-row"),
        );
        const selectedRow = rows.find((row) => row.dataset.hash === hash);
        rows.forEach((row, index) => {
          const isSelected = row === selectedRow;
          row.classList.toggle("selected", isSelected);
          row.setAttribute("aria-selected", isSelected ? "true" : "false");
          row.tabIndex = isSelected || (!selectedRow && index === 0) ? 0 : -1;
        });
      });
      (el as HTMLElement).focus();
      renderCommitDetail();
    });
    el.addEventListener("dblclick", () => {
      const hash = (el as HTMLElement).dataset.hash;
      if (hash) openCommitFirstDiff(hash);
    });
    el.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      const hash = (el as HTMLElement).dataset.hash;
      if (hash) {
        if (state.compare?.selectedHash !== hash) (el as HTMLElement).click();
        showCompareCommitContextMenu(event as MouseEvent, hash);
      }
    });
    el.addEventListener("keydown", (event) => {
      const keyboardEvent = event as KeyboardEvent;
      const hash = (el as HTMLElement).dataset.hash;
      if (!hash) return;
      if (keyboardEvent.key === "Enter") {
        keyboardEvent.preventDefault();
        if (state.compare?.selectedHash === hash) openCommitFirstDiff(hash);
        else (el as HTMLElement).click();
      } else if (keyboardEvent.key === "ContextMenu" || (keyboardEvent.shiftKey && keyboardEvent.key === "F10")) {
        keyboardEvent.preventDefault();
        if (state.compare?.selectedHash !== hash) (el as HTMLElement).click();
        const rect = (el as HTMLElement).getBoundingClientRect();
        showCompareCommitContextMenuAt(rect.left, rect.bottom, hash);
      } else if (keyboardEvent.key === "ArrowDown" || keyboardEvent.key === "ArrowUp") {
        keyboardEvent.preventDefault();
        const rows = Array.from((el as HTMLElement).closest(".cmp-pane")?.querySelectorAll<HTMLElement>(".cmp-commit-row") || []);
        const index = rows.indexOf(el as HTMLElement);
        rows[Math.max(0, Math.min(rows.length - 1, index + (keyboardEvent.key === "ArrowDown" ? 1 : -1)))]?.click();
      }
    });
  });

  scope.querySelectorAll<HTMLElement>(".cmp-pane-body").forEach((body) => {
    body.addEventListener("keydown", (event) => {
      if (event.target !== body) return;
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Enter") return;
      const row = body.querySelector<HTMLElement>(".cmp-commit-row");
      if (!row) return;
      row.focus();
      if (event.key === "Enter") row.click();
      event.preventDefault();
    });
  });

  // Per-pane text/hash filter input — re-render just that pane on each keystroke.
  scope
    .querySelectorAll<HTMLInputElement>(".cmp-filter-input")
    .forEach((input) => {
      input.addEventListener("input", () => {
        if (!state.compare) return;
        const pane = input.dataset.pane;
        const value = input.value;
        if (pane === "top") state.compare.topFilter = value;
        else if (pane === "bottom") state.compare.bottomFilter = value;
        rerenderComparePane(pane === "top" ? "top" : "bottom");
      });
    });

  scope.querySelectorAll<HTMLSelectElement>(".cmp-user-filter").forEach((select) => {
    select.addEventListener("change", () => {
      if (!state.compare) return;
      const pane = select.dataset.pane === "top" ? "top" : "bottom";
      if (pane === "top") state.compare.topUser = select.value;
      else state.compare.bottomUser = select.value;
      rerenderComparePane(pane);
    });
  });

  scope.querySelectorAll<HTMLSelectElement>(".cmp-date-filter").forEach((select) => {
    select.addEventListener("change", () => {
      if (!state.compare) return;
      const pane = select.dataset.pane === "top" ? "top" : "bottom";
      const value = select.value as "" | "today" | "week" | "month";
      if (pane === "top") state.compare.topDate = value;
      else state.compare.bottomDate = value;
      rerenderComparePane(pane);
    });
  });

  // Paths filter: the host re-runs `git log <range> -- <path>` for the pane.
  scope.querySelectorAll<HTMLInputElement>(".cmp-path-filter").forEach((input) => {
    const apply = () => {
      if (!state.compare) return;
      const pane = input.dataset.pane === "top" ? "top" : "bottom";
      // Compared with the last request, not the shown path: going back to the
      // shown path while another one loads is a new request.
      const requested = pane === "top"
        ? state.compare.topRequestedPath ?? state.compare.topPath
        : state.compare.bottomRequestedPath ?? state.compare.bottomPath;
      const value = input.value.trim();
      if (value === requested) return;
      if (pane === "top") state.compare.topRequestedPath = value;
      else state.compare.bottomRequestedPath = value;
      vscode.postMessage({ type: "compare-pane-path-filter", pane, path: value, requestId: ++comparePathRequests[pane] });
    };
    input.addEventListener("change", apply);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        apply();
      }
    });
  });

  // Per-pane refresh — re-runs the same compare against the same branches.
  scope
    .querySelectorAll<HTMLButtonElement>(".cmp-pane-refresh")
    .forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!state.compare) return;
        vscode.postMessage({
          type: "compare-with-current",
          name: state.compare.otherBranch,
        });
      });
    });

  const compareResize = scope.querySelector<HTMLElement>("#resize-compare-panes");
  if (compareResize) setupComparePaneResize(compareResize);
}

function setupComparePaneResize(handle: HTMLElement): void {
  const split = handle.closest<HTMLElement>(".cmp-split");
  if (!split) return;
  const applyPercent = (percent: number) => {
    state.compareSplitPercent = Math.max(25, Math.min(75, percent));
    const topPane = split.querySelector<HTMLElement>('.cmp-pane[data-pane="top"]');
    if (topPane) topPane.style.flex = `0 0 ${state.compareSplitPercent}%`;
    handle.setAttribute("aria-valuenow", String(Math.round(state.compareSplitPercent)));
  };
  let startY = 0;
  let startPercent = state.compareSplitPercent;
  const onMove = (event: MouseEvent) => {
    const height = Math.max(1, split.getBoundingClientRect().height);
    applyPercent(startPercent + ((event.clientY - startY) / height) * 100);
  };
  const onUp = () => {
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    persistUiState();
  };
  handle.addEventListener("mousedown", (event) => {
    startY = event.clientY;
    startPercent = state.compareSplitPercent;
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
    event.preventDefault();
  });
  handle.addEventListener("keydown", (event) => {
    let next: number | null = null;
    if (event.key === "ArrowUp") next = state.compareSplitPercent - 2;
    else if (event.key === "ArrowDown") next = state.compareSplitPercent + 2;
    else if (event.key === "Home") next = 25;
    else if (event.key === "End") next = 75;
    if (next === null) return;
    applyPercent(next);
    persistUiState();
    event.preventDefault();
  });
}

function rerenderComparePane(which: "top" | "bottom"): void {
  if (!state.compare) return;
  const cmp = state.compare;
  const paneEl = document.querySelector(`.cmp-pane[data-pane="${which}"]`);
  if (!paneEl) return;
  const html =
    which === "top"
      ? renderComparePane("top", cmp.branch, cmp.otherBranch, cmp.onlyInBranch, cmp.selectedHash)
      : renderComparePane("bottom", cmp.otherBranch, cmp.branch, cmp.onlyInOther, cmp.selectedHash);
  // Replace just this pane and re-bind handlers; preserve the other pane's
  // input focus + caret state by leaving its DOM untouched.
  const tmp = document.createElement("div");
  tmp.innerHTML = html;
  const replacement = tmp.firstElementChild as HTMLElement | null;
  if (replacement) {
    paneEl.replaceWith(replacement);
    setupCompareHandlers(replacement);
    // Restore focus & caret to the just-edited input.
    const input = document.querySelector<HTMLInputElement>(
      `.cmp-filter-input[data-pane="${which}"]`,
    );
    if (input) {
      input.focus();
      const len = input.value.length;
      input.setSelectionRange(len, len);
    }
  }
}

// ── Conflict Files ──

function clearConflictPresentation(): void {
  state.conflictFiles = [];
  state.showingConflicts = false;
  // Restore the previously selected commit detail when one exists; otherwise
  // renderCommitDetail clears the stale Conflict Files / Accept controls and
  // collapses the now-empty detail panel.
  renderCommitDetail();
}

function showConflictFiles(files: FileChange[]): void {
  if (files.length === 0) {
    clearConflictPresentation();
    return;
  }
  const container = document.getElementById("commit-detail");
  if (!container) return;
  const panel = document.getElementById("detail-panel");
  const resizeHandle = document.getElementById("resize-details");
  if (state.detailsVisible) {
    panel?.classList.remove("is-empty");
    resizeHandle?.classList.remove("hidden");
  }
  container.innerHTML = `
    <div class="detail-meta">
      <div class="detail-subject">⚠ Conflict Files</div>
      <div class="detail-info">
        <span>${files.length} conflicted file(s)</span>
      </div>
    </div>
    <div class="detail-files">
      <div class="file-tree" id="file-tree">
        ${files
          .map(
            (f) => `
          <div class="file-node file-status-conflicted" data-path="${escapeHtml(f.path)}">
            <span class="file-icon">⚠</span>
            <span class="file-name">${escapeHtml(f.path)}</span>
            <div class="conflict-actions">
              <button class="btn-xs" data-action="theirs" data-path="${escapeHtml(f.path)}">Accept Theirs</button>
              <button class="btn-xs" data-action="yours" data-path="${escapeHtml(f.path)}">Accept Yours</button>
            </div>
          </div>
        `,
          )
          .join("")}
      </div>
    </div>
  `;

  container.querySelectorAll("[data-action='theirs']").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const path = (el as HTMLElement).dataset.path!;
      vscode.postMessage({ type: "accept-theirs", path });
    });
  });

  container.querySelectorAll("[data-action='yours']").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const path = (el as HTMLElement).dataset.path!;
      vscode.postMessage({ type: "accept-yours", path });
    });
  });
}

// ── New Helper Functions ──

function updateAuthorDropdown(): void {
  const select = document.getElementById("user-filter") as HTMLSelectElement;
  if (!select) return;
  const current = state.filter.author || "";
  select.innerHTML =
    `<option value="">All Users</option>` +
    state.authors
      .map(
        (a) =>
          `<option value="${escapeHtml(a)}" ${current === a ? "selected" : ""}>${escapeHtml(a)}</option>`,
      )
      .join("");
}

/** CommitDetailsPanel.ContainingBranchesPanel / CommitPresentationUtil.getBranchesLinkText. */
function renderBranchesContaining(): void {
  const el = document.getElementById("branches-containing");
  if (!el || !state.selectedCommit) return;
  const branches = state.branchesContaining[state.selectedCommit.hash];
  if (!branches) {
    el.textContent = "In branches: loading…";
    return;
  }
  if (branches.length === 0) {
    el.textContent = "Not in any branch";
    return;
  }
  const head = `In ${branches.length} ${branches.length === 1 ? "branch" : "branches"}:`;
  if (state.branchesContainingExpanded) {
    el.innerHTML = `<div class="containing-line">${head} <a href="#" class="detail-link" data-toggle-branches>Hide</a></div>
      <div class="containing-list">${branches.map((branch) => escapeHtml(branch)).join("<br>")}</div>`;
  } else {
    el.innerHTML = `<div class="containing-line"><span class="containing-head">${head}&nbsp;</span><span class="containing-names">${escapeHtml(branches.join(", "))}</span><span class="containing-more" hidden>…&nbsp;<a href="#" class="detail-link" data-toggle-branches>Show all</a></span></div>`;
    const names = el.querySelector<HTMLElement>(".containing-names");
    const more = el.querySelector<HTMLElement>(".containing-more");
    // scrollWidth and clientWidth round a fractional text width differently.
    if (names && more && names.scrollWidth - names.clientWidth > 1) more.hidden = false;
  }
  el.querySelector("[data-toggle-branches]")?.addEventListener("click", (event) => {
    event.preventDefault();
    state.branchesContainingExpanded = !state.branchesContainingExpanded;
    renderBranchesContaining();
  });
}

function renderFlatFileList(files: FileChange[]): string {
  return files
    .map((file) => {
      const statusClass = `file-status-${file.status || "modified"}`;
      const fileName = file.path.split("/").pop() || file.path;
      const dirPath = file.path.substring(
        0,
        file.path.length - fileName.length,
      );
      const selectedClass = state.selectedDetailFilePath === file.path ? " selected" : "";
      return `
      <div class="file-node ${statusClass}${selectedClass}" data-path="${escapeHtml(file.path)}" tabindex="-1" role="treeitem" aria-selected="${selectedClass ? "true" : "false"}">
        <span class="file-icon">${getFileIcon(fileName)}</span>
        <span class="file-name">${escapeHtml(fileName)}</span>
        ${dirPath ? `<span class="file-dir-hint">${escapeHtml(dirPath)}</span>` : ""}
      </div>
    `;
    })
    .join("");
}

function showFileContextMenu(
  e: MouseEvent,
  hash: string,
  filePath: string,
  oldPath?: string,
): void {
  removeContextMenu();
  const items: MenuItem[] = [
    { kind: "group", label: "Compare" },
    {
      label: "Show Diff",
      icon: "⇆",
      action: () =>
        vscode.postMessage({
          type: "open-diff",
          hash,
          filePath,
          leftFilePath: oldPath || filePath,
          rightFilePath: filePath,
        }),
    },
    {
      label: "Show Diff with Local",
      icon: "⇆",
      action: () =>
        vscode.postMessage({ type: "diff-with-local", hash, filePath }),
    },
    {
      // VcsBundle "Get from Revision": take this file's version into the working tree.
      label: "Get from Revision",
      icon: "↧",
      action: () =>
        vscode.postMessage({ type: "extract-changes-from-commit", hash, filePaths: [filePath] }),
    },
    { kind: "separator" },
    {
      label: "Open in Editor (Read-only)",
      icon: "→",
      action: () =>
        vscode.postMessage({ type: "open-file-readonly", hash, filePath }),
    },
    {
      label: "Show History for File",
      kbd: "⌥⇧H",
      action: () => vscode.postMessage({ type: "show-file-history", filePath }),
    },
    { kind: "separator" },
    { kind: "group", label: "Copy" },
    {
      label: "Copy Path",
      icon: "⧉",
      action: () =>
        vscode.postMessage({
          type: "copy-file-path",
          path: filePath,
          relative: false,
        }),
    },
    {
      label: "Copy Relative Path",
      icon: "⧉",
      action: () =>
        vscode.postMessage({
          type: "copy-file-path",
          path: filePath,
          relative: true,
        }),
    },
  ];
  showContextMenu(e.clientX, e.clientY, items, {
    caption: "File",
    branch: filePath,
  });
}

function setupFocusTracking(): void {
  const postFocus = (focused: boolean) => {
    vscode.postMessage({ type: "webview-focus", focused });
  };
  window.addEventListener("focus", () => postFocus(true));
  window.addEventListener("blur", () => postFocus(false));
  document.addEventListener("pointerdown", () => postFocus(true));
}

function formatRefLabel(ref: string): string {
  if (ref === "__working__") return "Local";
  return /^[a-f0-9]{8,64}$/i.test(ref) ? ref.substring(0, 8) : ref;
}

// ── Git Console ──

/** GitVcsConsoleWriter.showCommandLine: "HH:mm:ss.SSS: git …" */
function formatConsoleTime(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number, length = 2) => String(value).padStart(length, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

function renderConsoleTab(): void {
  const container = document.querySelector(".commit-list-panel");
  if (!container || state.activeTab !== "console") return;

  container.innerHTML = `
    <div class="console-panel">
      <div class="console-toolbar">
        <button class="icon-btn" id="btn-console-refresh" title="Refresh"><span class="codicon codicon-refresh"></span></button>
        <button class="icon-btn" id="btn-console-clear" title="Clear"><span class="codicon codicon-clear-all"></span></button>
      </div>
      <div class="console-output" id="console-output" role="log" aria-live="polite">
        ${state.consoleEntries.length === 0 ? '<div class="console-empty">No Git commands recorded in this session</div>' : state.consoleEntries
          .map(
            (e) => `
          <div class="console-entry ${e.isError ? "console-error" : ""}">
            <span class="console-time">${formatConsoleTime(e.timestamp)}:</span>
            <span class="console-cmd">${escapeHtml(e.command)}</span>
            ${e.output ? `<pre class="console-out">${escapeHtml(e.output.substring(0, 2000))}</pre>` : ""}
          </div>
        `,
          )
          .join("")}
      </div>
    </div>
  `;

  document
    .getElementById("btn-console-refresh")
    ?.addEventListener("click", () => {
      vscode.postMessage({ type: "fetch-console-log" });
    });
  document
    .getElementById("btn-console-clear")
    ?.addEventListener("click", () => {
      state.consoleEntries = [];
      renderConsoleTab();
    });

  // Auto-scroll to bottom
  const output = document.getElementById("console-output");
  if (output) output.scrollTop = output.scrollHeight;
}

// ── Feature 3: Column Resize ──

function setupColumnResize(): void {
  const header = document.querySelector(".commit-list-header");
  if (!header) return;

  const resizers = header.querySelectorAll(".col-resizer");
  resizers.forEach((resizer) => {
    let startX = 0;
    let startWidth = 0;
    const col = (resizer as HTMLElement).dataset.col!;

    const onMouseMove = (e: MouseEvent) => {
      const diff = e.clientX - startX;
      const newWidth = Math.max(40, startWidth + diff);
      (state.columnWidths as any)[col] = newWidth;
      applyColumnWidths();
    };

    const onMouseUp = () => {
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      persistUiState();
    };

    resizer.addEventListener("mousedown", (e: Event) => {
      const me = e as MouseEvent;
      startX = me.clientX;
      const colEl = (resizer as HTMLElement)
        .previousElementSibling as HTMLElement;
      startWidth = colEl?.offsetWidth || 120;
      document.addEventListener("mousemove", onMouseMove);
      document.addEventListener("mouseup", onMouseUp);
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
      me.preventDefault();
    });
  });
}

function applyColumnWidths(): void {
  document.querySelectorAll(".col-hash").forEach((el) => {
    (el as HTMLElement).style.width = `${state.columnWidths.hash}px`;
    (el as HTMLElement).style.minWidth = `${state.columnWidths.hash}px`;
  });
  document.querySelectorAll(".col-author").forEach((el) => {
    (el as HTMLElement).style.width = `${state.columnWidths.author}px`;
    (el as HTMLElement).style.minWidth = `${state.columnWidths.author}px`;
  });
  document.querySelectorAll(".col-date").forEach((el) => {
    (el as HTMLElement).style.width = `${state.columnWidths.date}px`;
    (el as HTMLElement).style.minWidth = `${state.columnWidths.date}px`;
  });
}

// ── Feature 10: Search Highlight ──

/**
 * Text filter match highlighting (VcsLogTextFilterWithMatches): follows the
 * Regex / Match Case toggles; ranges are found on the raw text before escaping.
 */
function highlightText(text: string, query: string): string {
  if (!query) return escapeHtml(text);
  let pattern: RegExp;
  try {
    const source = state.filter.textRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    pattern = new RegExp(source, state.filter.textCaseSensitive ? "g" : "gi");
  } catch {
    return escapeHtml(text);
  }
  let result = "";
  let offset = 0;
  for (const match of text.matchAll(pattern)) {
    if (!match[0]) continue;
    const index = match.index ?? 0;
    result += `${escapeHtml(text.slice(offset, index))}<mark class="search-highlight">${escapeHtml(match[0])}</mark>`;
    offset = index + match[0].length;
  }
  return result + escapeHtml(text.slice(offset));
}

// ── Feature 12: GPG Signature Icons ──

function renderSignatureBadge(commit: CommitInfo): string {
  if (!commit.signatureStatus || commit.signatureStatus === "none") return "";
  let icon = "";
  let cls = "";
  let title = "";
  switch (commit.signatureStatus) {
    case "good":
      icon = "codicon-verified-filled";
      cls = "sig-good";
      title =
        "Verified signature" +
        (commit.signatureKey ? ` (${commit.signatureKey})` : "");
      break;
    case "bad":
      icon = "codicon-unverified";
      cls = "sig-bad";
      title = "Bad signature";
      break;
    case "unknown":
      icon = "codicon-question";
      cls = "sig-unknown";
      title = "Unknown signature status";
      break;
  }
  return `<span class="sig-badge ${cls}" title="${escapeHtml(title)}"><span class="codicon ${icon}"></span></span>`;
}

// ── Reusable danger-confirm modal ──

interface DangerConfirmOptions {
  title: string;
  primaryLabel: string;
  message: string;
  hash?: string;
  ref?: string;
  /** Override the default secondary line. */
  secondary?: string;
  /**
   * "danger" (default) styles the primary button red and shows a "!" icon.
   * "info" reuses the dialog chrome for non-destructive confirms (e.g.
   * Reset Soft/Mixed/Keep) so the entire confirm flow stays in the webview
   * instead of falling back to VS Code's native warning modal.
   */
  severity?: "danger" | "info";
}

let closeDangerConfirm: (() => void) | undefined;

function showDangerConfirmDialog(
  opts: DangerConfirmOptions,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    removeContextMenu();
    closeDangerConfirm?.();

    const shortHash = opts.hash ? opts.hash.substring(0, 8) : "";
    const hashHtml = shortHash
      ? `<span class="hash">${escapeHtml(shortHash)}</span>`
      : "";
    const refHtml = opts.ref
      ? `<span class="quote">"${escapeHtml(opts.ref)}"</span>`
      : "";
    const severity = opts.severity ?? "danger";
    const isDanger = severity === "danger";
    const secondaryText =
      opts.secondary ??
      (isDanger
        ? "This action cannot be undone if the change has been pushed."
        : "");
    const iconHtml = isDanger ? `<div class="dialog-danger-icon">!</div>` : "";
    const primaryClass = isDanger
      ? "btn btn-primary modal-btn-primary danger"
      : "btn btn-primary modal-btn-primary";

    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.id = "danger-confirm-dialog";
    overlay.innerHTML = `
      <div class="modal-dialog danger-confirm-dialog">
        <div class="modal-header">
          <span>${escapeHtml(opts.title)}</span>
          <button class="icon-btn modal-close" id="btn-close-danger"><span class="codicon codicon-close"></span></button>
        </div>
        <div class="modal-body">
          <div class="dialog-row">
            ${iconHtml}
            <div class="dialog-danger-text">
              ${escapeHtml(opts.message)}${hashHtml}${refHtml}
              ${secondaryText ? `<span class="secondary">${escapeHtml(secondaryText)}</span>` : ""}
            </div>
          </div>
        </div>
        <div class="modal-footer">
          <button class="btn modal-btn-secondary" id="btn-cancel-danger">Cancel</button>
          <button class="${primaryClass}" id="btn-confirm-danger">${escapeHtml(opts.primaryLabel)}</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    let settled = false;
    const cleanup = (result: boolean) => {
      if (settled) return;
      settled = true;
      closeDangerConfirm = undefined;
      document.removeEventListener("keydown", onKey, true);
      overlay.remove();
      resolve(result);
    };

    closeDangerConfirm = () => cleanup(false);

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        cleanup(false);
      }
    };
    document.addEventListener("keydown", onKey, true);

    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) cleanup(false);
    });
    document
      .getElementById("btn-close-danger")
      ?.addEventListener("click", () => cleanup(false));
    document
      .getElementById("btn-cancel-danger")
      ?.addEventListener("click", () => cleanup(false));
    const confirmBtn = document.getElementById(
      "btn-confirm-danger",
    ) as HTMLButtonElement | null;
    confirmBtn?.addEventListener("click", () => cleanup(true));
    confirmBtn?.focus();
  });
}

// ── Interactive Rebase Dialog (GitInteractiveRebaseDialog) ──

/** IntelliJ GitSquashedCommitsMessage.trimAutosquashSubject */
function trimAutosquashSubject(message: string): string {
  const newline = message.indexOf("\n");
  return newline < 0 ? "" : message.slice(newline + 1).trim();
}

function isRebaseChainHead(entry: RebaseEntry): boolean {
  return entry.action === "pick" || entry.action === "reword" || entry.action === "edit";
}

/**
 * Index of the chain head each squash/fixup folds into, and whether the head
 * needs a message (reword, or at least one squash in its chain).
 */
function rebaseMessageTargets(
  entries: RebaseEntry[],
): Map<number, { defaultMessage: string; squashed: boolean }> {
  const targets = new Map<number, { defaultMessage: string; squashed: boolean }>();
  for (let i = 0; i < entries.length; i++) {
    const head = entries[i];
    if (!isRebaseChainHead(head)) continue;
    const folded: RebaseEntry[] = [];
    let j = i + 1;
    while (j < entries.length && !isRebaseChainHead(entries[j])) {
      if (entries[j].action === "squash" || entries[j].action === "fixup") folded.push(entries[j]);
      j++;
    }
    const squashed = folded.filter((entry) => entry.action === "squash");
    if (head.action !== "reword" && squashed.length === 0) continue;
    // Git's default for a squash chain: every squashed message, plain fixups
    // omitted; `fixup -C` (amend!) replaces everything collected before it.
    let messages = [head.message];
    for (const entry of folded) {
      if (entry.action === "squash") messages.push(entry.message);
      else if (entry.overrideMessage) messages = [trimAutosquashSubject(entry.message)];
    }
    targets.set(i, { defaultMessage: messages.join("\n\n"), squashed: squashed.length > 0 });
  }
  return targets;
}

/** First row of the unite group (squash/fixup chain) that row `index` belongs to. */
function rebaseChainRoot(entries: RebaseEntry[], index: number): number {
  let root = index;
  while (root > 0 && (entries[root].action === "squash" || entries[root].action === "fixup")) root--;
  return root;
}

/** IntelliJ GitRebaseCommitsTableView: icon column glyph for an entry. */
function rebaseEntryIcon(entry: RebaseEntry): string {
  switch (entry.action) {
    case "edit":
      return '<span class="codicon codicon-debug-pause"></span>';
    case "reword":
      return '<span class="codicon codicon-edit"></span>';
    case "drop":
      return '<span class="ir-node ir-node-dropped"></span>';
    case "squash":
    case "fixup":
      return '<span class="ir-node ir-node-child"></span>';
    default:
      return '<span class="ir-node"></span>';
  }
}

function renderRebaseEntriesHtml(selected: Set<number> = new Set(), editing = -1): string {
  return state.rebaseEntries
    .map((entry, index) => {
      const child = entry.action === "squash" || entry.action === "fixup";
      const subject = (entry.newMessage ?? entry.message ?? entry.subject).split("\n")[0] || entry.subject;
      const isSelected = selected.has(index);
      return `
        <div class="ir-row${isSelected ? " selected" : ""}${entry.action === "drop" ? " dropped" : ""}${child ? " child" : ""}" role="row" aria-selected="${isSelected}" data-index="${index}" title="${escapeHtml(`${entry.hash.substring(0, 8)} ${entry.action}`)}">
          <span class="ir-icon" role="gridcell">${rebaseEntryIcon(entry)}</span>
          ${editing === index
            ? `<span class="ir-subject ir-editing" role="gridcell"><textarea class="ij-input ir-reword" id="ir-reword-editor" rows="5" aria-label="Commit message">${escapeHtml(entry.newMessage ?? entry.message)}</textarea><span class="ij-hint">Press ${/Mac/i.test(navigator.platform) ? "⌘Enter" : "Ctrl+Enter"} to apply changes</span></span>`
            : `<span class="ir-subject" role="gridcell">${escapeHtml(subject)}</span>`}
        </div>`;
    })
    .join("");
}

/**
 * GitInteractiveRebaseDialog: commits in todo order with an icon and subject
 * column; a toolbar with Move Up/Down, Pick, Stop to Edit, Reword,
 * Squash (Fixup) and Drop; Reset; and the selected commit's details.
 */
function showInteractiveRebaseDialog(): void {
  removeContextMenu();
  document.getElementById("rebase-dialog")?.remove();
  const original = state.rebaseEntries.map((entry) => ({ ...entry }));
  const selected = new Set<number>(state.rebaseEntries.length ? [0] : []);
  let anchor = 0;
  let editing = -1;
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "rebase-dialog";
  overlay.innerHTML = `
    <div class="modal-dialog rebase-dialog ij-dialog" role="dialog" aria-modal="true" aria-labelledby="rebase-dialog-title">
      <div class="modal-header">
        <span id="rebase-dialog-title">Rebasing Commits</span>
        <button class="modal-close" id="btn-close-rebase" aria-label="Close">×</button>
      </div>
      <div class="modal-body ir-body">
        <div class="ir-table-panel">
          <div class="ir-toolbar" role="toolbar" aria-label="Rebase actions">
            <button class="icon-btn" id="ir-move-up" title="Move Up (Alt+Up)"><span class="codicon codicon-arrow-up"></span></button>
            <button class="icon-btn" id="ir-move-down" title="Move Down (Alt+Down)"><span class="codicon codicon-arrow-down"></span></button>
            <span class="ir-toolbar-separator"></span>
            <button class="icon-btn" id="ir-pick" title="Pick"><span class="codicon codicon-discard"></span></button>
            <button class="icon-btn" id="ir-edit" title="Stop to Edit"><span class="codicon codicon-debug-pause"></span></button>
            <span class="ir-toolbar-separator"></span>
            <button class="btn ir-button" id="ir-reword" title="Reword (F2)">Reword</button>
            <span class="ir-option-button"><button class="btn ir-button" id="ir-squash">Squash</button><button class="btn ir-button ir-option-arrow" id="ir-squash-more" aria-label="More unite actions" aria-haspopup="menu"><span class="codicon codicon-chevron-down"></span></button></span>
            <button class="btn ir-button" id="ir-drop" title="Drop (Delete)">Drop</button>
            <span class="ij-footer-spacer"></span>
            <button class="dialog-link ir-reset" id="btn-reset-rebase" type="button" hidden>Reset</button>
          </div>
          <div class="ir-table" id="rebase-entries" role="grid" tabindex="0" aria-label="Commits to rebase" aria-multiselectable="true"></div>
          <div class="ij-validation" id="rebase-validation" role="alert"></div>
        </div>
        <div class="ir-details" id="rebase-details"></div>
      </div>
      <div class="modal-footer">
        <span class="ij-footer-spacer"></span>
        <button class="btn btn-primary" id="btn-exec-rebase">Start Rebasing</button>
        <button class="btn" id="btn-cancel-rebase">Cancel</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;

  const modified = () =>
    state.rebaseEntries.length !== original.length ||
    state.rebaseEntries.some((entry, index) =>
      entry.hash !== original[index].hash || entry.action !== original[index].action || entry.newMessage !== original[index].newMessage);

  const validate = (): string | null => {
    const first = state.rebaseEntries.find((entry) => entry.action !== "drop");
    if (first && (first.action === "squash" || first.action === "fixup")) {
      return `Cannot ${first.action} the first commit: there is no previous commit to fold it into.`;
    }
    for (const [index] of rebaseMessageTargets(state.rebaseEntries)) {
      const entry = state.rebaseEntries[index];
      if (entry.newMessage !== undefined && !entry.newMessage.trim()) {
        return `Commit message for ${entry.hash.substring(0, 8)} must not be empty.`;
      }
    }
    return null;
  };

  const sortedSelection = () => [...selected].sort((x, y) => x - y);
  const canUnite = () => {
    const indices = sortedSelection();
    return indices.length > 1 || (indices.length === 1 && indices[0] > 0);
  };
  const canReword = () => {
    const indices = sortedSelection();
    if (indices.length !== 1) return false;
    const entry = state.rebaseEntries[indices[0]];
    return entry.action !== "squash" && entry.action !== "fixup" && entry.action !== "drop";
  };

  const renderDetails = () => {
    const details = byId<HTMLElement>("rebase-details");
    if (!details) return;
    const indices = sortedSelection();
    if (indices.length === 1) {
      const entry = state.rebaseEntries[indices[0]];
      details.innerHTML = `
        <div class="ir-details-hash">${escapeHtml(entry.hash)}</div>
        <div class="ir-details-message">${escapeHtml(entry.newMessage ?? entry.message)}</div>`;
    } else {
      details.innerHTML = `<div class="ir-details-empty">${indices.length > 1 ? `${indices.length} commits selected` : "Select a commit to view details"}</div>`;
    }
  };

  const update = () => {
    const error = validate();
    const validation = byId<HTMLElement>("rebase-validation");
    if (validation) validation.textContent = error ?? "";
    const start = byId<HTMLButtonElement>("btn-exec-rebase");
    if (start) start.disabled = !!error || editing >= 0;
    const reset = byId<HTMLButtonElement>("btn-reset-rebase");
    if (reset) reset.hidden = !modified();
    const has = selected.size > 0;
    const setDisabled = (id: string, disabled: boolean) => {
      const button = byId<HTMLButtonElement>(id);
      if (button) button.disabled = disabled;
    };
    const indices = sortedSelection();
    setDisabled("ir-move-up", !has || indices[0] === 0);
    setDisabled("ir-move-down", !has || indices[indices.length - 1] === state.rebaseEntries.length - 1);
    setDisabled("ir-pick", !has);
    setDisabled("ir-edit", !has);
    setDisabled("ir-drop", !has);
    setDisabled("ir-reword", !canReword());
    setDisabled("ir-squash", !canUnite());
    setDisabled("ir-squash-more", !canUnite());
    renderDetails();
  };

  const rerender = () => {
    const table = byId<HTMLElement>("rebase-entries");
    if (!table) return;
    table.innerHTML = renderRebaseEntriesHtml(selected, editing);
    table.querySelectorAll<HTMLElement>(".ir-row").forEach((row) => {
      const index = Number(row.dataset.index);
      row.addEventListener("mousedown", (event) => {
        if ((event.target as HTMLElement).closest("textarea")) return;
        if (event.shiftKey) {
          selected.clear();
          for (let i = Math.min(anchor, index); i <= Math.max(anchor, index); i++) selected.add(i);
        } else if (event.metaKey || event.ctrlKey) {
          if (selected.has(index)) selected.delete(index);
          else selected.add(index);
          anchor = index;
        } else {
          selected.clear();
          selected.add(index);
          anchor = index;
        }
        rerender();
        byId<HTMLElement>("rebase-entries")?.focus();
      });
      row.addEventListener("dblclick", () => {
        if (canReword()) startReword(index);
      });
    });
    const textarea = byId<HTMLTextAreaElement>("ir-reword-editor");
    if (textarea) {
      textarea.focus();
      textarea.setSelectionRange(0, textarea.value.split("\n")[0].length);
      textarea.addEventListener("keydown", (event) => {
        event.stopPropagation();
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          applyReword(textarea.value);
        } else if (event.key === "Escape") {
          event.preventDefault();
          editing = -1;
          rerender();
          byId<HTMLElement>("rebase-entries")?.focus();
        }
      });
    }
    update();
  };

  // GitRebaseTodoModel.reword / pick
  const startReword = (index: number) => {
    selected.clear();
    selected.add(index);
    anchor = index;
    editing = index;
    rerender();
  };
  const applyReword = (message: string) => {
    const entry = state.rebaseEntries[editing];
    const root = editing;
    editing = -1;
    if (entry) {
      const hasChildren = state.rebaseEntries[root + 1] && ["squash", "fixup"].includes(state.rebaseEntries[root + 1].action);
      if (message === entry.message && !hasChildren) {
        if (entry.action === "reword") entry.action = "pick";
        delete entry.newMessage;
      } else {
        entry.newMessage = message;
        if (!hasChildren && entry.action === "pick") entry.action = "reword";
      }
    }
    rerender();
    byId<HTMLElement>("rebase-entries")?.focus();
  };
  const setAction = (action: RebaseEntry["action"]) => {
    for (const index of sortedSelection()) {
      const entry = state.rebaseEntries[index];
      entry.action = action;
      if (action !== "reword") delete entry.newMessage;
    }
    rerender();
  };
  // GitRebaseTodoModel.unite: the selection (or the row and the one above)
  // joins the first row's group; Squash then rewords the united message.
  const unite = (kind: "squash" | "fixup") => {
    if (!canUnite()) return;
    const indices = sortedSelection();
    const unitedIndices = indices.length === 1 ? [indices[0] - 1, indices[0]] : indices;
    const rootIndex = rebaseChainRoot(state.rebaseEntries, unitedIndices[0]);
    const root = state.rebaseEntries[rootIndex];
    const children = unitedIndices.filter((index) => index !== rootIndex).map((index) => state.rebaseEntries[index]);
    state.rebaseEntries = state.rebaseEntries.filter((entry) => !children.includes(entry));
    let insertAt = state.rebaseEntries.indexOf(root) + 1;
    while (insertAt < state.rebaseEntries.length && ["squash", "fixup"].includes(state.rebaseEntries[insertAt].action)) insertAt++;
    for (const child of children) {
      child.action = kind;
      delete child.newMessage;
    }
    state.rebaseEntries.splice(insertAt, 0, ...children);
    if (root.action === "drop" || root.action === "reword") root.action = root.action === "reword" ? "pick" : root.action;
    const newRootIndex = state.rebaseEntries.indexOf(root);
    if (kind === "squash") {
      // GitSquashedCommitsMessage.prettySquash of the group's messages.
      const group = [root];
      for (let i = newRootIndex + 1; i < state.rebaseEntries.length && ["squash", "fixup"].includes(state.rebaseEntries[i].action); i++) {
        if (state.rebaseEntries[i].action === "squash") group.push(state.rebaseEntries[i]);
      }
      root.newMessage = group.map((entry, i) => (i === 0 ? entry.newMessage ?? entry.message : entry.message)).join("\n\n");
      startReword(newRootIndex);
    } else {
      selected.clear();
      selected.add(newRootIndex);
      anchor = newRootIndex;
      rerender();
    }
  };
  const move = (delta: -1 | 1) => {
    const indices = sortedSelection();
    if (indices.length === 0) return;
    if (delta < 0 && indices[0] === 0) return;
    if (delta > 0 && indices[indices.length - 1] === state.rebaseEntries.length - 1) return;
    const moving = indices.map((index) => state.rebaseEntries[index]);
    const rest = state.rebaseEntries.filter((entry) => !moving.includes(entry));
    const insertAt = Math.max(0, Math.min(rest.length, indices[0] + delta));
    rest.splice(insertAt, 0, ...moving);
    state.rebaseEntries = rest;
    selected.clear();
    moving.forEach((entry) => selected.add(state.rebaseEntries.indexOf(entry)));
    anchor = state.rebaseEntries.indexOf(moving[0]);
    rerender();
  };

  const close = () => overlay.remove();
  const cancel = () => {
    if (!modified()) {
      close();
      return;
    }
    // GitInteractiveRebaseDialog.doCancelAction
    const confirmDialog = openIjDialog({
      id: "rebase-discard-dialog",
      title: "Cancel Rebase",
      width: 380,
      okLabel: "Discard",
      body: '<div class="ij-form-value">Discard changes and cancel rebase?</div>',
      onOk: () => {
        state.rebaseEntries = original.map((entry) => ({ ...entry }));
        close();
      },
    });
    const keep = confirmDialog.overlay.querySelector<HTMLButtonElement>(".modal-footer [data-ij-close]");
    if (keep) keep.textContent = "Continue Rebasing";
  };

  byId("ir-move-up")?.addEventListener("click", () => move(-1));
  byId("ir-move-down")?.addEventListener("click", () => move(1));
  byId("ir-pick")?.addEventListener("click", () => setAction("pick"));
  byId("ir-edit")?.addEventListener("click", () => setAction("edit"));
  byId("ir-drop")?.addEventListener("click", () => setAction("drop"));
  byId("ir-reword")?.addEventListener("click", () => {
    const [index] = sortedSelection();
    if (canReword()) startReword(index);
  });
  byId("ir-squash")?.addEventListener("click", () => unite("squash"));
  byId("ir-squash-more")?.addEventListener("click", (event) => {
    event.stopPropagation();
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    showContextMenu(rect.left, rect.bottom, [
      { label: "Squash", action: () => unite("squash") },
      { label: "Fixup", action: () => unite("fixup") },
    ]);
  });
  byId("btn-reset-rebase")?.addEventListener("click", () => {
    state.rebaseEntries = original.map((entry) => ({ ...entry }));
    editing = -1;
    rerender();
  });
  byId("rebase-entries")?.addEventListener("keydown", (event) => {
    const keyboard = event as KeyboardEvent;
    if ((keyboard.target as HTMLElement).closest("textarea")) return;
    const indices = sortedSelection();
    if ((keyboard.key === "ArrowUp" || keyboard.key === "ArrowDown") && (keyboard.altKey || keyboard.metaKey || keyboard.ctrlKey)) {
      keyboard.preventDefault();
      move(keyboard.key === "ArrowUp" ? -1 : 1);
    } else if (keyboard.key === "ArrowUp" || keyboard.key === "ArrowDown") {
      keyboard.preventDefault();
      const current = keyboard.key === "ArrowUp" ? indices[0] ?? 0 : indices[indices.length - 1] ?? -1;
      const next = Math.max(0, Math.min(state.rebaseEntries.length - 1, current + (keyboard.key === "ArrowUp" ? -1 : 1)));
      if (!keyboard.shiftKey) selected.clear();
      selected.add(next);
      if (!keyboard.shiftKey) anchor = next;
      rerender();
    } else if (keyboard.key === "Delete" || keyboard.key === "Backspace") {
      keyboard.preventDefault();
      setAction("drop");
    } else if (keyboard.key === "F2" || keyboard.key === "Enter") {
      keyboard.preventDefault();
      if (canReword()) startReword(indices[0]);
    }
  });
  overlay.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && editing < 0 && !document.getElementById("rebase-discard-dialog")) cancel();
  });
  byId("btn-exec-rebase")?.addEventListener("click", () => {
    if (validate() || editing >= 0) return;
    const targets = rebaseMessageTargets(state.rebaseEntries);
    vscode.postMessage({
      type: "execute-interactive-rebase",
      onto: state.rebaseOnto || null,
      ...(state.rebaseUpdateRefs ? { updateRefs: true } : {}),
      entries: state.rebaseEntries.map((entry, index) => ({
        action: entry.action,
        hash: entry.hash,
        message: targets.has(index) ? entry.newMessage ?? targets.get(index)!.defaultMessage : undefined,
        ...(entry.action === "fixup" && entry.overrideMessage ? { overrideMessage: true } : {}),
      })),
    });
    close();
  });
  byId("btn-cancel-rebase")?.addEventListener("click", cancel);
  byId("btn-close-rebase")?.addEventListener("click", cancel);
  rerender();
  ijFocus(byId<HTMLElement>("rebase-entries"));
}

// ── Push Dialog (VcsPushDialog + GitPushTargetPanel + GitPushOptionsPanel) ──

let pushTagsMode: "--tags" | "--follow-tags" | null = null;
let pushRunHooks = true;

function showPushDialog(): void {
  if (!state.pushPreview) return;
  removeContextMenu();
  document.getElementById("push-dialog")?.remove();
  const { branch, upstream, commits, upToHash } = state.pushPreview;
  const protectedPatterns = state.pushPreview.protectedBranches ?? ["master", "main"];
  let remote = state.pushPreview.remote;
  let target = state.pushPreview.remoteBranch || branch;
  const branchInfo = state.branches.find((b) => b.name === branch && !b.remote);
  const remoteNames = [...new Set([
    remote,
    ...state.remotes.map((entry) => entry.name),
    ...state.branches.map((entry) => entry.remote).filter((name): name is string => !!name),
  ])];
  const remoteBranchNames = (name: string) =>
    state.branches.filter((entry) => entry.remote === name).map((entry) => entry.name.slice(name.length + 1));
  const isProtected = (name: string) =>
    protectedPatterns.some((pattern) => {
      try {
        return new RegExp(`^(?:${pattern})$`).test(name);
      } catch {
        return false;
      }
    });
  // GitPushTargetPanel: "Set upstream" exists only while the target differs
  // from an existing tracking branch; a new branch without one is tracked.
  let setUpstream = !branchInfo?.upstream && !upToHash;
  const repository = state.currentRepositoryName;

  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "push-dialog";
  overlay.innerHTML = `
    <div class="modal-dialog push-dialog ij-dialog" role="dialog" aria-modal="true" aria-labelledby="push-dialog-title">
      <div class="modal-header">
        <span id="push-dialog-title">${repository ? `Push Commits to ${escapeHtml(repository)}` : "Push Commits"}</span>
        <button class="modal-close" id="btn-close-push" aria-label="Close">×</button>
      </div>
      <div class="modal-body">
        <div class="push-log" role="tree" aria-label="Commits to push">
          <div class="push-branch-row" role="treeitem" aria-expanded="true" id="push-branch-row"></div>
          <div class="push-commits" role="group">
            ${commits.length === 0
              ? '<div class="push-commit-row push-empty">No commits to push</div>'
              : commits
                  .map((commit) => `<div class="push-commit-row" role="treeitem" tabindex="-1" title="${escapeHtml(`${commit.shortHash}  ${commit.authorDate.slice(0, 10)}  by ${commit.authorName}\n\n${commit.subject}`)}">${escapeHtml(commit.subject)}</div>`)
                  .join("")}
          </div>
        </div>
      </div>
      <div class="modal-footer push-footer">
        <div class="push-options">
          <label class="dialog-checkbox"><input type="checkbox" id="push-tags" ${pushTagsMode ? "checked" : ""}> Push tags:</label>
          <select class="ij-input ij-select push-tags-mode" id="push-tags-mode" ${pushTagsMode ? "" : "disabled"}>
            <option value="--tags" ${pushTagsMode !== "--follow-tags" ? "selected" : ""}>All</option>
            <option value="--follow-tags" ${pushTagsMode === "--follow-tags" ? "selected" : ""}>Current Branch</option>
          </select>
          <label class="dialog-checkbox"><input type="checkbox" id="push-run-hooks" ${pushRunHooks ? "checked" : ""}> Run Git hooks</label>
        </div>
        <span class="ij-footer-spacer"></span>
        <div class="push-split-button">
          <button class="btn btn-primary push-main-button" id="btn-exec-push">Push</button>
          <button class="btn btn-primary push-more-button" aria-haspopup="menu" aria-label="More push actions" id="btn-push-more"><span class="codicon codicon-chevron-down"></span></button>
        </div>
        <button class="btn" id="btn-cancel-push">Cancel</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  const row = document.getElementById("push-branch-row") as HTMLElement;
  const close = () => overlay.remove();

  const renderTarget = (editing = false) => {
    const exists = remoteBranchNames(remote).includes(target);
    const upstreamTarget = branchInfo?.upstream ? `${remote}/${target}` !== branchInfo.upstream : false;
    const showUpstreamBox = !!branchInfo?.upstream && upstreamTarget && !upToHash;
    if (!showUpstreamBox && branchInfo?.upstream) setUpstream = false;
    const label = !exists && setUpstream && branchInfo?.upstream ? "New & Upstream" : !exists ? "New" : setUpstream && branchInfo?.upstream ? "Upstream" : "";
    row.innerHTML = `
      <span class="codicon codicon-chevron-down push-expander"></span>
      <span class="push-source">${escapeHtml(branch)}${upToHash ? ` <span class="push-muted">(${escapeHtml(upToHash.substring(0, 8))})</span>` : ""}</span>
      <span class="push-arrow">→</span>
      <button type="button" class="push-remote-link" id="push-remote-link" title="Select remote">${escapeHtml(remote)}</button>
      <span class="push-sep">:</span>
      ${editing
        ? `<input class="ij-input push-target-input" id="push-target-input" value="${escapeHtml(target)}" list="push-target-branches" autocomplete="off" spellcheck="false">
           <datalist id="push-target-branches">${remoteBranchNames(remote).map((name) => `<option value="${escapeHtml(name)}"></option>`).join("")}</datalist>
           ${showUpstreamBox ? `<label class="dialog-checkbox push-upstream-box"><input type="checkbox" id="push-set-upstream" ${setUpstream ? "checked" : ""}> Set upstream</label>` : ""}`
        : `<span class="push-target" id="push-target" tabindex="0" role="button" title="Edit target branch">${escapeHtml(target)}</span>`}
      ${label ? `<span class="push-new-badge">${label}</span>` : ""}`;
    row.querySelector("#push-remote-link")?.addEventListener("click", (event) => {
      event.stopPropagation();
      if (remoteNames.length < 2) return;
      const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
      showContextMenu(rect.left, rect.bottom, remoteNames.map((name): MenuItem => ({
        label: name,
        action: () => {
          remote = name;
          renderTarget();
          updateForce();
        },
      })));
    });
    const startEdit = () => {
      renderTarget(true);
      const input = row.querySelector<HTMLInputElement>("#push-target-input")!;
      input.focus();
      input.select();
      const commit = () => {
        const value = input.value.trim();
        if (value) target = value;
        updateForce();
      };
      input.addEventListener("input", () => {
        commit();
      });
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          commit();
          renderTarget();
        }
      });
      input.addEventListener("blur", (event) => {
        if ((event.relatedTarget as HTMLElement | null)?.closest(".push-upstream-box")) return;
        commit();
        setTimeout(() => {
          if (!row.contains(document.activeElement)) renderTarget();
        }, 0);
      });
      row.querySelector<HTMLInputElement>("#push-set-upstream")?.addEventListener("change", (event) => {
        setUpstream = (event.target as HTMLInputElement).checked;
      });
    };
    row.querySelector("#push-target")?.addEventListener("click", startEdit);
    row.querySelector("#push-target")?.addEventListener("keydown", (event) => {
      if ((event as KeyboardEvent).key === "Enter" || (event as KeyboardEvent).key === "F2") {
        event.preventDefault();
        startEdit();
      }
    });
  };

  const moreButton = document.getElementById("btn-push-more") as HTMLButtonElement;
  const forceProhibited = () => isProtected(target);
  const updateForce = () => {
    moreButton.title = forceProhibited() ? `Force push to ${remote}/${target} is prohibited` : "";
  };

  const execute = async (force: boolean) => {
    if (force) {
      if (forceProhibited()) return;
      const confirmed = await showDangerConfirmDialog({
        title: "Force Push",
        primaryLabel: "Force Push",
        message: "You're going to force push to",
        ref: `${remote}/${target}`,
        secondary: "It may overwrite commits at the remote. Are you sure you want to proceed?",
      });
      if (!confirmed) return;
    }
    const tagsBox = document.getElementById("push-tags") as HTMLInputElement | null;
    const tagsSelect = document.getElementById("push-tags-mode") as HTMLSelectElement | null;
    pushTagsMode = tagsBox?.checked ? ((tagsSelect?.value ?? "--tags") as "--tags" | "--follow-tags") : null;
    pushRunHooks = (document.getElementById("push-run-hooks") as HTMLInputElement | null)?.checked ?? pushRunHooks;
    vscode.postMessage({
      type: "execute-push",
      remote,
      branch,
      force,
      setUpstream,
      upstream,
      upToHash,
      targetBranch: target,
      tags: pushTagsMode ?? undefined,
      noVerify: !pushRunHooks,
    });
    close();
  };

  document.getElementById("push-tags")?.addEventListener("change", (event) => {
    const select = document.getElementById("push-tags-mode") as HTMLSelectElement | null;
    if (select) select.disabled = !(event.target as HTMLInputElement).checked;
  });
  document.getElementById("btn-exec-push")?.addEventListener("click", () => void execute(false));
  moreButton.addEventListener("click", (event) => {
    event.stopPropagation();
    const rect = moreButton.getBoundingClientRect();
    showContextMenu(rect.left, rect.bottom, [
      { label: "Push", action: () => void execute(false) },
      {
        label: "Force Push",
        disabled: forceProhibited(),
        action: () => void execute(true),
      },
    ]);
  });
  document.getElementById("btn-cancel-push")?.addEventListener("click", close);
  document.getElementById("btn-close-push")?.addEventListener("click", close);
  overlay.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !(event.target as HTMLElement).closest("#push-branch-row")) close();
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void execute(false);
    }
  });
  renderTarget();
  updateForce();
  ijFocus(document.getElementById("btn-exec-push"));
}

function closeRemotesDialog(): void {
  state.remotesDialogOpen = false;
  document.getElementById("remote-dialog")?.remove();
}

/** IntelliJ "Edit Commit Message" (GitNewCommitMessageActionDialog). */
function showRewordDialog(hash: string, message: string, author: string, squashHashes?: string[]): void {
  removeContextMenu();
  document.getElementById("reword-dialog")?.remove();
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "reword-dialog";
  overlay.innerHTML = `
    <div class="modal-dialog" style="width:520px;max-width:calc(100vw - 24px)" role="dialog" aria-labelledby="reword-title">
      <div class="modal-header"><span id="reword-title">${squashHashes ? "Squashed Commit Message" : "Edit Commit Message"}</span><button class="modal-close" id="reword-close" aria-label="Close">×</button></div>
      <div class="modal-body"><div class="dialog-stack">
        <div class="dialog-hint">${squashHashes
          ? "Edit message for squashed commit"
          : `Edit message for commit <code>${escapeHtml(hash.substring(0, 8))}</code> by ${escapeHtml(author)}`}</div>
        <textarea class="dialog-textarea" id="reword-message" rows="8" aria-label="Commit message">${escapeHtml(message)}</textarea>
      </div></div>
      <div class="modal-footer"><button class="btn btn-primary" id="reword-confirm">OK</button><button class="btn" id="reword-cancel">Cancel</button></div>
    </div>`;
  document.body.appendChild(overlay);
  const textarea = overlay.querySelector<HTMLTextAreaElement>("#reword-message")!;
  const confirm = overlay.querySelector<HTMLButtonElement>("#reword-confirm")!;
  const close = () => overlay.remove();
  const update = () => {
    confirm.disabled = !textarea.value.trim() || (!squashHashes && textarea.value === message);
  };
  const submit = () => {
    if (confirm.disabled) return;
    if (squashHashes) {
      vscode.postMessage({ type: "squash-commits", hashes: squashHashes, message: textarea.value });
    } else {
      vscode.postMessage({ type: "reword-commit", hash, message: textarea.value });
    }
    close();
  };
  textarea.addEventListener("input", update);
  textarea.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      submit();
    } else if (event.key === "Escape") {
      close();
    }
  });
  confirm.addEventListener("click", submit);
  overlay.querySelector("#reword-cancel")?.addEventListener("click", close);
  overlay.querySelector("#reword-close")?.addEventListener("click", close);
  update();
  textarea.focus();
  textarea.setSelectionRange(0, textarea.value.split("\n")[0].length);
}

function showInputDialog(options: {
  title: string;
  primaryLabel: string;
  fields: Array<{
    key: string;
    label: string;
    value?: string;
    placeholder?: string;
  }>;
}): Promise<Record<string, string> | null> {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.innerHTML = `
      <div class="modal-dialog" style="width:440px;max-width:calc(100vw - 24px)">
        <div class="modal-header"><span>${escapeHtml(options.title)}</span><button class="modal-close" id="generic-input-close">×</button></div>
        <div class="modal-body"><div class="dialog-stack">
          ${options.fields.map((field) => `<div><label class="dialog-label" for="generic-input-${escapeHtml(field.key)}">${escapeHtml(field.label)}</label><input class="dialog-input generic-dialog-input" id="generic-input-${escapeHtml(field.key)}" data-key="${escapeHtml(field.key)}" value="${escapeHtml(field.value || "")}" placeholder="${escapeHtml(field.placeholder || "")}"></div>`).join("")}
        </div></div>
        <div class="modal-footer"><button class="btn btn-primary" id="generic-input-confirm">${escapeHtml(options.primaryLabel)}</button><button class="btn" id="generic-input-cancel">Cancel</button></div>
      </div>`;
    document.body.appendChild(overlay);
    let settled = false;
    const finish = (value: Record<string, string> | null) => {
      if (settled) return;
      settled = true;
      overlay.remove();
      resolve(value);
    };
    overlay.querySelector("#generic-input-close")?.addEventListener("click", () => finish(null));
    overlay.querySelector("#generic-input-cancel")?.addEventListener("click", () => finish(null));
    overlay.querySelector("#generic-input-confirm")?.addEventListener("click", () => {
      const result: Record<string, string> = {};
      overlay.querySelectorAll<HTMLInputElement>(".generic-dialog-input").forEach((input) => {
        result[input.dataset.key || ""] = input.value.trim();
      });
      if (options.fields.some((field) => !result[field.key])) {
        const missing = options.fields.find((field) => !result[field.key]);
        overlay.querySelector<HTMLInputElement>(`[data-key="${CSS.escape(missing?.key || "")}"]`)?.focus();
        return;
      }
      finish(result);
    });
  });
}

function showRemotesDialog(): void {
  removeContextMenu();
  document.getElementById("remote-dialog")?.remove();
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "remote-dialog";
  overlay.innerHTML = `
    <div class="modal-dialog" style="width:640px;max-width:90vw">
      <div class="modal-header">
        <span>Manage Remotes</span>
        <button class="icon-btn" id="btn-close-remotes"><span class="codicon codicon-close"></span></button>
      </div>
      <div class="modal-body">
        <div class="dialog-stack">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <div class="dialog-hint" style="margin:0">Configure fetch and push remotes for this repository.</div>
            <button class="btn btn-primary" id="btn-add-remote">Add Remote</button>
          </div>
          <div>
            <div class="dialog-section-title">
              <span>Remotes</span>
              <span class="accent-count">${state.remotes.length}</span>
            </div>
            ${state.remotes.length === 0
              ? '<div class="empty-state" style="padding:14px;border:1px solid var(--ig-border-soft);border-radius:4px">No remotes configured</div>'
              : `<div class="dialog-list">
                  ${state.remotes
                    .map(
                      (remote) => `
                    <div class="dialog-list-row" data-remote-name="${escapeHtml(remote.name)}" style="height:auto;padding:10px 12px;align-items:flex-start">
                      <div style="min-width:0;flex:1;display:flex;flex-direction:column;gap:2px">
                        <div style="font-weight:600;color:var(--ig-fg)">${escapeHtml(remote.name)}</div>
                        <div style="font-size:11.5px;color:var(--ig-fg-muted);font-family:var(--ig-font-mono)">Fetch: ${escapeHtml(remote.fetchUrl)}</div>
                        <div style="font-size:11.5px;color:var(--ig-fg-muted);font-family:var(--ig-font-mono)">Push: ${escapeHtml(remote.pushUrl)}</div>
                      </div>
                      <div style="display:flex;gap:6px;flex-shrink:0">
                        <button class="btn remote-rename-btn" data-remote-name="${escapeHtml(remote.name)}">Rename</button>
                        <button class="btn remote-url-btn" data-remote-name="${escapeHtml(remote.name)}">Change URL</button>
                        <button class="btn remote-remove-btn" data-remote-name="${escapeHtml(remote.name)}">Remove</button>
                      </div>
                    </div>
                  `,
                    )
                    .join("")}
                </div>`}
          </div>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn" id="btn-cancel-remotes">Close</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  document.getElementById("btn-close-remotes")?.addEventListener("click", closeRemotesDialog);
  document.getElementById("btn-cancel-remotes")?.addEventListener("click", closeRemotesDialog);

  document.getElementById("btn-add-remote")?.addEventListener("click", async () => {
    const values = await showInputDialog({
      title: "Add Remote",
      primaryLabel: "Add",
      fields: [
        { key: "name", label: "Name", value: "origin" },
        { key: "url", label: "URL", placeholder: "https://… or git@…" },
      ],
    });
    if (values) vscode.postMessage({ type: "add-remote", name: values.name, url: values.url });
  });

  document.querySelectorAll<HTMLButtonElement>(".remote-rename-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const oldName = btn.dataset.remoteName || "";
      if (!oldName) return;
      const values = await showInputDialog({
        title: "Rename Remote",
        primaryLabel: "Rename",
        fields: [{ key: "name", label: "New Name", value: oldName }],
      });
      if (values && values.name !== oldName) vscode.postMessage({ type: "rename-remote", oldName, newName: values.name });
    });
  });

  document.querySelectorAll<HTMLButtonElement>(".remote-url-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const name = btn.dataset.remoteName || "";
      const remote = state.remotes.find((item) => item.name === name);
      if (!remote) return;
      const values = await showInputDialog({
        title: `Change URL for ${name}`,
        primaryLabel: "Save",
        fields: [{ key: "url", label: "Remote URL", value: remote.fetchUrl }],
      });
      if (values && values.url !== remote.fetchUrl) vscode.postMessage({ type: "set-remote-url", name, url: values.url });
    });
  });

  document.querySelectorAll<HTMLButtonElement>(".remote-remove-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const name = btn.dataset.remoteName || "";
      if (!name) return;
      const confirmed = await showDangerConfirmDialog({
        title: "Remove remote?",
        primaryLabel: "Remove",
        message: "This removes the configured remote",
        ref: name,
        secondary: "Local branches and commits are not deleted.",
      });
      if (!confirmed) return;
      vscode.postMessage({ type: "remove-remote", name });
    });
  });
}

// ── Feature 13: Branch Tracking Progress ──

/**
 * GitIncomingOutgoingUi: incoming (blue) and outgoing (green) counters right
 * after the branch name, shrunk to "99+".
 */
function renderTrackingProgress(branch: BranchInfo): string {
  if (!branch.upstream) return "";
  const incoming = branch.behind || 0;
  const outgoing = branch.ahead || 0;
  if (incoming === 0 && outgoing === 0) return "";
  const shrink = (count: number) => (count > 99 ? "99+" : String(count));
  return `<span class="branch-inout">${
    incoming ? `<span class="inout-incoming"><span class="codicon codicon-call-incoming" aria-hidden="true"></span>${shrink(incoming)}</span>` : ""
  }${
    outgoing ? `<span class="inout-outgoing"><span class="codicon codicon-call-outgoing" aria-hidden="true"></span>${shrink(outgoing)}</span>` : ""
  }</span>`;
}

/** GitInOutCountersInProject.calcTooltip (single repository). */
function getTrackingTooltip(branch: BranchInfo): string {
  if (!branch.upstream) return "";
  const incoming = branch.behind || 0;
  const outgoing = branch.ahead || 0;
  const commits = (count: number) => (count === 1 ? "commit" : "commits");
  if (incoming && outgoing) return `${incoming} incoming and ${outgoing} outgoing commits`;
  if (incoming) return `${incoming} incoming ${commits(incoming)}`;
  if (outgoing) return `${outgoing} outgoing ${commits(outgoing)}`;
  return "";
}

// ── GPG Config Info Dialog ──

function showGpgConfigInfo(signCommits: boolean, signingKey: string): void {
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal-dialog" style="width:400px">
      <div class="modal-header">
        <span>GPG Signing Configuration</span>
        <button class="modal-close" id="btn-close-gpg">×</button>
      </div>
      <div class="modal-body">
        <div class="dialog-stack">
          <label class="dialog-checkbox">
            <input type="checkbox" id="gpg-sign-commits" ${signCommits ? "checked" : ""}> Sign commits by default
          </label>
          <div>
            <label class="dialog-label" for="gpg-signing-key">Signing Key</label>
            <input type="text" id="gpg-signing-key" class="dialog-input" value="${escapeHtml(signingKey)}" placeholder="GPG key ID">
            <div class="dialog-hint">Long-form GPG key ID used to sign commits and tags.</div>
          </div>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-primary" id="btn-save-gpg">Save</button>
        <button class="btn" id="btn-cancel-gpg">Close</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  document.getElementById("btn-save-gpg")?.addEventListener("click", () => {
    const enabled = (
      document.getElementById("gpg-sign-commits") as HTMLInputElement
    )?.checked;
    const key = (
      document.getElementById("gpg-signing-key") as HTMLInputElement
    )?.value || "";
    vscode.postMessage({ type: "set-gpg-sign-commits", enabled });
    vscode.postMessage({ type: "set-gpg-signing-key", key });
    overlay.remove();
  });
  document
    .getElementById("btn-cancel-gpg")
    ?.addEventListener("click", () => overlay.remove());
  document
    .getElementById("btn-close-gpg")
    ?.addEventListener("click", () => overlay.remove());
}

// Preserve form drafts when background repository refreshes update a manager.
function preserveManagerDraft(id: string): () => void {
  const previous = document.getElementById(id);
  const inputs = previous
    ? Array.from(previous.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select"))
        .map((input) => ({ id: input.id, value: input.value }))
    : [];
  return () => {
    const next = document.getElementById(id);
    for (const input of inputs) {
      const target = next?.querySelector<HTMLInputElement | HTMLSelectElement>(`#${CSS.escape(input.id)}`);
      if (target) target.value = input.value;
    }
  };
}

// ── Submodules Info Dialog ──

function showSubmodulesInfo(
  submodules: { path: string; hash: string; name: string }[],
): void {
  const restoreDraft = preserveManagerDraft("submodules-dialog");
  document.getElementById("submodules-dialog")?.remove();
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "submodules-dialog";
  overlay.innerHTML = `
    <div class="modal-dialog" style="width:500px;max-height:400px">
      <div class="modal-header">
        <span>Submodules (${submodules.length})</span>
        <button class="modal-close" id="btn-close-submodules">×</button>
      </div>
      <div class="modal-body">
        <div class="dialog-stack">
          <div>
            <div class="dialog-section-title"><span>Add Submodule</span></div>
            <div class="dialog-cols">
              <div class="dialog-col"><label class="dialog-label" for="submodule-url">Repository URL</label><input class="dialog-input" id="submodule-url" placeholder="https://… or git@…"></div>
              <div class="dialog-col"><label class="dialog-label" for="submodule-path">Path (optional)</label><input class="dialog-input" id="submodule-path" placeholder="vendor/module"></div>
            </div>
            <button class="btn" id="btn-add-submodule" style="margin-top:8px">Add Submodule</button>
          </div>
          <div>
            <div class="dialog-section-title">
              <span>Submodules</span>
              <span class="accent-count">${submodules.length}</span>
            </div>
            ${
              submodules.length === 0
                ? '<div class="empty-state" style="padding:14px;border:1px solid var(--ig-border-soft);border-radius:4px">No submodules found</div>'
                : `<div class="dialog-list">
                    ${submodules
                      .map(
                        (s) => `
                      <div class="dialog-list-row">
                        <span class="dialog-list-text">${escapeHtml(s.name)}</span>
                        <span class="dialog-list-hash">${s.hash.substring(0, 8)}</span>
                      </div>
                    `,
                      )
                      .join("")}
                  </div>`
            }
          </div>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-primary" id="btn-update-submodules">Update All</button>
        <button class="btn" id="btn-sync-submodules">Sync</button>
        <button class="btn" id="btn-close-submodules2">Close</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  restoreDraft();

  document
    .getElementById("btn-add-submodule")
    ?.addEventListener("click", () => {
      const url = (document.getElementById("submodule-url") as HTMLInputElement)?.value.trim();
      const path = (document.getElementById("submodule-path") as HTMLInputElement)?.value.trim();
      if (!url) {
        (document.getElementById("submodule-url") as HTMLInputElement)?.focus();
        return;
      }
      vscode.postMessage({ type: "submodule-add", url, path: path || undefined });
      overlay.remove();
    });
  document
    .getElementById("btn-update-submodules")
    ?.addEventListener("click", () => {
      vscode.postMessage({ type: "submodule-update", init: true });
      overlay.remove();
    });
  document
    .getElementById("btn-sync-submodules")
    ?.addEventListener("click", () => {
      vscode.postMessage({ type: "submodule-sync" });
      overlay.remove();
    });
  document
    .getElementById("btn-close-submodules")
    ?.addEventListener("click", () => overlay.remove());
  document
    .getElementById("btn-close-submodules2")
    ?.addEventListener("click", () => overlay.remove());
}

// ── Worktrees Info Dialog ──

function showWorktreesInfo(
  worktrees: WorktreeInfo[],
): void {
  const restoreDraft = preserveManagerDraft("worktrees-dialog");
  document.getElementById("worktrees-dialog")?.remove();
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "worktrees-dialog";
  overlay.innerHTML = `
    <div class="modal-dialog" style="width:500px;max-height:400px">
      <div class="modal-header">
        <span>Worktrees (${worktrees.length})</span>
        <button class="modal-close" id="btn-close-wt">×</button>
      </div>
      <div class="modal-body">
        <div class="dialog-stack">
          <div>
            <div class="dialog-section-title"><span>Add Worktree</span></div>
            <div class="dialog-cols">
              <div class="dialog-col"><label class="dialog-label" for="worktree-path">Directory</label><input class="dialog-input" id="worktree-path" placeholder="/path/to/worktree"></div>
              <div class="dialog-col"><label class="dialog-label" for="worktree-branch">Branch</label><select class="dialog-input" id="worktree-branch">${state.branches.filter((branch) => !branch.remote).map((branch) => `<option value="${escapeHtml(branch.name)}">${escapeHtml(branch.name)}</option>`).join("")}</select></div>
            </div>
            <button class="btn" id="btn-add-worktree" style="margin-top:8px">Add Worktree</button>
          </div>
          <div>
            <div class="dialog-section-title">
              <span>Worktrees</span>
              <span class="accent-count">${worktrees.length}</span>
            </div>
            <div class="dialog-list">
              ${worktrees
                .map(
                  (wt) => {
                    const branchLabel = wt.isMain
                      ? "(main worktree)"
                      : wt.branch || (wt.detached ? "(detached)" : "(unknown)");
                    const meta = [
                      wt.locked ? `locked${wt.lockedReason ? `: ${wt.lockedReason}` : ""}` : "",
                      wt.prunable
                        ? `prunable${wt.prunableReason ? `: ${wt.prunableReason}` : ""}`
                        : "",
                    ]
                      .filter(Boolean)
                      .join(" | ");
                    const removeDisabled = wt.isMain || wt.locked;
                    const removeTitle = wt.isMain
                      ? "Main worktree cannot be removed here"
                      : wt.locked
                        ? `Locked worktree${wt.lockedReason ? `: ${wt.lockedReason}` : ""}`
                        : "Remove";
                    return `
                <div class="dialog-list-row" style="height:auto;padding:8px 12px;align-items:flex-start">
                  <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:2px">
                    <div style="font-weight:600;color:var(--ig-fg)">${escapeHtml(branchLabel)}</div>
                    <div style="font-size:11px;color:var(--ig-fg-muted);font-family:var(--ig-font-mono);overflow:hidden;text-overflow:ellipsis">${escapeHtml(wt.path)}</div>
                    ${meta ? `<div style="font-size:11px;color:var(--ig-fg-muted)">${escapeHtml(meta)}</div>` : ""}
                  </div>
                  <button class="btn btn-remove-wt" data-path="${escapeHtml(wt.path)}" title="${escapeHtml(removeTitle)}" style="padding:2px 8px;flex-shrink:0" ${removeDisabled ? "disabled" : ""}>×</button>
                </div>
              `;
                  },
                )
                .join("")}
            </div>
          </div>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn" id="btn-close-wt2">Close</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  restoreDraft();

  document.getElementById("btn-add-worktree")?.addEventListener("click", () => {
    const wtPath = (document.getElementById("worktree-path") as HTMLInputElement)?.value.trim();
    const branch = (document.getElementById("worktree-branch") as HTMLSelectElement)?.value;
    if (!wtPath) {
      (document.getElementById("worktree-path") as HTMLInputElement)?.focus();
      return;
    }
    if (!branch) return;
    vscode.postMessage({ type: "worktree-add", path: wtPath, branch });
  });

  overlay.querySelectorAll(".btn-remove-wt").forEach((btn) => {
    btn.addEventListener("click", () => {
      const wtPath = (btn as HTMLElement).dataset.path!;
      // Backend `worktree-remove` already shows a modal confirm
      vscode.postMessage({ type: "worktree-remove", path: wtPath });
      overlay.remove();
    });
  });
  document
    .getElementById("btn-close-wt")
    ?.addEventListener("click", () => overlay.remove());
  document
    .getElementById("btn-close-wt2")
    ?.addEventListener("click", () => overlay.remove());
}

// ── Bisect Output Panel ──

function showBisectOutput(output: string): void {
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal-dialog" style="width:500px">
      <div class="modal-header">
        <span>Bisect Output</span>
        <button class="modal-close" id="btn-close-bisect">×</button>
      </div>
      <div class="modal-body">
        <pre class="dialog-pre">${escapeHtml(output)}</pre>
      </div>
      <div class="modal-footer">
        <button class="btn btn-primary" id="btn-bisect-good">Good</button>
        <button class="btn" id="btn-bisect-bad" style="background:var(--vscode-errorForeground);color:#fff">Bad</button>
        <button class="btn" id="btn-bisect-reset">End Bisect</button>
        <button class="btn" id="btn-close-bisect2">Close</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  document.getElementById("btn-bisect-good")?.addEventListener("click", () => {
    vscode.postMessage({ type: "bisect-good" });
    overlay.remove();
  });
  document.getElementById("btn-bisect-bad")?.addEventListener("click", () => {
    vscode.postMessage({ type: "bisect-bad" });
    overlay.remove();
  });
  document.getElementById("btn-bisect-reset")?.addEventListener("click", () => {
    vscode.postMessage({ type: "bisect-reset" });
    overlay.remove();
  });
  document
    .getElementById("btn-close-bisect")
    ?.addEventListener("click", () => overlay.remove());
  document
    .getElementById("btn-close-bisect2")
    ?.addEventListener("click", () => overlay.remove());
}

// ── Saved Filters ──

function renderSavedFilters(
  filters: { name: string; filter: LogFilter }[],
): void {
  const container = document.getElementById("saved-filters-list");
  if (!container) return;
  container.innerHTML = filters
    .map(
      (f) => `
    <div class="saved-filter-item" style="display:flex;justify-content:space-between;align-items:center;padding:2px 4px">
      <span class="saved-filter-name" data-filter="${escapeHtml(encodeURIComponent(JSON.stringify(f.filter)))}" role="button" tabindex="0">${escapeHtml(f.name)}</span>
      <button class="btn-delete-filter" data-name="${escapeHtml(f.name)}" aria-label="Delete saved filter ${escapeHtml(f.name)}" style="opacity:0.5;cursor:pointer;border:none;background:none;color:inherit">×</button>
    </div>
  `,
    )
    .join("");

  container.querySelectorAll(".saved-filter-name").forEach((el) => {
    el.addEventListener("click", () => {
      const encoded = (el as HTMLElement).dataset.filter || "";
      const filterData = JSON.parse(decodeURIComponent(encoded || "%7B%7D"));
      state.filter = normalizeLogFilter({ ...state.filter, ...filterData });
      vscode.postMessage({ type: "fetch-log", filter: state.filter });
      render();
    });
    el.addEventListener("keydown", (rawEvent) => {
      const event = rawEvent as KeyboardEvent;
      if (event.key !== "Enter" && event.key !== " ") return;
      (el as HTMLElement).click();
      event.preventDefault();
    });
  });
  container.querySelectorAll(".btn-delete-filter").forEach((el) => {
    el.addEventListener("click", () => {
      const name = (el as HTMLElement).dataset.name!;
      vscode.postMessage({ type: "delete-saved-filter", name });
    });
  });
}

// ── Cherry-Pick Highlight ──

function showCherryBranchPicker(branchNames: string[]): void {
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal-dialog" style="width:360px">
      <div class="modal-header">
        <span>Highlight Cherry-Picked Commits</span>
        <button class="modal-close" id="btn-close-cherry-picker">×</button>
      </div>
      <div class="modal-body">
        <div class="dialog-stack">
          <div>
            <label class="dialog-label" for="cherry-branch-select">Compare current branch against</label>
            <select id="cherry-branch-select" class="dialog-input">
              ${branchNames.map((b) => `<option value="${escapeHtml(b)}">${escapeHtml(b)}</option>`).join("")}
            </select>
            <div class="dialog-hint">Commits already cherry-picked from the selected branch will be highlighted in the log.</div>
          </div>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-primary" id="btn-apply-cherry">Highlight</button>
        <button class="btn" id="btn-cancel-cherry">Cancel</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  document.getElementById("btn-close-cherry-picker")?.addEventListener("click", close);
  document.getElementById("btn-cancel-cherry")?.addEventListener("click", close);
  document.getElementById("btn-apply-cherry")?.addEventListener("click", () => {
    const branch = (document.getElementById("cherry-branch-select") as HTMLSelectElement).value;
    state.cherryHighlightEnabled = true;
    state.cherryHighlightBranch = branch;
    vscode.postMessage({ type: "fetch-cherry-picked", compareBranch: branch });
    close();
    render(); // re-render toolbar to show active state
  });
}

// ── IntelliJ Git dialogs (GitTagDialog, GitResetDialog, GitNewBranchDialog,
//    GitMergeDialog, GitPullDialog, GitRebaseDialog) ──

/**
 * Initial focus of a DialogWrapper's preferred component. Runs after the
 * global modal handler, which focuses the first focusable control.
 */
function ijFocus(element: HTMLElement | null, select = false): void {
  setTimeout(() => {
    element?.focus();
    if (select && element instanceof HTMLInputElement) element.select();
  }, 0);
}

type IjDialog = {
  overlay: HTMLElement;
  ok: HTMLButtonElement;
  close: () => void;
  /** DialogWrapper validation text under the form; empty clears it. */
  setError: (message: string) => void;
};

/** A DialogWrapper: title, center panel, [OK] [Cancel], Enter = OK, Esc = Cancel. */
function openIjDialog(options: {
  id: string;
  title: string;
  width?: number;
  body: string;
  okLabel: string;
  /** Extra south-panel component, e.g. GitMergeDialog's "Modify options" link. */
  footerExtra?: string;
  /** Return false to keep the dialog open (validation failed). */
  onOk: () => boolean | void;
}): IjDialog {
  removeContextMenu();
  document.getElementById(options.id)?.remove();
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = options.id;
  overlay.innerHTML = `
    <div class="modal-dialog ij-dialog" style="width:${options.width ?? 460}px;max-width:calc(100vw - 24px)" role="dialog" aria-modal="true" aria-labelledby="${options.id}-title">
      <div class="modal-header"><span id="${options.id}-title">${escapeHtml(options.title)}</span><button class="modal-close" data-ij-close aria-label="Close">×</button></div>
      <div class="modal-body">${options.body}<div class="ij-validation" data-ij-validation role="alert"></div></div>
      <div class="modal-footer">${options.footerExtra ?? ""}<span class="ij-footer-spacer"></span><button class="btn btn-primary" data-ij-ok>${escapeHtml(options.okLabel)}</button><button class="btn" data-ij-close>Cancel</button></div>
    </div>`;
  document.body.appendChild(overlay);
  const ok = overlay.querySelector<HTMLButtonElement>("[data-ij-ok]")!;
  const validation = overlay.querySelector<HTMLElement>("[data-ij-validation]")!;
  const close = () => overlay.remove();
  overlay.querySelectorAll("[data-ij-close]").forEach((button) => button.addEventListener("click", close));
  overlay.addEventListener("keydown", (event) => {
    const target = event.target as HTMLElement;
    if (event.key === "Escape") {
      if (overlay.querySelector(".ij-options-popup")) {
        overlay.querySelector(".ij-options-popup")?.remove();
      } else {
        close();
      }
      event.stopPropagation();
    } else if (
      event.key === "Enter" &&
      !(target instanceof HTMLTextAreaElement && !(event.metaKey || event.ctrlKey)) &&
      !(target instanceof HTMLButtonElement) &&
      !target.closest(".ij-options-popup")
    ) {
      event.preventDefault();
      ok.click();
    }
  });
  ok.addEventListener("click", () => {
    if (ok.disabled) return;
    if (options.onOk() !== false) close();
  });
  return {
    overlay,
    ok,
    close,
    setError: (message: string) => {
      validation.textContent = message;
    },
  };
}

/** A <datalist> for ComboBoxWithAutoCompletion-like reference fields. */
function ijDatalist(id: string, values: string[]): string {
  return `<datalist id="${id}">${[...new Set(values)].map((value) => `<option value="${escapeHtml(value)}"></option>`).join("")}</datalist>`;
}

type IjOption = { flag: string; description: string };

/**
 * GitOptionsPanel + GitOptionsPopupBuilder: selected flags as removable
 * chips and a "Modify options" link listing every option; options that are
 * incompatible with the selection are disabled.
 */
function setupIjOptions(
  dialog: IjDialog,
  config: {
    popupTitle: string;
    options: IjOption[];
    selected: Set<string>;
    isEnabled: (flag: string) => boolean;
    /** Flags shown as chips (GitRebaseDialog hides --onto and the branch switch). */
    isChip?: (flag: string) => boolean;
    onChange: () => void;
  },
): void {
  const chips = dialog.overlay.querySelector<HTMLElement>("[data-ij-options]");
  const link = dialog.overlay.querySelector<HTMLButtonElement>("[data-ij-modify]");
  const renderChips = () => {
    if (!chips) return;
    const shown = config.options.filter((option) => config.selected.has(option.flag) && (config.isChip?.(option.flag) ?? true));
    chips.hidden = shown.length === 0;
    chips.innerHTML = shown
      .map((option) => `<span class="ij-option-chip" title="${escapeHtml(option.description)}">${escapeHtml(option.flag)}<button type="button" class="ij-option-remove" data-flag="${escapeHtml(option.flag)}" aria-label="Remove ${escapeHtml(option.flag)}"><span class="codicon codicon-close"></span></button></span>`)
      .join("");
    chips.querySelectorAll<HTMLButtonElement>(".ij-option-remove").forEach((button) => {
      button.addEventListener("click", () => {
        config.selected.delete(button.dataset.flag!);
        renderChips();
        config.onChange();
      });
    });
  };
  const closePopup = () => dialog.overlay.querySelector(".ij-options-popup")?.remove();
  link?.addEventListener("click", (event) => {
    event.stopPropagation();
    if (dialog.overlay.querySelector(".ij-options-popup")) {
      closePopup();
      return;
    }
    const popup = document.createElement("div");
    popup.className = "ij-options-popup";
    popup.setAttribute("role", "menu");
    popup.innerHTML = `
      <div class="ij-options-popup-title">${escapeHtml(config.popupTitle)}</div>
      ${config.options
        .map((option) => {
          const checked = config.selected.has(option.flag);
          const enabled = checked || config.isEnabled(option.flag);
          return `<button type="button" class="ij-options-item${checked ? " checked" : ""}" role="menuitemcheckbox" aria-checked="${checked}" data-flag="${escapeHtml(option.flag)}" ${enabled ? "" : "disabled"}>
            <span class="codicon ${checked ? "codicon-check" : "codicon-blank"}"></span>
            <span class="ij-options-flag">${escapeHtml(option.flag)}</span>
            <span class="ij-options-description">${escapeHtml(option.description)}</span>
          </button>`;
        })
        .join("")}`;
    dialog.overlay.querySelector(".modal-dialog")!.appendChild(popup);
    const linkRect = link.getBoundingClientRect();
    const dialogRect = dialog.overlay.querySelector(".modal-dialog")!.getBoundingClientRect();
    // GitOptionsPopupBuilder shows the list under the link.
    popup.style.left = `${Math.max(0, linkRect.left - dialogRect.left)}px`;
    popup.style.top = `${linkRect.bottom - dialogRect.top + 4}px`;
    popup.querySelectorAll<HTMLButtonElement>(".ij-options-item").forEach((item) => {
      item.addEventListener("click", () => {
        const flag = item.dataset.flag!;
        if (config.selected.has(flag)) config.selected.delete(flag);
        else config.selected.add(flag);
        closePopup();
        renderChips();
        config.onChange();
      });
      item.addEventListener("keydown", (keyEvent) => {
        const items = [...popup.querySelectorAll<HTMLButtonElement>(".ij-options-item:not([disabled])")];
        const index = items.indexOf(item);
        if (keyEvent.key === "ArrowDown" || keyEvent.key === "ArrowUp") {
          keyEvent.preventDefault();
          items[(index + (keyEvent.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
        }
      });
    });
    popup.querySelector<HTMLButtonElement>(".ij-options-item:not([disabled])")?.focus();
  });
  dialog.overlay.addEventListener("mousedown", (event) => {
    if (!(event.target as HTMLElement).closest(".ij-options-popup, [data-ij-modify]")) closePopup();
  });
  renderChips();
}

const IJ_MODIFY_OPTIONS_LINK = `<button type="button" class="ij-dropdown-link" data-ij-modify aria-haspopup="menu">Modify options<span class="codicon codicon-chevron-down"></span></button>`;

let revisionValidationSequence = 0;
const revisionValidations = new Map<number, (result: { ok: boolean; text: string }) => void>();

/** GitReferenceValidator: the "Validate" button next to a commit field. */
function bindRevisionValidate(dialog: IjDialog, inputSelector: string, buttonSelector: string, hintSelector: string): void {
  const input = dialog.overlay.querySelector<HTMLInputElement>(inputSelector)!;
  const button = dialog.overlay.querySelector<HTMLButtonElement>(buttonSelector)!;
  const hint = dialog.overlay.querySelector<HTMLElement>(hintSelector)!;
  input.addEventListener("input", () => {
    hint.textContent = "";
    hint.classList.remove("error");
  });
  button.addEventListener("click", () => {
    const requestId = ++revisionValidationSequence;
    revisionValidations.set(requestId, (result) => {
      hint.textContent = result.text;
      hint.classList.toggle("error", !result.ok);
    });
    vscode.postMessage({ type: "validate-revision", requestId, revision: input.value.trim() || "HEAD" });
  });
}

function handleRevisionValidated(requestId: number, ok: boolean, text: string): void {
  const callback = revisionValidations.get(requestId);
  revisionValidations.delete(requestId);
  callback?.({ ok, text });
}

function currentBranchLabel(): string {
  return state.currentBranch && state.currentBranch !== "HEAD" ? state.currentBranch : "";
}

/** GitTagDialog (Git | New Tag…). */
function showNewTagDialog(): void {
  const current = currentBranchLabel();
  const dialog = openIjDialog({
    id: "ij-tag-dialog",
    title: "Tag",
    width: 480,
    okLabel: "Create Tag",
    body: `
      <div class="ij-form">
        <span class="ij-form-label">Current branch:</span><span class="ij-form-value">${escapeHtml(current || "HEAD")}</span>
        <label class="ij-form-label" for="ij-tag-name">Tag name:</label>
        <div class="ij-form-field"><input class="ij-input" id="ij-tag-name" title="Enter the new tag name here." autocomplete="off"><label class="dialog-checkbox" title="Force creation of the tag even if another tag with such name already exists."><input type="checkbox" id="ij-tag-force"> Force</label></div>
        <label class="ij-form-label" for="ij-tag-commit">Commit:</label>
        <div class="ij-form-stack"><div class="ij-form-field"><input class="ij-input" id="ij-tag-commit" title="Enter name of commit or object to tag or leave blank to use HEAD." autocomplete="off" list="ij-tag-refs"><button type="button" class="btn" id="ij-tag-validate" title="Click this button to validate the commit to be tagged">Validate</button></div><div class="ij-hint" id="ij-tag-commit-hint"></div></div>
        <label class="ij-form-label ij-form-top" for="ij-tag-message">Message:</label>
        <textarea class="ij-input" id="ij-tag-message" rows="5" title="If the message is not empty, an annotated tag is created."></textarea>
      </div>
      ${ijDatalist("ij-tag-refs", [...state.branches.map((branch) => branch.name), ...state.tags.map((tag) => tag.name)])}`,
    onOk: () => {
      const name = dialog.overlay.querySelector<HTMLInputElement>("#ij-tag-name")!.value.trim();
      const force = dialog.overlay.querySelector<HTMLInputElement>("#ij-tag-force")!.checked;
      if (!name) {
        dialog.setError("Enter the new tag name");
        return false;
      }
      if (!force && state.tags.some((tag) => tag.name === name)) {
        dialog.setError("The tag with the same name exists.");
        return false;
      }
      vscode.postMessage({
        type: "create-tag-with-options",
        name,
        force,
        commit: dialog.overlay.querySelector<HTMLInputElement>("#ij-tag-commit")!.value.trim() || undefined,
        message: dialog.overlay.querySelector<HTMLTextAreaElement>("#ij-tag-message")!.value || undefined,
      });
    },
  });
  const nameInput = dialog.overlay.querySelector<HTMLInputElement>("#ij-tag-name")!;
  const update = () => {
    dialog.setError("");
    dialog.ok.disabled = !nameInput.value.trim();
  };
  nameInput.addEventListener("input", update);
  dialog.overlay.querySelector("#ij-tag-force")?.addEventListener("change", update);
  bindRevisionValidate(dialog, "#ij-tag-commit", "#ij-tag-validate", "#ij-tag-commit-hint");
  update();
  ijFocus(nameInput);
}

/** GitResetDialog (Git | Reset HEAD…). */
function showResetHeadDialog(): void {
  const dialog = openIjDialog({
    id: "ij-reset-head-dialog",
    title: "Reset Head",
    width: 460,
    okLabel: "Reset",
    body: `
      <div class="ij-form">
        <span class="ij-form-label">Current branch:</span><span class="ij-form-value">${escapeHtml(currentBranchLabel() || "HEAD")}</span>
        <label class="ij-form-label" for="ij-reset-type">Reset type:</label>
        <div class="ij-form-field"><select class="ij-input ij-select" id="ij-reset-type" title="The reset type (see also git reset man page): Mixed resets index but not working tree; Soft leaves index and working tree, just moves head pointer; Hard resets index and working tree. Changes in the working tree will be lost">
          <option value="mixed">Mixed</option>
          <option value="soft">Soft</option>
          <option value="hard">Hard</option>
        </select></div>
        <label class="ij-form-label" for="ij-reset-commit">To commit:</label>
        <div class="ij-form-stack"><div class="ij-form-field"><input class="ij-input" id="ij-reset-commit" value="HEAD" autocomplete="off" list="ij-reset-refs"><button type="button" class="btn" id="ij-reset-validate">Validate</button></div><div class="ij-hint" id="ij-reset-commit-hint"></div></div>
      </div>
      ${ijDatalist("ij-reset-refs", ["HEAD", "HEAD~1", ...state.branches.map((branch) => branch.name), ...state.tags.map((tag) => tag.name)])}`,
    onOk: () => {
      const revision = dialog.overlay.querySelector<HTMLInputElement>("#ij-reset-commit")!.value.trim() || "HEAD";
      const mode = dialog.overlay.querySelector<HTMLSelectElement>("#ij-reset-type")!.value as "mixed" | "soft" | "hard";
      vscode.postMessage({ type: "reset-head-with-mode", revision, mode });
    },
  });
  bindRevisionValidate(dialog, "#ij-reset-commit", "#ij-reset-validate", "#ij-reset-commit-hint");
  ijFocus(dialog.overlay.querySelector<HTMLSelectElement>("#ij-reset-type"));
}

/** GitRefNameValidator.cleanUpBranchNameOnTyping: illegal characters become "_". */
function cleanUpBranchName(name: string): string {
  return name.replace(/[\s~^:?*[\\\x00-\x1f\x7f]+/g, "_").replace(/\.{2,}/g, "_").replace(/@\{/g, "_");
}

/** GitRefNameValidator, the subset Git's check-ref-format would reject. */
function isValidBranchName(name: string): boolean {
  return (
    !!name &&
    !/^[-/.]|[/.]$|\/\/|\.\.|@\{|\/\.|\.lock$/.test(name) &&
    !/[\s~^:?*[\\\x00-\x1f\x7f]/.test(name) &&
    name !== "@"
  );
}

/**
 * GitNewBranchDialog: "Branch name:", "Checkout branch", "Overwrite existing
 * branch" (enabled only on a name clash) and "Set tracking branch" for a
 * remote start point.
 */
function showNewBranchDialog(from?: string): void {
  const isHash = !!from && /^[0-9a-f]{7,64}$/i.test(from) && !state.branches.some((branch) => branch.name === from);
  const fromBranch = from ? state.branches.find((branch) => branch.name === from) : undefined;
  const remoteFrom = !!fromBranch?.remote;
  const title = !from
    ? "Create New Branch"
    : `Create Branch from ${isHash ? from.substring(0, 8) : from}`;
  // GitBranchActionsUtil.calculateNewBranchInitialName
  const initialName = !from
    ? currentBranchLabel()
    : isHash
      ? (state.branches.find((branch) => !branch.remote && branch.lastCommitHash && from.startsWith(branch.lastCommitHash))?.name ?? "")
      : remoteFrom && from.includes("/")
        ? from.slice(from.indexOf("/") + 1)
        : from;
  const localNames = new Set(state.branches.filter((branch) => !branch.remote).map((branch) => branch.name));
  const dialog = openIjDialog({
    id: "ij-new-branch-dialog",
    title,
    width: 440,
    okLabel: "Create",
    body: `
      <div class="ij-form">
        <label class="ij-form-label" for="ij-branch-name">Branch name:</label>
        <input class="ij-input" id="ij-branch-name" value="${escapeHtml(initialName)}" autocomplete="off" spellcheck="false">
        <span></span>
        <div class="ij-checkbox-row">
          <label class="dialog-checkbox"><input type="checkbox" id="ij-branch-checkout" checked> Checkout branch</label>
          <label class="dialog-checkbox"><input type="checkbox" id="ij-branch-overwrite"> Overwrite existing branch</label>
          ${remoteFrom ? '<label class="dialog-checkbox"><input type="checkbox" id="ij-branch-track" checked> Set tracking branch</label>' : ""}
        </div>
      </div>`,
    onOk: () => {
      const name = nameInput.value.trim();
      const error = validate(name);
      if (error) {
        dialog.setError(error);
        return false;
      }
      const track = dialog.overlay.querySelector<HTMLInputElement>("#ij-branch-track")?.checked ?? false;
      vscode.postMessage({
        type: "create-branch-with-options",
        name,
        // Dashboard and log actions start from "<ref>^0": no implicit tracking.
        from: from ? (remoteFrom && track ? from : isHash ? from : `${from}^0`) : undefined,
        checkout: dialog.overlay.querySelector<HTMLInputElement>("#ij-branch-checkout")!.checked,
        overwrite: overwrite.checked && !overwrite.disabled,
        track,
      });
    },
  });
  const nameInput = dialog.overlay.querySelector<HTMLInputElement>("#ij-branch-name")!;
  const overwrite = dialog.overlay.querySelector<HTMLInputElement>("#ij-branch-overwrite")!;
  const validate = (name: string): string => {
    if (!name) return "Specify name for the new branch";
    if (name === "HEAD") return "HEAD is a reserved keyword";
    if (!isValidBranchName(name)) return `Branch name ${name} is not valid`;
    if (localNames.has(name) && !overwrite.checked) return "Change the name or overwrite existing branch";
    return "";
  };
  const update = () => {
    const clash = localNames.has(nameInput.value.trim());
    overwrite.disabled = !clash;
    overwrite.closest("label")?.classList.toggle("disabled", !clash);
    const error = validate(nameInput.value.trim());
    dialog.setError(nameInput.value.trim() ? error : "");
    dialog.ok.disabled = !!error;
  };
  nameInput.addEventListener("input", () => {
    const caret = nameInput.selectionStart ?? nameInput.value.length;
    const cleaned = cleanUpBranchName(nameInput.value);
    if (cleaned !== nameInput.value) {
      const before = cleanUpBranchName(nameInput.value.slice(0, caret)).length;
      nameInput.value = cleaned;
      nameInput.setSelectionRange(before, before);
    }
    update();
  });
  overwrite.addEventListener("change", update);
  update();
  ijFocus(nameInput, true);
}

/** GitMergeOption with GitMergeOption.isOptionSuitable. */
const MERGE_OPTIONS: IjOption[] = [
  { flag: "--no-ff", description: "Create a merge commit even if it can be fast-forwarded" },
  { flag: "--ff-only", description: "Merge only if it can be fast-forwarded" },
  { flag: "--squash", description: "Create a single commit for all merged changes" },
  { flag: "-m", description: "Specify a message for the merge commit" },
  { flag: "--no-commit", description: "Do not commit the merge result" },
  { flag: "--no-verify", description: "Bypass the pre-merge and commit message hooks" },
  { flag: "--allow-unrelated-histories", description: "Allow merging histories that do not share a common ancestor." },
];
const MERGE_INCOMPATIBLE: Record<string, string[]> = {
  "--no-ff": ["--ff-only", "--squash"],
  "--ff-only": ["--no-ff", "--squash", "-m"],
  "--squash": ["--no-ff", "--ff-only", "-m"],
  "-m": ["--ff-only", "--squash", "--no-commit"],
  "--no-commit": ["-m"],
};

function isOptionCompatible(selected: Set<string>, flag: string, table: Record<string, string[]>): boolean {
  return [...selected].every((chosen) => !(table[chosen] ?? []).includes(flag) && !(table[flag] ?? []).includes(chosen));
}

/** GitMergeDialog: "git merge <branch>" with Modify options and an optional commit message. */
function showMergeDialog(defaultBranch?: string): void {
  const current = currentBranchLabel();
  const branches = state.branches.filter((branch) => branch.name !== current).map((branch) => branch.name);
  const selected = new Set<string>();
  const dialog = openIjDialog({
    id: "ij-merge-dialog",
    title: current ? `Merge into ${current}` : "Merge Changes",
    width: 520,
    okLabel: "Merge",
    footerExtra: IJ_MODIFY_OPTIONS_LINK,
    body: `
      <div class="ij-cmd-row">
        <span class="ij-cmd-label">git merge</span>
        <input class="ij-input ij-cmd-field" id="ij-merge-branch" placeholder="Specify branch" value="${escapeHtml(defaultBranch ?? "")}" list="ij-merge-branches" autocomplete="off" spellcheck="false">
      </div>
      <div class="ij-options" data-ij-options hidden></div>
      <div class="ij-commit-message" id="ij-merge-message-panel" hidden>
        <label class="ij-form-label" for="ij-merge-message">Commit message:</label>
        <textarea class="ij-input" id="ij-merge-message" rows="4"></textarea>
      </div>
      ${ijDatalist("ij-merge-branches", branches)}`,
    onOk: () => {
      const branch = branchInput.value.trim();
      if (!branch) {
        dialog.setError("The merge branch should be selected.");
        return false;
      }
      if (!branches.includes(branch)) {
        dialog.setError("There is no matching branch.");
        return false;
      }
      vscode.postMessage({
        type: "merge-branch-with-strategy",
        name: branch,
        strategy: selected.has("--no-ff") ? "no-ff" : selected.has("--ff-only") ? "ff-only" : selected.has("--squash") ? "squash" : "default",
        message: selected.has("-m") ? dialog.overlay.querySelector<HTMLTextAreaElement>("#ij-merge-message")!.value : undefined,
        noCommit: selected.has("--no-commit"),
        noVerify: selected.has("--no-verify"),
        allowUnrelatedHistories: selected.has("--allow-unrelated-histories"),
      });
    },
  });
  const branchInput = dialog.overlay.querySelector<HTMLInputElement>("#ij-merge-branch")!;
  branchInput.addEventListener("input", () => dialog.setError(""));
  setupIjOptions(dialog, {
    popupTitle: "Add Merge Options",
    options: MERGE_OPTIONS,
    selected,
    isEnabled: (flag) => isOptionCompatible(selected, flag, MERGE_INCOMPATIBLE),
    onChange: () => {
      const panel = dialog.overlay.querySelector<HTMLElement>("#ij-merge-message-panel")!;
      panel.hidden = !selected.has("-m");
      if (panel.hidden) dialog.overlay.querySelector<HTMLTextAreaElement>("#ij-merge-message")!.value = "";
    },
  });
  ijFocus(branchInput, true);
}

/** GitPullOption with isOptionSuitable. */
const PULL_OPTIONS: Array<IjOption & { flag: GitPullOptionFlag }> = [
  { flag: "--rebase", description: "Rebase the current branch on top of incoming changes" },
  { flag: "--ff-only", description: "Merge only if it can be fast-forwarded" },
  { flag: "--no-ff", description: "Create a merge commit even if it can be fast-forwarded" },
  { flag: "--squash", description: "Create a single commit for all pulled changes" },
  { flag: "--no-commit", description: "Merge, but do not commit the result" },
  { flag: "--no-verify", description: "Bypass the pre-merge and commit message hooks" },
];
const PULL_INCOMPATIBLE: Record<string, string[]> = {
  "--rebase": ["--ff-only", "--no-ff", "--squash", "--no-commit"],
  "--ff-only": ["--no-ff", "--squash", "--rebase"],
  "--no-ff": ["--ff-only", "--squash", "--rebase"],
  "--squash": ["--no-ff", "--ff-only", "--rebase"],
  "--no-commit": ["--rebase"],
};

/** GitPullDialog: "git pull <remote> <branch>" with Modify options. */
function showPullDialog(): void {
  const current = currentBranchLabel();
  const local = state.branches.find((branch) => !branch.remote && branch.name === current);
  const remoteNames = [...new Set([
    ...state.branches.map((branch) => branch.remote).filter((remote): remote is string => !!remote),
    ...state.remotes.map((remote) => remote.name),
  ])];
  const upstreamRemote = getUpstreamRemote(local?.upstream) ?? undefined;
  const defaultRemote = upstreamRemote && remoteNames.includes(upstreamRemote) ? upstreamRemote : remoteNames.includes("origin") ? "origin" : remoteNames[0];
  const branchesOf = (remote: string) =>
    state.branches
      .filter((branch) => branch.remote === remote && !branch.name.endsWith("/HEAD"))
      .map((branch) => branch.name.slice(remote.length + 1));
  const defaultBranch = local?.upstream && upstreamRemote === defaultRemote
    ? local.upstream.slice(upstreamRemote.length + 1)
    : defaultRemote && branchesOf(defaultRemote).includes(current) ? current : "";
  const selected = new Set<string>();
  const dialog = openIjDialog({
    id: "ij-pull-dialog",
    title: current ? `Pull to ${current}` : "Pull",
    width: 540,
    okLabel: "Pull",
    footerExtra: IJ_MODIFY_OPTIONS_LINK,
    body: `
      <div class="ij-cmd-row">
        <span class="ij-cmd-label">git pull</span>
        <select class="ij-input ij-select ij-cmd-remote" id="ij-pull-remote" aria-label="Remote">
          ${remoteNames.length ? remoteNames.map((remote) => `<option value="${escapeHtml(remote)}" ${remote === defaultRemote ? "selected" : ""}>${escapeHtml(remote)}</option>`).join("") : '<option value="">No remotes</option>'}
        </select>
        <input class="ij-input ij-cmd-field" id="ij-pull-branch" placeholder="Specify branch" value="${escapeHtml(defaultBranch)}" list="ij-pull-branches" autocomplete="off" spellcheck="false" aria-label="Branch">
      </div>
      <div class="ij-options" data-ij-options hidden></div>
      <datalist id="ij-pull-branches"></datalist>`,
    onOk: () => {
      const remote = remoteSelect.value;
      const branch = branchInput.value.trim();
      if (!remote) {
        dialog.setError("Select the remote to pull from");
        return false;
      }
      if (!branch) {
        dialog.setError("The branch to pull from should be selected.");
        return false;
      }
      if (!branchesOf(remote).includes(branch)) {
        dialog.setError("There is no matching branch.");
        return false;
      }
      vscode.postMessage({
        type: "pull-with-options",
        remote,
        branch,
        options: PULL_OPTIONS.map((option) => option.flag).filter((flag) => selected.has(flag)),
      });
    },
  });
  const remoteSelect = dialog.overlay.querySelector<HTMLSelectElement>("#ij-pull-remote")!;
  const branchInput = dialog.overlay.querySelector<HTMLInputElement>("#ij-pull-branch")!;
  const fillBranches = () => {
    dialog.overlay.querySelector("#ij-pull-branches")!.innerHTML = branchesOf(remoteSelect.value)
      .map((branch) => `<option value="${escapeHtml(branch)}"></option>`)
      .join("");
  };
  remoteSelect.addEventListener("change", () => {
    fillBranches();
    dialog.setError("");
  });
  branchInput.addEventListener("input", () => dialog.setError(""));
  fillBranches();
  setupIjOptions(dialog, {
    popupTitle: "Add Pull Options",
    options: PULL_OPTIONS,
    selected,
    isEnabled: (flag) => isOptionCompatible(selected, flag, PULL_INCOMPATIBLE),
    onChange: () => undefined,
  });
  ijFocus(branchInput, true);
}

/** GitRebaseOption (git version permitting) and its compatibility rule. */
const REBASE_OPTIONS: IjOption[] = [
  { flag: "switch-branch", description: "Select another branch to rebase" },
  { flag: "--onto", description: "Specify a new base for the rebased commits" },
  { flag: "--rebase-merges", description: "Recreate commits topology" },
  { flag: "--keep-empty", description: "Do not remove empty commits during rebase" },
  { flag: "--root", description: "Rebase all commits in the branch" },
  { flag: "--interactive", description: "Edit commits before rebasing" },
  { flag: "--update-refs", description: "Auto-update branches pointing to rebased commits" },
  { flag: "--autosquash", description: "Auto-squash commits marked for fixup or squash" },
];
const REBASE_INCOMPATIBLE: Record<string, string[]> = {
  "--rebase-merges": ["--interactive"],
  "--interactive": ["--rebase-merges"],
};

/** GitRebaseDialog: "git rebase [--onto <new base>] <upstream> [<branch>]" with Modify options. */
function showRebaseDialog(defaultUpstream?: string): void {
  const current = currentBranchLabel();
  const refs = [...state.branches.map((branch) => branch.name), ...state.tags.map((tag) => tag.name)];
  const localBranches = state.branches.filter((branch) => !branch.remote).map((branch) => branch.name);
  const selected = new Set<string>();
  const dialog = openIjDialog({
    id: "ij-rebase-dialog",
    title: "Rebase",
    width: 600,
    okLabel: "Rebase",
    footerExtra: IJ_MODIFY_OPTIONS_LINK,
    body: `
      <div class="ij-cmd-row">
        <span class="ij-cmd-label">git rebase</span>
        <span class="ij-cmd-label" id="ij-rebase-onto-label" hidden>--onto</span>
        <input class="ij-input ij-cmd-field" id="ij-rebase-onto" placeholder="new base (branch or hash)" list="ij-rebase-refs" autocomplete="off" spellcheck="false" hidden>
        <input class="ij-input ij-cmd-field" id="ij-rebase-upstream" placeholder="branch or hash" value="${escapeHtml(defaultUpstream ?? "")}" list="ij-rebase-refs" autocomplete="off" spellcheck="false">
        <input class="ij-input ij-cmd-field" id="ij-rebase-branch" placeholder="source branch" value="${escapeHtml(current)}" list="ij-rebase-locals" autocomplete="off" spellcheck="false" hidden>
      </div>
      <div class="ij-options" data-ij-options hidden></div>
      ${ijDatalist("ij-rebase-refs", refs)}${ijDatalist("ij-rebase-locals", localBranches)}`,
    onOk: () => {
      const onto = selected.has("--onto") ? ontoInput.value.trim() : "";
      const upstream = selected.has("--root") ? "" : upstreamInput.value.trim();
      const branch = selected.has("switch-branch") ? branchInput.value.trim() : "";
      if (selected.has("--onto") && !onto) {
        dialog.setError("Select a new base");
        return false;
      }
      if (!selected.has("--root") && !upstream) {
        dialog.setError("Select an upstream");
        return false;
      }
      if (selected.has("switch-branch") && !branch) {
        dialog.setError("Select a branch to switch to");
        return false;
      }
      if (branch && !localBranches.includes(branch)) {
        dialog.setError(`Branch '${branch}' does not exist`);
        return false;
      }
      if (state.operationState.type === "rebase" && selected.has("--interactive")) {
        dialog.setError("Interactive rebase is already in progress for this Git root");
        return false;
      }
      vscode.postMessage({
        type: "rebase-with-options",
        upstream: upstream || undefined,
        onto: onto || undefined,
        branch: branch && branch !== current ? branch : undefined,
        options: REBASE_OPTIONS.map((option) => option.flag).filter(
          (flag): flag is GitRebaseOptionFlag => flag.startsWith("--") && flag !== "--onto" && selected.has(flag),
        ),
      });
    },
  });
  const ontoInput = dialog.overlay.querySelector<HTMLInputElement>("#ij-rebase-onto")!;
  const upstreamInput = dialog.overlay.querySelector<HTMLInputElement>("#ij-rebase-upstream")!;
  const branchInput = dialog.overlay.querySelector<HTMLInputElement>("#ij-rebase-branch")!;
  let ontoShown = false;
  const updateFields = () => {
    const onto = selected.has("--onto");
    // GitRebaseDialog.moveNewBaseValue: the base typed so far becomes the new base.
    if (onto !== ontoShown) {
      if (onto) {
        ontoInput.value = upstreamInput.value;
        upstreamInput.value = "";
      } else {
        upstreamInput.value = ontoInput.value;
        ontoInput.value = "";
      }
      ontoShown = onto;
    }
    dialog.overlay.querySelector<HTMLElement>("#ij-rebase-onto-label")!.hidden = !onto;
    ontoInput.hidden = !onto;
    upstreamInput.placeholder = onto ? "old base (branch or hash)" : "branch or hash";
    upstreamInput.disabled = selected.has("--root");
    branchInput.hidden = !selected.has("switch-branch");
    dialog.setError("");
  };
  [ontoInput, upstreamInput, branchInput].forEach((input) => input.addEventListener("input", () => dialog.setError("")));
  setupIjOptions(dialog, {
    popupTitle: "Add Rebase Options",
    options: REBASE_OPTIONS,
    selected,
    isEnabled: (flag) => isOptionCompatible(selected, flag, REBASE_INCOMPATIBLE),
    isChip: (flag) => flag.startsWith("--") && flag !== "--onto",
    onChange: updateFields,
  });
  updateFields();
  ijFocus(upstreamInput);
}

/** GitStashDialog (Git | Stash Changes…). */
function showStashDialog(): void {
  const dialog = openIjDialog({
    id: "ij-stash-dialog",
    title: "Stash",
    width: 460,
    okLabel: "Create Stash",
    body: `
      <div class="ij-form">
        <span class="ij-form-label">Current branch:</span><span class="ij-form-value">${escapeHtml(currentBranchLabel() || "HEAD")}</span>
        <label class="ij-form-label ij-form-top" for="ij-stash-message">Message:</label>
        <textarea class="ij-input" id="ij-stash-message" rows="3" title="Enter stash message here"></textarea>
        <span></span>
        <div class="ij-checkbox-row">
          <label class="dialog-checkbox" title="If this checkbox is selected, all changes already added to the index are left intact"><input type="checkbox" id="ij-stash-keep-index"> Keep index</label>
          <label class="dialog-checkbox" title="If this checkbox is selected, all untracked files are also stashed"><input type="checkbox" id="ij-stash-untracked"> Include untracked</label>
        </div>
      </div>`,
    onOk: () => {
      vscode.postMessage({
        type: "stash-with-options",
        message: dialog.overlay.querySelector<HTMLTextAreaElement>("#ij-stash-message")!.value || undefined,
        keepIndex: dialog.overlay.querySelector<HTMLInputElement>("#ij-stash-keep-index")!.checked,
        includeUntracked: dialog.overlay.querySelector<HTMLInputElement>("#ij-stash-untracked")!.checked,
      });
    },
  });
  ijFocus(dialog.overlay.querySelector<HTMLTextAreaElement>("#ij-stash-message"));
}

/** GitUnstashAsDialog: "As new branch", "Pop stash", "Reinstate index"; the OK text follows them. */
function showUnstashDialog(index: number, hash?: string): void {
  const localNames = new Set(state.branches.filter((branch) => !branch.remote).map((branch) => branch.name));
  const dialog = openIjDialog({
    id: "ij-unstash-dialog",
    title: `Unstash Changes in ${state.currentRepositoryName || "Repository"}`,
    width: 440,
    okLabel: "Apply Stash",
    body: `
      <div class="ij-form">
        <span class="ij-form-label">Current branch:</span><span class="ij-form-value">${escapeHtml(currentBranchLabel())}</span>
        <label class="ij-form-label" for="ij-unstash-branch">As new branch:</label>
        <input class="ij-input" id="ij-unstash-branch" title="If non-empty name is entered, the stash is checked out as a new branch" autocomplete="off" spellcheck="false">
        <span></span>
        <label class="dialog-checkbox" title="If selected the stash is dropped after it is applied"><input type="checkbox" id="ij-unstash-pop"> Pop stash</label>
        <span></span>
        <label class="dialog-checkbox" title="Attempt to reinstate index as well as working tree changes"><input type="checkbox" id="ij-unstash-index"> Reinstate index</label>
      </div>`,
    onOk: () => {
      const branch = branchInput.value.trim();
      if (branch && (!isValidBranchName(branch) || localNames.has(branch))) {
        dialog.setError(localNames.has(branch) ? `Branch name ${branch} already exists` : `Branch name ${branch} is not valid`);
        return false;
      }
      vscode.postMessage({
        type: "unstash-with-options",
        index,
        hash,
        branch: branch || undefined,
        pop: popBox.checked,
        keepIndex: indexBox.checked,
      });
    },
  });
  const branchInput = dialog.overlay.querySelector<HTMLInputElement>("#ij-unstash-branch")!;
  const popBox = dialog.overlay.querySelector<HTMLInputElement>("#ij-unstash-pop")!;
  const indexBox = dialog.overlay.querySelector<HTMLInputElement>("#ij-unstash-index")!;
  const update = () => {
    const hasBranch = !!branchInput.value.trim();
    popBox.disabled = hasBranch;
    indexBox.disabled = hasBranch;
    dialog.ok.textContent = hasBranch ? "Branch" : popBox.checked ? "Pop Stash" : "Apply Stash";
    dialog.setError("");
  };
  branchInput.addEventListener("input", update);
  popBox.addEventListener("change", update);
  update();
  ijFocus(branchInput);
}

function showGitDialog(dialog: GitDialogRequest): void {
  switch (dialog.kind) {
    case "new-tag":
      showNewTagDialog();
      break;
    case "reset-head":
      showResetHeadDialog();
      break;
    case "new-branch":
      showNewBranchDialog(dialog.from);
      break;
    case "merge":
      showMergeDialog(dialog.branch);
      break;
    case "pull":
      showPullDialog();
      break;
    case "rebase":
      showRebaseDialog(dialog.upstream);
      break;
    case "stash":
      showStashDialog();
      break;
    case "unstash":
      showUnstashDialog(dialog.index, dialog.hash);
      break;
  }
}
