import {
  FileChange,
  ShelfEntry,
  StashEntry,
  OperationState,
  Changelist,
} from "../shared/types";

const vscode = acquireVsCodeApi();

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
  staged: [] as FileChange[],
  unstaged: [] as FileChange[],
  commitMessage: "",
  amend: false,
  amendTargetHash: "HEAD" as string,
  recentCommits: [] as { hash: string; subject: string; date: string }[],
  messageHistory: [] as string[],
  historyIndex: -1,
  // New state fields
  noVerify: false,
  signCommit: false,
  shelves: [] as ShelfEntry[],
  shelfExpanded: true,
  stashes: [] as StashEntry[],
  stashExpanded: true,
  operationState: { type: "none" } as OperationState,
  // Hunk diff state
  selectedFile: null as { path: string; staged: boolean } | null,
  hunkFile: null as string | null,
  hunkStaged: false,
  requestedHunkDiff: null as { path: string; staged: boolean } | null,
  hunkDiff: null as HunkBlock[] | null,
  hunkLoading: false,
  // Feature state
  changelists: [] as Changelist[],
  changelistCollapsed: {} as Record<string, boolean>, // id -> collapsed
  selectedLines: new Set<string>(), // for line-level staging
  hunkVisibleLines: {} as Record<string, number>,
  // View options (Stage 3)
  groupByDir: false,
  showIgnored: false,
  ignoredFiles: [] as string[],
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
  committing: false,
  commitSlow: false,
  directoryCollapsed: {} as Record<string, boolean>,
  hunkPanelHeight: 240,
  expandedShelfIds: [] as string[],
};

let commitWatchdog: number | null = null;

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
}

// Restore state
const saved = vscode.getState();
if (saved) {
  state = { ...state, ...saved };
}
if (!Array.isArray(state.selectedFileKeys)) state.selectedFileKeys = [];
if (!Array.isArray(state.pendingPaths)) state.pendingPaths = [];
if (!Array.isArray(state.expandedShelfIds)) state.expandedShelfIds = [];
state.statusLoaded = false;
state.statusLoading = true;
state.statusError = null;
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
  if (state.showIgnored) {
    vscode.postMessage({ type: "fetch-ignored-files" });
  }
});

window.addEventListener("message", (event) => {
  const msg = event.data;
  switch (msg.type) {
    case "staged-files-updated":
      state.staged = msg.staged;
      state.unstaged = msg.unstaged;
      state.statusLoaded = true;
      state.statusLoading = false;
      state.statusError = null;
      state.pendingPaths = [];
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
        }
      }
      reconcileFileSelection();
      renderFileLists();
      updateCommitStatusRow();
      renderHunkDiffPanel();
      renderOperationBanner();
      break;
    case "recent-commits-loaded":
      state.recentCommits = msg.commits;
      render();
      break;
    case "commit-success":
      if (!msg.preserveDraft) {
        if (state.commitMessage) {
          state.messageHistory.unshift(state.commitMessage);
          if (state.messageHistory.length > 50) state.messageHistory.pop();
        }
        state.commitMessage = "";
        state.amend = false;
        state.amendTargetHash = "HEAD";
        state.recentCommits = [];
        state.historyIndex = -1;
      }
      setCommitInProgress(false);
      state.statusError = null;
      saveState();
      render();
      break;
    case "commit-error":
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
      }
      break;
    case "stash-list-loaded":
      state.stashes = msg.entries;
      renderSavedWorkArea();
      break;
    case "operation-state":
      state.operationState = msg.state;
      renderOperationBanner();
      updateCommitStatusRow();
      break;
    case "file-diff-loaded":
      state.hunkLoading = false;
      if (
        msg.filePath === state.hunkFile &&
        msg.staged === state.hunkStaged
      ) {
        state.hunkDiff = parseHunks(msg.filePath, msg.diff, msg.staged);
        state.selectedLines = new Set<string>();
        state.hunkVisibleLines = {};
        state.requestedHunkDiff = null;
        renderHunkDiffPanel();
      }
      break;
    case "changelists-loaded":
      state.changelists = msg.changelists;
      renderFileLists();
      break;
    case "ignored-files-loaded":
      state.ignoredFiles = msg.files;
      renderFileLists();
      break;
  }
});

window.addEventListener("resize", () => {
  applyCommitPanelHeight();
});

function render(): void {
  const root = document.getElementById("root")!;
  root.innerHTML = `
    <div class="commit-toolwindow">
      <div class="commit-panel">
        <div id="operation-banner" role="status" aria-live="polite"></div>
        <div class="changes-toolbar" id="changes-toolbar" role="toolbar" aria-label="Local changes actions">
          <button class="icon-btn" id="btn-toolbar-diff" title="Show Diff"><span class="codicon codicon-diff"></span></button>
          <button class="icon-btn" id="btn-toolbar-refresh" title="Refresh"><span class="codicon codicon-refresh"></span></button>
          <button class="icon-btn" id="btn-toolbar-stage-all" title="Stage All Files"><span class="codicon codicon-add"></span></button>
          <button class="icon-btn" id="btn-toolbar-unstage-all" title="Unstage All Files"><span class="codicon codicon-remove"></span></button>
          <button class="icon-btn" id="btn-toolbar-stash" title="Stash Changes"><span class="codicon codicon-archive"></span></button>
          <span class="toolbar-separator"></span>
          <button class="icon-btn" id="btn-toolbar-view-options" title="View Options" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-eye"></span></button>
          <span class="toolbar-separator"></span>
          <button class="icon-btn" id="btn-toolbar-locate" title="Select File in Project"><span class="codicon codicon-target"></span></button>
          <button class="icon-btn" id="btn-toolbar-expand-all" title="Expand All"><span class="codicon codicon-expand-all"></span></button>
          <button class="icon-btn" id="btn-toolbar-collapse-all" title="Collapse All"><span class="codicon codicon-collapse-all"></span></button>
          <button class="icon-btn" id="btn-toolbar-more" title="More Actions" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-ellipsis"></span></button>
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
  state.selectedFileKeys = state.selectedFileKeys.filter((key) => valid.has(key));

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

function markPathsPending(paths: string[]): void {
  state.pendingPaths = Array.from(new Set([...state.pendingPaths, ...paths]));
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

// Move a file between `state.staged` and `state.unstaged` to reflect the
// user's click intent before the backend round-trip completes. Eliminates
// visual bouncing when rapid clicks or unrelated refreshes race with the
// staging operation. The authoritative state still comes from the backend;
// this just bridges the gap.
function applyOptimisticStage(filePath: string, shouldStage: boolean): void {
  if (shouldStage) {
    const idx = state.unstaged.findIndex((f) => f.path === filePath);
    if (idx < 0) return;
    const [file] = state.unstaged.splice(idx, 1);
    if (!state.staged.some((f) => f.path === filePath)) {
      state.staged.push({ ...file, staged: true });
    }
  } else {
    const idx = state.staged.findIndex((f) => f.path === filePath);
    if (idx < 0) return;
    const [file] = state.staged.splice(idx, 1);
    if (!state.unstaged.some((f) => f.path === filePath)) {
      state.unstaged.push({ ...file, staged: false });
    }
  }
}

function renderFileLists(): void {
  const container = document.getElementById("file-lists");
  if (!container) return;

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
    const checked = options.files.every((file) => file.__staged);
    const stageable = options.stageable !== false && options.files.length > 0;
    const pending = options.files.some((file) =>
      state.pendingPaths.includes(file.path),
    );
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
          ${stageable ? `<input type="checkbox" class="group-checkbox" data-group-id="${options.id}" aria-label="${checked ? "Unstage" : "Stage"} all files in ${escapeHtml(options.name)}" ${checked ? "checked" : ""} ${pending ? "disabled" : ""}>` : '<span class="tree-checkbox-spacer"></span>'}
          <span class="stage-root-name">${escapeHtml(options.name)}</span>
          <span class="stage-root-count">${options.files.length}</span>
          ${options.resolve ? '<button class="stage-root-link" id="btn-resolve-conflicts" type="button">Resolve</button>' : ""}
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
      name: "Merge Conflicts",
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
      name: "Unversioned Files",
      files: unversioned,
    }),
  ];

  if (state.showIgnored && state.ignoredFiles.length > 0) {
    const collapsed = !!state.changelistCollapsed.__ignored__;
    roots.push(`
      <div class="stage-root-group ignored-root-group">
        <div class="stage-root-header" data-group-id="__ignored__" role="treeitem" aria-expanded="${!collapsed}" tabindex="0">
          <span class="codicon ${collapsed ? "codicon-chevron-right" : "codicon-chevron-down"} tree-expander"></span>
          <span class="tree-checkbox-spacer"></span>
          <span class="stage-root-name">Ignored Files</span>
          <span class="stage-root-count">${state.ignoredFiles.length}</span>
        </div>
        ${collapsed ? "" : `
          <div class="file-list stage-file-list ignored-file-list">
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

  document.getElementById("btn-resolve-conflicts")?.addEventListener("click", (event) => {
    event.stopPropagation();
    const firstConflict = conflicts[0];
    if (firstConflict) {
      state.selectedFile = { path: firstConflict.path, staged: false };
      showFileContextMenu(event as MouseEvent, firstConflict.path, false);
    }
  });

  container.querySelectorAll<HTMLInputElement>(".group-checkbox").forEach((checkbox) => {
    checkbox.addEventListener("mousedown", (event) => event.stopPropagation());
    checkbox.addEventListener("click", (event) => {
      event.stopPropagation();
      const groupId = checkbox.dataset.groupId;
      if (!groupId) return;
      const shouldStage = checkbox.checked;
      const files = getGroupFiles(groupId);
      const paths = files
        .filter((file) => file.__staged !== shouldStage)
        .map((file) => file.path);
      if (paths.length === 0) return;

      markPathsPending(paths);
      for (const path of paths) applyOptimisticStage(path, shouldStage);
      moveSelectionStage(paths, shouldStage);
      renderFileLists();
      updateCommitStatusRow();
      vscode.postMessage({
        type: shouldStage ? "stage-files" : "unstage-files",
        paths,
      });
    });
  });

  const rows = [...container.querySelectorAll<HTMLElement>(".file-item")];
  rows.forEach((row) => {
    const filePath = row.dataset.path;
    if (!filePath) return;
    const isStaged = row.dataset.staged === "true";
    const checkbox = row.querySelector<HTMLInputElement>(".file-checkbox");

    checkbox?.addEventListener("mousedown", (event) => event.stopPropagation());
    checkbox?.addEventListener("click", (event) => {
      event.stopPropagation();
      const shouldStage = (event.currentTarget as HTMLInputElement).checked;
      markPathsPending([filePath]);
      applyOptimisticStage(filePath, shouldStage);
      state.selectedFile = { path: filePath, staged: shouldStage };
      state.selectedFileKeys = [fileSelectionKey(filePath, shouldStage)];
      state.selectionAnchorKey = fileSelectionKey(filePath, shouldStage);
      moveSelectionStage([filePath], shouldStage);
      renderFileLists();
      updateCommitStatusRow();
      vscode.postMessage({
        type: shouldStage ? "stage-file" : "unstage-file",
        path: filePath,
      });
    });

    const revertButton = row.querySelector<HTMLButtonElement>(".file-revert-btn");
    revertButton?.addEventListener("mousedown", (event) => event.stopPropagation());
    revertButton?.addEventListener("click", (event) => {
      event.stopPropagation();
      vscode.postMessage({ type: "revert-file", path: filePath });
    });

    row.addEventListener("click", (event) => {
      const target = event.target as HTMLElement;
      if (target.closest(".file-checkbox, .file-revert-btn")) return;
      selectFileRow(container, row, filePath, isStaged, true, {
        additive: event.ctrlKey || event.metaKey,
        range: event.shiftKey,
      });
    });
    row.addEventListener("dblclick", (event) => {
      const target = event.target as HTMLElement;
      if (target.closest(".file-checkbox, .file-revert-btn")) return;
      event.preventDefault();
      selectFileRow(container, row, filePath, isStaged);
      openSelectedFileDiff();
    });
    row.addEventListener("keydown", (event) => {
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
        } else {
          checkbox?.click();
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
      if (target.closest(".file-checkbox, .file-revert-btn")) {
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
      if ((event.target as HTMLElement).closest(".group-checkbox, .stage-root-link")) return;
      toggle();
    });
    header.addEventListener("keydown", (event) => {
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
      if (event.key === "Enter" || event.key === " ") {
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
      const shouldStage = group.dataset.stageTarget === "stage";
      const paths = Array.from(
        new Set(
          dragged
            .filter((entry) => entry.staged !== shouldStage)
            .map((entry) => entry.path),
        ),
      );
      if (paths.length === 0) return;
      markPathsPending(paths);
      paths.forEach((path) => applyOptimisticStage(path, shouldStage));
      moveSelectionStage(paths, shouldStage);
      renderFileLists();
      updateCommitStatusRow();
      vscode.postMessage({
        type: shouldStage ? "stage-files" : "unstage-files",
        paths,
      });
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

  updateChangesToolbarState();
}

function renderIgnoredFileItem(filePath: string): string {
  const fileName = filePath.split("/").pop() || filePath;
  const parentPath = filePath.slice(0, filePath.length - fileName.length).replace(/\/$/, "");
  return `
    <div class="ignored-file-item" data-path="${escapeHtml(filePath)}">
      <span class="tree-indent-spacer"></span>
      <span class="tree-checkbox-spacer"></span>
      <span class="file-type-icon">${getCommitFileIcon(fileName)}</span>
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
  const rows = [...container.querySelectorAll<HTMLElement>(".file-item")];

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
  if (focus) row.focus({ preventScroll: true });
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
  state.requestedHunkDiff = { path: filePath, staged: isStaged };
  state.hunkLoading = true;
  state.hunkDiff = null;
  state.hunkVisibleLines = {};
  renderHunkDiffPanel();
  vscode.postMessage({
    type: "get-file-diff",
    path: filePath,
    staged: isStaged,
  });
}

function scheduleHunkRecovery(filePath: string, staged: boolean): void {
  window.setTimeout(() => {
    if (
      !state.hunkLoading ||
      state.hunkFile !== filePath ||
      state.hunkStaged !== staged
    ) {
      return;
    }
    state.requestedHunkDiff = { path: filePath, staged };
    vscode.postMessage({ type: "get-file-diff", path: filePath, staged });
  }, 8_000);
}

function updateChangesToolbarState(): void {
  const hasSelection = !!state.selectedFile;
  const diffButton = document.getElementById(
    "btn-toolbar-diff",
  ) as HTMLButtonElement | null;
  const locateButton = document.getElementById(
    "btn-toolbar-locate",
  ) as HTMLButtonElement | null;
  const stageAllButton = document.getElementById(
    "btn-toolbar-stage-all",
  ) as HTMLButtonElement | null;
  const unstageAllButton = document.getElementById(
    "btn-toolbar-unstage-all",
  ) as HTMLButtonElement | null;
  if (diffButton) diffButton.disabled = !hasSelection;
  if (locateButton) locateButton.disabled = !hasSelection;
  if (stageAllButton) {
    stageAllButton.disabled =
      state.statusLoading ||
      state.pendingPaths.length > 0 ||
      !state.unstaged.some((file) => file.status !== "conflicted");
  }
  if (unstageAllButton) {
    unstageAllButton.disabled =
      state.statusLoading ||
      state.pendingPaths.length > 0 ||
      state.staged.length === 0;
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
  const action = isStaged ? "Unstage Hunk" : "Stage Hunk";

  let body = "";
  if (state.hunkLoading) {
    body = '<div class="hunk-diff-loading">Loading diff...</div>';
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
                <button class="hunk-stage-btn" data-hunk-idx="${hunkIdx}">${action}</button>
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
    state.hunkVisibleLines = {};
    const fileListsEl = document.getElementById("file-lists");
    fileListsEl
      ?.querySelectorAll(".file-item.hunk-selected")
      .forEach((e) => e.classList.remove("hunk-selected"));
    renderHunkDiffPanel();
  });

  // Stage/unstage hunk buttons
  container.querySelectorAll(".hunk-stage-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const idx = parseInt((btn as HTMLElement).dataset.hunkIdx!, 10);
      const hunk = state.hunkDiff?.[idx];
      if (!hunk || !state.hunkFile) return;
      state.hunkLoading = true;
      renderHunkDiffPanel();
      vscode.postMessage({
        type: isStaged ? "unstage-hunk" : "stage-hunk",
        path: state.hunkFile,
        patch: hunk.patch,
      });
      scheduleHunkRecovery(state.hunkFile, isStaged);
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
    vscode.postMessage({
      type: isStaged ? "unstage-lines" : "stage-lines",
      filePath,
      lineRefs,
    });
    state.selectedLines = new Set<string>();
    state.hunkVisibleLines = {};
    state.hunkLoading = true;
    renderHunkDiffPanel();
    scheduleHunkRecovery(filePath, isStaged);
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
      ${stageable ? `<input type="checkbox" class="file-checkbox" aria-label="${isStaged ? "Unstage" : "Stage"} ${escapeHtml(file.path)}" ${isStaged ? "checked" : ""} ${pending ? "disabled" : ""}>` : '<span class="tree-checkbox-spacer"></span>'}
      <span class="file-type-icon">${getCommitFileIcon(fileName)}</span>
      <span class="file-path" title="${escapeHtml(file.path)}">
        <span class="file-basename">${escapeHtml(fileName)}</span>
        ${parentPath ? `<span class="file-dir">${escapeHtml(parentPath)}</span>` : ""}
        ${options.partial ? '<span class="partial-badge" title="Partially staged">partial</span>' : ""}
        ${file.oldPath ? `<span class="rename-origin" title="Renamed from ${escapeHtml(file.oldPath)}">← ${escapeHtml(file.oldPath)}</span>` : ""}
      </span>
      <div class="file-actions">
        ${pending ? '<span class="codicon codicon-loading codicon-modifier-spin file-pending-icon" title="Updating index"></span>' : !isStaged && file.status !== "conflicted" ? `<button class="file-revert-btn" title="Rollback…"><span class="codicon codicon-discard"></span></button>` : ""}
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
      vscode.postMessage({ type: "refresh" });
      if (state.showIgnored) {
        vscode.postMessage({ type: "fetch-ignored-files" });
      }
    });

  document
    .getElementById("btn-toolbar-diff")
    ?.addEventListener("click", openSelectedFileDiff);

  document
    .getElementById("btn-toolbar-stage-all")
    ?.addEventListener("click", () => {
      const paths = state.unstaged
        .filter((file) => file.status !== "conflicted")
        .map((file) => file.path);
      if (paths.length === 0) return;
      markPathsPending(paths);
      for (const path of paths) applyOptimisticStage(path, true);
      moveSelectionStage(paths, true);
      renderFileLists();
      updateCommitStatusRow();
      vscode.postMessage({ type: "stage-files", paths });
    });

  document
    .getElementById("btn-toolbar-unstage-all")
    ?.addEventListener("click", () => {
      const paths = state.staged
        .filter((file) => file.status !== "conflicted")
        .map((file) => file.path);
      if (paths.length === 0) return;
      markPathsPending(paths);
      for (const path of paths) applyOptimisticStage(path, false);
      moveSelectionStage(paths, false);
      renderFileLists();
      updateCommitStatusRow();
      vscode.postMessage({ type: "unstage-files", paths });
    });

  document.getElementById("btn-toolbar-stash")?.addEventListener("click", () => {
    vscode.postMessage({ type: "stash-all-dialog" });
  });

  document
    .getElementById("btn-toolbar-view-options")
    ?.addEventListener("click", (event) => {
      showViewOptionsPopup(event as MouseEvent);
    });

  document
    .getElementById("btn-toolbar-more")
    ?.addEventListener("click", (event) => {
      showChangesActionsPopup(event as MouseEvent);
    });

  document.getElementById("btn-toolbar-locate")?.addEventListener("click", () => {
    if (!state.selectedFile) return;
    vscode.postMessage({
      type: "reveal-file",
      path: state.selectedFile.path,
    });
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
function showChangelistsPopup(source: MouseEvent | HTMLElement): void {
  const selectedPath = state.selectedFile?.path;
  const current =
    state.changelists.find((changelist) =>
      selectedPath ? changelist.files.includes(selectedPath) : false,
    ) ||
    state.changelists.find((changelist) => changelist.isDefault) ||
    state.changelists[0];
  const menu = document.createElement("div");
  menu.className = "commit-popup-menu";
  menu.setAttribute("role", "menu");
  menu.innerHTML = `
    <div class="commit-popup-section-title">Changelists</div>
    ${state.changelists
      .map(
        (changelist) => `
          <button class="commit-popup-action changelist-popup-row" type="button" data-set-default="${escapeHtml(changelist.id)}" ${changelist.isDefault ? "disabled" : ""}>
            <span class="codicon ${changelist.isDefault ? "codicon-check" : "codicon-blank"}"></span>
            <span>${escapeHtml(changelist.name)}</span>
            <span class="changelist-popup-count">${changelist.files.length}</span>
          </button>
        `,
      )
      .join("") || '<div class="commit-popup-empty">No changelists</div>'}
    <div class="commit-popup-separator"></div>
    <button class="commit-popup-action" type="button" data-action="new"><span class="codicon codicon-add"></span><span>New Changelist…</span></button>
    <button class="commit-popup-action" type="button" data-action="rename" ${current ? "" : "disabled"}><span class="codicon codicon-edit"></span><span>Rename ${current ? escapeHtml(`\"${current.name}\"`) : "Changelist"}…</span></button>
    <button class="commit-popup-action" type="button" data-action="remove" ${!current || current.isDefault ? "disabled" : ""}><span class="codicon codicon-trash"></span><span>Remove ${current ? escapeHtml(`\"${current.name}\"`) : "Changelist"}</span></button>
  `;
  const anchor =
    source instanceof HTMLElement
      ? source
      : (source.currentTarget as HTMLElement);
  const close = mountCommitPopup(menu, anchor);

  menu.querySelectorAll<HTMLElement>("[data-set-default]").forEach((item) => {
    item.addEventListener("click", () => {
      const id = item.dataset.setDefault;
      if (!id) return;
      close();
      vscode.postMessage({ type: "set-default-changelist", id });
    });
  });
  menu.querySelectorAll<HTMLElement>("[data-action]").forEach((item) => {
    item.addEventListener("click", () => {
      const action = item.dataset.action;
      close();
      if (action === "new") {
        vscode.postMessage({ type: "new-changelist-dialog" });
      } else if (action === "rename") {
        if (!current) return;
        vscode.postMessage({ type: "edit-changelist-dialog", id: current.id });
      } else if (action === "remove") {
        if (!current || current.isDefault) {
          showError("Cannot remove the default changelist.");
          return;
        }
        vscode.postMessage({ type: "delete-changelist-dialog", id: current.id });
      }
    });
  });
}

function showChangesActionsPopup(event: MouseEvent): void {
  const anchor = event.currentTarget as HTMLElement;
  const menu = document.createElement("div");
  menu.className = "commit-popup-menu changes-actions-menu";
  menu.setAttribute("role", "menu");
  menu.innerHTML = `
    <button class="commit-popup-action" type="button" data-action="stage-all" ${state.unstaged.some((file) => file.status !== "conflicted") ? "" : "disabled"}>
      <span class="codicon codicon-add"></span>
      <span>Stage All</span>
    </button>
    <button class="commit-popup-action" type="button" data-action="unstage-all" ${state.staged.length > 0 ? "" : "disabled"}>
      <span class="codicon codicon-remove"></span>
      <span>Unstage All</span>
    </button>
    <div class="commit-popup-separator"></div>
    <button class="commit-popup-action" type="button" data-action="rollback">
      <span class="codicon codicon-discard"></span>
      <span>Rollback Changes…</span>
    </button>
    <button class="commit-popup-action" type="button" data-action="changelists">
      <span class="codicon codicon-list-unordered"></span>
      <span>Changelists…</span>
    </button>
    <button class="commit-popup-action" type="button" data-action="shelve">
      <span class="codicon codicon-archive"></span>
      <span>Shelve Changes…</span>
    </button>
    <button class="commit-popup-action" type="button" data-action="stash">
      <span class="codicon codicon-repo-push"></span>
      <span>Stash Changes…</span>
    </button>
    <button class="commit-popup-action" type="button" data-action="shelf-view">
      <span class="codicon codicon-layers"></span>
      <span>Show Shelf</span>
    </button>
    <button class="commit-popup-action" type="button" data-action="stash-view">
      <span class="codicon codicon-git-commit"></span>
      <span>Show Stashes</span>
    </button>
    <div class="commit-popup-separator"></div>
    <button class="commit-popup-action" type="button" data-action="edit-ignored">
      <span class="codicon codicon-edit"></span>
      <span>Edit Ignored Files…</span>
    </button>
  `;
  const close = mountCommitPopup(menu, anchor);

  menu
    .querySelector<HTMLElement>('[data-action="stage-all"]')
    ?.addEventListener("click", () => {
      close();
      document.getElementById("btn-toolbar-stage-all")?.click();
    });
  menu
    .querySelector<HTMLElement>('[data-action="unstage-all"]')
    ?.addEventListener("click", () => {
      close();
      document.getElementById("btn-toolbar-unstage-all")?.click();
    });

  menu
    .querySelector<HTMLElement>('[data-action="rollback"]')
    ?.addEventListener("click", () => {
      close();
      vscode.postMessage({ type: "rollback-changes-dialog" });
    });
  menu
    .querySelector<HTMLElement>('[data-action="changelists"]')
    ?.addEventListener("click", () => {
      close();
      showChangelistsPopup(anchor);
    });
  menu
    .querySelector<HTMLElement>('[data-action="shelve"]')
    ?.addEventListener("click", () => {
      close();
      const paths = Array.from(
        new Set([...state.staged, ...state.unstaged].map((file) => file.path)),
      );
      if (paths.length > 0) {
        vscode.postMessage({ type: "shelve-file-dialog", filePaths: paths });
      }
    });
  menu
    .querySelector<HTMLElement>('[data-action="shelf-view"]')
    ?.addEventListener("click", () => {
      close();
      state.savedWorkTab = "shelf";
      saveState();
      renderSavedWorkArea();
    });
  menu
    .querySelector<HTMLElement>('[data-action="stash"]')
    ?.addEventListener("click", () => {
      close();
      vscode.postMessage({ type: "stash-all-dialog" });
    });
  menu
    .querySelector<HTMLElement>('[data-action="stash-view"]')
    ?.addEventListener("click", () => {
      close();
      state.savedWorkTab = "stash";
      saveState();
      renderSavedWorkArea();
    });
  menu
    .querySelector<HTMLElement>('[data-action="edit-ignored"]')
    ?.addEventListener("click", () => {
      close();
      vscode.postMessage({ type: "open-exclude-file" });
    });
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
    <label class="commit-popup-check-item">
      <input type="checkbox" id="vopt-show-ignored" ${state.showIgnored ? "checked" : ""}>
      <span>Show Ignored Files</span>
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
      vscode.postMessage({ type: "fetch-ignored-files" });
    } else {
      state.ignoredFiles = [];
      renderFileLists();
    }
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
      parts.push(`${unversionedCount} unversioned`);
    }
    changeSummary.textContent = parts.join(" · ");
  }

  const hasConflicts = [...state.staged, ...state.unstaged].some(
    (file) => file.status === "conflicted",
  );
  const hasCommitContent =
    state.amend || state.staged.some((file) => file.status !== "conflicted");
  const hasMessage = state.commitMessage.trim().length > 0;
  const updatingIndex = state.pendingPaths.length > 0;
  const commitEnabled =
    hasCommitContent &&
    hasMessage &&
    !hasConflicts &&
    !state.committing &&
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
  document.querySelectorAll(".commit-popup-menu").forEach((el) => el.remove());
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

  const close = () => {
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
  setTimeout(
    () => {
      document.addEventListener("mousedown", onDocumentMouseDown, true);
      document.addEventListener("keydown", onDocumentKeyDown, true);
      focusableItems()[0]?.focus();
    },
    0,
  );
  return close;
}

function showCommitOptionsPopup(event: MouseEvent): void {
  const anchor = event.currentTarget as HTMLElement;
  const menu = document.createElement("div");
  menu.className = "commit-popup-menu commit-options-menu";
  menu.setAttribute("role", "menu");
  menu.innerHTML = `
    <div class="commit-popup-section-title">Commit Options</div>
    <label class="commit-popup-check-item">
      <input type="checkbox" id="commit-opt-amend" ${state.amend ? "checked" : ""}>
      <span>Amend</span>
    </label>
    ${state.amend ? `
      <label class="commit-option-select-row">
        <span>Commit</span>
        <select id="commit-opt-amend-target">
          <option value="HEAD" ${state.amendTargetHash === "HEAD" ? "selected" : ""}>HEAD</option>
          ${state.recentCommits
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
    .querySelector<HTMLInputElement>("#commit-opt-amend")
    ?.addEventListener("change", (changeEvent) => {
      state.amend = (changeEvent.target as HTMLInputElement).checked;
      state.amendTargetHash = "HEAD";
      if (state.amend) {
        vscode.postMessage({ type: "fetch-recent-commits" });
      } else {
        state.recentCommits = [];
      }
      saveState();
      updateCommitStatusRow();
      close();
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
  if (state.pendingPaths.length > 0 || state.statusLoading) {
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
  if (!state.amend && state.staged.length === 0) {
    showError("There are no staged changes to commit");
    return;
  }
  if (state.committing) return;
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
    });
  } else {
    vscode.postMessage({
      type: state.noVerify ? "commit-no-verify" : "commit",
      message: state.commitMessage,
      amend: state.amend,
    });
  }
}

function doCommitAndPush(): void {
  if (state.pendingPaths.length > 0 || state.statusLoading) {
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
  if (!state.amend && state.staged.length === 0) {
    showError("There are no staged changes to commit");
    return;
  }
  if (state.committing) return;
  setCommitInProgress(true);
  state.statusError = null;
  updateCommitStatusRow();
  vscode.postMessage({
    type: state.noVerify ? "commit-and-push-no-verify" : "commit-and-push",
    message: state.commitMessage,
    amend: state.amend,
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
      return "unversioned";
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

function confirmStashDrop(index: number): void {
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
      vscode.postMessage({ type: "stash-drop", index });
    });
  document.body.appendChild(overlay);
  overlay.querySelector<HTMLButtonElement>("#stash-drop-confirm")?.focus();
}

function saveState(): void {
  vscode.setState({
    commitMessage: state.commitMessage,
    amend: state.amend,
    amendTargetHash: state.amendTargetHash,
    noVerify: state.noVerify,
    signCommit: state.signCommit,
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
  const file =
    state.staged.find((f) => f.path === filePath) ||
    state.unstaged.find((f) => f.path === filePath);
  const status = file?.status;
  const isUntracked = status === "untracked";
  const isConflicted = status === "conflicted";
  const currentChangelist = state.changelists.find((cl) =>
    cl.files.includes(filePath),
  );

  const items: MenuItem[] = [];

  // ── Commit / Rollback / Move to Another Changelist ──
  items.push({ kind: "group", label: "Apply" });
  const pathsToStage = selectedEntries
    .filter((entry) => {
      const selectedFile = state.unstaged.find(
        (candidate) => candidate.path === entry.path,
      );
      return !entry.staged && selectedFile?.status !== "conflicted";
    })
    .map((entry) => entry.path);
  const pathsToUnstage = selectedEntries
    .filter((entry) => entry.staged)
    .map((entry) => entry.path);
  if (pathsToStage.length > 0) {
    items.push({
      label: isMulti
        ? "Stage Selected Files"
        : isUntracked
          ? "Add to VCS"
          : "Stage File",
      icon: "+",
      action: () => {
        markPathsPending(pathsToStage);
        pathsToStage.forEach((path) => applyOptimisticStage(path, true));
        moveSelectionStage(pathsToStage, true);
        renderFileLists();
        updateCommitStatusRow();
        vscode.postMessage({ type: "stage-files", paths: pathsToStage });
      },
    });
  }
  if (pathsToUnstage.length > 0) {
    items.push({
      label: isMulti ? "Unstage Selected Files" : "Unstage File",
      icon: "−",
      action: () => {
        markPathsPending(pathsToUnstage);
        pathsToUnstage.forEach((path) => applyOptimisticStage(path, false));
        moveSelectionStage(pathsToUnstage, false);
        renderFileLists();
        updateCommitStatusRow();
        vscode.postMessage({ type: "unstage-files", paths: pathsToUnstage });
      },
    });
  }
  if (!isMulti && !isConflicted) {
    items.push({
      label: "Commit File…",
      icon: "↥",
      action: () =>
        vscode.postMessage({ type: "commit-file-dialog", path: filePath }),
    });
  }

  items.push({
    label: isMulti ? "Rollback Changes…" : "Rollback…",
    icon: "↶",
    danger: true,
    action: () => {
      if (isMulti) {
        vscode.postMessage({
          type: "rollback-changes-dialog",
          paths: selectedPaths,
        });
      } else {
        vscode.postMessage({ type: "rollback-file-dialog", path: filePath });
      }
    },
  });

  if (!isMulti && state.changelists.length > 1) {
    for (const cl of state.changelists) {
      if (cl.id === currentChangelist?.id) continue;
      items.push({
        label: `Move to "${cl.name}"`,
        action: () =>
          vscode.postMessage({
            type: "move-to-changelist",
            filePath,
            changelistId: cl.id,
          }),
      });
    }
  }

  // ── Show Diff / Jump to Source ──
  if (!isMulti) {
    items.push({ kind: "separator" });
    items.push({ kind: "group", label: "Compare" });

    items.push({
      label: "Show Diff",
      icon: "⇆",
      action: () =>
        vscode.postMessage(buildCommitPanelDiffMessage(filePath, isStaged)),
    });

    if (!isConflicted && !isUntracked) {
      items.push({
        label: "Show Partial Staging View",
        icon: "⌶",
        action: () => openPartialStagingView(filePath, isStaged),
      });
    }

    items.push({
      label: "Jump to Source",
      icon: "→",
      action: () =>
        vscode.postMessage({ type: "open-file-in-editor", path: filePath }),
    });
  }

  // ── Delete / Add to VCS ──
  items.push({ kind: "separator" });

  if (!isMulti) {
    items.push({
      label: "Delete…",
      icon: "✕",
      danger: true,
      action: () =>
        vscode.postMessage({ type: "delete-file", path: filePath }),
    });
  }

  // ── Conflict resolution ──
  if (isConflicted) {
    items.push({ kind: "separator" });
    items.push({ kind: "group", label: "Conflict" });
    items.push({
      label: "Accept Theirs",
      action: () =>
        vscode.postMessage({ type: "accept-theirs", path: filePath }),
    });
    items.push({
      label: "Accept Yours",
      action: () =>
        vscode.postMessage({ type: "accept-yours", path: filePath }),
    });
  }

  // ── Changelist / Patch / Shelve ──
  items.push({ kind: "separator" });
  items.push({ kind: "group", label: "Changelist" });

  items.push({
    label: "New Changelist...",
    icon: "+",
    action: () => vscode.postMessage({ type: "new-changelist-dialog" }),
  });

  if (currentChangelist) {
    items.push({
      label: "Edit Changelist...",
      icon: "✎",
      action: () =>
        vscode.postMessage({
          type: "edit-changelist-dialog",
          id: currentChangelist.id,
        }),
    });
  }

  const hasMixedStagingSelection = selectedEntries.some(
    (entry) => entry.staged !== isStaged,
  );
  if (!hasMixedStagingSelection) {
    items.push({ kind: "separator" });
    items.push({ kind: "group", label: "Patch" });

    items.push({
      label: "Create Patch from Local Changes…",
      action: () =>
        vscode.postMessage({
          type: "create-patch",
          filePaths: selectedPaths,
          staged: isStaged,
          output: "file",
        }),
    });

    items.push({
      label: "Copy as Patch to Clipboard",
      icon: "⧉",
      action: () =>
        vscode.postMessage({
          type: "create-patch",
          filePaths: selectedPaths,
          staged: isStaged,
          output: "clipboard",
        }),
    });
  }

  items.push({ kind: "separator" });
  items.push({ kind: "group", label: "Shelve" });

  items.push({
    label: "Shelve Changes...",
    action: () =>
      vscode.postMessage({
        type: "shelve-file-dialog",
        filePaths: selectedPaths,
      }),
  });

  items.push({
    label: "Stash This File...",
    action: () =>
      vscode.postMessage({
        type: "stash-file-dialog",
        filePaths: selectedPaths,
      }),
  });

  if (!isMulti && isUntracked) {
    items.push({
      label: "Ignore File",
      action: () =>
        vscode.postMessage({ type: "ignore-file", path: filePath }),
    });
  }

  // ── Refresh ──
  items.push({ kind: "separator" });

  items.push({
    label: "Refresh",
    action: () => vscode.postMessage({ type: "fetch-status" }),
  });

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

// Map menu unicode glyphs onto VS Code codicons. Falls back to raw glyph.
const GLYPH_TO_CODICON: Record<string, string> = {
  "↧": "arrow-circle-down",
  "↥": "arrow-circle-up",
  "↑": "arrow-up",
  "+": "add",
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
    const isExtended = "kind" in it || "icon" in it || "kbd" in it || "danger" in it || "submenuArrow" in it;
    const danger = isExtended && (it as { danger?: boolean }).danger === true;
    const icon = isExtended ? (it as { icon?: string }).icon : undefined;
    const kbd = isExtended ? (it as { kbd?: string }).kbd : undefined;
    const submenuArrow = isExtended
      ? (it as { submenuArrow?: boolean }).submenuArrow === true
      : false;

    const el = document.createElement("div");
    el.className = "context-menu-item" + (danger ? " danger" : "");
    el.setAttribute("role", "menuitem");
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
                    <div class="stash-entry" data-index="${stash.index}" role="treeitem" tabindex="0">
                      <span class="codicon codicon-git-commit stash-entry-icon"></span>
                      <span class="stash-ref">stash@{${stash.index}}</span>
                      <span class="stash-name" title="${escapeHtml(stash.message)}">${escapeHtml(stash.message || `stash@{${stash.index}}`)}</span>
                      <span class="stash-date">${formatSavedWorkDate(stash.date)}</span>
                      <div class="stash-actions">
                        <button class="icon-btn stash-apply-btn" data-index="${stash.index}" title="Apply"><span class="codicon codicon-run"></span></button>
                        <button class="icon-btn stash-pop-btn" data-index="${stash.index}" title="Pop"><span class="codicon codicon-reply"></span></button>
                        <button class="icon-btn stash-drop-btn" data-index="${stash.index}" title="Drop"><span class="codicon codicon-close"></span></button>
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
      vscode.postMessage({ type: "stash-apply", index });
    });
  });

  container.querySelectorAll(".stash-pop-btn").forEach((element) => {
    element.addEventListener("click", (event) => {
      event.stopPropagation();
      const index = Number((element as HTMLElement).dataset.index);
      vscode.postMessage({ type: "stash-pop", index });
    });
  });

  container.querySelectorAll(".stash-drop-btn").forEach((element) => {
    element.addEventListener("click", (event) => {
      event.stopPropagation();
      const index = Number((element as HTMLElement).dataset.index);
      confirmStashDrop(index);
    });
  });

  container.querySelectorAll<HTMLElement>(".stash-entry").forEach((element) => {
    const index = Number(element.dataset.index);
    element.addEventListener("dblclick", (event) => {
      if ((event.target as HTMLElement).closest("button")) return;
      vscode.postMessage({ type: "stash-apply", index });
    });
    element.addEventListener("keydown", (event) => {
      if ((event.target as HTMLElement).closest("button")) return;
      if (event.key === "Enter") {
        event.preventDefault();
        vscode.postMessage({ type: "stash-apply", index });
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

  document.getElementById("cp-op-continue")?.addEventListener("click", () => {
    vscode.postMessage({ type: `${opType}-continue` as any });
  });
  document.getElementById("cp-op-skip")?.addEventListener("click", () => {
    vscode.postMessage({ type: "rebase-skip" });
  });
  document.getElementById("cp-op-complete")?.addEventListener("click", () => {
    vscode.postMessage({ type: "complete-merge" });
  });
  document.getElementById("cp-op-abort")?.addEventListener("click", () => {
    vscode.postMessage({ type: `${opType}-abort` as any });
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
      title: `${filePath} (HEAD ↔ Index)`,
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
    rightRef: "__working__",
    title: `${filePath} (${unstagedFile?.status === "untracked" ? "Initial" : hasStagedVersion ? "Index" : "HEAD"} ↔ Working Tree)`,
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
    { kind: "group", label: "Manage" },
    {
      label: "Drop Stash",
      icon: "✕",
      danger: true,
      action: () => confirmStashDrop(index),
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
