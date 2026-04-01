import {
  FileChange,
  ShelfEntry,
  StashEntry,
  OperationState,
} from "../shared/types";

const vscode = acquireVsCodeApi();

let state = {
  staged: [] as FileChange[],
  unstaged: [] as FileChange[],
  commitMessage: "",
  amend: false,
  messageHistory: [] as string[],
  historyIndex: -1,
  // New state fields
  noVerify: false,
  shelves: [] as ShelfEntry[],
  shelfExpanded: true,
  stashes: [] as StashEntry[],
  stashExpanded: true,
  operationState: { type: "none" } as OperationState,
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
});

window.addEventListener("message", (event) => {
  const msg = event.data;
  switch (msg.type) {
    case "staged-files-updated":
      state.staged = msg.staged;
      state.unstaged = msg.unstaged;
      renderFileLists();
      break;
    case "commit-success":
      if (state.commitMessage) {
        state.messageHistory.unshift(state.commitMessage);
        if (state.messageHistory.length > 50) state.messageHistory.pop();
      }
      state.commitMessage = "";
      state.amend = false;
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
  }
});

function render(): void {
  const root = document.getElementById("root")!;
  root.innerHTML = `
    <div class="commit-toolwindow">
      <div class="commit-header">
        <div class="commit-header-title">
          <span class="commit-header-label">Commit</span>
          <span class="commit-header-meta">${state.staged.length} staged / ${state.unstaged.length} changed</span>
        </div>
        <div class="commit-header-actions">
          <button class="icon-btn compact-icon-btn" id="btn-refresh-status" title="Refresh">
            <span class="codicon codicon-refresh"></span>
          </button>
        </div>
      </div>
      <div class="commit-panel">
        <div id="operation-banner"></div>
        <div class="file-lists" id="file-lists"></div>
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
            <label class="checkbox-label">
              <input type="checkbox" id="no-verify" ${state.noVerify ? "checked" : ""}>
              Skip Hooks (--no-verify)
            </label>
          </div>
          <div class="commit-buttons">
            <button class="btn btn-primary" id="btn-commit">Commit</button>
            <button class="btn btn-secondary" id="btn-commit-push">Commit && Push</button>
          </div>
        </div>
        <div id="shelf-area"></div>
        <div id="stash-area"></div>
      </div>
    </div>
  `;

  renderFileLists();
  renderShelf();
  renderStashArea();
  renderOperationBanner();
  setupEventHandlers();
}

function renderFileLists(): void {
  const container = document.getElementById("file-lists");
  if (!container) return;

  container.innerHTML = `
    <div class="file-section">
      <div class="section-header">
        <span class="section-title">Staged Changes (${state.staged.length})</span>
        <div class="section-actions">
          <button class="icon-btn" id="btn-unstage-all" title="Unstage All"><span class="codicon codicon-remove"></span></button>
        </div>
      </div>
      <div class="file-list" id="staged-list">
        ${
          state.staged.length === 0
            ? '<div class="empty-hint">No staged changes</div>'
            : state.staged.map((f) => renderFileItem(f, true)).join("")
        }
      </div>
    </div>
    <div class="file-section">
      <div class="section-header">
        <span class="section-title">Changes (${state.unstaged.length})</span>
        <div class="section-actions">
          <button class="icon-btn" id="btn-stage-all" title="Stage All"><span class="codicon codicon-add"></span></button>
        </div>
      </div>
      <div class="file-list" id="unstaged-list">
        ${
          state.unstaged.length === 0
            ? '<div class="empty-hint">No unstaged changes</div>'
            : state.unstaged.map((f) => renderFileItem(f, false)).join("")
        }
      </div>
    </div>
  `;

  // Attach file handlers
  container.querySelectorAll(".file-item").forEach((el) => {
    const filePath = (el as HTMLElement).dataset.path!;
    const isStaged = (el as HTMLElement).dataset.staged === "true";

    el.querySelector(".file-action-btn")?.addEventListener("click", (e) => {
      e.stopPropagation();
      if (isStaged) {
        vscode.postMessage({ type: "unstage-file", path: filePath });
      } else {
        vscode.postMessage({ type: "stage-file", path: filePath });
      }
    });

    el.querySelector(".file-revert-btn")?.addEventListener("click", (e) => {
      e.stopPropagation();
      vscode.postMessage({ type: "revert-file", path: filePath });
    });

    el.addEventListener("click", () => {
      vscode.postMessage(buildCommitPanelDiffMessage(filePath, isStaged));
    });

    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      showFileContextMenu(e as MouseEvent, filePath, isStaged);
    });
  });

  document.getElementById("btn-stage-all")?.addEventListener("click", () => {
    vscode.postMessage({ type: "stage-all" });
  });

  document.getElementById("btn-unstage-all")?.addEventListener("click", () => {
    vscode.postMessage({ type: "unstage-all" });
  });
}

function renderFileItem(file: FileChange, isStaged: boolean): string {
  const statusChar = getStatusChar(file.status);
  const statusClass = `status-${file.status}`;
  const fileName = file.path.split("/").pop() || file.path;
  const dirPath = file.path.substring(0, file.path.length - fileName.length);

  return `
    <div class="file-item ${statusClass}" data-path="${escapeHtml(file.path)}" data-staged="${isStaged}">
      <span class="file-status-icon">${statusChar}</span>
      <span class="file-type-icon">${getCommitFileIcon(fileName)}</span>
      <span class="file-path" title="${escapeHtml(file.path)}">
        ${dirPath ? `<span class="file-dir">${escapeHtml(dirPath)}</span>` : ""}
        <span class="file-basename">${escapeHtml(fileName)}</span>
      </span>
      <div class="file-actions">
        ${!isStaged ? `<button class="file-revert-btn" title="Revert"><span class="codicon codicon-discard"></span></button>` : ""}
        <button class="file-action-btn" title="${isStaged ? "Unstage" : "Stage"}"><span class="codicon ${isStaged ? "codicon-remove" : "codicon-add"}"></span></button>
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
  });

  document.getElementById("no-verify")?.addEventListener("change", (e) => {
    state.noVerify = (e.target as HTMLInputElement).checked;
    saveState();
  });

  document.getElementById("btn-commit")?.addEventListener("click", doCommit);
  document
    .getElementById("btn-commit-push")
    ?.addEventListener("click", doCommitAndPush);
  document.getElementById("btn-refresh-status")?.addEventListener("click", () => {
    vscode.postMessage({ type: "fetch-status" });
    vscode.postMessage({ type: "fetch-operation-state" });
  });
}

function doCommit(): void {
  if (!state.commitMessage.trim()) {
    showError("Please enter a commit message");
    return;
  }
  vscode.postMessage({
    type: state.noVerify ? "commit-no-verify" : "commit",
    message: state.commitMessage,
    amend: state.amend,
  });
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
    messageHistory: state.messageHistory,
    historyIndex: state.historyIndex,
    shelfExpanded: state.shelfExpanded,
    stashExpanded: state.stashExpanded,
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
      if (confirm("Delete this shelf entry?")) {
        vscode.postMessage({ type: "delete-shelf", id });
      }
    });
  });

  container.querySelectorAll(".shelf-entry").forEach((el) => {
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const id = (el as HTMLElement).dataset.id!;
      showShelfContextMenu(e as MouseEvent, id);
    });
  });
}

// ── File Context Menu ──

function showFileContextMenu(
  e: MouseEvent,
  filePath: string,
  isStaged: boolean,
): void {
  removeContextMenu();
  const file = (isStaged ? state.staged : state.unstaged).find(
    (f) => f.path === filePath,
  );
  const isConflicted = file?.status === "conflicted";

  const items: { label: string; action: () => void }[] = [
    {
      label: isStaged ? "Unstage" : "Stage",
      action: () =>
        vscode.postMessage({
          type: isStaged ? "unstage-file" : "stage-file",
          path: filePath,
        }),
    },
    {
      label: "Show Diff",
      action: () => vscode.postMessage(buildCommitPanelDiffMessage(filePath, isStaged)),
    },
    {
      label: "Revert Changes",
      action: () => vscode.postMessage({ type: "revert-file", path: filePath }),
    },
  ];

  if (isConflicted) {
    items.push(
      { label: "─", action: () => {} },
      {
        label: "Accept Theirs",
        action: () =>
          vscode.postMessage({ type: "accept-theirs", path: filePath }),
      },
      {
        label: "Accept Yours",
        action: () =>
          vscode.postMessage({ type: "accept-yours", path: filePath }),
      },
    );
  }

  items.push(
    { label: "─", action: () => {} },
    {
      label: "Ignore File",
      action: () => vscode.postMessage({ type: "ignore-file", path: filePath }),
    },
    {
      label: "Move to Shelf...",
      action: () => {
        const name = prompt("Shelf name:");
        if (name) {
          vscode.postMessage({
            type: "shelve-files",
            filePaths: [filePath],
            name,
          });
        }
      },
    },
    {
      label: "Stash This File...",
      action: () => {
        const message = prompt("Stash message (optional):");
        if (message !== null) {
          vscode.postMessage({
            type: "stash-push",
            message: message || undefined,
            filePaths: [filePath],
          });
        }
      },
    },
    {
      label: "Create Patch",
      action: () =>
        vscode.postMessage({
          type: "create-patch",
          filePaths: [filePath],
          staged: isStaged,
        }),
    },
    { label: "─", action: () => {} },
    {
      label: "Open Exclude File",
      action: () => vscode.postMessage({ type: "open-exclude-file" }),
    },
  );

  showContextMenu(e.clientX, e.clientY, items);
}

function showContextMenu(
  x: number,
  y: number,
  items: { label: string; action: () => void }[],
): void {
  const menu = document.createElement("div");
  menu.className = "context-menu";
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;

  for (const item of items) {
    if (item.label === "─") {
      const sep = document.createElement("div");
      sep.className = "context-menu-separator";
      menu.appendChild(sep);
    } else {
      const el = document.createElement("div");
      el.className = "context-menu-item";
      el.textContent = item.label;
      el.addEventListener("click", () => {
        removeContextMenu();
        item.action();
      });
      menu.appendChild(el);
    }
  }

  document.body.appendChild(menu);
  document.addEventListener("click", removeContextMenu, { once: true });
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
      const message = prompt("Stash message (optional):");
      if (message !== null) {
        vscode.postMessage({
          type: "stash-push",
          message: message || undefined,
        });
      }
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
  const hasConflicts = state.staged.concat(state.unstaged).some(
    (file) => file.status === "conflicted",
  );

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
      rightRef: "__index__",
      title: `${filePath} (HEAD ↔ Index)`,
    };
  }

  return {
    type: "open-diff" as const,
    filePath,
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
  const items = [
    {
      label: "Apply Shelf",
      action: () => vscode.postMessage({ type: "apply-shelf", id }),
    },
    {
      label: "Unshelve",
      action: () => vscode.postMessage({ type: "unshelve", id }),
    },
    { label: "─", action: () => {} },
    {
      label: "Rename Shelf...",
      action: () => {
        const name = prompt("New shelf name:");
        if (name && name.trim()) {
          vscode.postMessage({ type: "rename-shelf", id, name: name.trim() });
        }
      },
    },
    {
      label: "Delete Shelf",
      action: () => {
        if (confirm("Delete this shelf entry?")) {
          vscode.postMessage({ type: "delete-shelf", id });
        }
      },
    },
  ];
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
