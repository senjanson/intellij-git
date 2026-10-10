import {
  FileChange,
  ShelfEntry,
  StashEntry,
  OperationState,
  Changelist,
} from "../shared/types";
import type { WebviewToExtensionMessage } from "../../types";

const vscodeApi = acquireVsCodeApi();
const vscode = {
  getState: () => vscodeApi.getState(),
  setState: (value: unknown) => vscodeApi.setState(value),
  postMessage: (message: WebviewToExtensionMessage) => vscodeApi.postMessage({
    ...message,
    workspaceRoot: state.workspaceRoot ?? undefined,
    repositoryGeneration: state.repositoryGeneration ?? undefined,
  }),
};

// ── Hunk types ──
interface HunkLine {
  type: "add" | "del" | "ctx";
  content: string;
  newNum?: number;
  oldNum?: number;
}
interface HunkBlock {
  header: string;
  lines: HunkLine[];
  patch: string; // minimal patch to apply this hunk
}

let state = {
  workspaceRoot: null as string | null,
  repositoryGeneration: null as number | null,
  staged: [] as FileChange[],
  unstaged: [] as FileChange[],
  commitMessage: "",
  amend: false,
  amendTargetHash: "HEAD" as string,
  recentCommits: [] as { hash: string; subject: string; date: string; message?: string }[],
  messageHistory: [] as string[],
  historyIndex: -1,
  // New state fields
  noVerify: false,
  signCommit: false,
  // IntelliJ commit options: Author and Sign-off commit.
  author: "",
  signOff: false,
  shelves: [] as ShelfEntry[],
  shelfExpanded: true,
  stashes: [] as StashEntry[],
  stashExpanded: true,
  operationState: { type: "none" } as OperationState,
  // Hunk diff state
  selectedFile: null as { path: string; staged: boolean } | null,
  hunkFile: null as string | null,
  hunkStaged: false,
  requestedHunkDiff: null as { path: string; staged: boolean; requestId: number } | null,
  hunkDiff: null as HunkBlock[] | null,
  hunkDiffText: null as string | null,
  hunkLoading: false,
  hunkError: null as string | null,
  // Feature state
  changelists: [] as Changelist[],
  changelistCollapsed: {} as Record<string, boolean>, // id -> collapsed
  selectedLines: new Set<string>(), // for line-level staging
  hunkVisibleLines: {} as Record<string, number>,
  // View options (Stage 3)
  groupByDir: false,
  showIgnored: false,
  ignoredFiles: [] as string[],
  ignoredLoading: false,
  ignoredError: null as string | null,
  commitPanelHeight: 190,
  savedWorkTab: null as "shelf" | "stash" | null,
  // Transient view state.  Arrays are used instead of Set so VS Code can
  // serialise the state without silently losing multi-selection.
  selectedFileKeys: [] as string[],
  selectionAnchorKey: null as string | null,
  pendingPaths: [] as string[],
  statusLoaded: false,
  statusLoading: true,
  statusError: null as string | null,
  operationRequestId: null as number | null,
  committing: false,
  commitSlow: false,
  directoryCollapsed: {} as Record<string, boolean>,
  hunkPanelHeight: 240,
  expandedShelfIds: [] as string[],
};

let commitWatchdog: number | null = null;
type SubmittedCommit = { message: string; amend: boolean; targetHash: string; generation: number | null };
let submittedCommit: SubmittedCommit | null = null;
// Commits still running in a repository the panel has since switched away from.
let orphanedCommits: SubmittedCommit[] = [];
let nextRequestId = 0;
// MERGE_MSG put into the draft for an operation; replaced or cleared with it
// unless the user has edited the message since.
let prefilledOperationMessage: string | null = null;
let ignoredRequestId: number | null = null;
let ignoredRefreshPending = false;
const stagingRequests = new Map<number, { paths: string[]; shouldStage?: boolean }>();
let closeCommitPopup: (() => void) | null = null;
// Re-renders the open Conflicts dialog after each status snapshot.
let refreshConflictsDialog: (() => void) | null = null;

function requestIgnoredFiles(coalesce = false): void {
  if (coalesce && ignoredRequestId !== null) {
    ignoredRefreshPending = true;
    return;
  }
  ignoredRefreshPending = false;
  ignoredRequestId = ++nextRequestId;
  state.ignoredLoading = true;
  state.ignoredError = null;
  const message: WebviewToExtensionMessage = {
    type: "fetch-ignored-files", requestId: ignoredRequestId,
  };
  vscode.postMessage(message);
}

function setCommitInProgress(inProgress: boolean): void {
  state.committing = inProgress;
  state.commitSlow = false;
  if (commitWatchdog !== null) {
    window.clearTimeout(commitWatchdog);
    commitWatchdog = null;
  }
  if (inProgress) {
    commitWatchdog = window.setTimeout(() => {
      commitWatchdog = null;
      // Keep the action disabled until the extension reports success/failure.
      // Re-enabling here can queue a duplicate commit while hooks still run.
      state.commitSlow = true;
      updateCommitStatusRow();
    }, 45_000);
  }
  renderFileLists();
  renderHunkDiffPanel();
  renderOperationBanner();
}

// Restore state
const saved = vscode.getState();
const restoredWorkspaceRoot = typeof saved?.workspaceRoot === "string" ? saved.workspaceRoot : null;
if (saved) {
  state = { ...state, ...saved };
}
if (!Array.isArray(state.selectedFileKeys)) state.selectedFileKeys = [];
if (!Array.isArray(state.pendingPaths)) state.pendingPaths = [];
if (!Array.isArray(state.expandedShelfIds)) state.expandedShelfIds = [];
if (typeof state.author !== "string") state.author = "";
state.workspaceRoot = null;
state.repositoryGeneration = null;
state.statusLoaded = false;
state.statusLoading = true;
state.statusError = null;
state.operationRequestId = null;
state.committing = false;
state.commitSlow = false;
state.pendingPaths = [];

document.addEventListener("DOMContentLoaded", () => {
  render();
  setupFocusTracking();
  vscode.postMessage({ type: "webview-ready" });
  vscode.postMessage({ type: "fetch-shelves" });
  vscode.postMessage({ type: "fetch-commit-message-template" });
  vscode.postMessage({ type: "fetch-stash-list" });
  vscode.postMessage({ type: "fetch-operation-state" });
  vscode.postMessage({ type: "fetch-changelists" });
  if (state.amend) {
    vscode.postMessage({ type: "fetch-recent-commits" });
  }
});

window.addEventListener("message", (event) => {
  const msg = event.data;
  switch (msg.type) {
    case "commit-repository-changed":
      // Initial identity arrives before the initial status; preserve restored
      // draft options on that first handshake.
      if (state.workspaceRoot === null &&
          (restoredWorkspaceRoot === msg.workspaceRoot || (!saved?.amend && restoredWorkspaceRoot === null))) {
        state.workspaceRoot = msg.workspaceRoot;
        state.repositoryGeneration = msg.generation;
        break;
      }
      state.workspaceRoot = msg.workspaceRoot;
      state.repositoryGeneration = msg.generation;
      closeCommitPopup?.();
      removeContextMenu();
      document.querySelector(".modal-overlay")?.remove();
      // Failed orphans never report back; keep the list bounded.
      if (submittedCommit) orphanedCommits = [...orphanedCommits.slice(-9), submittedCommit];
      submittedCommit = null;
      state.operationRequestId = null;
      stagingRequests.clear();
      ignoredRequestId = null;
      ignoredRefreshPending = false;
      state.pendingPaths = [];
      state.staged = [];
      state.unstaged = [];
      state.changelists = [];
      state.shelves = [];
      state.stashes = [];
      state.recentCommits = [];
      state.amend = false;
      state.amendTargetHash = "HEAD";
      state.operationState = { type: "none" };
      prefilledOperationMessage = null;
      state.selectedFile = null;
      state.selectedFileKeys = [];
      state.selectionAnchorKey = null;
      state.hunkFile = null;
      state.hunkDiff = null;
      state.hunkDiffText = null;
      state.hunkError = null;
      state.hunkVisibleLines = {};
      state.hunkLoading = false;
      state.requestedHunkDiff = null;
      state.selectedLines.clear();
      state.ignoredFiles = [];
      state.ignoredError = null;
      state.ignoredLoading = false;
      state.statusLoaded = false;
      state.statusLoading = true;
      state.statusError = null;
      setCommitInProgress(false);
      saveState();
      render();
      vscode.postMessage({ type: "webview-ready" });
      vscode.postMessage({ type: "fetch-shelves" });
      vscode.postMessage({ type: "fetch-stash-list" });
      vscode.postMessage({ type: "fetch-operation-state" });
      break;
    case "staged-files-updated":
      state.staged = msg.staged;
      state.unstaged = msg.unstaged;
      refreshConflictsDialog?.();
      state.statusLoaded = true;
      state.statusLoading = false;
      state.statusError = null;
      if (state.showIgnored) requestIgnoredFiles(true);
      if (state.selectedFile) {
        const selectedCollection = state.selectedFile.staged
          ? state.staged
          : state.unstaged;
        const otherCollection = state.selectedFile.staged
          ? state.unstaged
          : state.staged;
        if (!selectedCollection.some((file) => file.path === state.selectedFile?.path)) {
          if (otherCollection.some((file) => file.path === state.selectedFile?.path)) {
            state.selectedFile = {
              path: state.selectedFile.path,
              staged: !state.selectedFile.staged,
            };
          } else {
            state.selectedFile = null;
            state.hunkFile = null;
            state.hunkStaged = false;
            state.requestedHunkDiff = null;
            state.hunkDiff = null;
            state.hunkLoading = false;
          }
        }
      }
      if (state.hunkFile) {
        const hunkCollection = state.hunkStaged ? state.staged : state.unstaged;
        if (!hunkCollection.some((file) => file.path === state.hunkFile)) {
          state.hunkFile = null;
          state.hunkDiff = null;
          state.hunkLoading = false;
          state.requestedHunkDiff = null;
          state.selectedLines = new Set<string>();
        } else if (!state.hunkLoading) {
          refreshPartialStagingDiff();
        }
      }
      reconcileFileSelection();
      renderFileLists();
      updateCommitStatusRow();
      renderHunkDiffPanel();
      renderOperationBanner();
      break;
    case "staging-operation-finished": {
      const request = stagingRequests.get(msg.requestId);
      if (!request) break;
      stagingRequests.delete(msg.requestId);
      state.pendingPaths = [...stagingRequests.values()].flatMap((pending) => pending.paths);
      if (state.requestedHunkDiff?.requestId === msg.requestId && state.hunkLoading) {
        state.hunkLoading = false;
        state.hunkError = msg.error ?? "Unable to refresh the diff. Please retry.";
        state.requestedHunkDiff = null;
      }
      if (msg.error) {
        state.statusError = msg.error;
      } else if (state.statusLoaded && request.shouldStage !== undefined) {
        moveSelectionStage(request.paths, request.shouldStage);
      }
      reconcileFileSelection();
      renderFileLists();
      updateCommitStatusRow();
      renderHunkDiffPanel();
      renderOperationBanner();
      break;
    }
    case "commit-operation-finished":
      if (msg.requestId !== state.operationRequestId) break;
      state.operationRequestId = null;
      if (msg.error) state.statusError = msg.error;
      renderFileLists();
      renderHunkDiffPanel();
      renderOperationBanner();
      updateCommitStatusRow();
      break;
    case "commit-status-error":
      state.statusLoaded = false;
      state.statusLoading = false;
      state.statusError = msg.message;
      renderFileLists();
      renderHunkDiffPanel();
      renderOperationBanner();
      updateCommitStatusRow();
      break;
    case "recent-commits-loaded":
      state.recentCommits = msg.commits;
      // A remembered target that can no longer be amended falls back to HEAD.
      if (state.amendTargetHash !== "HEAD" && !msg.commits.slice(1).some((c: { hash: string }) => c.hash === state.amendTargetHash)) {
        state.amendTargetHash = "HEAD";
      }
      if (state.amend && draftBeforeAmend !== null && amendMessageInserted === null &&
        !state.commitMessage.trim() && msg.commits[0]?.message) {
        const lastMessage = msg.commits[0].message;
        amendMessageInserted = lastMessage;
        state.commitMessage = lastMessage;
        saveState();
      }
      render();
      break;
    case "commit-success":
      if (msg.generation !== undefined && msg.generation !== state.repositoryGeneration) {
        // A commit from a repository the panel already switched away from.
        // Only clear the draft if it is still exactly the committed message.
        const orphanIndex = orphanedCommits.findIndex((commit) => commit.generation === msg.generation);
        if (orphanIndex < 0) break;
        const [orphan] = orphanedCommits.splice(orphanIndex, 1);
        if (orphan.message) {
          state.messageHistory.unshift(orphan.message);
          if (state.messageHistory.length > 50) state.messageHistory.pop();
        }
        if (state.commitMessage === orphan.message) state.commitMessage = "";
        saveState();
        render();
        break;
      }
      if (!msg.preserveDraft) {
        const submitted = submittedCommit;
        const committedMessage = submitted?.message ?? state.commitMessage;
        if (committedMessage) {
          state.messageHistory.unshift(committedMessage);
          if (state.messageHistory.length > 50) state.messageHistory.pop();
        }
        // Hooks can run for a long time. Preserve any new draft typed meanwhile.
        if (state.commitMessage === committedMessage) state.commitMessage = "";
        if (!submitted || (state.amend === submitted.amend && state.amendTargetHash === submitted.targetHash)) {
          state.amend = false;
          state.amendTargetHash = "HEAD";
          state.recentCommits = [];
        }
        state.historyIndex = -1;
        submittedCommit = null;
        setCommitInProgress(false);
      }
      // Wait for the post-commit snapshot before enabling another commit.
      state.statusLoaded = false;
      state.statusLoading = true;
      state.statusError = null;
      saveState();
      render();
      break;
    case "commit-error":
      submittedCommit = null;
      setCommitInProgress(false);
      state.statusError = msg.error;
      updateCommitStatusRow();
      showError(msg.error);
      break;
    case "loading":
      state.statusLoading = !!msg.loading;
      renderFileLists();
      updateCommitStatusRow();
      break;
    case "error":
      state.statusLoading = false;
      state.statusError = msg.message;
      renderFileLists();
      updateCommitStatusRow();
      showError(msg.message);
      break;
    case "shelves-loaded":
      state.shelves = msg.shelves;
      renderSavedWorkArea();
      break;
    case "commit-message-template":
      if (msg.template && !state.commitMessage) {
        state.commitMessage = msg.template;
        const ta = document.getElementById(
          "commit-message",
        ) as HTMLTextAreaElement;
        if (ta) {
          ta.value = msg.template;
        }
        saveState();
        updateCommitStatusRow();
      }
      break;
    case "stash-list-loaded":
      state.stashes = msg.entries;
      renderSavedWorkArea();
      break;
    case "operation-state": {
      state.operationState = msg.state;
      // IntelliJ fills the commit message with Git's prepared MERGE_MSG while
      // a merge, cherry-pick or revert waits for its commit.
      const prepared = msg.state.message;
      const untouched = !state.commitMessage.trim() || state.commitMessage === prefilledOperationMessage;
      if (prepared && untouched && state.commitMessage !== prepared) {
        setCommitMessageDraft(prepared);
        prefilledOperationMessage = prepared;
      } else if (!prepared && prefilledOperationMessage && state.commitMessage === prefilledOperationMessage) {
        setCommitMessageDraft("");
        prefilledOperationMessage = null;
      }
      renderOperationBanner();
      updateCommitStatusRow();
      break;
    }
    case "file-diff-loaded":
      if (
        state.requestedHunkDiff !== null &&
        msg.filePath === state.hunkFile &&
        msg.staged === state.hunkStaged &&
        msg.requestId === state.requestedHunkDiff?.requestId
      ) {
        if (!state.hunkLoading && !msg.error && !state.hunkError && state.hunkDiffText === msg.diff) {
          // Background refresh with no change: keep the rendered panel as is.
          state.requestedHunkDiff = null;
          break;
        }
        state.hunkLoading = false;
        state.hunkError = msg.error ?? null;
        if (msg.error || state.hunkDiffText !== msg.diff) {
          state.selectedLines.clear();
          state.hunkVisibleLines = {};
        }
        state.hunkDiffText = msg.diff;
        state.hunkDiff = parseHunks(msg.filePath, msg.diff, msg.staged);
        state.requestedHunkDiff = null;
        renderHunkDiffPanel();
      }
      break;
    case "changelists-loaded":
      state.changelists = msg.changelists;
      renderFileLists();
      break;
    case "ignored-files-loaded":
      if (!state.showIgnored || msg.requestId !== ignoredRequestId) break;
      ignoredRequestId = null;
      state.ignoredLoading = false;
      state.ignoredError = msg.error ?? null;
      state.ignoredFiles = msg.files;
      if (ignoredRefreshPending) requestIgnoredFiles();
      renderFileLists();
      break;
  }
});

window.addEventListener("resize", () => {
  applyCommitPanelHeight();
});

function setCommitMessageDraft(message: string): void {
  state.commitMessage = message;
  const textarea = document.getElementById("commit-message") as HTMLTextAreaElement | null;
  if (textarea && textarea.value !== message) textarea.value = message;
  saveState();
  updateCommitStatusRow();
}

function render(): void {
  closeCommitPopup?.();
  const root = document.getElementById("root")!;
  root.innerHTML = `
    <div class="commit-toolwindow">
      <div class="commit-panel">
        <div id="operation-banner" role="status" aria-live="polite"></div>
        <div class="changes-toolbar" id="changes-toolbar" role="toolbar" aria-label="Local changes actions">
          <button class="icon-btn" id="btn-toolbar-diff" title="Show Diff"><span class="codicon codicon-diff"></span></button>
          <button class="icon-btn" id="btn-toolbar-refresh" title="Refresh"><span class="codicon codicon-refresh"></span></button>
          <button class="icon-btn" id="btn-toolbar-stage-all" title="Stage All Tracked"><span class="codicon codicon-add"></span></button>
          <button class="icon-btn" id="btn-toolbar-stash" title="Stash Silently"><span class="codicon codicon-archive"></span></button>
          <button class="icon-btn" id="btn-toolbar-view-options" title="View Options" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-list-tree"></span></button>
          <button class="icon-btn" id="btn-toolbar-expand-all" title="Expand All"><span class="codicon codicon-expand-all"></span></button>
          <button class="icon-btn" id="btn-toolbar-collapse-all" title="Collapse All"><span class="codicon codicon-collapse-all"></span></button>
        </div>
        <div class="file-lists" id="file-lists" role="tree" aria-label="Local changes"></div>
        <div id="hunk-diff-panel"></div>
        <div class="commit-splitter" id="commit-splitter" role="separator" aria-orientation="horizontal" aria-label="Resize commit message area" tabindex="0" title="Resize commit message area"></div>
        <div class="commit-area">
          <div class="commit-status-row" id="commit-status-row">
            <div class="commit-status-left">
              <button class="icon-btn compact-icon-btn" id="btn-message-history" title="Commit Message History" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-history"></span></button>
              <span class="commit-mode-summary" id="commit-mode-summary"></span>
            </div>
            <span class="commit-change-summary" id="commit-change-summary"></span>
          </div>
          <div class="commit-validation-row" id="commit-validation-row" role="status" aria-live="polite"></div>
          <div class="commit-message-wrapper">
            <label class="visually-hidden" for="commit-message">Commit Message</label>
            <textarea
              id="commit-message"
              class="commit-message"
              aria-label="Commit Message"
              placeholder="Commit Message"
              rows="4"
            >${escapeHtml(state.commitMessage)}</textarea>
          </div>
          <div class="commit-action-row">
            <div class="commit-split-button">
              <button class="btn btn-primary commit-main-button" id="btn-commit" title="Commit (Ctrl/Cmd+Enter)">${state.amend ? "Amend Commit" : "Commit"}</button>
              <button class="btn btn-primary commit-dropdown-button" id="btn-commit-more" title="More Commit Actions" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-chevron-down"></span></button>
            </div>
            <label class="commit-amend-toggle" title="Amend the last commit">
              <input type="checkbox" id="commit-amend-checkbox" ${state.amend ? "checked" : ""}>
              <span>Amend</span>
            </label>
            <span class="commit-action-spacer"></span>
            <button class="icon-btn commit-options-button" id="btn-commit-options" title="Commit Options" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-settings-gear"></span></button>
          </div>
        </div>
        <div class="saved-work-area" id="saved-work-area">
          <div class="saved-work-tabs" role="tablist" aria-label="Saved work">
            <button class="saved-work-tab" id="tab-shelf" role="tab">Shelf <span class="saved-work-count" id="shelf-count"></span></button>
            <button class="saved-work-tab" id="tab-stash" role="tab">Stashes <span class="saved-work-count" id="stash-count"></span></button>
          </div>
          <div class="saved-work-panel" id="shelf-area" role="tabpanel" aria-labelledby="tab-shelf"></div>
          <div class="saved-work-panel" id="stash-area" role="tabpanel" aria-labelledby="tab-stash"></div>
        </div>
      </div>
    </div>
  `;

  renderFileLists();
  renderHunkDiffPanel();
  renderSavedWorkArea();
  renderOperationBanner();
  applyCommitPanelHeight();
  updateCommitStatusRow();
  setupEventHandlers();
}

function fileSelectionKey(filePath: string, staged: boolean): string {
  return `${staged ? "staged" : "unstaged"}:${filePath}`;
}

function parseFileSelectionKey(
  key: string,
): { path: string; staged: boolean } | null {
  if (key.startsWith("staged:")) {
    return { path: key.slice("staged:".length), staged: true };
  }
  if (key.startsWith("unstaged:")) {
    return { path: key.slice("unstaged:".length), staged: false };
  }
  return null;
}

function reconcileFileSelection(): void {
  const valid = new Set<string>();
  state.staged.forEach((file) => valid.add(fileSelectionKey(file.path, true)));
  state.unstaged.forEach((file) =>
    valid.add(fileSelectionKey(file.path, false)),
  );
  const reconcileKey = (key: string): string | null => {
    if (valid.has(key)) return key;
    const file = parseFileSelectionKey(key);
    if (!file) return null;
    const otherKey = fileSelectionKey(file.path, !file.staged);
    return valid.has(otherKey) ? otherKey : null;
  };
  state.selectedFileKeys = [...new Set(
    state.selectedFileKeys.map(reconcileKey).filter((key): key is string => key !== null),
  )];
  if (state.selectionAnchorKey) {
    state.selectionAnchorKey = reconcileKey(state.selectionAnchorKey);
  }

  if (state.selectedFile) {
    const primaryKey = fileSelectionKey(
      state.selectedFile.path,
      state.selectedFile.staged,
    );
    if (valid.has(primaryKey) && !state.selectedFileKeys.includes(primaryKey)) {
      state.selectedFileKeys.push(primaryKey);
    }
  }

  if (state.selectedFileKeys.length === 0) {
    state.selectionAnchorKey = null;
    if (
      state.selectedFile &&
      !valid.has(
        fileSelectionKey(state.selectedFile.path, state.selectedFile.staged),
      )
    ) {
      state.selectedFile = null;
    }
  } else if (!state.selectedFile) {
    state.selectedFile = parseFileSelectionKey(
      state.selectedFileKeys[state.selectedFileKeys.length - 1],
    );
  }
}

function requestStaging(paths: string[], shouldStage: boolean): void {
  if (!state.statusLoaded || state.statusLoading || state.committing || state.operationRequestId !== null) return;
  const source = shouldStage ? state.unstaged : state.staged;
  const available = new Set(
    source.filter((file) => file.status !== "conflicted").map((file) => file.path),
  );
  const eligible = [...new Set(paths)].filter(
    (path) => available.has(path) && !state.pendingPaths.includes(path),
  );
  if (eligible.length === 0) return;
  const requestId = ++nextRequestId;
  stagingRequests.set(requestId, { paths: eligible, shouldStage });
  state.pendingPaths.push(...eligible);
  // Keep the last authoritative snapshot while Git runs; a pending indicator
  // must never pretend that the index has already changed.
  renderFileLists();
  renderHunkDiffPanel();
  renderOperationBanner();
  updateCommitStatusRow();
  const message: WebviewToExtensionMessage = {
    type: shouldStage ? "stage-files" : "unstage-files",
    paths: eligible,
    requestId,
  };
  vscode.postMessage(message);
}

function moveSelectionStage(paths: string[], shouldStage: boolean): void {
  const pathSet = new Set(paths);
  state.selectedFileKeys = state.selectedFileKeys.map((key) => {
    const selected = parseFileSelectionKey(key);
    return selected && pathSet.has(selected.path)
      ? fileSelectionKey(selected.path, shouldStage)
      : key;
  });
  state.selectedFileKeys = Array.from(new Set(state.selectedFileKeys));
  if (state.selectedFile && pathSet.has(state.selectedFile.path)) {
    state.selectedFile = {
      path: state.selectedFile.path,
      staged: shouldStage,
    };
  }
}

function renderFileLists(): void {
  const container = document.getElementById("file-lists");
  if (!container) return;
  const focused = document.activeElement as HTMLElement | null;
  const focusedTreeItem = focused && container.contains(focused)
    ? focused.closest<HTMLElement>('[role="treeitem"]')
    : null;
  const focusedKey = focusedTreeItem?.dataset;

  if (state.statusLoading && !state.statusLoaded) {
    container.innerHTML = `
      <div class="stage-loading-state" role="status">
        <span class="codicon codicon-loading codicon-modifier-spin"></span>
        <span>Loading local changes…</span>
      </div>
    `;
    updateChangesToolbarState();
    return;
  }

  if (state.statusError && !state.statusLoaded) {
    container.innerHTML = `
      <div class="stage-error-state" role="alert">
        <span class="codicon codicon-error"></span>
        <span class="stage-state-message">${escapeHtml(state.statusError)}</span>
        <button class="stage-state-action" id="btn-status-retry" type="button">Retry</button>
      </div>
    `;
    document.getElementById("btn-status-retry")?.addEventListener("click", () => {
      state.statusLoading = true;
      state.statusError = null;
      renderFileLists();
      vscode.postMessage({ type: "fetch-status" });
    });
    updateChangesToolbarState();
    return;
  }

  type StagingFile = FileChange & {
    __staged: boolean;
    __partial?: boolean;
    __stageable?: boolean;
  };
  const byPath = (a: FileChange, b: FileChange) =>
    a.path.localeCompare(b.path);
  const stagedPathSet = new Set(state.staged.map((file) => file.path));
  const unstagedPathSet = new Set(state.unstaged.map((file) => file.path));
  const partialPaths = new Set(
    [...stagedPathSet].filter((path) => unstagedPathSet.has(path)),
  );
  const conflictedByPath = new Map<string, FileChange>();
  for (const file of [...state.staged, ...state.unstaged]) {
    if (file.status === "conflicted") conflictedByPath.set(file.path, file);
  }
  const conflicts: StagingFile[] = [...conflictedByPath.values()]
    .sort(byPath)
    .map((file) => ({ ...file, __staged: false, __stageable: false }));
  const staged: StagingFile[] = state.staged
    .filter((file) => file.status !== "conflicted")
    .sort(byPath)
    .map((file) => ({
      ...file,
      __staged: true,
      __partial: partialPaths.has(file.path),
      __stageable: true,
    }));
  const unstagedTracked: StagingFile[] = state.unstaged
    .filter(
      (file) => file.status !== "untracked" && file.status !== "conflicted",
    )
    .sort(byPath)
    .map((file) => ({
      ...file,
      __staged: false,
      __partial: partialPaths.has(file.path),
      __stageable: true,
    }));
  const unversioned: StagingFile[] = state.unstaged
    .filter((file) => file.status === "untracked")
    .sort(byPath)
    .map((file) => ({ ...file, __staged: false, __stageable: true }));

  function getGroupFiles(groupId: string): StagingFile[] {
    if (groupId === "__staged__") {
      return staged;
    }
    if (groupId === "__unstaged__") {
      return unstagedTracked;
    }
    if (groupId === "__untracked__") {
      return unversioned;
    }
    return [];
  }

  function renderFileListContent(files: StagingFile[], groupId: string): string {
    if (!state.groupByDir) {
      return files
        .map((file) =>
          renderFileItem(file, file.__staged, {
            partial: file.__partial,
            stageable: file.__stageable !== false,
          }),
        )
        .join("");
    }

    const directoryMap = new Map<string, StagingFile[]>();
    for (const file of files) {
      const slashIndex = file.path.lastIndexOf("/");
      const directory = slashIndex >= 0 ? file.path.slice(0, slashIndex) : "";
      const directoryFiles = directoryMap.get(directory) ?? [];
      directoryFiles.push(file);
      directoryMap.set(directory, directoryFiles);
    }

    return [...directoryMap.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([directory, directoryFiles]) => {
        const directoryKey = `${groupId}:${directory || "."}`;
        const collapsed = !!state.directoryCollapsed[directoryKey];
        return `
        <div class="dir-group">
          <div class="dir-group-header" data-directory-key="${escapeHtml(directoryKey)}" role="treeitem" aria-expanded="${!collapsed}" tabindex="0">
            <span class="codicon ${collapsed ? "codicon-chevron-right" : "codicon-chevron-down"} tree-expander"></span>
            <span class="codicon codicon-folder"></span>
            <span class="dir-group-name">${escapeHtml(directory || "Project Root")}</span>
            <span class="stage-root-count">${directoryFiles.length}</span>
            ${renderStageOpButton(groupId, directoryFiles.map((file) => file.path), `files in ${directory || "the project root"}`)}
          </div>
          <div class="dir-group-files" ${collapsed ? "hidden" : ""}>
            ${directoryFiles
              .map((file) =>
                renderFileItem(file, file.__staged, {
                  partial: file.__partial,
                  stageable: file.__stageable !== false,
                }),
              )
              .join("")}
          </div>
        </div>
      `;
      })
      .join("");
  }

  function renderRootGroup(options: {
    id: string;
    name: string;
    files: StagingFile[];
    stageable?: boolean;
    showEmpty?: boolean;
    resolve?: boolean;
  }): string {
    if (options.files.length === 0 && !options.showEmpty) return "";
    const collapsed = !!state.changelistCollapsed[options.id];
    const dropTarget =
      options.id === "__staged__"
        ? "stage"
        : options.id === "__unstaged__" || options.id === "__untracked__"
          ? "unstage"
          : "";
    return `
      <div class="stage-root-group"${dropTarget ? ` data-stage-target="${dropTarget}"` : ""}>
        <div class="stage-root-header" data-group-id="${options.id}" role="treeitem" aria-expanded="${!collapsed}" tabindex="0">
          <span class="codicon ${collapsed ? "codicon-chevron-right" : "codicon-chevron-down"} tree-expander"></span>
          <span class="stage-root-name">${escapeHtml(options.name)}</span>
          <span class="stage-root-count">${options.files.length}</span>
          ${options.resolve ? '<button class="stage-root-link" id="btn-resolve-conflicts" type="button">Resolve</button>' : ""}
          ${options.stageable !== false && options.files.length > 0 ? renderStageOpButton(options.id, options.files.map((file) => file.path), `all files in ${options.name}`) : ""}
        </div>
        ${collapsed || options.files.length === 0 ? "" : `<div class="file-list stage-file-list">${renderFileListContent(options.files, options.id)}</div>`}
      </div>
    `;
  }

  const hasAnyChanges =
    conflicts.length + staged.length + unstagedTracked.length + unversioned.length >
    0;
  const roots = [
    renderRootGroup({
      id: "__conflicted__",
      name: "Unmerged",
      files: conflicts,
      stageable: false,
      resolve: true,
    }),
    renderRootGroup({
      id: "__staged__",
      name: "Staged",
      files: staged,
      showEmpty: hasAnyChanges,
    }),
    renderRootGroup({
      id: "__unstaged__",
      name: "Unstaged",
      files: unstagedTracked,
      showEmpty: hasAnyChanges,
    }),
    renderRootGroup({
      id: "__untracked__",
      name: "Untracked",
      files: unversioned,
    }),
  ];

  if (state.showIgnored) {
    const collapsed = !!state.changelistCollapsed.__ignored__;
    roots.push(`
      <div class="stage-root-group ignored-root-group">
        <div class="stage-root-header" data-group-id="__ignored__" role="treeitem" aria-expanded="${!collapsed}" tabindex="0">
          <span class="codicon ${collapsed ? "codicon-chevron-right" : "codicon-chevron-down"} tree-expander"></span>
          <span class="stage-root-name">Ignored</span>
          <span class="stage-root-count">${state.ignoredFiles.length}</span>
        </div>
        ${collapsed ? "" : `
          <div class="file-list stage-file-list ignored-file-list">
            ${state.ignoredLoading ? '<div class="stage-loading-state" role="status">Loading ignored files…</div>' : ""}
            ${state.ignoredError ? `<div class="stage-error-state" role="alert"><span class="stage-state-message">${escapeHtml(state.ignoredError)}</span><button class="stage-state-action" id="btn-ignored-retry" type="button">Retry</button></div>` : ""}
            ${!state.ignoredLoading && !state.ignoredError && state.ignoredFiles.length === 0 ? '<div class="stage-empty-state">No ignored files</div>' : ""}
            ${[...state.ignoredFiles]
              .sort((left, right) => left.localeCompare(right))
              .map(renderIgnoredFileItem)
              .join("")}
          </div>
        `}
      </div>
    `);
  }

  const rootsHtml = roots.filter(Boolean).join("");
  container.innerHTML = rootsHtml || `
    <div class="stage-empty-state">
      <span class="codicon codicon-check"></span>
      <span>No local changes</span>
    </div>
  `;
  document.getElementById("btn-ignored-retry")?.addEventListener("click", () => {
    requestIgnoredFiles();
    renderFileLists();
  });

  document.getElementById("btn-resolve-conflicts")?.addEventListener("click", (event) => {
    event.stopPropagation();
    showConflictsDialog();
  });

  // Hover icons (IntelliJ HoverChangesTree): Stage on Unstaged/Untracked
  // nodes, Unstage on Staged nodes, Merge on conflicted files.
  container.querySelectorAll<HTMLButtonElement>(".stage-op-btn").forEach((button) => {
    button.addEventListener("mousedown", (event) => event.stopPropagation());
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      const op = button.dataset.op;
      const paths = JSON.parse(button.dataset.paths || "[]") as string[];
      if (op === "merge") {
        const filePath = paths[0];
        if (filePath) vscode.postMessage({ type: "merge-conflict", path: filePath });
        return;
      }
      if (paths.length > 0) requestStaging(paths, op === "stage");
    });
  });

  const rows = getVisibleFileRows(container);
  if (!rows.some((row) => row.tabIndex === 0) && rows[0]) rows[0].tabIndex = 0;
  rows.forEach((row) => {
    const filePath = row.dataset.path;
    if (!filePath) return;
    const isStaged = row.dataset.staged === "true";
    const stageOpButton = row.querySelector<HTMLButtonElement>(".stage-op-btn");

    row.addEventListener("click", (event) => {
      const target = event.target as HTMLElement;
      if (target.closest(".stage-op-btn")) return;
      selectFileRow(container, row, filePath, isStaged, true, {
        additive: event.ctrlKey || event.metaKey,
        range: event.shiftKey,
      });
    });
    row.addEventListener("dblclick", (event) => {
      const target = event.target as HTMLElement;
      if (target.closest(".stage-op-btn")) return;
      event.preventDefault();
      selectFileRow(container, row, filePath, isStaged);
      openSelectedFileDiff();
    });
    row.addEventListener("keydown", (event) => {
      if (event.target !== row) return;
      if (event.key === "Enter") {
        event.preventDefault();
        if (!state.selectedFileKeys.includes(fileSelectionKey(filePath, isStaged))) {
          selectFileRow(container, row, filePath, isStaged, false);
        }
        openSelectedFileDiff();
      } else if (event.key === " ") {
        event.preventDefault();
        if (event.ctrlKey || event.metaKey) {
          selectFileRow(container, row, filePath, isStaged, true, {
            additive: true,
          });
        } else if (stageOpButton?.dataset.op !== "merge") {
          stageOpButton?.click();
        }
      } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault();
        const currentIndex = rows.indexOf(row);
        const direction = event.key === "ArrowUp" ? -1 : 1;
        const nextRow = rows[currentIndex + direction];
        if (!nextRow) return;
        const nextPath = nextRow.dataset.path;
        if (!nextPath) return;
        selectFileRow(
          container,
          nextRow,
          nextPath,
          nextRow.dataset.staged === "true",
          true,
          { range: event.shiftKey },
        );
      } else if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        const targetRow = event.key === "Home" ? rows[0] : rows[rows.length - 1];
        const targetPath = targetRow?.dataset.path;
        if (targetRow && targetPath) {
          selectFileRow(
            container,
            targetRow,
            targetPath,
            targetRow.dataset.staged === "true",
          );
        }
      }
    });
    row.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      if (!state.selectedFileKeys.includes(fileSelectionKey(filePath, isStaged))) {
        selectFileRow(container, row, filePath, isStaged, false);
      } else {
        state.selectedFile = { path: filePath, staged: isStaged };
      }
      row.focus({ preventScroll: true });
      showFileContextMenu(event as MouseEvent, filePath, isStaged);
    });
    row.addEventListener("dragstart", (event) => {
      const dragEvent = event as DragEvent;
      const target = dragEvent.target as HTMLElement;
      if (target.closest(".stage-op-btn")) {
        dragEvent.preventDefault();
        return;
      }
      if (!state.selectedFileKeys.includes(fileSelectionKey(filePath, isStaged))) {
        selectFileRow(container, row, filePath, isStaged, false);
      }
      const dragged = state.selectedFileKeys
        .map(parseFileSelectionKey)
        .filter((entry): entry is { path: string; staged: boolean } => !!entry);
      dragEvent.dataTransfer?.setData("text/plain", filePath);
      dragEvent.dataTransfer?.setData(
        "application/x-intellij-git-files",
        JSON.stringify(dragged),
      );
      dragEvent.dataTransfer?.setData("application/x-staged", String(isStaged));
      if (dragEvent.dataTransfer) dragEvent.dataTransfer.effectAllowed = "move";
      row.classList.add("dragging");
    });
    row.addEventListener("dragend", () => row.classList.remove("dragging"));
  });

  container.querySelectorAll<HTMLElement>(".stage-root-header[data-group-id]").forEach((header) => {
    const toggle = () => {
      const groupId = header.dataset.groupId;
      if (!groupId) return;
      state.changelistCollapsed[groupId] = !state.changelistCollapsed[groupId];
      saveState();
      renderFileLists();
    };
    header.addEventListener("click", (event) => {
      if ((event.target as HTMLElement).closest(".stage-op-btn, .stage-root-link")) return;
      toggle();
    });
    header.addEventListener("keydown", (event) => {
      if (event.target !== header) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        toggle();
      } else if (event.key === "ArrowRight" && header.getAttribute("aria-expanded") === "false") {
        event.preventDefault();
        toggle();
      } else if (event.key === "ArrowLeft" && header.getAttribute("aria-expanded") === "true") {
        event.preventDefault();
        toggle();
      }
    });
  });

  container.querySelectorAll<HTMLElement>(".dir-group-header[data-directory-key]").forEach((header) => {
    const toggle = () => {
      const key = header.dataset.directoryKey;
      if (!key) return;
      state.directoryCollapsed[key] = !state.directoryCollapsed[key];
      saveState();
      renderFileLists();
    };
    header.addEventListener("click", toggle);
    header.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " " ||
        (event.key === "ArrowRight" && header.getAttribute("aria-expanded") === "false") ||
        (event.key === "ArrowLeft" && header.getAttribute("aria-expanded") === "true")) {
        event.preventDefault();
        toggle();
      }
    });
  });

  container.querySelectorAll<HTMLElement>(".stage-root-group[data-stage-target]").forEach((group) => {
    group.addEventListener("dragover", (event) => {
      const payload = (event as DragEvent).dataTransfer?.types;
      if (!payload?.includes("application/x-intellij-git-files")) return;
      event.preventDefault();
      group.classList.add("stage-drop-active");
    });
    group.addEventListener("dragleave", (event) => {
      if (!group.contains((event as DragEvent).relatedTarget as Node | null)) {
        group.classList.remove("stage-drop-active");
      }
    });
    group.addEventListener("drop", (event) => {
      event.preventDefault();
      group.classList.remove("stage-drop-active");
      const raw = (event as DragEvent).dataTransfer?.getData(
        "application/x-intellij-git-files",
      );
      if (!raw) return;
      let dragged: Array<{ path: string; staged: boolean }> = [];
      try {
        dragged = JSON.parse(raw);
      } catch {
        return;
      }
      if (!Array.isArray(dragged)) return;
      const shouldStage = group.dataset.stageTarget === "stage";
      const paths = Array.from(
        new Set(
          dragged
            .filter((entry) => entry && typeof entry.path === "string" &&
              typeof entry.staged === "boolean" && entry.staged !== shouldStage)
            .map((entry) => entry.path),
        ),
      );
      if (paths.length === 0) return;
      requestStaging(paths, shouldStage);
    });
  });

  container.querySelectorAll<HTMLElement>(".ignored-file-item").forEach((row) => {
    row.tabIndex = 0;
    const openExclude = () => vscode.postMessage({ type: "open-exclude-file" });
    row.addEventListener("dblclick", openExclude);
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter") openExclude();
    });
    row.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      row.focus({ preventScroll: true });
      showContextMenu(event.clientX, event.clientY, [
        {
          label: "Edit Ignored Files…",
          icon: "✎",
          action: openExclude,
        },
      ], { caption: "Ignored", branch: row.dataset.path });
    });
  });

  if (focusedKey) {
    const replacement = [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')].find((item) =>
      !item.closest("[hidden]") && (
        focusedKey.path ? item.dataset.path === focusedKey.path && (
          item.dataset.staged === focusedKey.staged ||
          (state.selectedFile?.path === focusedKey.path && item.dataset.staged === String(state.selectedFile.staged))
        ) :
        focusedKey.directoryKey ? item.dataset.directoryKey === focusedKey.directoryKey :
        focusedKey.groupId && item.dataset.groupId === focusedKey.groupId
      ),
    );
    replacement?.focus({ preventScroll: true });
  }
  updateChangesToolbarState();
}

function getVisibleFileRows(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(".file-item")].filter(
    (row) => !row.closest("[hidden]"),
  );
}

function renderIgnoredFileItem(filePath: string): string {
  // Wholly ignored directories arrive once, with a trailing "/".
  const isDirectory = filePath.endsWith("/");
  const displayPath = isDirectory ? filePath.slice(0, -1) : filePath;
  const fileName = displayPath.split("/").pop() || displayPath;
  const parentPath = displayPath.slice(0, displayPath.length - fileName.length).replace(/\/$/, "");
  const icon = isDirectory ? '<span class="codicon codicon-folder"></span>' : getCommitFileIcon(fileName);
  return `
    <div class="ignored-file-item" data-path="${escapeHtml(filePath)}">
      <span class="tree-indent-spacer"></span>
      <span class="tree-checkbox-spacer"></span>
      <span class="file-type-icon">${icon}</span>
      <span class="file-path" title="${escapeHtml(filePath)}">
        <span class="file-basename">${escapeHtml(fileName)}</span>
        ${parentPath ? `<span class="file-dir">${escapeHtml(parentPath)}</span>` : ""}
      </span>
    </div>
  `;
}

function selectFileRow(
  container: HTMLElement,
  row: HTMLElement,
  filePath: string,
  isStaged: boolean,
  focus = true,
  modifiers: { additive?: boolean; range?: boolean } = {},
): void {
  const key = fileSelectionKey(filePath, isStaged);
  const rows = getVisibleFileRows(container);

  if (modifiers.range && state.selectionAnchorKey) {
    const anchorIndex = rows.findIndex(
      (candidate) =>
        fileSelectionKey(
          candidate.dataset.path || "",
          candidate.dataset.staged === "true",
        ) === state.selectionAnchorKey,
    );
    const currentIndex = rows.indexOf(row);
    if (anchorIndex >= 0 && currentIndex >= 0) {
      const [start, end] =
        anchorIndex < currentIndex
          ? [anchorIndex, currentIndex]
          : [currentIndex, anchorIndex];
      const rangeKeys = rows.slice(start, end + 1).map((candidate) =>
        fileSelectionKey(
          candidate.dataset.path || "",
          candidate.dataset.staged === "true",
        ),
      );
      state.selectedFileKeys = modifiers.additive
        ? Array.from(new Set([...state.selectedFileKeys, ...rangeKeys]))
        : rangeKeys;
    } else {
      state.selectedFileKeys = [key];
      state.selectionAnchorKey = key;
    }
  } else if (modifiers.additive) {
    if (state.selectedFileKeys.includes(key)) {
      state.selectedFileKeys = state.selectedFileKeys.filter(
        (selectedKey) => selectedKey !== key,
      );
    } else {
      state.selectedFileKeys = [...state.selectedFileKeys, key];
    }
    state.selectionAnchorKey = key;
  } else {
    state.selectedFileKeys = [key];
    state.selectionAnchorKey = key;
  }

  if (state.selectedFileKeys.includes(key)) {
    state.selectedFile = { path: filePath, staged: isStaged };
  } else {
    state.selectedFile = state.selectedFileKeys.length
      ? parseFileSelectionKey(
          state.selectedFileKeys[state.selectedFileKeys.length - 1],
        )
      : null;
  }

  const primaryKey = state.selectedFile
    ? fileSelectionKey(state.selectedFile.path, state.selectedFile.staged)
    : null;
  rows.forEach((candidate) => {
    const candidateKey = fileSelectionKey(
      candidate.dataset.path || "",
      candidate.dataset.staged === "true",
    );
    const selected = state.selectedFileKeys.includes(candidateKey);
    candidate.classList.toggle("selected", selected);
    candidate.setAttribute("aria-selected", String(selected));
    candidate.tabIndex = candidateKey === primaryKey ? 0 : -1;
  });
  if (focus) {
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: "nearest" });
  }
  saveState();
  updateChangesToolbarState();
}

function openSelectedFileDiff(): void {
  const selected = state.selectedFile;
  if (!selected) return;
  vscode.postMessage(
    buildCommitPanelDiffMessage(selected.path, selected.staged),
  );
}

function openPartialStagingView(filePath: string, isStaged: boolean): void {
  state.selectedFile = { path: filePath, staged: isStaged };
  state.hunkFile = filePath;
  state.hunkStaged = isStaged;
  const requestId = ++nextRequestId;
  state.requestedHunkDiff = { path: filePath, staged: isStaged, requestId };
  state.hunkLoading = true;
  state.hunkError = null;
  state.hunkDiff = null;
  state.hunkDiffText = null;
  state.selectedLines.clear();
  state.hunkVisibleLines = {};
  renderHunkDiffPanel();
  vscode.postMessage({
    type: "get-file-diff",
    path: filePath,
    staged: isStaged,
    requestId,
  });
}

/**
 * Re-read the open partial staging diff after a status snapshot. The current
 * diff, line selection, scroll position and file selection stay as they are
 * until the new text arrives; staging meanwhile is still guarded by
 * expectedDiff on the extension side.
 */
function refreshPartialStagingDiff(): void {
  if (!state.hunkFile || state.requestedHunkDiff !== null) return;
  const requestId = ++nextRequestId;
  state.requestedHunkDiff = { path: state.hunkFile, staged: state.hunkStaged, requestId };
  vscode.postMessage({
    type: "get-file-diff",
    path: state.hunkFile,
    staged: state.hunkStaged,
    requestId,
  });
}

function beginPartialStaging(): number | null {
  if (
    !state.hunkFile || state.hunkLoading || !state.statusLoaded ||
    state.statusLoading || state.committing || state.operationRequestId !== null || state.pendingPaths.length > 0
  ) return null;
  const requestId = ++nextRequestId;
  stagingRequests.set(requestId, { paths: [state.hunkFile] });
  state.pendingPaths.push(state.hunkFile);
  state.requestedHunkDiff = { path: state.hunkFile, staged: state.hunkStaged, requestId };
  state.hunkLoading = true;
  state.hunkError = null;
  state.selectedLines.clear();
  renderFileLists();
  updateCommitStatusRow();
  renderHunkDiffPanel();
  renderOperationBanner();
  return requestId;
}

/** A merge can be concluded even when every conflict resolved to "yours". */
function isMergeCommitPending(): boolean {
  return state.operationState.type === "merge";
}

function isTrackedUnstagedChange(file: FileChange): boolean {
  return file.status !== "untracked" && file.status !== "conflicted";
}

function updateChangesToolbarState(): void {
  const hasSelection = !!state.selectedFile;
  const diffButton = document.getElementById(
    "btn-toolbar-diff",
  ) as HTMLButtonElement | null;
  const stageAllButton = document.getElementById(
    "btn-toolbar-stage-all",
  ) as HTMLButtonElement | null;
  if (diffButton) diffButton.disabled = !hasSelection;
  if (stageAllButton) {
    stageAllButton.disabled =
      !state.statusLoaded || state.statusLoading || state.committing || state.operationRequestId !== null ||
      state.pendingPaths.length > 0 ||
      !state.unstaged.some(isTrackedUnstagedChange);
  }
  const refreshIcon = document.querySelector<HTMLElement>(
    "#btn-toolbar-refresh .codicon",
  );
  refreshIcon?.classList.toggle("codicon-modifier-spin", state.statusLoading);
}
// ── Hunk Diff Parser ──

function parseHunks(
  filePath: string,
  diffText: string,
  isStaged: boolean,
): HunkBlock[] {
  const hunks: HunkBlock[] = [];
  if (!diffText.trim()) return hunks;

  const lines = diffText.split("\n");

  // Collect file header lines (before first @@)
  const fileHeaderLines: string[] = [];
  let i = 0;
  while (i < lines.length && !lines[i].startsWith("@@")) {
    fileHeaderLines.push(lines[i]);
    i++;
  }
  const fileHeader = fileHeaderLines.join("\n");

  while (i < lines.length) {
    const headerLine = lines[i];
    if (!headerLine.startsWith("@@")) {
      i++;
      continue;
    }

    const hunkLines: HunkLine[] = [];
    const rawLines: string[] = [headerLine];
    i++;

    // Parse @@ -old,count +new,count @@ context
    const headerMatch = headerLine.match(
      /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/,
    );
    let oldNum = headerMatch ? parseInt(headerMatch[1], 10) : 1;
    let newNum = headerMatch ? parseInt(headerMatch[3], 10) : 1;

    while (i < lines.length && !lines[i].startsWith("@@")) {
      const line = lines[i];
      if (line === "" && i === lines.length - 1) {
        i++;
        break;
      }
      // Stop at next file diff header
      if (line.startsWith("diff --git")) {
        break;
      }
      rawLines.push(line);
      if (line.startsWith("+")) {
        hunkLines.push({
          type: "add",
          content: line.substring(1),
          newNum: newNum++,
        });
      } else if (line.startsWith("-")) {
        hunkLines.push({
          type: "del",
          content: line.substring(1),
          oldNum: oldNum++,
        });
      } else if (line.startsWith("\\")) {
        // "\ No newline at end of file" — skip
      } else {
        hunkLines.push({
          type: "ctx",
          content: line.substring(1),
          oldNum: oldNum++,
          newNum: newNum++,
        });
      }
      i++;
    }

    // Build minimal patch for this single hunk
    const patch = fileHeader + "\n" + rawLines.join("\n") + "\n";

    hunks.push({
      header: headerLine,
      lines: hunkLines,
      patch,
    });
  }

  return hunks;
}

// ── Hunk Diff Panel ──

function renderHunkDiffPanel(): void {
  const container = document.getElementById("hunk-diff-panel");
  if (!container) return;

  if (!state.hunkFile) {
    container.innerHTML = "";
    return;
  }

  const isStaged = state.hunkStaged;
  const disabled = !state.statusLoaded || state.statusLoading || state.committing || state.operationRequestId !== null || state.pendingPaths.length > 0;
  const action = isStaged ? "Unstage Hunk" : "Stage Hunk";

  let body = "";
  if (state.hunkLoading) {
    body = '<div class="hunk-diff-loading">Loading diff...</div>';
  } else if (state.hunkError) {
    body = `<div class="stage-error-state" role="alert"><span class="stage-state-message">${escapeHtml(state.hunkError)}</span><button class="stage-state-action" id="btn-hunk-retry" type="button">Retry</button></div>`;
  } else if (!state.hunkDiff || state.hunkDiff.length === 0) {
    body = '<div class="hunk-diff-loading">No diff available</div>';
  } else {
    let remainingInitialLineBudget = 400;
    body = state.hunkDiff
      .map((hunk, hunkIdx) => {
        const configuredLineCount = state.hunkVisibleLines[String(hunkIdx)];
        const visibleLineCount =
          configuredLineCount === undefined
            ? Math.min(hunk.lines.length, remainingInitialLineBudget)
            : Math.min(hunk.lines.length, configuredLineCount);
        if (configuredLineCount === undefined) {
          remainingInitialLineBudget = Math.max(
            0,
            remainingInitialLineBudget - visibleLineCount,
          );
        }
        const remainingLineCount = hunk.lines.length - visibleLineCount;
        const linesHtml = hunk.lines
          .slice(0, visibleLineCount)
          .map((ln, lineIdx) => {
            const cls =
              ln.type === "add"
                ? "diff-add"
                : ln.type === "del"
                  ? "diff-del"
                  : "diff-ctx";
            const sign =
              ln.type === "add" ? "+" : ln.type === "del" ? "-" : " ";
            const lineNum =
              ln.type === "add" ? (ln.newNum ?? "") : (ln.oldNum ?? "");
            const isChangeLine = ln.type === "add" || ln.type === "del";
            const lineKey =
              ln.type === "add"
                ? `${hunkIdx}:add:${ln.newNum ?? lineIdx}`
                : `${hunkIdx}:del:${ln.oldNum ?? lineIdx}`;
            const checked = state.selectedLines.has(lineKey);
            const checkbox = isChangeLine
              ? `<input type="checkbox" class="line-checkbox" data-hunk="${hunkIdx}" data-line-key="${lineKey}" aria-label="Select ${ln.type === "add" ? "added" : "deleted"} line ${lineNum || lineIdx + 1}" ${checked ? "checked" : ""}>`
              : '<span class="line-checkbox-spacer"></span>';
            return `<div class="diff-line ${cls}">
              ${checkbox}
              <span class="diff-line-gutter">${lineNum}</span>
              <span class="diff-line-sign">${sign}</span>
              <span class="diff-line-content">${escapeHtml(ln.content)}</span>
            </div>`;
          })
          .join("");
        return `
          <div class="diff-hunk">
            <div class="diff-hunk-header">
              <span class="diff-hunk-label">${escapeHtml(hunk.header)}</span>
              <div class="diff-hunk-actions">
                <button class="hunk-stage-btn" data-hunk-idx="${hunkIdx}" ${disabled ? "disabled" : ""}>${action}</button>
              </div>
            </div>
            <div class="diff-hunk-lines">${linesHtml}</div>
            ${remainingLineCount > 0 ? `<button class="hunk-load-more" type="button" data-hunk-idx="${hunkIdx}" data-visible-lines="${visibleLineCount}">Show ${Math.min(300, remainingLineCount)} more lines <span>(${remainingLineCount} remaining)</span></button>` : ""}
          </div>`;
      })
      .join("");
  }

  container.innerHTML = `
    <div class="hunk-resize-handle" id="hunk-resize-handle" role="separator" aria-orientation="horizontal" aria-label="Resize partial staging preview" aria-valuemin="120" aria-valuemax="520" aria-valuenow="${Math.round(state.hunkPanelHeight)}" tabindex="0"></div>
    <div class="hunk-diff-panel">
      <div class="hunk-diff-header">
        <span class="hunk-diff-filename">${escapeHtml(state.hunkFile)}</span>
        <div class="hunk-diff-header-actions">
          <button class="hunk-lines-btn" id="btn-stage-lines" title="${isStaged ? "Unstage Selected Lines" : "Stage Selected Lines"}"
            ${disabled || state.hunkLoading ? "disabled" : ""}
            style="display:${state.selectedLines.size > 0 ? "inline-flex" : "none"}">
            <span class="codicon ${isStaged ? "codicon-remove" : "codicon-add"}"></span>
            ${isStaged ? "Unstage" : "Stage"} Lines (${state.selectedLines.size})
          </button>
          <button class="hunk-diff-close" id="btn-hunk-close" title="Close diff">\u00d7</button>
        </div>
      </div>
      <div class="hunk-diff-body">${body}</div>
    </div>
  `;
  const panel = container.querySelector<HTMLElement>(".hunk-diff-panel");
  if (panel) {
    panel.style.height = `${Math.max(120, Math.min(520, state.hunkPanelHeight))}px`;
  }

  // Close button
  document.getElementById("btn-hunk-close")?.addEventListener("click", () => {
    state.hunkFile = null;
    state.hunkDiff = null;
    state.hunkLoading = false;
    state.hunkError = null;
    state.requestedHunkDiff = null;
    state.selectedLines.clear();
    state.hunkVisibleLines = {};
    const fileListsEl = document.getElementById("file-lists");
    fileListsEl
      ?.querySelectorAll(".file-item.hunk-selected")
      .forEach((e) => e.classList.remove("hunk-selected"));
    renderHunkDiffPanel();
  });
  document.getElementById("btn-hunk-retry")?.addEventListener("click", () => {
    if (state.hunkFile) openPartialStagingView(state.hunkFile, state.hunkStaged);
  });

  // Stage/unstage hunk buttons
  container.querySelectorAll(".hunk-stage-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const idx = parseInt((btn as HTMLElement).dataset.hunkIdx!, 10);
      const hunk = state.hunkDiff?.[idx];
      if (!hunk || !state.hunkFile) return;
      const requestId = beginPartialStaging();
      if (requestId === null) return;
      vscode.postMessage({
        type: isStaged ? "unstage-hunk" : "stage-hunk",
        path: state.hunkFile,
        patch: hunk.patch,
        requestId,
      });
    });
  });

  container.querySelectorAll<HTMLElement>(".hunk-load-more").forEach((button) => {
    button.addEventListener("click", () => {
      const hunkIndex = Number(button.dataset.hunkIdx);
      const visibleLines = Number(button.dataset.visibleLines);
      if (!Number.isFinite(hunkIndex) || !Number.isFinite(visibleLines)) return;
      state.hunkVisibleLines[String(hunkIndex)] = visibleLines + 300;
      renderHunkDiffPanel();
      container
        .querySelector<HTMLElement>(
          `.hunk-load-more[data-hunk-idx="${hunkIndex}"]`,
        )
        ?.focus();
    });
  });

  // Line checkboxes for line-level staging
  container.querySelectorAll(".line-checkbox").forEach((cb) => {
    cb.addEventListener("change", () => {
      const key = (cb as HTMLElement).dataset.lineKey!;
      if ((cb as HTMLInputElement).checked) {
        state.selectedLines.add(key);
      } else {
        state.selectedLines.delete(key);
      }
      // Update the button visibility
      const btn = document.getElementById("btn-stage-lines");
      if (btn) {
        btn.style.display =
          state.selectedLines.size > 0 ? "inline-flex" : "none";
        btn.innerHTML = `<span class="codicon ${isStaged ? "codicon-remove" : "codicon-add"}"></span> ${isStaged ? "Unstage" : "Stage"} Lines (${state.selectedLines.size})`;
      }
    });
  });

  // Stage/Unstage selected lines button
  document.getElementById("btn-stage-lines")?.addEventListener("click", () => {
    if (!state.hunkFile || state.selectedLines.size === 0) return;
    const lineRefs = Array.from(state.selectedLines);
    const filePath = state.hunkFile;
    const requestId = beginPartialStaging();
    if (requestId === null) return;
    vscode.postMessage({
      type: isStaged ? "unstage-lines" : "stage-lines",
      filePath,
      lineRefs,
      expectedDiff: state.hunkDiffText ?? undefined,
      requestId,
    });
    state.selectedLines = new Set<string>();
    state.hunkVisibleLines = {};
    state.hunkLoading = true;
    renderHunkDiffPanel();
  });

  // Vertical resize for hunk panel
  setupHunkResize();
}

function setupHunkResize(): void {
  const handle = document.getElementById("hunk-resize-handle");
  if (!handle) return;
  let startY = 0;
  let startHeight = 0;
  const panel = handle.nextElementSibling as HTMLElement | null;
  if (!panel) return;

  handle.addEventListener("mousedown", (e: Event) => {
    const me = e as MouseEvent;
    me.preventDefault();
    startY = me.clientY;
    startHeight = panel.offsetHeight;
    const onMove = (ev: MouseEvent) => {
      const delta = startY - ev.clientY;
      const newH = Math.max(120, Math.min(520, startHeight + delta));
      state.hunkPanelHeight = newH;
      panel.style.height = `${newH}px`;
      handle.setAttribute("aria-valuenow", String(Math.round(newH)));
    };
    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      saveState();
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  });
  handle.addEventListener("dblclick", () => {
    state.hunkPanelHeight = 240;
    panel.style.height = "240px";
    handle.setAttribute("aria-valuenow", "240");
    saveState();
  });
  handle.addEventListener("keydown", (event) => {
    const step = event.shiftKey ? 60 : 20;
    if (event.key === "ArrowUp") {
      event.preventDefault();
      state.hunkPanelHeight = Math.min(520, state.hunkPanelHeight + step);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      state.hunkPanelHeight = Math.max(120, state.hunkPanelHeight - step);
    } else if (event.key === "Home") {
      event.preventDefault();
      state.hunkPanelHeight = 120;
    } else if (event.key === "End") {
      event.preventDefault();
      state.hunkPanelHeight = 520;
    } else {
      return;
    }
    panel.style.height = `${state.hunkPanelHeight}px`;
    handle.setAttribute("aria-valuenow", String(state.hunkPanelHeight));
    saveState();
  });
}

// ── File Lists ──

/** Hover action of a staging tree node: Stage (+) or Unstage (−). */
function renderStageOpButton(groupId: string, paths: string[], subject: string): string {
  const unstage = groupId === "__staged__";
  const disabled = state.committing || state.statusLoading || state.operationRequestId !== null ||
    paths.some((filePath) => state.pendingPaths.includes(filePath));
  const label = unstage ? "Unstage" : "Stage";
  return `<button class="stage-op-btn" type="button" data-op="${unstage ? "unstage" : "stage"}" data-paths="${escapeHtml(JSON.stringify(paths))}" title="${label}" aria-label="${escapeHtml(`${label} ${subject}`)}" ${disabled ? "disabled" : ""}><span class="codicon ${unstage ? "codicon-remove" : "codicon-add"}"></span></button>`;
}

function renderFileItem(
  file: FileChange,
  isStaged: boolean,
  options: { partial?: boolean; stageable?: boolean } = {},
): string {
  const statusClass = `status-${file.status}`;
  const fileName = file.path.split("/").pop() || file.path;
  const parentPath = file.path
    .substring(0, file.path.length - fileName.length)
    .replace(/\/$/, "");
  const selectionKey = fileSelectionKey(file.path, isStaged);
  const selected = state.selectedFileKeys.includes(selectionKey);
  const primary =
    state.selectedFile?.path === file.path &&
    state.selectedFile.staged === isStaged;
  const pending = state.pendingPaths.includes(file.path);
  const stageable = options.stageable !== false;
  const statusLabel = getStatusLabel(file.status);
  const oldPathText = file.oldPath ? `, renamed from ${file.oldPath}` : "";

  return `
    <div class="file-item ${statusClass}${isStaged ? " staged" : ""}${options.partial ? " partially-staged" : ""}${selected ? " selected" : ""}${pending ? " pending" : ""}" data-path="${escapeHtml(file.path)}" data-staged="${isStaged}" draggable="${stageable}" tabindex="${primary ? "0" : "-1"}" role="treeitem" aria-selected="${selected}" aria-label="${escapeHtml(`${file.path}, ${statusLabel}${options.partial ? ", partially staged" : ""}${oldPathText}`)}">
      <span class="tree-indent-spacer"></span>
      <span class="file-type-icon">${getCommitFileIcon(fileName)}</span>
      <span class="file-path" title="${escapeHtml(file.path)}">
        <span class="file-basename">${escapeHtml(fileName)}</span>
        ${parentPath ? `<span class="file-dir">${escapeHtml(parentPath)}</span>` : ""}
        ${options.partial ? '<span class="partial-badge" title="Partially staged">partial</span>' : ""}
        ${file.oldPath ? `<span class="rename-origin" title="Renamed from ${escapeHtml(file.oldPath)}">← ${escapeHtml(file.oldPath)}</span>` : ""}
      </span>
      <div class="file-actions">
        ${pending
          ? '<span class="codicon codicon-loading codicon-modifier-spin file-pending-icon" title="Updating index"></span>'
          : file.status === "conflicted"
            ? `<button class="stage-op-btn" type="button" data-op="merge" data-paths="${escapeHtml(JSON.stringify([file.path]))}" title="Merge" aria-label="Merge ${escapeHtml(file.path)}"><span class="codicon codicon-git-merge"></span></button>`
            : stageable
              ? renderStageOpButton(isStaged ? "__staged__" : "__unstaged__", [file.path], file.path)
              : ""}
      </div>
    </div>
  `;
}

function setupEventHandlers(): void {
  const textarea = document.getElementById(
    "commit-message",
  ) as HTMLTextAreaElement | null;

  if (textarea) {
    textarea.addEventListener("input", () => {
      state.commitMessage = textarea.value;
      state.statusError = null;
      saveState();
      updateCommitStatusRow();
    });

    textarea.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        doCommit();
        return;
      }

      if (
        event.altKey &&
        event.key === "ArrowUp" &&
        state.messageHistory.length > 0
      ) {
        event.preventDefault();
        state.historyIndex = Math.min(
          state.historyIndex + 1,
          state.messageHistory.length - 1,
        );
        textarea.value = state.messageHistory[state.historyIndex];
        state.commitMessage = textarea.value;
        saveState();
        updateCommitStatusRow();
      } else if (
        event.altKey &&
        event.key === "ArrowDown" &&
        state.historyIndex >= 0
      ) {
        event.preventDefault();
        state.historyIndex--;
        textarea.value =
          state.historyIndex >= 0
            ? state.messageHistory[state.historyIndex]
            : "";
        state.commitMessage = textarea.value;
        saveState();
        updateCommitStatusRow();
      }
    });
  }

  document.getElementById("btn-commit")?.addEventListener("click", doCommit);
  document
    .getElementById("btn-commit-more")
    ?.addEventListener("click", (event) =>
      showCommitExecutorsPopup(event as MouseEvent),
    );
  document
    .getElementById("btn-commit-options")
    ?.addEventListener("click", (event) =>
      showCommitOptionsPopup(event as MouseEvent),
    );
  document
    .getElementById("commit-amend-checkbox")
    ?.addEventListener("change", (event) => {
      setAmend((event.target as HTMLInputElement).checked);
    });
  document
    .getElementById("btn-message-history")
    ?.addEventListener("click", (event) =>
      showMessageHistoryPopup(event as MouseEvent),
    );

  setupChangesToolbarHandlers();
  setupCommitSplitter();
}
function setupChangesToolbarHandlers(): void {
  document
    .getElementById("btn-toolbar-refresh")
    ?.addEventListener("click", () => {
      state.statusLoading = true;
      updateChangesToolbarState();
      updateCommitStatusRow();
      vscode.postMessage({ type: "refresh" });
    });

  document
    .getElementById("btn-toolbar-diff")
    ?.addEventListener("click", openSelectedFileDiff);

  // IntelliJ "Stage All Tracked": unstaged changes of tracked files only.
  document
    .getElementById("btn-toolbar-stage-all")
    ?.addEventListener("click", () => {
      const paths = state.unstaged
        .filter(isTrackedUnstagedChange)
        .map((file) => file.path);
      if (paths.length === 0) return;
      requestStaging(paths, true);
    });

  document.getElementById("btn-toolbar-stash")?.addEventListener("click", () => {
    vscode.postMessage({ type: "stash-files" });
  });

  document
    .getElementById("btn-toolbar-view-options")
    ?.addEventListener("click", (event) => {
      showViewOptionsPopup(event as MouseEvent);
    });


  document
    .getElementById("btn-toolbar-expand-all")
    ?.addEventListener("click", () => {
      state.changelistCollapsed = {};
      state.directoryCollapsed = {};
      saveState();
      renderFileLists();
    });

  document
    .getElementById("btn-toolbar-collapse-all")
    ?.addEventListener("click", () => {
      for (const id of [
        "__conflicted__",
        "__staged__",
        "__unstaged__",
        "__untracked__",
        "__ignored__",
      ]) {
        state.changelistCollapsed[id] = true;
      }
      document
        .querySelectorAll<HTMLElement>("[data-directory-key]")
        .forEach((header) => {
          const key = header.dataset.directoryKey;
          if (key) state.directoryCollapsed[key] = true;
        });
      saveState();
      renderFileLists();
    });

  updateChangesToolbarState();
}
function showViewOptionsPopup(e: MouseEvent): void {
  const menu = document.createElement("div");
  menu.className = "commit-popup-menu view-options-menu";
  menu.setAttribute("role", "menu");
  menu.innerHTML = `
    <div class="commit-popup-section-title">Group By</div>
    <label class="commit-popup-check-item">
      <input type="checkbox" id="vopt-group-dir" ${state.groupByDir ? "checked" : ""}>
      <span>Directory</span>
    </label>
    <div class="commit-popup-separator"></div>
    <div class="commit-popup-section-title">Show</div>
    <label class="commit-popup-check-item">
      <input type="checkbox" id="vopt-show-ignored" ${state.showIgnored ? "checked" : ""}>
      <span>Ignored Files</span>
    </label>
  `;
  const btn = e.currentTarget as HTMLElement;
  mountCommitPopup(menu, btn);

  menu.querySelector<HTMLInputElement>("#vopt-group-dir")?.addEventListener("change", (ev) => {
    state.groupByDir = (ev.target as HTMLInputElement).checked;
    saveState();
    renderFileLists();
  });

  menu.querySelector<HTMLInputElement>("#vopt-show-ignored")?.addEventListener("change", (ev) => {
    state.showIgnored = (ev.target as HTMLInputElement).checked;
    saveState();
    if (state.showIgnored) {
      requestIgnoredFiles();
    } else {
      ignoredRequestId = null;
      ignoredRefreshPending = false;
      state.ignoredLoading = false;
      state.ignoredError = null;
      state.ignoredFiles = [];
    }
    renderFileLists();
  });
}

function updateCommitStatusRow(): void {
  const modeSummary = document.getElementById("commit-mode-summary");
  const changeSummary = document.getElementById("commit-change-summary");
  const mainButton = document.getElementById(
    "btn-commit",
  ) as HTMLButtonElement | null;
  const moreButton = document.getElementById(
    "btn-commit-more",
  ) as HTMLButtonElement | null;
  const validationRow = document.getElementById("commit-validation-row");

  const modes: string[] = [];
  if (state.amend) {
    modes.push(
      state.amendTargetHash === "HEAD"
        ? "Amending HEAD"
        : `Amending ${state.amendTargetHash.slice(0, 8)}`,
    );
  }
  if (state.signCommit) modes.push("GPG signed");
  if (state.signOff) modes.push("Signed-off");
  if (state.author.trim()) modes.push(`Author: ${state.author.trim()}`);
  if (state.noVerify) modes.push("Hooks skipped");

  if (modeSummary) modeSummary.textContent = modes.join(" · ");
  if (changeSummary) {
    const unstagedCount = state.unstaged.filter(
      (file) => file.status !== "untracked" && file.status !== "conflicted",
    ).length;
    const unversionedCount = state.unstaged.filter(
      (file) => file.status === "untracked",
    ).length;
    const conflictCount = new Set(
      [...state.staged, ...state.unstaged]
        .filter((file) => file.status === "conflicted")
        .map((file) => file.path),
    ).size;
    const parts = [
      `${state.staged.filter((file) => file.status !== "conflicted").length} staged`,
      `${unstagedCount} unstaged`,
    ];
    if (conflictCount > 0) {
      parts.push(`${conflictCount} conflict${conflictCount === 1 ? "" : "s"}`);
    }
    if (unversionedCount > 0) {
      parts.push(`${unversionedCount} untracked`);
    }
    changeSummary.textContent = parts.join(" · ");
  }

  const hasConflicts = [...state.staged, ...state.unstaged].some(
    (file) => file.status === "conflicted",
  );
  const hasCommitContent =
    state.amend || isMergeCommitPending() || state.staged.some((file) => file.status !== "conflicted");
  const hasMessage = state.commitMessage.trim().length > 0;
  const updatingIndex = state.pendingPaths.length > 0;
  const commitEnabled =
    state.statusLoaded &&
    hasCommitContent &&
    hasMessage &&
    !hasConflicts &&
    !state.committing &&
    state.operationRequestId === null &&
    !updatingIndex &&
    !state.statusLoading;
  if (mainButton) {
    mainButton.textContent = state.committing
      ? "Committing…"
      : state.amend
        ? "Amend Commit"
        : "Commit";
    mainButton.disabled = !commitEnabled;
  }
  if (moreButton) moreButton.disabled = !commitEnabled;

  if (validationRow) {
    validationRow.className = "commit-validation-row";
    if (state.committing) {
      validationRow.classList.add("busy");
      validationRow.innerHTML = `<span class="codicon codicon-loading codicon-modifier-spin"></span><span>${
        state.commitSlow
          ? "Commit is still running… Check Git Output for hook progress."
          : "Running commit checks…"
      }</span>`;
    } else if (state.operationRequestId !== null) {
      validationRow.classList.add("busy");
      validationRow.textContent = "Updating Git operation…";
    } else if (updatingIndex || state.statusLoading) {
      validationRow.classList.add("busy");
      validationRow.innerHTML =
        '<span class="codicon codicon-loading codicon-modifier-spin"></span><span>Updating staging area…</span>';
    } else if (hasConflicts) {
      validationRow.classList.add("error");
      validationRow.innerHTML =
        '<span class="codicon codicon-error"></span><span>Resolve merge conflicts before committing</span>';
    } else if (state.statusError) {
      validationRow.classList.add("error");
      validationRow.innerHTML = `<span class="codicon codicon-error"></span><span>${escapeHtml(state.statusError)}</span>`;
    } else if (!hasCommitContent) {
      validationRow.classList.add("hint");
      validationRow.textContent = "No staged changes to commit";
    } else if (!hasMessage) {
      validationRow.classList.add("hint");
      validationRow.textContent = "Enter a commit message";
    } else {
      validationRow.textContent = "";
    }
  }
}

function applyCommitPanelHeight(): void {
  const commitArea = document.querySelector<HTMLElement>(".commit-area");
  if (!commitArea) return;
  const maxHeight = Math.max(132, Math.floor(window.innerHeight * 0.62));
  state.commitPanelHeight = Math.max(
    132,
    Math.min(maxHeight, state.commitPanelHeight || 190),
  );
  commitArea.style.height = `${state.commitPanelHeight}px`;
  const splitter = document.getElementById("commit-splitter");
  splitter?.setAttribute("aria-valuemin", "132");
  splitter?.setAttribute("aria-valuemax", String(maxHeight));
  splitter?.setAttribute("aria-valuenow", String(Math.round(state.commitPanelHeight)));
}

function setupCommitSplitter(): void {
  const splitter = document.getElementById("commit-splitter");
  const commitArea = document.querySelector<HTMLElement>(".commit-area");
  if (!splitter || !commitArea) return;

  splitter.addEventListener("mousedown", (event) => {
    const mouseEvent = event as MouseEvent;
    mouseEvent.preventDefault();
    const startY = mouseEvent.clientY;
    const startHeight = commitArea.getBoundingClientRect().height;
    document.body.classList.add("commit-resizing");

    const onMove = (moveEvent: MouseEvent) => {
      const maxHeight = Math.max(132, Math.floor(window.innerHeight * 0.62));
      state.commitPanelHeight = Math.max(
        132,
        Math.min(maxHeight, startHeight + startY - moveEvent.clientY),
      );
      commitArea.style.height = `${state.commitPanelHeight}px`;
      splitter.setAttribute(
        "aria-valuenow",
        String(Math.round(state.commitPanelHeight)),
      );
    };
    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.classList.remove("commit-resizing");
      saveState();
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  });

  splitter.addEventListener("dblclick", () => {
    state.commitPanelHeight = 190;
    applyCommitPanelHeight();
    saveState();
  });

  splitter.addEventListener("keydown", (event) => {
    const maxHeight = Math.max(132, Math.floor(window.innerHeight * 0.62));
    const step = event.shiftKey ? 40 : 10;
    if (event.key === "ArrowUp") {
      event.preventDefault();
      state.commitPanelHeight = Math.min(maxHeight, state.commitPanelHeight + step);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      state.commitPanelHeight = Math.max(132, state.commitPanelHeight - step);
    } else if (event.key === "Home") {
      event.preventDefault();
      state.commitPanelHeight = 132;
    } else if (event.key === "End") {
      event.preventDefault();
      state.commitPanelHeight = maxHeight;
    } else {
      return;
    }
    commitArea.style.height = `${state.commitPanelHeight}px`;
    splitter.setAttribute("aria-valuenow", String(state.commitPanelHeight));
    saveState();
  });
}

function mountCommitPopup(
  menu: HTMLElement,
  anchor: HTMLElement,
  preferAbove = false,
): () => void {
  closeCommitPopup?.();
  menu.style.position = "fixed";
  menu.style.visibility = "hidden";
  document.body.appendChild(menu);

  const anchorRect = anchor.getBoundingClientRect();
  const menuRect = menu.getBoundingClientRect();
  const margin = 4;
  let top = preferAbove
    ? anchorRect.top - menuRect.height - margin
    : anchorRect.bottom + margin;
  if (top < margin) top = anchorRect.bottom + margin;
  if (top + menuRect.height > window.innerHeight - margin) {
    top = Math.max(margin, window.innerHeight - menuRect.height - margin);
  }
  const left = Math.max(
    margin,
    Math.min(anchorRect.right - menuRect.width, window.innerWidth - menuRect.width - margin),
  );
  menu.style.top = `${top}px`;
  menu.style.left = `${left}px`;
  menu.style.visibility = "visible";
  if (anchor.hasAttribute("aria-haspopup")) {
    anchor.setAttribute("aria-expanded", "true");
  }

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    if (closeCommitPopup === close) closeCommitPopup = null;
    menu.remove();
    if (anchor.hasAttribute("aria-haspopup")) {
      anchor.setAttribute("aria-expanded", "false");
    }
    document.removeEventListener("mousedown", onDocumentMouseDown, true);
    document.removeEventListener("keydown", onDocumentKeyDown, true);
  };
  const onDocumentMouseDown = (event: MouseEvent) => {
    if (!menu.contains(event.target as Node)) close();
  };
  const focusableItems = () =>
    [...menu.querySelectorAll<HTMLElement>(
      'button:not(:disabled), input:not(:disabled), select:not(:disabled), [role="menuitem"]',
    )];
  const onDocumentKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      anchor.focus();
      return;
    }
    if (event.key === "Tab") {
      close();
      anchor.focus();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = focusableItems();
    if (items.length === 0) return;
    event.preventDefault();
    const currentIndex = items.indexOf(document.activeElement as HTMLElement);
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const nextIndex =
      currentIndex < 0
        ? delta > 0
          ? 0
          : items.length - 1
        : (currentIndex + delta + items.length) % items.length;
    items[nextIndex].focus();
  };
  closeCommitPopup = close;
  document.addEventListener("mousedown", onDocumentMouseDown, true);
  document.addEventListener("keydown", onDocumentKeyDown, true);
  focusableItems()[0]?.focus();
  return close;
}

// The draft that "Amend" replaced with the last commit's message.
let draftBeforeAmend: string | null = null;
let amendMessageInserted: string | null = null;

/**
 * IntelliJ's Amend checkbox: the last commit's message replaces an empty
 * draft, and unchecking restores the previous draft if it was not edited.
 */
function setAmend(enabled: boolean): void {
  state.amend = enabled;
  state.amendTargetHash = "HEAD";
  if (enabled) {
    draftBeforeAmend = state.commitMessage;
    amendMessageInserted = null;
    vscode.postMessage({ type: "fetch-recent-commits" });
  } else {
    state.recentCommits = [];
    if (amendMessageInserted !== null && state.commitMessage === amendMessageInserted) {
      setCommitMessageDraft(draftBeforeAmend ?? "");
    }
    draftBeforeAmend = null;
    amendMessageInserted = null;
  }
  saveState();
  render();
}

function commitOptionsPayload(): { author?: string; signOff?: boolean } {
  return {
    author: state.author.trim() || undefined,
    signOff: state.signOff || undefined,
  };
}

function showCommitOptionsPopup(event: MouseEvent): void {
  const anchor = event.currentTarget as HTMLElement;
  const menu = document.createElement("div");
  menu.className = "commit-popup-menu commit-options-menu";
  menu.setAttribute("role", "menu");
  menu.innerHTML = `
    <div class="commit-popup-section-title">Commit Options</div>
    <label class="commit-option-select-row commit-option-author-row">
      <span>Author:</span>
      <input type="text" id="commit-opt-author" value="${escapeHtml(state.author)}" placeholder="Name &lt;email&gt;" spellcheck="false">
    </label>
    <label class="commit-popup-check-item">
      <input type="checkbox" id="commit-opt-signoff" ${state.signOff ? "checked" : ""}>
      <span>Sign-off commit</span>
    </label>
    ${state.amend ? `
      <label class="commit-option-select-row">
        <span>Commit</span>
        <select id="commit-opt-amend-target">
          <option value="HEAD" ${state.amendTargetHash === "HEAD" ? "selected" : ""}>HEAD</option>
          ${state.recentCommits
            .slice(1)
            .map(
              (commit) =>
                `<option value="${escapeHtml(commit.hash)}" ${state.amendTargetHash === commit.hash ? "selected" : ""}>${escapeHtml(commit.hash.slice(0, 8))} ${escapeHtml(commit.subject)}</option>`,
            )
            .join("")}
        </select>
      </label>
    ` : ""}
    <div class="commit-popup-separator"></div>
    <label class="commit-popup-check-item">
      <input type="checkbox" id="commit-opt-run-hooks" ${!state.noVerify ? "checked" : ""}>
      <span>Run Git hooks</span>
    </label>
    <label class="commit-popup-check-item">
      <input type="checkbox" id="commit-opt-sign" ${state.signCommit ? "checked" : ""}>
      <span>Sign commit with GPG</span>
    </label>
  `;
  const close = mountCommitPopup(menu, anchor, true);

  menu
    .querySelector<HTMLInputElement>("#commit-opt-author")
    ?.addEventListener("input", (inputEvent) => {
      state.author = (inputEvent.target as HTMLInputElement).value;
      saveState();
      updateCommitStatusRow();
    });
  menu
    .querySelector<HTMLInputElement>("#commit-opt-author")
    ?.addEventListener("keydown", (keyEvent) => {
      if ((keyEvent as KeyboardEvent).key === "Enter") close();
    });
  menu
    .querySelector<HTMLInputElement>("#commit-opt-signoff")
    ?.addEventListener("change", (changeEvent) => {
      state.signOff = (changeEvent.target as HTMLInputElement).checked;
      saveState();
      updateCommitStatusRow();
    });

  menu
    .querySelector<HTMLSelectElement>("#commit-opt-amend-target")
    ?.addEventListener("change", (changeEvent) => {
      state.amendTargetHash = (changeEvent.target as HTMLSelectElement).value;
      saveState();
      updateCommitStatusRow();
    });

  menu
    .querySelector<HTMLInputElement>("#commit-opt-run-hooks")
    ?.addEventListener("change", (changeEvent) => {
      state.noVerify = !(changeEvent.target as HTMLInputElement).checked;
      saveState();
      updateCommitStatusRow();
    });

  menu
    .querySelector<HTMLInputElement>("#commit-opt-sign")
    ?.addEventListener("change", (changeEvent) => {
      state.signCommit = (changeEvent.target as HTMLInputElement).checked;
      saveState();
      updateCommitStatusRow();
    });
}

function showCommitExecutorsPopup(event: MouseEvent): void {
  const anchor = event.currentTarget as HTMLElement;
  const pushUnavailable =
    state.signCommit || (state.amend && state.amendTargetHash !== "HEAD");
  const menu = document.createElement("div");
  menu.className = "commit-popup-menu commit-executors-menu";
  menu.setAttribute("role", "menu");
  menu.innerHTML = `
    <button class="commit-popup-action" type="button" id="commit-action-push" ${pushUnavailable ? 'disabled title="Commit first, then push"' : ""}>
      <span class="codicon codicon-cloud-upload"></span>
      <span>Commit and Push…</span>
    </button>
    ${state.signCommit ? '<div class="commit-popup-hint">GPG signing requires committing before push.</div>' : state.amend && state.amendTargetHash !== "HEAD" ? '<div class="commit-popup-hint">A fixup for an earlier commit must be created before pushing.</div>' : ""}
  `;
  const close = mountCommitPopup(menu, anchor, true);
  menu
    .querySelector("#commit-action-push")
    ?.addEventListener("click", () => {
      close();
      doCommitAndPush();
    });
}

function showMessageHistoryPopup(event: MouseEvent): void {
  const anchor = event.currentTarget as HTMLElement;
  const menu = document.createElement("div");
  menu.className = "commit-popup-menu commit-history-menu";
  menu.setAttribute("role", "menu");
  menu.innerHTML =
    state.messageHistory.length > 0
      ? state.messageHistory
          .slice(0, 12)
          .map(
            (message, index) => `
              <button class="commit-popup-action commit-history-item" type="button" data-history-index="${index}" title="${escapeHtml(message)}">
                ${escapeHtml(message.split("\n")[0] || "(empty message)")}
              </button>
            `,
          )
          .join("")
      : '<div class="commit-popup-empty">No recent commit messages</div>';
  const close = mountCommitPopup(menu, anchor, false);
  menu
    .querySelectorAll<HTMLElement>("[data-history-index]")
    .forEach((item) => {
      item.addEventListener("click", () => {
        const index = Number(item.dataset.historyIndex);
        const message = state.messageHistory[index];
        if (message === undefined) return;
        state.commitMessage = message;
        state.historyIndex = index;
        const textarea = document.getElementById(
          "commit-message",
        ) as HTMLTextAreaElement | null;
        if (textarea) {
          textarea.value = message;
          textarea.focus();
        }
        saveState();
        updateCommitStatusRow();
        close();
      });
    });
}

function doCommit(): void {
  if (!state.statusLoaded || state.pendingPaths.length > 0 || state.statusLoading || state.operationRequestId !== null) {
    showError("Wait for the staging area to finish updating");
    return;
  }
  if (!state.commitMessage.trim()) {
    showError("Please enter a commit message");
    return;
  }
  if (
    [...state.staged, ...state.unstaged].some(
      (file) => file.status === "conflicted",
    )
  ) {
    showError("Resolve merge conflicts before committing");
    return;
  }
  if (!state.amend && !isMergeCommitPending() && state.staged.length === 0) {
    showError("There are no staged changes to commit");
    return;
  }
  if (state.committing) return;
  // The amend! commit is folded into its target by Git's autosquash, which
  // keeps the target's author and the amend! message without sign-off.
  if (
    state.amend && state.amendTargetHash !== "HEAD" &&
    (state.signCommit || state.noVerify || state.author.trim() || state.signOff)
  ) {
    showError("Amending a specific commit cannot combine with GPG signing, skipped hooks, a different author or sign-off. Change these options before continuing.");
    return;
  }
  submittedCommit = {
    message: state.commitMessage, amend: state.amend, targetHash: state.amendTargetHash,
    generation: state.repositoryGeneration,
  };
  setCommitInProgress(true);
  state.statusError = null;
  updateCommitStatusRow();
  // If amend is checked but targeting a non-HEAD commit, use fixup amend
  if (state.amend && state.amendTargetHash !== "HEAD") {
    vscode.postMessage({
      type: "commit-amend-specific",
      targetHash: state.amendTargetHash,
      message: state.commitMessage.trim() || undefined,
    });
    return;
  }
  if (state.signCommit) {
    vscode.postMessage({
      type: "commit-signed",
      message: state.commitMessage,
      amend: state.amend,
      noVerify: state.noVerify,
      ...commitOptionsPayload(),
    });
  } else {
    vscode.postMessage({
      type: state.noVerify ? "commit-no-verify" : "commit",
      message: state.commitMessage,
      amend: state.amend,
      ...commitOptionsPayload(),
    });
  }
}

function doCommitAndPush(): void {
  if (!state.statusLoaded || state.pendingPaths.length > 0 || state.statusLoading || state.operationRequestId !== null) {
    showError("Wait for the staging area to finish updating");
    return;
  }
  if (!state.commitMessage.trim()) {
    showError("Please enter a commit message");
    return;
  }
  if (state.signCommit) {
    showError(
      "Commit and Push cannot safely combine with GPG signing in this panel. Commit the signed change first, then push.",
    );
    return;
  }
  if (state.amend && state.amendTargetHash !== "HEAD") {
    showError("Create the fixup commit first, then push.");
    return;
  }
  if (
    [...state.staged, ...state.unstaged].some(
      (file) => file.status === "conflicted",
    )
  ) {
    showError("Resolve merge conflicts before committing");
    return;
  }
  if (!state.amend && !isMergeCommitPending() && state.staged.length === 0) {
    showError("There are no staged changes to commit");
    return;
  }
  if (state.committing) return;
  submittedCommit = {
    message: state.commitMessage, amend: state.amend, targetHash: state.amendTargetHash,
    generation: state.repositoryGeneration,
  };
  setCommitInProgress(true);
  state.statusError = null;
  updateCommitStatusRow();
  vscode.postMessage({
    type: state.noVerify ? "commit-and-push-no-verify" : "commit-and-push",
    message: state.commitMessage,
    amend: state.amend,
    ...commitOptionsPayload(),
  });
}

function getStatusLabel(status: string): string {
  switch (status) {
    case "added":
      return "added";
    case "modified":
      return "modified";
    case "deleted":
      return "deleted";
    case "renamed":
      return "renamed";
    case "copied":
      return "copied";
    case "untracked":
      return "untracked";
    case "conflicted":
      return "merge conflict";
    default:
      return "changed";
  }
}

function getCommitFileIcon(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "ts":
    case "tsx":
      return '<span class="codicon codicon-symbol-class"></span>';
    case "js":
    case "jsx":
      return '<span class="codicon codicon-symbol-method"></span>';
    case "json":
      return '<span class="codicon codicon-symbol-key"></span>';
    case "md":
      return '<span class="codicon codicon-markdown"></span>';
    case "css":
    case "scss":
      return '<span class="codicon codicon-symbol-color"></span>';
    case "yml":
    case "yaml":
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

function formatSavedWorkDate(value: number | string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return escapeHtml(String(value || ""));
  return escapeHtml(
    date.toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }),
  );
}

function showError(message: string): void {
  const existing = document.querySelector(".error-toast");
  if (existing) existing.remove();
  const toast = document.createElement("div");
  toast.className = "error-toast";
  toast.textContent = message;
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 4000);
}

function confirmStashDrop(index: number, hash?: string): void {
  document.querySelector(".modal-overlay")?.remove();
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal-dialog compact-confirm-dialog" role="alertdialog" aria-modal="true" aria-labelledby="stash-drop-title" aria-describedby="stash-drop-description">
      <div class="modal-header" id="stash-drop-title">Drop Stash</div>
      <div class="modal-body" id="stash-drop-description">Drop stash@{${index}}? This action cannot be undone.</div>
      <div class="modal-footer">
        <button class="modal-btn modal-btn-secondary" id="stash-drop-cancel" type="button">Cancel</button>
        <button class="modal-btn danger-confirm-button" id="stash-drop-confirm" type="button">Drop</button>
      </div>
    </div>
  `;
  const close = () => overlay.remove();
  overlay.addEventListener("mousedown", (event) => {
    if (event.target === overlay) close();
  });
  overlay.addEventListener("keydown", (event) => {
    if (event.key === "Escape") close();
  });
  overlay
    .querySelector("#stash-drop-cancel")
    ?.addEventListener("click", close);
  overlay
    .querySelector("#stash-drop-confirm")
    ?.addEventListener("click", () => {
      close();
      vscode.postMessage({ type: "stash-drop", index, hash });
    });
  document.body.appendChild(overlay);
  overlay.querySelector<HTMLButtonElement>("#stash-drop-confirm")?.focus();
}

function saveState(): void {
  vscode.setState({
    workspaceRoot: state.workspaceRoot,
    commitMessage: state.commitMessage,
    amend: state.amend,
    amendTargetHash: state.amendTargetHash,
    noVerify: state.noVerify,
    signCommit: state.signCommit,
    author: state.author,
    signOff: state.signOff,
    messageHistory: state.messageHistory,
    historyIndex: state.historyIndex,
    shelfExpanded: state.shelfExpanded,
    stashExpanded: state.stashExpanded,
    groupByDir: state.groupByDir,
    showIgnored: state.showIgnored,
    selectedFile: state.selectedFile,
    selectedFileKeys: state.selectedFileKeys,
    selectionAnchorKey: state.selectionAnchorKey,
    changelistCollapsed: state.changelistCollapsed,
    directoryCollapsed: state.directoryCollapsed,
    commitPanelHeight: state.commitPanelHeight,
    hunkPanelHeight: state.hunkPanelHeight,
    savedWorkTab: state.savedWorkTab,
    expandedShelfIds: state.expandedShelfIds,
  });
}

// ── Shelf Area ──

function renderSavedWorkArea(): void {
  const savedWorkArea = document.getElementById("saved-work-area");
  const shelfPanel = document.getElementById("shelf-area");
  const stashPanel = document.getElementById("stash-area");
  const shelfTab = document.getElementById("tab-shelf");
  const stashTab = document.getElementById("tab-stash");
  if (!savedWorkArea || !shelfPanel || !stashPanel || !shelfTab || !stashTab) {
    return;
  }

  const shelfCount = document.getElementById("shelf-count");
  const stashCount = document.getElementById("stash-count");
  if (shelfCount) {
    shelfCount.textContent = state.shelves.length
      ? `(${state.shelves.length})`
      : "";
  }
  if (stashCount) {
    stashCount.textContent = state.stashes.length
      ? `(${state.stashes.length})`
      : "";
  }

  shelfTab.classList.toggle("active", state.savedWorkTab === "shelf");
  stashTab.classList.toggle("active", state.savedWorkTab === "stash");
  shelfTab.setAttribute("aria-selected", String(state.savedWorkTab === "shelf"));
  stashTab.setAttribute("aria-selected", String(state.savedWorkTab === "stash"));
  shelfTab.setAttribute("aria-controls", "shelf-area");
  stashTab.setAttribute("aria-controls", "stash-area");
  shelfTab.tabIndex = state.savedWorkTab === "stash" ? -1 : 0;
  stashTab.tabIndex = state.savedWorkTab === "stash" ? 0 : -1;
  shelfPanel.classList.toggle("active", state.savedWorkTab === "shelf");
  stashPanel.classList.toggle("active", state.savedWorkTab === "stash");
  shelfPanel.hidden = state.savedWorkTab !== "shelf";
  stashPanel.hidden = state.savedWorkTab !== "stash";

  renderShelf();
  renderStashArea();

  shelfTab.onclick = () => {
    state.savedWorkTab = state.savedWorkTab === "shelf" ? null : "shelf";
    saveState();
    renderSavedWorkArea();
  };
  stashTab.onclick = () => {
    state.savedWorkTab = state.savedWorkTab === "stash" ? null : "stash";
    saveState();
    renderSavedWorkArea();
  };
  const onTabKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    state.savedWorkTab = event.key === "ArrowLeft" ? "shelf" : "stash";
    saveState();
    renderSavedWorkArea();
    document
      .getElementById(state.savedWorkTab === "shelf" ? "tab-shelf" : "tab-stash")
      ?.focus();
  };
  shelfTab.onkeydown = onTabKeyDown;
  stashTab.onkeydown = onTabKeyDown;
}

function renderShelf(): void {
  const container = document.getElementById("shelf-area");
  if (!container) return;

  container.innerHTML = `
    <div class="saved-work-section shelf-section">
      ${
        state.shelves.length === 0
          ? '<div class="saved-work-empty">No shelved changes</div>'
          : `<div class="shelf-list">
              ${state.shelves
                .map(
                  (entry) => {
                    const expanded = state.expandedShelfIds.includes(entry.id);
                    return `
                    <div class="shelf-tree-entry">
                      <div class="shelf-entry" data-id="${escapeHtml(entry.id)}" role="treeitem" aria-expanded="${expanded}" tabindex="0">
                        <span class="codicon ${expanded ? "codicon-chevron-down" : "codicon-chevron-right"} shelf-expander"></span>
                        <span class="codicon codicon-archive shelf-entry-icon"></span>
                        <span class="shelf-name">${escapeHtml(entry.name)}</span>
                        <span class="shelf-file-count">${entry.files.length}</span>
                        <span class="shelf-date">${formatSavedWorkDate(entry.createdAt)}</span>
                        <div class="shelf-actions">
                          <button class="icon-btn shelf-apply-btn" data-id="${escapeHtml(entry.id)}" title="Apply Shelf"><span class="codicon codicon-run"></span></button>
                          <button class="icon-btn shelf-unshelve-btn" data-id="${escapeHtml(entry.id)}" title="Unshelve"><span class="codicon codicon-reply"></span></button>
                          <button class="icon-btn shelf-delete-btn" data-id="${escapeHtml(entry.id)}" title="Delete Shelf"><span class="codicon codicon-close"></span></button>
                        </div>
                      </div>
                      ${expanded ? `
                        <div class="shelf-files" role="group">
                          ${entry.files
                            .map((file) => {
                              const fileName = file.path.split("/").pop() || file.path;
                              const parentPath = file.path.slice(0, Math.max(0, file.path.length - fileName.length)).replace(/\/$/, "");
                              return `<div class="shelf-file-row" title="${escapeHtml(file.path)}">
                                <span class="file-type-icon">${getCommitFileIcon(fileName)}</span>
                                <span class="file-basename">${escapeHtml(fileName)}</span>
                                ${parentPath ? `<span class="file-dir">${escapeHtml(parentPath)}</span>` : ""}
                              </div>`;
                            })
                            .join("") || '<div class="saved-work-empty compact">No file metadata</div>'}
                        </div>
                      ` : ""}
                    </div>
                  `;
                  },
                )
                .join("")}
            </div>`
      }
    </div>
  `;

  container.querySelectorAll(".shelf-apply-btn").forEach((element) => {
    element.addEventListener("click", (event) => {
      event.stopPropagation();
      const id = (element as HTMLElement).dataset.id;
      if (id) vscode.postMessage({ type: "apply-shelf", id });
    });
  });

  container.querySelectorAll(".shelf-unshelve-btn").forEach((element) => {
    element.addEventListener("click", (event) => {
      event.stopPropagation();
      const id = (element as HTMLElement).dataset.id;
      if (id) vscode.postMessage({ type: "unshelve", id });
    });
  });

  container.querySelectorAll(".shelf-delete-btn").forEach((element) => {
    element.addEventListener("click", (event) => {
      event.stopPropagation();
      const id = (element as HTMLElement).dataset.id;
      if (id) vscode.postMessage({ type: "delete-shelf-dialog", id });
    });
  });

  container.querySelectorAll(".shelf-entry").forEach((element) => {
    const toggle = () => {
      const id = (element as HTMLElement).dataset.id;
      if (!id) return;
      state.expandedShelfIds = state.expandedShelfIds.includes(id)
        ? state.expandedShelfIds.filter((entryId) => entryId !== id)
        : [...state.expandedShelfIds, id];
      saveState();
      renderShelf();
    };
    element.addEventListener("click", (event) => {
      if ((event.target as HTMLElement).closest("button")) return;
      toggle();
    });
    element.addEventListener("keydown", (event) => {
      if ((event.target as HTMLElement).closest("button")) return;
      const keyboardEvent = event as KeyboardEvent;
      if (keyboardEvent.key === "Enter" || keyboardEvent.key === " ") {
        keyboardEvent.preventDefault();
        toggle();
      }
    });
    element.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      (element as HTMLElement).focus({ preventScroll: true });
      const id = (element as HTMLElement).dataset.id;
      if (id) showShelfContextMenu(event as MouseEvent, id);
    });
  });

  const shelfSection = container.querySelector<HTMLElement>(".shelf-section");
  shelfSection?.addEventListener("dragover", (event) => {
    event.preventDefault();
    shelfSection.classList.add("shelf-drop-active");
  });
  shelfSection?.addEventListener("dragleave", () => {
    shelfSection.classList.remove("shelf-drop-active");
  });
  shelfSection?.addEventListener("drop", (event) => {
    event.preventDefault();
    shelfSection.classList.remove("shelf-drop-active");
    const transfer = (event as DragEvent).dataTransfer;
    const raw = transfer?.getData("application/x-intellij-git-files");
    let filePaths: string[] = [];
    if (raw) {
      try {
        const entries = JSON.parse(raw) as Array<{ path?: string }>;
        filePaths = Array.from(
          new Set(entries.map((entry) => entry.path).filter(Boolean) as string[]),
        );
      } catch {
        filePaths = [];
      }
    }
    const fallbackPath = transfer?.getData("text/plain");
    if (filePaths.length === 0 && fallbackPath) filePaths = [fallbackPath];
    if (filePaths.length > 0) {
      vscode.postMessage({
        type: "shelve-file-dialog",
        filePaths,
      });
    }
  });
}
// ── File Context Menu ──

function showFileContextMenu(
  e: MouseEvent,
  filePath: string,
  isStaged: boolean,
): void {
  removeContextMenu();
  const clickedKey = fileSelectionKey(filePath, isStaged);
  const selectedEntries = state.selectedFileKeys.includes(clickedKey)
    ? state.selectedFileKeys
        .map(parseFileSelectionKey)
        .filter(
          (entry): entry is { path: string; staged: boolean } => entry !== null,
        )
    : [{ path: filePath, staged: isStaged }];
  const selectedPaths = Array.from(
    new Set(selectedEntries.map((entry) => entry.path)),
  );
  const isMulti = selectedEntries.length > 1;

  // IntelliJ NodeKind of every selected node; each action applies to the
  // nodes it matches (StagingAreaOperation.matches).
  const byKind = {
    conflicted: new Set<string>(),
    staged: new Set<string>(),
    unstaged: new Set<string>(),
    untracked: new Set<string>(),
  };
  for (const entry of selectedEntries) {
    const file = (entry.staged ? state.staged : state.unstaged).find(
      (candidate) => candidate.path === entry.path,
    );
    if (!file) continue;
    if (file.status === "conflicted") byKind.conflicted.add(file.path);
    else if (entry.staged) byKind.staged.add(file.path);
    else if (file.status === "untracked") byKind.untracked.add(file.path);
    else byKind.unstaged.add(file.path);
  }
  const conflicted = [...byKind.conflicted];
  const staged = [...byKind.staged];
  const unstaged = [...byKind.unstaged];
  const untracked = [...byKind.untracked];
  const clicked = (isStaged ? state.staged : state.unstaged).find((f) => f.path === filePath);
  const clickedIsTracked = !!clicked && clicked.status !== "untracked" && clicked.status !== "conflicted";

  const items: MenuItem[] = [];

  // ── Git.Stage.Tree.Menu ──
  if (conflicted.length > 0) {
    items.push(
      {
        label: "Merge…",
        icon: "⤳",
        action: () =>
          conflicted.length === 1
            ? vscode.postMessage({ type: "merge-conflict", path: conflicted[0] })
            : showConflictsDialog(conflicted),
      },
      {
        label: "Accept Theirs",
        action: () => conflicted.forEach((path) => vscode.postMessage({ type: "accept-theirs", path })),
      },
      {
        label: "Accept Yours",
        action: () => conflicted.forEach((path) => vscode.postMessage({ type: "accept-yours", path })),
      },
    );
  }
  if (unstaged.length + untracked.length > 0) {
    items.push({
      label: "Stage",
      icon: "+",
      action: () => requestStaging([...unstaged, ...untracked], true),
    });
  }
  if (untracked.length > 0) {
    items.push({
      label: "Stage Without Content",
      action: () => vscode.postMessage({ type: "stage-without-content", paths: untracked }),
    });
  }
  if (staged.length > 0) {
    items.push({
      label: "Unstage",
      icon: "−",
      action: () => requestStaging(staged, false),
    });
  }
  const stashable = [...new Set([...staged, ...unstaged, ...untracked])];
  if (stashable.length > 0) {
    items.push({
      label: "Stash Files",
      action: () => vscode.postMessage({ type: "stash-files", paths: stashable }),
    });
  }
  if (unstaged.length > 0) {
    items.push({
      label: "Rollback",
      icon: "↶",
      danger: true,
      action: () => vscode.postMessage({ type: "rollback-unstaged", paths: unstaged }),
    });
  }
  items.push({
    label: "Delete",
    icon: "✕",
    danger: true,
    action: () => vscode.postMessage({ type: "delete-files", paths: selectedPaths }),
  });
  if (untracked.length > 0) {
    items.push({
      label: "Add to .gitignore",
      action: () => untracked.forEach((path) => vscode.postMessage({ type: "ignore-file", path })),
    });
  }

  items.push({ kind: "separator" });
  items.push({
    label: "Show Diff",
    icon: "⇆",
    action: () => vscode.postMessage(buildCommitPanelDiffMessage(filePath, isStaged)),
  });
  if (!isMulti && clickedIsTracked) {
    items.push({
      label: "Compare HEAD, Staged and Local Versions",
      icon: "⌶",
      action: () => openPartialStagingView(filePath, isStaged),
    });
  }
  items.push({
    label: "Jump to Source",
    icon: "→",
    disabled: isMulti,
    action: () => vscode.postMessage({ type: "open-file-in-editor", path: filePath }),
  });
  const hasMixedStagingSelection = selectedEntries.some(
    (entry) => entry.staged !== isStaged,
  );
  // `git diff` cannot describe untracked files: a patch of them would be empty.
  if (!hasMixedStagingSelection && conflicted.length === 0 && untracked.length < selectedPaths.length) {
    items.push(
      {
        label: "Create Patch…",
        action: () =>
          vscode.postMessage({
            type: "create-patch",
            filePaths: selectedPaths,
            staged: isStaged,
            output: "file",
          }),
      },
      {
        label: "Copy as Patch to Clipboard",
        icon: "⧉",
        action: () =>
          vscode.postMessage({
            type: "create-patch",
            filePaths: selectedPaths,
            staged: isStaged,
            output: "clipboard",
          }),
      },
    );
  }
  items.push({ kind: "separator" });
  items.push({
    label: "Show History",
    disabled: isMulti || !clickedIsTracked,
    action: () => vscode.postMessage({ type: "show-file-history", filePath }),
  });

  const status = clicked?.status;
  const statusCaption = isMulti
    ? `${selectedPaths.length} SELECTED FILES`
    : status
      ? status.toUpperCase()
      : "FILE";
  showContextMenu(e.clientX, e.clientY, items, {
    caption: statusCaption,
    branch: isMulti ? selectedPaths.join(", ") : filePath,
  });
}

/**
 * IntelliJ's Conflicts dialog (AbstractVcsHelper.showMergeDialog): resolve
 * each conflicted file by taking one side or opening the 3-way merge.
 */
function showConflictsDialog(onlyPaths?: string[]): void {
  removeContextMenu();
  document.getElementById("conflicts-dialog")?.remove();
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "conflicts-dialog";
  overlay.innerHTML = `
    <div class="modal-dialog conflicts-dialog" role="dialog" aria-labelledby="conflicts-title">
      <div class="modal-header"><span id="conflicts-title">Conflicts</span><button class="modal-close" id="conflicts-close" aria-label="Close">×</button></div>
      <div class="modal-body conflicts-body">
        <div class="conflicts-list" id="conflicts-list" role="listbox" aria-multiselectable="true" tabindex="0"></div>
        <div class="conflicts-actions">
          <button class="modal-btn" id="conflicts-accept-yours" type="button">Accept Yours</button>
          <button class="modal-btn" id="conflicts-accept-theirs" type="button">Accept Theirs</button>
          <button class="modal-btn modal-btn-primary" id="conflicts-merge" type="button">Merge…</button>
        </div>
      </div>
      <div class="modal-footer"><button class="modal-btn" id="conflicts-done" type="button">Close</button></div>
    </div>`;
  document.body.appendChild(overlay);
  const selected = new Set<string>();
  const conflictPaths = () => {
    const all = [...new Set([...state.staged, ...state.unstaged]
      .filter((file) => file.status === "conflicted")
      .map((file) => file.path))].sort((a, b) => a.localeCompare(b));
    return onlyPaths ? all.filter((path) => onlyPaths.includes(path)) : all;
  };
  const close = () => {
    overlay.remove();
    refreshConflictsDialog = null;
  };
  const renderList = () => {
    const paths = conflictPaths();
    if (paths.length === 0) {
      close();
      return;
    }
    for (const path of [...selected]) if (!paths.includes(path)) selected.delete(path);
    if (selected.size === 0) selected.add(paths[0]);
    const list = overlay.querySelector<HTMLElement>("#conflicts-list")!;
    list.innerHTML = paths
      .map((path) => {
        const name = path.split("/").pop() || path;
        const dir = path.slice(0, path.length - name.length).replace(/\/$/, "");
        return `<div class="conflicts-row${selected.has(path) ? " selected" : ""}" role="option" aria-selected="${selected.has(path)}" data-path="${escapeHtml(path)}">
          <span class="conflicts-name">${escapeHtml(name)}</span>${dir ? `<span class="conflicts-dir">${escapeHtml(dir)}</span>` : ""}
        </div>`;
      })
      .join("");
    list.querySelectorAll<HTMLElement>(".conflicts-row").forEach((row) => {
      row.addEventListener("click", (event) => {
        const path = row.dataset.path!;
        if (event.metaKey || event.ctrlKey) {
          if (selected.has(path)) selected.delete(path);
          else selected.add(path);
        } else {
          selected.clear();
          selected.add(path);
        }
        renderList();
      });
      row.addEventListener("dblclick", () => {
        vscode.postMessage({ type: "merge-conflict", path: row.dataset.path! });
      });
    });
    const merge = overlay.querySelector<HTMLButtonElement>("#conflicts-merge")!;
    merge.disabled = selected.size !== 1;
  };
  refreshConflictsDialog = renderList;
  overlay.querySelector("#conflicts-accept-yours")?.addEventListener("click", () => {
    selected.forEach((path) => vscode.postMessage({ type: "accept-yours", path }));
  });
  overlay.querySelector("#conflicts-accept-theirs")?.addEventListener("click", () => {
    selected.forEach((path) => vscode.postMessage({ type: "accept-theirs", path }));
  });
  overlay.querySelector("#conflicts-merge")?.addEventListener("click", () => {
    const [path] = [...selected];
    if (path) vscode.postMessage({ type: "merge-conflict", path });
  });
  overlay.querySelector("#conflicts-close")?.addEventListener("click", close);
  overlay.querySelector("#conflicts-done")?.addEventListener("click", close);
  overlay.addEventListener("keydown", (event) => {
    if (event.key === "Escape") close();
  });
  renderList();
  overlay.querySelector<HTMLElement>("#conflicts-list")?.focus();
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

// Map menu unicode glyphs onto VS Code codicons. Falls back to raw glyph.
const GLYPH_TO_CODICON: Record<string, string> = {
  "↧": "arrow-circle-down",
  "↥": "arrow-circle-up",
  "↑": "arrow-up",
  "+": "add",
  "−": "remove",
  "✎": "edit",
  "✕": "trash",
  "⤳": "git-merge",
  "↻": "sync",
  "⇆": "git-compare",
  "⌘": "repo-pull",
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
  removeContextMenu();
  const returnFocus = document.activeElement as HTMLElement | null;
  const menu = document.createElement("div");
  menu.className = "context-menu";
  menu.setAttribute("role", "menu");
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
    if (!("kind" in item) && (item as LegacyMenuItem).label === "─") {
      const sep = document.createElement("div");
      sep.className = "context-menu-separator";
      menu.appendChild(sep);
      continue;
    }
    const it = item as Extract<MenuItem, { action: () => void }> | LegacyMenuItem;
    const isExtended = "kind" in it || "icon" in it || "kbd" in it || "danger" in it || "submenuArrow" in it || "disabled" in it;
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
    if (disabled) el.setAttribute("aria-disabled", "true");
    el.tabIndex = -1;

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

    el.addEventListener("click", () => {
      if (disabled) return;
      removeContextMenu();
      it.action();
    });
    menu.appendChild(el);
  }

  document.body.appendChild(menu);
  clampContextMenuToViewport(menu, x, y);
  const menuItems = [
    ...menu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ];
  menu.addEventListener("keydown", (event) => {
    if (event.key === "Tab") {
      removeContextMenu();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      removeContextMenu();
      returnFocus?.focus({ preventScroll: true });
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      const focusedItem = document.activeElement as HTMLElement | null;
      if (focusedItem?.getAttribute("role") === "menuitem") {
        event.preventDefault();
        focusedItem.click();
      }
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const current = menuItems.indexOf(document.activeElement as HTMLElement);
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const next =
      current < 0
        ? delta > 0
          ? 0
          : menuItems.length - 1
        : (current + delta + menuItems.length) % menuItems.length;
    menuItems[next]?.focus();
  });
  menuItems[0]?.focus();
  document.addEventListener("click", removeContextMenu, { once: true });
}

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
    if (clickY - r.height >= margin) {
      ny = clickY - r.height;
    } else {
      ny = Math.max(margin, vh - r.height - margin);
    }
  }
  menu.style.left = `${nx}px`;
  menu.style.top = `${ny}px`;
}

function removeContextMenu(): void {
  document.removeEventListener("click", removeContextMenu);
  document.querySelector(".context-menu")?.remove();
}

// ── Stash Area ──

function renderStashArea(): void {
  const container = document.getElementById("stash-area");
  if (!container) return;

  container.innerHTML = `
    <div class="saved-work-section stash-section">
      <div class="saved-work-panel-toolbar">
        <span class="saved-work-panel-hint">Local stashes</span>
        <div class="saved-work-panel-actions">
          <button class="icon-btn" id="btn-stash-push-cp" title="Stash Changes"><span class="codicon codicon-add"></span></button>
          <button class="icon-btn" id="btn-stash-clear-cp" title="Clear All" ${state.stashes.length === 0 ? "disabled" : ""}><span class="codicon codicon-clear-all"></span></button>
        </div>
      </div>
      ${
        state.stashes.length === 0
          ? '<div class="saved-work-empty">No stashes</div>'
          : `<div class="stash-list">
              ${state.stashes
                .map(
                  (stash) => `
                    <div class="stash-entry" data-index="${stash.index}" data-hash="${escapeHtml(stash.hash)}" role="treeitem" tabindex="0">
                      <span class="codicon codicon-git-commit stash-entry-icon"></span>
                      <span class="stash-ref">stash@{${stash.index}}</span>
                      <span class="stash-name" title="${escapeHtml(stash.message)}">${escapeHtml(stash.message || `stash@{${stash.index}}`)}</span>
                      <span class="stash-date">${formatSavedWorkDate(stash.date)}</span>
                      <div class="stash-actions">
                        <button class="icon-btn stash-apply-btn" data-index="${stash.index}" data-hash="${escapeHtml(stash.hash)}" title="Apply"><span class="codicon codicon-run"></span></button>
                        <button class="icon-btn stash-pop-btn" data-index="${stash.index}" data-hash="${escapeHtml(stash.hash)}" title="Pop"><span class="codicon codicon-reply"></span></button>
                        <button class="icon-btn stash-drop-btn" data-index="${stash.index}" data-hash="${escapeHtml(stash.hash)}" title="Drop"><span class="codicon codicon-close"></span></button>
                      </div>
                    </div>
                  `,
                )
                .join("")}
            </div>`
      }
    </div>
  `;

  document
    .getElementById("btn-stash-push-cp")
    ?.addEventListener("click", () => {
      vscode.postMessage({ type: "stash-all-dialog" });
    });

  document
    .getElementById("btn-stash-clear-cp")
    ?.addEventListener("click", () => {
      vscode.postMessage({ type: "stash-clear" });
    });

  container.querySelectorAll(".stash-apply-btn").forEach((element) => {
    element.addEventListener("click", (event) => {
      event.stopPropagation();
      const index = Number((element as HTMLElement).dataset.index);
      const hash = (element as HTMLElement).dataset.hash;
      vscode.postMessage({ type: "stash-apply", index, hash });
    });
  });

  container.querySelectorAll(".stash-pop-btn").forEach((element) => {
    element.addEventListener("click", (event) => {
      event.stopPropagation();
      const index = Number((element as HTMLElement).dataset.index);
      const hash = (element as HTMLElement).dataset.hash;
      vscode.postMessage({ type: "stash-pop", index, hash });
    });
  });

  container.querySelectorAll(".stash-drop-btn").forEach((element) => {
    element.addEventListener("click", (event) => {
      event.stopPropagation();
      const index = Number((element as HTMLElement).dataset.index);
      confirmStashDrop(index, (element as HTMLElement).dataset.hash);
    });
  });

  container.querySelectorAll<HTMLElement>(".stash-entry").forEach((element) => {
    const index = Number(element.dataset.index);
    const hash = element.dataset.hash;
    element.addEventListener("dblclick", (event) => {
      if ((event.target as HTMLElement).closest("button")) return;
      vscode.postMessage({ type: "stash-apply", index, hash });
    });
    element.addEventListener("keydown", (event) => {
      if ((event.target as HTMLElement).closest("button")) return;
      if (event.key === "Enter") {
        event.preventDefault();
        vscode.postMessage({ type: "stash-apply", index, hash });
      }
    });
    element.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      element.focus({ preventScroll: true });
      showStashContextMenu(event, index);
    });
  });
}
// ── Operation State Banner ──

type CommitOperation = "rebase-continue" | "rebase-skip" | "rebase-abort" |
  "cherry-pick-continue" | "cherry-pick-abort" | "complete-merge" | "merge-abort" | "revert-abort";

function requestOperation(type: CommitOperation): void {
  if (!state.statusLoaded || state.statusLoading || state.committing ||
      state.pendingPaths.length > 0 || state.operationRequestId !== null) return;
  const requestId = ++nextRequestId;
  state.operationRequestId = requestId;
  renderFileLists();
  renderHunkDiffPanel();
  renderOperationBanner();
  updateCommitStatusRow();
  vscode.postMessage({ type, requestId });
}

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
  const hasConflicts = state.staged
    .concat(state.unstaged)
    .some((file) => file.status === "conflicted");

  let buttons = "";
  if (opType === "rebase") {
    buttons = `
      ${hasConflicts ? '<span class="op-hint">Resolve all conflicts to continue</span>' : ""}
      <button class="op-btn" id="cp-op-continue" ${hasConflicts ? "disabled" : ""}>Continue</button>
      <button class="op-btn" id="cp-op-skip">Skip</button>
      <button class="op-btn op-btn-danger" id="cp-op-abort">Abort</button>
    `;
  } else if (opType === "cherry-pick") {
    buttons = `
      ${hasConflicts ? '<span class="op-hint">Resolve all conflicts to continue</span>' : ""}
      <button class="op-btn" id="cp-op-continue" ${hasConflicts ? "disabled" : ""}>Continue</button>
      <button class="op-btn op-btn-danger" id="cp-op-abort">Abort</button>
    `;
  } else if (opType === "merge") {
    buttons = hasConflicts
      ? `<span class="op-hint">Resolve all conflicts to complete merge</span><button class="op-btn op-btn-danger" id="cp-op-abort">Abort Merge</button>`
      : `<button class="op-btn" id="cp-op-complete">Complete Merge</button><button class="op-btn op-btn-danger" id="cp-op-abort">Abort Merge</button>`;
  } else if (opType === "revert") {
    buttons = `<button class="op-btn op-btn-danger" id="cp-op-abort">Abort Revert</button>`;
  }

  container.innerHTML = `
    <div class="operation-banner op-${opType}">
      <span class="op-label"><span class="codicon codicon-warning"></span>${label}${detail ? ": " + escapeHtml(detail) : ""} in progress</span>
      <div class="op-actions">${buttons}</div>
    </div>
  `;

  if (!state.statusLoaded || state.statusLoading || state.committing ||
      state.pendingPaths.length > 0 || state.operationRequestId !== null) {
    container.querySelectorAll<HTMLButtonElement>("button").forEach((button) => { button.disabled = true; });
  }

  document.getElementById("cp-op-continue")?.addEventListener("click", () => {
    if (opType === "rebase" || opType === "cherry-pick") requestOperation(`${opType}-continue`);
  });
  document.getElementById("cp-op-skip")?.addEventListener("click", () => {
    requestOperation("rebase-skip");
  });
  document.getElementById("cp-op-complete")?.addEventListener("click", () => {
    requestOperation("complete-merge");
  });
  document.getElementById("cp-op-abort")?.addEventListener("click", () => {
    requestOperation(`${opType}-abort`);
  });
}

function buildCommitPanelDiffMessage(filePath: string, isStaged: boolean) {
  const hasStagedVersion = state.staged.some((file) => file.path === filePath);
  const unstagedFile = state.unstaged.find((file) => file.path === filePath);
  const stagedFile = state.staged.find((file) => file.path === filePath);

  if (isStaged) {
    return {
      type: "open-diff" as const,
      filePath,
      leftRef: stagedFile?.status === "added" ? "__empty__" : "HEAD",
      leftFilePath: stagedFile?.status === "renamed" ? stagedFile.oldPath : filePath,
      rightFilePath: filePath,
      rightRef: "__index__",
      // IntelliJ staging content titles: HEAD / Staged / Local.
      title: `${filePath} (${stagedFile?.status === "added" ? "New File" : "HEAD"} ↔ Staged)`,
    };
  }

  return {
    type: "open-diff" as const,
    filePath,
    leftFilePath:
      !hasStagedVersion && unstagedFile?.oldPath
        ? unstagedFile.oldPath || filePath
        : filePath,
    rightFilePath: filePath,
    leftRef:
      unstagedFile?.status === "untracked"
        ? "__empty__"
        : hasStagedVersion || unstagedFile?.status === "added"
          ? "__index__"
          : "HEAD",
    rightRef: unstagedFile?.status === "deleted" ? "__empty__" : "__working__",
    title: `${filePath} (${unstagedFile?.status === "untracked" ? "New File" : hasStagedVersion ? "Staged" : "HEAD"} ↔ Local)`,
  };
}

function showShelfContextMenu(e: MouseEvent, id: string): void {
  removeContextMenu();
  const items: MenuItem[] = [
    { kind: "group", label: "Apply" },
    {
      label: "Apply Shelf",
      icon: "↧",
      action: () => vscode.postMessage({ type: "apply-shelf", id }),
    },
    {
      label: "Unshelve",
      icon: "↥",
      action: () => vscode.postMessage({ type: "unshelve", id }),
    },
    { kind: "separator" },
    { kind: "group", label: "Manage" },
    {
      label: "Rename Shelf...",
      icon: "✎",
      action: () => vscode.postMessage({ type: "rename-shelf-dialog", id }),
    },
    {
      label: "Delete Shelf",
      icon: "✕",
      danger: true,
      action: () => vscode.postMessage({ type: "delete-shelf-dialog", id }),
    },
  ];
  showContextMenu(e.clientX, e.clientY, items, {
    caption: "Shelf",
    branch: id,
  });
}

function showStashContextMenu(e: MouseEvent, index: number): void {
  removeContextMenu();
  const stash = state.stashes.find((entry) => entry.index === index);
  const hash = stash?.hash;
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
    { kind: "group", label: "Manage" },
    {
      label: "Drop Stash",
      icon: "✕",
      danger: true,
      action: () => confirmStashDrop(index, hash),
    },
  ];
  showContextMenu(e.clientX, e.clientY, items, {
    caption: `stash@{${index}}`,
    branch: stash?.message || "Stash",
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
