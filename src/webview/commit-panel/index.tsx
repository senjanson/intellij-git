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
  // View options (Stage 3)
  groupByDir: false,
  showIgnored: false,
  ignoredFiles: [] as string[],
};

// Restore state
const saved = vscode.getState();
if (saved) {
  state = { ...state, ...saved };
}

document.addEventListener("DOMContentLoaded", () => {
  render();
  setupFocusTracking();
  vscode.postMessage({ type: "webview-ready" });
  vscode.postMessage({ type: "fetch-shelves" });
  vscode.postMessage({ type: "fetch-commit-message-template" });
  vscode.postMessage({ type: "fetch-stash-list" });
  vscode.postMessage({ type: "fetch-operation-state" });
  vscode.postMessage({ type: "fetch-changelists" });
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
      if (
        state.selectedFile &&
        ![...state.staged, ...state.unstaged].some(
          (file) => file.path === state.selectedFile?.path,
        )
      ) {
        state.selectedFile = null;
        state.hunkFile = null;
        state.hunkStaged = false;
        state.requestedHunkDiff = null;
        state.hunkDiff = null;
        state.hunkLoading = false;
      }
      renderFileLists();
      renderHunkDiffPanel();
      break;
    case "recent-commits-loaded":
      state.recentCommits = msg.commits;
      render();
      break;
    case "commit-success":
      if (state.commitMessage) {
        state.messageHistory.unshift(state.commitMessage);
        if (state.messageHistory.length > 50) state.messageHistory.pop();
      }
      state.commitMessage = "";
      state.amend = false;
      state.amendTargetHash = "HEAD";
      state.recentCommits = [];
      state.historyIndex = -1;
      saveState();
      render();
      break;
    case "commit-error":
      showError(msg.error);
      break;
    case "error":
      showError(msg.message);
      break;
    case "shelves-loaded":
      state.shelves = msg.shelves;
      renderShelf();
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
      renderStashArea();
      break;
    case "operation-state":
      state.operationState = msg.state;
      renderOperationBanner();
      break;
    case "file-diff-loaded":
      state.hunkLoading = false;
      if (
        state.requestedHunkDiff &&
        msg.filePath === state.requestedHunkDiff.path &&
        msg.staged === state.requestedHunkDiff.staged &&
        msg.filePath === state.hunkFile &&
        msg.staged === state.hunkStaged
      ) {
        state.hunkDiff = parseHunks(msg.filePath, msg.diff, msg.staged);
        state.selectedLines = new Set<string>();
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

function render(): void {
  const root = document.getElementById("root")!;
  root.innerHTML = `
    <div class="commit-toolwindow">
      <div class="commit-panel">
        <div id="operation-banner"></div>
        <div class="changes-toolbar" id="changes-toolbar">
          <button class="icon-btn" id="btn-toolbar-refresh" title="Refresh"><span class="codicon codicon-refresh"></span></button>
          <button class="icon-btn" id="btn-toolbar-commit" title="Commit (⌘K)"><span class="codicon codicon-check"></span></button>
          <button class="icon-btn" id="btn-toolbar-rollback" title="Rollback"><span class="codicon codicon-discard"></span></button>
          <button class="icon-btn" id="btn-toolbar-diff" title="Show Diff"><span class="codicon codicon-diff"></span></button>
          <button class="icon-btn" id="btn-toolbar-changelists" title="Changelists"><span class="codicon codicon-list-unordered"></span></button>
          <button class="icon-btn" id="btn-toolbar-shelve" title="Shelve Silently (⌘⇧H)"><span class="codicon codicon-archive"></span></button>
          <span class="toolbar-separator"></span>
          <button class="icon-btn" id="btn-toolbar-view-options" title="View Options"><span class="codicon codicon-eye"></span></button>
          <span class="toolbar-separator"></span>
          <button class="icon-btn" id="btn-toolbar-locate" title="Select File in Project"><span class="codicon codicon-target"></span></button>
          <button class="icon-btn" id="btn-toolbar-expand-all" title="Expand All"><span class="codicon codicon-expand-all"></span></button>
          <button class="icon-btn" id="btn-toolbar-collapse-all" title="Collapse All"><span class="codicon codicon-collapse-all"></span></button>
        </div>
        <div class="file-lists" id="file-lists"></div>
        <div id="hunk-diff-panel"></div>
        <div class="commit-area">
          <div class="commit-editor-header">
            <span class="commit-editor-title">Commit Message</span>
            <span class="commit-editor-hint">Ctrl/Cmd+Enter</span>
          </div>
          <div class="commit-message-wrapper">
            <textarea
              id="commit-message"
              class="commit-message"
              placeholder="Commit Message"
              rows="4"
            >${escapeHtml(state.commitMessage)}</textarea>
            <div class="message-info" id="message-info"></div>
          </div>
          <div class="commit-options">
            <label class="checkbox-label">
              <input type="checkbox" id="amend-checkbox" ${state.amend ? "checked" : ""}>
              Amend
            </label>
            ${state.amend ? `
            <div class="amend-target" style="margin-top:4px;font-size:11px">
              <label style="opacity:0.7">Amend which commit:</label>
              <select id="amend-target-select" style="width:100%;margin-top:2px;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border);padding:2px 4px;font-size:11px">
                <option value="HEAD" ${state.amendTargetHash === "HEAD" ? "selected" : ""}>HEAD (latest commit)</option>
                ${state.recentCommits.slice(0, 15).map((c) => `
                  <option value="${escapeHtml(c.hash)}" ${state.amendTargetHash === c.hash ? "selected" : ""}>${escapeHtml(c.hash.substring(0, 8))} ${escapeHtml(c.subject.substring(0, 50))}</option>
                `).join("")}
              </select>
            </div>
            ` : ""}
            <label class="checkbox-label">
              <input type="checkbox" id="no-verify" ${state.noVerify ? "checked" : ""}>
              Skip Hooks (--no-verify)
            </label>
            <label class="checkbox-label">
              <input type="checkbox" id="sign-commit" ${state.signCommit ? "checked" : ""}>
              Sign (GPG)
            </label>
          </div>
          <div class="commit-buttons">
            <button class="btn btn-primary" id="btn-commit" title="Commit (⌘K)">Commit</button>
            <button class="btn btn-secondary" id="btn-commit-push" title="Commit and Push (⌘⇧K)">Commit && Push</button>
          </div>
        </div>
        <div id="shelf-area"></div>
        <div id="stash-area"></div>
      </div>
    </div>
  `;

  renderFileLists();
  renderHunkDiffPanel();
  renderShelf();
  renderStashArea();
  renderOperationBanner();
  setupEventHandlers();
}

// Build the tracked-file list: merge staged + unstaged-tracked by path
// (a partially staged file appears in both `state.staged` and `state.unstaged`
// — show it once and treat it as staged so the commit checkbox reflects that
// at least some of its content will go into the commit), then sort by path.
//
// Sorting matters: without it the rendered order is "all staged, then all
// unstaged", which means clicking a file's checkbox makes the row jump to a
// different position on re-render — visually it looks like the clicked row
// didn't change and a different row toggled instead.
function mergeTracked(
  staged: FileChange[],
  unstaged: FileChange[],
): Array<FileChange & { __staged: boolean }> {
  const map = new Map<string, FileChange & { __staged: boolean }>();
  for (const f of unstaged) {
    if (f.status === "untracked") continue;
    map.set(f.path, { ...f, __staged: false });
  }
  for (const f of staged) {
    map.set(f.path, { ...f, __staged: true });
  }
  return Array.from(map.values()).sort((a, b) => a.path.localeCompare(b.path));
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

  // IntelliJ-style: single tree. Each file gets a checkbox — checked means
  // "will be included in next commit" (= staged). Tracked files (staged +
  // unstaged) are grouped together; untracked files go under "Unversioned Files".
  const unstagedUntracked = state.unstaged.filter((f) => f.status === "untracked");
  const tracked = mergeTracked(state.staged, state.unstaged);

  const changelists = state.changelists;
  const hasMultipleChangelists = changelists.length > 1;

  // Helper: resolve the list of files for a group id from LIVE state (not
  // render-time snapshots). This is read fresh on every click so rapid
  // clicks between re-renders still see the latest stage/unstage results.
  function getGroupFiles(
    groupId: string,
  ): Array<FileChange & { __staged: boolean }> {
    const liveTracked = mergeTracked(state.staged, state.unstaged);
    const liveUntracked = state.unstaged.filter(
      (f) => f.status === "untracked",
    );
    const liveChangelists = state.changelists;

    if (groupId === "__changes__") return liveTracked;
    if (groupId === "__untracked__")
      return liveUntracked.map((f) => ({ ...f, __staged: false }));
    if (groupId === "__unassigned__") {
      const assigned = new Set(liveChangelists.flatMap((cl) => cl.files));
      return liveTracked.filter((f) => !assigned.has(f.path));
    }
    if (groupId.startsWith("cl_")) {
      const clId = groupId.slice(3);
      const cl = liveChangelists.find((c) => c.id === clId);
      if (!cl) return [];
      return liveTracked.filter((f) => cl.files.includes(f.path));
    }
    return [];
  }

  // Helper: render files optionally grouped by parent directory
  function renderFileListContent(
    files: Array<FileChange & { __staged: boolean }>,
    emptyHint: string,
  ): string {
    if (files.length === 0) return `<div class="empty-hint changelist-drop-hint">${emptyHint}</div>`;
    if (!state.groupByDir) return files.map((f) => renderFileItem(f, f.__staged)).join("");

    // Group by parent directory
    const dirMap = new Map<string, Array<FileChange & { __staged: boolean }>>();
    for (const f of files) {
      const slashIdx = f.path.lastIndexOf("/");
      const dir = slashIdx >= 0 ? f.path.substring(0, slashIdx) : "";
      if (!dirMap.has(dir)) dirMap.set(dir, []);
      dirMap.get(dir)!.push(f);
    }
    const dirs = Array.from(dirMap.keys()).sort();
    return dirs
      .map((dir) => {
        const dirFiles = dirMap.get(dir)!;
        const dirLabel = dir || "(root)";
        return `
          <div class="dir-group">
            <div class="dir-group-header">
              <span class="codicon codicon-folder"></span>
              <span class="dir-group-name">${escapeHtml(dirLabel)}</span>
            </div>
            <div class="dir-group-files">
              ${dirFiles.map((f) => renderFileItem(f, f.__staged)).join("")}
            </div>
          </div>`;
      })
      .join("");
  }

  // Helper: render a changelist-like group (header with tri-state checkbox + file list)
  function renderGroup(opts: {
    id: string;
    name: string;
    files: Array<FileChange & { __staged: boolean }>;
    collapsible: boolean;
    isDefault?: boolean;
    clId?: string;
    isDefaultChangelist?: boolean;
  }): string {
    const isCollapsed = !!state.changelistCollapsed[opts.id];
    const chevron = isCollapsed ? "codicon-chevron-right" : "codicon-chevron-down";
    const stagedCount = opts.files.filter((f) => f.__staged).length;
    // Tri-state: all / none / some
    let checkState: "checked" | "unchecked" | "indeterminate";
    if (opts.files.length === 0) checkState = "unchecked";
    else if (stagedCount === opts.files.length) checkState = "checked";
    else if (stagedCount === 0) checkState = "unchecked";
    else checkState = "indeterminate";
    const clAttr = opts.clId
      ? ` data-changelist-id="${opts.clId}" data-is-default="${!!opts.isDefaultChangelist}"`
      : "";
    return `
      <div class="changelist-group" ${opts.clId ? `data-changelist-id="${opts.clId}"` : ""}>
        <div class="changelist-header${opts.isDefault ? " changelist-default" : ""}"${clAttr} data-group-id="${opts.id}">
          <input type="checkbox" class="group-checkbox" data-group-id="${opts.id}" ${checkState === "checked" ? "checked" : ""} data-state="${checkState}">
          ${opts.collapsible ? `<span class="codicon ${chevron} changelist-chevron"></span>` : ""}
          <span class="changelist-name">${escapeHtml(opts.name)}</span>
          <span class="changelist-count">(${opts.files.length})</span>
        </div>
        ${
          isCollapsed
            ? ""
            : `<div class="file-list changelist-file-list"${opts.clId ? ` data-cl-files="${opts.clId}"` : ""}>
          ${renderFileListContent(opts.files, opts.clId ? "Drop files here" : "No files")}
        </div>`
        }
      </div>
    `;
  }

  let trackedHtml = "";
  if (hasMultipleChangelists) {
    for (const cl of changelists) {
      const clFiles = tracked.filter((f) => cl.files.includes(f.path));
      trackedHtml += renderGroup({
        id: `cl_${cl.id}`,
        name: cl.name,
        files: clFiles,
        collapsible: true,
        isDefault: cl.isDefault,
        clId: cl.id,
        isDefaultChangelist: cl.isDefault,
      });
    }
    const assignedFiles = new Set(changelists.flatMap((cl) => cl.files));
    const unassigned = tracked.filter((f) => !assignedFiles.has(f.path));
    if (unassigned.length > 0) {
      trackedHtml += renderGroup({
        id: "__unassigned__",
        name: "Unassigned",
        files: unassigned,
        collapsible: true,
      });
    }
  } else {
    trackedHtml += renderGroup({
      id: "__changes__",
      name: "Changes",
      files: tracked,
      collapsible: true,
    });
  }

  const untrackedHtml =
    unstagedUntracked.length > 0
      ? renderGroup({
          id: "__untracked__",
          name: "Unversioned Files",
          files: unstagedUntracked.map((f) => ({ ...f, __staged: false })),
          collapsible: true,
        })
      : "";

  // Ignored files group (shown only when Show Ignored Files is enabled)
  let ignoredHtml = "";
  if (state.showIgnored && state.ignoredFiles.length > 0) {
    const isCollapsed = !!state.changelistCollapsed["__ignored__"];
    const chevron = isCollapsed ? "codicon-chevron-right" : "codicon-chevron-down";
    ignoredHtml = `
      <div class="changelist-group changelist-group-ignored">
        <div class="changelist-header" data-group-id="__ignored__">
          <span class="codicon ${chevron} changelist-chevron"></span>
          <span class="changelist-name">Ignored Files</span>
          <span class="changelist-count">(${state.ignoredFiles.length})</span>
        </div>
        ${isCollapsed ? "" : `
          <div class="file-list">
            ${state.ignoredFiles.map((fp) => {
              const fileName = fp.split("/").pop() || fp;
              const dirPath = fp.substring(0, fp.length - fileName.length);
              return `
                <div class="ignored-file-item" data-path="${escapeHtml(fp)}">
                  <span class="file-status-icon">I</span>
                  <span class="file-type-icon">${getCommitFileIcon(fileName)}</span>
                  <span class="file-path" title="${escapeHtml(fp)}">
                    ${dirPath ? `<span class="file-dir">${escapeHtml(dirPath)}</span>` : ""}
                    <span class="file-basename">${escapeHtml(fileName)}</span>
                  </span>
                </div>
              `;
            }).join("")}
          </div>
        `}
      </div>
    `;
  }

  container.innerHTML = `
    <div class="file-section">
      ${trackedHtml}
      ${untrackedHtml}
      ${ignoredHtml}
    </div>
  `;

  // Set indeterminate state on group checkboxes (can't be done via HTML attribute)
  container.querySelectorAll<HTMLInputElement>(".group-checkbox").forEach((cb) => {
    if (cb.dataset.state === "indeterminate") {
      cb.indeterminate = true;
    }
  });

  // Group checkbox click → stage/unstage all files in the group.
  // IMPORTANT: send one batched message instead of N parallel messages —
  // parallel `git add`/`git reset` calls race on `.git/index.lock` and fail.
  container.querySelectorAll<HTMLInputElement>(".group-checkbox").forEach((cb) => {
    cb.addEventListener("mousedown", (e) => e.stopPropagation());
    cb.addEventListener("click", (e) => {
      e.stopPropagation();
      const groupId = cb.dataset.groupId!;
      const shouldStage = cb.checked;
      const groupFiles = getGroupFiles(groupId);
      const toStage = groupFiles.filter((f) => !f.__staged).map((f) => f.path);
      const toUnstage = groupFiles.filter((f) => f.__staged).map((f) => f.path);
      const paths = shouldStage ? toStage : toUnstage;
      if (paths.length === 0) {
        cb.indeterminate = false;
        return;
      }
      // Optimistic update for all affected files.
      for (const p of paths) applyOptimisticStage(p, shouldStage);
      cb.indeterminate = false;
      renderFileLists();
      vscode.postMessage({
        type: shouldStage ? "stage-files" : "unstage-files",
        paths,
      });
    });
  });

  // Attach file handlers
  container.querySelectorAll(".file-item").forEach((el) => {
    const filePath = (el as HTMLElement).dataset.path!;
    const isStaged = (el as HTMLElement).dataset.staged === "true";

    const checkbox = el.querySelector<HTMLInputElement>(".file-checkbox");
    if (checkbox) {
      // Parent has draggable="true" — a mousedown on the checkbox would
      // otherwise bubble up and arm HTML5 drag detection, which on a slight
      // pointer jitter fires `dragstart` instead of `click`, silently
      // swallowing the toggle. Stopping mousedown propagation keeps clicks
      // reliable.
      checkbox.addEventListener("mousedown", (e) => e.stopPropagation());
      checkbox.addEventListener("click", (e) => {
        e.stopPropagation();
        const cb = e.currentTarget as HTMLInputElement;
        const shouldStage = cb.checked;
        // Optimistic local state update so the UI reflects the user's
        // intent immediately and subsequent re-renders (from unrelated
        // messages) don't visually bounce the checkbox back.
        applyOptimisticStage(filePath, shouldStage);
        renderFileLists();
        vscode.postMessage({
          type: shouldStage ? "stage-file" : "unstage-file",
          path: filePath,
        });
      });
    }

    const revertBtn = el.querySelector<HTMLButtonElement>(".file-revert-btn");
    if (revertBtn) {
      revertBtn.addEventListener("mousedown", (e) => e.stopPropagation());
      revertBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        vscode.postMessage({ type: "revert-file", path: filePath });
      });
    }

    el.addEventListener("click", (e) => {
      // Defensive: if the click originated from the checkbox or an action
      // button, don't open the diff. stopPropagation on those handlers
      // should already cover this, but belt-and-suspenders.
      const target = e.target as HTMLElement;
      if (target.closest(".file-checkbox, .file-revert-btn")) return;

      state.selectedFile = { path: filePath, staged: isStaged };
      container
        .querySelectorAll(".file-item.hunk-selected")
        .forEach((node) => node.classList.remove("hunk-selected"));
      (el as HTMLElement).classList.add("hunk-selected");

      const file =
        state.staged.find((f) => f.path === filePath) ||
        state.unstaged.find((f) => f.path === filePath);
      const status = file?.status;

      let leftRef = "HEAD";
      let rightRef: string | undefined;
      if (status === "untracked" || status === "added") {
        leftRef = "__empty__";
      } else if (status === "deleted") {
        rightRef = "__empty__";
      }

      vscode.postMessage({
        type: "open-diff",
        filePath,
        leftRef,
        rightRef,
        title: `${filePath} (Working Tree)`,
      });
    });

    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      showFileContextMenu(e as MouseEvent, filePath, isStaged);
    });

    el.addEventListener("dragstart", (e) => {
      const de = e as DragEvent;
      const target = de.target as HTMLElement;
      // Don't start a drag when the pointer is on an interactive control.
      if (target.closest(".file-checkbox, .file-revert-btn")) {
        de.preventDefault();
        return;
      }
      de.dataTransfer?.setData("text/plain", filePath);
      de.dataTransfer?.setData("application/x-staged", String(isStaged));
      (el as HTMLElement).classList.add("dragging");
    });
    el.addEventListener("dragend", () => {
      (el as HTMLElement).classList.remove("dragging");
    });
  });

  // Group header: click toggles collapse (all groups, not just changelists)
  container.querySelectorAll(".changelist-header[data-group-id]").forEach((header) => {
    header.addEventListener("click", (e) => {
      const target = e.target as HTMLElement;
      // Don't collapse when clicking the checkbox or action buttons
      if (target.closest(".group-checkbox") || target.closest(".changelist-actions")) return;
      const groupId = (header as HTMLElement).dataset.groupId!;
      state.changelistCollapsed[groupId] = !state.changelistCollapsed[groupId];
      renderFileLists();
    });
  });

  // Changelist header (changelist-specific) right-click menu
  container.querySelectorAll(".changelist-header[data-changelist-id]").forEach((header) => {

    header.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const clId = (header as HTMLElement).dataset.changelistId!;
      const isDefault = (header as HTMLElement).dataset.isDefault === "true";
      const cl = state.changelists.find((c) => c.id === clId);
      if (!cl) return;

      const items: MenuItem[] = [
        {
          label: "New Changelist...",
          icon: "+",
          action: () => vscode.postMessage({ type: "new-changelist-dialog" }),
        },
        {
          label: "Rename...",
          icon: "✎",
          action: () =>
            vscode.postMessage({ type: "edit-changelist-dialog", id: clId }),
        },
      ];
      if (!isDefault) {
        items.push(
          {
            label: "Set as Default",
            action: () => vscode.postMessage({ type: "set-default-changelist", id: clId }),
          },
          { kind: "separator" },
          {
            label: "Remove",
            icon: "✕",
            danger: true,
            action: () =>
              vscode.postMessage({ type: "delete-changelist-dialog", id: clId }),
          },
        );
      }
      showContextMenu(
        (e as MouseEvent).clientX,
        (e as MouseEvent).clientY,
        items,
        { caption: "Changelist", branch: cl.name },
      );
    });

    // Drag-over / drop onto changelist header → move file to this changelist
    header.addEventListener("dragover", (e) => {
      e.preventDefault();
      (header as HTMLElement).classList.add("changelist-drag-over");
    });
    header.addEventListener("dragleave", () => {
      (header as HTMLElement).classList.remove("changelist-drag-over");
    });
    header.addEventListener("drop", (e) => {
      e.preventDefault();
      (header as HTMLElement).classList.remove("changelist-drag-over");
      const de = e as DragEvent;
      const filePath = de.dataTransfer?.getData("text/plain");
      const clId = (header as HTMLElement).dataset.changelistId!;
      if (filePath && clId) {
        vscode.postMessage({ type: "move-to-changelist", filePath, changelistId: clId });
      }
    });
  });

  // Drag-over / drop onto changelist file lists
  container.querySelectorAll(".changelist-file-list[data-cl-files]").forEach((fileList) => {
    fileList.addEventListener("dragover", (e) => {
      e.preventDefault();
      (fileList as HTMLElement).classList.add("changelist-drag-over");
    });
    fileList.addEventListener("dragleave", () => {
      (fileList as HTMLElement).classList.remove("changelist-drag-over");
    });
    fileList.addEventListener("drop", (e) => {
      e.preventDefault();
      (fileList as HTMLElement).classList.remove("changelist-drag-over");
      const de = e as DragEvent;
      const filePath = de.dataTransfer?.getData("text/plain");
      const clId = (fileList as HTMLElement).dataset.clFiles;
      if (filePath && clId) {
        vscode.postMessage({ type: "move-to-changelist", filePath, changelistId: clId });
      }
    });
  });

  // Changelist stage-all buttons
  container.querySelectorAll(".btn-stage-changelist").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const clId = (btn as HTMLElement).dataset.changelistId;
      const cl = state.changelists.find((c) => c.id === clId);
      if (cl) {
        // Stage files that are currently unstaged
        const toStage = cl.files.filter((fp) => state.unstaged.some((f) => f.path === fp));
        for (const fp of toStage) {
          vscode.postMessage({ type: "stage-file", path: fp });
        }
      }
    });
  });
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
      if (
        line.startsWith("diff --git") ||
        line.startsWith("--- ") ||
        line.startsWith("+++ ")
      ) {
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
    body = state.hunkDiff
      .map((hunk, hunkIdx) => {
        const linesHtml = hunk.lines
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
              ? `<input type="checkbox" class="line-checkbox" data-hunk="${hunkIdx}" data-line-key="${lineKey}" ${checked ? "checked" : ""}>`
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
          </div>`;
      })
      .join("");
  }

  container.innerHTML = `
    <div class="hunk-resize-handle" id="hunk-resize-handle"></div>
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

  // Close button
  document.getElementById("btn-hunk-close")?.addEventListener("click", () => {
    state.hunkFile = null;
    state.hunkDiff = null;
    state.hunkLoading = false;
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
      vscode.postMessage({
        type: isStaged ? "unstage-hunk" : "stage-hunk",
        path: state.hunkFile,
        patch: hunk.patch,
      });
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
    vscode.postMessage({
      type: isStaged ? "unstage-lines" : "stage-lines",
      filePath: state.hunkFile,
      lineRefs,
    });
    state.selectedLines = new Set<string>();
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
      const newH = Math.max(80, Math.min(500, startHeight + delta));
      panel.style.maxHeight = `${newH}px`;
      panel.style.minHeight = `${newH}px`;
    };
    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  });
}

// ── File Lists ──

function renderFileItem(file: FileChange, isStaged: boolean): string {
  const statusChar = getStatusChar(file.status);
  const statusClass = `status-${file.status}`;
  const fileName = file.path.split("/").pop() || file.path;
  const dirPath = file.path.substring(0, file.path.length - fileName.length);

  return `
    <div class="file-item ${statusClass}${isStaged ? " staged" : ""}" data-path="${escapeHtml(file.path)}" data-staged="${isStaged}" draggable="true">
      <input type="checkbox" class="file-checkbox" ${isStaged ? "checked" : ""}>
      <span class="file-status-icon">${statusChar}</span>
      <span class="file-type-icon">${getCommitFileIcon(fileName)}</span>
      <span class="file-path" title="${escapeHtml(file.path)}">
        ${dirPath ? `<span class="file-dir">${escapeHtml(dirPath)}</span>` : ""}
        <span class="file-basename">${escapeHtml(fileName)}</span>
      </span>
      <div class="file-actions">
        ${!isStaged ? `<button class="file-revert-btn" title="Revert"><span class="codicon codicon-discard"></span></button>` : ""}
      </div>
    </div>
  `;
}

function setupEventHandlers(): void {
  const textarea = document.getElementById(
    "commit-message",
  ) as HTMLTextAreaElement;
  const messageInfo = document.getElementById("message-info")!;

  if (textarea) {
    textarea.addEventListener("input", () => {
      state.commitMessage = textarea.value;
      updateMessageInfo(textarea.value, messageInfo);
      saveState();
    });

    textarea.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        doCommit();
      }
      // History navigation with Alt+Up/Down
      if (e.altKey && e.key === "ArrowUp" && state.messageHistory.length > 0) {
        e.preventDefault();
        state.historyIndex = Math.min(
          state.historyIndex + 1,
          state.messageHistory.length - 1,
        );
        textarea.value = state.messageHistory[state.historyIndex];
        state.commitMessage = textarea.value;
      }
      if (e.altKey && e.key === "ArrowDown" && state.historyIndex >= 0) {
        e.preventDefault();
        state.historyIndex--;
        textarea.value =
          state.historyIndex >= 0
            ? state.messageHistory[state.historyIndex]
            : "";
        state.commitMessage = textarea.value;
      }
    });

    updateMessageInfo(textarea.value, messageInfo);
  }

  document.getElementById("amend-checkbox")?.addEventListener("change", (e) => {
    state.amend = (e.target as HTMLInputElement).checked;
    saveState();
    if (state.amend) {
      state.amendTargetHash = "HEAD";
      vscode.postMessage({ type: "fetch-recent-commits" });
    } else {
      state.amendTargetHash = "HEAD";
      state.recentCommits = [];
    }
    render();
  });

  document.getElementById("no-verify")?.addEventListener("change", (e) => {
    state.noVerify = (e.target as HTMLInputElement).checked;
    saveState();
  });

  document.getElementById("sign-commit")?.addEventListener("change", (e) => {
    state.signCommit = (e.target as HTMLInputElement).checked;
    saveState();
  });

  document.getElementById("root")?.addEventListener("change", (e) => {
    const target = e.target as HTMLElement;
    if (target.id === "amend-target-select") {
      state.amendTargetHash = (target as HTMLSelectElement).value;
    }
  });

  document.getElementById("btn-commit")?.addEventListener("click", doCommit);
  document
    .getElementById("btn-commit-push")
    ?.addEventListener("click", doCommitAndPush);

  setupChangesToolbarHandlers();
}

function setupChangesToolbarHandlers(): void {
  document.getElementById("btn-toolbar-refresh")?.addEventListener("click", () => {
    vscode.postMessage({ type: "refresh" });
    if (state.showIgnored) {
      vscode.postMessage({ type: "fetch-ignored-files" });
    }
  });

  document.getElementById("btn-toolbar-commit")?.addEventListener("click", doCommit);

  document.getElementById("btn-toolbar-rollback")?.addEventListener("click", () => {
    vscode.postMessage({ type: "rollback-changes-dialog" });
  });

  document.getElementById("btn-toolbar-diff")?.addEventListener("click", () => {
    const target = state.selectedFile;
    if (!target) return;
    state.hunkFile = target.path;
    state.hunkStaged = target.staged;
    state.requestedHunkDiff = { path: target.path, staged: target.staged };
    state.hunkLoading = true;
    state.hunkDiff = null;
    renderHunkDiffPanel();
    vscode.postMessage({
      type: "get-file-diff",
      path: target.path,
      staged: target.staged,
    });
  });

  document.getElementById("btn-toolbar-changelists")?.addEventListener("click", (e) => {
    showChangelistsPopup(e as MouseEvent);
  });

  document.getElementById("btn-toolbar-shelve")?.addEventListener("click", () => {
    const paths = [...state.staged, ...state.unstaged].map((f) => f.path);
    if (paths.length === 0) return;
    vscode.postMessage({ type: "shelve-file-dialog", filePaths: paths });
  });

  document.getElementById("btn-toolbar-view-options")?.addEventListener("click", (e) => {
    showViewOptionsPopup(e as MouseEvent);
  });

  document.getElementById("btn-toolbar-locate")?.addEventListener("click", () => {
    if (state.hunkFile) {
      vscode.postMessage({ type: "reveal-file", path: state.hunkFile });
    }
  });

  document.getElementById("btn-toolbar-expand-all")?.addEventListener("click", () => {
    state.changelistCollapsed = {};
    renderFileLists();
  });

  document.getElementById("btn-toolbar-collapse-all")?.addEventListener("click", () => {
    for (const cl of state.changelists) {
      state.changelistCollapsed[`cl_${cl.id}`] = true;
    }
    state.changelistCollapsed["__changes__"] = true;
    state.changelistCollapsed["__untracked__"] = true;
    state.changelistCollapsed["__ignored__"] = true;
    state.changelistCollapsed["__unassigned__"] = true;
    renderFileLists();
  });
}

function showChangelistsPopup(e: MouseEvent): void {
  // Remove any existing popup
  document.querySelectorAll(".commit-popup-menu").forEach((el) => el.remove());

  const menu = document.createElement("div");
  menu.className = "commit-popup-menu";
  menu.innerHTML = `
    <div class="commit-popup-item" data-action="new">New Changelist…</div>
    <div class="commit-popup-item" data-action="rename">Rename Active Changelist…</div>
    <div class="commit-popup-item" data-action="remove">Remove Active Changelist</div>
    <div class="commit-popup-item" data-action="set-default">Set Active as Default</div>
  `;
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
  menu.style.position = "fixed";
  menu.style.top = `${rect.bottom + 2}px`;
  menu.style.left = `${rect.left}px`;
  document.body.appendChild(menu);

  const close = () => {
    menu.remove();
    document.removeEventListener("mousedown", onDocMouseDown, true);
  };
  const onDocMouseDown = (ev: MouseEvent) => {
    if (!menu.contains(ev.target as Node)) close();
  };
  setTimeout(() => document.addEventListener("mousedown", onDocMouseDown, true), 0);

  menu.querySelectorAll(".commit-popup-item").forEach((item) => {
    item.addEventListener("click", () => {
      const action = (item as HTMLElement).dataset.action;
      close();
      if (action === "new") {
        vscode.postMessage({ type: "new-changelist-dialog" });
      } else if (action === "rename") {
        const cl =
          state.changelists.find((c) => c.isDefault) || state.changelists[0];
        if (!cl) return;
        vscode.postMessage({ type: "edit-changelist-dialog", id: cl.id });
      } else if (action === "remove") {
        const cl = state.changelists.find((c) => !c.isDefault);
        if (!cl) {
          showError("Cannot remove the default changelist.");
          return;
        }
        vscode.postMessage({ type: "delete-changelist-dialog", id: cl.id });
      } else if (action === "set-default") {
        const cl = state.changelists.find((c) => !c.isDefault);
        if (cl) {
          vscode.postMessage({ type: "set-default-changelist", id: cl.id });
        }
      }
    });
  });
}

function showViewOptionsPopup(e: MouseEvent): void {
  document.querySelectorAll(".commit-popup-menu").forEach((el) => el.remove());

  const menu = document.createElement("div");
  menu.className = "commit-popup-menu view-options-menu";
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
  const rect = btn.getBoundingClientRect();
  menu.style.position = "fixed";
  menu.style.top = `${rect.bottom + 2}px`;
  menu.style.left = `${rect.left}px`;
  document.body.appendChild(menu);

  const close = () => {
    menu.remove();
    document.removeEventListener("mousedown", onDocMouseDown, true);
  };
  const onDocMouseDown = (ev: MouseEvent) => {
    if (!menu.contains(ev.target as Node)) close();
  };
  setTimeout(() => document.addEventListener("mousedown", onDocMouseDown, true), 0);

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

function doCommit(): void {
  if (!state.commitMessage.trim()) {
    showError("Please enter a commit message");
    return;
  }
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
  if (!state.commitMessage.trim()) {
    showError("Please enter a commit message");
    return;
  }
  vscode.postMessage({
    type: state.noVerify ? "commit-and-push-no-verify" : "commit-and-push",
    message: state.commitMessage,
    amend: state.amend,
  });
}

function updateMessageInfo(text: string, infoEl: HTMLElement): void {
  const lines = text.split("\n");
  const firstLineLen = lines[0]?.length || 0;
  let info = "";
  if (firstLineLen > 72) {
    info = `<span class="warning">Subject line too long (${firstLineLen}/72)</span>`;
  } else if (firstLineLen > 0) {
    info = `${firstLineLen}/72`;
  }
  infoEl.innerHTML = info;
}

function getStatusChar(status: string): string {
  switch (status) {
    case "added":
      return "A";
    case "modified":
      return "M";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    case "copied":
      return "C";
    case "untracked":
      return "U";
    case "conflicted":
      return "!";
    default:
      return "?";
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

function showError(message: string): void {
  const existing = document.querySelector(".error-toast");
  if (existing) existing.remove();
  const toast = document.createElement("div");
  toast.className = "error-toast";
  toast.textContent = message;
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 4000);
}

function saveState(): void {
  vscode.setState({
    commitMessage: state.commitMessage,
    amend: state.amend,
    noVerify: state.noVerify,
    signCommit: state.signCommit,
    messageHistory: state.messageHistory,
    historyIndex: state.historyIndex,
    shelfExpanded: state.shelfExpanded,
    stashExpanded: state.stashExpanded,
    groupByDir: state.groupByDir,
    showIgnored: state.showIgnored,
  });
}

// ── Shelf Area ──

function renderShelf(): void {
  const container = document.getElementById("shelf-area");
  if (!container) return;

  if (state.shelves.length === 0) {
    container.innerHTML = `
      <div class="shelf-section">
        <div class="section-header">
          <span class="section-title">Shelf (0)</span>
        </div>
      </div>
    `;
    return;
  }

  container.innerHTML = `
    <div class="shelf-section">
      <div class="section-header">
        <button class="icon-btn" id="btn-toggle-shelf" title="Toggle"><span class="codicon ${state.shelfExpanded ? "codicon-chevron-down" : "codicon-chevron-right"}"></span></button>
        <span class="section-title">Shelf (${state.shelves.length})</span>
      </div>
      ${
        state.shelfExpanded
          ? `<div class="shelf-list" id="shelf-list">
        ${state.shelves
          .map(
            (entry) => `
          <div class="shelf-entry" data-id="${escapeHtml(entry.id)}">
            <span class="shelf-name">${escapeHtml(entry.name)}</span>
            <span class="shelf-date">${new Date(entry.createdAt).toLocaleString()}</span>
            <div class="shelf-actions">
              <button class="icon-btn shelf-apply-btn" data-id="${escapeHtml(entry.id)}" title="Apply (keep shelf)"><span class="codicon codicon-run"></span></button>
              <button class="icon-btn shelf-unshelve-btn" data-id="${escapeHtml(entry.id)}" title="Unshelve (remove)"><span class="codicon codicon-reply"></span></button>
              <button class="icon-btn shelf-delete-btn" data-id="${escapeHtml(entry.id)}" title="Delete"><span class="codicon codicon-close"></span></button>
            </div>
          </div>
        `,
          )
          .join("")}
      </div>`
          : ""
      }
    </div>
  `;

  document.getElementById("btn-toggle-shelf")?.addEventListener("click", () => {
    state.shelfExpanded = !state.shelfExpanded;
    saveState();
    renderShelf();
  });

  container.querySelectorAll(".shelf-apply-btn").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const id = (el as HTMLElement).dataset.id!;
      vscode.postMessage({ type: "apply-shelf", id });
    });
  });

  container.querySelectorAll(".shelf-unshelve-btn").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const id = (el as HTMLElement).dataset.id!;
      vscode.postMessage({ type: "unshelve", id });
    });
  });

  container.querySelectorAll(".shelf-delete-btn").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const id = (el as HTMLElement).dataset.id!;
      vscode.postMessage({ type: "delete-shelf-dialog", id });
    });
  });

  container.querySelectorAll(".shelf-entry").forEach((el) => {
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const id = (el as HTMLElement).dataset.id!;
      showShelfContextMenu(e as MouseEvent, id);
    });
  });

  // Drag-to-shelf: drop zone on the shelf section
  const shelfSection = container.querySelector(".shelf-section");
  if (shelfSection) {
    shelfSection.addEventListener("dragover", (e) => {
      e.preventDefault();
      (shelfSection as HTMLElement).classList.add("shelf-drop-active");
    });
    shelfSection.addEventListener("dragleave", () => {
      (shelfSection as HTMLElement).classList.remove("shelf-drop-active");
    });
    shelfSection.addEventListener("drop", (e) => {
      e.preventDefault();
      (shelfSection as HTMLElement).classList.remove("shelf-drop-active");
      const de = e as DragEvent;
      const filePath = de.dataTransfer?.getData("text/plain");
      if (filePath) {
        vscode.postMessage({
          type: "shelve-file-dialog",
          filePaths: [filePath],
        });
      }
    });
  }
}

// ── File Context Menu ──

function showFileContextMenu(
  e: MouseEvent,
  filePath: string,
  isStaged: boolean,
): void {
  removeContextMenu();
  const file =
    state.staged.find((f) => f.path === filePath) ||
    state.unstaged.find((f) => f.path === filePath);
  const status = file?.status;
  const isUntracked = status === "untracked";
  const isAdded = status === "added";
  const isConflicted = status === "conflicted";
  const currentChangelist = state.changelists.find((cl) =>
    cl.files.includes(filePath),
  );

  const items: MenuItem[] = [];

  // ── Commit / Rollback / Move to Another Changelist ──
  items.push({ kind: "group", label: "Apply" });
  items.push({
    label: "Commit File...",
    icon: "↥",
    action: () =>
      vscode.postMessage({ type: "commit-file-dialog", path: filePath }),
  });

  items.push({
    label: "Rollback...",
    icon: "↶",
    danger: true,
    action: () =>
      vscode.postMessage({ type: "rollback-file-dialog", path: filePath }),
  });

  if (state.changelists.length > 1) {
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
  items.push({ kind: "separator" });
  items.push({ kind: "group", label: "Compare" });

  items.push({
    label: "Show Diff",
    icon: "⇆",
    action: () =>
      vscode.postMessage(buildCommitPanelDiffMessage(filePath, isStaged)),
  });

  items.push({
    label: "Jump to Source",
    icon: "→",
    action: () =>
      vscode.postMessage({ type: "open-file-in-editor", path: filePath }),
  });

  // ── Delete / Add to VCS ──
  items.push({ kind: "separator" });

  items.push({
    label: "Delete...",
    icon: "✕",
    danger: true,
    action: () =>
      vscode.postMessage({ type: "delete-file", path: filePath }),
  });

  if (isUntracked) {
    items.push({
      label: "Add to VCS",
      icon: "+",
      action: () => vscode.postMessage({ type: "stage-file", path: filePath }),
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

  items.push({ kind: "separator" });
  items.push({ kind: "group", label: "Patch" });

  items.push({
    label: "Create Patch from Local Changes...",
    action: () =>
      vscode.postMessage({
        type: "create-patch",
        filePaths: [filePath],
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
        filePaths: [filePath],
        staged: isStaged,
        output: "clipboard",
      }),
  });

  items.push({ kind: "separator" });
  items.push({ kind: "group", label: "Shelve" });

  items.push({
    label: "Shelve Changes...",
    action: () =>
      vscode.postMessage({
        type: "shelve-file-dialog",
        filePaths: [filePath],
      }),
  });

  items.push({
    label: "Stash This File...",
    action: () =>
      vscode.postMessage({
        type: "stash-file-dialog",
        filePaths: [filePath],
      }),
  });

  items.push({
    label: "Ignore File",
    action: () =>
      vscode.postMessage({ type: "ignore-file", path: filePath }),
  });

  // ── Refresh ──
  items.push({ kind: "separator" });

  items.push({
    label: "Refresh",
    action: () => vscode.postMessage({ type: "fetch-status" }),
  });

  // Suppress unused warning
  void isAdded;

  const statusCaption = status ? status.toUpperCase() : "FILE";
  showContextMenu(e.clientX, e.clientY, items, {
    caption: statusCaption,
    branch: filePath,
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

  if (state.stashes.length === 0) {
    container.innerHTML = `
      <div class="stash-section">
        <div class="section-header">
          <span class="section-title">Stashes (0)</span>
          <button class="icon-btn" id="btn-stash-push-cp" title="Stash Changes"><span class="codicon codicon-add"></span></button>
        </div>
      </div>
    `;
  } else {
    container.innerHTML = `
      <div class="stash-section">
        <div class="section-header">
          <button class="icon-btn" id="btn-toggle-stash" title="Toggle"><span class="codicon ${state.stashExpanded ? "codicon-chevron-down" : "codicon-chevron-right"}"></span></button>
          <span class="section-title">Stashes (${state.stashes.length})</span>
          <div class="section-actions">
            <button class="icon-btn" id="btn-stash-push-cp" title="Stash Changes"><span class="codicon codicon-add"></span></button>
            <button class="icon-btn" id="btn-stash-clear-cp" title="Clear All"><span class="codicon codicon-clear-all"></span></button>
          </div>
        </div>
        ${
          state.stashExpanded
            ? `<div class="stash-list">
          ${state.stashes
            .map(
              (s) => `
            <div class="stash-entry" data-index="${s.index}">
              <span class="stash-name" title="${escapeHtml(s.message)}">${escapeHtml(s.message || "stash@{" + s.index + "}")}</span>
              <div class="stash-actions">
                <button class="icon-btn stash-apply-btn" data-index="${s.index}" title="Apply"><span class="codicon codicon-run"></span></button>
                <button class="icon-btn stash-pop-btn" data-index="${s.index}" title="Pop"><span class="codicon codicon-reply"></span></button>
                <button class="icon-btn stash-drop-btn" data-index="${s.index}" title="Drop"><span class="codicon codicon-close"></span></button>
              </div>
            </div>
          `,
            )
            .join("")}
        </div>`
            : ""
        }
      </div>
    `;
  }

  document.getElementById("btn-toggle-stash")?.addEventListener("click", () => {
    state.stashExpanded = !state.stashExpanded;
    saveState();
    renderStashArea();
  });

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
      <button class="op-btn" id="cp-op-continue">Continue</button>
      <button class="op-btn" id="cp-op-skip">Skip</button>
      <button class="op-btn op-btn-danger" id="cp-op-abort">Abort</button>
    `;
  } else if (opType === "cherry-pick") {
    buttons = `
      <button class="op-btn" id="cp-op-continue">Continue</button>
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
      <span class="op-label">⚠ ${label}${detail ? ": " + escapeHtml(detail) : ""} in progress</span>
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

function setupFocusTracking(): void {
  const postFocus = (focused: boolean) => {
    vscode.postMessage({ type: "webview-focus", focused });
  };
  window.addEventListener("focus", () => postFocus(true));
  window.addEventListener("blur", () => postFocus(false));
  document.addEventListener("pointerdown", () => postFocus(true));
}
