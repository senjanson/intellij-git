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

// VcsConfiguration.MAX_STORED_MESSAGES: recent commit messages kept for
// "Commit Message History".
const MAX_STORED_MESSAGES = 25;
// Subject right margin used to shorten history and amend popup entries.
const SUBJECT_RIGHT_MARGIN = 72;
type RecentCommit = { hash: string; subject: string; date?: string; message?: string; author?: string };

let state = {
  workspaceRoot: null as string | null,
  repositoryGeneration: null as number | null,
  staged: [] as FileChange[],
  unstaged: [] as FileChange[],
  commitMessage: "",
  amend: false,
  amendTargetHash: "HEAD" as string,
  recentCommits: [] as RecentCommit[],
  // git config user.name <user.email>; an amended commit by this person
  // leaves the Author field empty (NonModalAmendCommitHandler.setAmendAuthor).
  currentUser: "",
  // Files of the commit being amended (IntelliJ EditedCommitNode).
  amendCommit: null as { hash: string; files: FileChange[] | null; error?: string } | null,
  messageHistory: [] as string[],
  historyIndex: -1,
  // New state fields
  noVerify: false,
  signCommit: false,
  // IntelliJ commit options: Author and Sign-off commit.
  author: "",
  signOff: false,
  // "Run Git hooks" is offered only when the repository has commit hooks.
  hasCommitHooks: false,
  // IntelliJ Git.Stage.ToggleCommitAll, enabled by default
  // (GitStageUiApplicationSettings.isCommitAllEnabled).
  commitAllEnabled: true,
  // Error of the last Commit attempt (GitStageCommitProgressPanel.buildErrorText);
  // cleared when the message or the staged set changes.
  commitCheckError: null as string | null,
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
  // View options: IntelliJ groups changes by directory by default
  // (ChangesTree.DEFAULT_GROUPING_KEYS).
  groupByDir: true,
  treeStateVersion: 2,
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
  // A selected Staged/Unstaged/directory node ("group:<id>" or "dir:<key>").
  selectedNodeKey: null as string | null,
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
if (!Array.isArray(state.messageHistory)) state.messageHistory = [];
state.messageHistory = state.messageHistory.slice(0, MAX_STORED_MESSAGES);
if (typeof state.commitAllEnabled !== "boolean") state.commitAllEnabled = true;
// Older drafts saved "Group By Directory" off before it became the default.
if (saved?.treeStateVersion !== 2) {
  state.groupByDir = true;
  state.treeStateVersion = 2;
}
// GPG signing follows commit.gpgSign (Git Log ▸ GPG Signing…), as in
// IntelliJ where it is a Git setting rather than a commit option.
state.signCommit = false;
state.workspaceRoot = null;
state.repositoryGeneration = null;
state.statusLoaded = false;
state.statusLoading = true;
state.statusError = null;
state.operationRequestId = null;
state.committing = false;
state.commitSlow = false;
state.pendingPaths = [];
state.commitCheckError = null;
state.amendCommit = null;
state.selectedNodeKey = null;

document.addEventListener("DOMContentLoaded", () => {
  render();
  setupFocusTracking();
  document.addEventListener("keydown", handleGlobalKeydown);
  vscode.postMessage({ type: "webview-ready" });
  vscode.postMessage({ type: "fetch-shelves" });
  vscode.postMessage({ type: "fetch-commit-message-template" });
  vscode.postMessage({ type: "fetch-stash-list" });
  vscode.postMessage({ type: "fetch-operation-state" });
  vscode.postMessage({ type: "fetch-changelists" });
  vscode.postMessage({ type: "fetch-commit-options-info" });
  if (state.amend) {
    requestRecentCommits();
    requestAmendCommitFiles();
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
      state.amendCommit = null;
      amendSession = null;
      state.hasCommitHooks = false;
      state.commitCheckError = null;
      state.operationState = { type: "none" };
      prefilledOperationMessage = null;
      state.selectedFile = null;
      state.selectedFileKeys = [];
      state.selectionAnchorKey = null;
      state.selectedNodeKey = null;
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
      vscode.postMessage({ type: "fetch-commit-options-info" });
      break;
    case "staged-files-updated": {
      // CommitProgressPanel clears its error when the inclusion changes.
      const stagedSignature = (files: FileChange[]) =>
        files.map((file) => `${file.status}:${file.path}`).sort().join("\n");
      if (stagedSignature(state.staged) !== stagedSignature(msg.staged)) {
        state.commitCheckError = null;
      }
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
    }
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
      // An answer to an older request may describe an older HEAD: it must not
      // change the list, the amend target or the message.
      if (msg.requestId !== undefined && msg.requestId < recentCommitsRequest) break;
      if (msg.failed) {
        if (amendSession) amendSession.pendingTarget = null;
        refreshAmendTargetPopup?.();
        updateAmendControls();
        updateCommitStatusRow();
        break;
      }
      state.recentCommits = msg.commits;
      if (typeof msg.currentUser === "string") state.currentUser = msg.currentUser;
      // A remembered target that can no longer be amended falls back to HEAD.
      if (state.amendTargetHash !== "HEAD" && !msg.commits.slice(1).some((c: { hash: string }) => c.hash === state.amendTargetHash)) {
        state.amendTargetHash = "HEAD";
        if (amendSession?.pendingTarget) amendSession.pendingTarget = "HEAD";
        if (state.amend && state.amendCommit?.hash !== "HEAD") requestAmendCommitFiles();
      }
      applyAmendDetails(msg.requestId);
      saveState();
      refreshAmendTargetPopup?.();
      updateAmendControls();
      updateCommitStatusRow();
      renderFileLists();
      break;
    case "amend-commit-loaded":
      if (!state.amend || state.amendCommit?.hash !== msg.hash) break;
      state.amendCommit = { hash: msg.hash, files: msg.files, error: msg.error };
      renderFileLists();
      break;
    case "conflict-context-loaded":
      conflictContext = { context: msg.context, statuses: msg.statuses };
      refreshConflictsDialog?.();
      break;
    case "show-conflicts-dialog":
      // Git.ResolveConflicts from the editor or command palette.
      selectToolWindowTab(null);
      showConflictsDialog();
      break;
    case "commit-options-info":
      state.hasCommitHooks = !!msg.hasCommitHooks;
      if (typeof msg.currentUser === "string") state.currentUser = msg.currentUser;
      // Hidden "Run Git hooks" cannot skip anything (GitSkipHooksConfigurationPanel).
      if (!state.hasCommitHooks) state.noVerify = false;
      break;
    case "commit-success":
      if (msg.generation !== undefined && msg.generation !== state.repositoryGeneration) {
        // A commit from a repository the panel already switched away from.
        // Only clear the draft if it is still exactly the committed message.
        const orphanIndex = orphanedCommits.findIndex((commit) => commit.generation === msg.generation);
        if (orphanIndex < 0) break;
        const [orphan] = orphanedCommits.splice(orphanIndex, 1);
        if (orphan.message) addToMessageHistory(orphan.message);
        if (state.commitMessage === orphan.message) state.commitMessage = "";
        saveState();
        render();
        break;
      }
      if (!msg.preserveDraft) {
        const submitted = submittedCommit;
        const committedMessage = submitted?.message ?? state.commitMessage;
        if (committedMessage) addToMessageHistory(committedMessage);
        // Hooks can run for a long time. Preserve any new draft typed meanwhile.
        if (state.commitMessage === committedMessage) state.commitMessage = "";
        if (!submitted || (state.amend === submitted.amend && state.amendTargetHash === submitted.targetHash)) {
          state.amend = false;
          state.amendTargetHash = "HEAD";
          state.recentCommits = [];
          state.amendCommit = null;
          amendSession = null;
        }
        // GitStageCommitStateCleaner: the author applies to one commit only,
        // and the commit checks ("Run Git hooks") start checked again.
        state.author = "";
        state.noVerify = false;
        state.commitCheckError = null;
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
  // Commit tool window: Commit / Shelf / Stash content tabs; Shelf and Stash
  // only appear while they have entries (ChangesViewContentManager).
  root.innerHTML = `
    <div class="commit-toolwindow">
      <div class="toolwindow-tabs" id="toolwindow-tabs" role="tablist" aria-label="Commit tool window" hidden>
        <button class="toolwindow-tab" id="tab-commit" role="tab" aria-controls="commit-tab-panel">Commit</button>
        <button class="toolwindow-tab" id="tab-shelf" role="tab" aria-controls="shelf-area">Shelf</button>
        <button class="toolwindow-tab" id="tab-stash" role="tab" aria-controls="stash-area">Stash</button>
      </div>
      <div class="commit-panel" id="commit-tab-panel" role="tabpanel" aria-labelledby="tab-commit">
        <div id="operation-banner" role="status" aria-live="polite"></div>
        <div class="changes-toolbar" id="changes-toolbar" role="toolbar" aria-label="Local changes actions">
          <button class="icon-btn" id="btn-toolbar-diff" title="Show Diff (${shortcutText("diff")})"><span class="codicon codicon-diff"></span></button>
          <button class="icon-btn" id="btn-toolbar-refresh" title="Refresh"><span class="codicon codicon-refresh"></span></button>
          <button class="icon-btn" id="btn-toolbar-stage-all" title="Stage All Tracked"><span class="codicon codicon-add"></span></button>
          <button class="icon-btn" id="btn-toolbar-stash" title="Stash Silently"><span class="codicon codicon-git-stash"></span></button>
          <button class="icon-btn" id="btn-toolbar-view-options" title="View Options" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-group-by-ref-type"></span></button>
          <button class="icon-btn" id="btn-toolbar-expand-all" title="Expand All"><span class="codicon codicon-expand-all"></span></button>
          <button class="icon-btn" id="btn-toolbar-collapse-all" title="Collapse All"><span class="codicon codicon-collapse-all"></span></button>
        </div>
        <div class="tree-progress-stripe" id="tree-progress-stripe" hidden></div>
        <div class="file-lists" id="file-lists" role="tree" aria-label="Local changes" aria-multiselectable="true"></div>
        <div id="hunk-diff-panel"></div>
        <div class="commit-splitter" id="commit-splitter" role="separator" aria-orientation="horizontal" aria-label="Resize commit message area" tabindex="0" title="Resize commit message area"></div>
        <div class="commit-area">
          <div class="commit-status-row" id="commit-status-row">
            <div class="commit-status-left">
              <label class="commit-amend-toggle" title="Amend Commit (${shortcutText("amend")})">
                <input type="checkbox" id="commit-amend-checkbox" ${state.amend ? "checked" : ""}>
                <span>Amend</span>
              </label>
              <button class="commit-amend-link" id="btn-amend-target" type="button" aria-haspopup="menu" aria-expanded="false" title="Choose the commit to amend"><span class="commit-amend-link-text" id="amend-target-text"></span><span class="codicon codicon-chevron-down"></span></button>
              <button class="icon-btn compact-icon-btn" id="btn-message-history" title="Commit Message History${shortcutText("history") ? ` (${shortcutText("history")})` : ""}" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-history"></span></button>
            </div>
            <span class="commit-legend" id="commit-legend"></span>
          </div>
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
          <div class="commit-validation-row" id="commit-validation-row" role="status" aria-live="polite"></div>
          <div class="commit-author-row" id="commit-author-row" hidden></div>
          <div class="commit-action-row">
            <button class="btn btn-primary commit-main-button" id="btn-commit" title="${shortcutText("commit")}">${escapeHtml(commitActionName())}</button>
            <button class="btn btn-secondary commit-push-button" id="btn-commit-push" title="${shortcutText("commitAndPush")}">${escapeHtml(commitAndPushActionName())}</button>
            <span class="commit-action-spacer"></span>
            <button class="icon-btn commit-options-button" id="btn-commit-options" title="Show Commit Options" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-settings-gear"></span></button>
          </div>
        </div>
      </div>
      <div class="saved-work-panel" id="shelf-area" role="tabpanel" aria-labelledby="tab-shelf" hidden></div>
      <div class="saved-work-panel" id="stash-area" role="tabpanel" aria-labelledby="tab-stash" hidden></div>
    </div>
  `;

  renderFileLists();
  renderHunkDiffPanel();
  renderSavedWorkArea();
  renderOperationBanner();
  applyCommitPanelHeight();
  updateAmendControls();
  updateCommitStatusRow();
  setupEventHandlers();
}

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || "");

type ShortcutId = "diff" | "stage" | "unstage" | "jumpToSource" | "delete" | "history" | "amend" | "commit" | "commitAndPush";

/**
 * IntelliJ default keymaps ($default / Mac OS X 10.5+). Shortcuts the host
 * editor already owns are left unbound: Ctrl+M on Windows/Linux toggles VS
 * Code's Tab focus mode.
 */
function shortcutText(id: ShortcutId): string {
  const mac: Record<ShortcutId, string> = {
    diff: "⌘D", stage: "⌥⌘A", unstage: "⌥⌘Z", jumpToSource: "⌘↓", delete: "⌫",
    history: "⌃M", amend: "⌃⌥M", commit: "⌘⏎", commitAndPush: "⌥⌘K",
  };
  const other: Record<ShortcutId, string> = {
    diff: "Ctrl+D", stage: "Ctrl+Alt+A", unstage: "Ctrl+Alt+Z", jumpToSource: "F4", delete: "Delete",
    history: "", amend: "Alt+M", commit: "Ctrl+Enter", commitAndPush: "Ctrl+Alt+K",
  };
  return (IS_MAC ? mac : other)[id];
}

function matchesShortcut(event: KeyboardEvent, id: ShortcutId): boolean {
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  const primary = IS_MAC ? event.metaKey : event.ctrlKey;
  const code = event.code;
  switch (id) {
    case "diff":
      return primary && !event.altKey && !event.shiftKey && key === "d";
    case "stage":
      return primary && event.altKey && !event.shiftKey && (code === "KeyA" || key === "a");
    case "unstage":
      return primary && event.altKey && !event.shiftKey && (code === "KeyZ" || key === "z");
    case "jumpToSource":
      return IS_MAC
        ? event.metaKey && !event.altKey && !event.shiftKey && key === "ArrowDown"
        : key === "F4" && !event.ctrlKey && !event.altKey && !event.shiftKey;
    case "delete":
      // $Delete: Delete, plus ⌫ and ⌘⌫ on macOS.
      if (event.altKey || event.shiftKey || event.ctrlKey) return false;
      if (key === "Delete") return !event.metaKey;
      return IS_MAC && key === "Backspace";
    case "history":
      return IS_MAC && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && (code === "KeyM" || key === "m");
    case "amend":
      return IS_MAC
        ? event.ctrlKey && event.altKey && !event.metaKey && !event.shiftKey && code === "KeyM"
        : event.altKey && !event.ctrlKey && !event.shiftKey && (code === "KeyM" || key === "m");
    case "commit":
      // CommitActionsPanel.DEFAULT_COMMIT_ACTION_SHORTCUT: Ctrl+Enter, plus ⌘⏎ on macOS.
      return key === "Enter" && !event.altKey && !event.shiftKey && (event.ctrlKey || (IS_MAC && event.metaKey));
    case "commitAndPush":
      return primary && event.altKey && !event.shiftKey && (code === "KeyK" || key === "k");
  }
}

function commitActionName(): string {
  if (state.amend) return "Amend Commit";
  return isCommitAllActive() ? "Commit All" : "Commit";
}

function commitAndPushActionName(): string {
  return state.amend ? "Amend Commit and Push…" : "Commit and Push…";
}

/** GitStageCommitPanel.InclusionState.isCommitAll: nothing staged, tracked changes exist. */
function isCommitAllActive(): boolean {
  return state.commitAllEnabled && !state.amend && !isMergeCommitPending() &&
    !state.staged.some((file) => file.status !== "conflicted") &&
    state.unstaged.some(isTrackedUnstagedChange);
}

/** NonModalCommitWorkflowHandler.isReady: Commit stays enabled unless busy. */
function isCommitReady(): boolean {
  return state.statusLoaded && !state.statusLoading && !state.committing &&
    state.operationRequestId === null && state.pendingPaths.length === 0 && !isAmendLoading();
}

function addToMessageHistory(message: string): void {
  if (!message.trim()) return;
  state.messageHistory = [message, ...state.messageHistory.filter((entry) => entry !== message)]
    .slice(0, MAX_STORED_MESSAGES);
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

type StagingFile = FileChange & { __staged: boolean; __stageable?: boolean };
type TreeEntry = { path: string; staged: boolean };

// Status files under every Staged / Unstaged / directory node of the last
// render, by node key. Selecting such a node makes actions apply to all of
// them (IntelliJ VcsTreeModelData.selected includes the children).
let treeNodeFiles = new Map<string, TreeEntry[]>();
// Every directory node key of the last render, including collapsed ones.
let treeDirectoryKeys: string[] = [];
// Above this many files the Untracked / Ignored node lists nothing
// (ChangesBrowserSpecificNode.isManyFiles, vcs.unversioned.files.max.intree).
const MANY_FILES_THRESHOLD = 1000;
// Tree.leftChildIndent + Tree.rightChildIndent.
const TREE_INDENT = 18;

interface DirTreeNode<T> {
  name: string;
  path: string;
  dirs: Map<string, DirTreeNode<T>>;
  items: T[];
}

function parentPathOf(filePath: string): string {
  const trimmed = filePath.replace(/\/$/, "");
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(0, slash) : "";
}

function baseNameOf(filePath: string): string {
  const trimmed = filePath.replace(/\/$/, "");
  return trimmed.split("/").pop() || trimmed;
}

/** DirectoryChangesGroupingPolicy: one node per directory of the changed files. */
function buildDirTree<T extends { path: string }>(items: T[]): DirTreeNode<T> {
  const root: DirTreeNode<T> = { name: "", path: "", dirs: new Map(), items: [] };
  for (const item of items) {
    const parent = parentPathOf(item.path);
    let node = root;
    for (const part of parent ? parent.split("/") : []) {
      let child = node.dirs.get(part);
      if (!child) {
        child = { name: part, path: node.path ? `${node.path}/${part}` : part, dirs: new Map(), items: [] };
        node.dirs.set(part, child);
      }
      node = child;
    }
    node.items.push(item);
  }
  return root;
}

function dirTreeItems<T>(node: DirTreeNode<T>): T[] {
  return [...node.items, ...[...node.dirs.values()].flatMap((child) => dirTreeItems(child))];
}

/**
 * TreeModelBuilder.collapseDirectories: a directory whose only child is
 * another directory is shown as one "a/b" node.
 */
function compactDirectory<T>(node: DirTreeNode<T>): { node: DirTreeNode<T>; label: string } {
  let target = node;
  let label = node.name;
  while (target.items.length === 0 && target.dirs.size === 1) {
    const [only] = [...target.dirs.values()];
    label += `/${only.name}`;
    target = only;
  }
  return { node: target, label };
}

/** VcsBundle changes.nodetitle.changecount and its directory variants. */
function formatNodeCount(files: number, directories = 0): string {
  const number = (value: number) => value.toLocaleString("en-US");
  const fileText = (value: number) => (value === 1 ? "1 file" : `${number(value)} files`);
  const directoryText = (value: number) => (value === 1 ? "1 directory" : `${number(value)} directories`);
  if (files === 0 && directories === 0) return "";
  if (directories === 0) return fileText(files);
  if (files === 0) return directoryText(directories);
  return `${directoryText(directories)} and ${fileText(files)}`;
}

function treeRowStyle(depth: number): string {
  return `padding-left:${6 + (depth - 1) * TREE_INDENT}px`;
}

function treeExpander(expandable: boolean, collapsed: boolean): string {
  return expandable
    ? `<span class="codicon ${collapsed ? "codicon-chevron-right" : "codicon-chevron-down"} tree-expander"></span>`
    : '<span class="tree-indent-spacer"></span>';
}

function toTreeEntry(file: StagingFile): TreeEntry {
  return { path: file.path, staged: file.__staged };
}

function renderFileLists(): void {
  const container = document.getElementById("file-lists");
  if (!container) return;
  const focused = document.activeElement as HTMLElement | null;
  const focusedRow = focused && container.contains(focused)
    ? focused.closest<HTMLElement>('[role="treeitem"]')
    : null;
  const focusedKey = focusedRow ? { ...focusedRow.dataset } : null;
  updateTreeProgress();

  if (state.statusLoading && !state.statusLoaded) {
    treeNodeFiles = new Map();
    treeDirectoryKeys = [];
    // GitStagePanel: "Loading changes…" while the first status is read.
    container.innerHTML = `
      <div class="stage-empty-state stage-loading-state" role="status">
        <span>Loading changes…</span>
      </div>
    `;
    updateChangesToolbarState();
    return;
  }

  if (state.statusError && !state.statusLoaded) {
    treeNodeFiles = new Map();
    treeDirectoryKeys = [];
    container.innerHTML = `
      <div class="stage-error-state" role="alert">
        <span class="codicon codicon-error"></span>
        <span class="stage-state-message">${escapeHtml(state.statusError)}</span>
        <button class="stage-state-action" id="btn-status-retry" type="button">Retry</button>
      </div>
    `;
    updateChangesToolbarState();
    return;
  }

  const byPath = (a: FileChange, b: FileChange) => a.path.localeCompare(b.path);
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
    .map((file) => ({ ...file, __staged: true, __stageable: true }));
  const unstagedTracked: StagingFile[] = state.unstaged
    .filter((file) => file.status !== "untracked" && file.status !== "conflicted")
    .map((file) => ({ ...file, __staged: false, __stageable: true }));
  const untracked: StagingFile[] = state.unstaged
    .filter((file) => file.status === "untracked")
    .map((file) => ({ ...file, __staged: false, __stageable: true }));
  // GitStageTree.createUntrackedNode: untracked files are listed under
  // Unstaged unless there are too many of them.
  const manyUntracked = untracked.length > MANY_FILES_THRESHOLD;
  const unstaged = (manyUntracked ? unstagedTracked : [...unstagedTracked, ...untracked]).sort(byPath);

  treeNodeFiles = new Map();
  treeDirectoryKeys = [];

  const renderStatusChildren = (files: StagingFile[], groupId: string, depth: number): string => {
    if (!state.groupByDir) {
      return files
        .map((file) => renderFileItem(file, file.__staged, {
          stageable: file.__stageable !== false, depth, showParentPath: true,
        }))
        .join("");
    }
    return renderStatusDirectory(buildDirTree(files), groupId, depth);
  };

  const renderStatusDirectory = (node: DirTreeNode<StagingFile>, groupId: string, depth: number): string => {
    const directories = [...node.dirs.values()]
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((child) => {
        const { node: directory, label } = compactDirectory(child);
        const key = `${groupId}:${directory.path}`;
        const nodeKey = `dir:${key}`;
        const files = dirTreeItems(directory);
        treeDirectoryKeys.push(key);
        treeNodeFiles.set(nodeKey, files.map(toTreeEntry));
        const collapsed = !!state.directoryCollapsed[key];
        const selected = state.selectedNodeKey === nodeKey;
        const stagePaths = files.filter((file) => file.__stageable !== false).map((file) => file.path);
        return `
          <div class="dir-group">
            <div class="dir-group-header tree-node-row${selected ? " selected" : ""}" data-directory-key="${escapeHtml(key)}" data-node-key="${escapeHtml(nodeKey)}" role="treeitem" aria-level="${depth}" aria-expanded="${!collapsed}" aria-selected="${selected}" tabindex="-1" style="${treeRowStyle(depth)}">
              ${treeExpander(true, collapsed)}
              <span class="codicon codicon-folder tree-node-icon"></span>
              <span class="dir-group-name" title="${escapeHtml(directory.path)}">${escapeHtml(label)}</span>
              <span class="stage-root-count">${formatNodeCount(files.length)}</span>
              ${stagePaths.length > 0 ? renderStageOpButton(groupId, stagePaths, `files in ${directory.path}`) : ""}
            </div>
            ${collapsed ? "" : `<div class="dir-group-files" role="group">${renderStatusDirectory(directory, groupId, depth + 1)}</div>`}
          </div>
        `;
      })
      .join("");
    const files = [...node.items]
      .sort((left, right) => baseNameOf(left.path).localeCompare(baseNameOf(right.path)))
      .map((file) => renderFileItem(file, file.__staged, {
        stageable: file.__stageable !== false, depth, showParentPath: false,
      }))
      .join("");
    return directories + files;
  };

  const renderKindNode = (options: {
    id: string;
    name: string;
    files: StagingFile[];
    stageable?: boolean;
    showEmpty?: boolean;
    resolve?: boolean;
    listFiles?: boolean;
  }): string => {
    if (options.files.length === 0 && !options.showEmpty) return "";
    const nodeKey = `group:${options.id}`;
    treeNodeFiles.set(nodeKey, options.files.map(toTreeEntry));
    const collapsed = !!state.changelistCollapsed[options.id];
    const expandable = options.files.length > 0 && options.listFiles !== false;
    const selected = state.selectedNodeKey === nodeKey;
    const dropTarget = options.id === "__staged__"
      ? "stage"
      : options.id === "__unstaged__" || options.id === "__untracked__" ? "unstage" : "";
    const count = formatNodeCount(options.files.length);
    const stagePaths = options.stageable === false ? [] : options.files.map((file) => file.path);
    return `
      <div class="stage-root-group"${dropTarget ? ` data-stage-target="${dropTarget}"` : ""}>
        <div class="stage-root-header tree-node-row${selected ? " selected" : ""}" data-group-id="${options.id}" data-node-key="${nodeKey}" role="treeitem" aria-level="1"${expandable ? ` aria-expanded="${!collapsed}"` : ""} aria-selected="${selected}" tabindex="-1" style="${treeRowStyle(1)}">
          ${treeExpander(expandable, collapsed)}
          <span class="stage-root-name">${escapeHtml(options.name)}</span>
          ${options.resolve ? '<button class="stage-root-link" id="btn-resolve-conflicts" type="button">Resolve</button>' : ""}
          ${count ? `<span class="stage-root-count">${count}</span>` : ""}
          ${stagePaths.length > 0 ? renderStageOpButton(options.id, stagePaths, `all files in ${options.name}`) : ""}
        </div>
        ${!expandable || collapsed ? "" : `<div class="file-list stage-file-list" role="group">${renderStatusChildren(options.files, options.id, 2)}</div>`}
      </div>
    `;
  };

  const hasAnyChanges = conflicts.length + staged.length + unstaged.length + untracked.length > 0;
  const roots = [
    renderKindNode({ id: "__conflicted__", name: "Unmerged", files: conflicts, stageable: false, resolve: true }),
    renderKindNode({ id: "__staged__", name: "Staged", files: staged, showEmpty: hasAnyChanges }),
    renderKindNode({ id: "__unstaged__", name: "Unstaged", files: unstaged, showEmpty: hasAnyChanges }),
    manyUntracked
      ? renderKindNode({ id: "__untracked__", name: "Untracked", files: untracked, listFiles: false })
      : "",
    renderIgnoredNode(),
    renderAmendNode(),
  ];

  const rootsHtml = roots.filter(Boolean).join("");
  // GitStagePanel.setDefaultEmptyText (stage.default.status).
  container.innerHTML = rootsHtml || `
    <div class="stage-empty-state">
      <span>Nothing to commit, working tree is clean</span>
    </div>
  `;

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

  // One roving tab stop: the selected node, the primary file, or the first row.
  const treeRows = getVisibleTreeRows(container);
  const current = treeRows.find((row) =>
    (state.selectedNodeKey !== null && row.dataset.nodeKey === state.selectedNodeKey) ||
    (state.selectedNodeKey === null && state.selectedFile !== null && row.classList.contains("file-item") &&
      row.dataset.path === state.selectedFile.path && row.dataset.staged === String(state.selectedFile.staged)),
  ) ?? treeRows[0];
  if (current) current.tabIndex = 0;

  if (focusedKey) {
    const replacement = treeRows.find((item) =>
      focusedKey.path && item.classList.contains("file-item")
        ? item.dataset.path === focusedKey.path && (
          item.dataset.staged === focusedKey.staged ||
          (state.selectedFile?.path === focusedKey.path && item.dataset.staged === String(state.selectedFile.staged))
        )
        : !!focusedKey.nodeKey && item.dataset.nodeKey === focusedKey.nodeKey,
    );
    replacement?.focus({ preventScroll: true });
  }
  updateChangesToolbarState();
}

/** GitStageTree.MyIgnoredNode, shown with "Show ▸ Ignored Files". */
function renderIgnoredNode(): string {
  if (!state.showIgnored) return "";
  const files = state.ignoredFiles;
  if (!state.ignoredLoading && !state.ignoredError && files.length === 0) return "";
  const collapsed = !!state.changelistCollapsed.__ignored__;
  const directoryCount = files.filter((file) => file.endsWith("/")).length;
  const count = formatNodeCount(files.length - directoryCount, directoryCount);
  const listed = files.length <= MANY_FILES_THRESHOLD;
  const nodeKey = "group:__ignored__";
  const selected = state.selectedNodeKey === nodeKey;
  const items = [...files].sort((left, right) => left.localeCompare(right)).map((path) => ({ path }));
  const renderIgnoredDirectory = (node: DirTreeNode<{ path: string }>, depth: number): string => {
    const directories = [...node.dirs.values()]
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((child) => {
        const { node: directory, label } = compactDirectory(child);
        const key = `__ignored__:${directory.path}`;
        const childKey = `dir:${key}`;
        treeDirectoryKeys.push(key);
        const childItems = dirTreeItems(directory);
        const childDirectories = childItems.filter((item) => item.path.endsWith("/")).length;
        const childCollapsed = !!state.directoryCollapsed[key];
        const childSelected = state.selectedNodeKey === childKey;
        return `
          <div class="dir-group">
            <div class="dir-group-header tree-node-row${childSelected ? " selected" : ""}" data-directory-key="${escapeHtml(key)}" data-node-key="${escapeHtml(childKey)}" role="treeitem" aria-level="${depth}" aria-expanded="${!childCollapsed}" aria-selected="${childSelected}" tabindex="-1" style="${treeRowStyle(depth)}">
              ${treeExpander(true, childCollapsed)}
              <span class="codicon codicon-folder tree-node-icon"></span>
              <span class="dir-group-name" title="${escapeHtml(directory.path)}">${escapeHtml(label)}</span>
              <span class="stage-root-count">${formatNodeCount(childItems.length - childDirectories, childDirectories)}</span>
            </div>
            ${childCollapsed ? "" : `<div class="dir-group-files" role="group">${renderIgnoredDirectory(directory, depth + 1)}</div>`}
          </div>
        `;
      })
      .join("");
    const leaves = [...node.items]
      .sort((left, right) => baseNameOf(left.path).localeCompare(baseNameOf(right.path)))
      .map((item) => renderIgnoredFileItem(item.path, depth, false))
      .join("");
    return directories + leaves;
  };
  const children = !listed
    ? ""
    : state.groupByDir
      ? renderIgnoredDirectory(buildDirTree(items), 2)
      : items.map((item) => renderIgnoredFileItem(item.path, 2, true)).join("");
  const expandable = state.ignoredLoading || !!state.ignoredError || (listed && files.length > 0);
  return `
    <div class="stage-root-group ignored-root-group">
      <div class="stage-root-header tree-node-row${selected ? " selected" : ""}" data-group-id="__ignored__" data-node-key="${nodeKey}" role="treeitem" aria-level="1"${expandable ? ` aria-expanded="${!collapsed}"` : ""} aria-selected="${selected}" tabindex="-1" style="${treeRowStyle(1)}">
        ${treeExpander(expandable, collapsed)}
        <span class="stage-root-name">Ignored</span>
        ${count ? `<span class="stage-root-count">${count}</span>` : ""}
      </div>
      ${collapsed || !expandable ? "" : `
        <div class="file-list stage-file-list ignored-file-list" role="group">
          ${state.ignoredLoading ? `<div class="stage-loading-state tree-message-row" role="status" style="${treeRowStyle(2)}">Loading…</div>` : ""}
          ${state.ignoredError ? `<div class="stage-error-state" role="alert"><span class="stage-state-message">${escapeHtml(state.ignoredError)}</span><button class="stage-state-action" id="btn-ignored-retry" type="button">Retry</button></div>` : ""}
          ${children}
        </div>
      `}
    </div>
  `;
}

/** The commit being amended (IntelliJ EditedCommitNode / EditedCommitLoadingNode). */
function renderAmendNode(): string {
  if (!state.amend || !state.amendCommit || state.amendCommit.error) return "";
  const target = amendTargetCommit();
  const files = state.amendCommit.files;
  if (!target || !files) {
    return `
      <div class="stage-root-group amend-root-group">
        <div class="stage-root-header tree-node-row amend-loading-row" data-node-key="amend-loading" role="treeitem" aria-level="1" aria-selected="false" tabindex="-1" style="${treeRowStyle(1)}">
          <span class="tree-indent-spacer"></span>
          <span class="amend-loading-text">Loading amended commit…</span>
        </div>
      </div>
    `;
  }
  const nodeKey = "group:__amend__";
  const collapsed = !!state.changelistCollapsed.__amend__;
  const selected = state.selectedNodeKey === nodeKey;
  const expandable = files.length > 0;
  const renderAmendFiles = (node: DirTreeNode<FileChange>, depth: number): string => {
    const directories = [...node.dirs.values()]
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((child) => {
        const { node: directory, label } = compactDirectory(child);
        const key = `__amend__:${directory.path}`;
        const childKey = `dir:${key}`;
        treeDirectoryKeys.push(key);
        const childCollapsed = !!state.directoryCollapsed[key];
        const childSelected = state.selectedNodeKey === childKey;
        return `
          <div class="dir-group">
            <div class="dir-group-header tree-node-row${childSelected ? " selected" : ""}" data-directory-key="${escapeHtml(key)}" data-node-key="${escapeHtml(childKey)}" role="treeitem" aria-level="${depth}" aria-expanded="${!childCollapsed}" aria-selected="${childSelected}" tabindex="-1" style="${treeRowStyle(depth)}">
              ${treeExpander(true, childCollapsed)}
              <span class="codicon codicon-folder tree-node-icon"></span>
              <span class="dir-group-name" title="${escapeHtml(directory.path)}">${escapeHtml(label)}</span>
              <span class="stage-root-count">${formatNodeCount(dirTreeItems(directory).length)}</span>
            </div>
            ${childCollapsed ? "" : `<div class="dir-group-files" role="group">${renderAmendFiles(directory, depth + 1)}</div>`}
          </div>
        `;
      })
      .join("");
    const leaves = [...node.items]
      .sort((left, right) => baseNameOf(left.path).localeCompare(baseNameOf(right.path)))
      .map((file) => renderAmendFileItem(file, depth, false))
      .join("");
    return directories + leaves;
  };
  const children = state.groupByDir
    ? renderAmendFiles(buildDirTree(files), 2)
    : [...files].sort((left, right) => left.path.localeCompare(right.path))
      .map((file) => renderAmendFileItem(file, 2, true)).join("");
  return `
    <div class="stage-root-group amend-root-group">
      <div class="stage-root-header tree-node-row${selected ? " selected" : ""}" data-group-id="__amend__" data-node-key="${nodeKey}" role="treeitem" aria-level="1"${expandable ? ` aria-expanded="${!collapsed}"` : ""} aria-selected="${selected}" tabindex="-1" style="${treeRowStyle(1)}" title="${escapeHtml(target.hash)}">
        ${treeExpander(expandable, collapsed)}
        <span class="codicon codicon-git-commit tree-node-icon"></span>
        <span class="amend-node-subject">${escapeHtml(target.subject)}</span>
        ${files.length ? `<span class="stage-root-count">${formatNodeCount(files.length)}</span>` : ""}
      </div>
      ${collapsed || !expandable ? "" : `<div class="file-list stage-file-list" role="group">${children}</div>`}
    </div>
  `;
}

function renderAmendFileItem(file: FileChange, depth: number, showParentPath: boolean): string {
  const fileName = baseNameOf(file.path);
  const parentPath = parentPathOf(file.path);
  const nodeKey = `amend:${file.path}`;
  const selected = state.selectedNodeKey === nodeKey;
  return `
    <div class="amend-file-item tree-node-row status-${file.status}${selected ? " selected" : ""}" data-node-key="${escapeHtml(nodeKey)}" data-amend-path="${escapeHtml(file.path)}" data-amend-status="${escapeHtml(file.status)}"${file.oldPath ? ` data-amend-old-path="${escapeHtml(file.oldPath)}"` : ""} role="treeitem" aria-level="${depth}" aria-selected="${selected}" tabindex="-1" style="${treeRowStyle(depth)}">
      <span class="tree-indent-spacer"></span>
      <span class="file-type-icon">${getCommitFileIcon(fileName)}</span>
      <span class="file-path" title="${escapeHtml(file.path)}">
        <span class="file-basename">${escapeHtml(fileName)}</span>
        ${renderOriginText(file)}
        ${showParentPath && parentPath ? `<span class="file-dir">${escapeHtml(parentPath)}</span>` : ""}
      </span>
    </div>
  `;
}

function getVisibleFileRows(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(".file-item")].filter(
    (row) => !row.closest("[hidden]"),
  );
}

function getVisibleTreeRows(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')].filter(
    (row) => !row.closest("[hidden]"),
  );
}

function renderIgnoredFileItem(filePath: string, depth = 2, showParentPath = true): string {
  // Wholly ignored directories arrive once, with a trailing "/".
  const isDirectory = filePath.endsWith("/");
  const fileName = baseNameOf(filePath);
  const parentPath = parentPathOf(filePath);
  const icon = isDirectory ? '<span class="codicon codicon-folder"></span>' : getCommitFileIcon(fileName);
  const nodeKey = `ignored:${filePath}`;
  const selected = state.selectedNodeKey === nodeKey;
  return `
    <div class="ignored-file-item tree-node-row${selected ? " selected" : ""}" data-path="${escapeHtml(filePath)}" data-node-key="${escapeHtml(nodeKey)}" role="treeitem" aria-level="${depth}" aria-selected="${selected}" tabindex="-1" style="${treeRowStyle(depth)}">
      <span class="tree-indent-spacer"></span>
      <span class="file-type-icon">${icon}</span>
      <span class="file-path" title="${escapeHtml(filePath)}">
        <span class="file-basename">${escapeHtml(fileName)}</span>
        ${showParentPath && parentPath ? `<span class="file-dir">${escapeHtml(parentPath)}</span>` : ""}
      </span>
    </div>
  `;
}

function updateTreeProgress(): void {
  // GitStagePanel ProgressStripe while the status is being (re)read.
  const stripe = document.getElementById("tree-progress-stripe");
  if (stripe) stripe.hidden = !(state.statusLoading || state.pendingPaths.length > 0);
}

/** Selects a Staged / Unstaged / directory / ignored / amended-commit row. */
function selectNodeRow(container: HTMLElement, row: HTMLElement, focus = true): void {
  const key = row.dataset.nodeKey;
  if (!key) return;
  state.selectedNodeKey = key;
  state.selectedFileKeys = [];
  state.selectionAnchorKey = null;
  state.selectedFile = null;
  container.querySelectorAll<HTMLElement>('[role="treeitem"]').forEach((candidate) => {
    const selected = candidate === row;
    candidate.classList.toggle("selected", selected);
    candidate.setAttribute("aria-selected", String(selected));
    candidate.tabIndex = selected ? 0 : -1;
  });
  if (focus) {
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: "nearest" });
  }
  saveState();
  updateChangesToolbarState();
}

function toggleTreeNode(row: HTMLElement): void {
  if (!row.hasAttribute("aria-expanded")) return;
  const groupId = row.dataset.groupId;
  const directoryKey = row.dataset.directoryKey;
  if (groupId) {
    state.changelistCollapsed[groupId] = !state.changelistCollapsed[groupId];
  } else if (directoryKey) {
    state.directoryCollapsed[directoryKey] = !state.directoryCollapsed[directoryKey];
  } else {
    return;
  }
  if (document.activeElement !== row) row.focus({ preventScroll: true });
  saveState();
  renderFileLists();
}

/** The parent node row of a tree row (JTree Left arrow). */
function parentTreeRow(row: HTMLElement): HTMLElement | null {
  const ownGroup = row.matches(".stage-root-header, .dir-group-header") ? row.parentElement : null;
  const start = ownGroup ? ownGroup.parentElement : row.parentElement;
  const group = start?.closest<HTMLElement>(".dir-group, .stage-root-group");
  return group?.querySelector<HTMLElement>(":scope > .dir-group-header, :scope > .stage-root-header") ?? null;
}

function focusTreeRow(container: HTMLElement, row: HTMLElement, range = false): void {
  const filePath = row.dataset.path;
  if (row.classList.contains("file-item") && filePath) {
    selectFileRow(container, row, filePath, row.dataset.staged === "true", true, { range });
  } else {
    selectNodeRow(container, row);
  }
}

/** Status files the tree selection stands for (a node means everything under it). */
function currentTreeEntries(): TreeEntry[] {
  if (state.selectedNodeKey) return treeNodeFiles.get(state.selectedNodeKey) ?? [];
  return state.selectedFileKeys
    .map(parseFileSelectionKey)
    .filter((entry): entry is TreeEntry => entry !== null);
}

/** IntelliJ NodeKind of every entry; each action applies to the nodes it matches. */
function classifyTreeEntries(entries: TreeEntry[]): {
  conflicted: string[]; staged: string[]; unstaged: string[]; untracked: string[];
} {
  const byKind = {
    conflicted: new Set<string>(),
    staged: new Set<string>(),
    unstaged: new Set<string>(),
    untracked: new Set<string>(),
  };
  for (const entry of entries) {
    const file = (entry.staged ? state.staged : state.unstaged).find(
      (candidate) => candidate.path === entry.path,
    );
    if (!file) continue;
    if (file.status === "conflicted") byKind.conflicted.add(file.path);
    else if (entry.staged) byKind.staged.add(file.path);
    else if (file.status === "untracked") byKind.untracked.add(file.path);
    else byKind.unstaged.add(file.path);
  }
  return {
    conflicted: [...byKind.conflicted],
    staged: [...byKind.staged],
    unstaged: [...byKind.unstaged],
    untracked: [...byKind.untracked],
  };
}

/** Double-click / Enter: Merge for a conflict (performMergeAction), otherwise the diff. */
function activateFileRow(filePath: string, isStaged: boolean): void {
  const conflicted = [...state.staged, ...state.unstaged].some(
    (file) => file.path === filePath && file.status === "conflicted",
  );
  if (conflicted) {
    vscode.postMessage({ type: "merge-conflict", path: filePath });
    return;
  }
  vscode.postMessage(buildCommitPanelDiffMessage(filePath, isStaged));
}

function openAmendFileDiff(row: HTMLElement): void {
  const filePath = row.dataset.amendPath;
  const hash = state.amendCommit?.hash;
  if (!filePath || !hash) return;
  const status = row.dataset.amendStatus;
  vscode.postMessage({
    type: "open-diff",
    filePath,
    leftFilePath: row.dataset.amendOldPath || filePath,
    rightFilePath: filePath,
    leftRef: status === "added" ? "__empty__" : `${hash}^`,
    rightRef: status === "deleted" ? "__empty__" : hash,
    title: `${filePath} (${hash === "HEAD" ? "HEAD" : hash.slice(0, 8)})`,
  });
}

function stageTreeSelection(): void {
  const { unstaged, untracked } = classifyTreeEntries(currentTreeEntries());
  if (unstaged.length + untracked.length > 0) requestStaging([...unstaged, ...untracked], true);
}

/** ChangesView.Revert shortcut: GitIndexActionPromoter prefers Unstage, then Rollback. */
function unstageOrRollbackTreeSelection(): void {
  const { staged, unstaged } = classifyTreeEntries(currentTreeEntries());
  if (staged.length > 0) {
    requestStaging(staged, false);
  } else if (unstaged.length > 0) {
    vscode.postMessage({ type: "rollback-unstaged", paths: unstaged });
  }
}

function jumpToSourceFromTree(): void {
  const entries = currentTreeEntries();
  const primary = state.selectedFile ?? entries[0];
  if (!primary || entries.length > 1) return;
  vscode.postMessage({ type: "open-file-in-editor", path: primary.path });
}

function deleteTreeSelection(): void {
  const paths = [...new Set(currentTreeEntries().map((entry) => entry.path))];
  if (paths.length > 0) vscode.postMessage({ type: "delete-files", paths });
}

function handleTreeKeydown(event: KeyboardEvent): void {
  const container = event.currentTarget as HTMLElement;
  const row = (event.target as HTMLElement).closest<HTMLElement>('[role="treeitem"]');
  if (!row || event.target !== row) return;
  const isFile = row.classList.contains("file-item");
  const filePath = row.dataset.path;
  const isStaged = row.dataset.staged === "true";

  // Panel-wide commit shortcuts are handled by handleGlobalKeydown.
  if ((["commit", "commitAndPush", "amend", "history"] as ShortcutId[]).some((id) => matchesShortcut(event, id))) {
    return;
  }
  if (matchesShortcut(event, "diff")) {
    event.preventDefault();
    if (row.classList.contains("amend-file-item")) openAmendFileDiff(row);
    else openSelectedFileDiff();
    return;
  }
  if (matchesShortcut(event, "stage")) {
    event.preventDefault();
    stageTreeSelection();
    return;
  }
  if (matchesShortcut(event, "unstage")) {
    event.preventDefault();
    unstageOrRollbackTreeSelection();
    return;
  }
  if (matchesShortcut(event, "jumpToSource")) {
    event.preventDefault();
    jumpToSourceFromTree();
    return;
  }
  if (matchesShortcut(event, "delete")) {
    event.preventDefault();
    deleteTreeSelection();
    return;
  }

  const rows = getVisibleTreeRows(container);
  const index = rows.indexOf(row);
  const expandable = row.hasAttribute("aria-expanded");
  const expanded = row.getAttribute("aria-expanded") === "true";
  switch (event.key) {
    case "Enter":
      event.preventDefault();
      if (isFile && filePath) {
        if (!state.selectedFileKeys.includes(fileSelectionKey(filePath, isStaged))) {
          selectFileRow(container, row, filePath, isStaged, false);
        }
        activateFileRow(filePath, isStaged);
      } else if (row.classList.contains("amend-file-item")) {
        openAmendFileDiff(row);
      } else if (row.classList.contains("ignored-file-item")) {
        vscode.postMessage({ type: "open-exclude-file" });
      } else if (expandable) {
        toggleTreeNode(row);
      }
      break;
    case " ":
      // Space only extends the selection; it never stages (the stage tree
      // has no file checkboxes).
      if (isFile && filePath && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        selectFileRow(container, row, filePath, isStaged, true, { additive: true });
      }
      break;
    case "ArrowUp":
    case "ArrowDown": {
      event.preventDefault();
      const next = rows[index + (event.key === "ArrowUp" ? -1 : 1)];
      if (next) focusTreeRow(container, next, event.shiftKey);
      break;
    }
    case "ArrowRight":
      if (!expandable) break;
      event.preventDefault();
      if (!expanded) toggleTreeNode(row);
      else if (rows[index + 1]) focusTreeRow(container, rows[index + 1]);
      break;
    case "ArrowLeft": {
      event.preventDefault();
      if (expandable && expanded) {
        toggleTreeNode(row);
        break;
      }
      const parent = parentTreeRow(row);
      if (parent) focusTreeRow(container, parent);
      break;
    }
    case "Home":
    case "End": {
      event.preventDefault();
      const target = event.key === "Home" ? rows[0] : rows[rows.length - 1];
      if (target) focusTreeRow(container, target);
      break;
    }
  }
}

function setupTreeEventHandlers(container: HTMLElement): void {
  container.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    if (target.closest("#btn-status-retry")) {
      state.statusLoading = true;
      state.statusError = null;
      renderFileLists();
      vscode.postMessage({ type: "fetch-status" });
      return;
    }
    if (target.closest("#btn-ignored-retry")) {
      requestIgnoredFiles();
      renderFileLists();
      return;
    }
    if (target.closest("#btn-resolve-conflicts")) {
      event.stopPropagation();
      showConflictsDialog();
      return;
    }
    const opButton = target.closest<HTMLButtonElement>(".stage-op-btn");
    if (opButton) {
      event.stopPropagation();
      const paths = JSON.parse(opButton.dataset.paths || "[]") as string[];
      if (opButton.dataset.op === "merge") {
        if (paths[0]) vscode.postMessage({ type: "merge-conflict", path: paths[0] });
        return;
      }
      if (paths.length > 0) requestStaging(paths, opButton.dataset.op === "stage");
      return;
    }
    const row = target.closest<HTMLElement>('[role="treeitem"]');
    if (!row || !container.contains(row)) return;
    const filePath = row.dataset.path;
    if (row.classList.contains("file-item") && filePath) {
      selectFileRow(container, row, filePath, row.dataset.staged === "true", true, {
        additive: event.ctrlKey || event.metaKey,
        range: event.shiftKey,
      });
      return;
    }
    // A click on the expand handle toggles; elsewhere it selects the node.
    if (target.closest(".tree-expander")) {
      toggleTreeNode(row);
      return;
    }
    selectNodeRow(container, row);
  });

  container.addEventListener("dblclick", (event) => {
    const target = event.target as HTMLElement;
    if (target.closest(".stage-op-btn, .stage-root-link, .tree-expander")) return;
    const row = target.closest<HTMLElement>('[role="treeitem"]');
    if (!row || !container.contains(row)) return;
    event.preventDefault();
    const filePath = row.dataset.path;
    if (row.classList.contains("file-item") && filePath) {
      const isStaged = row.dataset.staged === "true";
      selectFileRow(container, row, filePath, isStaged);
      activateFileRow(filePath, isStaged);
    } else if (row.classList.contains("amend-file-item")) {
      openAmendFileDiff(row);
    } else if (row.classList.contains("ignored-file-item")) {
      vscode.postMessage({ type: "open-exclude-file" });
    } else {
      // GitStageTree.getToggleClickCount() == 2.
      toggleTreeNode(row);
    }
  });

  container.addEventListener("keydown", handleTreeKeydown);

  container.addEventListener("contextmenu", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>('[role="treeitem"]');
    if (!row || !container.contains(row)) return;
    event.preventDefault();
    const filePath = row.dataset.path;
    if (row.classList.contains("file-item") && filePath) {
      const isStaged = row.dataset.staged === "true";
      if (!state.selectedFileKeys.includes(fileSelectionKey(filePath, isStaged))) {
        selectFileRow(container, row, filePath, isStaged, false);
      } else {
        state.selectedFile = { path: filePath, staged: isStaged };
      }
      row.focus({ preventScroll: true });
      showFileContextMenu(event as MouseEvent, filePath, isStaged);
      return;
    }
    if (row.classList.contains("ignored-file-item")) {
      selectNodeRow(container, row);
      showContextMenu(event.clientX, event.clientY, [
        {
          label: "Edit Ignored Files…",
          icon: "✎",
          action: () => vscode.postMessage({ type: "open-exclude-file" }),
        },
      ]);
      return;
    }
    // A Staged / Unstaged / directory node stands for every file under it.
    const entries = row.dataset.nodeKey ? treeNodeFiles.get(row.dataset.nodeKey) : undefined;
    if (!entries || entries.length === 0) return;
    selectNodeRow(container, row);
    showFileContextMenu(event as MouseEvent, entries[0].path, entries[0].staged, entries);
  });

  container.addEventListener("dragstart", (event) => {
    const dragEvent = event as DragEvent;
    const target = dragEvent.target as HTMLElement;
    const row = target.closest<HTMLElement>(".file-item");
    const filePath = row?.dataset.path;
    if (!row || !filePath || target.closest(".stage-op-btn")) {
      dragEvent.preventDefault();
      return;
    }
    const isStaged = row.dataset.staged === "true";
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
  container.addEventListener("dragend", (event) => {
    (event.target as HTMLElement).closest(".file-item")?.classList.remove("dragging");
  });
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
  // Node rows (headers, ignored and amended-commit files) lose the selection
  // and the roving tab stop to the file rows.
  state.selectedNodeKey = null;
  container.querySelectorAll<HTMLElement>('[role="treeitem"]').forEach((candidate) => {
    if (candidate.dataset.nodeKey === undefined) return;
    candidate.classList.toggle("selected", false);
    candidate.setAttribute("aria-selected", "false");
    candidate.tabIndex = -1;
  });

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
  updateTreeProgress();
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
  // GitStageDiffUtil: "Unstage" between HEAD and Staged; "Stage" and
  // "Revert" between Staged and Local.
  const action = isStaged ? "Unstage" : "Stage";
  const actionTooltip = isStaged ? "Remove changes from index" : "Add new changes to index";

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
                <button class="hunk-stage-btn" data-hunk-idx="${hunkIdx}" title="${actionTooltip}" ${disabled ? "disabled" : ""}>${action}</button>
                ${isStaged ? "" : `<button class="hunk-stage-btn hunk-revert-btn" data-hunk-idx="${hunkIdx}" data-hunk-op="revert" ${disabled ? "disabled" : ""}>Revert</button>`}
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
      const revert = (btn as HTMLElement).dataset.hunkOp === "revert";
      vscode.postMessage({
        type: revert ? "rollback-hunk" : isStaged ? "unstage-hunk" : "stage-hunk",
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
  // GitStageTree.tooltipText: the action text and its shortcut.
  const tooltip = `${label}  ${shortcutText(unstage ? "unstage" : "stage")}`;
  return `<button class="stage-op-btn" type="button" data-op="${unstage ? "unstage" : "stage"}" data-paths="${escapeHtml(JSON.stringify(paths))}" title="${escapeHtml(tooltip)}" aria-label="${escapeHtml(`${label} ${subject}`)}" ${disabled ? "disabled" : ""}><span class="codicon ${unstage ? "codicon-remove" : "codicon-add"}"></span></button>`;
}

/** Relative path from the file's directory to `target` (RelativePathCalculator). */
function relativePathFrom(fromFile: string, target: string): string {
  const from = parentPathOf(fromFile).split("/").filter(Boolean);
  const to = target.split("/").filter(Boolean);
  let common = 0;
  while (common < from.length && common < to.length - 1 && from[common] === to[common]) common++;
  return [...from.slice(common).map(() => ".."), ...to.slice(common)].join("/");
}

/** AbstractChangesBrowserFilePathNode origin: "- renamed from X" / "- moved from path". */
function renderOriginText(file: FileChange): string {
  if (!file.oldPath || file.oldPath === file.path) return "";
  const moved = parentPathOf(file.oldPath) !== parentPathOf(file.path);
  if (!moved && baseNameOf(file.oldPath) === baseNameOf(file.path)) return "";
  const text = moved
    ? `- moved from ${relativePathFrom(file.path, file.oldPath)}`
    : `- renamed from ${baseNameOf(file.oldPath)}`;
  return `<span class="file-origin">${escapeHtml(text)}</span>`;
}

function renderFileItem(
  file: FileChange,
  isStaged: boolean,
  options: { stageable?: boolean; depth?: number; showParentPath?: boolean } = {},
): string {
  const statusClass = `status-${file.status}`;
  const fileName = baseNameOf(file.path);
  const parentPath = parentPathOf(file.path);
  const selectionKey = fileSelectionKey(file.path, isStaged);
  const selected = state.selectedFileKeys.includes(selectionKey);
  const pending = state.pendingPaths.includes(file.path);
  const stageable = options.stageable !== false;
  const statusLabel = getStatusLabel(file.status);
  const oldPathText = file.oldPath ? `, renamed from ${file.oldPath}` : "";
  const depth = options.depth ?? 2;
  // GitStageTree.ChangesBrowserGitFileStatusNode: a conflict shows its type
  // ("both modified") instead of the parent path.
  const conflictType = file.status === "conflicted" ? file.conflictType : undefined;
  const secondary = file.status === "conflicted"
    ? conflictType ? `<span class="file-dir file-conflict-type">${escapeHtml(conflictType)}</span>` : ""
    : options.showParentPath !== false && parentPath ? `<span class="file-dir">${escapeHtml(parentPath)}</span>` : "";

  return `
    <div class="file-item tree-node-row ${statusClass}${isStaged ? " staged" : ""}${selected ? " selected" : ""}${pending ? " pending" : ""}" data-path="${escapeHtml(file.path)}" data-staged="${isStaged}" draggable="${stageable}" tabindex="-1" role="treeitem" aria-level="${depth}" aria-selected="${selected}" aria-label="${escapeHtml(`${file.path}, ${statusLabel}${conflictType ? `, ${conflictType}` : ""}${oldPathText}`)}" style="${treeRowStyle(depth)}">
      <span class="tree-indent-spacer"></span>
      <span class="file-type-icon">${getCommitFileIcon(fileName)}</span>
      <span class="file-path" title="${escapeHtml(file.path)}">
        <span class="file-basename">${escapeHtml(fileName)}</span>
        ${renderOriginText(file)}
        ${secondary}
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
      // CommitProgressPanel clears its error as soon as the message is edited.
      state.commitCheckError = null;
      saveState();
      updateCommitStatusRow();
    });
  }

  document.getElementById("btn-commit")?.addEventListener("click", doCommit);
  document.getElementById("btn-commit-push")?.addEventListener("click", doCommitAndPush);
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
    .getElementById("btn-amend-target")
    ?.addEventListener("click", (event) =>
      showAmendTargetPopup(event as MouseEvent),
    );
  document
    .getElementById("btn-message-history")
    ?.addEventListener("click", (event) =>
      showMessageHistoryPopup(event.currentTarget as HTMLElement),
    );
  document
    .getElementById("commit-author-row")
    ?.addEventListener("click", (event) => {
      const link = (event.target as HTMLElement).closest<HTMLElement>("#btn-commit-author");
      if (link) showCommitAuthorEditor(link);
    });
  const fileLists = document.getElementById("file-lists");
  if (fileLists) setupTreeEventHandlers(fileLists);

  setupChangesToolbarHandlers();
  setupCommitSplitter();
}

/**
 * Commit tool window shortcuts that work anywhere in the Commit tab
 * (GitStagePanel registers the commit actions on the whole panel).
 */
function handleGlobalKeydown(event: KeyboardEvent): void {
  if (event.defaultPrevented) return;
  const target = event.target as HTMLElement | null;
  if (target?.closest?.(".modal-overlay, .context-menu, .commit-popup-menu")) return;
  const commitTab = document.getElementById("commit-tab-panel");
  if (!commitTab || commitTab.hidden) return;
  if (matchesShortcut(event, "commit")) {
    event.preventDefault();
    doCommit();
  } else if (matchesShortcut(event, "commitAndPush")) {
    event.preventDefault();
    doCommitAndPush();
  } else if (matchesShortcut(event, "amend")) {
    event.preventDefault();
    if (!state.committing) setAmend(!state.amend);
  } else if (matchesShortcut(event, "history")) {
    const button = document.getElementById("btn-message-history") as HTMLButtonElement | null;
    if (button && !button.disabled) {
      event.preventDefault();
      showMessageHistoryPopup(button);
    }
  }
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
        "__amend__",
      ]) {
        state.changelistCollapsed[id] = true;
      }
      // Nested directories collapse too, including the ones not rendered.
      for (const key of treeDirectoryKeys) state.directoryCollapsed[key] = true;
      saveState();
      renderFileLists();
    });

  updateChangesToolbarState();
}
function showViewOptionsPopup(e: MouseEvent): void {
  const menu = document.createElement("div");
  menu.className = "commit-popup-menu view-options-menu";
  menu.setAttribute("role", "menu");
  // Git.Stage.Ui.Settings: Group By ▸ Directory, Show ▸ Ignored Files; plus
  // Git.Stage.ToggleCommitAll from the Commit tool window options.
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
    <div class="commit-popup-separator"></div>
    <label class="commit-popup-check-item" title="Commit all files when there are no staged files">
      <input type="checkbox" id="vopt-commit-all" ${state.commitAllEnabled ? "checked" : ""}>
      <span>Commit All when Nothing Is Staged</span>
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

  menu.querySelector<HTMLInputElement>("#vopt-commit-all")?.addEventListener("change", (ev) => {
    state.commitAllEnabled = (ev.target as HTMLInputElement).checked;
    state.commitCheckError = null;
    saveState();
    updateCommitStatusRow();
  });
}

/** Changes the next commit includes: staged ones, or tracked ones for Commit All. */
function includedChanges(): FileChange[] {
  return isCommitAllActive()
    ? state.unstaged.filter(isTrackedUnstagedChange)
    : state.staged.filter((file) => file.status !== "conflicted");
}

/**
 * CommitStatusPanel legend (CommitLegendComponent): "1 added   2 modified
 * 1 deleted" in file status colors, "+1 *2 -1" when the row is too narrow.
 */
function renderCommitLegend(legend: HTMLElement): void {
  let added = 0;
  let modified = 0;
  let deleted = 0;
  for (const file of includedChanges()) {
    if (file.status === "added" || file.status === "copied" || file.status === "untracked") added++;
    else if (file.status === "deleted") deleted++;
    else modified++;
  }
  const chunks = [
    { value: added, label: "added", compact: "+", cls: "legend-added" },
    { value: modified, label: "modified", compact: "*", cls: "legend-modified" },
    { value: deleted, label: "deleted", compact: "-", cls: "legend-deleted" },
  ].filter((chunk) => chunk.value > 0);
  const html = (compact: boolean) => chunks
    .map((chunk) => {
      const value = chunk.value.toLocaleString("en-US");
      return `<span class="${chunk.cls}">${compact ? `${chunk.compact}${value}` : `${value} ${chunk.label}`}</span>`;
    })
    .join("");
  legend.innerHTML = html(false);
  legend.setAttribute("aria-label", chunks.map((chunk) => `${chunk.value} ${chunk.label}`).join(", "));
  legend.hidden = chunks.length === 0;
  if (legend.scrollWidth > legend.clientWidth) legend.innerHTML = html(true);
}

/** VcsUserUtil.getShortPresentation: the name without the e-mail. */
function shortAuthorName(author: string): string {
  const match = author.match(/^(.*?)\s*<[^>]*>\s*$/);
  return (match?.[1] || author).trim() || author.trim();
}

/** CommitAuthorComponent: "By <author>" above the commit buttons. */
function updateAuthorRow(): void {
  const row = document.getElementById("commit-author-row");
  if (!row) return;
  const author = state.author.trim();
  row.hidden = !author;
  row.innerHTML = author
    ? `<span class="commit-author-by">By</span><button class="commit-author-link" id="btn-commit-author" type="button" title="${escapeHtml(author)}">${escapeHtml(shortAuthorName(author))}</button>`
    : "";
}

/** CommitAuthorComponent.createEditorPopup: Enter applies, an empty value removes the author. */
function showCommitAuthorEditor(anchor: HTMLElement): void {
  const menu = document.createElement("div");
  menu.className = "commit-popup-menu commit-author-editor";
  menu.innerHTML = `<input type="text" id="commit-author-editor-input" value="${escapeHtml(state.author)}" placeholder="Name &lt;email&gt;" spellcheck="false" aria-label="Author">`;
  const close = mountCommitPopup(menu, anchor, true);
  const input = menu.querySelector<HTMLInputElement>("#commit-author-editor-input");
  input?.focus();
  input?.select();
  input?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    state.author = input.value.trim();
    saveState();
    updateCommitStatusRow();
    close();
  });
}

function amendTargetCommit(): RecentCommit | undefined {
  if (state.amendTargetHash === "HEAD") return state.recentCommits[0];
  return state.recentCommits.find((commit) => commit.hash === state.amendTargetHash);
}

/** StringUtil.shortenTextWithEllipsis(text, max, 0). */
function shortenText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(1, max - 1))}…`;
}

/** ToggleAmendPanel: the Amend checkbox and its "last commit" drop-down link. */
function updateAmendControls(): void {
  const checkbox = document.getElementById("commit-amend-checkbox") as HTMLInputElement | null;
  if (checkbox) {
    checkbox.checked = state.amend;
    checkbox.disabled = state.committing;
  }
  const text = document.getElementById("amend-target-text");
  if (text) {
    const target = state.amend && state.amendTargetHash !== "HEAD" ? amendTargetCommit() : undefined;
    text.textContent = state.amend && state.amendTargetHash !== "HEAD"
      ? shortenText(target?.subject ?? state.amendTargetHash.slice(0, 8), 20)
      : "last commit";
  }
  const link = document.getElementById("btn-amend-target") as HTMLButtonElement | null;
  if (link) link.disabled = state.committing;
}

let refreshAmendTargetPopup: (() => void) | null = null;

/** AmendCommitModeDropDownLink.createPopup: last commit first, then the amend targets. */
function showAmendTargetPopup(event: MouseEvent): void {
  const anchor = event.currentTarget as HTMLElement;
  const menu = document.createElement("div");
  menu.className = "commit-popup-menu amend-target-menu";
  menu.setAttribute("role", "menu");
  const selectedHash = state.amend ? state.amendTargetHash : "HEAD";
  let loading = state.recentCommits.length === 0;
  if (loading) requestRecentCommits();
  let close: () => void = () => undefined;
  const renderItems = () => {
    if (!menu.isConnected && refreshAmendTargetPopup === renderItems) {
      refreshAmendTargetPopup = null;
      return;
    }
    loading = loading && state.recentCommits.length === 0;
    const head = state.recentCommits[0];
    const item = (hash: string, content: string, title?: string) => `
      <button class="commit-popup-action amend-target-item" type="button" role="menuitemradio" aria-checked="${selectedHash === hash}" data-amend-hash="${escapeHtml(hash)}"${title ? ` title="${escapeHtml(title)}"` : ""}>
        <span class="codicon ${selectedHash === hash ? "codicon-check" : "codicon-blank"}"></span>
        ${content}
      </button>`;
    const headSubject = head ? shortenText(head.subject, Math.max(10, SUBJECT_RIGHT_MARGIN - "last commit".length - 1)) : "";
    menu.innerHTML = [
      item("HEAD", `<span class="amend-target-primary">last commit</span>${headSubject ? `<span class="amend-target-secondary">${escapeHtml(headSubject)}</span>` : ""}`,
        head && headSubject !== head.subject ? head.subject : undefined),
      ...state.recentCommits.slice(1).map((commit) => {
        const text = shortenText(commit.subject, SUBJECT_RIGHT_MARGIN);
        return item(commit.hash, `<span>${escapeHtml(text)}</span>`, text !== commit.subject ? commit.subject : undefined);
      }),
      loading ? '<div class="commit-popup-empty">Loading…</div>' : "",
    ].join("");
    menu.querySelectorAll<HTMLElement>("[data-amend-hash]").forEach((button) => {
      button.addEventListener("click", () => {
        const hash = button.dataset.amendHash ?? "HEAD";
        close();
        if (!state.amend || state.amendTargetHash !== hash) setAmend(true, hash);
      });
    });
  };
  renderItems();
  close = mountCommitPopup(menu, anchor, true, () => {
    if (refreshAmendTargetPopup === renderItems) refreshAmendTargetPopup = null;
  });
  refreshAmendTargetPopup = renderItems;
}

function updateCommitStatusRow(): void {
  const legend = document.getElementById("commit-legend");
  const mainButton = document.getElementById(
    "btn-commit",
  ) as HTMLButtonElement | null;
  const pushButton = document.getElementById(
    "btn-commit-push",
  ) as HTMLButtonElement | null;
  const historyButton = document.getElementById(
    "btn-message-history",
  ) as HTMLButtonElement | null;
  const validationRow = document.getElementById("commit-validation-row");

  if (legend) renderCommitLegend(legend);
  updateAuthorRow();

  // NonModalCommitWorkflowHandler.isReady: the commit actions stay enabled;
  // missing changes or message are reported when Commit is pressed.
  const ready = isCommitReady();
  if (mainButton) {
    mainButton.textContent = commitActionName();
    mainButton.disabled = !ready;
  }
  if (pushButton) {
    const pushUnavailable = state.signCommit || (state.amend && state.amendTargetHash !== "HEAD");
    pushButton.textContent = commitAndPushActionName();
    pushButton.disabled = !ready || pushUnavailable;
    pushButton.title = pushUnavailable
      ? "Create the fixup commit first, then push."
      : shortcutText("commitAndPush");
  }
  // ShowMessageHistoryAction is disabled while there are no recent messages.
  if (historyButton) historyButton.disabled = state.messageHistory.length === 0;

  if (validationRow) {
    validationRow.className = "commit-validation-row";
    if (state.committing) {
      validationRow.classList.add("busy");
      validationRow.innerHTML = `<span class="codicon codicon-loading codicon-modifier-spin"></span><span>${
        state.commitSlow
          ? "Commit is still running… Check Git Output for hook progress."
          : "Committing Staged Changes…"
      }</span>`;
    } else if (state.commitCheckError) {
      validationRow.classList.add("error");
      validationRow.innerHTML = `<span class="codicon codicon-error"></span><span>${escapeHtml(state.commitCheckError)}</span>`;
    } else if (state.statusError && state.statusLoaded) {
      validationRow.classList.add("error");
      validationRow.innerHTML = `<span class="codicon codicon-error"></span><span>${escapeHtml(state.statusError)}</span>`;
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
  onClose?: () => void,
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
  // Popups open from the anchor's edge nearest to the panel side.
  const alignLeft = anchorRect.left + anchorRect.width / 2 < window.innerWidth / 2;
  const left = Math.max(
    margin,
    Math.min(alignLeft ? anchorRect.left : anchorRect.right - menuRect.width, window.innerWidth - menuRect.width - margin),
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
    onClose?.();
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

// Amend session (AmendCommitHandlerImpl / NonModalAmendCommitHandler): the
// draft and author before Amend was checked, and what Amend put in their place.
let amendSession: {
  draftBefore: string;
  authorBefore: string;
  /** Target whose message and author are still to be applied. */
  pendingTarget: string | null;
  /** The fetch-recent-commits request whose answer applies them: HEAD may have moved since the cached list. */
  awaitedRequest: number;
  insertedMessage: string | null;
  insertedAuthor: string | null;
} | null = null;
let recentCommitsRequest = 0;

function requestRecentCommits(): number {
  vscode.postMessage({ type: "fetch-recent-commits", requestId: ++recentCommitsRequest });
  return recentCommitsRequest;
}

function isAmendLoading(): boolean {
  return state.amend && amendSession !== null && amendSession.pendingTarget !== null;
}

/** StringUtil.equalsIgnoreWhitespaces. */
function sameIgnoringWhitespace(left: string, right: string): boolean {
  return left.replace(/\s+/g, "") === right.replace(/\s+/g, "");
}

/** VcsUserUtil.isSamePerson: the same e-mail or the same name. */
function isSamePerson(left: string, right: string): boolean {
  const email = (value: string) => value.match(/<([^>]*)>/)?.[1]?.trim().toLowerCase() ?? "";
  const name = (value: string) => shortAuthorName(value).toLowerCase();
  const leftEmail = email(left);
  return (!!leftEmail && leftEmail === email(right)) || (!!name(left) && name(left) === name(right));
}

/**
 * NonModalAmendCommitHandler.setAmendDetails: the amended commit's message
 * replaces the draft (which goes to the message history), and its author
 * fills Author unless it is the current user.
 */
function applyAmendDetails(requestId: number | undefined): void {
  const session = amendSession;
  if (!state.amend || !session || session.pendingTarget === null) return;
  if (requestId === undefined || requestId < session.awaitedRequest) return;
  const target = amendTargetCommit();
  session.pendingTarget = null;
  if (!target) return;
  const message = target.message || target.subject;
  // A message typed while the commit was loading is kept.
  const edited = state.commitMessage !== session.draftBefore && state.commitMessage !== session.insertedMessage;
  if (message && !edited && !sameIgnoringWhitespace(state.commitMessage, message)) {
    if (state.commitMessage !== session.insertedMessage) addToMessageHistory(state.commitMessage);
    session.insertedMessage = message;
    setCommitMessageDraft(message);
  }
  // Likewise an Author typed while it was loading.
  const authorEdited = state.author !== session.authorBefore && state.author !== session.insertedAuthor;
  if (target.author && !authorEdited) {
    const author = state.currentUser && isSamePerson(target.author, state.currentUser) ? "" : target.author;
    state.author = author;
    session.insertedAuthor = author;
  }
  state.commitCheckError = null;
}

function requestAmendCommitFiles(): void {
  if (!state.amend) {
    state.amendCommit = null;
    return;
  }
  state.amendCommit = { hash: state.amendTargetHash, files: null };
  vscode.postMessage({ type: "fetch-amend-commit", hash: state.amendTargetHash });
}

/**
 * Amend checkbox / "last commit" link: switching amend on loads the target
 * commit; switching it off restores the draft and author it replaced, unless
 * they were edited since.
 */
function setAmend(enabled: boolean, target = "HEAD"): void {
  if (enabled) {
    if (!state.amend || !amendSession) {
      amendSession = {
        draftBefore: state.commitMessage,
        authorBefore: state.author,
        pendingTarget: target,
        awaitedRequest: Number.POSITIVE_INFINITY,
        insertedMessage: null,
        insertedAuthor: null,
      };
    } else {
      amendSession.pendingTarget = target;
    }
    state.amend = true;
    state.amendTargetHash = target;
    state.commitCheckError = null;
    requestAmendCommitFiles();
    amendSession.awaitedRequest = requestRecentCommits();
  } else {
    const session = amendSession;
    amendSession = null;
    state.amend = false;
    state.amendTargetHash = "HEAD";
    state.amendCommit = null;
    // HEAD may move before the next amend; it reloads its targets.
    state.recentCommits = [];
    state.commitCheckError = null;
    if (session) {
      if (session.insertedMessage !== null && state.commitMessage === session.insertedMessage) {
        setCommitMessageDraft(session.draftBefore);
      }
      if (session.insertedAuthor !== null && state.author === session.insertedAuthor) {
        state.author = session.authorBefore;
      }
    }
  }
  saveState();
  render();
}

function commitOptionsPayload(): { author?: string; signOff?: boolean; commitAll?: boolean } {
  return {
    author: state.author.trim() || undefined,
    signOff: state.signOff || undefined,
    // GitStageCommitter stages the tracked changes first (Commit All).
    commitAll: isCommitAllActive() || undefined,
  };
}

/**
 * Commit options popup (CommitOptionsPanel): the "Git" group with Author and
 * Sign-off commit, then "<action> Checks" with Run Git hooks when the
 * repository has commit hooks (GitSkipHooksConfigurationPanel).
 */
function showCommitOptionsPopup(event: MouseEvent): void {
  const anchor = event.currentTarget as HTMLElement;
  const menu = document.createElement("div");
  menu.className = "commit-popup-menu commit-options-menu";
  menu.setAttribute("role", "menu");
  const signOffTooltip = `Adds the following line at the end of the commit message:&#10;Signed-off by: ${escapeHtml(state.currentUser || "<you>")}`;
  menu.innerHTML = `
    <div class="commit-popup-section-title">Git</div>
    <label class="commit-option-select-row commit-option-author-row">
      <span>Author:</span>
      <input type="text" id="commit-opt-author" value="${escapeHtml(state.author)}" placeholder="Name &lt;email&gt;" spellcheck="false">
    </label>
    <label class="commit-popup-check-item" title="${signOffTooltip}">
      <input type="checkbox" id="commit-opt-signoff" ${state.signOff ? "checked" : ""}>
      <span>Sign-off commit</span>
    </label>
    ${state.hasCommitHooks ? `
      <div class="commit-popup-separator"></div>
      <div class="commit-popup-section-title">${escapeHtml(commitActionName())} Checks</div>
      <label class="commit-popup-check-item" title="If unchecked, Git hooks will be skipped with the '--no-verify' option for the upcoming commit">
        <input type="checkbox" id="commit-opt-run-hooks" ${!state.noVerify ? "checked" : ""}>
        <span>Run Git hooks</span>
      </label>
    ` : ""}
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
    .querySelector<HTMLInputElement>("#commit-opt-run-hooks")
    ?.addEventListener("change", (changeEvent) => {
      state.noVerify = !(changeEvent.target as HTMLInputElement).checked;
      saveState();
      updateCommitStatusRow();
    });
}

/** ShowMessageHistoryAction renderer: one line, ⏎ for line breaks, cut at the right margin. */
function historyPresentation(message: string): string {
  return message.replace(/\r\n|\r|\n/g, "⏎").slice(0, SUBJECT_RIGHT_MARGIN);
}

/**
 * Commit Message History (ShowMessageHistoryAction): newest first; the
 * selected entry is previewed in the editor, Escape restores the draft and
 * typing filters the list.
 */
function showMessageHistoryPopup(anchor: HTMLElement): void {
  if (state.messageHistory.length === 0) return;
  const textarea = document.getElementById("commit-message") as HTMLTextAreaElement | null;
  const menu = document.createElement("div");
  menu.className = "commit-popup-menu commit-history-menu";
  menu.setAttribute("role", "listbox");
  menu.setAttribute("aria-label", "Commit Message History");
  let filter = "";
  let chosen = false;
  let close: () => void = () => undefined;
  const preview = (message: string) => {
    if (!textarea) return;
    textarea.value = message;
    textarea.select();
  };
  const choose = (message: string) => {
    chosen = true;
    state.commitCheckError = null;
    setCommitMessageDraft(message);
    close();
  };
  const renderItems = () => {
    const query = filter.toLowerCase();
    const entries = state.messageHistory.filter((message) => message.toLowerCase().includes(query));
    menu.innerHTML = `
      ${filter ? `<div class="commit-history-filter"><span class="codicon codicon-search"></span><span>${escapeHtml(filter)}</span></div>` : ""}
      ${entries.length > 0
        ? entries.map((message) => `<button class="commit-popup-action commit-history-item" type="button" role="option" data-history-index="${state.messageHistory.indexOf(message)}">${escapeHtml(historyPresentation(message))}</button>`).join("")
        : '<div class="commit-popup-empty">Nothing found</div>'}
    `;
    menu.querySelectorAll<HTMLElement>("[data-history-index]").forEach((item) => {
      const message = state.messageHistory[Number(item.dataset.historyIndex)];
      if (message === undefined) return;
      item.title = message;
      item.addEventListener("focus", () => preview(message));
      item.addEventListener("click", () => choose(message));
    });
  };
  renderItems();
  close = mountCommitPopup(menu, anchor, true, () => {
    if (!chosen && textarea) textarea.value = state.commitMessage;
    textarea?.focus();
  });
  menu.addEventListener("keydown", (event) => {
    const printable = event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
    if (!printable && !(event.key === "Backspace" && filter)) return;
    event.preventDefault();
    filter = printable ? filter + event.key : filter.slice(0, -1);
    renderItems();
    menu.querySelector<HTMLElement>("[data-history-index]")?.focus();
  });
}

/**
 * NonModalCommitWorkflowHandler.checkCommit with GitStageCommitProgressPanel
 * texts: problems are reported below the message when Commit is pressed.
 */
function checkCommitCanRun(): boolean {
  const hasConflicts = [...state.staged, ...state.unstaged].some(
    (file) => file.status === "conflicted",
  );
  const hasChanges = state.amend || isMergeCommitPending() || isCommitAllActive() ||
    state.staged.some((file) => file.status !== "conflicted");
  const emptyMessage = !state.commitMessage.trim();
  state.commitCheckError = hasConflicts
    ? "Resolve conflicts in order to commit"
    : !hasChanges && emptyMessage
      ? "Stage files to commit and specify commit message"
      : !hasChanges
        ? "Stage files to commit"
        : emptyMessage
          ? "Specify commit message"
          : null;
  updateCommitStatusRow();
  return state.commitCheckError === null;
}

function doCommit(): void {
  if (state.committing) return;
  if (!isCommitReady()) {
    showError("Wait for the staging area to finish updating");
    return;
  }
  if (!checkCommitCanRun()) return;
  // The amend! commit is folded into its target by Git's autosquash, which
  // keeps the target's author and the amend! message without sign-off.
  const targetAuthor = amendTargetCommit()?.author;
  if (
    state.amend && state.amendTargetHash !== "HEAD" &&
    (state.signCommit || state.noVerify || state.signOff ||
      (state.author.trim() && state.author.trim() !== targetAuthor))
  ) {
    showError("Amending a specific commit cannot combine with GPG signing, skipped hooks, a different author or sign-off. Change these options before continuing.");
    return;
  }
  submittedCommit = {
    message: state.commitMessage, amend: state.amend, targetHash: state.amendTargetHash,
    generation: state.repositoryGeneration,
  };
  const options = commitOptionsPayload();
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
      ...options,
    });
  } else {
    vscode.postMessage({
      type: state.noVerify ? "commit-no-verify" : "commit",
      message: state.commitMessage,
      amend: state.amend,
      ...options,
    });
  }
}

function doCommitAndPush(): void {
  if (state.committing) return;
  if (!isCommitReady()) {
    showError("Wait for the staging area to finish updating");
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
  if (!checkCommitCanRun()) return;
  submittedCommit = {
    message: state.commitMessage, amend: state.amend, targetHash: state.amendTargetHash,
    generation: state.repositoryGeneration,
  };
  const options = commitOptionsPayload();
  setCommitInProgress(true);
  state.statusError = null;
  updateCommitStatusRow();
  vscode.postMessage({
    type: state.noVerify ? "commit-and-push-no-verify" : "commit-and-push",
    message: state.commitMessage,
    amend: state.amend,
    ...options,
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

/** GitDropStashAction: the extension asks "Remove Stash stash@{n}?" (Yes/No). */
function confirmStashDrop(index: number, hash?: string): void {
  vscode.postMessage({ type: "stash-drop", index, hash });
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
    treeStateVersion: state.treeStateVersion,
    showIgnored: state.showIgnored,
    commitAllEnabled: state.commitAllEnabled,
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

/**
 * Commit tool window content tabs (ChangesViewContentManager): Commit, then
 * Shelf and Stash while they have entries. With Commit alone the tab strip
 * is hidden, as IntelliJ drops the tab title of a single content.
 * `state.savedWorkTab` null selects the Commit tab.
 */
function renderSavedWorkArea(): void {
  const tabStrip = document.getElementById("toolwindow-tabs");
  const commitPanel = document.getElementById("commit-tab-panel");
  const shelfPanel = document.getElementById("shelf-area");
  const stashPanel = document.getElementById("stash-area");
  const commitTab = document.getElementById("tab-commit");
  const shelfTab = document.getElementById("tab-shelf");
  const stashTab = document.getElementById("tab-stash");
  if (!tabStrip || !commitPanel || !shelfPanel || !stashPanel || !commitTab || !shelfTab || !stashTab) {
    return;
  }

  const hasShelf = state.shelves.length > 0;
  const hasStash = state.stashes.length > 0;
  // A remembered Shelf/Stash tab shows again once it has entries.
  const selected = (state.savedWorkTab === "shelf" && hasShelf) || (state.savedWorkTab === "stash" && hasStash)
    ? state.savedWorkTab
    : null;
  tabStrip.hidden = !hasShelf && !hasStash;
  shelfTab.hidden = !hasShelf;
  stashTab.hidden = !hasStash;

  const tabs: Array<[HTMLElement, HTMLElement, "shelf" | "stash" | null]> = [
    [commitTab, commitPanel, null],
    [shelfTab, shelfPanel, "shelf"],
    [stashTab, stashPanel, "stash"],
  ];
  for (const [tab, panel, id] of tabs) {
    const active = selected === id;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
    panel.classList.toggle("active", active);
    panel.hidden = !active;
    tab.onclick = () => selectToolWindowTab(id);
    tab.onkeydown = (event: KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const visible = tabs.filter(([candidate]) => !candidate.hidden);
      const index = visible.findIndex(([candidate]) => candidate === tab);
      const next = visible[(index + (event.key === "ArrowLeft" ? -1 : 1) + visible.length) % visible.length];
      selectToolWindowTab(next[2]);
      next[0].focus();
    };
  }

  renderShelf();
  renderStashArea();
}

function selectToolWindowTab(tab: "shelf" | "stash" | null): void {
  if (state.savedWorkTab === tab) return;
  closeCommitPopup?.();
  removeContextMenu();
  state.savedWorkTab = tab;
  saveState();
  renderSavedWorkArea();
  if (tab === null) applyCommitPanelHeight();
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
  nodeEntries?: TreeEntry[],
): void {
  removeContextMenu();
  const clickedKey = fileSelectionKey(filePath, isStaged);
  // A Staged / Unstaged / directory node passes every file under it.
  const selectedEntries: TreeEntry[] = nodeEntries ?? (state.selectedFileKeys.includes(clickedKey)
    ? state.selectedFileKeys
        .map(parseFileSelectionKey)
        .filter(
          (entry): entry is { path: string; staged: boolean } => entry !== null,
        )
    : [{ path: filePath, staged: isStaged }]);
  const selectedPaths = Array.from(
    new Set(selectedEntries.map((entry) => entry.path)),
  );
  const isMulti = selectedEntries.length > 1;

  // IntelliJ NodeKind of every selected node; each action applies to the
  // nodes it matches (StagingAreaOperation.matches).
  const { conflicted, staged, unstaged, untracked } = classifyTreeEntries(selectedEntries);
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
      kbd: shortcutText("stage"),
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
      kbd: shortcutText("unstage"),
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
      kbd: staged.length > 0 ? undefined : shortcutText("unstage"),
      action: () => vscode.postMessage({ type: "rollback-unstaged", paths: unstaged }),
    });
  }
  items.push({
    label: "Delete",
    icon: "✕",
    kbd: shortcutText("delete"),
    action: () => vscode.postMessage({ type: "delete-files", paths: selectedPaths }),
  });
  if (untracked.length > 0) {
    items.push({
      label: "Add to .gitignore",
      action: () => untracked.forEach((path) => vscode.postMessage({ type: "ignore-file", path })),
    });
  }

  const diffEntry = state.selectedFile && selectedEntries.some(
    (entry) => entry.path === state.selectedFile?.path && entry.staged === state.selectedFile?.staged,
  )
    ? state.selectedFile
    : { path: filePath, staged: isStaged };
  items.push({ kind: "separator" });
  items.push({
    label: "Show Diff",
    icon: "⇆",
    kbd: shortcutText("diff"),
    action: () => vscode.postMessage(buildCommitPanelDiffMessage(diffEntry.path, diffEntry.staged)),
  });
  // Diff.ShowStandaloneDiff: the same diff in a separate editor group.
  items.push({
    label: "Show Diff in a New Tab or Window",
    action: () => vscode.postMessage({
      ...buildCommitPanelDiffMessage(diffEntry.path, diffEntry.staged),
      beside: true,
    }),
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
    kbd: shortcutText("jumpToSource"),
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

  // IntelliJ action popups have no header.
  showContextMenu(e.clientX, e.clientY, items);
}

/** MultipleFileMergeDialog data from the extension (GitDefaultMergeDialogCustomizer, GitMergeProvider). */
let conflictContext: {
  context: { description: string; yoursColumn: string; theirsColumn: string };
  statuses: Array<{ path: string; yours: string; theirs: string }>;
} | null = null;
let conflictsGroupByDirectory = false;

/**
 * IntelliJ's Conflicts dialog (MultipleFileMergeDialog, one-shot flow): the
 * operation description, a Name / Yours / Theirs table, Accept Yours,
 * Accept Theirs and Merge… for the selection, and "Group by directory".
 */
function showConflictsDialog(onlyPaths?: string[]): void {
  removeContextMenu();
  document.getElementById("conflicts-dialog")?.remove();
  conflictContext = null;
  vscode.postMessage({ type: "fetch-conflict-context" });
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "conflicts-dialog";
  overlay.innerHTML = `
    <div class="modal-dialog conflicts-dialog" role="dialog" aria-labelledby="conflicts-title">
      <div class="modal-header"><span id="conflicts-title">Conflicts</span><button class="modal-close" id="conflicts-close" aria-label="Close">×</button></div>
      <div class="modal-body conflicts-body">
        <div class="conflicts-description" id="conflicts-description">Loading merge details…</div>
        <div class="conflicts-main">
          <div class="conflicts-table" role="grid" aria-multiselectable="true">
            <div class="conflicts-header" role="row" id="conflicts-header"></div>
            <div class="conflicts-list" id="conflicts-list" role="rowgroup" tabindex="0"></div>
          </div>
          <div class="conflicts-actions">
            <button class="modal-btn" id="conflicts-accept-yours" type="button">Accept Yours</button>
            <button class="modal-btn" id="conflicts-accept-theirs" type="button">Accept Theirs</button>
            <button class="modal-btn modal-btn-primary" id="conflicts-merge" type="button">Merge…</button>
          </div>
        </div>
        <label class="conflicts-group-toggle"><input type="checkbox" id="conflicts-group" ${conflictsGroupByDirectory ? "checked" : ""}> Group by directory</label>
      </div>
      <div class="modal-footer"><button class="modal-btn modal-btn-primary" id="conflicts-done" type="button">Close</button></div>
    </div>`;
  document.body.appendChild(overlay);
  const selected = new Set<string>();
  let anchor: string | null = null;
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
    const description = overlay.querySelector<HTMLElement>("#conflicts-description");
    if (description && conflictContext) description.textContent = conflictContext.context.description;
    const header = overlay.querySelector<HTMLElement>("#conflicts-header");
    if (header) {
      header.innerHTML = `<span class="conflicts-col-name">Name</span><span class="conflicts-col-side">${escapeHtml(conflictContext?.context.yoursColumn ?? "Yours")}</span><span class="conflicts-col-side">${escapeHtml(conflictContext?.context.theirsColumn ?? "Theirs")}</span>`;
    }
    const statusOf = (path: string) => conflictContext?.statuses.find((status) => status.path === path);
    const row = (path: string, grouped: boolean) => {
      const name = path.split("/").pop() || path;
      const dir = path.slice(0, path.length - name.length).replace(/\/$/, "");
      const status = statusOf(path);
      return `<div class="conflicts-row${selected.has(path) ? " selected" : ""}${grouped ? " grouped" : ""}" role="row" aria-selected="${selected.has(path)}" data-path="${escapeHtml(path)}">
          <span class="conflicts-col-name"><span class="file-type-icon">${getCommitFileIcon(name)}</span><span class="conflicts-name">${escapeHtml(name)}</span>${dir && !grouped ? `<span class="conflicts-dir">${escapeHtml(dir)}</span>` : ""}</span>
          <span class="conflicts-col-side">${escapeHtml(status?.yours ?? "")}</span>
          <span class="conflicts-col-side">${escapeHtml(status?.theirs ?? "")}</span>
        </div>`;
    };
    const list = overlay.querySelector<HTMLElement>("#conflicts-list")!;
    if (conflictsGroupByDirectory) {
      const groups = new Map<string, string[]>();
      for (const path of paths) {
        const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
        groups.set(dir, [...(groups.get(dir) ?? []), path]);
      }
      list.innerHTML = [...groups.entries()]
        .map(([dir, files]) => `<div class="conflicts-dir-row" role="row"><span class="codicon codicon-folder"></span>${escapeHtml(dir || "<project root>")}</div>${files.map((path) => row(path, true)).join("")}`)
        .join("");
    } else {
      list.innerHTML = paths.map((path) => row(path, false)).join("");
    }
    list.querySelectorAll<HTMLElement>(".conflicts-row").forEach((element) => {
      element.addEventListener("click", (event) => {
        const path = element.dataset.path!;
        if (event.shiftKey && anchor) {
          const from = paths.indexOf(anchor);
          const to = paths.indexOf(path);
          selected.clear();
          for (let i = Math.min(from, to); i <= Math.max(from, to); i++) selected.add(paths[i]);
        } else if (event.metaKey || event.ctrlKey) {
          if (selected.has(path)) selected.delete(path);
          else selected.add(path);
          anchor = path;
        } else {
          selected.clear();
          selected.add(path);
          anchor = path;
        }
        renderList();
      });
      element.addEventListener("dblclick", () => {
        vscode.postMessage({ type: "merge-conflict", path: element.dataset.path! });
      });
    });
    const disabled = selected.size === 0;
    overlay.querySelectorAll<HTMLButtonElement>(".conflicts-actions button").forEach((button) => {
      button.disabled = disabled;
    });
  };
  refreshConflictsDialog = renderList;
  overlay.querySelector("#conflicts-accept-yours")?.addEventListener("click", () => {
    selected.forEach((path) => vscode.postMessage({ type: "accept-yours", path }));
  });
  overlay.querySelector("#conflicts-accept-theirs")?.addEventListener("click", () => {
    selected.forEach((path) => vscode.postMessage({ type: "accept-theirs", path }));
  });
  // MultipleFileMergeDialog.showMergeDialog: every selected file, in order.
  overlay.querySelector("#conflicts-merge")?.addEventListener("click", () => {
    [...selected].sort((a, b) => a.localeCompare(b)).forEach((path) => vscode.postMessage({ type: "merge-conflict", path }));
  });
  overlay.querySelector("#conflicts-group")?.addEventListener("change", (event) => {
    conflictsGroupByDirectory = (event.target as HTMLInputElement).checked;
    renderList();
  });
  overlay.querySelector("#conflicts-list")?.addEventListener("keydown", (event) => {
    const keyboard = event as KeyboardEvent;
    const paths = conflictPaths();
    if (keyboard.key === "ArrowDown" || keyboard.key === "ArrowUp") {
      keyboard.preventDefault();
      const current = paths.indexOf(anchor ?? [...selected][0] ?? paths[0]);
      const next = paths[Math.max(0, Math.min(paths.length - 1, current + (keyboard.key === "ArrowDown" ? 1 : -1)))];
      if (!keyboard.shiftKey) selected.clear();
      selected.add(next);
      anchor = next;
      renderList();
    } else if (keyboard.key === "Enter") {
      keyboard.preventDefault();
      (overlay.querySelector("#conflicts-merge") as HTMLButtonElement | null)?.click();
    }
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
      showStashDialog();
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
    // SavedPatchesUi: double-click and Enter show the diff, never apply.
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
  const hasConflicts = state.staged
    .concat(state.unstaged)
    .some((file) => file.status === "conflicted");
  type BannerAction = { id: string; label: string; kind: "resolve" | "abort" | "plain"; run: () => void };
  const resolve: BannerAction = { id: "cp-op-resolve", label: "Resolve Conflicts…", kind: "resolve", run: () => showConflictsDialog() };
  const actions: BannerAction[] = [];
  if (opType === "merge") {
    actions.push(hasConflicts ? resolve : { id: "cp-op-complete", label: "Commit merge", kind: "resolve", run: () => requestOperation("complete-merge") });
    actions.push({ id: "cp-op-abort", label: "Abort Merge", kind: "abort", run: () => requestOperation("merge-abort") });
  } else if (opType === "rebase") {
    // Continue Rebase resolves conflicts first, so the widget hides Resolve.
    actions.push(
      { id: "cp-op-continue", label: "Continue Rebase", kind: "resolve", run: () => requestOperation("rebase-continue") },
      { id: "cp-op-skip", label: "Skip Commit", kind: "plain", run: () => requestOperation("rebase-skip") },
      { id: "cp-op-abort", label: "Abort Rebase", kind: "abort", run: () => requestOperation("rebase-abort") },
    );
  } else if (opType === "cherry-pick") {
    if (hasConflicts) actions.push(resolve);
    actions.push(
      { id: "cp-op-continue", label: "Continue Cherry-Pick", kind: hasConflicts ? "plain" : "resolve", run: () => requestOperation("cherry-pick-continue") },
      { id: "cp-op-abort", label: "Abort Cherry-Pick", kind: "abort", run: () => requestOperation("cherry-pick-abort") },
    );
  } else if (opType === "revert") {
    if (hasConflicts) actions.push(resolve);
    actions.push({ id: "cp-op-abort", label: "Abort Revert", kind: "abort", run: () => requestOperation("revert-abort") });
  }

  container.innerHTML = `
    <div class="operation-banner op-${opType}">
      <span class="op-label">${escapeHtml(labels[opType] || opType)}</span>
      <div class="op-actions">${actions
        .map((action) => `<button class="op-btn${action.kind === "abort" ? " op-btn-danger" : action.kind === "resolve" ? " op-btn-resolve" : ""}" id="${action.id}">${escapeHtml(action.label)}</button>`)
        .join("")}</div>
    </div>
  `;

  const busy = !state.statusLoaded || state.statusLoading || state.committing ||
    state.pendingPaths.length > 0 || state.operationRequestId !== null;
  for (const action of actions) {
    const button = document.getElementById(action.id) as HTMLButtonElement | null;
    if (!button) continue;
    // Resolving only opens a dialog; the sequencer actions wait for Git.
    if (busy && action.id !== "cp-op-resolve") button.disabled = true;
    button.addEventListener("click", action.run);
  }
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
      // GitStageDiffUtil.compareHeadWithStaged: "HEAD" / "Staged".
      title: `${filePath} (HEAD ↔ Staged)`,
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
    // GitStageDiffUtil.compareStagedWithLocal: "Staged" / "Local", also when
    // the staged content equals HEAD.
    title: `${filePath} (${unstagedFile?.status === "untracked" ? "New File" : "Staged"} ↔ Local)`,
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

/** Git.Stash.Operations.ContextMenu: Pop, Apply, Unstash…, Drop, Clear. */
function showStashContextMenu(e: MouseEvent, index: number): void {
  removeContextMenu();
  const hash = state.stashes.find((entry) => entry.index === index)?.hash;
  const items: MenuItem[] = [
    { label: "Pop", action: () => vscode.postMessage({ type: "stash-pop", index, hash }) },
    { label: "Apply", action: () => vscode.postMessage({ type: "stash-apply", index, hash }) },
    { label: "Unstash…", action: () => showUnstashDialog(index, hash) },
    { label: "Drop", action: () => confirmStashDrop(index, hash) },
    { label: "Clear", action: () => vscode.postMessage({ type: "stash-clear" }) },
  ];
  // IntelliJ action popups have no header.
  showContextMenu(e.clientX, e.clientY, items);
}

function setupFocusTracking(): void {
  const postFocus = (focused: boolean) => {
    vscode.postMessage({ type: "webview-focus", focused });
  };
  window.addEventListener("focus", () => postFocus(true));
  window.addEventListener("blur", () => postFocus(false));
  document.addEventListener("pointerdown", () => postFocus(true));
}

// ── IntelliJ stash dialogs (GitStashDialog, GitUnstashAsDialog) ──

/** A DialogWrapper: title, center panel, [OK] [Cancel], Enter = OK, Esc = Cancel. */
function openCpDialog(options: {
  id: string;
  title: string;
  body: string;
  okLabel: string;
  onOk: () => boolean | void;
}): { overlay: HTMLElement; ok: HTMLButtonElement; close: () => void; setError: (message: string) => void } {
  removeContextMenu();
  document.getElementById(options.id)?.remove();
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = options.id;
  overlay.innerHTML = `
    <div class="modal-dialog cp-dialog" role="dialog" aria-modal="true" aria-labelledby="${options.id}-title">
      <div class="modal-header"><span id="${options.id}-title">${escapeHtml(options.title)}</span><button class="modal-close" data-cp-close aria-label="Close">×</button></div>
      <div class="modal-body cp-dialog-body">${options.body}<div class="cp-dialog-validation" data-cp-validation role="alert"></div></div>
      <div class="modal-footer"><button class="modal-btn modal-btn-primary" data-cp-ok type="button">${escapeHtml(options.okLabel)}</button><button class="modal-btn modal-btn-secondary" data-cp-close type="button">Cancel</button></div>
    </div>`;
  document.body.appendChild(overlay);
  const ok = overlay.querySelector<HTMLButtonElement>("[data-cp-ok]")!;
  const validation = overlay.querySelector<HTMLElement>("[data-cp-validation]")!;
  const close = () => overlay.remove();
  overlay.querySelectorAll("[data-cp-close]").forEach((button) => button.addEventListener("click", close));
  overlay.addEventListener("keydown", (event) => {
    const target = event.target as HTMLElement;
    if (event.key === "Escape") {
      event.stopPropagation();
      close();
    } else if (event.key === "Enter" && !(target instanceof HTMLButtonElement) &&
      !(target instanceof HTMLTextAreaElement && !(event.metaKey || event.ctrlKey))) {
      event.preventDefault();
      ok.click();
    }
  });
  ok.addEventListener("click", () => {
    if (options.onOk() !== false) close();
  });
  return { overlay, ok, close, setError: (message) => { validation.textContent = message; } };
}

/** GitStashDialog: Message, Keep index and Include untracked; OK "Create Stash". */
function showStashDialog(): void {
  const dialog = openCpDialog({
    id: "cp-stash-dialog",
    title: "Stash",
    okLabel: "Create Stash",
    body: `
      <div class="cp-form">
        <label class="cp-form-label cp-form-top" for="cp-stash-message">Message:</label>
        <textarea class="cp-input" id="cp-stash-message" rows="3" title="Enter stash message here"></textarea>
        <span></span>
        <div class="cp-checkbox-row">
          <label class="cp-checkbox" title="If this checkbox is selected, all changes already added to the index are left intact"><input type="checkbox" id="cp-stash-keep-index"> Keep index</label>
          <label class="cp-checkbox" title="If this checkbox is selected, all untracked files are also stashed"><input type="checkbox" id="cp-stash-untracked"> Include untracked</label>
        </div>
      </div>`,
    onOk: () => {
      vscode.postMessage({
        type: "stash-with-options",
        message: dialog.overlay.querySelector<HTMLTextAreaElement>("#cp-stash-message")!.value || undefined,
        keepIndex: dialog.overlay.querySelector<HTMLInputElement>("#cp-stash-keep-index")!.checked,
        includeUntracked: dialog.overlay.querySelector<HTMLInputElement>("#cp-stash-untracked")!.checked,
      });
    },
  });
  dialog.overlay.querySelector<HTMLTextAreaElement>("#cp-stash-message")?.focus();
}

/** GitUnstashAsDialog: "As new branch", "Pop stash", "Reinstate index"; the OK text follows them. */
function showUnstashDialog(index: number, hash?: string): void {
  const dialog = openCpDialog({
    id: "cp-unstash-dialog",
    title: "Unstash Changes",
    okLabel: "Apply Stash",
    body: `
      <div class="cp-form">
        <label class="cp-form-label" for="cp-unstash-branch">As new branch:</label>
        <input class="cp-input" id="cp-unstash-branch" title="If non-empty name is entered, the stash is checked out as a new branch" autocomplete="off" spellcheck="false">
        <span></span>
        <label class="cp-checkbox" title="If selected the stash is dropped after it is applied"><input type="checkbox" id="cp-unstash-pop"> Pop stash</label>
        <span></span>
        <label class="cp-checkbox" title="Attempt to reinstate index as well as working tree changes"><input type="checkbox" id="cp-unstash-index"> Reinstate index</label>
      </div>`,
    onOk: () => {
      const branch = branchInput.value.trim();
      if (branch && /[\s~^:?*[\\]|\.\.|@\{|^[-/.]|[/.]$|\.lock$/.test(branch)) {
        dialog.setError(`Branch name ${branch} is not valid`);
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
  const branchInput = dialog.overlay.querySelector<HTMLInputElement>("#cp-unstash-branch")!;
  const popBox = dialog.overlay.querySelector<HTMLInputElement>("#cp-unstash-pop")!;
  const indexBox = dialog.overlay.querySelector<HTMLInputElement>("#cp-unstash-index")!;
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
  branchInput.focus();
}
