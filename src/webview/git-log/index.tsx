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

const vscode = acquireVsCodeApi();

// ── State ──
let state = {
  commits: [] as CommitInfo[],
  branches: [] as BranchInfo[],
  tags: [] as TagInfo[],
  currentBranch: "",
  // Latest ahead/behind for the current branch, refreshed independently of
  // `branches-loaded` (e.g. after fetch/pull/push and on a periodic poll).
  // Status bar prefers this when its `branch` matches `currentBranch`.
  statusBarSync: null as
    | { branch: string; ahead: number; behind: number; upstream?: string }
    | null,
  currentRepositoryName: "",
  selectedCommit: null as CommitInfo | null,
  selectedFiles: [] as FileChange[],
  requestedCommitDetailHash: null as string | null,
  filter: { sortOrder: "topo" } as LogFilter,
  loading: false,
  hasMore: false,
  branchSearchText: "",
  // New state fields
  authors: [] as string[],
  selectedIndex: -1,
  branchesContaining: {} as Record<string, string[]>,
  fileViewMode: "tree" as "tree" | "flat",
  fileHistoryMode: false,
  fileHistoryFilePath: "",
  fileHistorySourcePath: "",
  fileHistoryBlockRange: null as { startLine: number; endLine: number } | null,
  // Additional state for new features
  operationState: { type: "none" } as OperationState,
  conflictFiles: [] as FileChange[],
  stashes: [] as StashEntry[],
  compareHash: null as string | null, // for compare-two-commits
  selectedCommits: new Set<string>(), // multi-select hashes for batch operations
  inCurrentBranchHashes: new Set<string>(), // commits reachable from HEAD (visible subset)
  pendingAction: null as null | {
    kind: "diff-first-file" | "diff-with-local-first-file";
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
  },
  consoleEntries: [] as ConsoleEntry[],
  columnWidths: { graph: 80, message: 0, author: 120, date: 100 },
  searchHighlight: "",
  rebaseEntries: [] as RebaseEntry[],
  rebaseOnto: "",
  pushPreview: null as null | {
    remote: string;
    branch: string;
    upstream?: string;
    commits: CommitInfo[];
  },
  remotes: [] as RemoteInfo[],
  remotesDialogOpen: false,
  cherryHighlightEnabled: false,
  cherryHighlightBranch: "" as string,
  cherryPickedHashes: new Set<string>(),
};

// Module-level references for virtual scroll
let _scrollEl: HTMLElement | null = null;
let _contentEl: Element | null = null;
let _lastClickedIndex = -1; // for Shift+click range selection
let _isDragSelecting = false; // for Cmd+drag multi-select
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
  if (_isComparePanel) {
    // Compare-only init: render shell, ask host for compare data, skip all
    // the bottom-panel fetches (refs/stash/branch-sync) — they don't apply.
    render();
    vscode.postMessage({ type: "webview-ready" });
    return;
  }
  render();
  setupFocusTracking();
  // Capturing listener for avatar load failures — error events don't bubble,
  // so this is the only way to do delegation for them.
  document.addEventListener(
    "error",
    (e) => {
      const target = e.target as HTMLElement | null;
      if (target && (target as HTMLImageElement).tagName === "IMG" && target.classList.contains("author-avatar")) {
        handleAvatarError(
          target as HTMLImageElement,
          (target as HTMLImageElement).dataset.author || "",
        );
      }
    },
    true,
  );
  vscode.postMessage({ type: "webview-ready" });
  vscode.postMessage({ type: "fetch-authors" });
  vscode.postMessage({ type: "fetch-operation-state" });
  vscode.postMessage({ type: "fetch-stash-list" });
  // Initial status bar ahead/behind, then refresh on a 30s poll while mounted.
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
    case "git-log-loaded":
      state.commits = msg.append
        ? [...state.commits, ...msg.commits]
        : msg.commits;
      state.hasMore = msg.hasMore;
      syncSelectionWithCommitList();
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
      // Re-align the status bar's ahead/behind in case branches list and the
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
      updateStatusBar();
      break;
    }
    case "commit-detail-loaded":
      if (state.requestedCommitDetailHash !== msg.commit.hash) {
        break;
      }
      state.selectedCommit = msg.commit;
      state.selectedFiles = msg.files;
      state.requestedCommitDetailHash = null;
      renderCommitDetail();
      if (
        state.pendingAction &&
        state.pendingAction.hash === msg.commit.hash &&
        msg.files.length > 0
      ) {
        const filePath = msg.files[0].path;
        if (state.pendingAction.kind === "diff-first-file") {
          vscode.postMessage({
            type: "open-diff",
            hash: msg.commit.hash,
            filePath,
          });
        } else {
          vscode.postMessage({
            type: "diff-with-local",
            hash: msg.commit.hash,
            filePath,
          });
        }
        state.pendingAction = null;
      }
      break;
    case "loading":
      state.loading = msg.loading;
      renderLoading();
      break;
    case "error":
      showError(msg.message);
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
      syncSelectionWithCommitList();
      render();
      break;
    case "select-commit":
      selectCommit(msg.hash);
      break;
    case "operation-state":
      state.operationState = msg.state;
      if (msg.state.type === "none") {
        state.conflictFiles = [];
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
      };
      // In compare-panel mode the user already lives in this view; in the
      // bottom-panel mode we still flip into the compare tab for compatibility
      // with older callers, but the primary surface is now the editor panel.
      if (!_isComparePanel) state.activeTab = "compare";
      render();
      break;
    case "conflict-files-loaded":
      state.conflictFiles = msg.files;
      renderOperationBanner();
      showConflictFiles(msg.files);
      break;
    case "console-output":
      state.consoleEntries = msg.entries;
      if (state.activeTab === "console") renderConsoleTab();
      break;
    case "interactive-rebase-loaded":
      state.rebaseEntries = msg.entries;
      state.rebaseOnto = msg.onto;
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
        upstream: msg.upstream,
        commits: msg.commits,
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
      renderSubmoduleSection(msg.submodules.length);
      if (msg.showDialog) showSubmodulesInfo(msg.submodules);
      break;
    case "worktrees-loaded":
      renderWorktreeSection(msg.worktrees.length);
      if (msg.showDialog) showWorktreesInfo(msg.worktrees);
      break;
    case "bisect-output":
      showBisectOutput(msg.output);
      break;
    case "saved-filters-loaded":
      renderSavedFilters(msg.filters);
      break;
    case "commit-files-for-extract-loaded": {
      const overlay = document.createElement("div");
      overlay.className = "modal-overlay";
      const files: string[] = msg.files;
      overlay.innerHTML = `
        <div class="modal-dialog" style="width:480px;max-height:500px">
          <div class="modal-header">
            <span>Extract Files from Commit ${escapeHtml(msg.hash.substring(0, 8))}</span>
            <button class="modal-close" id="btn-close-extract">×</button>
          </div>
          <div class="modal-body">
            <div class="dialog-stack">
              <div>
                <div class="dialog-section-title">
                  <span>Files to extract</span>
                  <span class="accent-count">${files.length}</span>
                </div>
                <div class="dialog-hint" style="margin-top:0;margin-bottom:8px">Select files to checkout into working tree from <code>${escapeHtml(msg.hash.substring(0, 8))}</code>.</div>
                <div class="dialog-list">
                  ${files.map((f, i) => `
                    <label class="dialog-list-row" style="cursor:pointer">
                      <input type="checkbox" class="extract-file-cb" data-index="${i}" checked style="width:13px;height:13px;accent-color:var(--ig-accent);margin:0">
                      <span class="dialog-list-text" style="font-family:var(--ig-font-mono)">${escapeHtml(f)}</span>
                    </label>
                  `).join("")}
                </div>
              </div>
            </div>
          </div>
          <div class="modal-footer">
            <button class="btn btn-primary" id="btn-do-extract">Extract</button>
            <button class="btn" id="btn-cancel-extract">Cancel</button>
          </div>
        </div>
      `;
      document.body.appendChild(overlay);
      const close = () => overlay.remove();
      document.getElementById("btn-close-extract")?.addEventListener("click", close);
      document.getElementById("btn-cancel-extract")?.addEventListener("click", close);
      document.getElementById("btn-do-extract")?.addEventListener("click", () => {
        const selected = Array.from(
          overlay.querySelectorAll<HTMLInputElement>(".extract-file-cb:checked")
        ).map((cb) => files[parseInt(cb.dataset.index!)]);
        if (selected.length === 0) { close(); return; }
        vscode.postMessage({
          type: "extract-changes-from-commit",
          hash: msg.hash,
          filePaths: selected,
        });
        close();
      });
      break;
    }
  }
});

// ── Graph Colors (calm, low-saturation lane palette) ──
const GRAPH_COLORS = [
  "#5e9bd6", // blue
  "#73be73", // green
  "#cfa45f", // amber
  "#b18cd6", // purple
  "#5fb8b3", // teal
  "#d6636b", // red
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
    updateStatusBar();
    return;
  }
  // Clean up any leftover context menus from previous renders
  document.querySelectorAll(".context-menu").forEach((el) => el.remove());
  const root = document.getElementById("root")!;

  // Compare-panel mode: editor-area webview, no Refs / Log / status bar.
  if (_isComparePanel) {
    renderCompareOnly(root);
    return;
  }

  root.innerHTML = `
    <div class="toolwindow-shell">
      <div class="toolwindow-header">
        <div class="toolwindow-tabs">
          <button class="header-tab active">Git</button>
          <div class="header-divider"></div>
          <button class="header-subtab ${state.activeTab === "log" ? "active" : ""}" id="tab-log">Log</button>
          <button class="header-subtab ${state.activeTab === "console" ? "active" : ""}" id="tab-console">Console</button>
          ${
            state.compare
              ? `<button class="header-subtab compare-tab ${state.activeTab === "compare" ? "active" : ""}" id="tab-compare" title="${escapeHtml(`Compare: ${state.compare.branch} ↔ ${state.compare.otherBranch}`)}">
                   <span class="codicon codicon-git-compare"></span>
                   <span class="compare-tab-label">${escapeHtml(state.compare.branch)} ↔ ${escapeHtml(state.compare.otherBranch)}</span>
                   <span class="compare-tab-close codicon codicon-close" id="tab-compare-close" title="Close compare"></span>
                 </button>`
              : ""
          }
        </div>
        <div class="toolwindow-actions">
          <button class="icon-btn header-icon-btn" title="Toggle Details">
            <span class="codicon codicon-layout-sidebar-right-off"></span>
          </button>
          <button class="icon-btn header-icon-btn" title="Settings">
            <span class="codicon codicon-gear"></span>
          </button>
          <button class="icon-btn header-icon-btn" title="Maximize">
            <span class="codicon codicon-screen-full"></span>
          </button>
          <button class="icon-btn header-icon-btn" title="Close">
            <span class="codicon codicon-close"></span>
          </button>
        </div>
      </div>
      <div class="git-log-container">
        <div class="branch-panel" id="branch-panel">
          <div class="panel-header panel-header-with-title">
            <div class="panel-title-row">
              <span class="panel-title">Refs</span>
              <span class="panel-subtitle">${escapeHtml(getPanelSubtitle())}</span>
            </div>
            <input type="text" class="search-input" id="branch-search"
              placeholder="Filter branches and tags" value="${escapeHtml(state.branchSearchText)}">
          </div>
          <div class="branch-tree" id="branch-tree"></div>
          <div id="stash-section"></div>
          <div id="worktree-section"></div>
          <div id="submodule-section"></div>
        </div>
        <div class="resize-handle" id="resize-left"></div>
        ${
          state.activeTab === "compare" && state.compare
            ? renderComparePanel(state.compare)
            : `<div class="commit-list-panel">
          <div id="operation-banner"></div>
          ${renderFilterToolbar()}
          <div class="commit-list" id="commit-list"></div>
        </div>`
        }
        <div class="resize-handle" id="resize-right"></div>
        <div class="detail-panel" id="detail-panel">
          <div id="commit-detail" class="commit-detail">
            <div class="empty-state">
              <div class="empty-state-icon codicon codicon-git-commit"></div>
              <div>Select a commit to inspect details</div>
            </div>
          </div>
        </div>
      </div>
      ${renderStatusBar()}
    </div>
  `;

  setupBranchSearch();
  renderBranchTree();
  if (state.activeTab === "compare" && state.compare) {
    setupCompareHandlers();
  } else {
    renderCommitList();
  }
  setupResizeHandles();
  renderOperationBanner();
  renderStashSection();
  renderWorktreeSection();
  renderSubmoduleSection();
  setupTabHandlers();
  setupHeaderButtons();
  setupStatusBarHandlers();
  if (state.activeTab === "console") renderConsoleTab();
  if (
    state.selectedCommit &&
    state.commits.some((commit) => commit.hash === state.selectedCommit?.hash)
  ) {
    renderCommitDetail();
  }
}

// Single source of truth for the status bar's ahead/behind counts.
// Prefers `state.statusBarSync` when it matches the current branch — the
// dedicated fetcher is refreshed after every remote op and on a 30s poll,
// so it's fresher than `state.branches[]`.
function getStatusBarCounts(): { ahead: number; behind: number } {
  const branchName = state.currentBranch;
  if (
    state.statusBarSync &&
    branchName &&
    state.statusBarSync.branch === branchName
  ) {
    return {
      ahead: state.statusBarSync.ahead,
      behind: state.statusBarSync.behind,
    };
  }
  const branchInfo = state.branches.find((b) => b.name === branchName);
  return {
    ahead: branchInfo?.ahead || 0,
    behind: branchInfo?.behind || 0,
  };
}

function renderStatusBar(): string {
  const branchName = state.currentBranch || "—";
  const { ahead, behind } = getStatusBarCounts();
  const aheadCls = ahead > 0 ? "status-ahead has" : "status-ahead";
  const behindCls = behind > 0 ? "status-behind has" : "status-behind";
  const hash = state.selectedCommit?.shortHash || "";
  const commitCount = state.commits.length;

  return `
    <div class="status-bar">
      <span class="status-branch" title="Current branch">
        <span class="codicon codicon-git-branch"></span>${escapeHtml(branchName)}
      </span>
      <span class="${aheadCls}" title="Ahead of upstream">↑ ${ahead}</span>
      <span class="${behindCls}" title="Behind upstream">↓ ${behind}</span>
      <span class="status-divider">·</span>
      <span title="Total commits in view">${commitCount} commits</span>
      <span class="status-spacer"></span>
      ${hash ? `<span class="status-hash" id="status-hash" title="Click to copy hash">${escapeHtml(hash)}</span><span class="status-divider">·</span>` : ""}
      <span>UTF-8</span>
    </div>
  `;
}

function renderActionToolbar(): string {
  return `
    <div class="action-toolbar">
      <div class="action-group">
        <button class="action-btn" id="btn-quick-fetch" title="Fetch All Remotes (⌘T)">
          <span class="codicon codicon-cloud-download"></span>
          <span class="action-btn-label">Fetch</span>
        </button>
        <button class="action-btn" id="btn-quick-pull" title="Pull Current Branch (⌘⇧A)">
          <span class="codicon codicon-arrow-down"></span>
          <span class="action-btn-label">Pull</span>
        </button>
        <button class="action-btn" id="btn-quick-push" title="Push Current Branch (⌘⇧K)">
          <span class="codicon codicon-arrow-up"></span>
          <span class="action-btn-label">Push</span>
        </button>
        <button class="action-btn" id="btn-manage-remotes" title="Manage Remotes">
          <span class="codicon codicon-cloud"></span>
          <span class="action-btn-label">Remotes</span>
        </button>
      </div>
      <div class="action-separator"></div>
      <div class="action-group">
        <button class="action-btn" id="btn-new-branch" title="New Branch">
          <span class="codicon codicon-git-branch"></span>
          <span class="action-btn-label">Branch</span>
        </button>
        <button class="action-btn" id="btn-toolbar-merge" title="Merge Branch">
          <span class="codicon codicon-git-merge"></span>
          <span class="action-btn-label">Merge</span>
        </button>
      </div>
      <div class="action-separator"></div>
      <div class="action-group">
        <button class="action-btn" id="btn-toolbar-stash" title="Stash Changes (⌘⌥S)">
          <span class="codicon codicon-archive"></span>
          <span class="action-btn-label">Stash</span>
        </button>
        <button class="icon-btn ${state.cherryHighlightEnabled ? "active" : ""}" id="btn-toolbar-cherry" title="Highlight Cherry-Picked Commits">
          <span class="codicon codicon-git-compare"></span>
        </button>
      </div>
      <div style="flex:1"></div>
      <div class="action-group">
        <button class="icon-btn" id="btn-toolbar-refresh" title="Refresh (⌘⇧R)">
          <span class="codicon codicon-refresh"></span>
        </button>
      </div>
    </div>
  `;
}

function setupActionToolbarHandlers(): void {
  document.getElementById("btn-quick-fetch")?.addEventListener("click", () => {
    vscode.postMessage({ type: "quick-fetch" });
  });
  document.getElementById("btn-quick-pull")?.addEventListener("click", () => {
    vscode.postMessage({ type: "quick-pull" });
  });
  document.getElementById("btn-quick-push")?.addEventListener("click", () => {
    vscode.postMessage({ type: "quick-push" });
  });
  document.getElementById("btn-manage-remotes")?.addEventListener("click", () => {
    state.remotesDialogOpen = true;
    vscode.postMessage({ type: "fetch-remotes" });
  });
  document.getElementById("btn-new-branch")?.addEventListener("click", () => {
    vscode.postMessage({ type: "create-branch-dialog" });
  });
  document.getElementById("btn-toolbar-merge")?.addEventListener("click", () => {
    showMergeBranchPicker();
  });
  document.getElementById("btn-toolbar-stash")?.addEventListener("click", () => {
    vscode.postMessage({ type: "stash-all-dialog" });
  });
  document.getElementById("btn-toolbar-cherry")?.addEventListener("click", () => {
    if (state.cherryHighlightEnabled) {
      state.cherryHighlightEnabled = false;
      state.cherryPickedHashes.clear();
      renderCommitList();
    } else {
      showCherryBranchPicker(state.branches.map((b) => b.name));
    }
  });
  document.getElementById("btn-toolbar-refresh")?.addEventListener("click", () => {
    if (state.fileHistoryMode) {
      refreshFileHistoryView();
      return;
    }
    vscode.postMessage({ type: "refresh" });
  });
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
      <div class="filter-toolbar">
        <div class="file-history-banner">
          <span>History for: <strong>${escapeHtml(state.fileHistoryFilePath)}</strong></span>
          <button class="btn-link" id="btn-exit-file-history">× Exit File History</button>
        </div>
      </div>
    `;
  }
  const f = state.filter;
  return `
    <div class="filter-toolbar">
      <div class="filter-group">
        <input type="text" class="search-input filter-search" id="text-filter"
          placeholder="Text or hash" value="${escapeHtml(state.filter.text || "")}">
        <button class="filter-btn ${state.filter.textRegex ? "active" : ""}"
          id="btn-regex" title="Regex">.*</button>
        <button class="filter-btn ${state.filter.textCaseSensitive ? "active" : ""}"
          id="btn-case" title="Case Sensitive">Cc</button>
      </div>
      <div class="filter-group">
        <div class="filter-chip ${f.branch ? "active" : ""}">
          <select class="filter-select" id="branch-filter">
            <option value="">All Branches</option>
            <option value="HEAD" ${state.filter.branch === "HEAD" ? "selected" : ""}>HEAD</option>
            ${state.branches
              .map(
                (b) =>
                  `<option value="${escapeHtml(b.name)}" ${state.filter.branch === b.name ? "selected" : ""}>${escapeHtml(b.name)}</option>`,
              )
              .join("")}
          </select>
          ${f.branch ? `<button class="filter-chip-clear" id="btn-clear-branch" title="Clear branch filter"><span class="codicon codicon-close"></span></button>` : ""}
        </div>
        <div class="filter-chip ${f.author ? "active" : ""}">
          <select class="filter-select" id="user-filter">
            <option value="">All Users</option>
            ${state.authors
              .map(
                (a) =>
                  `<option value="${escapeHtml(a)}" ${state.filter.author === a ? "selected" : ""}>${escapeHtml(a)}</option>`,
              )
              .join("")}
          </select>
          ${f.author ? `<button class="filter-chip-clear" id="btn-clear-author" title="Clear user filter"><span class="codicon codicon-close"></span></button>` : ""}
        </div>
        <div class="filter-chip ${f.dateFrom ? "active" : ""}">
          <select class="filter-select" id="date-filter">
            <option value="">All Dates</option>
            <option value="today">Today</option>
            <option value="week">This Week</option>
            <option value="month">This Month</option>
          </select>
          ${f.dateFrom ? `<button class="filter-chip-clear" id="btn-clear-date" title="Clear date filter"><span class="codicon codicon-close"></span></button>` : ""}
        </div>
      </div>
      <div class="filter-group">
        <input type="text" class="search-input filter-search" id="paths-filter"
          placeholder="File path..." value="${escapeHtml((state.filter.paths && state.filter.paths[0]) || "")}">
      </div>
      <div class="filter-actions">
        <span class="toolbar-separator"></span>
        <button class="filter-btn ${state.filter.sortOrder === "date" ? "active" : ""}"
          id="btn-sort" title="Toggle sort: ${state.filter.sortOrder === "date" ? "Date Order" : "Topo Order"}"><span class="codicon codicon-arrow-swap"></span></button>
        <button class="icon-btn" id="btn-go-to-hash" title="Go to Hash"><span class="codicon codicon-arrow-right"></span></button>
        <button class="icon-btn" id="btn-save-filter" title="Save Current Filter"><span class="codicon codicon-save"></span></button>
        <button class="icon-btn" id="btn-load-filter" title="Load Saved Filter"><span class="codicon codicon-list-selection"></span></button>
        <button class="icon-btn ${state.cherryHighlightEnabled ? "active" : ""}" id="btn-cherry-highlight" title="Highlight Cherry-Picked Commits"><span class="codicon codicon-git-compare"></span></button>
        <span class="toolbar-separator"></span>
        <button class="icon-btn" id="btn-refresh" title="Refresh"><span class="codicon codicon-refresh"></span></button>
      </div>
      <div id="saved-filters-list" style="display:none;position:absolute;right:0;top:100%;background:var(--vscode-dropdown-background);border:1px solid var(--vscode-dropdown-border);z-index:100;min-width:200px;box-shadow:0 2px 8px rgba(0,0,0,0.3)"></div>
    </div>
  `;
}

function renderCommitList(): void {
  const container = document.getElementById("commit-list");
  if (!container) return;

  if (state.commits.length === 0 && !state.loading) {
    container.innerHTML = '<div class="empty-state">No commits found</div>';
    return;
  }

  // Virtual scroll container
  const totalHeight =
    state.commits.length * ROW_HEIGHT + (state.hasMore ? 36 : 0);
  container.innerHTML = `
    <div class="commit-list-header">
      <div class="col-graph">Graph</div>
      <div class="col-message">Message</div>
      <div class="col-resizer" data-col="message"></div>
      <div class="col-author" style="width:${state.columnWidths.author}px;min-width:${state.columnWidths.author}px">Author</div>
      <div class="col-resizer" data-col="author"></div>
      <div class="col-date" style="width:${state.columnWidths.date}px;min-width:${state.columnWidths.date}px">Date</div>
      <div class="col-resizer" data-col="date"></div>
    </div>
    <div class="virtual-scroll" id="virtual-scroll" tabindex="0" style="height: calc(100% - 22px); overflow-y: auto;">
      <div class="scroll-content" style="height: ${totalHeight}px; position: relative;">
      </div>
    </div>
  `;

  _scrollEl = document.getElementById("virtual-scroll")!;
  _contentEl = _scrollEl.querySelector(".scroll-content")!;

  _scrollEl.addEventListener("scroll", () => renderVisible());

  // Keyboard navigation
  _scrollEl.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      const newIdx = Math.min(
        state.selectedIndex + 1,
        state.commits.length - 1,
      );
      if (newIdx >= 0 && newIdx !== state.selectedIndex) {
        selectCommit(state.commits[newIdx].hash);
        ensureRowVisible(newIdx);
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const newIdx = Math.max(state.selectedIndex - 1, 0);
      if (state.commits.length > 0 && newIdx !== state.selectedIndex) {
        selectCommit(state.commits[newIdx].hash);
        ensureRowVisible(newIdx);
      }
    }
  });

  renderVisible();

  // Setup filter handlers
  setupFilterHandlers();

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

  // Add "Load More" button if there are more commits
  if (state.hasMore) {
    const loadMoreY = state.commits.length * ROW_HEIGHT;
    rows.push(`
      <div class="load-more-row" style="position: absolute; top: ${loadMoreY}px; height: 36px; left: 0; right: 0;">
        <button class="btn-load-more" id="btn-load-more">Load More Commits...</button>
      </div>
    `);
  }

  _contentEl.innerHTML = rows.join("");

  // Re-apply multi-select visual state — renderCommitRow only emits .selected,
  // so newly-rendered rows would otherwise lose .multi-selected on scroll/drag.
  if (state.selectedCommits.size > 0) {
    updateMultiSelectVisuals();
  }

  // Load More click handler
  document.getElementById("btn-load-more")?.addEventListener("click", () => {
    vscode.postMessage({
      type: "fetch-more-log",
      offset: state.commits.length,
      filter: state.filter,
    });
  });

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
      if (
        state.selectedCommit?.hash === hash &&
        state.selectedFiles.length > 0
      ) {
        vscode.postMessage({
          type: "open-diff",
          hash,
          filePath: state.selectedFiles[0].path,
        });
      } else {
        state.pendingAction = { kind: "diff-first-file", hash };
        selectCommit(hash);
      }
    });
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const hash = (row as HTMLElement).dataset.hash!;
      showCommitContextMenu(e as MouseEvent, hash);
    });
  });
}

// End Cmd+drag on mouseup anywhere
document.addEventListener("mouseup", () => {
  _isDragSelecting = false;
});

function updateMultiSelectVisuals(): void {
  _contentEl?.querySelectorAll(".commit-row").forEach((r) => {
    const h = (r as HTMLElement).dataset.hash!;
    r.classList.toggle("multi-selected", state.selectedCommits.has(h));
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
  if (state.filter.branch && state.filter.branch === state.currentBranch) {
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
  // Group local and remote refs to detect combined display (e.g. "⑂ origin & branch")
  const localRefs = refs.filter((r) => r.type === "local");
  const remoteRefs = refs.filter((r) => r.type === "remote");
  const otherRefs = refs.filter((r) => r.type === "head" || r.type === "tag");

  const used = new Set<string>();
  const tags: string[] = [];

  // HEAD first
  for (const ref of otherRefs) {
    if (ref.type === "head") {
      tags.push(
        `<span class="ref-tag ref-head">${escapeHtml(ref.name)}</span>`,
      );
    }
  }

  // Combined local + remote
  for (const local of localRefs) {
    const matchingRemote = remoteRefs.find(
      (r) => r.name.endsWith("/" + local.name) && !used.has(r.name),
    );
    if (matchingRemote) {
      used.add(matchingRemote.name);
      const remoteName = matchingRemote.remote || "origin";
      tags.push(
        `<span class="ref-tag ref-combined"><span class="ref-glyph">⎇</span>${escapeHtml(remoteName)} &amp; ${escapeHtml(local.name)}</span>`,
      );
    } else {
      tags.push(
        `<span class="ref-tag ref-local"><span class="ref-glyph">⎇</span>${escapeHtml(local.name)}</span>`,
      );
    }
  }

  // Remaining remotes
  for (const remote of remoteRefs) {
    if (!used.has(remote.name)) {
      tags.push(
        `<span class="ref-tag ref-remote"><span class="ref-glyph">⇡</span>${escapeHtml(remote.name)}</span>`,
      );
    }
  }

  // Tags
  for (const ref of otherRefs) {
    if (ref.type === "tag") {
      tags.push(
        `<span class="ref-tag ref-tag-label"><span class="ref-glyph">▷</span>${escapeHtml(ref.name)}</span>`,
      );
    }
  }

  return tags.join("");
}

function renderCommitRow(
  commit: CommitInfo,
  _index: number,
  isSelected: boolean,
): string {
  const y = _index * ROW_HEIGHT;

  // Render graph columns
  const graphWidth = (commit.graphColumns?.length || 1) * 14;
  let graphSvg = "";
  if (commit.graphColumns) {
    const cols: string[] = [];
    commit.graphColumns.forEach((col, i) => {
      const x = i * 14 + 7;
      const color = GRAPH_COLORS[col.color % GRAPH_COLORS.length];
      switch (col.type) {
        case "commit":
          cols.push(
            `<line x1="${x}" y1="0" x2="${x}" y2="8" stroke="${color}" stroke-width="1.25" />`,
          );
          cols.push(
            `<line x1="${x}" y1="14" x2="${x}" y2="22" stroke="${color}" stroke-width="1.25" />`,
          );
          cols.push(
            `<circle class="graph-node" cx="${x}" cy="11" r="3.2" fill="var(--ig-bg)" stroke="${color}" stroke-width="1.5" />`,
          );
          break;
        case "pass-through":
          cols.push(
            `<line x1="${x}" y1="0" x2="${x}" y2="22" stroke="${color}" stroke-width="1.25" />`,
          );
          break;
        case "merge-right":
        case "merge-left": {
          const commitX = (commit.graphLane || 0) * 14 + 7;
          // Vertical lane segment, then a quadratic Bezier elbow that lands
          // tangent-horizontal at the commit dot. Keeping the straight segment
          // prevents the line from looking diagonal across the whole row.
          cols.push(
            `<path d="M ${x} 0 V 7 Q ${x} 11 ${commitX} 11" fill="none" stroke="${color}" stroke-width="1.25" />`,
          );
          break;
        }
        case "fork-left":
        case "fork-right": {
          const commitX2 = (commit.graphLane || 0) * 14 + 7;
          // Horizontal departure from the commit dot, quadratic Bezier elbow,
          // then a vertical lane segment to the bottom of the row.
          cols.push(
            `<path d="M ${commitX2} 11 Q ${x} 11 ${x} 15 V 22" fill="none" stroke="${color}" stroke-width="1.25" />`,
          );
          break;
        }
      }
    });
    graphSvg = `<svg class="graph-svg" width="${graphWidth}" height="22">${cols.join("")}</svg>`;
  }

  // Render ref tags with combined remote/local display
  const refTags = renderRefTags(commit.refs);
  const sigBadge = renderSignatureBadge(commit);

  const date = formatDate(commit.authorTimestamp);
  const searchQ = state.filter.text || "";

  // Author avatar
  const avatarUrl = getInitialsAvatarUrl(commit.authorName, 14);

  // Branch highlight: subtle background tint when branch filter is active
  const branchColor =
    commit.graphColor != null && state.filter.branch
      ? GRAPH_COLORS[commit.graphColor % GRAPH_COLORS.length]
      : null;
  const branchBgStyle = branchColor ? `background: ${branchColor}12;` : "";
  const branchHighlightClass = state.filter.branch ? " branch-highlight" : "";
  const inCurrentBranch =
    shouldHighlightCurrentBranch() &&
    state.inCurrentBranchHashes.has(commit.hash);
  const currentBranchClass = inCurrentBranch ? " in-current-branch" : "";

  return `
    <div class="commit-row ${isSelected ? "selected" : ""}${branchHighlightClass}${currentBranchClass}"
      data-hash="${commit.hash}"
      style="position: absolute; top: ${y}px; height: 22px; left: 0; right: 0; ${branchBgStyle}">
      <div class="col-graph" style="min-width: ${Math.max(graphWidth, 40)}px">${graphSvg}</div>
      <div class="col-message">
        ${sigBadge}
        ${state.cherryPickedHashes.has(commit.hash) ? `<span class="cherry-badge" title="Cherry-picked equivalent exists">🍒</span>` : ""}
        <span class="commit-subject" title="${escapeHtml(commit.subject)}">${highlightText(commit.subject, searchQ)}</span>
        ${refTags}
      </div>
      <div class="col-author" style="width:${state.columnWidths.author}px;min-width:${state.columnWidths.author}px" title="${escapeHtml(commit.authorName)}">
        <img class="author-avatar" src="${avatarUrl}" width="14" height="14" alt="" loading="lazy" data-author="${escapeHtml(commit.authorName)}" style="border-radius:50%">
        ${highlightText(commit.authorName, searchQ)}
      </div>
      <div class="col-date" style="width:${state.columnWidths.date}px;min-width:${state.columnWidths.date}px">${date}</div>
    </div>
  `;
}

function renderBranchTree(): void {
  const container = document.getElementById("branch-tree");
  if (!container) return;

  const tree = buildBranchTree();
  container.innerHTML = tree.map((node) => renderTreeNode(node, 0)).join("");

  container.querySelectorAll(".tree-node-label").forEach((el) => {
    el.addEventListener("click", () => {
      const name = (el as HTMLElement).dataset.branch;
      const nodeType = (el as HTMLElement).dataset.nodeType;
      if (name && nodeType !== "group") {
        state.filter.branch = name === "__all__" ? undefined : name;
        vscode.postMessage({ type: "fetch-log", filter: state.filter });
      }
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

  // Collapse/expand for section headers (top-level group nodes)
  container.querySelectorAll(".tree-section-header").forEach((el) => {
    el.addEventListener("click", () => {
      const isNowCollapsed = el.classList.toggle("collapsed");
      const toggle = el.querySelector(".tree-toggle");
      toggle?.classList.toggle("codicon-chevron-right", isNowCollapsed);
      toggle?.classList.toggle("codicon-chevron-down", !isNowCollapsed);
      const children = el.nextElementSibling;
      if (children?.classList.contains("tree-children")) {
        children.classList.toggle("hidden", isNowCollapsed);
      }
    });
  });

  container.querySelectorAll(".tree-toggle").forEach((el) => {
    // Skip section header toggles — they're handled by the section-header click listener above
    if ((el as HTMLElement).closest(".tree-section-header")) return;
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const parent = (el as HTMLElement).closest(".tree-node")!;
      if (!parent) return;
      const isNowCollapsed = parent.classList.toggle("collapsed");
      el.classList.toggle("codicon-chevron-right", isNowCollapsed);
      el.classList.toggle("codicon-chevron-down", !isNowCollapsed);
      // Update folder icon if this is a group node
      const folderIcon = parent.querySelector(".group-icon");
      if (folderIcon) {
        folderIcon.classList.toggle("codicon-folder", isNowCollapsed);
        folderIcon.classList.toggle("codicon-folder-opened", !isNowCollapsed);
      }
      const children = parent.nextElementSibling;
      if (children?.classList.contains("tree-children")) {
        children.classList.toggle("hidden", isNowCollapsed);
      }
    });
  });
}

function buildBranchTree(): BranchTreeNode[] {
  const tree: BranchTreeNode[] = [];
  const searchText = state.branchSearchText.toLowerCase();

  // HEAD — clicking filters the log to the current branch (like IntelliJ)
  tree.push({
    name: `HEAD (${state.currentBranch})`,
    fullPath: "HEAD",
    type: "head",
  });

  // Local branches
  const localBranches = state.branches.filter((b) => !b.remote);
  const localFiltered = searchText
    ? localBranches.filter((b) => b.name.toLowerCase().includes(searchText))
    : localBranches;

  const localGroup = buildGroupedNodes(localFiltered, "local");
  tree.push({
    name: "Local",
    fullPath: "local",
    type: "group",
    children: localGroup,
    expanded: true,
  });

  // Remote branches
  const remoteBranches = state.branches.filter((b) => !!b.remote);
  const remoteFiltered = searchText
    ? remoteBranches.filter((b) => b.name.toLowerCase().includes(searchText))
    : remoteBranches;

  const remoteGroup = buildGroupedNodes(remoteFiltered, "remote");
  tree.push({
    name: "Remote",
    fullPath: "remote",
    type: "group",
    children: remoteGroup,
    expanded: false,
  });

  // Tags
  const tagsFiltered = searchText
    ? state.tags.filter((t) => t.name.toLowerCase().includes(searchText))
    : state.tags;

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
      children: groupBranches.map((b) => ({
        name: b.name.substring(prefix.length + 1),
        fullPath: b.name,
        type,
        branch: b,
      })),
      expanded: false,
    });
  }

  return nodes;
}

function countLeafNodes(node: BranchTreeNode): number {
  if (node.type === "group") {
    return (node.children || []).reduce((sum, c) => sum + countLeafNodes(c), 0);
  }
  return 1;
}

function renderTreeNode(node: BranchTreeNode, depth: number): string {
  const indent = depth * 16;
  const hasChildren = node.children && node.children.length > 0;
  const isCollapsed = !node.expanded && hasChildren;
  const isCurrent = node.branch?.current;

  // Top-level group nodes (Local / Remote / Tags) → IntelliJ-style section headers
  if (depth === 0 && node.type === "group") {
    const count = node.children ? countLeafNodes(node) : 0;
    const countBadge = count > 0 ? `<span class="section-count-badge">${count}</span>` : "";
    let html = `
      <div class="tree-section-header ${isCollapsed ? "collapsed" : ""}" data-section="${escapeHtml(node.fullPath)}">
        <span class="tree-toggle codicon ${isCollapsed ? "codicon-chevron-right" : "codicon-chevron-down"}"></span>
        <span class="tree-section-title">${escapeHtml(node.name)}</span>
        ${countBadge}
      </div>
    `;
    if (hasChildren) {
      html += `<div class="tree-children ${isCollapsed ? "hidden" : ""}">`;
      for (const child of node.children!) {
        html += renderTreeNode(child, depth + 1);
      }
      html += "</div>";
    }
    return html;
  }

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

  const aheadBadge = node.branch?.ahead
    ? `<span class="ahead-badge">↑ ${node.branch.ahead}</span>`
    : "";
  const behindBadge = node.branch?.behind
    ? `<span class="behind-badge">↓ ${node.branch.behind}</span>`
    : "";
  const trackingProgress = node.branch
    ? renderTrackingProgress(node.branch)
    : "";

  let html = `
    <div class="tree-node ${isCollapsed ? "collapsed" : ""}" style="padding-left: ${indent}px;">
      ${hasChildren ? `<span class="tree-toggle codicon ${isCollapsed ? "codicon-chevron-right" : "codicon-chevron-down"}"></span>` : '<span class="tree-spacer"></span>'}
      <span class="tree-node-label ${isCurrent ? "current-branch" : ""}"
        data-branch="${escapeHtml(node.fullPath)}"
        data-node-type="${node.type}">
        ${icon}
        <span class="tree-node-name">${escapeHtml(node.name)}</span>
        ${trackingProgress || `${aheadBadge}${behindBadge}`}
      </span>
    </div>
  `;

  if (hasChildren) {
    html += `<div class="tree-children ${isCollapsed ? "hidden" : ""}">`;
    for (const child of node.children!) {
      html += renderTreeNode(child, depth + 1);
    }
    html += "</div>";
  }

  return html;
}

function renderCommitDetail(): void {
  const container = document.getElementById("commit-detail");
  if (!container || !state.selectedCommit) return;

  const commit = state.selectedCommit;
  const files = state.selectedFiles;

  // Build file tree
  const fileTree = buildFileTree(files);

  container.innerHTML = `
    <div class="detail-meta">
      <div class="detail-subject">${escapeHtml(commit.subject)}</div>
      ${commit.body ? `<div class="detail-body">${escapeHtml(commit.body)}</div>` : ""}
      <div class="detail-info">
        <span class="detail-hash" title="Click to copy" id="copy-hash">${commit.shortHash}</span>
        <img class="author-avatar detail-avatar" src="${getInitialsAvatarUrl(commit.authorName, 22)}" width="22" height="22" alt="" data-author="${escapeHtml(commit.authorName)}" style="border-radius:50%;vertical-align:middle">
        <span class="detail-author">${escapeHtml(commit.authorName)} &lt;${escapeHtml(commit.authorEmail)}&gt;</span>
        <span class="detail-date">on ${formatDateFull(commit.authorTimestamp)}</span>
        ${
          commit.authorTimestamp !== commit.commitTimestamp
            ? `<div class="detail-commit-date">committed on ${formatDateFull(commit.commitTimestamp)}</div>`
            : ""
        }
      </div>
      ${
        commit.signatureStatus && commit.signatureStatus !== "none"
          ? `
        <div class="detail-signature">
          ${renderSignatureBadge(commit)}
          <span class="sig-label">${commit.signatureStatus === "good" ? "Verified" : commit.signatureStatus === "bad" ? "Bad Signature" : "Unknown"}</span>
          ${commit.signatureKey ? `<span class="sig-key">(Key: ${escapeHtml(commit.signatureKey)})</span>` : ""}
        </div>
      `
          : ""
      }
      <div class="detail-refs">${commit.refs
        .map((ref) => {
          let cls = "ref-tag";
          switch (ref.type) {
            case "head":
              cls += " ref-head";
              break;
            case "local":
              cls += " ref-local";
              break;
            case "remote":
              cls += " ref-remote";
              break;
            case "tag":
              cls += " ref-tag-label";
              break;
          }
          return `<span class="${cls}">${escapeHtml(ref.name)}</span>`;
        })
        .join("")}
      </div>
      ${
        commit.parents.length > 0
          ? `<div class="detail-parents">Parent: ${commit.parents
              .map(
                (p) =>
                  `<span class="parent-link" data-hash="${p}">${p.substring(0, 8)}</span>`,
              )
              .join(", ")}</div>`
          : ""
      }
      <div id="branches-containing"></div>
    </div>
    <div class="detail-files">
      <div class="files-header">
        <span class="files-title">Changed Files (${files.length})</span>
        <div class="files-toolbar">
          <button class="icon-btn ${state.fileViewMode === "tree" ? "active" : ""}" id="btn-tree-view" title="Tree view"><span class="codicon codicon-list-tree"></span></button>
          <button class="icon-btn ${state.fileViewMode === "flat" ? "active" : ""}" id="btn-flat-view" title="Flat view"><span class="codicon codicon-list-flat"></span></button>
        </div>
      </div>
      <div class="file-tree" id="file-tree">
        ${state.fileViewMode === "tree" ? renderFileTree(fileTree, 0) : renderFlatFileList(files)}
      </div>
    </div>
  `;

  // Setup handlers
  document.getElementById("copy-hash")?.addEventListener("click", () => {
    vscode.postMessage({ type: "copy-to-clipboard", text: commit.hash });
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
      const file = files.find((candidate) => candidate.path === filePath);
      vscode.postMessage({
        type: "open-diff",
        hash: commit.hash,
        filePath,
        leftFilePath: file?.oldPath || filePath,
        rightFilePath: filePath,
      });
    });
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const filePath = (el as HTMLElement).dataset.path!;
      const file = files.find((candidate) => candidate.path === filePath);
      showFileContextMenu(e as MouseEvent, commit.hash, filePath, file?.oldPath);
    });
  });

  // Tree / Flat toggle
  document.getElementById("btn-tree-view")?.addEventListener("click", () => {
    state.fileViewMode = "tree";
    renderCommitDetail();
  });
  document.getElementById("btn-flat-view")?.addEventListener("click", () => {
    state.fileViewMode = "flat";
    renderCommitDetail();
  });

  // Render branches containing if available
  renderBranchesContaining();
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
      return `
      <div class="file-node ${statusClass}" style="padding-left: ${indent}px;"
        data-path="${escapeHtml(node.path)}">
        <span class="file-icon">${getFileIcon(node.name)}</span>
        <span class="file-name">${escapeHtml(node.name)}</span>
      </div>
    `;
    })
    .join("");
}

// ── Context Menus ──

function showCommitContextMenu(e: MouseEvent, hash: string): void {
  removeContextMenu();
  const commit = state.commits.find((c) => c.hash === hash);
  if (!commit) return;

  const isHead = commit.refs.some((r) => r.type === "head");
  const multiSelected =
    state.selectedCommits.size > 1 && state.selectedCommits.has(hash);

  const items: MenuItem[] = [];

  // Multi-select operations
  if (multiSelected) {
    items.push(
      {
        label: `Cherry-Pick ${state.selectedCommits.size} Commits`,
        icon: "⌘",
        action: () => {
          // Sort by commit order (oldest first) to cherry-pick in correct sequence
          const ordered = state.commits
            .filter((c) => state.selectedCommits.has(c.hash))
            .map((c) => c.hash)
            .reverse();
          vscode.postMessage({ type: "cherry-pick-multiple", hashes: ordered });
          state.selectedCommits.clear();
        },
      },
      {
        label: `Compare First ↔ Last`,
        icon: "⇆",
        action: () => {
          const hashes = Array.from(state.selectedCommits);
          vscode.postMessage({
            type: "compare-two-commits",
            hash1: hashes[0],
            hash2: hashes[hashes.length - 1],
          });
        },
      },
      { kind: "separator" },
    );
  }

  items.push(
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
        vscode.postMessage({ type: "copy-to-clipboard", text: commit.subject }),
    },
    { kind: "separator" },
    { kind: "group", label: "Compare" },
    {
      label: "Compare with Local",
      icon: "⇆",
      action: () => {
        if (
          state.selectedCommit?.hash === hash &&
          state.selectedFiles.length > 0
        ) {
          vscode.postMessage({
            type: "diff-with-local",
            hash,
            filePath: state.selectedFiles[0].path,
          });
        } else {
          state.pendingAction = {
            kind: "diff-with-local-first-file",
            hash,
          };
          selectCommit(hash);
        }
      },
    },
  );

  // Compare Two Commits
  if (state.compareHash && state.compareHash !== hash) {
    items.push({
      label: `Compare with ${state.compareHash.substring(0, 8)}`,
      icon: "⇆",
      action: () => {
        vscode.postMessage({
          type: "compare-two-commits",
          hash1: state.compareHash!,
          hash2: hash,
        });
        state.compareHash = null;
      },
    });
  }
  items.push({
    label: "Select for Compare",
    icon: "⇆",
    action: () => {
      state.compareHash = hash;
    },
  });

  items.push({ kind: "separator" });
  items.push(
    { kind: "group", label: "Branch" },
    {
      label: "Create Branch from Here...",
      icon: "+",
      action: () =>
        vscode.postMessage({ type: "new-branch-from-commit", from: hash }),
    },
    {
      label: "Checkout This Commit",
      icon: "↧",
      action: () => vscode.postMessage({ type: "checkout-branch", name: hash }),
    },
  );

  items.push({ kind: "separator" });
  items.push(
    { kind: "group", label: "Apply" },
    {
      label: "Cherry-Pick",
      icon: "⌘",
      action: () => vscode.postMessage({ type: "cherry-pick", hash }),
    },
    {
      label: "Revert Commit",
      icon: "↶",
      action: () => vscode.postMessage({ type: "revert-commit", hash }),
    },
    {
      label: "Extract Files from This Commit...",
      action: () => showExtractFilesDialog(hash),
    },
  );

  // HEAD-specific actions
  if (isHead) {
    items.push({ kind: "separator" });
    items.push({
      label: "Uncommit (Undo Last Commit)",
      icon: "↶",
      action: () => vscode.postMessage({ type: "uncommit" }),
    });
  }

  // Rewrite actions
  items.push({ kind: "separator" });
  items.push(
    { kind: "group", label: "Edit" },
    {
      label: "Reword Commit Message...",
      icon: "✎",
      action: () => vscode.postMessage({ type: "reword-commit", hash }),
    },
    {
      label: "Drop Commit",
      icon: "✕",
      danger: true,
      action: async () => {
        const confirmed = await showDangerConfirmDialog({
          title: "Drop commit?",
          primaryLabel: "Drop Commit",
          message: "This will rebase the current branch and remove",
          hash,
          ref: commit.subject,
        });
        if (!confirmed) return;
        vscode.postMessage({ type: "drop-commit", hash });
      },
    },
    {
      label: "Fixup to This Commit",
      action: () => vscode.postMessage({ type: "fixup-commit", hash }),
    },
    {
      label: "Squash Commit for This...",
      action: () => vscode.postMessage({ type: "squash-commit", hash }),
    },
    {
      label: "Interactive Rebase from Here...",
      icon: "↻",
      action: () =>
        vscode.postMessage({ type: "fetch-interactive-rebase", onto: hash }),
    },
  );

  items.push({ kind: "separator" });
  items.push(
    { kind: "group", label: "Reset" },
    {
      label: "Reset Current Branch → Soft",
      action: async () => {
        const confirmed = await showDangerConfirmDialog({
          title: "Reset current branch (soft)?",
          primaryLabel: "Reset Soft",
          message: "Move HEAD to",
          hash,
          ref: commit.subject,
          secondary: "Index and working tree are kept.",
          severity: "info",
        });
        if (!confirmed) return;
        vscode.postMessage({ type: "reset-to-commit", hash, mode: "soft" });
      },
    },
    {
      label: "Reset Current Branch → Mixed",
      action: async () => {
        const confirmed = await showDangerConfirmDialog({
          title: "Reset current branch (mixed)?",
          primaryLabel: "Reset Mixed",
          message: "Move HEAD and reset the index to",
          hash,
          ref: commit.subject,
          secondary: "Working tree changes are kept.",
          severity: "info",
        });
        if (!confirmed) return;
        vscode.postMessage({ type: "reset-to-commit", hash, mode: "mixed" });
      },
    },
    {
      label: "Reset Current Branch → Hard",
      danger: true,
      action: async () => {
        const confirmed = await showDangerConfirmDialog({
          title: "Reset current branch (hard)?",
          primaryLabel: "Reset Hard",
          message: "This will discard all local changes and move HEAD to",
          hash,
          ref: commit.subject,
        });
        if (!confirmed) return;
        vscode.postMessage({
          type: "reset-to-commit-with-mode",
          hash,
          mode: "hard",
        });
      },
    },
    {
      label: "Reset Current Branch → Keep",
      action: async () => {
        const confirmed = await showDangerConfirmDialog({
          title: "Reset current branch (keep)?",
          primaryLabel: "Reset Keep",
          message: "Move HEAD to",
          hash,
          ref: commit.subject,
          secondary: "Local modifications are kept (refuses if conflicting).",
          severity: "info",
        });
        if (!confirmed) return;
        vscode.postMessage({
          type: "reset-to-commit-with-mode",
          hash,
          mode: "keep",
        });
      },
    },
  );

  items.push({ kind: "separator" });
  items.push(
    {
      label: "Create Tag...",
      icon: "+",
      action: () => vscode.postMessage({ type: "new-tag-at-commit", hash }),
    },
    {
      label: "Push Up To This Commit...",
      icon: "↑",
      danger: true,
      action: async () => {
        const confirmed = await showDangerConfirmDialog({
          title: "Push up to this commit?",
          primaryLabel: "Force Push",
          message:
            "This rewrites remote history (uses --force-with-lease). HEAD will move to",
          hash,
          ref: commit.subject,
        });
        if (!confirmed) return;
        vscode.postMessage({
          type: "push-up-to-commit",
          hash,
          remote: "origin",
        });
      },
    },
    {
      label: "Create Patch from Commit",
      action: () =>
        vscode.postMessage({ type: "create-patch-from-commit", hash }),
    },
  );

  // Browser integration
  items.push({ kind: "separator" });
  items.push(
    {
      label: "Open in Browser",
      icon: "→",
      action: () => vscode.postMessage({ type: "open-in-browser", hash }),
    },
    {
      label: "Copy Web Link",
      icon: "⧉",
      action: () => vscode.postMessage({ type: "copy-web-link", hash }),
    },
  );

  showContextMenu(e.clientX, e.clientY, items, {
    hash: commit.shortHash,
    subject: commit.subject,
  });
}

function showBranchContextMenu(e: MouseEvent, branchName: string): void {
  removeContextMenu();
  const branchInfo = state.branches.find((b) => b.name === branchName);
  const isRemote = branchInfo?.remote;
  const needsUpstream = !branchInfo?.upstream;
  const pushRemote = getUpstreamRemote(branchInfo?.upstream) || "origin";
  const items: MenuItem[] = [];

  if (isRemote) {
    // Remote branch context menu
    items.push(
      { kind: "group", label: "Branch" },
      {
        label: "Checkout (create local branch)",
        icon: "↧",
        action: () =>
          vscode.postMessage({ type: "checkout-branch", name: branchName }),
      },
      {
        label: `New Branch from '${branchName}'...`,
        icon: "+",
        action: () =>
          vscode.postMessage({
            type: "new-branch-from-branch",
            from: branchName,
          }),
      },
      { kind: "separator" },
      { kind: "group", label: "Sync" },
      {
        label: "Merge into Current...",
        icon: "⤳",
        action: () => showMergeOptionsDialog(branchName),
      },
      {
        label: "Rebase Current onto This",
        icon: "↻",
        action: () =>
          vscode.postMessage({ type: "rebase-onto", name: branchName }),
      },
      {
        label: "Checkout and Rebase onto Current",
        icon: "↻",
        action: () =>
          vscode.postMessage({
            type: "checkout-and-rebase",
            name: branchName,
          }),
      },
      { kind: "separator" },
      { kind: "group", label: "Compare" },
      {
        label: "Compare with Current",
        icon: "⇆",
        action: () =>
          vscode.postMessage({
            type: "compare-with-current",
            name: branchName,
          }),
      },
      { kind: "separator" },
      {
        label: "Delete Remote Branch",
        icon: "✕",
        danger: true,
        action: () => {
          const remote = isRemote || "origin";
          const shortName = branchName.replace(/^[^/]+\//, "");
          vscode.postMessage({
            type: "delete-remote-branch",
            name: shortName,
            remote,
          });
        },
      },
    );
  } else {
    // Local branch context menu
    items.push(
      { kind: "group", label: "Branch" },
      {
        label: "Checkout",
        icon: "↧",
        action: () =>
          vscode.postMessage({ type: "checkout-branch", name: branchName }),
      },
      {
        label: `New Branch from '${branchName}'...`,
        icon: "+",
        action: () =>
          vscode.postMessage({
            type: "new-branch-from-branch",
            from: branchName,
          }),
      },
      {
        label: "Rename Branch...",
        icon: "✎",
        action: () =>
          vscode.postMessage({
            type: "rename-branch-dialog",
            name: branchName,
          }),
      },
      { kind: "separator" },
      { kind: "group", label: "Sync" },
      {
        label: "Merge into Current...",
        icon: "⤳",
        action: () => showMergeOptionsDialog(branchName),
      },
      {
        label: "Rebase Current onto This",
        icon: "↻",
        action: () =>
          vscode.postMessage({ type: "rebase-onto", name: branchName }),
      },
      {
        label: "Checkout and Rebase onto Current",
        icon: "↻",
        action: () =>
          vscode.postMessage({
            type: "checkout-and-rebase",
            name: branchName,
          }),
      },
      {
        label: "Update Branch (Fetch + Merge Upstream)",
        action: () => {
          vscode.postMessage({ type: "update-branch", name: branchName, strategy: "merge" });
        },
      },
      {
        label: "Update Branch (Fetch + Rebase Upstream)",
        action: () => {
          vscode.postMessage({ type: "update-branch", name: branchName, strategy: "rebase" });
        },
      },
      { kind: "separator" },
      { kind: "group", label: "Compare" },
      {
        label: "Compare with Current",
        icon: "⇆",
        action: () =>
          vscode.postMessage({
            type: "compare-with-current",
            name: branchName,
          }),
      },
      {
        label: "Compare File Tree...",
        icon: "⇆",
        action: () =>
          vscode.postMessage({
            type: "compare-branches",
            from: state.currentBranch,
            to: branchName,
          }),
      },
      { kind: "separator" },
      { kind: "group", label: "Push" },
      {
        label: "Push Branch",
        icon: "↑",
        kbd: "⌘⇧K",
        action: () =>
          vscode.postMessage({
            type: "push-branch",
            name: branchName,
            remote: pushRemote,
            force: false,
            setUpstream: needsUpstream,
            upstream: branchInfo?.upstream,
          }),
      },
      {
        label: "Push with Preview...",
        icon: "↑",
        action: () =>
          vscode.postMessage({
            type: "fetch-push-preview",
            remote: pushRemote,
            branch: branchName,
            upstream: branchInfo?.upstream,
          }),
      },
      {
        label: "Set as Upstream",
        action: () =>
          vscode.postMessage({
            type: "set-upstream",
            branch: branchName,
            upstream: `${pushRemote}/${branchName}`,
          }),
      },
      { kind: "separator" },
      {
        label: "Delete Branch",
        icon: "✕",
        danger: true,
        action: async () => {
          const confirmed = await showDangerConfirmDialog({
            title: "Delete branch?",
            primaryLabel: "Delete Branch",
            message: "This will permanently delete branch",
            ref: branchName,
            secondary: "This action cannot be undone.",
          });
          if (!confirmed) return;
          vscode.postMessage({
            type: "delete-branch",
            name: branchName,
            force: true,
          });
        },
      },
    );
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
  const menu = document.createElement("div");
  menu.className = "context-menu";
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
    const isExtended = "kind" in it || "icon" in it || "kbd" in it || "danger" in it || "submenuArrow" in it;
    const danger = isExtended && (it as { danger?: boolean }).danger === true;
    const icon = isExtended ? (it as { icon?: string }).icon : undefined;
    const kbd = isExtended ? (it as { kbd?: string }).kbd : undefined;
    const submenuArrow = isExtended
      ? (it as { submenuArrow?: boolean }).submenuArrow === true
      : false;

    const el = document.createElement("div");
    el.className = "context-menu-item" + (danger ? " danger" : "");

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
      removeContextMenu();
      it.action();
    });
    menu.appendChild(el);
  }

  document.body.appendChild(menu);
  clampContextMenuToViewport(menu, x, y);
  // Use mousedown (not click) so dismissal works even if DOM is rebuilt during the event
  setTimeout(() => {
    document.addEventListener("mousedown", removeContextMenu, { once: true });
    document.addEventListener("keydown", _onContextMenuKeyDown);
  }, 0);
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
  }
}

function removeContextMenu(): void {
  document.querySelector(".context-menu")?.remove();
  document.removeEventListener("keydown", _onContextMenuKeyDown);
}

// ── Filter Handlers ──

function setupFilterHandlers(): void {
  document.getElementById("text-filter")?.addEventListener(
    "input",
    debounce((e: Event) => {
      state.filter.text = (e.target as HTMLInputElement).value || undefined;
      vscode.postMessage({ type: "fetch-log", filter: state.filter });
    }, 500),
  );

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

  document.getElementById("paths-filter")?.addEventListener(
    "input",
    debounce((e: Event) => {
      const value = (e.target as HTMLInputElement).value;
      state.filter.paths = value ? [value] : undefined;
      vscode.postMessage({ type: "fetch-log", filter: state.filter });
    }, 500),
  );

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
    vscode.postMessage({ type: "refresh" });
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

function setupBranchSearch(): void {
  document.getElementById("branch-search")?.addEventListener("input", (e) => {
    state.branchSearchText = (e.target as HTMLInputElement).value;
    renderBranchTree();
  });
}

// ── Resize Handles ──

function setupResizeHandles(): void {
  const leftHandle = document.getElementById("resize-left");
  const rightHandle = document.getElementById("resize-right");
  const branchPanel = document.getElementById("branch-panel");
  const detailPanel = document.getElementById("detail-panel");

  if (leftHandle && branchPanel) {
    setupResize(leftHandle, branchPanel, "width", 100, 400);
  }
  if (rightHandle && detailPanel) {
    setupResize(rightHandle, detailPanel, "width", 200, 600, true);
  }
}

function setupResize(
  handle: HTMLElement,
  panel: HTMLElement,
  prop: string,
  min: number,
  max: number,
  reverse = false,
): void {
  let startX: number;
  let startWidth: number;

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
    const newWidth = Math.max(min, Math.min(max, startWidth + delta));
    panel.style.width = `${newWidth}px`;
    panel.style.minWidth = `${newWidth}px`;
    panel.style.maxWidth = `${newWidth}px`;
  }

  function onMouseUp() {
    document.removeEventListener("mousemove", onMouseMove);
    document.removeEventListener("mouseup", onMouseUp);
    document.body.style.cursor = "";
  }
}

// ── Helpers ──

function syncSelectionWithCommitList(): void {
  const visibleHashes = new Set(state.commits.map((commit) => commit.hash));
  state.selectedCommits = new Set(
    Array.from(state.selectedCommits).filter((hash) => visibleHashes.has(hash)),
  );

  if (!state.selectedCommit) {
    state.selectedIndex = -1;
    state.selectedFiles = [];
    state.requestedCommitDetailHash = null;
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

function selectCommit(hash: string): void {
  // In compare-panel mode `state.commits` is empty — the diverged commits live
  // on `state.compare`. Look there too so things like clicking a parent hash
  // in the detail panel don't blow away the current selection.
  let commit = state.commits.find((c) => c.hash === hash);
  if (!commit && state.compare) {
    commit =
      state.compare.onlyInBranch.find((c) => c.hash === hash) ||
      state.compare.onlyInOther.find((c) => c.hash === hash);
  }
  if (commit) {
    state.selectedCommit = commit;
    state.selectedIndex = state.commits.indexOf(commit);
    state.requestedCommitDetailHash = hash;
  } else if (_isComparePanel) {
    // Parent / ancestor commit not in the diverged set — fetch detail anyway
    // so the user can still inspect it, but keep the previous selection
    // metadata intact rather than blanking the panel.
    state.requestedCommitDetailHash = hash;
  } else {
    state.selectedIndex = -1;
    state.selectedCommit = null;
    state.selectedFiles = [];
    state.requestedCommitDetailHash = null;
    return;
  }
  vscode.postMessage({ type: "fetch-commit-detail", hash });
  vscode.postMessage({ type: "fetch-branches-containing", hash });
  renderVisible();
  updateStatusBar();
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
    document.getElementById("root")?.prepend(bar);
  } else if (!state.loading && existing) {
    existing.remove();
  }
}

function debounce<T extends (...args: any[]) => void>(fn: T, ms: number): T {
  let timer: ReturnType<typeof setTimeout>;
  return ((...args: any[]) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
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

  let buttons = "";
  if (opType === "rebase") {
    buttons = `
      <button class="op-btn" id="op-continue">Continue</button>
      <button class="op-btn" id="op-skip">Skip</button>
      <button class="op-btn op-btn-danger" id="op-abort">Abort</button>
    `;
  } else if (opType === "cherry-pick") {
    buttons = `
      <button class="op-btn" id="op-continue">Continue</button>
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
    <div class="operation-banner op-${opType}">
      <span class="op-label">⚠ ${label}${detail ? ": " + escapeHtml(detail) : ""} in progress</span>
      <div class="op-actions">${buttons}</div>
    </div>
  `;

  document.getElementById("op-continue")?.addEventListener("click", () => {
    vscode.postMessage({ type: `${opType}-continue` as any });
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
            <div class="stash-entry" data-index="${s.index}">
              <span class="stash-name" title="${escapeHtml(s.message)}">${escapeHtml(s.message || `stash@{${s.index}}`)}</span>
              <div class="stash-actions">
                <button class="icon-btn stash-apply-btn" data-index="${s.index}" title="Apply"><span class="codicon codicon-run"></span></button>
                <button class="icon-btn stash-pop-btn" data-index="${s.index}" title="Pop"><span class="codicon codicon-reply"></span></button>
                <button class="icon-btn stash-drop-btn" data-index="${s.index}" title="Drop"><span class="codicon codicon-close"></span></button>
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
  document.getElementById("btn-stash-clear")?.addEventListener("click", () => {
    vscode.postMessage({ type: "stash-clear" });
  });

  // Individual stash actions
  container.querySelectorAll(".stash-apply-btn").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const index = parseInt((el as HTMLElement).dataset.index!, 10);
      vscode.postMessage({ type: "stash-apply", index });
    });
  });

  container.querySelectorAll(".stash-pop-btn").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const index = parseInt((el as HTMLElement).dataset.index!, 10);
      vscode.postMessage({ type: "stash-pop", index });
    });
  });

  container.querySelectorAll(".stash-drop-btn").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const index = parseInt((el as HTMLElement).dataset.index!, 10);
      vscode.postMessage({ type: "stash-drop", index });
    });
  });

  // Stash entry context menu
  container.querySelectorAll(".stash-entry").forEach((el) => {
    el.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      const index = parseInt((el as HTMLElement).dataset.index!, 10);
      showStashContextMenu(ev as MouseEvent, index);
    });
  });
}

function showStashContextMenu(e: MouseEvent, index: number): void {
  removeContextMenu();
  const items: MenuItem[] = [
    { kind: "group", label: "Apply" },
    {
      label: "Apply Stash",
      icon: "↧",
      action: () => vscode.postMessage({ type: "stash-apply", index }),
    },
    {
      label: "Pop Stash",
      icon: "↥",
      action: () => vscode.postMessage({ type: "stash-pop", index }),
    },
    { kind: "separator" },
    {
      label: "Drop Stash",
      icon: "✕",
      danger: true,
      action: () => vscode.postMessage({ type: "stash-drop", index }),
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
      action: () => vscode.postMessage({ type: "delete-tag", name: tagName }),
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
      <div class="file-tree" id="file-tree">
        ${renderFlatFileList(files)}
      </div>
    </div>
  `;

  container.querySelectorAll(".file-node").forEach((el) => {
    el.addEventListener("click", () => {
      const filePath = (el as HTMLElement).dataset.path!;
      const file = files.find((candidate) => candidate.path === filePath);
      vscode.postMessage({
        type: "open-diff",
        leftRef: hash1,
        rightRef: hash2,
        title: `${filePath} (${leftLabel} ↔ ${rightLabel})`,
        filePath,
        leftFilePath: file?.oldPath || filePath,
        rightFilePath: filePath,
      });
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
        <div class="git-log-container">
          <div class="commit-list-panel cmp-panel">
            <div class="cmp-summary">
              Loading comparison
              ${
                _compareInit
                  ? `<span class="cmp-branch-current">${escapeHtml(_compareInit.branch)}</span> ↔ <span class="cmp-branch-other">${escapeHtml(_compareInit.otherBranch)}</span>`
                  : ""
              }
            </div>
          </div>
          <div class="resize-handle" id="resize-right"></div>
          <div class="detail-panel" id="detail-panel">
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
    return;
  }
  root.innerHTML = `
    <div class="toolwindow-shell">
      <div class="git-log-container">
        ${renderComparePanel(cmp)}
        <div class="resize-handle" id="resize-right"></div>
        <div class="detail-panel" id="detail-panel">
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
          cmp.selectedHash,
        )}
        ${renderComparePane(
          "bottom",
          `Commits that exist in <strong>${escapeHtml(cmp.otherBranch)}</strong> but don&#39;t exist in <strong>${escapeHtml(cmp.branch)}</strong>`,
          cmp.onlyInOther,
          cmp.bottomFilter,
          cmp.selectedHash,
        )}
      </div>
    </div>
  `;
}

function filterCompareCommits(
  commits: CommitInfo[],
  filter: string,
): CommitInfo[] {
  if (!filter) return commits;
  const q = filter.toLowerCase();
  return commits.filter((c) => {
    return (
      c.hash.toLowerCase().includes(q) ||
      c.shortHash.toLowerCase().includes(q) ||
      c.subject.toLowerCase().includes(q) ||
      c.authorName.toLowerCase().includes(q)
    );
  });
}

function renderComparePane(
  paneId: "top" | "bottom",
  titleHtml: string,
  commits: CommitInfo[],
  filter: string,
  selectedHash: string | null,
): string {
  const filtered = filterCompareCommits(commits, filter);
  return `
    <div class="cmp-pane" data-pane="${paneId}">
      <div class="cmp-pane-toolbar">
        <div class="cmp-filter-group">
          <input type="text" class="search-input cmp-filter-input"
            data-pane="${paneId}"
            placeholder="Text or hash" value="${escapeHtml(filter)}">
        </div>
        <div class="cmp-filter-group">
          <button class="filter-chip-btn" disabled title="Branch filter (n/a)">Branch <span class="codicon codicon-chevron-down"></span></button>
          <button class="filter-chip-btn" disabled title="User filter (n/a)">User <span class="codicon codicon-chevron-down"></span></button>
          <button class="filter-chip-btn" disabled title="Date filter (n/a)">Date <span class="codicon codicon-chevron-down"></span></button>
        </div>
        <div class="cmp-toolbar-spacer"></div>
        <button class="icon-btn cmp-pane-refresh" data-pane="${paneId}" title="Refresh comparison">
          <span class="codicon codicon-refresh"></span>
        </button>
      </div>
      <div class="cmp-pane-header">
        <span class="cmp-pane-title">${titleHtml}</span>
        <span class="cmp-pane-count">${filtered.length}${filter ? `/${commits.length}` : ""}</span>
      </div>
      ${
        filtered.length === 0
          ? `<div class="cmp-pane-empty">${
              filter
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
                    ? `<line x1="7" y1="0" x2="7" y2="8" stroke="${laneColor}" stroke-width="1.25" />`
                    : "";
                const bottom =
                  i < lastIdx
                    ? `<line x1="7" y1="14" x2="7" y2="22" stroke="${laneColor}" stroke-width="1.25" />`
                    : "";
                const dot = `<circle class="graph-node" cx="7" cy="11" r="3.2" fill="var(--ig-bg)" stroke="${laneColor}" stroke-width="1.5" />`;
                return `<svg class="graph-svg" width="14" height="22">${top}${bottom}${dot}</svg>`;
              };
              return `
        <div class="cmp-pane-list-header">
          <span class="cmp-col-graph" aria-label="Graph"></span>
          <span class="cmp-col-hash">Hash</span>
          <span class="cmp-col-subject">Subject</span>
          <span class="cmp-col-author">Author</span>
          <span class="cmp-col-date">Date</span>
        </div>
        <div class="cmp-pane-body" data-pane-body="${paneId}">
          ${filtered
            .map((c, i) => {
              const date = formatDate(c.authorTimestamp);
              const isSel = selectedHash === c.hash;
              return `
                <div class="cmp-commit-row${isSel ? " selected" : ""}" data-hash="${escapeHtml(c.hash)}" title="${escapeHtml(c.subject)}">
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
      state.requestedCommitDetailHash = hash;
      vscode.postMessage({ type: "fetch-commit-detail", hash });
      vscode.postMessage({ type: "fetch-branches-containing", hash });

      // Selection class toggle still runs across the whole document — both
      // panes share the single-selection invariant.
      document.querySelectorAll(".cmp-commit-row").forEach((r) => {
        const h = (r as HTMLElement).dataset.hash;
        r.classList.toggle("selected", h === hash);
      });
      renderCommitDetail();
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
          cmp.selectedHash,
        )
      : renderComparePane(
          "bottom",
          `Commits that exist in <strong>${escapeHtml(cmp.otherBranch)}</strong> but don&#39;t exist in <strong>${escapeHtml(cmp.branch)}</strong>`,
          cmp.onlyInOther,
          cmp.bottomFilter,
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

function showConflictFiles(files: FileChange[]): void {
  if (files.length === 0) return;
  const container = document.getElementById("commit-detail");
  if (!container) return;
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
      return `
      <div class="file-node ${statusClass}" data-path="${escapeHtml(file.path)}">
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
  return /^[a-f0-9]{8,40}$/i.test(ref) ? ref.substring(0, 8) : ref;
}

// ── Feature 4: Console Tab ──

function setupTabHandlers(): void {
  document.getElementById("tab-log")?.addEventListener("click", () => {
    state.activeTab = "log";
    render();
  });
  document.getElementById("tab-console")?.addEventListener("click", () => {
    state.activeTab = "console";
    vscode.postMessage({ type: "fetch-console-log" });
    render();
  });
  document.getElementById("tab-compare")?.addEventListener("click", (e) => {
    // Don't switch when the click was on the close × inside the tab.
    if ((e.target as HTMLElement).id === "tab-compare-close") return;
    state.activeTab = "compare";
    render();
  });
  document.getElementById("tab-compare-close")?.addEventListener("click", (e) => {
    e.stopPropagation();
    state.compare = null;
    state.selectedCommit = null;
    state.selectedFiles = [];
    if (state.activeTab === "compare") state.activeTab = "log";
    render();
  });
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
      <div class="console-output" id="console-output">
        ${state.consoleEntries
          .map(
            (e) => `
          <div class="console-entry ${e.isError ? "console-error" : ""}">
            <span class="console-time">${new Date(e.timestamp).toLocaleTimeString()}</span>
            <span class="console-cmd">$ git ${escapeHtml(e.command)}</span>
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

// ── Author Avatars (calm letter circles, no Gravatar fetch) ──

function getInitialsAvatarUrl(name: string, size: number = 14): string {
  const initials =
    name.split(/\s+/).filter(Boolean).slice(0, 2).map((s) => s[0]).join("").toUpperCase() || "?";
  const hue = [...name].reduce(
    (h, c) => (h * 31 + c.charCodeAt(0)) & 0xffff,
    0,
  ) % 360;
  const fontSize = Math.round(size * 0.48);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${size / 2}" fill="hsl(${hue},34%,42%)"/><text x="50%" y="50%" dominant-baseline="central" text-anchor="middle" fill="rgba(255,255,255,0.92)" font-size="${fontSize}px" font-family="-apple-system, system-ui, sans-serif" font-weight="600">${initials}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

// Backwards-compat shim. Now returns the local letter avatar — Gravatar
// fetches were dropped per the redesign (avoids photo noise + network flicker).
function getGravatarUrl(_email: string, size: number = 16): string {
  return getInitialsAvatarUrl("?", size);
}

function handleAvatarError(img: HTMLImageElement, name: string): void {
  img.onerror = null;
  img.src = getInitialsAvatarUrl(name, img.width || 14);
}
(window as any).handleAvatarError = handleAvatarError;

function md5(str: string): string {
  // RFC 1321 MD5 implementation for Gravatar hashing
  function toUTF8(s: string): number[] {
    const bytes: number[] = [];
    for (let i = 0; i < s.length; i++) {
      let c = s.charCodeAt(i);
      if (c < 0x80) bytes.push(c);
      else if (c < 0x800) {
        bytes.push(0xc0 | (c >> 6));
        bytes.push(0x80 | (c & 0x3f));
      } else if (c < 0x10000) {
        bytes.push(0xe0 | (c >> 12));
        bytes.push(0x80 | ((c >> 6) & 0x3f));
        bytes.push(0x80 | (c & 0x3f));
      } else {
        c -= 0x10000;
        bytes.push(0xf0 | (c >> 18));
        bytes.push(0x80 | ((c >> 12) & 0x3f));
        bytes.push(0x80 | ((c >> 6) & 0x3f));
        bytes.push(0x80 | (c & 0x3f));
      }
    }
    return bytes;
  }
  const msg = toUTF8(str);
  const len = msg.length;
  // Pad message
  msg.push(0x80);
  while (msg.length % 64 !== 56) msg.push(0);
  // Append bit length (little-endian, 64-bit)
  const bitLen = len * 8;
  for (let i = 0; i < 8; i++) msg.push((bitLen >>> (i * 8)) & 0xff);

  // MD5 helper functions
  const add32 = (a: number, b: number) => (a + b) & 0xffffffff;
  const rotl = (x: number, n: number) => (x << n) | (x >>> (32 - n));

  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5,
    9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11,
    16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10,
    15, 21,
  ];
  const K = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a,
    0xa8304613, 0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be,
    0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340,
    0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8,
    0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
    0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa,
    0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92,
    0xffeff47d, 0x85845dd1, 0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
    0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
  ];

  let a0 = 0x67452301,
    b0 = 0xefcdab89,
    c0 = 0x98badcfe,
    d0 = 0x10325476;

  for (let offset = 0; offset < msg.length; offset += 64) {
    const M: number[] = [];
    for (let j = 0; j < 16; j++) {
      const i = offset + j * 4;
      M[j] =
        msg[i] | (msg[i + 1] << 8) | (msg[i + 2] << 16) | (msg[i + 3] << 24);
    }
    let A = a0,
      B = b0,
      C = c0,
      D = d0;
    for (let i = 0; i < 64; i++) {
      let F: number, g: number;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      F = add32(add32(F, A), add32(K[i], M[g]));
      A = D;
      D = C;
      C = B;
      B = add32(B, rotl(F, S[i]));
    }
    a0 = add32(a0, A);
    b0 = add32(b0, B);
    c0 = add32(c0, C);
    d0 = add32(d0, D);
  }

  // Convert to hex string (little-endian)
  let hex = "";
  for (const v of [a0, b0, c0, d0]) {
    for (let i = 0; i < 4; i++)
      hex += ((v >>> (i * 8)) & 0xff).toString(16).padStart(2, "0");
  }
  return hex;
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

function showDangerConfirmDialog(
  opts: DangerConfirmOptions,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    removeContextMenu();
    const existing = document.getElementById("danger-confirm-dialog");
    if (existing) existing.remove();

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
      document.removeEventListener("keydown", onKey, true);
      overlay.remove();
      resolve(result);
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        cleanup(false);
      } else if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        cleanup(true);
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

function showInteractiveRebaseDialog(): void {
  removeContextMenu();
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "rebase-dialog";
  overlay.innerHTML = `
    <div class="modal-dialog rebase-dialog">
      <div class="modal-header">
        <span>Interactive Rebase onto ${escapeHtml(state.rebaseOnto)}</span>
        <button class="icon-btn" id="btn-close-rebase"><span class="codicon codicon-close"></span></button>
      </div>
      <div class="modal-body">
        <div class="dialog-stack">
          <div>
            <div class="dialog-section-title">
              <span>Commits to rebase</span>
              <span class="accent-count">${state.rebaseEntries.length}</span>
            </div>
            <div class="dialog-list rebase-entries" id="rebase-entries">
              ${state.rebaseEntries
                .map(
                  (e, i) => `
                <div class="rebase-entry" data-index="${i}" draggable="true">
                  <span class="rebase-drag-handle codicon codicon-gripper"></span>
                  <select class="rebase-action dialog-input" data-index="${i}" style="width:auto;height:24px;font-family:var(--ig-font-ui);font-size:11.5px;padding:0 6px">
                    <option value="pick" ${e.action === "pick" ? "selected" : ""}>pick</option>
                    <option value="reword" ${e.action === "reword" ? "selected" : ""}>reword</option>
                    <option value="edit" ${e.action === "edit" ? "selected" : ""}>edit</option>
                    <option value="squash" ${e.action === "squash" ? "selected" : ""}>squash</option>
                    <option value="fixup" ${e.action === "fixup" ? "selected" : ""}>fixup</option>
                    <option value="drop" ${e.action === "drop" ? "selected" : ""}>drop</option>
                  </select>
                  <span class="rebase-hash">${e.hash.substring(0, 8)}</span>
                  <span class="rebase-subject">${escapeHtml(e.subject)}</span>
                </div>
              `,
                )
                .join("")}
            </div>
          </div>
        </div>
      </div>
      <div class="modal-footer">
        <label class="dialog-checkbox" style="margin-right:auto;cursor:pointer">
          <input type="checkbox" id="rebase-autosquash" />
          Auto-squash (--autosquash)
        </label>
        <button class="btn btn-primary" id="btn-exec-rebase">Start Rebase</button>
        <button class="btn" id="btn-cancel-rebase">Cancel</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  // Action change handlers
  overlay.querySelectorAll(".rebase-action").forEach((sel) => {
    sel.addEventListener("change", (e) => {
      const idx = parseInt((sel as HTMLElement).dataset.index!);
      state.rebaseEntries[idx].action = (sel as HTMLSelectElement)
        .value as RebaseEntry["action"];
    });
  });

  // Drag reorder
  setupRebaseDragReorder();

  document.getElementById("btn-exec-rebase")?.addEventListener("click", () => {
    const autosquash =
      (document.getElementById("rebase-autosquash") as HTMLInputElement)
        ?.checked ?? false;
    vscode.postMessage({
      type: "execute-interactive-rebase",
      onto: state.rebaseOnto,
      entries: state.rebaseEntries,
      autosquash,
    });
    overlay.remove();
  });
  document
    .getElementById("btn-cancel-rebase")
    ?.addEventListener("click", () => {
      overlay.remove();
    });
  document.getElementById("btn-close-rebase")?.addEventListener("click", () => {
    overlay.remove();
  });
}

function setupRebaseDragReorder(): void {
  const container = document.getElementById("rebase-entries");
  if (!container) return;

  let dragIdx: number | null = null;

  container.querySelectorAll(".rebase-entry").forEach((el) => {
    el.addEventListener("dragstart", (e) => {
      dragIdx = parseInt((el as HTMLElement).dataset.index!);
      (el as HTMLElement).classList.add("dragging");
    });
    el.addEventListener("dragend", () => {
      (el as HTMLElement).classList.remove("dragging");
      dragIdx = null;
    });
    el.addEventListener("dragover", (e) => {
      (e as DragEvent).preventDefault();
    });
    el.addEventListener("drop", (e) => {
      (e as DragEvent).preventDefault();
      if (dragIdx === null) return;
      const dropIdx = parseInt((el as HTMLElement).dataset.index!);
      if (dragIdx !== dropIdx) {
        const [moved] = state.rebaseEntries.splice(dragIdx, 1);
        state.rebaseEntries.splice(dropIdx, 0, moved);
        showInteractiveRebaseDialog(); // re-render
      }
    });
  });
}

// ── Feature 7: Push Dialog ──

function showPushDialog(): void {
  if (!state.pushPreview) return;
  removeContextMenu();
  const { remote, branch, upstream, commits } = state.pushPreview;
  const branchInfo = state.branches.find((b) => b.name === branch);
  const needsUpstream = !branchInfo?.upstream;
  const upstreamTarget = upstream || `${remote}/${branch}`;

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
              <div class="dialog-display"><span><span class="codicon codicon-git-branch"></span>${escapeHtml(branch)}</span></div>
            </div>
            <div class="dialog-arrow"><span class="codicon codicon-arrow-right"></span></div>
            <div class="dialog-col">
              <label class="dialog-label">Remote</label>
              <div class="dialog-display"><span><span class="codicon codicon-cloud"></span>${escapeHtml(upstreamTarget)}</span><span style="color:var(--ig-fg-dim);font-size:10px">${escapeHtml(remote)}</span></div>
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
          <label class="dialog-checkbox">
            <input type="checkbox" id="push-set-upstream" ${needsUpstream ? "checked" : ""}> Set upstream
          </label>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-primary" id="btn-exec-push" ${commits.length === 0 ? "disabled" : ""}>Push</button>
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
          ref: `${remote}/${branch}`,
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

  document.getElementById("btn-add-remote")?.addEventListener("click", () => {
    const name = window.prompt("Remote name", "origin")?.trim();
    if (!name) return;
    const url = window.prompt("Remote URL", "https://example.com/repo.git")?.trim();
    if (!url) return;
    vscode.postMessage({ type: "add-remote", name, url });
  });

  document.querySelectorAll<HTMLButtonElement>(".remote-rename-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const oldName = btn.dataset.remoteName || "";
      if (!oldName) return;
      const newName = window.prompt("New remote name", oldName)?.trim();
      if (!newName || newName === oldName) return;
      vscode.postMessage({ type: "rename-remote", oldName, newName });
    });
  });

  document.querySelectorAll<HTMLButtonElement>(".remote-url-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const name = btn.dataset.remoteName || "";
      const remote = state.remotes.find((item) => item.name === name);
      if (!remote) return;
      const url = window.prompt("New remote URL", remote.fetchUrl)?.trim();
      if (!url || url === remote.fetchUrl) return;
      vscode.postMessage({ type: "set-remote-url", name, url });
    });
  });

  document.querySelectorAll<HTMLButtonElement>(".remote-remove-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const name = btn.dataset.remoteName || "";
      if (!name) return;
      if (!window.confirm(`Remove remote "${name}"?`)) return;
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
  const total = ahead + behind;
  const aheadPct = total > 0 ? (ahead / total) * 100 : 0;
  return `<span class="tracking-bar" title="↑${ahead} ↓${behind}">
    <span class="tracking-ahead" style="width:${aheadPct}%"></span>
    <span class="tracking-behind" style="width:${100 - aheadPct}%"></span>
  </span>
  <span class="tracking-counts">↑${ahead} ↓${behind}</span>`;
}

// ── Worktree Section (in branch panel) ──

function renderWorktreeSection(count?: number): void {
  const container = document.getElementById("worktree-section");
  if (!container) return;
  container.innerHTML = `
    <div class="stash-section">
      <div class="section-header clickable-header" id="worktree-section-header" style="cursor:pointer">
        <span class="section-title">Worktrees${count !== undefined ? ` (${count})` : ""}</span>
        <span class="codicon codicon-source-control-view-icon" style="opacity:0.6;font-size:12px"></span>
      </div>
    </div>
  `;
  document.getElementById("worktree-section-header")?.addEventListener("click", () => {
    vscode.postMessage({ type: "fetch-worktrees" });
  });
}

// ── Submodule Section (in branch panel) ──

function renderSubmoduleSection(count?: number): void {
  const container = document.getElementById("submodule-section");
  if (!container) return;
  container.innerHTML = `
    <div class="stash-section">
      <div class="section-header clickable-header" id="submodule-section-header" style="cursor:pointer">
        <span class="section-title">Submodules${count !== undefined ? ` (${count})` : ""}</span>
        <span class="codicon codicon-source-control-view-icon" style="opacity:0.6;font-size:12px"></span>
      </div>
    </div>
  `;
  document.getElementById("submodule-section-header")?.addEventListener("click", () => {
    vscode.postMessage({ type: "fetch-submodules" });
  });
}

// ── Header Buttons ──

function setupHeaderButtons(): void {
  // Settings gear → GPG config
  document.querySelector<HTMLButtonElement>('[title="Settings"]')?.addEventListener("click", () => {
    vscode.postMessage({ type: "fetch-gpg-config" });
  });

  // Toggle Details panel
  let detailHidden = false;
  document.querySelector<HTMLButtonElement>('[title="Toggle Details"]')?.addEventListener("click", () => {
    const detailPanel = document.getElementById("detail-panel");
    if (detailPanel) {
      detailHidden = !detailHidden;
      detailPanel.style.display = detailHidden ? "none" : "";
    }
  });

  // Maximize: toggle a CSS class on the root container
  document.querySelector<HTMLButtonElement>('[title="Maximize"]')?.addEventListener("click", () => {
    document.querySelector(".git-log-container")?.classList.toggle("maximized");
  });

  // Close: ask the extension to close the bottom panel area
  document.querySelector<HTMLButtonElement>('[title="Close"]')?.addEventListener("click", () => {
    vscode.postMessage({ type: "close-panel" });
  });
}

function setupStatusBarHandlers(): void {
  document.getElementById("status-hash")?.addEventListener("click", () => {
    if (state.selectedCommit) {
      vscode.postMessage({
        type: "copy-to-clipboard",
        text: state.selectedCommit.hash,
      });
    }
  });
}

function updateStatusBar(): void {
  const bar = document.querySelector(".status-bar");
  if (!bar) return;
  const branchName = state.currentBranch || "—";
  const { ahead, behind } = getStatusBarCounts();
  const hash = state.selectedCommit?.shortHash || "";
  const commitCount = state.commits.length;

  bar.innerHTML = `
    <span class="status-branch" title="Current branch">
      <span class="codicon codicon-git-branch"></span>${escapeHtml(branchName)}
    </span>
    <span class="${ahead > 0 ? "status-ahead has" : "status-ahead"}" title="Ahead of upstream">↑ ${ahead}</span>
    <span class="${behind > 0 ? "status-behind has" : "status-behind"}" title="Behind upstream">↓ ${behind}</span>
    <span class="status-divider">·</span>
    <span title="Total commits in view">${commitCount} commits</span>
    <span class="status-spacer"></span>
    ${hash ? `<span class="status-hash" id="status-hash" title="Click to copy hash">${escapeHtml(hash)}</span><span class="status-divider">·</span>` : ""}
    <span>UTF-8</span>
  `;
  setupStatusBarHandlers();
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
            <input type="text" id="gpg-signing-key" class="dialog-input" value="${signingKey}" placeholder="GPG key ID">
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

// ── Submodules Info Dialog ──

function showSubmodulesInfo(
  submodules: { path: string; hash: string; name: string }[],
): void {
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal-dialog" style="width:500px;max-height:400px">
      <div class="modal-header">
        <span>Submodules (${submodules.length})</span>
        <button class="modal-close" id="btn-close-submodules">×</button>
      </div>
      <div class="modal-body">
        <div class="dialog-stack">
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
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal-dialog" style="width:500px;max-height:400px">
      <div class="modal-header">
        <span>Worktrees (${worktrees.length})</span>
        <button class="modal-close" id="btn-close-wt">×</button>
      </div>
      <div class="modal-body">
        <div class="dialog-stack">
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
                  <button class="btn btn-remove-wt" data-path="${wt.path}" title="${escapeHtml(removeTitle)}" style="padding:2px 8px;flex-shrink:0" ${removeDisabled ? "disabled" : ""}>×</button>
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
        <pre class="dialog-pre">${output}</pre>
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
      <span class="saved-filter-name" data-filter="${escapeHtml(encodeURIComponent(JSON.stringify(f.filter)))}">${escapeHtml(f.name)}</span>
      <button class="btn-delete-filter" data-name="${escapeHtml(f.name)}" style="opacity:0.5;cursor:pointer;border:none;background:none;color:inherit">×</button>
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
    const strategy = (document.getElementById("merge-strategy") as HTMLSelectElement).value;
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

// ── Extract Files Dialog ──

function showExtractFilesDialog(hash: string): void {
  // First fetch the file list for this commit
  vscode.postMessage({ type: "fetch-commit-files-for-extract", hash });
  // Response handled in message listener: "commit-files-for-extract-loaded"
}
