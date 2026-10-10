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
} from "../shared/types";

import type { WebviewToExtensionMessage } from "../../types";
import { GraphBuilder } from "../../git/GraphBuilder";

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
  detailsHeight?: number;
  compactRefs?: boolean;
  refsVisible?: boolean;
  showAuthorColumn?: boolean;
  showDateColumn?: boolean;
  authorColumnWidth?: number;
  dateColumnWidth?: number;
  fileViewMode?: "tree" | "flat";
  detailsVisible?: boolean;
  compareDetailsWidth?: number;
  compareSplitPercent?: number;
};

const persistedUiState = (vscode.getState() || {}) as PersistedLogUiState;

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
  selectedDetailFilePath: "",
  detailLoading: false,
  fileHistoryMode: false,
  fileHistoryFilePath: "",
  fileHistorySourcePath: "",
  fileHistoryBlockRange: null as { startLine: number; endLine: number } | null,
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
  activeTab: "log" as "log" | "console" | "compare",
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
  },
  consoleEntries: [] as ConsoleEntry[],
  columnWidths: {
    graph: 80,
    message: 0,
    author: persistedUiState.authorColumnWidth || 120,
    date: persistedUiState.dateColumnWidth || 100,
  },
  searchHighlight: "",
  rebaseEntries: [] as RebaseEntry[],
  rebaseOnto: "",
  pushPreview: null as null | {
    remote: string;
    branch: string;
    remoteBranch?: string;
    upstream?: string;
    commits: CommitInfo[];
    upToHash?: string;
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
  detailsHeight: persistedUiState.detailsHeight || 210,
  compactRefs: persistedUiState.compactRefs !== false,
  refsVisible: persistedUiState.refsVisible !== false,
  showAuthorColumn: persistedUiState.showAuthorColumn !== false,
  showDateColumn: persistedUiState.showDateColumn !== false,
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
    detailsHeight: state.detailsHeight,
    compactRefs: state.compactRefs,
    refsVisible: state.refsVisible,
    showAuthorColumn: state.showAuthorColumn,
    showDateColumn: state.showDateColumn,
    authorColumnWidth: state.columnWidths.author,
    dateColumnWidth: state.columnWidths.date,
    fileViewMode: state.fileViewMode,
    detailsVisible: state.detailsVisible,
    compareDetailsWidth: state.compareDetailsWidth,
    compareSplitPercent: state.compareSplitPercent,
  } satisfies PersistedLogUiState);
}

// Module-level references for virtual scroll
let _scrollEl: HTMLElement | null = null;
let _contentEl: Element | null = null;
let _lastClickedIndex = -1; // for Shift+click range selection
let _isDragSelecting = false; // for Cmd+drag multi-select
let _layoutResizeObserver: ResizeObserver | null = null;
let _contextMenuReturnFocus: HTMLElement | null = null;
const ROW_HEIGHT = 22;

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
  if (_isComparePanel) {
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
      state.pushPreview = null;
      state.remotes = [];
      state.remotesDialogOpen = false;
      state.cherryPickedHashes.clear();
      state.cherryHighlightEnabled = false;
      state.cherryHighlightBranch = "";
      state.branchSearchText = "";
      state.selectedBranch = "";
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
      if (msg.append) GraphBuilder.buildGraph(state.commits);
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
        const filePath = msg.files[0].path;
        vscode.postMessage({
          type: "open-diff",
          hash: msg.commit.hash,
          filePath,
          leftFilePath: msg.files[0].oldPath || filePath,
          rightFilePath: filePath,
        });
        state.pendingAction = null;
      }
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
      state.fileHistoryFilePath = msg.filePath;
      state.fileHistorySourcePath = msg.historyFilePath || msg.filePath;
      state.fileHistoryBlockRange = msg.blockRange || null;
      state.commits = msg.commits;
      state.hasMore = false;
      state.loadingMore = false;
      syncSelectionWithCommitList();
      render();
      break;
    case "select-commit":
      selectCommit(msg.hash);
      if (state.selectedIndex >= 0) ensureRowVisible(state.selectedIndex);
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
      };
      // In compare-panel mode the user already lives in this view; in the
      // bottom-panel mode we still flip into the compare tab for compatibility
      // with older callers, but the primary surface is now the editor panel.
      if (!_isComparePanel) state.activeTab = "compare";
      render();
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
      };
      showPushDialog();
      break;
    case "remotes-loaded":
      state.remotes = msg.remotes;
      if (state.remotesDialogOpen) {
        showRemotesDialog();
      }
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

// ── Graph Colors (calm, low-saturation lane palette) ──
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

  const renderedDetailsHeight = getRenderedDetailsHeight();
  const renderedRefsWidth = Math.min(
    state.refsPanelWidth,
    Math.max(148, window.innerWidth - 300),
  );

  root.innerHTML = `
    <div class="toolwindow-shell">
      <div class="git-log-container main-log-layout ${state.refsVisible && !state.fileHistoryMode ? "" : "refs-hidden"} ${state.fileHistoryMode ? "file-history-layout" : ""}">
        <aside class="branch-panel" id="branch-panel" style="width:${renderedRefsWidth}px;min-width:${renderedRefsWidth}px;max-width:${renderedRefsWidth}px">
          <div class="refs-toolbar" title="${escapeHtml(getPanelSubtitle())}">
            <span class="refs-caption">Refs</span>
            <div class="refs-search-wrap">
              <span class="codicon codicon-search"></span>
              <input type="text" class="refs-search" id="branch-search"
                aria-label="Search branches and tags" placeholder="Search" value="${escapeHtml(state.branchSearchText)}">
            </div>
          </div>
          <div class="branch-tree" id="branch-tree" role="tree" aria-label="Git references"></div>
        </aside>
        <div class="resize-handle" id="resize-left" role="separator" tabindex="0" aria-orientation="vertical" aria-label="Resize refs panel" aria-valuemin="148" aria-valuemax="${Math.max(148, Math.min(420, window.innerWidth - 300))}" aria-valuenow="${Math.round(renderedRefsWidth)}"></div>
        <main class="log-main">
          ${state.activeTab === "log" ? renderFilterToolbar() : renderAuxToolbar()}
          <div id="operation-banner"></div>
          <div class="log-primary">
            ${
              state.activeTab === "compare" && state.compare
                ? renderComparePanel(state.compare)
                : `<div class="commit-list-panel">
                    <div class="commit-list" id="commit-list"></div>
                  </div>`
            }
          </div>
          <div class="details-resize-handle ${(state.selectedCommit || state.showingConflicts) && state.detailsVisible && state.activeTab !== "console" ? "" : "hidden"}" id="resize-details" role="separator" tabindex="0" aria-orientation="horizontal" aria-label="Resize commit details" aria-valuemin="${getDetailsHeightBounds().min}" aria-valuemax="${getDetailsHeightBounds().max}" aria-valuenow="${Math.round(renderedDetailsHeight)}"></div>
          <section class="detail-panel main-detail ${(state.selectedCommit || state.showingConflicts) && state.detailsVisible && state.activeTab !== "console" ? "" : "is-empty"}" id="detail-panel"
            style="height:${renderedDetailsHeight}px;min-height:${renderedDetailsHeight}px;max-height:${renderedDetailsHeight}px">
            <div id="commit-detail" class="commit-detail"></div>
          </section>
        </main>
      </div>
    </div>
  `;

  setupBranchSearch();
  renderBranchTree();
  if (state.activeTab === "compare" && state.compare) {
    setupCompareHandlers();
  } else if (state.activeTab === "console") {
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
    state.selectedCommit &&
    Boolean(findCommitByHash(state.selectedCommit.hash))
  ) {
    renderCommitDetail();
  } else if (state.showingConflicts && state.conflictFiles.length > 0) {
    showConflictFiles(state.conflictFiles);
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
  if (state.fileHistoryMode) {
    return `
      <div class="filter-toolbar" role="toolbar" aria-label="File history toolbar">
        <div class="file-history-banner">
          <span class="codicon codicon-history" aria-hidden="true"></span>
          <span class="file-history-title">History for <strong>${escapeHtml(state.fileHistoryFilePath)}</strong></span>
          <button class="btn-link" id="btn-exit-file-history">Back to Log</button>
          <button class="icon-btn" id="btn-refresh" title="Refresh"><span class="codicon codicon-refresh"></span></button>
          <button class="icon-btn" id="btn-more-actions" title="More Actions" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-ellipsis"></span></button>
        </div>
      </div>
    `;
  }
  const f = state.filter;
  return `
    <div class="filter-toolbar" role="toolbar" aria-label="Git log toolbar">
      <div class="text-filter-control">
        <span class="codicon codicon-search"></span>
        <input type="text" class="text-filter-input" id="text-filter"
          aria-label="Filter commits by text or hash" placeholder="Text or hash" value="${escapeHtml(state.filter.text || "")}">
        <button class="text-option-btn ${state.filter.textRegex ? "active" : ""}"
          id="btn-regex" title="Regular expression" aria-pressed="${Boolean(state.filter.textRegex)}">.*</button>
        <button class="text-option-btn ${state.filter.textCaseSensitive ? "active" : ""}"
          id="btn-case" title="Match case" aria-pressed="${Boolean(state.filter.textCaseSensitive)}">Aa</button>
      </div>
      <div class="filter-popup-strip">
        <label class="filter-popup-control ${f.branch ? "active" : ""}">
          <span class="filter-control-label">Branch</span>
          <select class="filter-select" id="branch-filter">
            <option value="">All</option>
            <option value="HEAD" ${state.filter.branch === "HEAD" ? "selected" : ""}>HEAD</option>
            ${state.branches
              .map(
                (b) =>
                  `<option value="${escapeHtml(b.name)}" ${state.filter.branch === b.name ? "selected" : ""}>${escapeHtml(b.name)}</option>`,
              )
              .join("")}
          </select>
        </label>
        <label class="filter-popup-control ${f.author ? "active" : ""}">
          <span class="filter-control-label">User</span>
          <select class="filter-select" id="user-filter">
            <option value="">All</option>
            ${state.authors
              .map(
                (a) =>
                  `<option value="${escapeHtml(a)}" ${state.filter.author === a ? "selected" : ""}>${escapeHtml(a)}</option>`,
              )
              .join("")}
          </select>
        </label>
        <label class="filter-popup-control ${f.dateFrom ? "active" : ""}">
          <span class="filter-control-label">Date</span>
          <select class="filter-select" id="date-filter">
            <option value="" ${!f.dateFrom ? "selected" : ""}>Any</option>
            <option value="today" ${getDateFilterPreset(f.dateFrom) === "today" ? "selected" : ""}>Today</option>
            <option value="week" ${getDateFilterPreset(f.dateFrom) === "week" ? "selected" : ""}>This Week</option>
            <option value="month" ${getDateFilterPreset(f.dateFrom) === "month" ? "selected" : ""}>This Month</option>
          </select>
        </label>
        <label class="filter-popup-control path-control ${f.paths?.length ? "active" : ""}">
          <span class="filter-control-label">Path</span>
          <input type="text" class="path-filter-input" id="paths-filter"
            aria-label="Filter commits by path" placeholder="All" value="${escapeHtml((state.filter.paths && state.filter.paths[0]) || "")}">
        </label>
      </div>
      <div class="filter-actions">
        ${hasActiveLogFilter() ? `<button class="icon-btn" id="btn-clear-filters" title="Clear All Filters"><span class="codicon codicon-filter-filled"></span></button>` : ""}
        <button class="icon-btn compact-filter-btn" id="btn-compact-filters" title="Edit Filters" aria-label="Edit branch, user, date, and path filters" aria-haspopup="dialog" aria-expanded="false"><span class="codicon codicon-filter"></span></button>
        <button class="icon-btn ${state.refsVisible ? "active" : ""}" id="btn-toggle-refs" title="${state.refsVisible ? "Hide" : "Show"} Refs" aria-pressed="${state.refsVisible}"><span class="codicon codicon-git-branch"></span></button>
        <button class="icon-btn" id="btn-refresh" title="Refresh"><span class="codicon codicon-refresh"></span></button>
        <button class="icon-btn" id="btn-presentation" title="Presentation Settings" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-settings-gear"></span></button>
        <button class="icon-btn" id="btn-more-actions" title="More Actions" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-ellipsis"></span></button>
      </div>
      <div id="saved-filters-list" style="display:none;position:absolute;right:0;top:100%;background:var(--vscode-dropdown-background);border:1px solid var(--vscode-dropdown-border);z-index:100;min-width:200px;box-shadow:0 2px 8px rgba(0,0,0,0.3)"></div>
    </div>
  `;
}

function renderAuxToolbar(): string {
  const title = state.activeTab === "console"
    ? "Git Console"
    : state.compare
      ? `${state.compare.branch} ↔ ${state.compare.otherBranch}`
      : "Git Log";
  return `
    <div class="filter-toolbar aux-toolbar" role="toolbar" aria-label="Git log view toolbar">
      <button class="icon-btn" id="btn-back-log" title="Back to Log"><span class="codicon codicon-arrow-left"></span></button>
      <span class="aux-toolbar-title">${escapeHtml(title)}</span>
      <span class="aux-toolbar-spacer"></span>
      <button class="icon-btn ${state.refsVisible ? "active" : ""}" id="btn-toggle-refs" title="${state.refsVisible ? "Hide" : "Show"} Refs" aria-pressed="${state.refsVisible}"><span class="codicon codicon-git-branch"></span></button>
      <button class="icon-btn" id="btn-aux-refresh" title="Refresh"><span class="codicon codicon-refresh"></span></button>
      <button class="icon-btn" id="btn-more-actions" title="More Actions" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-ellipsis"></span></button>
    </div>
  `;
}

function hasActiveLogFilter(): boolean {
  return Boolean(
    state.filter.branch ||
      state.filter.author ||
      state.filter.text ||
      state.filter.dateFrom ||
      state.filter.dateTo ||
      state.filter.paths?.length,
  );
}

function getDateFilterPreset(
  dateFrom?: string,
): "" | "today" | "week" | "month" {
  if (!dateFrom) return "";
  const from = new Date(dateFrom);
  const now = new Date();
  const days = Math.max(0, (now.getTime() - from.getTime()) / 86400000);
  if (days < 1.5) return "today";
  if (days < 9) return "week";
  return "month";
}

function datePresetToIso(value: "" | "today" | "week" | "month"): string | undefined {
  if (!value) return undefined;
  const date = new Date();
  if (value === "today") {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate()).toISOString();
  }
  if (value === "week") date.setDate(date.getDate() - 7);
  else date.setMonth(date.getMonth() - 1);
  return date.toISOString();
}

function showLogFiltersDialog(): void {
  const trigger = document.getElementById("btn-compact-filters");
  trigger?.setAttribute("aria-expanded", "true");
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  const datePreset = getDateFilterPreset(state.filter.dateFrom);
  overlay.innerHTML = `
    <div class="modal-dialog" style="width:460px;max-width:calc(100vw - 24px)">
      <div class="modal-header"><span>Git Log Filters</span><button class="modal-close" id="btn-close-log-filters">×</button></div>
      <div class="modal-body"><div class="dialog-stack">
        <div><label class="dialog-label" for="dialog-branch-filter">Branch</label><select class="dialog-input" id="dialog-branch-filter"><option value="">All Branches</option><option value="HEAD" ${state.filter.branch === "HEAD" ? "selected" : ""}>HEAD</option>${state.branches.map((branch) => `<option value="${escapeHtml(branch.name)}" ${state.filter.branch === branch.name ? "selected" : ""}>${escapeHtml(branch.name)}</option>`).join("")}</select></div>
        <div class="dialog-cols">
          <div class="dialog-col"><label class="dialog-label" for="dialog-user-filter">User</label><select class="dialog-input" id="dialog-user-filter"><option value="">All Users</option>${state.authors.map((author) => `<option value="${escapeHtml(author)}" ${state.filter.author === author ? "selected" : ""}>${escapeHtml(author)}</option>`).join("")}</select></div>
          <div class="dialog-col"><label class="dialog-label" for="dialog-date-filter">Date</label><select class="dialog-input" id="dialog-date-filter"><option value="" ${!datePreset ? "selected" : ""}>Any Time</option><option value="today" ${datePreset === "today" ? "selected" : ""}>Today</option><option value="week" ${datePreset === "week" ? "selected" : ""}>This Week</option><option value="month" ${datePreset === "month" ? "selected" : ""}>This Month</option></select></div>
        </div>
        <div><label class="dialog-label" for="dialog-path-filter">Path</label><input class="dialog-input" id="dialog-path-filter" value="${escapeHtml(state.filter.paths?.[0] || "")}" placeholder="Repository-relative path"></div>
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
    state.filter = { sortOrder: state.filter.sortOrder || "topo" };
    vscode.postMessage({ type: "fetch-log", filter: state.filter });
    close();
    render();
  });
  overlay.querySelector("#btn-apply-log-filters")?.addEventListener("click", () => {
    const branch = (overlay.querySelector("#dialog-branch-filter") as HTMLSelectElement).value;
    const author = (overlay.querySelector("#dialog-user-filter") as HTMLSelectElement).value;
    const date = (overlay.querySelector("#dialog-date-filter") as HTMLSelectElement).value as "" | "today" | "week" | "month";
    const path = (overlay.querySelector("#dialog-path-filter") as HTMLInputElement).value.trim();
    state.filter.branch = branch || undefined;
    state.filter.author = author || undefined;
    state.filter.dateFrom = datePresetToIso(date);
    state.filter.dateTo = undefined;
    state.filter.paths = path ? [path] : undefined;
    vscode.postMessage({ type: "fetch-log", filter: state.filter });
    close();
    render();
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
          <span>Loading Git history…</span>
        </div>`;
      return;
    }
    if (state.errorMessage) {
      container.innerHTML = `
        <div class="log-state-view log-error-state" role="alert">
          <span class="codicon codicon-error" aria-hidden="true"></span>
          <strong>Could not load Git history</strong>
          <span>${escapeHtml(state.errorMessage)}</span>
          <button class="btn" id="btn-retry-log">Retry</button>
        </div>`;
      document.getElementById("btn-retry-log")?.addEventListener("click", () => {
        state.errorMessage = "";
        vscode.postMessage({ type: "fetch-log", filter: state.filter });
      });
      return;
    }
    container.innerHTML = `
      <div class="log-state-view" role="status">
        <span class="codicon codicon-git-commit" aria-hidden="true"></span>
        <strong>${hasActiveLogFilter() ? "No commits match the current filters" : "No commits in this repository"}</strong>
        ${hasActiveLogFilter() ? '<button class="btn" id="btn-empty-clear-filters">Clear Filters</button>' : ""}
      </div>`;
    document
      .getElementById("btn-empty-clear-filters")
      ?.addEventListener("click", () => {
        state.filter = { sortOrder: state.filter.sortOrder || "topo" };
        vscode.postMessage({ type: "fetch-log", filter: state.filter });
        render();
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
    </div>
    <div class="virtual-scroll" id="virtual-scroll" tabindex="0" role="listbox" aria-label="Git commits" aria-multiselectable="true"${state.selectedCommit ? ` aria-activedescendant="commit-row-${escapeHtml(state.selectedCommit.hash)}"` : ""} style="height: calc(100% - 22px); overflow-y: auto;">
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
        state.selectedCommits.add(state.commits[state.selectedIndex].hash);
        state.selectedCommits.add(state.commits[newIdx].hash);
      } else if (!e.metaKey && !e.ctrlKey) {
        state.selectedCommits.clear();
      }
      selectCommit(state.commits[newIdx].hash);
      ensureRowVisible(newIdx);
      updateMultiSelectVisuals();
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
      showCommitContextMenuAt(rect?.left ?? 16, rect?.bottom ?? 36, state.selectedCommit.hash);
    }
  });

  renderVisible();

  // Setup column resize
  setupColumnResize();
}

function renderVisible(): void {
  if (!_scrollEl || !_contentEl) return;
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
      showCommitContextMenu(e as MouseEvent, hash);
    });
  });
}

function openCommitFirstDiff(hash: string): void {
  if (state.selectedCommit?.hash === hash && !state.detailLoading && state.selectedFiles.length > 0) {
    openDetailFileDiff(hash, state.selectedFiles[0].path, state.selectedFiles);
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
  if (!state.currentBranch) return false;
  if (state.inCurrentBranchHashes.size === 0) return false;
  if (
    state.filter.branch === "HEAD" ||
    (state.filter.branch && state.filter.branch === state.currentBranch)
  ) {
    return false;
  }
  return true;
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

function renderRefTags(refs: import("../shared/types").RefTag[]): string {
  const ordered = [...refs].sort((a, b) => {
    const order = { head: 0, local: 1, remote: 2, tag: 3 } as const;
    return order[a.type] - order[b.type];
  });
  const visible = state.compactRefs ? ordered.slice(0, 4) : ordered;
  const labels = visible.map((ref) => {
    const className = ref.type === "tag" ? "ref-tag-label" : `ref-${ref.type}`;
    const compactName = compactRefName(ref.name);
    return `<span class="ref-tag ${className}" title="${escapeHtml(ref.name)}">
      <span class="ref-color"></span><span class="ref-name">${escapeHtml(compactName)}</span>
    </span>`;
  });
  if (visible.length < ordered.length) {
    labels.push(
      `<span class="ref-tag ref-overflow" title="${escapeHtml(ordered.slice(visible.length).map((ref) => ref.name).join("\n"))}">+${ordered.length - visible.length}</span>`,
    );
  }
  return labels.join("");
}

function compactRefName(name: string): string {
  const maxLength = 24;
  if (name.length <= maxLength) return name;
  const parts = name.split("/");
  if (parts.length > 1) {
    const tail = parts[parts.length - 1];
    if (tail.length <= maxLength - 2) return `…/${tail}`;
  }
  return `${name.slice(0, maxLength - 1)}…`;
}

function renderCommitRow(
  commit: CommitInfo,
  _index: number,
  isSelected: boolean,
): string {
  const y = _index * ROW_HEIGHT;

  // Render graph columns
  const laneWidth = 16;
  const nodeRadius = 4;
  const strokeWidth = isSelected ? 2.5 : 1.5;
  const graphWidth = (commit.graphColumns?.length || 1) * laneWidth;
  const isHeadCommit = commit.refs.some((ref) => ref.type === "head");
  let graphSvg = "";
  if (commit.graphColumns) {
    const cols: string[] = [];
    commit.graphColumns.forEach((col, i) => {
      const x = i * laneWidth + laneWidth / 2;
      const color = GRAPH_COLORS[col.color % GRAPH_COLORS.length];
      switch (col.type) {
        case "commit":
          cols.push(
            `<line x1="${x}" y1="0" x2="${x}" y2="7" stroke="${color}" stroke-width="${strokeWidth}" />`,
          );
          cols.push(
            `<line x1="${x}" y1="15" x2="${x}" y2="22" stroke="${color}" stroke-width="${strokeWidth}" />`,
          );
          cols.push(
            `<circle class="graph-node ${isHeadCommit ? "graph-node-head" : "graph-node-filled"}" cx="${x}" cy="11" r="${nodeRadius}" ${isHeadCommit ? 'fill="var(--ig-bg)"' : `style="fill:${color}"`} stroke="${color}" stroke-width="${strokeWidth}" />`,
          );
          break;
        case "pass-through":
          cols.push(
            `<line x1="${x}" y1="0" x2="${x}" y2="22" stroke="${color}" stroke-width="${strokeWidth}" />`,
          );
          break;
        case "merge-right":
        case "merge-left": {
          const commitX = (commit.graphLane || 0) * laneWidth + laneWidth / 2;
          // Vertical lane segment, then a quadratic Bezier elbow that lands
          // tangent-horizontal at the commit dot. Keeping the straight segment
          // prevents the line from looking diagonal across the whole row.
          cols.push(
            `<path d="M ${x} 0 V 7 Q ${x} 11 ${commitX} 11" fill="none" stroke="${color}" stroke-width="${strokeWidth}" />`,
          );
          break;
        }
        case "fork-left":
        case "fork-right": {
          const commitX2 = (commit.graphLane || 0) * laneWidth + laneWidth / 2;
          // Horizontal departure from the commit dot, quadratic Bezier elbow,
          // then a vertical lane segment to the bottom of the row.
          cols.push(
            `<path d="M ${commitX2} 11 Q ${x} 11 ${x} 15 V 22" fill="none" stroke="${color}" stroke-width="${strokeWidth}" />`,
          );
          break;
        }
      }
    });
    graphSvg = `<svg class="graph-svg" width="${graphWidth}" height="22" aria-hidden="true" focusable="false">${cols.join("")}</svg>`;
  }

  // Render ref tags with combined remote/local display
  const refTags = renderRefTags(commit.refs);
  const sigBadge = renderSignatureBadge(commit);

  const date = formatDate(commit.authorTimestamp);
  const searchQ = state.filter.text || "";

  const inCurrentBranch =
    shouldHighlightCurrentBranch() &&
    state.inCurrentBranchHashes.has(commit.hash);
  const currentBranchClass = inCurrentBranch ? " in-current-branch" : "";

  return `
    <div class="commit-row ${isSelected ? "selected" : ""}${currentBranchClass}" id="commit-row-${escapeHtml(commit.hash)}"
      data-hash="${commit.hash}"
      role="option" aria-selected="${isSelected || state.selectedCommits.has(commit.hash) ? "true" : "false"}"
      style="position: absolute; top: ${y}px; height: 22px; left: 0; right: 0;">
      <div class="col-subject">
        <span class="subject-graph" style="width:${Math.max(graphWidth, laneWidth)}px">${graphSvg}</span>
        ${sigBadge}
        ${state.cherryPickedHashes.has(commit.hash) ? `<span class="cherry-badge" title="Cherry-picked equivalent exists">🍒</span>` : ""}
        ${refTags ? `<span class="ref-labels">${refTags}</span>` : ""}
        <span class="commit-subject" title="${escapeHtml(commit.subject)}">${highlightText(commit.subject, searchQ)}</span>
      </div>
      ${state.showAuthorColumn ? `<div class="col-author" style="width:${state.columnWidths.author}px;min-width:${state.columnWidths.author}px" title="${escapeHtml(commit.authorName)}">
        ${highlightText(commit.authorName, searchQ)}
      </div>` : ""}
      ${state.showDateColumn ? `<div class="col-date" style="width:${state.columnWidths.date}px;min-width:${state.columnWidths.date}px">${date}</div>` : ""}
    </div>
  `;
}

function renderBranchTree(): void {
  const container = document.getElementById("branch-tree");
  if (!container) return;
  const previouslyFocused = document.activeElement instanceof HTMLElement &&
    container.contains(document.activeElement)
    ? document.activeElement.closest<HTMLElement>(".tree-node-label")
    : null;
  const previouslyFocusedKey = previouslyFocused
    ?.closest<HTMLElement>(".tree-node")
    ?.dataset.nodeKey;

  const tree = buildBranchTree();
  container.innerHTML = tree.length > 0
    ? tree.map((node) => renderTreeNode(node, 0, "")).join("")
    : '<div class="tree-empty" role="status">No matching refs</div>';

  const visibleLabels = getVisibleBranchTreeLabels(container);
  const restoredLabel = previouslyFocusedKey
    ? visibleLabels.find(
        (label) =>
          label.closest<HTMLElement>(".tree-node")?.dataset.nodeKey ===
          previouslyFocusedKey,
      )
    : undefined;
  updateBranchTreeAccessibility(container, restoredLabel);
  if (previouslyFocused && restoredLabel) restoredLabel.focus();

  container.querySelectorAll(".tree-node-label").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const label = el as HTMLElement;
      if (label.dataset.nodeType === "group") {
        focusBranchTreeLabel(label);
        toggleBranchTreeNode(label.closest(".tree-node") as HTMLElement | null);
        return;
      }
      selectBranchTreeLabel(label);
    });
    el.addEventListener("dblclick", (e) => {
      e.preventDefault();
      const label = el as HTMLElement;
      if (label.dataset.nodeType !== "group") activateBranchTreeLabel(label);
    });
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const name = (el as HTMLElement).dataset.branch;
      const nodeType = (el as HTMLElement).dataset.nodeType;
      if (name && name !== "__all__" && nodeType !== "group") {
        if (nodeType === "tag") {
          showTagContextMenu(e as MouseEvent, name);
        } else {
          showBranchContextMenu(e as MouseEvent, name);
        }
      }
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
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const delta = e.key === "ArrowDown" ? 1 : -1;
      const next = Math.max(0, Math.min(labels.length - 1, current < 0 ? 0 : current + delta));
      if (labels[next].dataset.nodeType === "group") focusBranchTreeLabel(labels[next]);
      else selectBranchTreeLabel(labels[next]);
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      const next = e.key === "Home" ? 0 : labels.length - 1;
      if (labels[next].dataset.nodeType === "group") focusBranchTreeLabel(labels[next]);
      else selectBranchTreeLabel(labels[next]);
    } else if (e.key === "Enter" && current >= 0) {
      e.preventDefault();
      if (labels[current].dataset.nodeType === "group") {
        toggleBranchTreeNode(labels[current].closest(".tree-node") as HTMLElement | null);
      } else {
        activateBranchTreeLabel(labels[current]);
      }
    } else if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && current >= 0) {
      const label = labels[current];
      if (label.dataset.nodeType !== "group") return;
      const node = label.closest(".tree-node") as HTMLElement | null;
      if (!node) return;
      const isCollapsed = node.classList.contains("collapsed");
      if ((e.key === "ArrowRight" && isCollapsed) || (e.key === "ArrowLeft" && !isCollapsed)) {
        e.preventDefault();
        toggleBranchTreeNode(node);
      }
    }
  };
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
    const selected =
      label.dataset.nodeType !== "group" &&
      label.dataset.branch === state.selectedBranch;
    label.classList.toggle("selected", selected);
    label.setAttribute("aria-selected", selected ? "true" : "false");
    label.tabIndex = -1;
  });

  const visibleLabels = getVisibleBranchTreeLabels(container);
  const selectedLabel = visibleLabels.find((label) =>
    label.classList.contains("selected"),
  );
  const rovingLabel = preferredFocus && visibleLabels.includes(preferredFocus)
    ? preferredFocus
    : selectedLabel || visibleLabels[0];
  if (rovingLabel) rovingLabel.tabIndex = 0;
}

function focusBranchTreeLabel(label: HTMLElement): void {
  const container = label.closest<HTMLElement>(".branch-tree");
  if (!container) return;
  updateBranchTreeAccessibility(container, label);
  label.focus();
}

function selectBranchTreeLabel(label: HTMLElement): void {
  const name = label.dataset.branch;
  if (!name) return;
  state.selectedBranch = name;
  focusBranchTreeLabel(label);
  persistUiState();
}

function activateBranchTreeLabel(label: HTMLElement): void {
  const name = label.dataset.branch;
  if (!name) return;
  selectBranchTreeLabel(label);
  state.filter.branch = name;
  const select = document.getElementById("branch-filter") as HTMLSelectElement | null;
  if (select) select.value = name;
  vscode.postMessage({ type: "fetch-log", filter: state.filter });
}

function toggleBranchTreeNode(node: HTMLElement | null): void {
  if (!node) return;
  const key = node.dataset.nodeKey;
  if (!key) return;
  state.expandedBranchKeys[key] = node.classList.contains("collapsed");
  persistUiState();
  renderBranchTree();
}

function buildBranchTree(): BranchTreeNode[] {
  const tree: BranchTreeNode[] = [];
  const searchText = state.branchSearchText.toLowerCase();

  // HEAD — clicking filters the log to the current branch (like IntelliJ)
  const headLabel = `HEAD (${state.currentBranch || "detached"})`;
  if (!searchText || headLabel.toLowerCase().includes(searchText)) {
    tree.push({
      name: headLabel,
      fullPath: "HEAD",
      type: "head",
    });
  }

  // Local branches
  const localBranches = state.branches.filter((b) => !b.remote);
  const localFiltered = searchText
    ? localBranches.filter((b) => b.name.toLowerCase().includes(searchText))
    : localBranches;

  const localGroup = buildGroupedNodes(localFiltered, "local");
  if (!searchText || localGroup.length > 0) {
    tree.push({
      name: "Local",
      fullPath: "local",
      type: "group",
      children: localGroup,
      expanded: true,
    });
  }

  // Remote branches
  const remoteBranches = state.branches.filter((b) => !!b.remote);
  const remoteFiltered = searchText
    ? remoteBranches.filter((b) => b.name.toLowerCase().includes(searchText))
    : remoteBranches;

  const remoteGroup = buildGroupedNodes(remoteFiltered, "remote");
  if (!searchText || remoteGroup.length > 0) {
    tree.push({
      name: "Remote",
      fullPath: "remote",
      type: "group",
      children: remoteGroup,
      expanded: false,
    });
  }

  // Tags
  const tagsFiltered = searchText
    ? state.tags.filter((t) => t.name.toLowerCase().includes(searchText))
    : state.tags;

  if (!searchText || tagsFiltered.length > 0) {
    tree.push({
      name: "Tags",
      fullPath: "tags",
      type: "group",
      children: tagsFiltered.map((t) => ({
        name: t.name,
        fullPath: t.name,
        type: "tag" as const,
        tag: t,
      })),
      expanded: false,
    });
  }

  return tree;
}

function buildGroupedNodes(
  branches: BranchInfo[],
  type: "local" | "remote",
): BranchTreeNode[] {
  // Group by prefix (e.g., feature/xxx → feature group)
  const groups = new Map<string, BranchInfo[]>();
  const ungrouped: BranchInfo[] = [];

  for (const branch of branches) {
    const name =
      type === "remote" ? branch.name.replace(/^[^/]+\//, "") : branch.name;
    const slashIdx = name.indexOf("/");
    if (slashIdx !== -1) {
      const prefix = name.substring(0, slashIdx);
      if (!groups.has(prefix)) {
        groups.set(prefix, []);
      }
      groups.get(prefix)!.push(branch);
    } else {
      ungrouped.push(branch);
    }
  }

  const nodes: BranchTreeNode[] = [];

  // Add ungrouped first
  for (const b of ungrouped) {
    nodes.push({
      name: b.name,
      fullPath: b.name,
      type,
      branch: b,
    });
  }

  // Add groups
  for (const [prefix, groupBranches] of groups) {
    nodes.push({
      name: prefix,
      fullPath: prefix,
      type: "group",
      children: groupBranches.map((b) => {
        const displayName = type === "remote" ? b.name.replace(/^[^/]+\//, "") : b.name;
        return {
          name: displayName.substring(prefix.length + 1),
          fullPath: b.name,
          type,
          branch: b,
        };
      }),
      expanded: false,
    });
  }

  return nodes;
}

function renderTreeNode(node: BranchTreeNode, depth: number, parentKey: string): string {
  const indent = depth * 14;
  const hasChildren = node.children && node.children.length > 0;
  const nodeKey = parentKey
    ? `${parentKey}/${node.type}:${node.fullPath}`
    : `${node.type}:${node.fullPath}`;
  const isExpanded = state.branchSearchText
    ? true
    : state.expandedBranchKeys[nodeKey] ?? node.expanded === true;
  const isCollapsed = !!hasChildren && !isExpanded;
  const isCurrent = node.branch?.current || node.type === "head";

  let icon = "";
  switch (node.type) {
    case "head":
      icon =
        '<span class="tree-icon codicon codicon-git-branch head-icon"></span>';
      break;
    case "local":
      icon =
        '<span class="tree-icon codicon codicon-git-branch branch-icon"></span>';
      break;
    case "remote":
      icon =
        '<span class="tree-icon codicon codicon-cloud remote-icon"></span>';
      break;
    case "tag":
      icon = '<span class="tree-icon codicon codicon-tag tag-icon"></span>';
      break;
    case "group":
      icon = `<span class="tree-icon codicon ${isCollapsed ? "codicon-folder" : "codicon-folder-opened"} group-icon"></span>`;
      break;
  }

  const trackingProgress = node.branch
    ? renderTrackingProgress(node.branch)
    : "";

  let html = `
    <div class="tree-node ${isCollapsed ? "collapsed" : ""}" data-node-key="${escapeHtml(nodeKey)}" role="none" style="padding-left: ${indent}px;">
      ${hasChildren ? `<span class="tree-toggle codicon ${isCollapsed ? "codicon-chevron-right" : "codicon-chevron-down"}"></span>` : '<span class="tree-spacer"></span>'}
      <span class="tree-node-label ${isCurrent ? "current-branch" : ""} ${node.type !== "group" && state.selectedBranch === node.fullPath ? "selected" : ""}"
        data-branch="${escapeHtml(node.fullPath)}"
        data-node-type="${node.type}" tabindex="-1" role="treeitem" aria-selected="${node.type !== "group" && state.selectedBranch === node.fullPath ? "true" : "false"}"${hasChildren ? ` aria-expanded="${!isCollapsed}"` : ""}>
        ${icon}
        <span class="tree-node-name">${escapeHtml(node.name)}</span>
        ${node.type === "group" ? `<span class="tree-node-count">${node.children?.length || 0}</span>` : ""}
        ${trackingProgress}
      </span>
    </div>
  `;

  if (hasChildren) {
    html += `<div class="tree-children ${isCollapsed ? "hidden" : ""}" role="group">`;
    for (const child of node.children!) {
      html += renderTreeNode(child, depth + 1, nodeKey);
    }
    html += "</div>";
  }

  return html;
}

function renderCommitDetail(): void {
  const container = document.getElementById("commit-detail");
  const panel = document.getElementById("detail-panel");
  const resizeHandle = document.getElementById("resize-details");
  if (
    !container ||
    !state.selectedCommit ||
    (!state.detailsVisible && !_isComparePanel) ||
    state.activeTab === "console"
  ) {
    panel?.classList.add("is-empty");
    resizeHandle?.classList.add("hidden");
    if (container) container.innerHTML = "";
    return;
  }

  panel?.classList.remove("is-empty");
  resizeHandle?.classList.remove("hidden");

  const commit = state.selectedCommit;
  const files = state.selectedFiles;

  // Build file tree
  const fileTree = buildFileTree(files);

  container.innerHTML = `
    <div class="commit-detail-layout">
      <section class="detail-files">
        <div class="files-header">
          <span class="files-title">Changes${state.detailLoading ? "" : ` (${files.length})`}</span>
          <div class="files-toolbar">
            <button class="icon-btn ${state.fileViewMode === "tree" ? "active" : ""}" id="btn-tree-view" title="Tree view" aria-pressed="${state.fileViewMode === "tree"}"><span class="codicon codicon-list-tree"></span></button>
            <button class="icon-btn ${state.fileViewMode === "flat" ? "active" : ""}" id="btn-flat-view" title="Flat view" aria-pressed="${state.fileViewMode === "flat"}"><span class="codicon codicon-list-flat"></span></button>
          </div>
        </div>
        <div class="file-tree" id="file-tree" role="tree" tabindex="0" aria-label="Changed files">
          ${
            state.detailLoading
              ? '<div class="detail-loading" role="status"><span class="state-spinner" aria-hidden="true"></span><span>Loading changes…</span></div>'
              : files.length === 0
                ? '<div class="detail-empty">No file changes</div>'
                : state.fileViewMode === "tree"
                  ? renderFileTree(fileTree, 0)
                  : renderFlatFileList(files)
          }
        </div>
      </section>
      <section class="detail-meta">
        <div class="detail-subject">${escapeHtml(commit.subject)}</div>
        ${commit.body ? `<div class="detail-body">${escapeHtml(commit.body)}</div>` : ""}
        <div class="detail-info">
          <span class="detail-hash" title="Copy full hash" id="copy-hash" role="button" tabindex="0">${escapeHtml(commit.shortHash)}</span>
          <span class="detail-author">${escapeHtml(commit.authorName)} &lt;${escapeHtml(commit.authorEmail)}&gt;</span>
          <span class="detail-date">${formatDateFull(commit.authorTimestamp)}</span>
          ${
            commit.authorTimestamp !== commit.commitTimestamp
              ? `<span class="detail-commit-date">Committed ${formatDateFull(commit.commitTimestamp)}</span>`
              : ""
          }
        </div>
        ${
          commit.signatureStatus && commit.signatureStatus !== "none"
            ? `<div class="detail-signature">
                ${renderSignatureBadge(commit)}
                <span class="sig-label">${commit.signatureStatus === "good" ? "Verified" : commit.signatureStatus === "bad" ? "Bad Signature" : "Unknown"}</span>
                ${commit.signatureKey ? `<span class="sig-key">Key ${escapeHtml(commit.signatureKey)}</span>` : ""}
              </div>`
            : ""
        }
        <div class="detail-refs">${renderRefTags(commit.refs)}</div>
        ${
          commit.parents.length > 0
            ? `<div class="detail-parents">Parent: ${commit.parents
                .map((parent) => `<span class="parent-link" data-hash="${parent}">${parent.substring(0, 8)}</span>`)
                .join(", ")}</div>`
            : ""
        }
        <div id="branches-containing"></div>
      </section>
    </div>
  `;

  // Setup handlers
  document.getElementById("copy-hash")?.addEventListener("click", () => {
    vscode.postMessage({ type: "copy-to-clipboard", text: commit.hash });
  });
  document.getElementById("copy-hash")?.addEventListener("keydown", (event) => {
    if ((event as KeyboardEvent).key === "Enter" || (event as KeyboardEvent).key === " ") {
      event.preventDefault();
      vscode.postMessage({ type: "copy-to-clipboard", text: commit.hash });
    }
  });

  container.querySelectorAll(".parent-link").forEach((el) => {
    el.addEventListener("click", () => {
      const hash = (el as HTMLElement).dataset.hash!;
      selectCommit(hash);
    });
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
      openDetailFileDiff(commit.hash, (el as HTMLElement).dataset.path!, files);
    });
    el.addEventListener("keydown", (event) => {
      const keyboardEvent = event as KeyboardEvent;
      if (keyboardEvent.key === "Enter") {
        keyboardEvent.preventDefault();
        openDetailFileDiff(commit.hash, (el as HTMLElement).dataset.path!, files);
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
      const filePath = (el as HTMLElement).dataset.path!;
      const file = files.find((candidate) => candidate.path === filePath);
      showFileContextMenu(e as MouseEvent, commit.hash, filePath, file?.oldPath);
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

  // Tree / Flat toggle
  document.getElementById("btn-tree-view")?.addEventListener("click", () => {
    state.fileViewMode = "tree";
    persistUiState();
    renderCommitDetail();
  });
  document.getElementById("btn-flat-view")?.addEventListener("click", () => {
    state.fileViewMode = "flat";
    persistUiState();
    renderCommitDetail();
  });

  // Render branches containing if available
  renderBranchesContaining();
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
  const items: MenuItem[] = [];

  // ── Vcs.Log.ContextMenu (IntelliJ order) ──
  items.push(
    {
      label: "Copy Revision Number",
      icon: "⧉",
      action: () =>
        vscode.postMessage({ type: "copy-to-clipboard", text: selectedHashes.slice().reverse().join(" ") }),
    },
    {
      label: "Create Patch…",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "create-patch-from-commit", hash }),
    },
    {
      label: "Cherry-Pick",
      icon: "⌘",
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
    items.push(
      {
        label: `Checkout Revision '${commit.shortHash}'`,
        icon: "↧",
        action: () => vscode.postMessage({ type: "checkout-branch", name: hash }),
      },
      {
        label: "Show Repository at Revision",
        action: () => vscode.postMessage({ type: "browse-repo-at-revision", hash }),
      },
    );
  }
  if (selected.length === 2) {
    items.push({
      label: "Compare Versions",
      icon: "⇆",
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
      icon: "⇆",
      action: () => vscode.postMessage({ type: "compare-with-local", hash }),
    });
  }
  items.push({ kind: "separator" });

  // ── Git.Log.ContextMenu ──
  items.push(
    {
      label: "Reset Current Branch to Here…",
      icon: "↶",
      disabled: multiSelected,
      action: () => showResetDialog(commit),
    },
    {
      label: "Revert Commit",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "revert-commit", hash }),
    },
    {
      label: "Undo Commit…",
      disabled: multiSelected || !isHead,
      action: () => vscode.postMessage({ type: "uncommit" }),
    },
    { kind: "separator" },
    {
      label: "Edit Commit Message…",
      icon: "✎",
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
      icon: "✕",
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
      icon: "↻",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "fetch-interactive-rebase", hash }),
    },
    {
      label: "Push All up to Here…",
      icon: "↑",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "push-up-to-commit", hash }),
    },
    { kind: "separator" },
    {
      label: "New Branch…",
      icon: "+",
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
      disabled: multiSelected || !child,
      action: () => child && goToCommit(child.hash),
    },
    {
      label: "Go to Parent Commit",
      disabled: multiSelected || !parent,
      action: () => parent && goToCommit(parent),
    },
    { kind: "separator" },
    {
      label: "Open in Browser",
      icon: "→",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "open-in-browser", hash }),
    },
    {
      label: "Copy Web Link",
      icon: "⧉",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "copy-web-link", hash }),
    },
  );

  showContextMenu(e.clientX, e.clientY, items, {
    hash: commit.shortHash,
    subject: multiSelected ? `${selected.length} commits selected` : commit.subject,
  });
}

/** Vcs.Log.GoToParent / GoToChild: select a commit, loading it if needed. */
function goToCommit(hash: string): void {
  state.selectedCommits.clear();
  selectCommit(hash);
  if (state.selectedIndex >= 0) ensureRowVisible(state.selectedIndex);
}

/** IntelliJ GitResetDialog: one dialog with the four reset modes. */
function showResetDialog(commit: CommitInfo): void {
  removeContextMenu();
  document.getElementById("reset-dialog")?.remove();
  const modes: Array<{ value: "soft" | "mixed" | "hard" | "keep"; label: string; description: string }> = [
    { value: "soft", label: "Soft", description: "Files won't change, differences will be staged for commit." },
    { value: "mixed", label: "Mixed", description: "Files won't change, differences won't be staged." },
    { value: "hard", label: "Hard", description: "Files will be reverted to the state of the selected commit. Warning: any local changes will be lost." },
    { value: "keep", label: "Keep", description: "Files will be reverted to the state of the selected commit, but local changes will be kept intact." },
  ];
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "reset-dialog";
  overlay.innerHTML = `
    <div class="modal-dialog" style="width:500px;max-width:calc(100vw - 24px)" role="dialog" aria-labelledby="reset-title">
      <div class="modal-header"><span id="reset-title">Git Reset</span><button class="modal-close" id="reset-close" aria-label="Close">×</button></div>
      <div class="modal-body"><div class="dialog-stack">
        <div class="dialog-hint">This will reset the current branch head to the selected commit, and update the working tree and the index according to the selected mode:</div>
        <div class="dialog-hint"><code>${escapeHtml(commit.shortHash)}</code> "${escapeHtml(commit.subject)}" by ${escapeHtml(commit.authorName)}</div>
        <div class="reset-modes" role="radiogroup" aria-label="Reset mode">
          ${modes.map((mode) => `
            <label class="reset-mode">
              <input type="radio" name="reset-mode" value="${mode.value}" ${mode.value === "mixed" ? "checked" : ""}>
              <span class="reset-mode-label">${mode.label}</span>
              <span class="reset-mode-description">${escapeHtml(mode.description)}</span>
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
  const update = () => {
    const hard = selectedMode() === "hard";
    confirm.textContent = hard ? "Hard Reset" : "Reset";
    confirm.classList.toggle("danger", hard);
  };
  overlay.querySelectorAll('input[name="reset-mode"]').forEach((input) => input.addEventListener("change", update));
  const close = () => overlay.remove();
  overlay.addEventListener("keydown", (event) => {
    if (event.key === "Escape") close();
  });
  confirm.addEventListener("click", () => {
    vscode.postMessage({ type: "reset-to-commit-with-mode", hash: commit.hash, mode: selectedMode() });
    close();
  });
  overlay.querySelector("#reset-cancel")?.addEventListener("click", close);
  overlay.querySelector("#reset-close")?.addEventListener("click", close);
  update();
  overlay.querySelector<HTMLInputElement>('input[name="reset-mode"]:checked')?.focus();
}

function showBranchContextMenu(e: MouseEvent, branchName: string): void {
  removeContextMenu();
  const branchInfo = state.branches.find((b) => b.name === branchName);
  const isRemote = !!branchInfo?.remote;
  const isCurrent = branchInfo?.current === true;
  const current = state.currentBranch;
  const quoted = (name: string) => `'${name}'`;
  const pushRemote = getUpstreamRemote(branchInfo?.upstream) || "origin";
  const items: MenuItem[] = [];

  // Git.Branch.Backend.Checkout
  if (!isCurrent) {
    items.push({
      label: "Checkout",
      icon: "↧",
      action: () => vscode.postMessage({ type: "checkout-branch", name: branchName }),
    });
  }
  items.push({
    label: `New Branch from ${quoted(branchName)}…`,
    icon: "+",
    action: () => vscode.postMessage({ type: "new-branch-from-branch", from: branchName }),
  });
  if (!isCurrent && current) {
    items.push({
      label: `Checkout and Rebase onto ${quoted(current)}`,
      icon: "↻",
      action: () => vscode.postMessage({ type: "checkout-and-rebase", name: branchName }),
    });
  }

  // Git.Branch.Backend
  if (!isCurrent && current) {
    items.push(
      { kind: "separator" },
      {
        label: `Compare with ${quoted(current)}`,
        icon: "⇆",
        action: () => vscode.postMessage({ type: "compare-with-current", name: branchName }),
      },
      {
        label: "Show Diff with Working Tree",
        icon: "⇆",
        action: () => vscode.postMessage({ type: "compare-with-local", hash: branchName }),
      },
      { kind: "separator" },
      {
        label: `Rebase ${quoted(current)} onto ${quoted(branchName)}`,
        icon: "↻",
        action: () => vscode.postMessage({ type: "rebase-onto", name: branchName }),
      },
      {
        label: `Merge ${quoted(branchName)} into ${quoted(current)}`,
        icon: "⤳",
        action: () => showMergeOptionsDialog(branchName),
      },
    );
  }

  items.push({ kind: "separator" });
  if (isRemote) {
    if (current) {
      const slash = branchName.indexOf("/");
      const pull = (strategy: "rebase" | "merge") =>
        vscode.postMessage({
          type: "pull-with-options",
          remote: branchName.slice(0, slash),
          branch: branchName.slice(slash + 1),
          strategy,
        });
      items.push(
        { label: `Pull into ${quoted(current)} Using Rebase`, action: () => pull("rebase") },
        { label: `Pull into ${quoted(current)} Using Merge`, action: () => pull("merge") },
      );
    }
  } else {
    if (branchInfo?.upstream) {
      items.push({
        label: "Update",
        icon: "↓",
        action: () => vscode.postMessage({ type: "update-branch", name: branchName, strategy: "merge" }),
      });
    }
    items.push({
      label: "Push…",
      icon: "↑",
      kbd: isCurrent ? "⌘⇧K" : undefined,
      action: () =>
        vscode.postMessage({
          type: "fetch-push-preview",
          remote: pushRemote,
          branch: branchName,
          upstream: branchInfo?.upstream,
        }),
    });
    items.push(
      { kind: "separator" },
      {
        label: "Rename…",
        icon: "✎",
        action: () => vscode.postMessage({ type: "rename-branch-dialog", name: branchName }),
      },
    );
  }

  if (!isCurrent) {
    items.push({
      label: "Delete",
      icon: "✕",
      danger: true,
      action: async () => {
        if (!isRemote) {
          // Like IntelliJ: no confirmation, the notification offers Restore.
          vscode.postMessage({ type: "delete-branch", name: branchName, force: false });
          return;
        }
        const remote = branchInfo?.remote || "origin";
        const shortName = branchName.replace(/^[^/]+\//, "");
        const confirmed = await showDangerConfirmDialog({
          title: "Delete remote branch?",
          primaryLabel: "Delete",
          message: "This permanently deletes the remote branch",
          ref: `${remote}/${shortName}`,
        });
        if (!confirmed) return;
        vscode.postMessage({ type: "delete-remote-branch", name: shortName, remote });
      },
    });
  }

  const branchGlyph = isRemote ? "⇡" : "⎇";
  showContextMenu(e.clientX, e.clientY, items, {
    caption: isRemote ? "Remote Branch" : "Local Branch",
    branch: `${branchGlyph} ${branchName}`,
  });
}

type MenuItem =
  | {
      kind?: "item";
      label: string;
      icon?: string;
      kbd?: string;
      danger?: boolean;
      disabled?: boolean;
      submenuArrow?: boolean;
      action: () => void;
    }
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
  const codicon = GLYPH_TO_CODICON[icon];
  if (codicon) return `<span class="codicon codicon-${codicon}"></span>`;
  return escapeHtml(icon);
}

function glyphPrefixToHtml(value: string): string {
  const m = value.match(/^([⎇⇡▷↧↥↑↶⌶⧉⇆⌘+✎✕⤳↻→⌖])\s*(.*)$/);
  if (m && GLYPH_TO_CODICON[m[1]]) {
    return `<span class="codicon codicon-${GLYPH_TO_CODICON[m[1]]}"></span>${escapeHtml(m[2])}`;
  }
  return escapeHtml(value);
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
  }
  const menu = document.createElement("div");
  menu.className = "context-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", header?.caption || "Actions");
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;

  if (header) {
    const headerEl = document.createElement("div");
    headerEl.className = "context-menu-header";
    if (header.hash || header.subject) {
      if (header.hash) {
        const badge = document.createElement("span");
        badge.className = "hash-badge";
        badge.textContent = header.hash;
        headerEl.appendChild(badge);
      }
      if (header.subject) {
        const subj = document.createElement("span");
        subj.className = "header-subject";
        subj.textContent = header.subject;
        headerEl.appendChild(subj);
      }
    } else if (header.caption || header.branch) {
      headerEl.classList.add("vertical");
      if (header.caption) {
        const cap = document.createElement("div");
        cap.className = "header-caption";
        cap.textContent = header.caption;
        headerEl.appendChild(cap);
      }
      if (header.branch) {
        const br = document.createElement("div");
        br.className = "header-branch";
        br.innerHTML = glyphPrefixToHtml(header.branch);
        headerEl.appendChild(br);
      }
    }
    menu.appendChild(headerEl);
  }

  for (const item of items) {
    if ("kind" in item && item.kind === "separator") {
      const sep = document.createElement("div");
      sep.className = "context-menu-separator";
      menu.appendChild(sep);
      continue;
    }
    if ("kind" in item && item.kind === "group") {
      const g = document.createElement("div");
      g.className = "context-menu-group-title";
      g.textContent = item.label;
      menu.appendChild(g);
      continue;
    }
    // Legacy separator sentinel
    if (!("kind" in item) && (item as LegacyMenuItem).label === "─") {
      const sep = document.createElement("div");
      sep.className = "context-menu-separator";
      menu.appendChild(sep);
      continue;
    }
    // Item (kind === "item" or legacy)
    const it = item as Extract<MenuItem, { action: () => void }> | LegacyMenuItem;
    const isExtended = "kind" in it || "icon" in it || "kbd" in it || "danger" in it || "disabled" in it || "submenuArrow" in it;
    const danger = isExtended && (it as { danger?: boolean }).danger === true;
    const disabled = isExtended && (it as { disabled?: boolean }).disabled === true;
    const icon = isExtended ? (it as { icon?: string }).icon : undefined;
    const kbd = isExtended ? (it as { kbd?: string }).kbd : undefined;
    const submenuArrow = isExtended
      ? (it as { submenuArrow?: boolean }).submenuArrow === true
      : false;

    const el = document.createElement("div");
    el.className = "context-menu-item" + (danger ? " danger" : "") + (disabled ? " disabled" : "");
    el.setAttribute("role", "menuitem");
    el.setAttribute("tabindex", "-1");
    if (disabled) el.setAttribute("aria-disabled", "true");

    const iconSpan = document.createElement("span");
    iconSpan.className = "menu-icon";
    iconSpan.innerHTML = iconToHtml(icon);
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

    if (submenuArrow) {
      const arrow = document.createElement("span");
      arrow.className = "menu-arrow";
      arrow.textContent = "›";
      el.appendChild(arrow);
    }

    el.addEventListener("mousedown", (e) => {
      e.stopPropagation(); // prevent document mousedown from removing menu before action runs
      if (disabled) return;
      removeContextMenu();
      it.action();
    });
    menu.appendChild(el);
  }

  document.body.appendChild(menu);
  clampContextMenuToViewport(menu, x, y);
  menu.querySelector<HTMLElement>(".context-menu-item:not(.disabled)")?.focus();
  // Use mousedown (not click) so dismissal works even if DOM is rebuilt during the event
  document.addEventListener("mousedown", removeContextMenu, { once: true });
  document.addEventListener("keydown", _onContextMenuKeyDown);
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
  if (e.key === "Escape") {
    removeContextMenu();
    e.preventDefault();
    return;
  }
  const menu = document.querySelector<HTMLElement>(".context-menu");
  if (!menu) return;
  const items = Array.from(menu.querySelectorAll<HTMLElement>(".context-menu-item:not(.disabled)"));
  if (items.length === 0) return;
  const current = items.indexOf(document.activeElement as HTMLElement);
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    const delta = e.key === "ArrowDown" ? 1 : -1;
    items[(current + delta + items.length) % items.length].focus();
    e.preventDefault();
  } else if (e.key === "Home" || e.key === "End") {
    items[e.key === "Home" ? 0 : items.length - 1].focus();
    e.preventDefault();
  } else if (e.key === "Enter" || e.key === " ") {
    const target = current >= 0 ? items[current] : items[0];
    target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    e.preventDefault();
  } else if (e.key === "Tab") {
    removeContextMenu();
  }
}

function removeContextMenu(): void {
  document.querySelector(".context-menu")?.remove();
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

  document.getElementById("branch-filter")?.addEventListener("change", (e) => {
    state.filter.branch = (e.target as HTMLSelectElement).value || undefined;
    vscode.postMessage({ type: "fetch-log", filter: state.filter });
  });

  document.getElementById("user-filter")?.addEventListener("change", (e) => {
    state.filter.author = (e.target as HTMLSelectElement).value || undefined;
    vscode.postMessage({ type: "fetch-log", filter: state.filter });
  });

  document.getElementById("paths-filter")?.addEventListener("input", (e) => {
    const value = (e.target as HTMLInputElement).value;
    state.filter.paths = value ? [value] : undefined;
    fetchFilteredLog();
  });

  document.getElementById("date-filter")?.addEventListener("change", (e) => {
    const val = (e.target as HTMLSelectElement).value;
    const now = new Date();
    switch (val) {
      case "today":
        state.filter.dateFrom = new Date(
          now.getFullYear(),
          now.getMonth(),
          now.getDate(),
        ).toISOString();
        break;
      case "week": {
        const d = new Date(now);
        d.setDate(d.getDate() - 7);
        state.filter.dateFrom = d.toISOString();
        break;
      }
      case "month": {
        const d = new Date(now);
        d.setMonth(d.getMonth() - 1);
        state.filter.dateFrom = d.toISOString();
        break;
      }
      default:
        state.filter.dateFrom = undefined;
    }
    vscode.postMessage({ type: "fetch-log", filter: state.filter });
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

  document.getElementById("btn-clear-filters")?.addEventListener("click", () => {
    state.filter = { sortOrder: state.filter.sortOrder || "topo" };
    state.selectedBranch = "";
    persistUiState();
    vscode.postMessage({ type: "fetch-log", filter: state.filter });
    render();
  });

  document.getElementById("btn-presentation")?.addEventListener("click", (e) => {
    showPresentationMenu(e.currentTarget as HTMLElement);
  });

  document.getElementById("btn-more-actions")?.addEventListener("click", (e) => {
    showMoreActionsMenu(e.currentTarget as HTMLElement);
  });

  document.getElementById("btn-clear-branch")?.addEventListener("click", () => {
    state.filter.branch = undefined;
    vscode.postMessage({ type: "fetch-log", filter: state.filter });
    render();
  });
  document.getElementById("btn-clear-author")?.addEventListener("click", () => {
    state.filter.author = undefined;
    vscode.postMessage({ type: "fetch-log", filter: state.filter });
    render();
  });
  document.getElementById("btn-clear-date")?.addEventListener("click", () => {
    state.filter.dateFrom = undefined;
    state.filter.dateTo = undefined;
    vscode.postMessage({ type: "fetch-log", filter: state.filter });
    render();
  });

  document.getElementById("btn-sort")?.addEventListener("click", () => {
    state.filter.sortOrder =
      state.filter.sortOrder === "date" ? "topo" : "date";
    vscode.postMessage({ type: "fetch-log", filter: state.filter });
    render();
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

  // File history exit button
  document
    .getElementById("btn-exit-file-history")
    ?.addEventListener("click", () => {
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

function showPresentationMenu(anchor: HTMLElement): void {
  anchor.setAttribute("aria-expanded", "true");
  const rect = anchor.getBoundingClientRect();
  showContextMenu(rect.right, rect.bottom, [
    {
      label: `${state.filter.sortOrder === "date" ? "✓ " : ""}Sort by Commit Date`,
      action: () => {
        state.filter.sortOrder = state.filter.sortOrder === "date" ? "topo" : "date";
        vscode.postMessage({ type: "fetch-log", filter: state.filter });
        render();
      },
    },
    {
      label: `${state.compactRefs ? "✓ " : ""}Compact References`,
      action: () => {
        state.compactRefs = !state.compactRefs;
        persistUiState();
        renderCommitList();
      },
    },
    {
      label: `${state.refsVisible ? "✓ " : ""}Show Refs`,
      action: () => {
        state.refsVisible = !state.refsVisible;
        persistUiState();
        render();
      },
    },
    {
      label: `${state.detailsVisible ? "✓ " : ""}Show Commit Details`,
      action: () => {
        state.detailsVisible = !state.detailsVisible;
        persistUiState();
        render();
      },
    },
    { kind: "separator" },
    { kind: "group", label: "Columns" },
    {
      label: `${state.showAuthorColumn ? "✓ " : ""}Author`,
      action: () => {
        state.showAuthorColumn = !state.showAuthorColumn;
        persistUiState();
        renderCommitList();
      },
    },
    {
      label: `${state.showDateColumn ? "✓ " : ""}Date`,
      action: () => {
        state.showDateColumn = !state.showDateColumn;
        persistUiState();
        renderCommitList();
      },
    },
    {
      label: `${state.fileViewMode === "tree" ? "✓ " : ""}Tree View for Changes`,
      action: () => {
        state.fileViewMode = state.fileViewMode === "tree" ? "flat" : "tree";
        persistUiState();
        renderCommitDetail();
      },
    },
    { kind: "separator" },
    {
      label: `${state.cherryHighlightEnabled ? "✓ " : ""}Highlight Cherry-Picked Commits`,
      action: () => toggleCherryHighlight(),
    },
  ]);
}

function toggleCherryHighlight(): void {
  if (state.cherryHighlightEnabled) {
    state.cherryHighlightEnabled = false;
    state.cherryHighlightBranch = "";
    state.cherryPickedHashes = new Set();
    render();
    return;
  }
  const branches = state.branches
    .filter((branch) => branch.name !== state.currentBranch)
    .map((branch) => branch.name);
  if (branches.length > 0) showCherryBranchPicker(branches);
}

function showMoreActionsMenu(anchor: HTMLElement): void {
  anchor.setAttribute("aria-expanded", "true");
  const rect = anchor.getBoundingClientRect();
  const items: MenuItem[] = [
    { kind: "group", label: "Repository" },
    { label: "Fetch", icon: "↓", action: () => vscode.postMessage({ type: "quick-fetch" }) },
    { label: "Pull", icon: "↧", action: () => vscode.postMessage({ type: "quick-pull" }) },
    { label: "Pull with Options…", action: () => showPullOptionsDialog() },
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
    { label: "Merge into Current…", icon: "⤳", action: () => showMergeBranchPicker() },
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

function showPullOptionsDialog(): void {
  const branchInfo = state.branches.find(
    (branch) => branch.name === state.currentBranch && !branch.remote,
  );
  const upstream = branchInfo?.upstream || "";
  const defaultRemote = getUpstreamRemote(upstream) || "origin";
  const defaultBranch = upstream.includes("/")
    ? upstream.slice(upstream.indexOf("/") + 1)
    : state.currentBranch;
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal-dialog" style="width:420px;max-width:calc(100vw - 24px)">
      <div class="modal-header"><span>Pull</span><button class="modal-close" id="btn-close-pull-options">×</button></div>
      <div class="modal-body">
        <div class="dialog-stack">
          <div class="dialog-cols">
            <div class="dialog-col"><label class="dialog-label" for="pull-remote">Remote</label><input class="dialog-input" id="pull-remote" value="${escapeHtml(defaultRemote)}"></div>
            <div class="dialog-col"><label class="dialog-label" for="pull-branch">Branch</label><input class="dialog-input" id="pull-branch" value="${escapeHtml(defaultBranch || "")}"></div>
          </div>
          <div><label class="dialog-label" for="pull-strategy">Update Method</label>
            <select class="dialog-input" id="pull-strategy">
              <option value="merge">Merge</option>
              <option value="rebase">Rebase</option>
              <option value="ff-only">Fast-forward only</option>
            </select>
          </div>
          <div class="dialog-hint">Pulls the selected remote branch into <code>${escapeHtml(state.currentBranch || "HEAD")}</code>.</div>
        </div>
      </div>
      <div class="modal-footer"><button class="btn btn-primary" id="btn-do-pull-options">Pull</button><button class="btn" id="btn-cancel-pull-options">Cancel</button></div>
    </div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.querySelector("#btn-close-pull-options")?.addEventListener("click", close);
  overlay.querySelector("#btn-cancel-pull-options")?.addEventListener("click", close);
  overlay.querySelector("#btn-do-pull-options")?.addEventListener("click", () => {
    const remote = (overlay.querySelector("#pull-remote") as HTMLInputElement).value.trim();
    const branch = (overlay.querySelector("#pull-branch") as HTMLInputElement).value.trim();
    const strategy = (overlay.querySelector("#pull-strategy") as HTMLSelectElement).value as "merge" | "rebase" | "ff-only";
    vscode.postMessage({
      type: "pull-with-options",
      remote: remote || undefined,
      branch: branch || undefined,
      strategy,
    });
    close();
  });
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
    } else if (event.key === "ArrowDown") {
      document.querySelector<HTMLElement>(".branch-tree .tree-node-label")?.focus();
      event.preventDefault();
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
  if (detailsHandle && detailPanel) {
    setupVerticalResize(detailsHandle, detailPanel);
  }
}

function setupResponsiveLayout(): void {
  _layoutResizeObserver?.disconnect();
  const main = document.querySelector<HTMLElement>(".log-main");
  if (!main || typeof ResizeObserver === "undefined") return;
  const apply = () => {
    const width = main.getBoundingClientRect().width;
    main.classList.toggle("toolbar-compact", width < 600);
    main.classList.toggle("toolbar-very-compact", width < 460);
  };
  apply();
  _layoutResizeObserver = new ResizeObserver(apply);
  _layoutResizeObserver.observe(main);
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

function setupVerticalResize(handle: HTMLElement, panel: HTMLElement): void {
  let startY = 0;
  let startHeight = 0;

  const applyHeight = (height: number) => {
    const bounds = getDetailsHeightBounds();
    const nextHeight = Math.max(bounds.min, Math.min(bounds.max, height));
    panel.style.height = `${nextHeight}px`;
    panel.style.minHeight = `${nextHeight}px`;
    panel.style.maxHeight = `${nextHeight}px`;
    handle.setAttribute("aria-valuemax", String(bounds.max));
    handle.setAttribute("aria-valuenow", String(Math.round(nextHeight)));
    state.detailsHeight = nextHeight;
    return nextHeight;
  };

  const onMouseMove = (e: MouseEvent) => {
    applyHeight(startHeight + startY - e.clientY);
  };
  const onMouseUp = () => {
    document.removeEventListener("mousemove", onMouseMove);
    document.removeEventListener("mouseup", onMouseUp);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    persistUiState();
  };
  handle.addEventListener("mousedown", (e: MouseEvent) => {
    startY = e.clientY;
    startHeight = panel.getBoundingClientRect().height;
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
    e.preventDefault();
  });
  handle.addEventListener("keydown", (event) => {
    const bounds = getDetailsHeightBounds();
    let next: number | null = null;
    if (event.key === "ArrowUp") next = panel.getBoundingClientRect().height + 8;
    else if (event.key === "ArrowDown") next = panel.getBoundingClientRect().height - 8;
    else if (event.key === "Home") next = bounds.max;
    else if (event.key === "End") next = bounds.min;
    if (next === null) return;
    applyHeight(next);
    persistUiState();
    event.preventDefault();
  });
}

function getDetailsHeightBounds(): { min: number; max: number } {
  const min = 60;
  const operationHeight = state.operationState.type === "none" ? 0 : 35;
  const max = Math.max(
    min,
    window.innerHeight - 30 - operationHeight - 4 - 64,
  );
  return { min, max };
}

function getRenderedDetailsHeight(): number {
  const bounds = getDetailsHeightBounds();
  return Math.max(
    bounds.min,
    Math.min(bounds.max, state.detailsHeight || 210),
  );
}

function applyRenderedDetailsHeight(): void {
  const panel = document.getElementById("detail-panel");
  if (!panel) return;
  const height = getRenderedDetailsHeight();
  panel.style.height = `${height}px`;
  panel.style.minHeight = `${height}px`;
  panel.style.maxHeight = `${height}px`;
  const handle = document.getElementById("resize-details");
  const bounds = getDetailsHeightBounds();
  handle?.setAttribute("aria-valuemax", String(bounds.max));
  handle?.setAttribute("aria-valuenow", String(Math.round(height)));
}

window.addEventListener("resize", applyRenderedDetailsHeight);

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

function formatDate(timestamp: number): string {
  const date = new Date(timestamp * 1000);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
  const time = `${date.getHours().toString().padStart(2, "0")}:${date.getMinutes().toString().padStart(2, "0")}`;

  if (diffDays === 0) return `Today ${time}`;
  if (diffDays === 1) return `Yesterday ${time}`;
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} ${time}`;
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

function renderOperationBanner(): void {
  const container = document.getElementById("operation-banner");
  if (!container) return;

  if (state.operationState.type === "none") {
    container.innerHTML = "";
    return;
  }

  const opType = state.operationState.type;
  const detail = state.operationState.detail || "";
  const labels: Record<string, string> = {
    merge: "Merging",
    rebase: "Rebasing",
    "cherry-pick": "Cherry-Picking",
    revert: "Reverting",
  };
  const label = labels[opType] || opType;
  const hasConflicts = state.conflictFiles.length > 0;
  const conflictsButton = hasConflicts
    ? `<button class="op-btn" id="op-view-conflicts">View ${state.conflictFiles.length} Conflict${state.conflictFiles.length === 1 ? "" : "s"}</button>`
    : "";
  const continueDisabled = hasConflicts
    ? ' disabled aria-disabled="true"'
    : "";
  const resolveConflictsHint = hasConflicts
    ? '<span class="op-hint">Resolve all conflicts to continue</span>'
    : "";

  let buttons = "";
  if (opType === "rebase") {
    buttons = `
      ${resolveConflictsHint}
      <button class="op-btn" id="op-continue"${continueDisabled}>Continue</button>
      <button class="op-btn" id="op-skip">Skip</button>
      <button class="op-btn op-btn-danger" id="op-abort">Abort</button>
    `;
  } else if (opType === "cherry-pick") {
    buttons = `
      ${resolveConflictsHint}
      <button class="op-btn" id="op-continue"${continueDisabled}>Continue</button>
      <button class="op-btn op-btn-danger" id="op-abort">Abort</button>
    `;
  } else if (opType === "merge") {
    buttons = hasConflicts
      ? `<span class="op-hint">Resolve all conflicts to complete merge</span><button class="op-btn op-btn-danger" id="op-abort">Abort Merge</button>`
      : `<button class="op-btn" id="op-complete">Complete Merge</button><button class="op-btn op-btn-danger" id="op-abort">Abort Merge</button>`;
  } else if (opType === "revert") {
    buttons = `<button class="op-btn op-btn-danger" id="op-abort">Abort Revert</button>`;
  }

  container.innerHTML = `
    <div class="operation-banner op-${opType}" role="status" aria-live="polite">
      <span class="op-label">⚠ ${label}${detail ? ": " + escapeHtml(detail) : ""} in progress</span>
      <div class="op-actions">${conflictsButton}${buttons}</div>
    </div>
  `;

  document.getElementById("op-continue")?.addEventListener("click", () => {
    vscode.postMessage({ type: `${opType}-continue` as any });
  });
  document.getElementById("op-view-conflicts")?.addEventListener("click", () => {
    state.showingConflicts = true;
    state.detailsVisible = true;
    persistUiState();
    showConflictFiles(state.conflictFiles);
  });
  document.getElementById("op-skip")?.addEventListener("click", () => {
    vscode.postMessage({ type: "rebase-skip" });
  });
  document.getElementById("op-complete")?.addEventListener("click", () => {
    vscode.postMessage({ type: "complete-merge" });
  });
  document.getElementById("op-abort")?.addEventListener("click", () => {
    vscode.postMessage({ type: `${opType}-abort` as any });
  });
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

  // Stash push
  document.getElementById("btn-stash-push")?.addEventListener("click", () => {
    vscode.postMessage({ type: "stash-all-dialog" });
  });

  // Stash clear
  document.getElementById("btn-stash-clear")?.addEventListener("click", async () => {
    const confirmed = await showDangerConfirmDialog({
      title: "Delete all stashes?",
      primaryLabel: "Delete All",
      message: "This permanently deletes every stash in this repository.",
    });
    if (confirmed) vscode.postMessage({ type: "stash-clear" });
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

  container.querySelectorAll(".stash-drop-btn").forEach((el) => {
    el.addEventListener("click", async (e) => {
      e.stopPropagation();
      const index = parseInt((el as HTMLElement).dataset.index!, 10);
      const hash = (el as HTMLElement).dataset.hash;
      const confirmed = await showDangerConfirmDialog({
        title: "Drop stash?",
        primaryLabel: "Drop",
        message: "This permanently deletes",
        ref: `stash@{${index}}`,
      });
      if (confirmed) vscode.postMessage({ type: "stash-drop", index, hash });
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

function showStashContextMenu(e: MouseEvent, index: number): void {
  removeContextMenu();
  const hash = state.stashes.find((stash) => stash.index === index)?.hash;
  const items: MenuItem[] = [
    { kind: "group", label: "Apply" },
    {
      label: "Apply Stash",
      icon: "↧",
      action: () => vscode.postMessage({ type: "stash-apply", index, hash }),
    },
    {
      label: "Pop Stash",
      icon: "↥",
      action: () => vscode.postMessage({ type: "stash-pop", index, hash }),
    },
    { kind: "separator" },
    {
      label: "Drop Stash",
      icon: "✕",
      danger: true,
      action: async () => {
        const confirmed = await showDangerConfirmDialog({
          title: "Drop stash?",
          primaryLabel: "Drop",
          message: "This permanently deletes",
          ref: `stash@{${index}}`,
        });
        if (confirmed) vscode.postMessage({ type: "stash-drop", index, hash });
      },
    },
  ];
  showContextMenu(e.clientX, e.clientY, items);
}

// ── Tag Context Menu ──

function showTagContextMenu(e: MouseEvent, tagName: string): void {
  removeContextMenu();
  const items: MenuItem[] = [
    {
      label: "Checkout Tag",
      icon: "↧",
      action: () =>
        vscode.postMessage({ type: "checkout-branch", name: tagName }),
    },
    { kind: "separator" },
    { kind: "group", label: "Push" },
    {
      label: "Push Tag to Remote",
      icon: "↑",
      action: () =>
        vscode.postMessage({
          type: "push-tag",
          name: tagName,
          remote: state.currentBranch
            ? getUpstreamRemote(
                state.branches.find((b) => b.name === state.currentBranch)
                  ?.upstream,
              ) || "origin"
            : "origin",
        }),
    },
    {
      label: "Push All Tags",
      icon: "↑",
      action: () =>
        vscode.postMessage({
          type: "push-all-tags",
          remote: state.currentBranch
            ? getUpstreamRemote(
                state.branches.find((b) => b.name === state.currentBranch)
                  ?.upstream,
              ) || "origin"
            : "origin",
        }),
    },
    { kind: "separator" },
    {
      label: "Delete Tag",
      icon: "✕",
      danger: true,
      action: async () => {
        const confirmed = await showDangerConfirmDialog({
          title: "Delete tag?",
          primaryLabel: "Delete",
          message: "This permanently deletes tag",
          ref: tagName,
        });
        if (confirmed) vscode.postMessage({ type: "delete-tag", name: tagName });
      },
    },
  ];
  showContextMenu(e.clientX, e.clientY, items, {
    caption: "Tag",
    branch: `⌖ ${tagName}`,
  });
}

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

function renderComparePanel(cmp: NonNullable<typeof state.compare>): string {
  const total = cmp.onlyInBranch.length + cmp.onlyInOther.length;
  return `
    <div class="commit-list-panel cmp-panel">
      <div class="cmp-summary">
        Comparing
        <span class="cmp-branch-current">${escapeHtml(cmp.branch)}</span>
        ↔
        <span class="cmp-branch-other">${escapeHtml(cmp.otherBranch)}</span>
        <span class="cmp-summary-count">${total} diverging commit${total === 1 ? "" : "s"}</span>
      </div>
      <div class="cmp-split">
        ${renderComparePane(
          "top",
          `Commits that exist in <strong>${escapeHtml(cmp.branch)}</strong> but don&#39;t exist in <strong>${escapeHtml(cmp.otherBranch)}</strong>`,
          cmp.onlyInBranch,
          cmp.topFilter,
          cmp.topUser,
          cmp.topDate,
          cmp.selectedHash,
        )}
        <div class="cmp-pane-resize" id="resize-compare-panes" role="separator" tabindex="0" aria-orientation="horizontal" aria-label="Resize comparison panes" aria-valuemin="25" aria-valuemax="75" aria-valuenow="${Math.round(state.compareSplitPercent)}"></div>
        ${renderComparePane(
          "bottom",
          `Commits that exist in <strong>${escapeHtml(cmp.otherBranch)}</strong> but don&#39;t exist in <strong>${escapeHtml(cmp.branch)}</strong>`,
          cmp.onlyInOther,
          cmp.bottomFilter,
          cmp.bottomUser,
          cmp.bottomDate,
          cmp.selectedHash,
        )}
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
  titleHtml: string,
  commits: CommitInfo[],
  filter: string,
  user: string,
  datePreset: "" | "today" | "week" | "month",
  selectedHash: string | null,
): string {
  const filtered = filterCompareCommits(commits, filter, user, datePreset);
  const users = Array.from(new Set(commits.map((commit) => commit.authorName))).sort((a, b) => a.localeCompare(b));
  const hasFilter = Boolean(filter || user || datePreset);
  const paneHasSelection = filtered.some((commit) => commit.hash === selectedHash);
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
        </div>
        <div class="cmp-toolbar-spacer"></div>
        <button class="icon-btn cmp-pane-refresh" data-pane="${paneId}" title="Refresh comparison">
          <span class="codicon codicon-refresh"></span>
        </button>
      </div>
      <div class="cmp-pane-header">
        <span class="cmp-pane-title">${titleHtml}</span>
        <span class="cmp-pane-count">${filtered.length}${hasFilter ? `/${commits.length}` : ""}</span>
      </div>
      ${
        filtered.length === 0
          ? `<div class="cmp-pane-empty">${
              hasFilter
                ? "No commits match the filter"
                : "No diverging commits"
            }</div>`
          : (() => {
              // Single-lane graph column: each pane shows a linear sequence of
              // diverged commits, so we draw a hollow dot + connector lines
              // matching the main log graph's visual language.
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
              return `
        <div class="cmp-pane-list-header">
          <span class="cmp-col-graph" aria-label="Graph"></span>
          <span class="cmp-col-hash">Hash</span>
          <span class="cmp-col-subject">Subject</span>
          <span class="cmp-col-author">Author</span>
          <span class="cmp-col-date">Date</span>
        </div>
        <div class="cmp-pane-body" data-pane-body="${paneId}" role="listbox" aria-label="Diverging commits">
          ${filtered
            .map((c, i) => {
              const date = formatDate(c.authorTimestamp);
              const isSel = selectedHash === c.hash;
              return `
                <div class="cmp-commit-row${isSel ? " selected" : ""}" data-hash="${escapeHtml(c.hash)}" title="${escapeHtml(c.subject)}" role="option" aria-selected="${isSel}" tabindex="${isSel || (!paneHasSelection && i === 0) ? "0" : "-1"}">
                  <span class="cmp-col-graph">${renderGraphCell(i)}</span>
                  <span class="cmp-col-hash">${escapeHtml(c.shortHash)}</span>
                  <span class="cmp-col-subject">${escapeHtml(c.subject)}</span>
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
      ? renderComparePane(
          "top",
          `Commits that exist in <strong>${escapeHtml(cmp.branch)}</strong> but don&#39;t exist in <strong>${escapeHtml(cmp.otherBranch)}</strong>`,
          cmp.onlyInBranch,
          cmp.topFilter,
          cmp.topUser,
          cmp.topDate,
          cmp.selectedHash,
        )
      : renderComparePane(
          "bottom",
          `Commits that exist in <strong>${escapeHtml(cmp.otherBranch)}</strong> but don&#39;t exist in <strong>${escapeHtml(cmp.branch)}</strong>`,
          cmp.onlyInOther,
          cmp.bottomFilter,
          cmp.bottomUser,
          cmp.bottomDate,
          cmp.selectedHash,
        );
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

function renderBranchesContaining(): void {
  const el = document.getElementById("branches-containing");
  if (!el || !state.selectedCommit) return;
  const branches = state.branchesContaining[state.selectedCommit.hash];
  if (!branches || branches.length === 0) {
    el.innerHTML = "";
    return;
  }
  el.innerHTML = `<div class="detail-branches-containing">In ${branches.length} branch${branches.length > 1 ? "es" : ""}: ${branches.map((b) => `<span class="ref-tag ref-local">${escapeHtml(b)}</span>`).join(" ")}</div>`;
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
  return /^[a-f0-9]{8,40}$/i.test(ref) ? ref.substring(0, 8) : ref;
}

// ── Git Console ──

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
            <span class="console-time">${new Date(e.timestamp).toLocaleTimeString()}</span>
            <span class="console-cmd">$ ${escapeHtml(e.command)}</span>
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

function highlightText(text: string, query: string): string {
  if (!query) return escapeHtml(text);
  const escaped = escapeHtml(text);
  const queryEscaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  try {
    return escaped.replace(
      new RegExp(`(${queryEscaped})`, "gi"),
      '<mark class="search-highlight">$1</mark>',
    );
  } catch {
    return escaped;
  }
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

// ── Feature 6: Interactive Rebase Dialog ──

const REBASE_ACTIONS: Array<{ value: RebaseEntry["action"]; label: string }> = [
  { value: "pick", label: "Pick" },
  { value: "edit", label: "Stop to Edit" },
  { value: "reword", label: "Reword" },
  { value: "squash", label: "Squash" },
  { value: "fixup", label: "Fixup" },
  { value: "drop", label: "Drop" },
];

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

function renderRebaseEntriesHtml(): string {
  const targets = rebaseMessageTargets(state.rebaseEntries);
  return state.rebaseEntries
    .map((e, i) => {
      const target = targets.get(i);
      const folded = e.action === "squash" || e.action === "fixup";
      return `
        <div class="rebase-entry${e.action === "drop" ? " rebase-entry-dropped" : ""}${folded ? " rebase-entry-folded" : ""}" data-index="${i}" draggable="true" tabindex="0" aria-label="Commit ${escapeHtml(e.hash.substring(0, 8))}: ${escapeHtml(e.subject)}. Use Up and Down arrows to reorder.">
          <span class="rebase-drag-handle codicon codicon-gripper" aria-hidden="true"></span>
          <select class="rebase-action-select" data-index="${i}" aria-label="Action for ${escapeHtml(e.hash.substring(0, 8))}: ${escapeHtml(e.subject)}">
            ${REBASE_ACTIONS.map((action) => `<option value="${action.value}" ${e.action === action.value ? "selected" : ""}>${action.label}</option>`).join("")}
          </select>
          <span class="rebase-hash">${e.hash.substring(0, 8)}</span>
          <span class="rebase-subject">${escapeHtml(e.subject)}</span>
        </div>
        ${target === undefined ? "" : `
          <div class="rebase-message-editor" data-index="${i}">
            <label class="dialog-label" for="rebase-message-${i}">${target.squashed ? "Message for the squashed commit" : "New commit message"}</label>
            <textarea class="dialog-textarea rebase-message" id="rebase-message-${i}" data-index="${i}" rows="4">${escapeHtml(e.newMessage ?? target.defaultMessage)}</textarea>
          </div>
        `}`;
    })
    .join("");
}

function showInteractiveRebaseDialog(): void {
  removeContextMenu();
  document.getElementById("rebase-dialog")?.remove();
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "rebase-dialog";
  overlay.innerHTML = `
    <div class="modal-dialog rebase-dialog">
      <div class="modal-header">
        <span>Rebasing Commits</span>
        <button class="icon-btn" id="btn-close-rebase" aria-label="Close"><span class="codicon codicon-close"></span></button>
      </div>
      <div class="modal-body">
        <div class="dialog-stack">
          <div>
            <div class="dialog-section-title">
              <span>${state.rebaseOnto ? `Onto ${escapeHtml(state.rebaseOnto.substring(0, 8))}` : "From the root commit"}</span>
              <button class="dialog-link" id="btn-reset-rebase" type="button">Reset</button>
              <span class="accent-count">${state.rebaseEntries.length}</span>
            </div>
            <div class="dialog-list rebase-entries" id="rebase-entries">${renderRebaseEntriesHtml()}</div>
            <div class="dialog-validation" id="rebase-validation" role="alert"></div>
          </div>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-primary" id="btn-exec-rebase">Start Rebasing</button>
        <button class="btn" id="btn-cancel-rebase">Cancel</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  const original = state.rebaseEntries.map((entry) => ({ ...entry }));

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
  const updateValidation = () => {
    const error = validate();
    const validation = document.getElementById("rebase-validation");
    if (validation) validation.textContent = error ?? "";
    const start = document.getElementById("btn-exec-rebase") as HTMLButtonElement | null;
    if (start) start.disabled = !!error;
  };
  const rerender = (focusIndex?: number) => {
    const container = document.getElementById("rebase-entries");
    if (!container) return;
    container.innerHTML = renderRebaseEntriesHtml();
    bindRebaseEntries(rerender, updateValidation);
    updateValidation();
    if (focusIndex !== undefined) {
      container.querySelector<HTMLElement>(`.rebase-entry[data-index="${focusIndex}"]`)?.focus();
    }
  };
  bindRebaseEntries(rerender, updateValidation);
  updateValidation();

  const close = () => overlay.remove();
  document.getElementById("btn-reset-rebase")?.addEventListener("click", () => {
    state.rebaseEntries = original.map((entry) => ({ ...entry }));
    rerender();
  });
  document.getElementById("btn-exec-rebase")?.addEventListener("click", () => {
    if (validate()) return;
    const targets = rebaseMessageTargets(state.rebaseEntries);
    vscode.postMessage({
      type: "execute-interactive-rebase",
      onto: state.rebaseOnto || null,
      entries: state.rebaseEntries.map((entry, index) => ({
        action: entry.action,
        hash: entry.hash,
        message: targets.has(index) ? entry.newMessage ?? targets.get(index)!.defaultMessage : undefined,
        ...(entry.action === "fixup" && entry.overrideMessage ? { overrideMessage: true } : {}),
      })),
    });
    close();
  });
  document.getElementById("btn-cancel-rebase")?.addEventListener("click", close);
  document.getElementById("btn-close-rebase")?.addEventListener("click", close);
}

function bindRebaseEntries(rerender: (focusIndex?: number) => void, updateValidation: () => void): void {
  const container = document.getElementById("rebase-entries");
  if (!container) return;

  container.querySelectorAll<HTMLSelectElement>(".rebase-action-select").forEach((select) => {
    select.addEventListener("change", () => {
      const index = Number(select.dataset.index);
      state.rebaseEntries[index].action = select.value as RebaseEntry["action"];
      rerender(index);
    });
  });
  container.querySelectorAll<HTMLTextAreaElement>(".rebase-message").forEach((textarea) => {
    textarea.addEventListener("input", () => {
      state.rebaseEntries[Number(textarea.dataset.index)].newMessage = textarea.value;
      updateValidation();
    });
    textarea.addEventListener("keydown", (event) => event.stopPropagation());
  });

  let dragIdx: number | null = null;
  const reorder = (from: number, to: number) => {
    if (from === to || to < 0 || to >= state.rebaseEntries.length) return;
    const [moved] = state.rebaseEntries.splice(from, 1);
    state.rebaseEntries.splice(to, 0, moved);
    rerender(to);
  };

  container.querySelectorAll<HTMLElement>(".rebase-entry").forEach((el) => {
    const index = Number(el.dataset.index);
    el.addEventListener("dragstart", () => {
      dragIdx = index;
      el.classList.add("dragging");
    });
    el.addEventListener("dragend", () => {
      el.classList.remove("dragging");
      dragIdx = null;
    });
    el.addEventListener("dragover", (e) => e.preventDefault());
    el.addEventListener("drop", (e) => {
      e.preventDefault();
      if (dragIdx !== null) reorder(dragIdx, index);
    });
    el.addEventListener("keydown", (event) => {
      if (event.target !== el) return;
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      event.preventDefault();
      reorder(index, index + (event.key === "ArrowDown" ? 1 : -1));
    });
  });
}

// ── Feature 7: Push Dialog ──

function showPushDialog(): void {
  if (!state.pushPreview) return;
  removeContextMenu();
  const { remote, branch, remoteBranch, upstream, commits, upToHash } = state.pushPreview;
  const branchInfo = state.branches.find((b) => b.name === branch);
  const needsUpstream = !branchInfo?.upstream && !upToHash;
  // The branch the push updates: with a pushRemote it is not the upstream.
  const pushTarget = `${remote}/${remoteBranch || branch}`;

  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "push-dialog";
  overlay.innerHTML = `
    <div class="modal-dialog push-dialog">
      <div class="modal-header">
        <span>Push Commits</span>
        <button class="icon-btn" id="btn-close-push"><span class="codicon codicon-close"></span></button>
      </div>
      <div class="modal-body">
        <div class="dialog-stack">
          <div class="dialog-cols">
            <div class="dialog-col">
              <label class="dialog-label">Local</label>
              <div class="dialog-display"><span><span class="codicon codicon-git-branch"></span>${escapeHtml(branch)}</span>${upToHash ? `<span style="color:var(--ig-fg-dim);font-size:10px">up to ${escapeHtml(upToHash.substring(0, 8))}</span>` : ""}</div>
            </div>
            <div class="dialog-arrow"><span class="codicon codicon-arrow-right"></span></div>
            <div class="dialog-col">
              <label class="dialog-label">Remote</label>
              <div class="dialog-display"><span><span class="codicon codicon-cloud"></span>${escapeHtml(pushTarget)}</span><span style="color:var(--ig-fg-dim);font-size:10px">${escapeHtml(remote)}</span></div>
            </div>
          </div>
          <div>
            <div class="dialog-section-title">
              <span>Commits to push</span>
              <span class="accent-count">${commits.length}</span>
            </div>
            ${commits.length === 0
              ? '<div class="empty-state" style="padding:14px;border:1px solid var(--ig-border-soft);border-radius:4px">No commits to push</div>'
              : `<div class="dialog-list">
                  ${commits
                    .map(
                      (c) => `
                    <div class="dialog-list-row">
                      <span class="dialog-list-hash">${c.shortHash}</span>
                      <span class="dialog-list-text">${escapeHtml(c.subject)}</span>
                    </div>
                  `,
                    )
                    .join("")}
                </div>`}
          </div>
          <label class="dialog-checkbox">
            <input type="checkbox" id="push-force"> Force push <span style="color:var(--ig-fg-muted);font-size:11px;margin-left:4px">(use with caution)</span>
          </label>
          ${upToHash ? "" : `<label class="dialog-checkbox">
            <input type="checkbox" id="push-set-upstream" ${needsUpstream ? "checked" : ""}> Set upstream
          </label>`}
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-primary" id="btn-exec-push">Push</button>
        <button class="btn" id="btn-cancel-push">Cancel</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  document
    .getElementById("btn-exec-push")
    ?.addEventListener("click", async () => {
      const force =
        (document.getElementById("push-force") as HTMLInputElement)?.checked ||
        false;
      const setUpstream =
        (document.getElementById("push-set-upstream") as HTMLInputElement)
          ?.checked || false;
      if (force) {
        const confirmed = await showDangerConfirmDialog({
          title: "Force push?",
          primaryLabel: "Force Push",
          message: "This will overwrite the remote branch",
          ref: pushTarget,
        });
        if (!confirmed) return;
      }
      vscode.postMessage({
        type: "execute-push",
        remote,
        branch,
        force,
        setUpstream,
        upstream,
        upToHash,
      });
      overlay.remove();
    });
  document.getElementById("btn-cancel-push")?.addEventListener("click", () => {
    overlay.remove();
  });
  document.getElementById("btn-close-push")?.addEventListener("click", () => {
    overlay.remove();
  });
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
      <div class="modal-header"><span id="reword-title">${squashHashes ? "Squash Commits" : "Edit Commit Message"}</span><button class="modal-close" id="reword-close" aria-label="Close">×</button></div>
      <div class="modal-body"><div class="dialog-stack">
        <div class="dialog-hint">${squashHashes
          ? `Message for the commit combining ${squashHashes.length} commits`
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

function renderTrackingProgress(branch: BranchInfo): string {
  if (!branch.upstream) return "";
  const ahead = branch.ahead || 0;
  const behind = branch.behind || 0;
  // Synced (no ahead/behind) shows nothing — matches IntelliJ. The row stays
  // clean and only diverged branches get visual weight.
  if (ahead === 0 && behind === 0) return "";
  return `<span class="tracking-counts" title="Ahead ${ahead}, behind ${behind}">${behind ? `↓${behind}` : ""}${ahead && behind ? " " : ""}${ahead ? `↑${ahead}` : ""}</span>`;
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
      state.filter = { ...state.filter, ...filterData };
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

// ── Merge Options Dialog ──

function showMergeOptionsDialog(branchName: string): void {
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal-dialog" style="width:400px">
      <div class="modal-header">
        <span>Merge '${escapeHtml(branchName)}' into Current Branch</span>
        <button class="modal-close" id="btn-close-merge-opts">×</button>
      </div>
      <div class="modal-body">
        <div class="dialog-stack">
          <div>
            <label class="dialog-label" for="merge-strategy">Strategy</label>
            <select id="merge-strategy" class="dialog-input" style="font-family:var(--ig-font-ui)">
              <option value="default">Default (Fast-forward if possible)</option>
              <option value="no-ff">No Fast-Forward (--no-ff)</option>
              <option value="squash">Squash (--squash)</option>
              <option value="ff-only">Fast-Forward Only (--ff-only)</option>
            </select>
          </div>
          <label class="dialog-checkbox">
            <input type="checkbox" id="merge-no-commit"> No Commit (--no-commit, stage only)
          </label>
          <label class="dialog-checkbox">
            <input type="checkbox" id="merge-no-verify"> Skip Hooks (--no-verify)
          </label>
          <label class="dialog-checkbox">
            <input type="checkbox" id="merge-allow-unrelated"> Allow Unrelated Histories
          </label>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-primary" id="btn-do-merge">Merge</button>
        <button class="btn" id="btn-cancel-merge-opts">Cancel</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  const close = () => overlay.remove();
  document.getElementById("btn-close-merge-opts")?.addEventListener("click", close);
  document.getElementById("btn-cancel-merge-opts")?.addEventListener("click", close);
  document.getElementById("btn-do-merge")?.addEventListener("click", () => {
    const strategy = (document.getElementById("merge-strategy") as HTMLSelectElement).value as "default" | "no-ff" | "ff-only" | "squash";
    const noCommit = (document.getElementById("merge-no-commit") as HTMLInputElement).checked;
    const noVerify = (document.getElementById("merge-no-verify") as HTMLInputElement).checked;
    const allowUnrelatedHistories = (document.getElementById("merge-allow-unrelated") as HTMLInputElement).checked;
    vscode.postMessage({
      type: "merge-branch-with-strategy",
      name: branchName,
      strategy,
      noCommit,
      noVerify,
      allowUnrelatedHistories,
    });
    overlay.remove();
  });
}

function showMergeBranchPicker(): void {
  const mergeCandidates = state.branches
    .filter((branch) => branch.name !== state.currentBranch)
    .map((branch) => branch.name);

  if (mergeCandidates.length === 0) {
    showError("No branch available to merge into the current branch");
    return;
  }

  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal-dialog" style="width:380px">
      <div class="modal-header">
        <span>Select Branch to Merge</span>
        <button class="modal-close" id="btn-close-merge-picker">×</button>
      </div>
      <div class="modal-body">
        <div class="dialog-stack">
          <div>
            <label class="dialog-label" for="merge-branch-picker">Branch to merge</label>
            <select id="merge-branch-picker" class="dialog-input">
              ${mergeCandidates
                .map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`)
                .join("")}
            </select>
            <div class="dialog-hint">The selected branch will be merged into <code>${escapeHtml(state.currentBranch || "")}</code>.</div>
          </div>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-primary" id="btn-confirm-merge-picker">Next</button>
        <button class="btn" id="btn-cancel-merge-picker">Cancel</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  const close = () => overlay.remove();
  document
    .getElementById("btn-close-merge-picker")
    ?.addEventListener("click", close);
  document
    .getElementById("btn-cancel-merge-picker")
    ?.addEventListener("click", close);
  document
    .getElementById("btn-confirm-merge-picker")
    ?.addEventListener("click", () => {
      const branchName = (
        document.getElementById("merge-branch-picker") as HTMLSelectElement
      )?.value;
      close();
      if (branchName) {
        showMergeOptionsDialog(branchName);
      }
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
