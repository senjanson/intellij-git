import { FileChange } from "../shared/types";

const vscode = acquireVsCodeApi();

let state = {
  staged: [] as FileChange[],
  unstaged: [] as FileChange[],
  commitMessage: "",
  amend: false,
  messageHistory: [] as string[],
  historyIndex: -1,
};

// Restore state
const saved = vscode.getState();
if (saved) {
  state = { ...state, ...saved };
}

document.addEventListener("DOMContentLoaded", () => {
  render();
  vscode.postMessage({ type: "webview-ready" });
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
  }
});

function render(): void {
  const root = document.getElementById("root")!;
  root.innerHTML = `
    <div class="commit-panel">
      <div class="file-lists" id="file-lists"></div>
      <div class="commit-area">
        <div class="commit-message-wrapper">
          <textarea
            id="commit-message"
            class="commit-message"
            placeholder="Commit Message (Ctrl+Enter to commit)"
            rows="4"
          >${escapeHtml(state.commitMessage)}</textarea>
          <div class="message-info" id="message-info"></div>
        </div>
        <div class="commit-options">
          <label class="checkbox-label">
            <input type="checkbox" id="amend-checkbox" ${state.amend ? "checked" : ""}>
            Amend
          </label>
        </div>
        <div class="commit-buttons">
          <button class="btn btn-primary" id="btn-commit">Commit</button>
          <button class="btn btn-secondary" id="btn-commit-push">Commit && Push</button>
        </div>
      </div>
    </div>
  `;

  renderFileLists();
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
          <button class="icon-btn" id="btn-unstage-all" title="Unstage All">−</button>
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
          <button class="icon-btn" id="btn-stage-all" title="Stage All">+</button>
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
    const path = (el as HTMLElement).dataset.path!;
    const isStaged = (el as HTMLElement).dataset.staged === "true";

    el.querySelector(".file-action-btn")?.addEventListener("click", (e) => {
      e.stopPropagation();
      if (isStaged) {
        vscode.postMessage({ type: "unstage-file", path });
      } else {
        vscode.postMessage({ type: "stage-file", path });
      }
    });

    el.querySelector(".file-revert-btn")?.addEventListener("click", (e) => {
      e.stopPropagation();
      vscode.postMessage({ type: "revert-file", path });
    });

    el.addEventListener("click", () => {
      vscode.postMessage({
        type: "open-diff",
        hash: "working",
        filePath: path,
      });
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
      <span class="file-path" title="${escapeHtml(file.path)}">
        ${dirPath ? `<span class="file-dir">${escapeHtml(dirPath)}</span>` : ""}
        <span class="file-basename">${escapeHtml(fileName)}</span>
      </span>
      <div class="file-actions">
        ${!isStaged ? `<button class="file-revert-btn" title="Revert">↩</button>` : ""}
        <button class="file-action-btn" title="${isStaged ? "Unstage" : "Stage"}">${isStaged ? "−" : "+"}</button>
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

  document.getElementById("btn-commit")?.addEventListener("click", doCommit);
  document
    .getElementById("btn-commit-push")
    ?.addEventListener("click", doCommitAndPush);
}

function doCommit(): void {
  if (!state.commitMessage.trim()) {
    showError("Please enter a commit message");
    return;
  }
  vscode.postMessage({
    type: "commit",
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
    type: "commit-and-push",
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
    messageHistory: state.messageHistory,
    historyIndex: state.historyIndex,
  });
}
