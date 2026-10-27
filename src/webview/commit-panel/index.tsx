import {
  FileChange,
  ShelfEntry,
  StashEntry,
  OperationState,
  Changelist,
} from "../shared/types";
import type { CommitRootInfo, PatchDialogFile, WebviewToExtensionMessage } from "../../types";
import type { StashChangeGroup } from "../../git/GitService";
import { DEFAULT_COMMIT_MESSAGE_INSPECTIONS, reformatCommitMessage } from "../../git/commitMessageReformat";
import { ownEntry, pathRecord } from "../../utils/pathRecord";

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
  /** CommitProgressPanel failures of the last commit checks (Git commit warnings). */
  commitCheckProblems: [] as Array<{ text: string; detailsLink?: string; detailsUrl?: string }>,
  /** RecentCommitChecks.EARLY_FAILED: the next commit skips the checks ("Commit Anyway"). */
  skipCommitChecks: false,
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
  /** ChangeListManagerState.Frozen: why the local changes are not available now (an operation runs). */
  frozenReason: null as string | null,
  changelistCollapsed: {} as Record<string, boolean>, // id -> collapsed
  selectedLines: new Set<string>(), // for line-level staging
  hunkVisibleLines: {} as Record<string, number>,
  // View options: IntelliJ groups changes by directory by default
  // (ChangesTree.DEFAULT_GROUPING_KEYS).
  groupByDir: true,
  // Group By ▸ Repository (on by default; available with several roots).
  groupByRepository: true,
  // ChangesGroupingSupport "module": on by default with "directory".
  groupByModule: true,
  // GIT_STAGE_ACTION_INVOKED_PROPERTY: hides the staging area help link.
  stagingActionInvoked: false,
  // Git.Stage.Disable: changelists instead of the staging area (from the extension).
  changelistMode: false,
  // commit-view-settings: Show on Double-Click, Preview Diff (Commit / Stash), commit message inspections.
  showDiffOnDoubleClick: true,
  previewDiff: true,
  stashPreviewDiff: true,
  messageInspections: { ...DEFAULT_COMMIT_MESSAGE_INSPECTIONS },
  // PartialCommitInclusionModel overrides; by default the active list's changes are included.
  // By path, without a prototype (pathRecord): a file named "constructor" or "__proto__" is a file like any other.
  clInclusion: pathRecord<boolean>(),
  // The Git roots and workspace folders of the status (see staged-files-updated).
  repoRoots: [] as CommitRootInfo[],
  scopes: [] as string[],
  // GitStageRootInclusionModel: staged roots unchecked in the tree.
  excludedRoots: [] as string[],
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
  // Stash / Shelf tabs (SavedPatchesUi): the selected entry, its files and
  // the changes browser's selection, collapsed nodes and grouping.
  selectedStashHash: null as string | null,
  selectedShelfId: null as string | null,
  stashChanges: null as { hash: string; requestId: number; loading: boolean; groups: StashChangeGroup[]; error?: string } | null,
  savedSelection: { stash: [] as string[], shelf: [] as string[] },
  savedCollapsed: {} as Record<string, boolean>,
  savedGroupByDir: true,
  savedGroupByModule: true,
  // ShelfTree's own Group By (none by default).
  shelfGroupByDir: false,
  shelfGroupByModule: false,
  // ShelveChangesManager isShowRecycled ("Already Unshelved") and
  // isRemoveFilesFromShelf (the Unshelve Changes dialog checkbox).
  showRecycledShelves: false,
  removeFilesFromShelf: false,
  recentlyDeletedExpanded: false,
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
// The draft MERGE_MSG replaced (DelayedMessageProvidersSupport.saveCurrentCommitMessage), restored after it.
let draftBeforeOperationMessage: string | null = null;
let ignoredRequestId: number | null = null;
let ignoredRefreshPending = false;
const stagingRequests = new Map<number, { paths: string[]; shouldStage?: boolean }>();
let closeCommitPopup: (() => void) | null = null;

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
if (typeof state.savedCollapsed !== "object" || !state.savedCollapsed) state.savedCollapsed = {};
if (typeof state.savedGroupByDir !== "boolean") state.savedGroupByDir = true;
if (typeof state.savedGroupByModule !== "boolean") state.savedGroupByModule = true;
if (typeof state.shelfGroupByDir !== "boolean") state.shelfGroupByDir = false;
if (typeof state.shelfGroupByModule !== "boolean") state.shelfGroupByModule = false;
if (typeof state.showRecycledShelves !== "boolean") state.showRecycledShelves = false;
if (typeof state.removeFilesFromShelf !== "boolean") state.removeFilesFromShelf = false;
if (typeof state.recentlyDeletedExpanded !== "boolean") state.recentlyDeletedExpanded = false;
if (typeof state.groupByRepository !== "boolean") state.groupByRepository = true;
if (typeof state.groupByModule !== "boolean") state.groupByModule = true;
if (typeof state.stagingActionInvoked !== "boolean") state.stagingActionInvoked = false;
state.changelistMode = false;
state.clInclusion = pathRecord(typeof state.clInclusion === "object" && state.clInclusion ? state.clInclusion : undefined);
state.repoRoots = [];
state.scopes = [];
state.excludedRoots = [];
state.savedSelection = { stash: [], shelf: [] };
state.stashChanges = null;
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
  vscode.postMessage({ type: "commit-all-changed", enabled: state.commitAllEnabled });
  vscode.postMessage({ type: "fetch-shelves" });
  // VcsConfiguration recent messages are shared with the commit dialogs.
  vscode.postMessage({ type: "message-history-changed", history: state.messageHistory });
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
      state.repoRoots = [];
      state.scopes = [];
      state.excludedRoots = [];
      state.changelists = [];
      state.shelves = [];
      state.stashes = [];
      state.selectedStashHash = null;
      state.selectedShelfId = null;
      state.stashChanges = null;
      state.savedSelection = { stash: [], shelf: [] };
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
    case "select-toolwindow-tab":
      selectToolWindowTab(msg.tab);
      if (msg.tab === "stash" && msg.root !== undefined) showFirstStashUnder(msg.root);
      break;
    case "set-commit-all":
      setCommitAllEnabled(msg.enabled);
      vscode.postMessage({ type: "commit-all-changed", enabled: state.commitAllEnabled });
      break;
    case "run-commit-and-push":
      doCommitAndPush();
      break;
    case "staged-files-updated": {
      // CommitProgressPanel clears its error when the inclusion changes.
      const stagedSignature = (files: FileChange[]) =>
        files.map((file) => `${file.status}:${file.path}`).sort().join("\n");
      if (stagedSignature(state.staged) !== stagedSignature(msg.staged)) {
        state.commitCheckError = null;
        // The checked changes changed (VFS_CHANGES / inclusion): run the checks again.
        resetCommitChecksResult();
      }
      state.staged = msg.staged;
      state.unstaged = msg.unstaged;
      state.repoRoots = Array.isArray(msg.roots) ? msg.roots : [];
      state.scopes = Array.isArray(msg.scopes) ? msg.scopes : [];
      {
        // GitStageRootInclusionModel.updateInclusion: a root staged again is included again.
        const stagedRoots = new Set(stagedRootPaths());
        state.excludedRoots = state.excludedRoots.filter((root) => stagedRoots.has(root));
      }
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
      // A failure is reported by the extension's notification.
      if (!msg.error && state.statusLoaded && request.shouldStage !== undefined) {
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
      recentCommitsAnswered = msg.requestId ?? recentCommitsRequest;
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
        // The inclusion goes back to the active changelist's changes.
        state.clInclusion = pathRecord();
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
    case "commit-checks-failed":
      // NonModalCommitWorkflowHandler.reportCommitCheckFailure + EARLY_FAILED.
      submittedCommit = null;
      setCommitInProgress(false);
      state.commitCheckProblems = msg.problems;
      state.skipCommitChecks = true;
      updateCommitStatusRow();
      break;
    case "include-only-in-commit": {
      // CommitChangeListDialog / ChangesViewCommitWorkflowHandler.activate(changes): the files, under them for a folder.
      const all = [...new Set([...state.staged, ...state.unstaged].map((file) => file.path))];
      const chosen = new Set(all.filter((filePath) => msg.paths.some((target: string) => filePath === target || filePath.startsWith(`${target}/`))));
      setIncludedInCommit(all.filter((filePath) => !chosen.has(filePath)), false);
      setIncludedInCommit([...chosen], true);
      (document.getElementById("commit-message") as HTMLTextAreaElement | null)?.focus();
      break;
    }
    case "message-history":
      state.messageHistory = msg.history.slice(0, MAX_STORED_MESSAGES);
      saveState();
      updateCommitStatusRow();
      break;
    case "show-rollback-dialog":
      showRollbackChangesDialog([...new Set([...state.staged, ...state.unstaged].map((file) => file.path))], null);
      break;
    case "focus-commit-message": {
      // ChangesViewCommitPanel.activate: commitMessage.requestFocusInMessage()
      const textarea = document.getElementById("commit-message") as HTMLTextAreaElement | null;
      textarea?.focus();
      break;
    }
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
      reconcileSavedSelection();
      renderSavedWorkArea();
      break;
    case "apply-patch-dialog":
      showApplyPatchDialog(msg.title, msg.files, msg.patchPath, msg.error);
      break;
    case "show-unshelve-dialog": {
      const shelf = state.shelves.find((entry) => entry.id === msg.id);
      if (shelf) showUnshelveDialog(shelf, msg.filePaths);
      break;
    }
    case "select-file-in-tree": {
      const container = document.getElementById("file-lists");
      const row = container && [...container.querySelectorAll<HTMLElement>(".file-item")].find((candidate) => candidate.dataset.path === msg.path);
      if (container && row) selectFileRow(container, row, msg.path, row.dataset.staged === "true");
      break;
    }
    case "local-patch-settings":
      showLocalPatchSettingsDialog(msg);
      break;
    case "patch-path-picked": {
      const input = document.querySelector<HTMLInputElement>(msg.kind === "file" ? "#cp-patch-file" : "#cp-patch-base");
      if (input) input.value = msg.path;
      break;
    }
    case "commit-message-template":
      if (msg.template && (!state.commitMessage || msg.replace)) {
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
      reconcileSavedSelection();
      renderSavedWorkArea();
      break;
    case "stash-changes-loaded":
      if (state.stashChanges?.requestId !== msg.requestId) break;
      state.stashChanges = { hash: msg.hash, requestId: msg.requestId, loading: false, groups: msg.groups, error: msg.error };
      renderStashArea();
      // The stash's split diff preview shows its first change until a file is selected.
      if (state.savedWorkTab === "stash" && state.stashPreviewDiff && isHorizontalView() && state.savedSelection.stash.length === 0) {
        const first = savedSelectedFiles("stash", true)[0];
        if (first) openSavedDiff("stash", [first], { preview: true });
      }
      break;
    case "stash-dialog-info":
      stashDialogInfo?.(msg);
      break;
    case "operation-state": {
      state.operationState = msg.state;
      // GitMergeCommitMessagePolicy (a DefaultCommitMessagePolicy, enabled with a single Git
      // repository) gives Git's prepared MERGE_MSG to both GitStageCommitMessagePolicy and the
      // changelist policies (AbstractCommitMessagePolicy.getCommitMessageFromProvider); the
      // DelayedMessageController saves the draft it replaces and restores it afterwards.
      const prepared = state.repoRoots.length <= 1 ? msg.state.message : undefined;
      if (prepared && state.commitMessage !== prepared && prefilledOperationMessage !== prepared) {
        if (prefilledOperationMessage === null || state.commitMessage !== prefilledOperationMessage) {
          draftBeforeOperationMessage = state.commitMessage;
        }
        setCommitMessageDraft(prepared);
        prefilledOperationMessage = prepared;
      } else if (!prepared && prefilledOperationMessage) {
        // tryRestoreCommitMessage: only while the message is still the disposable one.
        if (state.commitMessage === prefilledOperationMessage) setCommitMessageDraft(draftBeforeOperationMessage ?? "");
        prefilledOperationMessage = null;
        draftBeforeOperationMessage = null;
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
      if (state.changelistMode) updateCommitStatusRow();
      break;
    case "changes-frozen":
      state.frozenReason = msg.reason ?? null;
      renderFileLists();
      break;
    case "show-move-lines-dialog":
      showMoveToChangelistDialog([msg.filePath], {
        lines: { ranges: msg.ranges, affected: msg.affected, sameFile: msg.sameFile },
      });
      break;
    case "commit-view-settings":
      state.showDiffOnDoubleClick = msg.showDiffOnDoubleClick;
      state.previewDiff = msg.previewDiff;
      state.stashPreviewDiff = msg.stashPreviewDiff;
      state.messageInspections = msg.messageInspections;
      updatePreviewDiffButtons();
      break;
    case "local-changes-mode":
      if (state.changelistMode === msg.changelists) break;
      state.changelistMode = msg.changelists;
      state.selectedFileKeys = [];
      state.selectedFile = null;
      state.selectedNodeKey = null;
      renderFileLists();
      updateChangesToolbarState();
      updateCommitStatusRow();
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
  updatePreviewDiffButtons();
});

/** ReformatCommitMessageAction on the message editor; the caret stays at its offset. */
function reformatCommitMessageDraft(textarea: HTMLTextAreaElement): void {
  const reformatted = reformatCommitMessage(textarea.value, state.messageInspections);
  if (reformatted === textarea.value) return;
  const caret = textarea.selectionStart;
  // execCommand keeps the edit undoable (⌘Z) like IntelliJ's command.
  textarea.select();
  if (!document.execCommand?.("insertText", false, reformatted)) textarea.value = reformatted;
  textarea.setSelectionRange(Math.min(caret, reformatted.length), Math.min(caret, reformatted.length));
  setCommitMessageDraft(reformatted);
}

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
          <button class="icon-btn" id="btn-toolbar-refresh" title="Refresh"><span class="codicon codicon-sync"></span></button>
          <button class="icon-btn" id="btn-toolbar-stage-all" title="Stage All Tracked"><span class="codicon codicon-add"></span></button>
          <button class="icon-btn" id="btn-toolbar-stash" title="Stash Silently"><span class="codicon codicon-git-stash"></span></button>
          <button class="icon-btn" id="btn-toolbar-rollback" title="Rollback… (${shortcutText("unstage")})" hidden><span class="codicon codicon-discard"></span></button>
          <button class="icon-btn" id="btn-toolbar-diff" title="Show Diff (${shortcutText("diff")})" hidden><span class="codicon codicon-diff"></span></button>
          <button class="icon-btn" id="btn-toolbar-changelists" title="Changelists" aria-haspopup="menu" hidden><span class="codicon codicon-list-unordered"></span></button>
          <button class="icon-btn" id="btn-toolbar-shelve" title="Shelve Silently (${IS_MAC ? "⇧⌃H" : "Ctrl+Shift+H"})" hidden><span class="codicon codicon-archive"></span></button>
          <button class="icon-btn" id="btn-toolbar-view-options" title="View Options" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-eye"></span></button>
          <button class="icon-btn" id="btn-toolbar-select-file" title="Select Opened File" hidden><span class="codicon codicon-target"></span></button>
          <button class="icon-btn" id="btn-toolbar-expand-all" title="Expand All"><span class="codicon codicon-unfold"></span></button>
          <button class="icon-btn" id="btn-toolbar-collapse-all" title="Collapse All"><span class="codicon codicon-fold"></span></button>
          <span class="toolbar-separator" id="preview-diff-separator" hidden></span>
          <button class="icon-btn" id="btn-toolbar-preview-diff" title="Preview Diff" aria-pressed="false" hidden><span class="codicon codicon-open-preview"></span></button>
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
            <button class="icon-btn commit-options-button" id="btn-commit-options" title="Show Commit Options (${shortcutText("options")})" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-settings-gear"></span></button>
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
  updatePreviewDiffButtons();
}

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || "");

type ShortcutId = "diff" | "stage" | "unstage" | "jumpToSource" | "delete" | "history" | "amend" | "commit" | "commitAndPush" | "options" | "checkin" | "reformat";

/**
 * IntelliJ default keymaps ($default / Mac OS X 10.5+). Shortcuts the host
 * editor already owns are left unbound: Ctrl+M on Windows/Linux toggles VS
 * Code's Tab focus mode.
 */
function shortcutText(id: ShortcutId): string {
  const mac: Record<ShortcutId, string> = {
    diff: "⌘D", stage: "⌥⌘A", unstage: "⌥⌘Z", jumpToSource: "⌘↓", delete: "⌦",
    history: "⌃M", amend: "⌃⌥M", commit: "⌘⏎", commitAndPush: "⌥⌘K", options: "⌃O", checkin: "⌘K", reformat: "⌥⌘L",
  };
  const other: Record<ShortcutId, string> = {
    diff: "Ctrl+D", stage: "Ctrl+Alt+A", unstage: "Ctrl+Alt+Z", jumpToSource: "F4", delete: "Delete",
    // $default.xml: Vcs.ShowMessageHistory "control M", ChangesView.ShowCommitOptions "control O".
    history: "Ctrl+M", amend: "Alt+M", commit: "Ctrl+Enter", commitAndPush: "Ctrl+Alt+K", options: "Ctrl+O", checkin: "Ctrl+K",
    reformat: "Ctrl+Alt+L",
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
      // $Delete: Delete (⌦, fn+⌫ on a Mac keyboard), plus ⌫ and ⌘⌫ in the macOS keymap; menus show the first, ⌦.
      if (event.altKey || event.shiftKey || event.ctrlKey) return false;
      if (key === "Delete") return !event.metaKey;
      return IS_MAC && key === "Backspace";
    case "history":
      return event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && (code === "KeyM" || key === "m");
    case "options":
      return event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && (code === "KeyO" || key === "o");
    case "checkin":
      return primary && !event.altKey && !event.shiftKey && !(IS_MAC && event.ctrlKey) && (code === "KeyK" || key === "k");
    case "amend":
      return IS_MAC
        ? event.ctrlKey && event.altKey && !event.metaKey && !event.shiftKey && code === "KeyM"
        : event.altKey && !event.ctrlKey && !event.shiftKey && (code === "KeyM" || key === "m");
    case "commit":
      // CommitActionsPanel.DEFAULT_COMMIT_ACTION_SHORTCUT: Ctrl+Enter, plus ⌘⏎ on macOS.
      return key === "Enter" && !event.altKey && !event.shiftKey && (event.ctrlKey || (IS_MAC && event.metaKey));
    case "commitAndPush":
      return primary && event.altKey && !event.shiftKey && (code === "KeyK" || key === "k");
    case "reformat":
      // Vcs.ReformatCommitMessage uses the ReformatCode shortcut: ⌥⌘L / Ctrl+Alt+L.
      return primary && event.altKey && !event.shiftKey && (code === "KeyL" || key === "l");
  }
}

function commitActionName(): string {
  // AbstractCommitWorkflowHandler.getDefaultCommitActionName: "Amend Anyway" / "{0} Anyway".
  if (state.amend) return state.skipCommitChecks ? "Amend Anyway" : "Amend Commit";
  const name = isCommitAllActive() ? "Commit All" : "Commit";
  return state.skipCommitChecks ? `${name} Anyway` : name;
}

/** NonModalCommitWorkflowHandler.resetCommitChecksResult */
function resetCommitChecksResult(): void {
  state.commitCheckProblems = [];
  state.skipCommitChecks = false;
}

function commitAndPushActionName(): string {
  return state.amend ? "Amend Commit and Push…" : "Commit and Push…";
}

/** RepositoryColors.NEW_UI_REPOSITORY_COLORS (index.css --repo-color-N). */
const REPOSITORY_COLOR_COUNT = 14;

/** Group By ▸ Repository: available only when the view has several roots. */
function isRepositoryGrouping(): boolean {
  return state.repoRoots.length > 1 && state.groupByRepository;
}

/** The innermost root holding the file; a submodule's own change (its gitlink) stays with the parent. */
function rootOfFile(filePath: string): CommitRootInfo | undefined {
  let best: CommitRootInfo | undefined;
  for (const root of state.repoRoots) {
    if ((root.path === "" || filePath.startsWith(`${root.path}/`)) && (!best || root.path.length > best.path.length)) {
      best = root;
    }
  }
  return best;
}

function rootRelativePath(filePath: string, root?: CommitRootInfo): string {
  return root?.path ? filePath.slice(root.path.length + 1) : filePath;
}

/** Inside a workspace folder of the view (not a non-project file). */
function isInScope(filePath: string): boolean {
  return state.scopes.length === 0 ||
    state.scopes.some((scope) => scope === "" || filePath === scope || filePath.startsWith(`${scope}/`));
}

/** GitStageTracker.State.stagedRoots (as CommitRootInfo.path). */
function stagedRootPaths(): string[] {
  if (state.repoRoots.length < 2) return [];
  const roots = new Set<string>();
  for (const file of state.staged) {
    if (file.status === "conflicted") continue;
    const root = rootOfFile(file.path);
    if (root) roots.add(root.path);
  }
  return [...roots];
}

/** GitStageTree.isInclusionEnabled: several roots, several of them staged, grouped by repository. */
function isRootInclusionEnabled(): boolean {
  return isRepositoryGrouping() && stagedRootPaths().length > 1;
}

/** GitStageCommitPanel.InclusionState.isCommitAll: nothing staged, tracked changes exist. */
/**
 * GitStageCommitPanel: isCommitAll = isCommitAllEnabled && stagedRoots.isEmpty() && changedRoots.isNotEmpty(),
 * where unmerged files count as changed (GitStageTracker.hasChangedFiles: any tracked status).
 */
function isCommitAllActive(): boolean {
  return !state.changelistMode && state.commitAllEnabled && !state.amend &&
    !state.staged.some((file) => file.status !== "conflicted") &&
    [...state.staged, ...state.unstaged].some((file) => file.status !== "untracked");
}

/** NonModalCommitWorkflowHandler.isReady: Commit stays enabled unless busy. */
function isCommitReady(): boolean {
  return state.statusLoaded && !state.committing &&
    state.operationRequestId === null && state.pendingPaths.length === 0 && !isAmendLoading();
}

function addToMessageHistory(message: string): void {
  if (!message.trim()) return;
  state.messageHistory = [message, ...state.messageHistory.filter((entry) => entry !== message)]
    .slice(0, MAX_STORED_MESSAGES);
  vscode.postMessage({ type: "message-history-changed", history: state.messageHistory });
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
  if (!state.stagingActionInvoked) {
    state.stagingActionInvoked = true;
    saveState();
  }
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

type StagingFile = FileChange & {
  __staged: boolean;
  __stageable?: boolean;
  /** Partial changelists: the inclusion key of a file shown in a changelist that holds some of its lines. */
  __inclusionKey?: string;
};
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
function buildDirTree<T extends { path: string }>(items: T[], pathOf: (item: T) => string = (item) => item.path): DirTreeNode<T> {
  const root: DirTreeNode<T> = { name: "", path: "", dirs: new Map(), items: [] };
  for (const item of items) {
    const parent = parentPathOf(pathOf(item));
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
    if (!isRepositoryGrouping()) return renderScopedFiles(files, groupId, depth, groupId);
    // RepositoryChangesGroupingPolicy: one node per root, by name.
    const byRoot = new Map<CommitRootInfo, StagingFile[]>();
    const rootless: StagingFile[] = [];
    for (const file of files) {
      const root = rootOfFile(file.path);
      if (root) byRoot.set(root, [...(byRoot.get(root) ?? []), file]);
      else rootless.push(file);
    }
    return [...byRoot.entries()]
      .sort(([left], [right]) => left.name.localeCompare(right.name))
      .map(([root, rootFiles]) => renderRepositoryNode(root, rootFiles, groupId, depth))
      .join("") + (rootless.length ? renderScopedFiles(rootless, groupId, depth, groupId) : "");
  };

  /** RepositoryChangesBrowserNode: color box, name, file count and current branch. */
  const renderRepositoryNode = (root: CommitRootInfo, files: StagingFile[], groupId: string, depth: number): string => {
    const key = `${groupId}:repo:${root.path}`;
    const nodeKey = `dir:${key}`;
    treeDirectoryKeys.push(key);
    treeNodeFiles.set(nodeKey, files.map(toTreeEntry));
    const collapsed = !!state.directoryCollapsed[key];
    const selected = state.selectedNodeKey === nodeKey;
    const stagePaths = files.filter((file) => file.__stageable !== false).map((file) => file.path);
    // GitStageTree.isInclusionEnabled: staged roots get a check box when several are staged.
    const inclusion = groupId === "__staged__" && isRootInclusionEnabled();
    const included = !state.excludedRoots.includes(root.path);
    return `
      <div class="dir-group repo-group">
        <div class="dir-group-header tree-node-row repo-node-row${selected ? " selected" : ""}" data-directory-key="${escapeHtml(key)}" data-node-key="${escapeHtml(nodeKey)}" role="treeitem" aria-level="${depth}" aria-expanded="${!collapsed}" aria-selected="${selected}" tabindex="-1" style="${treeRowStyle(depth)}">
          ${treeExpander(true, collapsed)}
          ${inclusion ? `<input type="checkbox" class="repo-include-check" data-root-path="${escapeHtml(root.path)}" ${included ? "checked" : ""} aria-label="${escapeHtml(`Commit ${root.name}`)}" tabindex="-1">` : ""}
          <span class="repo-color-box repo-color-${root.color % REPOSITORY_COLOR_COUNT}"></span>
          <span class="dir-group-name repo-node-name" title="${escapeHtml(root.path || root.name)}">${escapeHtml(root.name)}</span>
          <span class="stage-root-count">${formatNodeCount(files.length)}</span>
          ${root.branch ? `<span class="repo-branch-label">${escapeHtml(root.branch)}</span>` : ""}
          ${stagePaths.length > 0 ? renderStageOpButton(groupId, stagePaths, `files in ${root.name}`) : ""}
        </div>
        ${collapsed ? "" : `<div class="dir-group-files" role="group">${renderScopedFiles(files, groupId, depth + 1, `${groupId}:${root.path}`, root)}</div>`}
      </div>
    `;
  };

  /**
   * Files inside the workspace folders, then the ones outside them in their own
   * node with the Non-Project Files background (VfsPresentationUtil.getFileBackgroundColor).
   */
  const renderScopedFiles = (files: StagingFile[], groupId: string, depth: number, keyId: string, root?: CommitRootInfo): string => {
    const pathOf = (file: StagingFile) => rootRelativePath(file.path, root);
    const outside = state.scopes.length > 0 ? files.filter((file) => !isInScope(file.path)) : [];
    if (outside.length === 0) return renderModule(files, groupId, depth, keyId, pathOf, root);
    const inside = files.filter((file) => isInScope(file.path));
    const key = `${keyId}:__outside__`;
    const nodeKey = `dir:${key}`;
    treeDirectoryKeys.push(key);
    treeNodeFiles.set(nodeKey, outside.map(toTreeEntry));
    const collapsed = !!state.directoryCollapsed[key];
    const selected = state.selectedNodeKey === nodeKey;
    const name = root?.name ?? baseNameOf(state.workspaceRoot ?? "");
    const stagePaths = outside.filter((file) => file.__stageable !== false).map((file) => file.path);
    return renderModule(inside, groupId, depth, keyId, pathOf, root) + `
      <div class="dir-group outside-project-group">
        <div class="dir-group-header tree-node-row${selected ? " selected" : ""}" data-directory-key="${escapeHtml(key)}" data-node-key="${escapeHtml(nodeKey)}" role="treeitem" aria-level="${depth}" aria-expanded="${!collapsed}" aria-selected="${selected}" tabindex="-1" style="${treeRowStyle(depth)}">
          ${treeExpander(true, collapsed)}
          <span class="codicon codicon-folder tree-node-icon"></span>
          <span class="dir-group-name">${escapeHtml(name)}</span>
          <span class="stage-root-count">${formatNodeCount(outside.length)}</span>
          ${stagePaths.length > 0 ? renderStageOpButton(groupId, stagePaths, `files in ${name}`) : ""}
        </div>
        ${collapsed ? "" : `<div class="dir-group-files" role="group">${renderPlainFiles(outside, groupId, depth + 1, key, pathOf)}</div>`}
      </div>
    `;
  };

  /**
   * ModuleChangesGroupingPolicy: the project files under their module node
   * (the root's / workspace folder's name, AllIcons.Nodes.Module), with a
   * counter and the stage button like a directory.
   */
  const renderModule = (
    files: StagingFile[], groupId: string, depth: number, keyId: string, pathOf: (file: StagingFile) => string, root?: CommitRootInfo,
  ): string => {
    if (!state.groupByModule || files.length === 0) return renderPlainFiles(files, groupId, depth, keyId, pathOf);
    const name = root?.name ?? (baseNameOf(state.workspaceRoot ?? "") || "Project");
    const key = `${keyId}:__module__`;
    const nodeKey = `dir:${key}`;
    treeDirectoryKeys.push(key);
    treeNodeFiles.set(nodeKey, files.map(toTreeEntry));
    const collapsed = !!state.directoryCollapsed[key];
    const selected = state.selectedNodeKey === nodeKey;
    const stagePaths = files.filter((file) => file.__stageable !== false).map((file) => file.path);
    return `
      <div class="dir-group module-group">
        <div class="dir-group-header tree-node-row${selected ? " selected" : ""}" data-directory-key="${escapeHtml(key)}" data-node-key="${escapeHtml(nodeKey)}" role="treeitem" aria-level="${depth}" aria-expanded="${!collapsed}" aria-selected="${selected}" tabindex="-1" style="${treeRowStyle(depth)}">
          ${treeExpander(true, collapsed)}
          <span class="codicon codicon-folder tree-node-icon module-node-icon"></span>
          <span class="dir-group-name" title="${escapeHtml(root?.path || state.workspaceRoot || name)}">${escapeHtml(name)}</span>
          <span class="stage-root-count">${formatNodeCount(files.length)}</span>
          ${stagePaths.length > 0 ? renderStageOpButton(groupId, stagePaths, `files in ${name}`) : ""}
        </div>
        ${collapsed ? "" : `<div class="dir-group-files" role="group">${renderPlainFiles(files, groupId, depth + 1, key, pathOf)}</div>`}
      </div>
    `;
  };

  const renderPlainFiles = (
    files: StagingFile[], groupId: string, depth: number, keyId: string, pathOf: (file: StagingFile) => string,
  ): string => {
    if (!state.groupByDir) {
      return [...files]
        .sort((left, right) => pathOf(left).localeCompare(pathOf(right)))
        .map((file) => renderFileItem(file, file.__staged, {
          stageable: file.__stageable !== false, depth, showParentPath: true, changelist: state.changelistMode && groupId.startsWith("cl:") ? groupId.slice(3) : undefined,
        }))
        .join("");
    }
    return renderStatusDirectory(buildDirTree(files, pathOf), groupId, depth, keyId);
  };

  const renderStatusDirectory = (node: DirTreeNode<StagingFile>, groupId: string, depth: number, keyId = groupId): string => {
    const directories = [...node.dirs.values()]
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((child) => {
        const { node: directory, label } = compactDirectory(child);
        const key = `${keyId}:${directory.path}`;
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
            ${collapsed ? "" : `<div class="dir-group-files" role="group">${renderStatusDirectory(directory, groupId, depth + 1, keyId)}</div>`}
          </div>
        `;
      })
      .join("");
    const files = [...node.items]
      .sort((left, right) => baseNameOf(left.path).localeCompare(baseNameOf(right.path)))
      .map((file) => renderFileItem(file, file.__staged, {
        stageable: file.__stageable !== false, depth, showParentPath: false, changelist: state.changelistMode && groupId.startsWith("cl:") ? groupId.slice(3) : undefined,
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

  /**
   * ChangesListView: one node per changelist (the active one bold, its
   * comment as tooltip, a check box for its changes) and "Unversioned Files";
   * conflicts under "Merge Conflicts" with Resolve.
   */
  const renderChangelistNode = (id: string, name: string, files: StagingFile[], options: { active?: boolean; title?: string; frozen?: string | null } = {}): string => {
    const nodeKey = `group:${id}`;
    treeNodeFiles.set(nodeKey, files.map(toTreeEntry));
    const collapsed = !!state.changelistCollapsed[id];
    const expandable = files.length > 0;
    const selected = state.selectedNodeKey === nodeKey;
    const count = formatNodeCount(files.length);
    return `
      <div class="stage-root-group" data-changelist-target="${escapeHtml(id)}">
        <div class="stage-root-header tree-node-row${selected ? " selected" : ""}" data-group-id="${escapeHtml(id)}" data-node-key="${escapeHtml(nodeKey)}" role="treeitem" aria-level="1"${expandable ? ` aria-expanded="${!collapsed}"` : ""} aria-selected="${selected}" tabindex="-1" style="${treeRowStyle(1)}"${options.title ? ` title="${escapeHtml(options.title)}"` : ""}>
          ${treeExpander(expandable, collapsed)}
          ${files.length > 0 ? renderInclusionCheck(files.map((file) => file.__inclusionKey ?? file.path)) : ""}
          <span class="stage-root-name${options.active ? " changelist-active" : ""}">${escapeHtml(name || "<empty name>")}</span>
          ${count ? `<span class="stage-root-count">${count}</span>` : ""}
          ${options.frozen ? `<span class="changelist-frozen">${escapeHtml(options.frozen)}</span>` : ""}
        </div>
        ${!expandable || collapsed ? "" : `<div class="file-list stage-file-list" role="group">${renderStatusChildren(files, id, 2)}</div>`}
      </div>
    `;
  };

  const changelistRoots = (): string[] => {
    const { lists, unversioned, conflicted } = changelistGroups();
    const asFiles = (files: FileChange[]): StagingFile[] =>
      [...files].sort(byPath).map((file) => ({ ...file, __staged: false, __stageable: false }));
    return [
      renderKindNode({ id: "__conflicted__", name: "Merge Conflicts", files: asFiles(conflicted), stageable: false, resolve: true }),
      ...lists.map(({ list, files }) => renderChangelistNode(`cl:${list.id}`, list.name, asFiles(files).map((file) =>
        list.partial?.includes(file.path) ? { ...file, __inclusionKey: partialInclusionKey(file.path, list.id) } : file),
      // ChangesBrowserChangeListNode: a frozen ChangeListManager's reason after each changelist's name.
      { active: list.isDefault, title: list.comment, frozen: state.frozenReason })),
      unversioned.length > 0 ? renderChangelistNode("__unversioned__", "Unversioned Files", asFiles(unversioned)) : "",
      renderIgnoredNode(),
      renderAmendNode(),
    ];
  };

  const hasAnyChanges = conflicts.length + staged.length + unstaged.length + untracked.length > 0;
  const roots = state.changelistMode ? changelistRoots() : [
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
  // GitStagePanel.setDefaultEmptyText (stage.default.status), centered, with
  // stage.default.status.help until a staging action was used.
  container.innerHTML = rootsHtml || `
    <div class="stage-empty-state stage-empty-centered">
      <span>Nothing to commit, working tree is clean</span>
      ${state.stagingActionInvoked ? "" : '<button class="stage-help-link" id="btn-staging-help" type="button"><span class="codicon codicon-question"></span>Getting started with staging area</button>'}
    </div>
  `;
  container.querySelector("#btn-staging-help")?.addEventListener("click", () => vscode.postMessage({ type: "open-staging-area-help" }));

  // Changelists: inclusion check boxes (tri-state on nodes) and moving files by drag and drop.
  container.querySelectorAll<HTMLInputElement>(".cl-include-check").forEach((check) => {
    const paths = JSON.parse(check.dataset.paths ?? "[]") as string[];
    const included = paths.filter(isIncludedInCommit).length;
    check.checked = paths.length > 0 && included === paths.length;
    check.indeterminate = included > 0 && included < paths.length;
    const stop = (event: Event) => event.stopPropagation();
    check.addEventListener("mousedown", stop);
    check.addEventListener("click", stop);
    check.addEventListener("dblclick", stop);
    check.addEventListener("change", () => setIncludedInCommit(paths, check.checked));
  });
  container.querySelectorAll<HTMLElement>(".stage-root-group[data-changelist-target]").forEach((group) => {
    const target = group.dataset.changelistTarget ?? "";
    if (!target.startsWith("cl:")) return;
    group.addEventListener("dragover", (event) => {
      if (!(event as DragEvent).dataTransfer?.types.includes("application/x-intellij-git-files")) return;
      event.preventDefault();
      group.classList.add("stage-drop-active");
    });
    group.addEventListener("dragleave", (event) => {
      if (!group.contains((event as DragEvent).relatedTarget as Node | null)) group.classList.remove("stage-drop-active");
    });
    group.addEventListener("drop", (event) => {
      event.preventDefault();
      group.classList.remove("stage-drop-active");
      let dragged: Array<{ path?: string; changelists?: string[] }> = [];
      try {
        dragged = JSON.parse((event as DragEvent).dataTransfer?.getData("application/x-intellij-git-files") || "[]");
      } catch {
        return;
      }
      const filePaths = [...new Set(dragged.map((entry) => entry.path).filter((value): value is string => !!value))];
      const changelists = draggedChangelists(dragged);
      if (filePaths.length > 0) vscode.postMessage({ type: "changelist-move-files", filePaths, changelistId: target.slice(3), ...(changelists ? { changelists } : {}) });
    });
  });

  // The inclusion check box of a staged root (GitStageRootInclusionModel).
  container.querySelectorAll<HTMLInputElement>(".repo-include-check").forEach((check) => {
    const stop = (event: Event) => event.stopPropagation();
    check.addEventListener("mousedown", stop);
    check.addEventListener("click", stop);
    check.addEventListener("change", () => {
      const root = check.dataset.rootPath ?? "";
      state.excludedRoots = check.checked
        ? state.excludedRoots.filter((excluded) => excluded !== root)
        : [...state.excludedRoots, root];
      state.commitCheckError = null;
      updateCommitStatusRow();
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
  const renderAmendPlain = (depth: number) => state.groupByDir
    ? renderAmendFiles(buildDirTree(files), depth)
    : [...files].sort((left, right) => left.path.localeCompare(right.path))
      .map((file) => renderAmendFileItem(file, depth, true)).join("");
  // ModuleChangesGroupingPolicy applies under the amended commit's node too.
  const renderAmendModule = (): string => {
    const name = baseNameOf(state.workspaceRoot ?? "") || "Project";
    const key = "__amend__:__module__";
    const childKey = `dir:${key}`;
    treeDirectoryKeys.push(key);
    const moduleCollapsed = !!state.directoryCollapsed[key];
    const moduleSelected = state.selectedNodeKey === childKey;
    return `
      <div class="dir-group module-group">
        <div class="dir-group-header tree-node-row${moduleSelected ? " selected" : ""}" data-directory-key="${escapeHtml(key)}" data-node-key="${escapeHtml(childKey)}" role="treeitem" aria-level="2" aria-expanded="${!moduleCollapsed}" aria-selected="${moduleSelected}" tabindex="-1" style="${treeRowStyle(2)}">
          ${treeExpander(true, moduleCollapsed)}
          <span class="codicon codicon-folder tree-node-icon module-node-icon"></span>
          <span class="dir-group-name" title="${escapeHtml(state.workspaceRoot || name)}">${escapeHtml(name)}</span>
          <span class="stage-root-count">${formatNodeCount(files.length)}</span>
        </div>
        ${moduleCollapsed ? "" : `<div class="dir-group-files" role="group">${renderAmendPlain(3)}</div>`}
      </div>
    `;
  };
  const children = state.groupByModule && files.length > 0 ? renderAmendModule() : renderAmendPlain(2);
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
function activateFileRow(filePath: string, isStaged: boolean, doubleClick = false): void {
  const conflicted = [...state.staged, ...state.unstaged].some(
    (file) => file.path === filePath && file.status === "conflicted",
  );
  if (conflicted) {
    vscode.postMessage({ type: "merge-conflict", path: filePath });
    return;
  }
  // CommitView.ShowOnDoubleClick ▸ Source: OpenSourceUtil.openSourcesFrom (a deleted file has no source).
  if (doubleClick && !state.showDiffOnDoubleClick) {
    const deleted = [...state.staged, ...state.unstaged].some((file) => file.path === filePath && file.status === "deleted");
    if (!deleted) vscode.postMessage({ type: "open-files-in-editor", paths: [filePath] });
    return;
  }
  vscode.postMessage(buildCommitPanelDiffMessage(filePath, isStaged));
}

/**
 * The split diff preview is there while the view is horizontal
 * (ChangesViewContentManager.shouldHaveSplitterDiffPreview: not a vertical tool window).
 */
function isHorizontalView(): boolean {
  return window.innerWidth > window.innerHeight;
}

/** Preview Diff (ChangesView.SingleClickPreview / GitStagePanel.MyToggleDetailsAction) of the Commit and Stash tabs. */
function updatePreviewDiffButtons(): void {
  const horizontal = isHorizontalView();
  const button = document.getElementById("btn-toolbar-preview-diff");
  const separator = document.getElementById("preview-diff-separator");
  if (button) {
    button.hidden = !horizontal;
    button.classList.toggle("active", state.previewDiff);
    button.setAttribute("aria-pressed", String(state.previewDiff));
  }
  if (separator) separator.hidden = !horizontal;
  document.querySelectorAll<HTMLElement>('[data-saved-action="preview-diff"]').forEach((stashButton) => {
    stashButton.hidden = !horizontal;
    stashButton.classList.toggle("active", state.stashPreviewDiff);
    stashButton.setAttribute("aria-pressed", String(state.stashPreviewDiff));
  });
}

/** The diff preview follows the selected change (DiffPreview), keeping the focus in the tree. */
function previewSelectedChange(filePath: string, isStaged: boolean): void {
  if (!state.previewDiff || !isHorizontalView() || state.selectedFileKeys.length !== 1) return;
  const conflicted = [...state.staged, ...state.unstaged].some((file) => file.path === filePath && file.status === "conflicted");
  if (conflicted) return;
  vscode.postMessage({ ...buildCommitPanelDiffMessage(filePath, isStaged), preview: true });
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
  if (state.changelistMode) {
    showRollbackChangesDialog(currentTreeEntries().map((entry) => entry.path));
    return;
  }
  const { staged, unstaged } = classifyTreeEntries(currentTreeEntries());
  if (staged.length > 0) {
    requestStaging(staged, false);
  } else if (unstaged.length > 0) {
    vscode.postMessage({ type: "rollback-unstaged", paths: unstaged });
  }
}

function jumpToSourceFromTree(): void {
  const paths = [...new Set(currentTreeEntries().map((entry) => entry.path))];
  if (paths.length > 0) vscode.postMessage({ type: "open-files-in-editor", paths });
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
  if (state.changelistMode) {
    const paths = currentTreeEntries().map((entry) => entry.path);
    // ChangesTree: Space toggles the inclusion of the selection.
    if (event.key === " " && paths.length > 0) {
      event.preventDefault();
      setIncludedInCommit(paths, !paths.every(isIncludedInCommit));
      return;
    }
    // ChangesView.Move ⇧⌘M (Alt+Shift+M).
    if (event.key.toLowerCase() === "m" && event.shiftKey && (IS_MAC ? event.metaKey : event.altKey) && paths.length > 0) {
      event.preventDefault();
      showMoveToChangelistDialog(paths);
      return;
    }
    // ChangesView.Rename F2 on a changelist.
    const listId = row.dataset.nodeKey?.startsWith("group:cl:") ? row.dataset.nodeKey.slice("group:cl:".length) : undefined;
    if (event.key === "F2" && listId) {
      event.preventDefault();
      showChangelistDialog(state.changelists.find((list) => list.id === listId));
      return;
    }
  }
  // ChangesView.GroupBy.Directory / .Module of the tree: ⌃P / ⌃M (Mac OS X 10.5+), Ctrl+Alt+P /
  // Ctrl+Alt+M ($default.xml, where Ctrl+M is Vcs.ShowMessageHistory).
  const groupKey = event.code === "KeyP" || event.key === "p" ? "p" : event.code === "KeyM" || event.key === "m" ? "m" : undefined;
  if (groupKey && event.ctrlKey && !event.metaKey && event.altKey === !IS_MAC && !event.shiftKey) {
    event.preventDefault();
    if (groupKey === "p") state.groupByDir = !state.groupByDir;
    else state.groupByModule = !state.groupByModule;
    saveState();
    renderFileLists();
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
      } else if (row.classList.contains("ignored-file-item") && filePath) {
        vscode.postMessage({ type: "open-files-in-editor", paths: [filePath] });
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
      if (!event.ctrlKey && !event.metaKey && !event.shiftKey) previewSelectedChange(filePath, row.dataset.staged === "true");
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
      activateFileRow(filePath, isStaged, true);
    } else if (row.classList.contains("amend-file-item")) {
      openAmendFileDiff(row);
    } else if (row.classList.contains("ignored-file-item") && filePath) {
      vscode.postMessage({ type: "open-files-in-editor", paths: [filePath] });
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
      if (state.changelistMode) showChangelistContextMenu(event as MouseEvent, currentTreeEntries().map((entry) => entry.path));
      else showFileContextMenu(event as MouseEvent, filePath, isStaged);
      return;
    }
    if (state.changelistMode && row.dataset.nodeKey?.startsWith("group:")) {
      const id = row.dataset.nodeKey.slice("group:".length);
      if (id.startsWith("cl:") || id === "__unversioned__" || id === "__conflicted__") {
        selectNodeRow(container, row);
        const files = (treeNodeFiles.get(row.dataset.nodeKey) ?? []).map((entry) => entry.path);
        showChangelistContextMenu(event as MouseEvent, files, id.startsWith("cl:") ? id.slice(3) : undefined);
        return;
      }
    }
    if (row.classList.contains("ignored-file-item") && filePath) {
      // Git.Stage.Tree.Menu: of its actions only Delete and Jump to Source
      // apply to an ignored file.
      selectNodeRow(container, row);
      showIgnoredContextMenu(event as MouseEvent, [filePath], filePath);
      return;
    }
    // The Ignored Files node: the same menu for every ignored file.
    if (row.dataset.nodeKey === "group:__ignored__" || row.dataset.nodeKey?.startsWith("__ignored__:")) {
      const prefix = row.dataset.nodeKey.startsWith("__ignored__:") ? `${row.dataset.nodeKey.slice("__ignored__:".length)}/` : "";
      const files = state.ignoredFiles.filter((file) => file.startsWith(prefix));
      if (files.length === 0) return;
      selectNodeRow(container, row);
      showIgnoredContextMenu(event as MouseEvent, files);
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
    const rowList = state.changelistMode ? rowChangelist(row) : undefined;
    if (rowList && !(selectedRowChangelists.get(fileSelectionKey(filePath, isStaged))?.has(rowList) ?? true)) {
      selectFileRow(container, row, filePath, isStaged, false);
    }
    const dragged = state.selectedFileKeys
      .map(parseFileSelectionKey)
      .filter((entry): entry is { path: string; staged: boolean } => !!entry)
      .map((entry) => ({ ...entry, changelists: [...(selectedRowChangelists.get(fileSelectionKey(entry.path, entry.staged)) ?? [])] }));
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
  const rowList = state.changelistMode ? rowChangelist(row) : undefined;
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
      if (!modifiers.additive) selectedRowChangelists.clear();
      for (const candidate of rows.slice(start, end + 1)) {
        const list = state.changelistMode ? rowChangelist(candidate) : undefined;
        const candidateKey = fileSelectionKey(candidate.dataset.path || "", candidate.dataset.staged === "true");
        if (list) selectedRowChangelists.set(candidateKey, new Set([...(selectedRowChangelists.get(candidateKey) ?? []), list]));
      }
    } else {
      state.selectedFileKeys = [key];
      state.selectionAnchorKey = key;
      selectedRowChangelists.clear();
      if (rowList) selectedRowChangelists.set(key, new Set([rowList]));
    }
  } else if (modifiers.additive) {
    const lists = selectedRowChangelists.get(key);
    if (state.selectedFileKeys.includes(key) && (!rowList || !lists || lists.has(rowList))) {
      // The row itself is deselected (the file stays selected by its rows under other changelists).
      lists?.delete(rowList ?? "");
      if (!lists || lists.size === 0) {
        selectedRowChangelists.delete(key);
        state.selectedFileKeys = state.selectedFileKeys.filter(
          (selectedKey) => selectedKey !== key,
        );
      }
    } else {
      if (!state.selectedFileKeys.includes(key)) state.selectedFileKeys = [...state.selectedFileKeys, key];
      if (rowList) selectedRowChangelists.set(key, new Set([...(lists ?? []), rowList]));
    }
    state.selectionAnchorKey = key;
  } else {
    state.selectedFileKeys = [key];
    state.selectionAnchorKey = key;
    selectedRowChangelists.clear();
    if (rowList) selectedRowChangelists.set(key, new Set([rowList]));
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
    // A file under several changelists: only the rows picked are selected (ChangeListChange).
    const lists = selectedRowChangelists.get(candidateKey);
    const candidateList = state.changelistMode ? rowChangelist(candidate) : undefined;
    const selected = state.selectedFileKeys.includes(candidateKey) && (!lists || !candidateList || lists.has(candidateList));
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
  const entries = currentTreeEntries();
  if (entries.length > 1) {
    openTreeDiff(entries, state.selectedFile);
    return;
  }
  const selected = state.selectedFile ?? entries[0];
  if (!selected) return;
  vscode.postMessage(
    buildCommitPanelDiffMessage(selected.path, selected.staged),
  );
}

/**
 * GitStageDiffAction: a selected node stands for every file under it, and the
 * diff steps through all of them (conflicts open in the merge window instead).
 */
function openTreeDiff(entries: TreeEntry[], lead: TreeEntry | null, beside = false): void {
  const files = entries.filter((entry) =>
    !state.unstaged.some((file) => file.path === entry.path && file.status === "conflicted") || entry.staged);
  if (files.length <= 1) {
    const only = files[0] ?? lead;
    if (only) vscode.postMessage({ ...buildCommitPanelDiffMessage(only.path, only.staged), beside });
    return;
  }
  // The lead selection opens first.
  const ordered = lead ? [...files].sort((a, b) =>
    Number(b.path === lead.path && b.staged === lead.staged) - Number(a.path === lead.path && a.staged === lead.staged)) : files;
  vscode.postMessage({
    type: "open-diffs",
    // The multi-file diff editor adds "(N files)" itself.
    title: "Diff",
    diffs: ordered.map((entry) => {
      const { type: _type, title: _title, ...diff } = buildCommitPanelDiffMessage(entry.path, entry.staged);
      return diff;
    }),
    beside,
  });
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
  const stageAllButton = document.getElementById(
    "btn-toolbar-stage-all",
  ) as HTMLButtonElement | null;
  const stashButton = document.getElementById("btn-toolbar-stash") as HTMLButtonElement | null;
  // GitStashSilentlyAction: enabled while a tracked file has changes.
  if (stashButton) {
    stashButton.disabled = !state.statusLoaded ||
      !(state.staged.length > 0 || state.unstaged.some((file) => file.status !== "untracked"));
  }
  // ChangesViewToolbar (changelists) instead of Stage All Tracked / Stash Silently.
  // ChangesViewToolbar.Shared: ChangesView.SelectFile before Expand All.
  const changelistButtons = ["btn-toolbar-rollback", "btn-toolbar-diff", "btn-toolbar-changelists", "btn-toolbar-shelve", "btn-toolbar-select-file"];
  for (const id of changelistButtons) {
    const button = document.getElementById(id) as HTMLButtonElement | null;
    if (button) button.hidden = !state.changelistMode;
  }
  if (stageAllButton) stageAllButton.hidden = state.changelistMode;
  if (stashButton) stashButton.hidden = state.changelistMode;
  if (state.changelistMode) {
    const hasTracked = [...state.staged, ...state.unstaged].some((file) => file.status !== "untracked" && file.status !== "conflicted");
    for (const id of ["btn-toolbar-rollback", "btn-toolbar-shelve"]) {
      const button = document.getElementById(id) as HTMLButtonElement | null;
      if (button) button.disabled = !hasTracked;
    }
  }
  // TreeExpandAll/CollapseAll: disabled while the tree has no nodes.
  const empty = !document.querySelector("#file-lists [role=\"treeitem\"]");
  for (const id of ["btn-toolbar-expand-all", "btn-toolbar-collapse-all"]) {
    const button = document.getElementById(id) as HTMLButtonElement | null;
    if (button) button.disabled = empty;
  }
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
        // The diff the hunk was taken from: the extension applies it only to that very diff.
        expectedDiff: state.hunkDiffText ?? undefined,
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
  options: { stageable?: boolean; depth?: number; showParentPath?: boolean; changelist?: string } = {},
): string {
  const statusClass = `status-${file.status}`;
  const fileName = baseNameOf(file.path);
  const parentPath = parentPathOf(file.path);
  const selectionKey = fileSelectionKey(file.path, isStaged);
  const rowLists = selectedRowChangelists.get(selectionKey);
  const selected = state.selectedFileKeys.includes(selectionKey) && (!rowLists || !options.changelist || rowLists.has(options.changelist));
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
    <div class="file-item tree-node-row ${statusClass}${isStaged ? " staged" : ""}${selected ? " selected" : ""}${pending ? " pending" : ""}" data-path="${escapeHtml(file.path)}" data-staged="${isStaged}"${options.changelist ? ` data-changelist="${escapeHtml(options.changelist)}"` : ""} draggable="${stageable || state.changelistMode}" tabindex="-1" role="treeitem" aria-level="${depth}" aria-selected="${selected}" aria-label="${escapeHtml(`${file.path}, ${statusLabel}${conflictType ? `, ${conflictType}` : ""}${oldPathText}`)}" style="${treeRowStyle(depth)}">
      <span class="tree-indent-spacer"></span>
      ${state.changelistMode && file.status !== "conflicted" ? renderInclusionCheck([(file as StagingFile).__inclusionKey ?? file.path]) : ""}
      <span class="file-type-icon">${state.repoRoots.some((root) => root.path === file.path)
        // A submodule's own change shows as its directory (GitSubmoduleContentRevision.getFile).
        ? '<span class="codicon codicon-folder"></span>'
        : getCommitFileIcon(fileName)}</span>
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
  // SavedPatchesComponents: Apply has the commit shortcut in the Stash / Shelf tab.
  if (state.savedWorkTab && matchesShortcut(event, "commit")) {
    event.preventDefault();
    applySavedPatch(state.savedWorkTab, false);
    return;
  }
  const commitTab = document.getElementById("commit-tab-panel");
  if (!commitTab || commitTab.hidden) return;
  if (matchesShortcut(event, "commit")) {
    event.preventDefault();
    doCommit();
  } else if (matchesShortcut(event, "reformat") && target?.id === "commit-message") {
    event.preventDefault();
    event.stopPropagation();
    reformatCommitMessageDraft(target as HTMLTextAreaElement);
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
      // Not forwarded to the workbench (Ctrl+M / Ctrl+O are VS Code commands there).
      event.stopPropagation();
      showMessageHistoryPopup(button);
    }
  } else if (matchesShortcut(event, "checkin")) {
    // CheckinProject in the Commit view: ChangesViewCommitPanel.activate focuses the message.
    event.preventDefault();
    event.stopPropagation();
    (document.getElementById("commit-message") as HTMLTextAreaElement | null)?.focus();
  } else if (matchesShortcut(event, "options")) {
    // ChangesView.ShowCommitOptions
    const button = document.getElementById("btn-commit-options") as HTMLButtonElement | null;
    if (button) {
      event.preventDefault();
      event.stopPropagation();
      button.click();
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

  // ChangesViewToolbar in changelists mode.
  const selectionOrIncluded = () => {
    const selected = currentTreeEntries().map((entry) => entry.path);
    return selected.length > 0 ? selected : includedChangelistPaths();
  };
  document.getElementById("btn-toolbar-rollback")?.addEventListener("click", () => {
    const selected = currentTreeEntries().map((entry) => entry.path);
    // Nothing selected: the included changes, each file with its included changelists' lines.
    if (selected.length > 0) showRollbackChangesDialog(selected);
    else showRollbackChangesDialog(includedChangelistPaths(), includedPartialChangelists() ?? null);
  });
  document.getElementById("btn-toolbar-diff")?.addEventListener("click", () => openSelectedFileDiff());
  document.getElementById("btn-toolbar-changelists")?.addEventListener("click", (event) => {
    // ChangeListActionGroup: New / Edit / Delete / Set Active / Move to Another Changelist.
    const nodeKey = state.selectedNodeKey ?? "";
    const list = nodeKey.startsWith("group:cl:") ? state.changelists.find((candidate) => candidate.id === nodeKey.slice("group:cl:".length)) : undefined;
    const files = currentTreeEntries().map((entry) => entry.path).filter((filePath) => changelistChange(filePath)?.status !== "untracked");
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    showContextMenu(rect.left, rect.bottom, [
      { label: "New Changelist…", icon: "+", action: () => showChangelistDialog(undefined, files) },
      { label: "Edit Changelist…", icon: "✎", kbd: "F2", disabled: !list, action: () => list && showChangelistDialog(list) },
      { label: "Delete Changelist", icon: "−", disabled: !list || (list.isDefault && state.changelists.length < 2), action: () => list && vscode.postMessage({ type: "delete-changelist-dialog", id: list.id }) },
      { label: "Set Active Changelist", disabled: !list || list.isDefault, action: () => list && vscode.postMessage({ type: "set-default-changelist", id: list.id }) },
      { label: "Move to Another Changelist…", disabled: files.length === 0, action: () => showMoveToChangelistDialog(files) },
    ]);
  });
  // ShelveSilentlyAction: the selected changes (or the active changelist's) under the list's name.
  document.getElementById("btn-toolbar-select-file")?.addEventListener("click", () => {
    vscode.postMessage({ type: "select-opened-file" });
  });
  document.getElementById("btn-toolbar-shelve")?.addEventListener("click", () => {
    const groups = changelistGroups();
    const selected = currentTreeEntries().map((entry) => entry.path).filter((filePath) => {
      const status = changelistChange(filePath)?.status;
      return status && status !== "untracked" && status !== "conflicted";
    });
    const active = groups.lists.find(({ list }) => list.isDefault) ?? groups.lists[0];
    const filePaths = selected.length > 0 ? selected : active?.files.map((file) => file.path) ?? [];
    if (filePaths.length === 0) return;
    const owner = state.changelists.find((list) => list.files.includes(filePaths[0])) ?? active?.list;
    // The active changelist's changes: of a file with lines in several, its lines only.
    const changelists = selected.length > 0 ? treeSelectionChangelists(filePaths) : active ? selectedChangelistsOf(filePaths, active.list.id) : undefined;
    vscode.postMessage({ type: "shelve-files", filePaths, name: owner?.name ?? "", ...(changelists ? { changelists } : {}) });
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

  // ChangesView.SingleClickPreview / GitStagePanel.MyToggleDetailsAction (VcsConfiguration.LOCAL_CHANGES_DETAILS_PREVIEW_SHOWN).
  document.getElementById("btn-toolbar-preview-diff")?.addEventListener("click", () => {
    state.previewDiff = !state.previewDiff;
    updatePreviewDiffButtons();
    vscode.postMessage({ type: "set-commit-view-setting", key: "commit.previewDiff", value: state.previewDiff });
    if (state.previewDiff && state.selectedFile) previewSelectedChange(state.selectedFile.path, state.selectedFile.staged);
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
  // Git.Stage.Ui.Settings: Group By ▸ Directory (Repository with several roots), Show ▸ Ignored Files.
  menu.innerHTML = `
    <div class="commit-popup-section-title">Group By</div>
    <label class="commit-popup-check-item">
      <input type="checkbox" id="vopt-group-dir" ${state.groupByDir ? "checked" : ""}>
      <span>Directory</span>
      <span class="menu-kbd">${IS_MAC ? "⌃P" : "Ctrl+Alt+P"}</span>
    </label>
    <label class="commit-popup-check-item">
      <input type="checkbox" id="vopt-group-module" ${state.groupByModule ? "checked" : ""}>
      <span>Module</span>
      <span class="menu-kbd">${IS_MAC ? "⌃M" : "Ctrl+Alt+M"}</span>
    </label>
    ${state.repoRoots.length > 1 ? `
      <label class="commit-popup-check-item">
        <input type="checkbox" id="vopt-group-repository" ${state.groupByRepository ? "checked" : ""}>
        <span>Repository</span>
      </label>
    ` : ""}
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

  menu.querySelector<HTMLInputElement>("#vopt-group-module")?.addEventListener("change", (ev) => {
    state.groupByModule = (ev.target as HTMLInputElement).checked;
    saveState();
    renderFileLists();
  });

  menu.querySelector<HTMLInputElement>("#vopt-group-repository")?.addEventListener("change", (ev) => {
    state.groupByRepository = (ev.target as HTMLInputElement).checked;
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

/** Git.Stage.ToggleCommitAll, in the view's options menu: the extension owns the menu entry. */
function setCommitAllEnabled(enabled: boolean): void {
  state.commitAllEnabled = enabled;
  state.commitCheckError = null;
  saveState();
  updateCommitStatusRow();
}

/** Changes the next commit includes: staged ones, or tracked ones for Commit All. */
function includedChanges(): FileChange[] {
  if (state.changelistMode) return includedChangelistPaths().map((filePath) => changelistChange(filePath)!).filter(Boolean);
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
  for (const file of state.changelistMode ? includedChanges() : state.staged.filter((change) => change.status !== "conflicted")) {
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
  // A repository without commits answers with an empty list: stop "Loading…" then.
  const awaited = loading ? requestRecentCommits() : 0;
  let close: () => void = () => undefined;
  const renderItems = () => {
    if (!menu.isConnected && refreshAmendTargetPopup === renderItems) {
      refreshAmendTargetPopup = null;
      return;
    }
    loading = loading && state.recentCommits.length === 0 && recentCommitsAnswered < awaited;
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
    } else if (state.commitCheckProblems.length > 0) {
      // CommitProgressPanel.FailuresPanel: warning icon, the problems with their "details" links.
      validationRow.classList.add("warning");
      validationRow.innerHTML = `<span class="codicon codicon-warning"></span><span class="commit-check-problems">${
        state.commitCheckProblems.map((problem) => `<span class="commit-check-problem">${escapeHtml(problem.text)}${
          problem.detailsLink && problem.detailsUrl
            ? ` <a href="#" class="commit-check-details" data-url="${escapeHtml(problem.detailsUrl)}">${escapeHtml(problem.detailsLink)}</a>`
            : ""}</span>`).join("")
      }</span>`;
      validationRow.querySelectorAll<HTMLAnchorElement>(".commit-check-details").forEach((link) => {
        link.addEventListener("click", (event) => {
          event.preventDefault();
          vscode.postMessage({ type: "open-commit-check-details", url: link.dataset.url ?? "" });
        });
      });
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
let recentCommitsAnswered = 0;

function requestRecentCommits(): number {
  // AmendCommitHandlerImpl.resolveAmendRoots: the roots of the included changes.
  const roots = stagedRootPaths().filter((root) => !state.excludedRoots.includes(root));
  vscode.postMessage({ type: "fetch-recent-commits", requestId: ++recentCommitsRequest, ...(roots.length > 0 ? { roots } : {}) });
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

function commitOptionsPayload(): { author?: string; signOff?: boolean; commitAll?: boolean; roots?: string[]; skipCommitChecks?: boolean; changes?: string[]; partial?: Record<string, string[]> } {
  const skipCommitChecks = state.skipCommitChecks || undefined;
  // NonModalCommitWorkflowHandler: the result is reset when a commit starts.
  resetCommitChecksResult();
  return {
    skipCommitChecks,
    author: state.author.trim() || undefined,
    signOff: state.signOff || undefined,
    // GitStageCommitter stages the tracked changes first (Commit All).
    commitAll: isCommitAllActive() || undefined,
    // Changelists: the included changes (ChangesViewCommitWorkflowHandler).
    changes: state.changelistMode ? includedChangelistPaths() : undefined,
    partial: state.changelistMode ? includedPartialChangelists() : undefined,
    // GitStagePanel.getIncludedRoots: the checked roots when the tree has check boxes.
    roots: !state.changelistMode && isRootInclusionEnabled()
      ? stagedRootPaths().filter((root) => !state.excludedRoots.includes(root))
      : undefined,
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
    (state.changelistMode ? includedChangelistPaths().length > 0 : state.staged.some((file) => file.status !== "conflicted"));
  const emptyMessage = !state.commitMessage.trim();
  // GitStageCommitProgressPanel: error.no.selected.roots.to.commit comes first.
  const emptyRoots = isRootInclusionEnabled() &&
    stagedRootPaths().every((root) => state.excludedRoots.includes(root));
  state.commitCheckError = emptyRoots
    ? "Select roots to commit"
    : hasConflicts
    ? "Resolve conflicts in order to commit"
    : !hasChanges && emptyMessage
      // VcsBundle error.no.changes.no.commit.message / error.no.changes.to.commit in changelists mode.
      ? state.changelistMode ? "Select files to commit and specify commit message" : "Stage files to commit and specify commit message"
      : !hasChanges
        ? state.changelistMode ? "Select files to commit" : "Stage files to commit"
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
      // The amend! commit holds the same changes a commit would.
      commitAll: options.commitAll,
      changes: options.changes,
      partial: options.partial,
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
    // File type icons, unrelated to the change (ChangesBrowserFilePathNode).
    case "ts":
    case "tsx":
    case "js":
    case "jsx":
      return '<span class="codicon codicon-file-code"></span>';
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
  vscode.postMessage({ type: "stash-drop", index, hash, root: stashRootOf(hash) });
}

/** The repository of a stash when the project has several roots. */
function stashRootOf(hash?: string): string | undefined {
  return state.stashes.find((stash) => stash.hash === hash)?.root;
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
    groupByModule: state.groupByModule,
    stagingActionInvoked: state.stagingActionInvoked,
    groupByRepository: state.groupByRepository,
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
    selectedStashHash: state.selectedStashHash,
    selectedShelfId: state.selectedShelfId,
    savedCollapsed: state.savedCollapsed,
    savedGroupByDir: state.savedGroupByDir,
    savedGroupByModule: state.savedGroupByModule,
    shelfGroupByDir: state.shelfGroupByDir,
    shelfGroupByModule: state.shelfGroupByModule,
    showRecycledShelves: state.showRecycledShelves,
    removeFilesFromShelf: state.removeFilesFromShelf,
    recentlyDeletedExpanded: state.recentlyDeletedExpanded,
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

  const hasShelf = shownShelves().length > 0 || deletedShelves().length > 0;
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

/** GitStashUIHandler.showStashes(root): SavedPatchesTree.showFirstUnderObject(provider, repository). */
function showFirstStashUnder(root: string | null): void {
  const stash = state.stashes.find((entry) => root === null || entry.root === undefined || entry.root === root);
  if (stash) selectSavedPatch("stash", stash.hash);
}

// ── Stash and Shelf tabs (SavedPatchesUi) ──

type SavedKind = "stash" | "shelf";
/** A file of the selected stash or shelf, with the revisions its diff compares. */
type SavedFile = FileChange & { group: number; leftRef: string; rightRef: string };
type SavedGroup = { tag?: string; files: SavedFile[] };

/** StashInfo.subject / branchName of "WIP on main: 1a2b3c4 subject" (GitStashUtils.loadStashStack). */
function stashPresentation(message: string): { subject: string; branch: string | null } {
  const colon = message.indexOf(":");
  if (colon < 0) return { subject: message.trim(), branch: null };
  const prefix = message.slice(0, colon).trim();
  // "^" + GitUtil.HASH_REGEX: the WIP commit's abbreviated hash.
  const subject = message.slice(colon + 1).trim().replace(/^[a-fA-F0-9]{7,64}/, "").trim();
  return { subject, branch: prefix.endsWith("(no branch)") ? null : prefix.split(" ").pop() || null };
}

/** VcsBundle saved.patch.created.on.date.at.time.tooltip. */
function savedPatchTooltip(name: string, value: number | string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return name;
  return `${name} created on ${date.toLocaleDateString()} at ${date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
}

function selectedStash(): StashEntry | undefined {
  return state.stashes.find((stash) => stash.hash === state.selectedStashHash);
}

function selectedShelf(): ShelfEntry | undefined {
  return state.shelves.find((shelf) => shelf.id === state.selectedShelfId);
}

/** ShelfProvider.mainLists, with the recycled ones while "Already Unshelved" is on (ShelfTreeAsyncModel). */
function shownShelves(): ShelfEntry[] {
  return state.shelves
    .filter((shelf) => !shelf.deleted && (state.showRecycledShelves || !shelf.recycled))
    .sort((a, b) => b.createdAt - a.createdAt);
}

/** ShelfProvider.deletedLists: the "Recently Deleted" node. */
function deletedShelves(): ShelfEntry[] {
  return state.shelves.filter((shelf) => shelf.deleted).sort((a, b) => b.createdAt - a.createdAt);
}

/** SavedPatchesChangesBrowser content: the files, or its empty text. */
function savedGroups(kind: SavedKind): { groups: SavedGroup[] | null; message?: string; error?: boolean } {
  if (kind === "shelf") {
    const shelf = selectedShelf();
    if (!shelf) return { groups: null, message: "Select stash or shelf to view files" };
    return { groups: [{ files: shelf.files.map((file) => ({ ...file, group: 0, leftRef: "", rightRef: "" })) }] };
  }
  const stash = selectedStash();
  if (!stash) return { groups: null, message: "Select stash or shelf to view files" };
  const loaded = state.stashChanges;
  if (!loaded || loaded.hash !== stash.hash || loaded.loading) return { groups: null, message: "Loading…" };
  if (loaded.error) return { groups: null, message: loaded.error, error: true };
  return {
    groups: loaded.groups.map((group, index) => ({
      tag: group.tag,
      files: group.files.map((file) => ({ ...file, group: index, leftRef: group.leftRef, rightRef: group.rightRef })),
    })),
  };
}

function requestStashChanges(hash: string): void {
  const requestId = ++nextRequestId;
  state.stashChanges = { hash, requestId, loading: true, groups: [] };
  vscode.postMessage({ type: "fetch-stash-changes", hash, requestId, root: stashRootOf(hash) });
}

/** Keeps the selection on entries that still exist after a list refresh. */
function reconcileSavedSelection(): void {
  if (state.selectedStashHash && !selectedStash()) {
    state.selectedStashHash = null;
    state.savedSelection.stash = [];
  }
  // SavedPatchesTree.restoreState: "if (tree.selectionCount == 0) TreeUtil.selectFirstNode(tree)"
  // (with several roots the first node is the repository row, which selects no stash).
  if (!state.selectedStashHash && state.stashes.length > 0 && new Set(state.stashes.map((stash) => stash.root)).size < 2 && state.stashes[0].root === undefined) {
    state.selectedStashHash = state.stashes[0].hash;
    state.savedSelection.stash = [];
  }
  if (state.selectedShelfId && (!selectedShelf() ||
      !(shownShelves().includes(selectedShelf()!) || (state.recentlyDeletedExpanded && selectedShelf()!.deleted)))) {
    state.selectedShelfId = null;
    state.savedSelection.shelf = [];
  }
  const stash = selectedStash();
  if (stash && state.stashChanges?.hash !== stash.hash) requestStashChanges(stash.hash);
}

function savedFileKey(file: { group: number; path: string }): string {
  return `${file.group}:${file.path}`;
}

/** The changes browser rows: tag, module and directory nodes, then the files. */
function renderSavedTree(kind: SavedKind, groups: SavedGroup[]): string {
  const rows: string[] = [];
  const selection = state.savedSelection[kind];
  const node = (key: string, depth: number, icon: string, label: string, count: number, title = label) => {
    const collapsed = !!state.savedCollapsed[key];
    rows.push(`<div class="saved-tree-row tree-node-row${selection.includes(key) ? " selected" : ""}" role="treeitem" aria-level="${depth}" aria-expanded="${!collapsed}" aria-selected="${selection.includes(key)}" data-node-key="${escapeHtml(key)}" tabindex="-1" style="${treeRowStyle(depth)}">
      ${treeExpander(true, collapsed)}
      ${icon}
      <span class="dir-group-name" title="${escapeHtml(title)}">${escapeHtml(label)}</span>
      <span class="stage-root-count">${formatNodeCount(count)}</span>
    </div>`);
    return collapsed;
  };
  const fileRow = (file: SavedFile, depth: number, showParentPath: boolean) => {
    const key = savedFileKey(file);
    const name = baseNameOf(file.path);
    const parent = parentPathOf(file.path);
    rows.push(`<div class="saved-tree-row saved-file-row tree-node-row status-${file.status}${selection.includes(key) ? " selected" : ""}" role="treeitem" aria-level="${depth}" aria-selected="${selection.includes(key)}" data-file-key="${escapeHtml(key)}" tabindex="-1" style="${treeRowStyle(depth)}">
      <span class="tree-indent-spacer"></span>
      <span class="file-type-icon">${getCommitFileIcon(name)}</span>
      <span class="file-path" title="${escapeHtml(file.path)}">
        <span class="file-basename">${escapeHtml(name)}</span>
        ${renderOriginText(file)}
        ${showParentPath && parent ? `<span class="file-dir">${escapeHtml(parent)}</span>` : ""}
      </span>
    </div>`);
  };
  const directory = (tree: DirTreeNode<SavedFile>, prefix: string, depth: number) => {
    for (const child of [...tree.dirs.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      const { node: dir, label } = compactDirectory(child);
      const collapsed = node(`${prefix}:dir:${dir.path}`, depth, '<span class="codicon codicon-folder tree-node-icon"></span>', label, dirTreeItems(dir).length, dir.path);
      if (!collapsed) directory(dir, prefix, depth + 1);
    }
    [...tree.items]
      .sort((a, b) => baseNameOf(a.path).localeCompare(baseNameOf(b.path)))
      .forEach((file) => fileRow(file, depth, false));
  };
  const moduleName = baseNameOf(state.workspaceRoot ?? "") || "Project";
  groups.forEach((group, index) => {
    if (group.files.length === 0) return;
    const prefix = `${kind}:${index}`;
    let depth = 1;
    // TreeModelBuilder.createTagNode for the index / untracked-files commits.
    if (group.tag) {
      if (node(`${prefix}:tag`, depth, "", group.tag, group.files.length)) return;
      depth++;
    }
    if (state.savedGroupByModule) {
      if (node(`${prefix}:module`, depth, '<span class="codicon codicon-folder tree-node-icon module-node-icon"></span>', moduleName, group.files.length, state.workspaceRoot ?? moduleName)) return;
      depth++;
    }
    if (state.savedGroupByDir) directory(buildDirTree(group.files), prefix, depth);
    else [...group.files].sort((a, b) => a.path.localeCompare(b.path)).forEach((file) => fileRow(file, depth, true));
  });
  return rows.join("");
}

/** Files of the changes browser selection (a node stands for every file under it), or all files. */
function savedSelectedFiles(kind: SavedKind, all = false): SavedFile[] {
  if (kind === "shelf") return shelfSelectedFiles(all);
  const files = (savedGroups(kind).groups ?? []).flatMap((group) => group.files);
  const selection = state.savedSelection[kind];
  if (all || selection.length === 0) return files;
  return files.filter((file) => selection.some((key) => {
    if (key === savedFileKey(file)) return true;
    const match = /^(?:stash|shelf):(\d+):(tag|module|dir:(.*))$/.exec(key);
    if (!match || Number(match[1]) !== file.group) return false;
    return match[3] === undefined || file.path.startsWith(`${match[3]}/`);
  }));
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Show Diff of saved files (SavedPatchesChangesBrowser.showDiff): the stash
 * against its base commit, a shelved file against its base revision;
 * `withLocal` compares the saved version (or the one before it) with the
 * working tree file.
 */
function openSavedDiff(kind: SavedKind, files: SavedFile[], options: { beside?: boolean; withLocal?: "after" | "before"; preview?: boolean } = {}): void {
  if (files.length === 0) return;
  if (kind === "shelf") {
    const shelf = selectedShelf();
    if (!shelf) return;
    vscode.postMessage({
      type: "open-shelf-diffs", id: shelf.id, filePaths: files.map((file) => file.path),
      beside: options.beside, withLocal: !!options.withLocal,
    });
    return;
  }
  const stash = selectedStash();
  if (!stash) return;
  // Paths of the view (the root's prefix first) so the diff runs in the stash's repository.
  const viewPath = (filePath: string) => (stash.root ? `${stash.root}/${filePath}` : filePath);
  const diffs = files.map((file) => ({ ...file, path: viewPath(file.path), oldPath: file.oldPath && viewPath(file.oldPath) })).map((file) => {
    const before = file.status === "added" ? "__empty__" : file.leftRef;
    const after = file.status === "deleted" ? "__empty__" : file.rightRef;
    return options.withLocal
      ? { filePath: file.path, leftFilePath: options.withLocal === "before" ? file.oldPath || file.path : file.path, rightFilePath: file.path, leftRef: options.withLocal === "before" ? before : after, rightRef: "__working__" }
      : { filePath: file.path, leftFilePath: file.oldPath || file.path, rightFilePath: file.path, leftRef: before, rightRef: after };
  });
  // GitBundle stash.editor.diff.preview.id.change.title: "Stash@{0}: mod.ts".
  const title = capitalize(stash.ref);
  if (diffs.length === 1) {
    vscode.postMessage({ type: "open-diff", ...diffs[0], title: `${title}: ${baseNameOf(files[0].path)}`, beside: options.beside, preview: options.preview });
  } else {
    vscode.postMessage({ type: "open-diffs", title, diffs, beside: options.beside });
  }
}

/** Apply / Pop of the bottom toolbar and the context menus. */
function applySavedPatch(kind: SavedKind, pop: boolean): void {
  if (kind === "stash") {
    const stash = selectedStash();
    if (stash) vscode.postMessage({ type: pop ? "stash-pop" : "stash-apply", index: stash.index, hash: stash.hash, root: stash.root });
  } else {
    const shelf = selectedShelf();
    if (shelf) vscode.postMessage(pop ? { type: "unshelve", id: shelf.id } : { type: "apply-shelf", id: shelf.id });
  }
}

function renderStashRow(stash: StashEntry): string {
  const { subject, branch } = stashPresentation(stash.message);
  const selected = stash.hash === state.selectedStashHash;
  return `<div class="saved-patch-row${selected ? " selected" : ""}" role="option" aria-selected="${selected}" data-saved-id="${escapeHtml(stash.hash)}" tabindex="${selected ? 0 : -1}" title="${escapeHtml(savedPatchTooltip(stash.ref, stash.date))}">
    <span class="saved-patch-name">${escapeHtml(subject || stash.ref)}</span>
    ${branch ? `<span class="saved-patch-branch"><span class="codicon codicon-tag"></span>${escapeHtml(branch)}</span>` : ""}
  </div>`;
}

/**
 * GitStashProvider with several roots: the stashes under their repository
 * (RepositoryChangesBrowserNode: color box, name, counter).
 */
function renderStashRows(): string[] {
  const roots = [...new Set(state.stashes.map((stash) => stash.root))];
  if (roots.length < 2 && roots[0] === undefined) return state.stashes.map(renderStashRow);
  return roots.flatMap((rootPath) => {
    const stashes = state.stashes.filter((stash) => stash.root === rootPath);
    const root = state.repoRoots.find((candidate) => candidate.path === rootPath);
    const key = `stashroot:${rootPath ?? ""}`;
    const collapsed = !!state.savedCollapsed[key];
    return [
      `<div class="saved-patch-group-row stash-root-row" role="presentation" data-saved-group="${escapeHtml(key)}" aria-expanded="${!collapsed}">
        ${treeExpander(true, collapsed)}${root ? `<span class="repo-color-box repo-color-${root.color % REPOSITORY_COLOR_COUNT}"></span>` : ""}<span class="saved-patch-name">${escapeHtml(root?.name ?? (rootPath || baseNameOf(state.workspaceRoot ?? "")))}</span><span class="stage-root-count">${stashes.length}</span>
      </div>`,
      ...(collapsed ? [] : stashes.map((stash) => renderStashRow(stash).replace('class="saved-patch-row', 'class="saved-patch-row saved-patch-nested'))),
    ];
  });
}

/** DateFormatUtil.formatPrettyDateTime (ShelvedListNode's date). */
function formatPrettyDateTime(timestamp: number, now: Date = new Date()): string {
  const date = new Date(timestamp);
  const delta = now.getTime() - date.getTime();
  if (delta >= 0 && delta <= 3660000) {
    const minutes = Math.round(delta / 60000);
    // UtilBundle date.format.minutes.ago: {0,choice,0#Moments|1#A minute|2#{0} minutes|60#1 hour} ago
    const amount = minutes >= 60 ? "1 hour" : minutes >= 2 ? `${minutes} minutes` : minutes === 1 ? "A minute" : "Moments";
    return `${amount} ago`;
  }
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(date, now)) return `Today ${time}`;
  if (sameDay(date, yesterday)) return `Yesterday ${time}`;
  return `${date.toLocaleDateString()} ${time}`;
}

/** Tree keys of the Shelf tab: a list, its module / directory nodes and files. */
const shelfNodeKey = (id: string) => `shelf:${id}`;
const shelfFileKey = (id: string, filePath: string) => `shelf:${id}|f:${filePath}`;

/** The selected list's files under the selected rows (a list node stands for all its files). */
function shelfSelectedFiles(all = false): SavedFile[] {
  const shelf = selectedShelf();
  if (!shelf) return [];
  const files: SavedFile[] = shelf.files.map((file) => ({ ...file, group: 0, leftRef: "", rightRef: "" }));
  const node = shelfNodeKey(shelf.id);
  const keys = state.savedSelection.shelf.filter((key) => key === node || key.startsWith(`${node}|`));
  if (all || keys.length === 0 || keys.includes(node)) return files;
  return files.filter((file) => keys.some((key) => {
    const rest = key.slice(node.length + 1);
    if (rest === `f:${file.path}` || rest === "module") return true;
    return rest.startsWith("dir:") && file.path.startsWith(`${rest.slice(4)}/`);
  }));
}

/**
 * The rows of ShelvedChangesViewManager's ShelfTree: each list (ShelvedListNode:
 * name, "N files", ", <date>"; collapsed until opened) with its files, then
 * "Recently Deleted" with the deleted lists.
 */
function renderShelfTreeRows(): string {
  const rows: string[] = [];
  const selection = state.savedSelection.shelf;
  const row = (key: string, depth: number, inner: string, extra = "", expandable?: boolean, collapsed?: boolean) => {
    const selected = selection.includes(key);
    rows.push(`<div class="saved-tree-row shelf-tree-row tree-node-row${selected ? " selected" : ""}${extra}" role="treeitem" aria-level="${depth}"${expandable ? ` aria-expanded="${!collapsed}"` : ""} aria-selected="${selected}" data-shelf-key="${escapeHtml(key)}" tabindex="-1" style="${treeRowStyle(depth)}">${expandable === undefined ? '<span class="tree-indent-spacer"></span>' : treeExpander(true, !!collapsed)}${inner}</div>`);
  };
  const moduleName = baseNameOf(state.workspaceRoot ?? "") || "Project";
  const fileRow = (shelf: ShelfEntry, file: FileChange, depth: number, flat: boolean) => {
    const name = baseNameOf(file.path);
    // ShelvedChangeNode: the file name in its status color, the directory greyed when flat ("/" for the root).
    row(shelfFileKey(shelf.id, file.path), depth, `<span class="file-type-icon">${getCommitFileIcon(name)}</span>
      <span class="file-path status-${file.status}" title="${escapeHtml(file.path)}"><span class="file-basename">${escapeHtml(name)}</span>${renderOriginText(file)}${flat ? `<span class="file-dir">${escapeHtml(parentPathOf(file.path) || "/")}</span>` : ""}</span>`, ` saved-file-row status-${file.status}`);
  };
  const groupNode = (key: string, depth: number, icon: string, label: string, count: number, title = label) => {
    const collapsed = !!state.savedCollapsed[key];
    row(key, depth, `${icon}<span class="dir-group-name" title="${escapeHtml(title)}">${escapeHtml(label)}</span><span class="stage-root-count">${formatNodeCount(count)}</span>`, "", true, collapsed);
    return collapsed;
  };
  const files = (shelf: ShelfEntry, depth: number) => {
    const node = shelfNodeKey(shelf.id);
    if (state.shelfGroupByModule) {
      if (groupNode(`${node}|module`, depth, '<span class="codicon codicon-folder tree-node-icon module-node-icon"></span>', moduleName, shelf.files.length, state.workspaceRoot ?? moduleName)) return;
      depth++;
    }
    if (!state.shelfGroupByDir) {
      [...shelf.files].sort((a, b) => baseNameOf(a.path).localeCompare(baseNameOf(b.path))).forEach((file) => fileRow(shelf, file, depth, true));
      return;
    }
    const directory = (tree: DirTreeNode<FileChange>, level: number) => {
      for (const child of [...tree.dirs.values()].sort((a, b) => a.name.localeCompare(b.name))) {
        const { node: dir, label } = compactDirectory(child);
        const collapsed = groupNode(`${node}|dir:${dir.path}`, level, '<span class="codicon codicon-folder tree-node-icon"></span>', label, dirTreeItems(dir).length, dir.path);
        if (!collapsed) directory(dir, level + 1);
      }
      [...tree.items].sort((a, b) => baseNameOf(a.path).localeCompare(baseNameOf(b.path))).forEach((file) => fileRow(shelf, file, level, false));
    };
    directory(buildDirTree(shelf.files), depth);
  };
  const list = (shelf: ShelfEntry, depth: number) => {
    const expanded = state.expandedShelfIds.includes(shelf.id);
    const grayed = shelf.recycled || shelf.deleted;
    row(shelfNodeKey(shelf.id), depth, `<span class="saved-patch-name${grayed ? " shelf-grayed" : ""}">${escapeHtml(shelf.name.trim() || "<empty name>")}</span><span class="shelf-node-info"><span class="stage-root-count">${formatNodeCount(shelf.files.length)}</span>, ${escapeHtml(formatPrettyDateTime(shelf.createdAt))}</span>`, " shelf-list-row", true, !expanded);
    if (expanded) files(shelf, depth + 1);
  };
  shownShelves().forEach((shelf) => list(shelf, 1));
  const deleted = deletedShelves();
  if (deleted.length > 0) {
    // VcsBundle shelve.recently.deleted.node, collapsed by default.
    row("shelf-deleted", 1, '<span class="saved-patch-name">Recently Deleted</span>', " shelf-list-row", true, !state.recentlyDeletedExpanded);
    if (state.recentlyDeletedExpanded) deleted.forEach((shelf) => list(shelf, 2));
  }
  return rows.join("");
}

/** The Shelf tab (ShelvedChangesViewManager): ShelvedChangesToolbar over the ShelfTree. */
function renderShelfView(): void {
  const container = document.getElementById("shelf-area");
  if (!container) return;
  const treeScroll = container.querySelector(".shelf-tree")?.scrollTop ?? 0;
  const focusedKey = container.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset?.shelfKey : undefined;
  const rows = renderShelfTreeRows();
  container.innerHTML = `
    <div class="saved-patches shelf-view" data-kind="shelf">
      <div class="changes-toolbar shelf-toolbar" role="toolbar" aria-label="Shelf">
        <button class="icon-btn" type="button" data-shelf-action="unshelve-silently" title="Unshelve Silently (${IS_MAC ? "⌥⌘U" : "Ctrl+Alt+U"})" ${selectedShelf() ? "" : "disabled"}><span class="codicon codicon-export"></span></button>
        <button class="icon-btn" type="button" data-shelf-action="view-options" title="View Options" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-eye"></span></button>
        <button class="icon-btn" type="button" data-shelf-action="expand" title="Expand All"><span class="codicon codicon-unfold"></span></button>
        <button class="icon-btn" type="button" data-shelf-action="collapse" title="Collapse All"><span class="codicon codicon-fold"></span></button>
      </div>
      <div class="saved-patches-tree shelf-tree" role="tree" aria-label="Shelf" aria-multiselectable="true">${rows || '<div class="saved-patches-empty">No shelved changes</div>'}</div>
    </div>
  `;
  const tree = container.querySelector<HTMLElement>(".shelf-tree");
  if (!tree) return;
  tree.scrollTop = treeScroll;
  const first = tree.querySelector<HTMLElement>(".shelf-tree-row.selected") ?? tree.querySelector<HTMLElement>(".shelf-tree-row");
  if (first) first.tabIndex = 0;
  if (focusedKey) [...tree.querySelectorAll<HTMLElement>(".shelf-tree-row")].find((row) => row.dataset.shelfKey === focusedKey)?.focus({ preventScroll: true });
  setupShelfViewHandlers(container, tree);
}

/** The list a tree key belongs to. */
function shelfIdOfKey(key: string): string | undefined {
  const match = /^shelf:([^|]*)/.exec(key);
  return match ? match[1] : undefined;
}

function toggleShelfNode(key: string): void {
  const id = shelfIdOfKey(key);
  if (key === "shelf-deleted") state.recentlyDeletedExpanded = !state.recentlyDeletedExpanded;
  else if (id !== undefined && key === shelfNodeKey(id)) {
    state.expandedShelfIds = state.expandedShelfIds.includes(id)
      ? state.expandedShelfIds.filter((entry) => entry !== id)
      : [...state.expandedShelfIds, id];
  } else state.savedCollapsed[key] = !state.savedCollapsed[key];
  saveState();
  renderShelfView();
}

function setupShelfViewHandlers(container: HTMLElement, tree: HTMLElement): void {
  const rowsOf = () => [...tree.querySelectorAll<HTMLElement>(".shelf-tree-row")];
  const keyOf = (row: HTMLElement) => row.dataset.shelfKey ?? "";
  const select = (row: HTMLElement, modifiers: { additive?: boolean; range?: boolean } = {}) => {
    const key = keyOf(row);
    const current = state.savedSelection.shelf;
    if (modifiers.range && current.length > 0) {
      const rows = rowsOf();
      const anchor = rows.findIndex((candidate) => keyOf(candidate) === current[current.length - 1]);
      const target = rows.indexOf(row);
      const [from, to] = anchor < target ? [anchor, target] : [target, anchor];
      state.savedSelection.shelf = [...new Set([...current, ...rows.slice(Math.max(0, from), to + 1).map(keyOf)])];
    } else if (modifiers.additive) {
      state.savedSelection.shelf = current.includes(key) ? current.filter((entry) => entry !== key) : [...current, key];
    } else {
      state.savedSelection.shelf = [key];
    }
    const id = shelfIdOfKey(key);
    if (id !== undefined) state.selectedShelfId = id;
    saveState();
    for (const candidate of rowsOf()) {
      const selected = state.savedSelection.shelf.includes(keyOf(candidate));
      candidate.classList.toggle("selected", selected);
      candidate.setAttribute("aria-selected", String(selected));
      candidate.tabIndex = candidate === row ? 0 : -1;
    }
    container.querySelector<HTMLButtonElement>('[data-shelf-action="unshelve-silently"]')?.toggleAttribute("disabled", !selectedShelf());
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: "nearest" });
  };
  const rowOf = (event: Event) => (event.target as HTMLElement).closest<HTMLElement>(".shelf-tree-row");
  tree.addEventListener("click", (event) => {
    const row = rowOf(event);
    if (!row) return;
    if ((event.target as HTMLElement).closest(".tree-expander")) {
      toggleShelfNode(keyOf(row));
      return;
    }
    select(row, { additive: event.metaKey || event.ctrlKey, range: event.shiftKey });
  });
  // Double-click toggles a list or group (getToggleClickCount), shows a file's diff.
  tree.addEventListener("dblclick", (event) => {
    const row = rowOf(event);
    if (!row || (event.target as HTMLElement).closest(".tree-expander")) return;
    event.preventDefault();
    if (row.hasAttribute("aria-expanded")) toggleShelfNode(keyOf(row));
    else openSavedDiff("shelf", savedSelectedFiles("shelf"));
  });
  tree.addEventListener("keydown", (event) => {
    const row = rowOf(event);
    if (!row) return;
    const rows = rowsOf();
    const index = rows.indexOf(row);
    const expandable = row.hasAttribute("aria-expanded");
    const expanded = row.getAttribute("aria-expanded") === "true";
    const shelf = selectedShelf();
    if (matchesShortcut(event, "diff") || (event.key === "Enter" && !expandable && !event.metaKey && !event.ctrlKey)) {
      event.preventDefault();
      openSavedDiff("shelf", savedSelectedFiles("shelf"));
    } else if (event.key === "Enter" && expandable) {
      event.preventDefault();
      toggleShelfNode(keyOf(row));
    } else if (matchesShortcut(event, "delete")) {
      event.preventDefault();
      if (shelf) dropSavedPatch("shelf");
    } else if (event.key === "F2") {
      event.preventDefault();
      if (shelf) vscode.postMessage({ type: "rename-shelf-dialog", id: shelf.id });
    } else if (event.key.toLowerCase() === "u" && event.shiftKey && (IS_MAC ? event.metaKey : event.ctrlKey)) {
      // ShelveChanges.UnshelveWithDialog ⇧⌘U (Ctrl+Shift+U).
      event.preventDefault();
      if (shelf) showUnshelveDialog(shelf);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = rows[index + (event.key === "ArrowDown" ? 1 : -1)];
      if (next) select(next, { range: event.shiftKey });
    } else if (event.key === "ArrowRight" && expandable) {
      event.preventDefault();
      if (!expanded) toggleShelfNode(keyOf(row));
      else if (rows[index + 1]) select(rows[index + 1]);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (expandable && expanded) toggleShelfNode(keyOf(row));
      else {
        const level = Number(row.getAttribute("aria-level"));
        const parent = rows.slice(0, index).reverse().find((candidate) => Number(candidate.getAttribute("aria-level")) < level);
        if (parent) select(parent);
      }
    }
  });
  tree.addEventListener("contextmenu", (event) => {
    const row = rowOf(event);
    if (!row) return;
    event.preventDefault();
    if (!state.savedSelection.shelf.includes(keyOf(row))) select(row);
    if (keyOf(row) === "shelf-deleted") return;
    showShelfContextMenu(event as MouseEvent);
  });
  container.querySelectorAll<HTMLButtonElement>("[data-shelf-action]").forEach((button) => {
    button.addEventListener("click", (event) => {
      switch (button.dataset.shelfAction) {
        case "unshelve-silently": {
          // UnshelveSilentlyAction: the selected lists / files, ShelveChangesManager.isRemoveFilesFromShelf.
          const shelf = selectedShelf();
          if (!shelf) break;
          const files = savedSelectedFiles("shelf");
          vscode.postMessage({
            type: "unshelve-changes", id: shelf.id,
            filePaths: files.length > 0 && files.length < shelf.files.length ? files.map((file) => file.path) : undefined,
            removeFromShelf: state.removeFilesFromShelf,
          });
          break;
        }
        case "view-options":
          showSavedViewOptions("shelf", event as MouseEvent);
          break;
        case "expand":
          state.expandedShelfIds = state.shelves.map((shelf) => shelf.id);
          if (deletedShelves().length > 0) state.recentlyDeletedExpanded = true;
          for (const key of Object.keys(state.savedCollapsed)) if (key.startsWith("shelf:")) delete state.savedCollapsed[key];
          saveState();
          renderShelfView();
          break;
        case "collapse":
          state.expandedShelfIds = [];
          state.recentlyDeletedExpanded = false;
          saveState();
          renderShelfView();
          break;
      }
    });
  });
  // Files dragged from the Commit tab are shelved.
  container.addEventListener("dragover", (event) => {
    if (!(event as DragEvent).dataTransfer?.types.includes("application/x-intellij-git-files")) return;
    event.preventDefault();
    container.classList.add("shelf-drop-active");
  });
  container.addEventListener("dragleave", () => container.classList.remove("shelf-drop-active"));
  container.addEventListener("drop", (event) => {
    event.preventDefault();
    container.classList.remove("shelf-drop-active");
    let filePaths: string[] = [];
    let changelists: Record<string, string[]> | undefined;
    try {
      const entries = JSON.parse((event as DragEvent).dataTransfer?.getData("application/x-intellij-git-files") || "[]") as Array<{ path?: string; changelists?: string[] }>;
      filePaths = [...new Set(entries.map((entry) => entry.path).filter((value): value is string => !!value))];
      changelists = draggedChangelists(entries);
    } catch {
      filePaths = [];
    }
    if (filePaths.length > 0) vscode.postMessage({ type: "shelve-file-dialog", filePaths, ...(changelists ? { changelists } : {}) });
  });
}

function renderSavedPatchesTab(kind: SavedKind): void {
  if (kind === "shelf") {
    renderShelfView();
    return;
  }
  const container = document.getElementById(kind === "stash" ? "stash-area" : "shelf-area");
  if (!container) return;
  const listScroll = container.querySelector(".saved-patches-list")?.scrollTop ?? 0;
  const treeScroll = container.querySelector(".saved-patches-tree")?.scrollTop ?? 0;
  const focused = container.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
  const focusedId = focused?.dataset.savedId;
  const focusedKey = focused?.dataset.fileKey ?? focused?.dataset.nodeKey;
  const hasSelection = kind === "stash" ? !!selectedStash() : !!selectedShelf();
  const content = savedGroups(kind);
  const tree = content.groups ? renderSavedTree(kind, content.groups) : "";
  // The Shelf tab has its own tree (renderShelfView).
  const rows = renderStashRows();
  container.innerHTML = `
    <div class="saved-patches" data-kind="${kind}">
      <div class="saved-patches-list" role="listbox" aria-label="${kind === "stash" ? "Stashes" : "Shelves"}">${rows.join("")}</div>
      <div class="saved-patches-changes">
        <div class="saved-patches-toolbar" role="toolbar" aria-label="Changes">
          <button class="icon-btn" type="button" data-saved-action="diff" title="Show Diff (${shortcutText("diff")})" ${tree ? "" : "disabled"}><span class="codicon codicon-diff"></span></button>
          ${kind === "stash" ? '<button class="icon-btn" type="button" data-saved-action="preview-diff" title="Preview Diff" aria-pressed="false" hidden><span class="codicon codicon-open-preview"></span></button>' : ""}
          <span class="saved-patches-toolbar-separator"></span>
          <button class="icon-btn" type="button" data-saved-action="view-options" title="View Options" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-eye"></span></button>
          <span class="saved-patches-toolbar-spacer"></span>
          <button class="icon-btn" type="button" data-saved-action="expand" title="Expand All" ${tree ? "" : "disabled"}><span class="codicon codicon-unfold"></span></button>
          <button class="icon-btn" type="button" data-saved-action="collapse" title="Collapse All" ${tree ? "" : "disabled"}><span class="codicon codicon-fold"></span></button>
        </div>
        <div class="saved-patches-tree" role="tree" aria-label="Changes" aria-multiselectable="true">${tree || `<div class="saved-patches-empty${content.error ? " error" : ""}">${escapeHtml(content.message ?? "")}</div>`}</div>
        <div class="saved-patches-actions">
          <button class="btn btn-primary" type="button" data-saved-action="apply" title="${kind === "stash" ? "Apply selected stash" : "Apply selected shelf"} (${shortcutText("commit")})" ${hasSelection ? "" : "disabled"}>Apply</button>
          <button class="btn btn-secondary" type="button" data-saved-action="pop" title="${kind === "stash" ? "Pop selected stash" : "Pop selected shelf"}" ${hasSelection ? "" : "disabled"}>Pop</button>
          <span class="codicon codicon-question saved-patches-help" title="Apply — apply and keep the stash in the list.&#10;Pop — apply and remove the stash from the list."></span>
        </div>
      </div>
    </div>
  `;
  const list = container.querySelector<HTMLElement>(".saved-patches-list");
  const treeEl = container.querySelector<HTMLElement>(".saved-patches-tree");
  if (!list || !treeEl) return;
  list.scrollTop = listScroll;
  treeEl.scrollTop = treeScroll;
  if (!list.querySelector('[tabindex="0"]')) list.querySelector<HTMLElement>(".saved-patch-row")?.setAttribute("tabindex", "0");
  const firstTreeRow = treeEl.querySelector<HTMLElement>(".saved-tree-row.selected") ?? treeEl.querySelector<HTMLElement>(".saved-tree-row");
  if (firstTreeRow) firstTreeRow.tabIndex = 0;
  if (focusedId) container.querySelector<HTMLElement>(`.saved-patch-row[data-saved-id="${CSS.escape(focusedId)}"]`)?.focus({ preventScroll: true });
  else if (focusedKey) {
    [...treeEl.querySelectorAll<HTMLElement>(".saved-tree-row")]
      .find((row) => (row.dataset.fileKey ?? row.dataset.nodeKey) === focusedKey)
      ?.focus({ preventScroll: true });
  }
  setupSavedPatchesHandlers(kind, container);
  updatePreviewDiffButtons();
}

function selectSavedPatch(kind: SavedKind, id: string): void {
  if (kind === "stash") {
    if (state.selectedStashHash === id) return;
    state.selectedStashHash = id;
    state.savedSelection.stash = [];
    requestStashChanges(id);
  } else {
    if (state.selectedShelfId === id) return;
    state.selectedShelfId = id;
    state.savedSelection.shelf = [];
  }
  saveState();
  renderSavedPatchesTab(kind);
}

function setupSavedPatchesHandlers(kind: SavedKind, container: HTMLElement): void {
  const list = container.querySelector<HTMLElement>(".saved-patches-list")!;
  const tree = container.querySelector<HTMLElement>(".saved-patches-tree")!;
  const rowOf = (event: Event) => (event.target as HTMLElement).closest<HTMLElement>(".saved-patch-row");

  list.addEventListener("click", (event) => {
    const group = (event.target as HTMLElement).closest<HTMLElement>(".saved-patch-group-row");
    if (group?.dataset.savedGroup?.startsWith("stashroot:")) {
      state.savedCollapsed[group.dataset.savedGroup] = !state.savedCollapsed[group.dataset.savedGroup];
      saveState();
      renderSavedPatchesTab(kind);
      return;
    }
    if (group) {
      state.recentlyDeletedExpanded = !state.recentlyDeletedExpanded;
      saveState();
      renderSavedPatchesTab(kind);
      return;
    }
    const row = rowOf(event);
    if (row?.dataset.savedId) {
      selectSavedPatch(kind, row.dataset.savedId);
      container.querySelector<HTMLElement>(`.saved-patch-row[data-saved-id="${CSS.escape(row.dataset.savedId)}"]`)?.focus();
    }
  });
  // SavedPatchesUi: double-click and Enter show the diff, they never apply.
  list.addEventListener("dblclick", (event) => {
    if (!rowOf(event)) return;
    event.preventDefault();
    openSavedDiff(kind, savedSelectedFiles(kind, true));
  });
  list.addEventListener("keydown", (event) => {
    const row = rowOf(event);
    if (!row) return;
    const rows = [...list.querySelectorAll<HTMLElement>(".saved-patch-row")];
    const index = rows.indexOf(row);
    let next: HTMLElement | undefined;
    if (event.key === "ArrowDown") next = rows[index + 1];
    else if (event.key === "ArrowUp") next = rows[index - 1];
    else if (event.key === "Home") next = rows[0];
    else if (event.key === "End") next = rows[rows.length - 1];
    else if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      if (row.dataset.savedId) selectSavedPatch(kind, row.dataset.savedId);
      openSavedDiff(kind, savedSelectedFiles(kind, true));
      return;
    } else if (matchesShortcut(event, "diff")) {
      event.preventDefault();
      openSavedDiff(kind, savedSelectedFiles(kind, true));
      return;
    } else if (matchesShortcut(event, "delete")) {
      event.preventDefault();
      dropSavedPatch(kind);
      return;
    } else if (kind === "shelf" && event.key.toLowerCase() === "u" && event.shiftKey && (IS_MAC ? event.metaKey : event.ctrlKey)) {
      // ShelveChanges.UnshelveWithDialog ⇧⌘U (Ctrl+Shift+U).
      event.preventDefault();
      const shelf = selectedShelf();
      if (shelf) showUnshelveDialog(shelf);
      return;
    } else return;
    event.preventDefault();
    if (next?.dataset.savedId) {
      selectSavedPatch(kind, next.dataset.savedId);
      container.querySelector<HTMLElement>(`.saved-patch-row[data-saved-id="${CSS.escape(next.dataset.savedId)}"]`)?.focus();
    }
  });
  list.addEventListener("contextmenu", (event) => {
    const row = rowOf(event);
    if (!row?.dataset.savedId) return;
    event.preventDefault();
    selectSavedPatch(kind, row.dataset.savedId);
    if (kind === "stash") showStashContextMenu(event as MouseEvent);
    else showShelfContextMenu(event as MouseEvent);
  });

  const treeRows = () => [...tree.querySelectorAll<HTMLElement>(".saved-tree-row")];
  const keyOf = (row: HTMLElement) => row.dataset.fileKey ?? row.dataset.nodeKey ?? "";
  const select = (row: HTMLElement, modifiers: { additive?: boolean; range?: boolean } = {}) => {
    const key = keyOf(row);
    const current = state.savedSelection[kind];
    if (modifiers.range && current.length > 0) {
      const rows = treeRows();
      const anchor = rows.findIndex((candidate) => keyOf(candidate) === current[current.length - 1]);
      const target = rows.indexOf(row);
      const [from, to] = anchor < target ? [anchor, target] : [target, anchor];
      state.savedSelection[kind] = [...new Set([...current, ...rows.slice(Math.max(0, from), to + 1).map(keyOf)])];
    } else if (modifiers.additive) {
      state.savedSelection[kind] = current.includes(key) ? current.filter((entry) => entry !== key) : [...current, key];
    } else {
      state.savedSelection[kind] = [key];
    }
    for (const candidate of treeRows()) {
      const selected = state.savedSelection[kind].includes(keyOf(candidate));
      candidate.classList.toggle("selected", selected);
      candidate.setAttribute("aria-selected", String(selected));
      candidate.tabIndex = candidate === row ? 0 : -1;
    }
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: "nearest" });
  };
  const toggle = (row: HTMLElement) => {
    const key = row.dataset.nodeKey;
    if (!key) return;
    state.savedCollapsed[key] = !state.savedCollapsed[key];
    saveState();
    renderSavedPatchesTab(kind);
  };
  tree.addEventListener("click", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>(".saved-tree-row");
    if (!row) return;
    if ((event.target as HTMLElement).closest(".tree-expander")) {
      toggle(row);
      return;
    }
    select(row, { additive: event.metaKey || event.ctrlKey, range: event.shiftKey });
    // The stash's split diff preview shows the selected file.
    if (kind === "stash" && state.stashPreviewDiff && isHorizontalView() && row.dataset.fileKey &&
        !event.metaKey && !event.ctrlKey && !event.shiftKey) {
      openSavedDiff(kind, savedSelectedFiles(kind), { preview: true });
    }
  });
  tree.addEventListener("dblclick", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>(".saved-tree-row");
    if (!row || (event.target as HTMLElement).closest(".tree-expander")) return;
    event.preventDefault();
    if (row.dataset.nodeKey) toggle(row);
    else openSavedDiff(kind, savedSelectedFiles(kind));
  });
  tree.addEventListener("keydown", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>(".saved-tree-row");
    if (!row) return;
    const rows = treeRows();
    const index = rows.indexOf(row);
    const expanded = row.getAttribute("aria-expanded") === "true";
    if (matchesShortcut(event, "diff") || (event.key === "Enter" && !row.dataset.nodeKey && !event.metaKey && !event.ctrlKey)) {
      event.preventDefault();
      openSavedDiff(kind, savedSelectedFiles(kind));
    } else if (event.key === "Enter" && row.dataset.nodeKey) {
      event.preventDefault();
      toggle(row);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = rows[index + (event.key === "ArrowDown" ? 1 : -1)];
      if (next) select(next, { range: event.shiftKey });
    } else if (event.key === "ArrowRight" && row.dataset.nodeKey) {
      event.preventDefault();
      if (!expanded) toggle(row);
      else if (rows[index + 1]) select(rows[index + 1]);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (row.dataset.nodeKey && expanded) toggle(row);
      else {
        const level = Number(row.getAttribute("aria-level"));
        const parent = rows.slice(0, index).reverse().find((candidate) => Number(candidate.getAttribute("aria-level")) < level);
        if (parent) select(parent);
      }
    }
  });
  tree.addEventListener("contextmenu", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>(".saved-tree-row");
    if (!row) return;
    event.preventDefault();
    if (!state.savedSelection[kind].includes(keyOf(row))) select(row);
    showSavedChangesContextMenu(kind, event as MouseEvent);
  });

  container.querySelectorAll<HTMLButtonElement>("[data-saved-action]").forEach((button) => {
    button.addEventListener("click", (event) => {
      switch (button.dataset.savedAction) {
        case "diff":
          openSavedDiff(kind, savedSelectedFiles(kind));
          break;
        case "view-options":
          showSavedViewOptions(kind, event as MouseEvent);
          break;
        case "preview-diff":
          // Git.Stash.Toggle.Split.Preview (GitVcsApplicationSettings.isSplitDiffPreviewInStashesEnabled).
          state.stashPreviewDiff = !state.stashPreviewDiff;
          updatePreviewDiffButtons();
          vscode.postMessage({ type: "set-commit-view-setting", key: "stash.previewDiff", value: state.stashPreviewDiff });
          break;
        case "expand":
          for (const key of Object.keys(state.savedCollapsed)) if (key.startsWith(`${kind}:`)) delete state.savedCollapsed[key];
          saveState();
          renderSavedPatchesTab(kind);
          break;
        case "collapse":
          for (const row of treeRows()) if (row.dataset.nodeKey) state.savedCollapsed[row.dataset.nodeKey] = true;
          saveState();
          renderSavedPatchesTab(kind);
          break;
        case "apply":
        case "pop":
          applySavedPatch(kind, button.dataset.savedAction === "pop");
          break;
      }
    });
  });

  if (kind === "shelf") {
    // Files dragged from the Commit tab are shelved.
    container.addEventListener("dragover", (event) => {
      if (!(event as DragEvent).dataTransfer?.types.includes("application/x-intellij-git-files")) return;
      event.preventDefault();
      container.classList.add("shelf-drop-active");
    });
    container.addEventListener("dragleave", () => container.classList.remove("shelf-drop-active"));
    container.addEventListener("drop", (event) => {
      event.preventDefault();
      container.classList.remove("shelf-drop-active");
      let filePaths: string[] = [];
      let changelists: Record<string, string[]> | undefined;
      try {
        const entries = JSON.parse((event as DragEvent).dataTransfer?.getData("application/x-intellij-git-files") || "[]") as Array<{ path?: string; changelists?: string[] }>;
        filePaths = [...new Set(entries.map((entry) => entry.path).filter((value): value is string => !!value))];
        changelists = draggedChangelists(entries);
      } catch {
        filePaths = [];
      }
      if (filePaths.length > 0) vscode.postMessage({ type: "shelve-file-dialog", filePaths, ...(changelists ? { changelists } : {}) });
    });
  }
}

/** ChangesTree Group By ▸ Directory / Module of the changes browser (its own grouping). */
function showSavedViewOptions(kind: SavedKind, event: MouseEvent): void {
  const menu = document.createElement("div");
  menu.className = "commit-popup-menu view-options-menu";
  menu.setAttribute("role", "menu");
  menu.innerHTML = `
    <div class="commit-popup-section-title">Group By</div>
    <label class="commit-popup-check-item"><input type="checkbox" id="saved-group-dir" ${(kind === "shelf" ? state.shelfGroupByDir : state.savedGroupByDir) ? "checked" : ""}><span>Directory</span><span class="menu-kbd">${IS_MAC ? "⌃P" : "Ctrl+Alt+P"}</span></label>
    <label class="commit-popup-check-item"><input type="checkbox" id="saved-group-module" ${(kind === "shelf" ? state.shelfGroupByModule : state.savedGroupByModule) ? "checked" : ""}><span>Module</span><span class="menu-kbd">${IS_MAC ? "⌃M" : "Ctrl+Alt+M"}</span></label>
    ${kind === "shelf" ? `<div class="commit-popup-section-title">Show</div>
    <label class="commit-popup-check-item"><input type="checkbox" id="saved-show-recycled" ${state.showRecycledShelves ? "checked" : ""}><span>Already Unshelved</span></label>` : ""}
  `;
  mountCommitPopup(menu, event.currentTarget as HTMLElement);
  menu.querySelector<HTMLInputElement>("#saved-group-dir")?.addEventListener("change", (change) => {
    if (kind === "shelf") state.shelfGroupByDir = (change.target as HTMLInputElement).checked;
    else state.savedGroupByDir = (change.target as HTMLInputElement).checked;
    saveState();
    renderSavedPatchesTab(kind);
  });
  menu.querySelector<HTMLInputElement>("#saved-group-module")?.addEventListener("change", (change) => {
    if (kind === "shelf") state.shelfGroupByModule = (change.target as HTMLInputElement).checked;
    else state.savedGroupByModule = (change.target as HTMLInputElement).checked;
    saveState();
    renderSavedPatchesTab(kind);
  });
  // ShelvedChangesToolbar.ViewOptions "Show" ▸ ShowHideRecycledAction (VcsActions.xml:257-259).
  menu.querySelector<HTMLInputElement>("#saved-show-recycled")?.addEventListener("change", (change) => {
    state.showRecycledShelves = (change.target as HTMLInputElement).checked;
    saveState();
    reconcileSavedSelection();
    renderSavedWorkArea();
  });
}

/** Vcs.SavedPatches.ChangesBrowser.ContextMenu after Show Diff / Show Diff in a New Tab. */
function showSavedChangesContextMenu(kind: SavedKind, event: MouseEvent): void {
  const files = savedSelectedFiles(kind);
  const items: MenuItem[] = [
    { label: "Show Diff", icon: "⇆", kbd: shortcutText("diff"), action: () => openSavedDiff(kind, files) },
    { label: "Show Diff in a New Tab", icon: "⇆", action: () => openSavedDiff(kind, files, { beside: true }) },
    { label: "Compare with Local", action: () => openSavedDiff(kind, files, { withLocal: "after" }) },
  ];
  const shelf = kind === "shelf" ? selectedShelf() : undefined;
  if (shelf) {
    // Vcs.Shelf.ChangesBrowser.ContextMenu: Unshelve / Unshelve and Remove of the selected files.
    const filePaths = [...new Set(files.map((file) => file.path))];
    items.push(
      { label: "Unshelve", disabled: filePaths.length === 0, action: () => vscode.postMessage({ type: "unshelve-changes", id: shelf.id, filePaths, removeFromShelf: false }) },
      { label: "Unshelve and Remove", disabled: filePaths.length === 0, action: () => vscode.postMessage({ type: "unshelve-changes", id: shelf.id, filePaths, removeFromShelf: true }) },
    );
  }
  if (kind === "stash") {
    items.push(
      { label: "Compare Before with Local", action: () => openSavedDiff(kind, files, { withLocal: "before" }) },
      {
        label: "Edit Source",
        icon: "✎",
        kbd: shortcutText("jumpToSource"),
        action: () => vscode.postMessage({ type: "open-files-in-editor", paths: [...new Set(files.map((file) => file.path))] }),
      },
    );
    // Git.Stash.ChangesBrowser.ContextMenu (GB:572-577): Vcs.OpenRepositoryVersion, Vcs.ApplySelectedChanges.
    const stash = selectedStash();
    const viewPath = (filePath: string) => (stash?.root ? `${stash.root}/${filePath}` : filePath);
    const saved = files.filter((file) => file.status !== "deleted");
    items.push(
      {
        label: "Open Repository Version",
        disabled: saved.length === 0,
        action: () => saved.forEach((file) => vscode.postMessage({ type: "open-file-readonly", hash: file.rightRef, filePath: viewPath(file.path) })),
      },
      {
        label: "Cherry-Pick Selected Changes",
        disabled: files.length === 0,
        action: () => {
          for (const ref of new Set(files.map((file) => file.rightRef))) {
            const filePaths = files.filter((file) => file.rightRef === ref).map((file) => viewPath(file.path));
            vscode.postMessage({ type: "apply-selected-changes", hash: ref, filePaths, reverse: false });
          }
        },
      },
    );
  }
  showContextMenu(event.clientX, event.clientY, items);
}

function dropSavedPatch(kind: SavedKind): void {
  if (kind === "stash") {
    const stash = selectedStash();
    if (stash) confirmStashDrop(stash.index, stash.hash);
  } else if (state.selectedShelfId) {
    // MyShelveDeleteProvider: selected files leave the list, a selected list is deleted.
    const shelf = selectedShelf();
    const keys = state.savedSelection.shelf.filter((key) => key.startsWith(`shelf:${state.selectedShelfId}|`));
    if (shelf && keys.length > 0 && !state.savedSelection.shelf.includes(`shelf:${shelf.id}`)) {
      vscode.postMessage({ type: "delete-shelf-files", id: shelf.id, filePaths: shelfSelectedFiles().map((file) => file.path) });
    } else {
      vscode.postMessage({ type: "delete-shelf-dialog", id: state.selectedShelfId });
    }
  }
}

function renderShelf(): void {
  renderSavedPatchesTab("shelf");
}

function renderStashArea(): void {
  renderSavedPatchesTab("stash");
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
      // GitRevertAction uses ChangesView.Revert's shortcut, shown for mixed selections too.
      kbd: shortcutText("unstage"),
      action: () => vscode.postMessage({ type: "rollback-unstaged", paths: unstaged }),
    });
  }
  // $Delete and EditSource need files on disk: not for deleted files.
  const statusOf = (entry: TreeEntry) => (entry.staged ? state.staged : state.unstaged).find((file) => file.path === entry.path)?.status;
  const onDisk = selectedEntries.some((entry) => statusOf(entry) !== "deleted");
  if (onDisk) {
    items.push({
      label: "Delete…",
      kbd: shortcutText("delete"),
      action: () => vscode.postMessage({ type: "delete-files", paths: selectedPaths }),
    });
  }
  if (untracked.length > 0) {
    // Git.Ignore.File (IgnoreFileActionGroup): a popup group when more than one ignore file applies.
    items.push({
      label: "Add to .gitignore",
      icon: "⊘",
      submenuArrow: true,
      action: () => {
        const anchor = lastContextMenuPoint;
        showContextMenu(anchor.x + 12, anchor.y, [
          { label: ".gitignore", action: () => vscode.postMessage({ type: "ignore-files", paths: untracked, target: "gitignore" }) },
          { label: ".git/info/exclude", action: () => vscode.postMessage({ type: "ignore-files", paths: untracked, target: "exclude" }) },
        ]);
      },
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
    action: () => openTreeDiff(selectedEntries, diffEntry),
  });
  // Diff.ShowStandaloneDiff: the same diff in a separate editor group.
  items.push({
    label: "Show Diff in a New Tab",
    icon: "⇆",
    action: () => openTreeDiff(selectedEntries, diffEntry, true),
  });
  // Git.Stage.ThreeSideDiff: HEAD | Staged | Local in the three-pane window (GitStageDiffAction.kt:47).
  if (!isMulti) {
    items.push({
      label: "Compare HEAD, Staged and Local Versions",
      action: () => vscode.postMessage({ type: "compare-three-versions", filePath }),
    });
  }
  if (onDisk) {
    items.push({
      label: "Jump to Source",
      icon: "✎",
      kbd: shortcutText("jumpToSource"),
      action: () => vscode.postMessage({ type: "open-files-in-editor", paths: selectedPaths }),
    });
  }
  const hasMixedStagingSelection = selectedEntries.some(
    (entry) => entry.staged !== isStaged,
  );
  // CreatePatchFromChangesAction: also unversioned files (as new files) and
  // staged + unstaged selections (HEAD ↔ local).
  if (conflicted.length === 0) {
    const patchRequest = { filePaths: selectedPaths, staged: !hasMixedStagingSelection && isStaged, mixed: hasMixedStagingSelection };
    items.push(
      {
        label: "Create Patch…",
        icon: "⊟",
        action: () => vscode.postMessage({ type: "create-patch", ...patchRequest, output: "dialog" }),
      },
      {
        label: "Copy as Patch to Clipboard",
        action: () => vscode.postMessage({ type: "create-patch", ...patchRequest, output: "clipboard" }),
      },
    );
  }
  items.push({ kind: "separator" });
  // Vcs.ShowTabbedFileHistory: a file with history (not unversioned or newly added).
  const clickedStatus = clicked?.status;
  items.push({
    label: "Show History",
    icon: "⌚",
    disabled: isMulti || !clicked || clickedStatus === "untracked" || clickedStatus === "added",
    action: () => vscode.postMessage({ type: "show-file-history", filePath }),
  });
  items.push(localHistoryItem(isMulti ? undefined : filePath));

  // IntelliJ action popups have no header.
  showContextMenu(e.clientX, e.clientY, items);
}

/**
 * Git.Stage.Tree.Menu for ignored nodes: of its actions only Delete… and
 * Jump to Source apply; Show History is disabled; then Local History.
 */
function showIgnoredContextMenu(event: MouseEvent, paths: string[], single?: string): void {
  showContextMenu(event.clientX, event.clientY, [
    {
      label: "Delete…",
      kbd: shortcutText("delete"),
      action: () => vscode.postMessage({ type: "delete-files", paths }),
    },
    { kind: "separator" },
    {
      label: "Jump to Source",
      icon: "✎",
      kbd: shortcutText("jumpToSource"),
      action: () => vscode.postMessage({ type: "open-files-in-editor", paths }),
    },
    { kind: "separator" },
    { label: "Show History", icon: "⌚", disabled: true, action: () => undefined },
    localHistoryItem(single),
  ]);
}

/** LocalHistoryGroup ▸ Show History: VS Code's Timeline (local history) of the file. */
function localHistoryItem(filePath: string | undefined): MenuItem {
  return {
    label: "Local History",
    submenuArrow: true,
    disabled: !filePath,
    action: () => {
      const anchor = lastContextMenuPoint;
      showContextMenu(anchor.x + 12, anchor.y, [
        { label: "Show History", action: () => filePath && vscode.postMessage({ type: "show-local-history", path: filePath }) },
      ]);
    },
  };
}

/** MultipleFileMergeDialog data from the extension (GitDefaultMergeDialogCustomizer, GitMergeProvider). */
/** IntelliJ's Conflicts dialog for these files (all conflicted files when omitted). */
function showConflictsDialog(onlyPaths?: string[]): void {
  removeContextMenu();
  vscode.postMessage({ type: "resolve-conflicts", paths: onlyPaths });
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
  "⌚": "history",
  "⊟": "diff",
  "⊘": "circle-slash",
  "⇪": "export",
};

function iconToHtml(icon: string | undefined): string {
  if (!icon) return "";
  const codicon = GLYPH_TO_CODICON[icon];
  if (codicon) return `<span class="codicon codicon-${codicon}"></span>`;
  return escapeHtml(icon);
}

function glyphPrefixToHtml(value: string): string {
  const m = value.match(/^([⎇⇡▷↧↥↑↶⌶⧉⇆⌘+✎✕⤳↻→⌖⌚⊟])\s*(.*)$/);
  if (m && GLYPH_TO_CODICON[m[1]]) {
    return `<span class="codicon codicon-${GLYPH_TO_CODICON[m[1]]}"></span>${escapeHtml(m[2])}`;
  }
  return escapeHtml(value);
}

let lastContextMenuPoint = { x: 0, y: 0 };

function showContextMenu(
  x: number,
  y: number,
  items: (MenuItem | LegacyMenuItem)[],
  header?: MenuHeader,
): void {
  removeContextMenu();
  lastContextMenuPoint = { x, y };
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

    el.addEventListener("click", (event) => {
      if (disabled) return;
      // A submenu opens from this click: it must not reach the document listener that closes menus.
      if (submenuArrow) event.stopPropagation();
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
  if (state.changelistMode) {
    // ChangesListView: a change is HEAD ↔ local ("Changes: {0}").
    const change = changelistChange(filePath);
    return {
      type: "open-diff" as const,
      filePath,
      leftFilePath: change?.oldPath || filePath,
      rightFilePath: filePath,
      leftRef: change?.status === "added" || change?.status === "untracked" ? "__empty__" : "HEAD",
      rightRef: change?.status === "deleted" ? "__empty__" : "__working__",
      title: `Changes: ${baseNameOf(filePath)}`,
    };
  }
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
      // VcsBundle commit.editor.diff.preview.title "Commit: {0}" (sides
      // HEAD / Staged, GitStageDiffUtil.compareHeadWithStaged).
      title: `Commit: ${baseNameOf(filePath)}`,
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
    // GitStageDiffUtil.compareStagedWithLocal: the left side is the index (stagedDiffContent),
    // also when it equals HEAD, so the diff's Stage / Revert actions apply to it.
    leftRef: unstagedFile?.status === "untracked" ? "__empty__" : "__index__",
    rightRef: unstagedFile?.status === "deleted" ? "__empty__" : "__working__",
    // "Commit: {0}" (sides Staged / Local, GitStageDiffUtil.compareStagedWithLocal).
    title: `Commit: ${baseNameOf(filePath)}`,
  };
}

/** Vcs.SavedPatches.ContextMenu for a shelf (ShelfOperationsGroup, then the diff actions). */
function showShelfContextMenu(e: MouseEvent): void {
  removeContextMenu();
  showContextMenu(e.clientX, e.clientY, shelfPopupMenuItems());
}

/** ShelvedChangesPopupMenu (VcsActions.xml:233-248), for list and file nodes alike. */
function shelfPopupMenuItems(): MenuItem[] {
  const shelf = selectedShelf();
  const files = savedSelectedFiles("shelf");
  const filePaths = files.length > 0 && shelf && files.length < shelf.files.length ? files.map((file) => file.path) : undefined;
  return [
    { label: "Unshelve…", icon: "⇪", kbd: IS_MAC ? "⇧⌘U" : "Ctrl+Shift+U", disabled: !shelf, action: () => shelf && showUnshelveDialog(shelf) },
    { label: "Restore", disabled: !shelf?.deleted, action: () => shelf && vscode.postMessage({ type: "restore-shelf", id: shelf.id }) },
    { label: "Show Diff", icon: "⇆", kbd: shortcutText("diff"), disabled: files.length === 0, action: () => openSavedDiff("shelf", files) },
    { label: "Show Diff in a New Tab", icon: "⇆", disabled: files.length === 0, action: () => openSavedDiff("shelf", files, { beside: true }) },
    { label: "Compare with Local", disabled: files.length === 0, action: () => openSavedDiff("shelf", files, { withLocal: "after" }) },
    { label: "Create Patch…", icon: "⊟", disabled: !shelf, action: () => shelf && createShelfPatch(shelf.id, filePaths, "dialog") },
    { label: "Copy as Patch to Clipboard", disabled: !shelf, action: () => shelf && createShelfPatch(shelf.id, filePaths, "clipboard") },
    { label: "Import Patches…", action: () => vscode.postMessage({ type: "import-patches" }) },
    { kind: "separator" },
    { label: "Rename…", kbd: "F2", disabled: !shelf, action: () => shelf && vscode.postMessage({ type: "rename-shelf-dialog", id: shelf.id }) },
    { label: "Delete…", kbd: shortcutText("delete"), disabled: !shelf, action: () => dropSavedPatch("shelf") },
  ];
}

let patchShelfId: string | null = null;
function createShelfPatch(id: string, filePaths: string[] | undefined, output: "dialog" | "clipboard"): void {
  patchShelfId = id;
  vscode.postMessage({ type: "create-shelf-patch", id, filePaths, output });
}

/** Vcs.SavedPatches.ContextMenu for a stash: Git.Stash.Operations.ContextMenu, then the diff actions. */
function showStashContextMenu(e: MouseEvent): void {
  removeContextMenu();
  const stash = selectedStash();
  if (!stash) return;
  const { index, hash, root } = stash;
  const items: MenuItem[] = [
    { label: "Pop", action: () => vscode.postMessage({ type: "stash-pop", index, hash, root }) },
    { label: "Apply", action: () => vscode.postMessage({ type: "stash-apply", index, hash, root }) },
    { label: "Unstash…", action: () => showUnstashDialog(index, hash) },
    { label: "Drop", kbd: shortcutText("delete"), action: () => confirmStashDrop(index, hash) },
    { label: "Clear", action: () => vscode.postMessage({ type: "stash-clear" }) },
    { kind: "separator" },
    { label: "Show Diff", icon: "⇆", kbd: shortcutText("diff"), action: () => openSavedDiff("stash", savedSelectedFiles("stash", true)) },
    { label: "Show Diff in a New Tab", icon: "⇆", action: () => openSavedDiff("stash", savedSelectedFiles("stash", true), { beside: true }) },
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
  // GitStagePanel / CommitActionsPanel: Commit is the default (blue) button
  // only while the focus is inside the commit view.
  const updateDefaultButton = () => {
    const panel = document.getElementById("commit-tab-panel");
    panel?.classList.toggle("commit-panel-focused", document.hasFocus() && panel.contains(document.activeElement));
  };
  document.addEventListener("focusin", updateDefaultButton);
  document.addEventListener("focusout", () => setTimeout(updateDefaultButton, 0));
  window.addEventListener("blur", updateDefaultButton);
  window.addEventListener("focus", updateDefaultButton);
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
      <div class="modal-footer">${IS_MAC
        // DialogWrapper on macOS: Cancel, then the default button on the right.
        ? `<button class="modal-btn modal-btn-secondary" data-cp-close type="button">Cancel</button><button class="modal-btn modal-btn-primary" data-cp-ok type="button">${escapeHtml(options.okLabel)}</button>`
        : `<button class="modal-btn modal-btn-primary" data-cp-ok type="button">${escapeHtml(options.okLabel)}</button><button class="modal-btn modal-btn-secondary" data-cp-close type="button">Cancel</button>`}</div>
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
let stashDialogInfo: ((info: { requestId: number; branch: string; root: string }) => void) | null = null;

function showUnstashDialog(index: number, hash?: string): void {
  const dialog = openCpDialog({
    id: "cp-unstash-dialog",
    // GitBundle stash.unstash.changes.in.root.dialog.title.
    title: `Unstash Changes in ${(stashRootOf(hash) !== undefined ? state.repoRoots.find((root) => root.path === stashRootOf(hash))?.name : undefined) ?? (baseNameOf(state.workspaceRoot ?? "") || "Repository")}`,
    okLabel: "Apply Stash",
    body: `
      <div class="cp-form">
        <span class="cp-form-label">Current branch:</span>
        <span class="cp-form-value" id="cp-unstash-current-branch"></span>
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
        root: stashRootOf(hash),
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
  const requestId = ++nextRequestId;
  stashDialogInfo = (info) => {
    if (info.requestId !== requestId) return;
    stashDialogInfo = null;
    const label = dialog.overlay.querySelector<HTMLElement>("#cp-unstash-current-branch");
    if (label) label.textContent = info.branch;
  };
  vscode.postMessage({ type: "fetch-stash-dialog-info", requestId, root: stashRootOf(hash) });
}

// ── Apply Patch / Unshelve Changes (ApplyPatchDifferentiatedDialog) ──

/**
 * The dialog's changes tree with inclusion checkboxes: files colored by
 * status, an invalid file ("missing base") cannot be included; a toolbar Show
 * Diff and the commit legend's counts under the tree.
 */
function patchFilesTree(files: Array<PatchDialogFile & { included: boolean }>): string {
  const rows = [...files].sort((a, b) => a.path.localeCompare(b.path)).map((file) => {
    const name = baseNameOf(file.path);
    const parent = parentPathOf(file.path);
    return `<div class="patch-dialog-row status-${file.status}" data-patch-path="${escapeHtml(file.path)}" tabindex="-1">
      <input type="checkbox" ${file.included && file.valid ? "checked" : ""} ${file.valid ? "" : "disabled"} aria-label="${escapeHtml(file.path)}">
      <span class="file-type-icon">${getCommitFileIcon(name)}</span>
      <span class="file-basename">${escapeHtml(name)}</span>
      ${parent ? `<span class="file-dir">${escapeHtml(parent)}</span>` : ""}
      ${file.description ? `<span class="patch-dialog-desc">${escapeHtml(file.description)}</span>` : ""}
      ${file.valid ? "" : '<span class="patch-dialog-missing">missing base</span>'}
    </div>`;
  });
  // VcsBundle commit.dialog.no.changes.detected.text.
  return rows.join("") || '<div class="saved-patches-empty">No changes detected</div>';
}

function openPatchFilesDialog(options: {
  id: string;
  title: string;
  okLabel: string;
  files: PatchDialogFile[];
  preselected?: string[];
  header?: string;
  footer?: string;
  error?: string;
  onDiff: (paths: string[]) => void;
  onOk: (paths: string[], overlay: HTMLElement) => void;
  onCancel?: () => void;
  /** Apply Patch: "Change Directory Paths" of the selected files. */
  onPaths?: (paths: string[], action: "map" | "up" | "zero" | "down" | "reset") => void;
}): { overlay: HTMLElement } {
  const files = options.files.map((file) => ({ ...file, included: !options.preselected || options.preselected.includes(file.path) }));
  const dialog = openCpDialog({
    id: options.id,
    title: options.title,
    okLabel: options.okLabel,
    body: `
      ${options.header ?? ""}
      <div class="patch-dialog-toolbar" role="toolbar">
        <button class="icon-btn" type="button" data-patch-action="diff" title="Show Diff (${shortcutText("diff")})"><span class="codicon codicon-diff"></span></button>
        ${options.onPaths ? '<button class="icon-btn patch-dialog-paths" type="button" data-patch-action="paths" title="Change Directory Paths" aria-haspopup="menu"><span class="codicon codicon-folder"></span><span class="codicon codicon-chevron-down"></span></button>' : ""}
      </div>
      <div class="patch-dialog-tree" role="tree">${patchFilesTree(files)}</div>
      <div class="patch-dialog-legend"></div>
      ${options.error ? `<div class="patch-dialog-error">${escapeHtml(options.error)}</div>` : ""}
      ${options.footer ?? ""}`,
    onOk: () => {
      const paths = included();
      if (paths.length === 0) return false;
      options.onOk(paths, dialog.overlay);
    },
  });
  dialog.overlay.querySelector(".cp-dialog")?.classList.add("patch-dialog");
  const tree = dialog.overlay.querySelector<HTMLElement>(".patch-dialog-tree")!;
  const included = () => [...tree.querySelectorAll<HTMLElement>(".patch-dialog-row")]
    .filter((row) => row.querySelector<HTMLInputElement>("input")?.checked)
    .map((row) => row.dataset.patchPath!);
  let selected: string | undefined;
  const update = () => {
    const paths = included();
    const count = (status: string) => files.filter((file) => file.status === status && paths.includes(file.path)).length;
    // CommitLegendPanel: "N modified  N added  N deleted".
    const legend = [["modified", "Modified"], ["added", "Added"], ["deleted", "Deleted"], ["renamed", "Renamed"]]
      .map(([status, label]) => [count(status), status, label] as const)
      .filter(([value]) => value > 0)
      .map(([value, status, label]) => `<span class="status-${status}">${value} ${label.toLowerCase()}</span>`);
    dialog.overlay.querySelector<HTMLElement>(".patch-dialog-legend")!.innerHTML = legend.join("");
    dialog.ok.disabled = paths.length === 0;
  };
  tree.addEventListener("change", update);
  tree.addEventListener("click", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>(".patch-dialog-row");
    if (!row) return;
    tree.querySelectorAll(".patch-dialog-row.selected").forEach((candidate) => candidate.classList.remove("selected"));
    row.classList.add("selected");
    selected = row.dataset.patchPath;
  });
  tree.addEventListener("dblclick", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>(".patch-dialog-row");
    if (row && !(event.target as HTMLElement).closest("input")) options.onDiff([row.dataset.patchPath!]);
  });
  dialog.overlay.querySelector<HTMLButtonElement>('[data-patch-action="diff"]')!.addEventListener("click", () => {
    const paths = selected ? [selected] : included();
    if (paths.length > 0) options.onDiff(paths);
  });
  // patch.apply.change.directory.paths.group: Map Base Directory…, Remove / Restore (All) Leading Directories.
  dialog.overlay.querySelector<HTMLButtonElement>('[data-patch-action="paths"]')?.addEventListener("click", (event) => {
    event.stopPropagation();
    const anchor = event.currentTarget as HTMLElement;
    const paths = selected ? [selected] : included();
    const run = (action: "map" | "up" | "zero" | "down" | "reset") => () => options.onPaths!(paths, action);
    const rect = anchor.getBoundingClientRect();
    showContextMenu(rect.left, rect.bottom, [
      { label: "Map Base Directory…", disabled: paths.length === 0, action: run("map") },
      { label: "Remove Leading Directory", disabled: paths.length === 0, action: run("up") },
      { label: "Remove All Leading Directories", disabled: paths.length === 0, action: run("zero") },
      { label: "Restore Leading Directory", disabled: paths.length === 0, action: run("down") },
      { label: "Restore All Leading Directories", disabled: paths.length === 0, action: run("reset") },
    ]);
  });
  dialog.overlay.querySelectorAll("[data-cp-close]").forEach((button) => button.addEventListener("click", () => options.onCancel?.()));
  dialog.overlay.addEventListener("keydown", (event) => {
    if (event.key === "Escape") options.onCancel?.();
  });
  update();
  return dialog;
}

/** ApplyPatchAction / ApplyPatchFromClipboardAction: the "Patch file name" field only for a patch file. */
function showApplyPatchDialog(title: string, files: PatchDialogFile[], patchPath?: string, error?: string): void {
  openPatchFilesDialog({
    id: "cp-apply-patch-dialog",
    title,
    okLabel: "OK",
    files,
    error,
    header: patchPath !== undefined ? `
      <label class="cp-form-label" for="cp-apply-patch-file">Patch file name:</label>
      <div class="cp-form-field patch-dialog-file"><input class="cp-input" id="cp-apply-patch-file" value="${escapeHtml(patchPath)}" readonly spellcheck="false"><button type="button" class="icon-btn" data-apply-patch-browse title="Select Patch File"><span class="codicon codicon-folder"></span></button></div>` : "",
    onDiff: (paths) => vscode.postMessage({ type: "apply-patch-preview", paths }),
    onOk: (paths) => vscode.postMessage({ type: "apply-patch-ok", paths }),
    onCancel: () => vscode.postMessage({ type: "apply-patch-cancel" }),
    onPaths: (paths, action) => vscode.postMessage({ type: "apply-patch-paths", paths, action }),
  }).overlay.querySelector<HTMLButtonElement>("[data-apply-patch-browse]")
    ?.addEventListener("click", () => vscode.postMessage({ type: "apply-patch-browse" }));
}

/**
 * UnshelveWithDialogAction.MyUnshelveDialog: "Unshelve Changes", the shelved
 * files (only the selected ones included when not all are selected) and
 * "Remove successfully applied files from the shelf".
 */
function showUnshelveDialog(shelf: ShelfEntry, preselected?: string[]): void {
  removeContextMenu();
  const selection = preselected ?? (state.selectedShelfId === shelf.id && state.savedSelection.shelf.length > 0
    ? savedSelectedFiles("shelf").map((file) => file.path)
    : undefined);
  const all = shelf.files.map((file) => file.path);
  openPatchFilesDialog({
    id: "cp-unshelve-dialog",
    title: "Unshelve Changes",
    okLabel: "Unshelve Changes",
    files: shelf.files.map((file) => ({ path: file.path, oldPath: file.oldPath, status: file.status === "untracked" ? "added" : file.status, valid: true })),
    preselected: selection && selection.length < all.length ? selection : undefined,
    footer: `<label class="cp-checkbox patch-dialog-remove"><input type="checkbox" id="cp-unshelve-remove" ${state.removeFilesFromShelf ? "checked" : ""}> Remove successfully applied files from the shelf</label>`,
    onDiff: (paths) => vscode.postMessage({ type: "open-shelf-diffs", id: shelf.id, filePaths: paths }),
    onOk: (paths, overlay) => {
      state.removeFilesFromShelf = overlay.querySelector<HTMLInputElement>("#cp-unshelve-remove")!.checked;
      saveState();
      vscode.postMessage({
        type: "unshelve-changes",
        id: shelf.id,
        filePaths: paths.length === all.length ? undefined : paths,
        removeFromShelf: state.removeFilesFromShelf,
      });
    },
  });
}

/** CreatePatchFromChangesAction$Dialog for local changes: "Patch File Settings" (CreatePatchConfigurationPanel). */
function showLocalPatchSettingsDialog(settings: { filePaths: string[]; staged?: boolean; mixed?: boolean; file: string; basePath: string; toClipboard: boolean; shelfId?: string; changelists?: Record<string, string[]> }): void {
  const dialog = openCpDialog({
    id: "cp-patch-dialog",
    title: "Patch File Settings",
    okLabel: "OK",
    body: `
      <div class="cp-form">
        <label class="cp-checkbox cp-form-label"><input type="radio" name="cp-patch-target" value="file" ${settings.toClipboard ? "" : "checked"}> To file:</label>
        <div class="cp-form-field"><input class="cp-input" id="cp-patch-file" value="${escapeHtml(settings.file)}" spellcheck="false"><button type="button" class="icon-btn" data-patch-browse="file" title="Browse"><span class="codicon codicon-folder"></span></button></div>
        <label class="cp-checkbox cp-form-label"><input type="radio" name="cp-patch-target" value="clipboard" ${settings.toClipboard ? "checked" : ""}> To clipboard</label>
        <span></span>
        <label class="cp-form-label" for="cp-patch-base">Base path:</label>
        <div class="cp-form-field"><input class="cp-input" id="cp-patch-base" value="${escapeHtml(settings.basePath)}" spellcheck="false"><button type="button" class="icon-btn" data-patch-browse="base" title="Browse"><span class="codicon codicon-folder"></span></button></div>
        <label class="cp-checkbox cp-form-label"><input type="checkbox" id="cp-patch-reverse"> Reverse patch</label>
        <span></span>
        <label class="cp-form-label" for="cp-patch-encoding">Encoding:</label>
        <div class="cp-form-field"><select class="cp-input" id="cp-patch-encoding"><option>UTF-8</option><option>UTF-16LE</option><option>ISO-8859-1</option></select></div>
      </div>`,
    onOk: () => {
      const clipboard = dialog.overlay.querySelector<HTMLInputElement>('input[name="cp-patch-target"][value="clipboard"]')!.checked;
      const base = dialog.overlay.querySelector<HTMLInputElement>("#cp-patch-base")!.value.trim();
      if (!clipboard && !fileInput.value.trim()) {
        dialog.setError("File name cannot be empty");
        return false;
      }
      if (!base) {
        // VcsBundle patch.creation.empty.base.path.error
        dialog.setError("Base path cannot be empty!");
        return false;
      }
      if (settings.shelfId) {
        // The webview's own shelf id: with several roots it names the root.
        vscode.postMessage({
          type: "save-shelf-patch",
          id: patchShelfId ?? settings.shelfId,
          filePaths: settings.filePaths.length > 0 ? settings.filePaths : undefined,
          toClipboard: clipboard,
          file: fileInput.value.trim(),
          reverse: dialog.overlay.querySelector<HTMLInputElement>("#cp-patch-reverse")!.checked,
          encoding: dialog.overlay.querySelector<HTMLSelectElement>("#cp-patch-encoding")!.value,
        });
        return;
      }
      vscode.postMessage({
        type: "create-local-patch",
        filePaths: settings.filePaths,
        staged: settings.staged,
        mixed: settings.mixed,
        toClipboard: clipboard,
        file: fileInput.value.trim(),
        basePath: base,
        reverse: dialog.overlay.querySelector<HTMLInputElement>("#cp-patch-reverse")!.checked,
        encoding: dialog.overlay.querySelector<HTMLSelectElement>("#cp-patch-encoding")!.value,
        ...(settings.changelists ? { changelists: settings.changelists } : {}),
      });
    },
  });
  const fileInput = dialog.overlay.querySelector<HTMLInputElement>("#cp-patch-file")!;
  const browseFile = dialog.overlay.querySelector<HTMLButtonElement>('[data-patch-browse="file"]')!;
  const update = () => {
    const clipboard = dialog.overlay.querySelector<HTMLInputElement>('input[name="cp-patch-target"][value="clipboard"]')!.checked;
    fileInput.disabled = clipboard;
    browseFile.disabled = clipboard;
    dialog.setError("");
  };
  dialog.overlay.querySelectorAll('input[name="cp-patch-target"]').forEach((radio) => radio.addEventListener("change", update));
  dialog.overlay.querySelectorAll<HTMLButtonElement>("[data-patch-browse]").forEach((button) => {
    button.addEventListener("click", () => {
      const kind = button.dataset.patchBrowse === "file" ? "file" : "base";
      const current = dialog.overlay.querySelector<HTMLInputElement>(kind === "file" ? "#cp-patch-file" : "#cp-patch-base")!.value;
      vscode.postMessage({ type: "pick-patch-path", kind, current });
    });
  });
  update();
  (settings.toClipboard ? dialog.ok : fileInput).focus();
}

// ── Changelists (Git.Stage.Disable: ChangesListView, ChangesViewPopupMenu) ──

/** A change of the working tree against HEAD (unversioned files apart). */
function changelistChange(filePath: string): FileChange | undefined {
  const unstaged = state.unstaged.find((file) => file.path === filePath);
  const staged = state.staged.find((file) => file.path === filePath);
  if (unstaged?.status === "conflicted" || staged?.status === "conflicted") return { ...(unstaged ?? staged)!, status: "conflicted", staged: false };
  if (staged && unstaged?.status !== "untracked") {
    // Staged addition / rename stays one; a later local deletion wins.
    const status = unstaged?.status === "deleted" ? "deleted" : staged.status;
    return { ...staged, status, staged: false };
  }
  return unstaged ? { ...unstaged, staged: false } : undefined;
}

function changelistGroups(): {
  lists: Array<{ list: Changelist; files: FileChange[] }>;
  unversioned: FileChange[];
  conflicted: FileChange[];
} {
  const paths = [...new Set([...state.staged, ...state.unstaged].map((file) => file.path))];
  const lists = state.changelists.length > 0
    ? state.changelists
    : [{ id: "default", name: "Changes", isDefault: true, files: [] as string[] }];
  const active = lists.find((list) => list.isDefault) ?? lists[0];
  const byList = new Map<string, FileChange[]>(lists.map((list) => [list.id, []]));
  const unversioned: FileChange[] = [];
  const conflicted: FileChange[] = [];
  for (const filePath of paths) {
    const change = changelistChange(filePath);
    if (!change) continue;
    if (change.status === "conflicted") conflicted.push(change);
    else if (change.status === "untracked") unversioned.push(change);
    else (byList.get((lists.find((list) => list.files.includes(filePath)) ?? active).id) ?? []).push(change);
    // Partial changelists: the file shows in each changelist with some of its lines.
    if (change.status !== "conflicted" && change.status !== "untracked") {
      for (const list of lists) if (list.partial?.includes(filePath)) byList.get(list.id)?.push(change);
    }
  }
  // ChangesListView: the active list first, then by name.
  const ordered = [...lists].sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name));
  return { lists: ordered.map((list) => ({ list, files: byList.get(list.id) ?? [] })), unversioned, conflicted };
}

/** The inclusion key of a file under a changelist holding some of its lines (not its own changelist). */
function partialInclusionKey(filePath: string, listId: string): string {
  return `${filePath}\u0000${listId}`;
}

/** The changelist node a row is under (changelists mode). */
function rowChangelist(row: HTMLElement): string | undefined {
  const target = row.dataset.changelist ?? row.closest<HTMLElement>(".stage-root-group[data-changelist-target]")?.dataset.changelistTarget?.replace(/^cl:/, "");
  return target && state.changelists.some((list) => list.id === target) ? target : undefined;
}

/** The changelist of a tree node of the changelists tree ("group:cl:<id>", "dir:cl:<id>:…"). */
function nodeChangelist(nodeKey: string | null | undefined): string | undefined {
  return /^(?:group|dir):cl:([^:]+)/.exec(nodeKey ?? "")?.[1];
}

/**
 * A file with lines in several changelists has a row under each (ChangeListChange): the
 * changelists whose rows of each selected file are selected, by selection key.
 */
const selectedRowChangelists = new Map<string, Set<string>>();

/** Some of the file's lines are in another changelist than the file's own. */
function isPartialFile(filePath: string): boolean {
  return state.changelists.some((list) => list.partial?.includes(filePath));
}

/**
 * The changelists of the selection for each file of `paths` that has lines in several: the
 * changelist node selected (`listId`), else the changelists of its selected rows, else its own.
 * RollbackWorker.revertPartialChanges, ShelveChangesManager, IdeaTextPatchBuilder and
 * moveChangesTo act on those changelists' lines only.
 */
function selectedChangelistsOf(paths: string[], listId?: string): Record<string, string[]> | undefined {
  const result = pathRecord<string[]>();
  for (const filePath of paths) {
    if (!isPartialFile(filePath)) continue;
    const own = state.changelists.find((list) => list.files.includes(filePath))?.id ?? "default";
    const rows = [...(selectedRowChangelists.get(fileSelectionKey(filePath, false)) ?? [])];
    result[filePath] = listId ? [listId] : rows.length > 0 ? rows : [own];
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/** selectedChangelistsOf for the tree selection now (a node, or rows). */
function treeSelectionChangelists(paths: string[]): Record<string, string[]> | undefined {
  return selectedChangelistsOf(paths, nodeChangelist(state.selectedNodeKey));
}

/** The changelists of dragged entries (dragstart records them with the rows' changelists). */
function draggedChangelists(entries: Array<{ path?: string; changelists?: string[] }>): Record<string, string[]> | undefined {
  const result = pathRecord<string[]>();
  for (const entry of entries) {
    if (entry.path && entry.changelists && entry.changelists.length > 0 && isPartialFile(entry.path)) result[entry.path] = entry.changelists;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/** PartialCommitInclusionModel: the active changelist's changes unless toggled; unversioned files only when checked. */
function isIncludedInCommit(filePath: string): boolean {
  const explicit = state.clInclusion[filePath];
  if (explicit !== undefined) return explicit;
  const separator = filePath.indexOf("\u0000");
  if (separator >= 0) return !!state.changelists.find((list) => list.id === filePath.slice(separator + 1))?.isDefault;
  const change = changelistChange(filePath);
  if (!change || change.status === "untracked" || change.status === "conflicted") return false;
  const lists = state.changelists;
  const owner = lists.find((list) => list.files.includes(filePath));
  return !owner || owner.isDefault || lists.length === 0;
}

function includedChangelistPaths(): string[] {
  const paths = [...new Set([...state.staged, ...state.unstaged].map((file) => file.path))];
  return paths.filter((filePath) => {
    const change = changelistChange(filePath);
    return !!change && change.status !== "conflicted" && includedChangelistsOf(filePath).length > 0;
  });
}

/**
 * The changelists whose lines of a file are committed: its own changelist when the file is
 * checked there, and each changelist holding some of its lines where it is checked.
 */
function includedChangelistsOf(filePath: string): string[] {
  const owner = state.changelists.find((list) => list.files.includes(filePath)) ?? state.changelists.find((list) => list.isDefault);
  const partialLists = state.changelists.filter((list) => list.partial?.includes(filePath));
  return [
    ...(isIncludedInCommit(filePath) && owner ? [owner.id] : []),
    ...partialLists.filter((list) => isIncludedInCommit(partialInclusionKey(filePath, list.id))).map((list) => list.id),
  ].concat(!owner && isIncludedInCommit(filePath) ? ["default"] : []);
}

/** Partial changelists in the commit request: the included changelists of each file that has several. */
function includedPartialChangelists(): Record<string, string[]> | undefined {
  const result = pathRecord<string[]>();
  for (const filePath of includedChangelistPaths()) {
    if (state.changelists.some((list) => list.partial?.includes(filePath))) result[filePath] = includedChangelistsOf(filePath);
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function setIncludedInCommit(paths: string[], included: boolean): void {
  for (const filePath of paths) state.clInclusion[filePath] = included;
  state.commitCheckError = null;
  saveState();
  renderFileLists();
  updateCommitStatusRow();
}

function renderInclusionCheck(paths: string[]): string {
  return `<input type="checkbox" class="cl-include-check" data-paths="${escapeHtml(JSON.stringify(paths))}" aria-label="Include in commit" tabindex="-1">`;
}

/**
 * ChangesViewPopupMenu (VcsActions.xml:186-221) for the selected changes or
 * changelist: Commit File…, Rollback…, Move to Another Changelist…, Show
 * Diff, Jump to Source | Delete…, Add to VCS | changelist actions, patches,
 * Shelve Changes… | Refresh | Git ▸.
 */
function showChangelistContextMenu(event: MouseEvent, paths: string[], listId?: string): void {
  const changes = paths.map((filePath) => changelistChange(filePath)).filter((change): change is FileChange => !!change);
  const tracked = changes.filter((change) => change.status !== "untracked" && change.status !== "conflicted");
  const unversioned = changes.filter((change) => change.status === "untracked").map((change) => change.path);
  const list = listId ? state.changelists.find((candidate) => candidate.id === listId) : undefined;
  const entries = paths.map((filePath) => ({ path: filePath, staged: false }));
  // The changelists of the node, or of the rows picked, for files with lines in several (ChangeListChange).
  const changelists = selectedChangelistsOf(paths, listId ?? nodeChangelist(state.selectedNodeKey));
  const onDisk = changes.some((change) => change.status !== "deleted");
  const items: MenuItem[] = [];
  if (tracked.length + unversioned.length > 0) {
    items.push({
      // CommonCheckinFilesAction: "Commit File…" / "Commit Files…" includes only these and activates the message.
      label: paths.length === 1 ? "Commit File…" : "Commit Files…",
      action: () => {
        const selected = new Set(paths);
        for (const filePath of [...new Set([...state.staged, ...state.unstaged].map((file) => file.path))]) {
          // A file with lines in several changelists: the changelists picked (ChangeListChange) are
          // included, its other changelists' lines are not.
          const lists = ownEntry(changelists, filePath);
          const own = state.changelists.find((list) => list.files.includes(filePath))?.id;
          state.clInclusion[filePath] = selected.has(filePath) && (!lists || (!!own && lists.includes(own)));
          for (const list of state.changelists.filter((candidate) => candidate.partial?.includes(filePath))) {
            state.clInclusion[partialInclusionKey(filePath, list.id)] = selected.has(filePath) && (!lists || lists.includes(list.id));
          }
        }
        saveState();
        renderFileLists();
        updateCommitStatusRow();
        document.getElementById("commit-message")?.focus();
      },
    });
  }
  if (tracked.length > 0) {
    items.push({ label: "Rollback…", icon: "↶", kbd: shortcutText("unstage"), action: () => showRollbackChangesDialog(tracked.map((change) => change.path), changelists ?? null) });
  }
  if (tracked.length > 0) {
    items.push({ label: "Move to Another Changelist…", kbd: IS_MAC ? "⇧⌘M" : "Alt+Shift+M", action: () => showMoveToChangelistDialog(tracked.map((change) => change.path), { changelists }) });
  }
  if (changes.length > 0) {
    items.push(
      { label: "Show Diff", icon: "⇆", kbd: shortcutText("diff"), action: () => openTreeDiff(entries, entries[0]) },
      { label: "Show Diff in a New Tab", icon: "⇆", action: () => openTreeDiff(entries, entries[0], true) },
    );
    if (onDisk) {
      items.push({ label: "Jump to Source", icon: "✎", kbd: shortcutText("jumpToSource"), action: () => vscode.postMessage({ type: "open-files-in-editor", paths }) });
    }
  }
  items.push({ kind: "separator" });
  if (onDisk) items.push({ label: "Delete…", kbd: shortcutText("delete"), action: () => vscode.postMessage({ type: "delete-files", paths }) });
  if (unversioned.length > 0) {
    items.push({ label: "Add to VCS", icon: "+", kbd: shortcutText("stage"), action: () => requestStaging(unversioned, true) });
  }
  items.push({ kind: "separator" });
  items.push({ label: "New Changelist…", action: () => showChangelistDialog(undefined, tracked.map((change) => change.path)) });
  if (list) {
    items.push(
      { label: "Delete Changelist", disabled: list.isDefault && state.changelists.length < 2, action: () => vscode.postMessage({ type: "delete-changelist-dialog", id: list.id }) },
      { label: "Set Active Changelist", disabled: list.isDefault, kbd: IS_MAC ? "⌃Space" : "Ctrl+Space", action: () => vscode.postMessage({ type: "set-default-changelist", id: list.id }) },
      { label: "Edit Changelist…", kbd: "F2", action: () => showChangelistDialog(list) },
    );
  }
  if (tracked.length + unversioned.length > 0) {
    const patchPaths = [...tracked, ...changes.filter((change) => change.status === "untracked")].map((change) => change.path);
    items.push(
      { label: "Create Patch…", icon: "⊟", action: () => vscode.postMessage({ type: "create-patch", filePaths: patchPaths, mixed: true, output: "dialog", ...(changelists ? { changelists } : {}) }) },
      { label: "Copy as Patch to Clipboard", action: () => vscode.postMessage({ type: "create-patch", filePaths: patchPaths, mixed: true, output: "clipboard", ...(changelists ? { changelists } : {}) }) },
      { label: "Shelve Changes…", action: () => vscode.postMessage({ type: "shelve-file-dialog", filePaths: patchPaths, ...(changelists ? { changelists } : {}) }) },
    );
  }
  items.push({ kind: "separator" }, { label: "Refresh", icon: "↻", action: () => vscode.postMessage({ type: "refresh" }) });
  // VersionControlsGroup ▸ Git.ContextMenu: the conflict actions.
  if (changes.length > 0) {
    items.push({ kind: "separator" }, {
      label: "Git",
      submenuArrow: true,
      action: () => showContextMenu(lastContextMenuPoint.x + 12, lastContextMenuPoint.y, [
        { label: "Resolve Conflicts…", action: () => showConflictsDialog() },
        { label: "Revert Resolved", icon: "↶", action: () => vscode.postMessage({ type: "revert-resolved", paths }) },
      ]),
    });
  }
  showContextMenu(event.clientX, event.clientY, items);
}

/** NewEditChangelistPanel: "New Changelist" / "Edit Changelist" with Name, Comment and "Set active". */
function showChangelistDialog(list?: Changelist, filePaths: string[] = []): void {
  const dialog = openCpDialog({
    id: "cp-changelist-dialog",
    title: list ? "Edit Changelist" : "New Changelist",
    okLabel: "OK",
    body: `
      <div class="cp-form">
        <label class="cp-form-label" for="cp-changelist-name">Name:</label>
        <input class="cp-input" id="cp-changelist-name" value="${escapeHtml(list?.name ?? "")}" autocomplete="off" spellcheck="false">
        <label class="cp-form-label cp-form-top" for="cp-changelist-comment">Comment:</label>
        <textarea class="cp-input" id="cp-changelist-comment" rows="4">${escapeHtml(list?.comment ?? "")}</textarea>
        <span></span>
        <label class="cp-checkbox"><input type="checkbox" id="cp-changelist-active" ${list?.isDefault ? "checked disabled" : ""}> Set active</label>
      </div>`,
    onOk: () => {
      const name = nameInput.value.trim();
      if (!name) {
        // VcsBundle new.changelist.empty.name.error.
        dialog.setError("Cannot create new changelist with empty name");
        return false;
      }
      if (state.changelists.some((candidate) => candidate.name === name && candidate.id !== list?.id)) {
        dialog.setError("A changelist with that name already exists");
        return false;
      }
      const comment = dialog.overlay.querySelector<HTMLTextAreaElement>("#cp-changelist-comment")!.value.trim() || undefined;
      const setActive = dialog.overlay.querySelector<HTMLInputElement>("#cp-changelist-active")!.checked;
      vscode.postMessage(list
        ? { type: "changelist-edit", id: list.id, name, comment, setActive }
        : { type: "changelist-create", name, comment, setActive, filePaths });
    },
  });
  const nameInput = dialog.overlay.querySelector<HTMLInputElement>("#cp-changelist-name")!;
  nameInput.addEventListener("input", () => dialog.setError(""));
  nameInput.focus();
  nameInput.select();
}

/** ChangeListChooser "Move to Another Changelist": an existing list, or a new one ("New") by name. */
function showMoveToChangelistDialog(
  filePaths: string[],
  options: { lines?: { ranges: Array<{ vcs: string; current: string; vcsLine1?: number; occurrence?: number; base?: string }>; affected: string[]; sameFile: string[] }; changelists?: Record<string, string[]> } = {},
): void {
  // MoveChangesToAnotherListAction of ChangeListChanges: only those changelists' lines move.
  const changelists = options.lines ? undefined : options.changelists ?? treeSelectionChangelists(filePaths);
  const current = options.lines
    ? new Set(options.lines.affected)
    : new Set(filePaths.map((filePath) => state.changelists.find((list) => list.files.includes(filePath))?.id));
  const others = state.changelists.filter((list) => !(current.size === 1 && current.has(list.id)));
  // MoveChangesToAnotherListAction.askTargetChangelist: another changelist of the file's lines first.
  const preferred = options.lines ? others.filter((list) => options.lines!.sameFile.includes(list.id)) : [];
  const suggested = preferred.find((list) => list.isDefault) ?? preferred[0] ?? others.find((list) => list.isDefault) ?? others[0];
  const dialog = openCpDialog({
    id: "cp-move-changelist-dialog",
    // action.Vcs.MoveChangedLinesToChangelist.text / action.ChangesView.Move.text, without the ellipsis.
    title: options.lines ? "Move Lines to Another Changelist" : "Move to Another Changelist",
    okLabel: "OK",
    body: `
      <div class="cp-form">
        <label class="cp-form-label" for="cp-move-changelist-name">To changelist:</label>
        <div class="cp-form-field changelist-chooser"><input class="cp-input" id="cp-move-changelist-name" list="cp-move-changelist-names" value="${escapeHtml(suggested?.name ?? "")}" autocomplete="off" spellcheck="false"><span class="changelist-new-tag" hidden>New</span></div>
        <datalist id="cp-move-changelist-names">${state.changelists.map((list) => `<option value="${escapeHtml(list.name)}"></option>`).join("")}</datalist>
        <span></span>
        <label class="cp-checkbox"><input type="checkbox" id="cp-move-changelist-active"> Set active</label>
      </div>`,
    onOk: () => {
      const name = nameInput.value.trim();
      if (!name) {
        dialog.setError("Cannot create new changelist with empty name");
        return false;
      }
      const existing = state.changelists.find((list) => list.name === name);
      const setActive = dialog.overlay.querySelector<HTMLInputElement>("#cp-move-changelist-active")!.checked;
      if (options.lines) {
        vscode.postMessage({
          type: "changelist-move-lines", filePath: filePaths[0], ranges: options.lines.ranges, setActive,
          ...(existing ? { changelistId: existing.id } : { newName: name }),
        });
        return;
      }
      vscode.postMessage(existing
        ? { type: "changelist-move-files", filePaths, changelistId: existing.id, setActive, ...(changelists ? { changelists } : {}) }
        : { type: "changelist-move-files", filePaths, newName: name, setActive, ...(changelists ? { changelists } : {}) });
    },
  });
  const nameInput = dialog.overlay.querySelector<HTMLInputElement>("#cp-move-changelist-name")!;
  const newTag = dialog.overlay.querySelector<HTMLElement>(".changelist-new-tag")!;
  const update = () => {
    const name = nameInput.value.trim();
    newTag.hidden = !name || state.changelists.some((list) => list.name === name);
    dialog.setError("");
  };
  nameInput.addEventListener("input", update);
  update();
  nameInput.focus();
  nameInput.select();
}

/**
 * RollbackChangesDialog: "Rollback Changes", the changes to roll back and "Delete local copies of
 * added files". `changelists`: of each file with lines in several, the changelists whose lines go
 * (RollbackWorker.revertPartialChanges); undefined: the tree selection's; null: whole files.
 */
function showRollbackChangesDialog(paths: string[], changelists: Record<string, string[]> | null | undefined = treeSelectionChangelists(paths)): void {
  removeContextMenu();
  const changes = paths.map((filePath) => changelistChange(filePath))
    .filter((change): change is FileChange => !!change && change.status !== "untracked" && change.status !== "conflicted");
  if (changes.length === 0) return;
  const hasAdded = changes.some((change) => change.status === "added");
  openPatchFilesDialog({
    id: "cp-rollback-dialog",
    title: "Rollback Changes",
    okLabel: "Rollback",
    files: changes.map((change) => ({ path: change.path, oldPath: change.oldPath, status: change.status, valid: true })),
    footer: hasAdded ? '<label class="cp-checkbox patch-dialog-remove"><input type="checkbox" id="cp-rollback-delete-added"> Delete local copies of added files</label>' : "",
    onDiff: (diffPaths) => openTreeDiff(diffPaths.map((filePath) => ({ path: filePath, staged: false })), null),
    onOk: (included, overlay) => vscode.postMessage({
      type: "rollback-changes",
      paths: included,
      deleteAdded: !!overlay.querySelector<HTMLInputElement>("#cp-rollback-delete-added")?.checked,
      ...(changelists ? { changelists: Object.fromEntries(Object.entries(changelists).filter(([filePath]) => included.includes(filePath))) } : {}),
    }),
  });
}
