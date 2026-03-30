import {
  FileChange,
  CommitPanelWebviewMessage,
  CommitPanelExtensionMessage,
} from "../../types";

// ============ VS Code API ============

interface VsCodeApi {
  postMessage(message: CommitPanelWebviewMessage): void;
  getState(): any;
  setState(state: any): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

const vscode = acquireVsCodeApi();

// ============ State ============

interface AppState {
  stagedFiles: FileChange[];
  unstagedFiles: FileChange[];
  branch: string;
  ahead: number;
  behind: number;
  commitMessage: string;
  noVerify: boolean;
  amend: boolean;
  commitHistory: string[];
  commitHistoryIndex: number;
  loading: boolean;
  stashes: { index: number; message: string; date: string }[];
  showStashPanel: boolean;
  _messageOverride: boolean;
}

let state: AppState = {
  stagedFiles: [],
  unstagedFiles: [],
  branch: "",
  ahead: 0,
  behind: 0,
  commitMessage: "",
  noVerify: false,
  amend: false,
  commitHistory: [],
  commitHistoryIndex: -1,
  loading: true,
  stashes: [],
  showStashPanel: false,
  _messageOverride: false,
};

// ============ Init ============

document.addEventListener("DOMContentLoaded", () => {
  render();
  vscode.postMessage({ type: "ready" });
  vscode.postMessage({ type: "get-commit-history" });
});

window.addEventListener(
  "message",
  (event: MessageEvent<CommitPanelExtensionMessage>) => {
    const msg = event.data;
    switch (msg.type) {
      case "status-updated":
        state.stagedFiles = msg.staged;
        state.unstagedFiles = msg.unstaged;
        state.branch = msg.branch;
        state.ahead = msg.ahead;
        state.behind = msg.behind;
        state.loading = false;
        render();
        break;
      case "commit-success":
        state.commitMessage = "";
        state.commitHistoryIndex = -1;
        state._messageOverride = true;
        if (state.amend) {
          state.amend = false;
        }
        render();
        break;
      case "commit-history":
        state.commitHistory = msg.messages;
        break;
      case "last-commit-message":
        state.commitMessage = msg.message;
        state._messageOverride = true;
        render();
        break;
      case "stash-list-loaded":
        state.stashes = msg.stashes;
        render();
        break;
      case "error":
        showNotification(msg.message, "error");
        break;
      case "info":
        showNotification(msg.message, "info");
        break;
    }
  },
);

// ============ Render ============

function render(): void {
  const root = document.getElementById("root")!;

  // Save textarea state before re-render
  const activeEl = document.activeElement;
  const textarea = document.getElementById("commit-message") as HTMLTextAreaElement | null;
  const savedMessage = textarea ? textarea.value : state.commitMessage;
  const savedSelStart = textarea?.selectionStart ?? 0;
  const savedSelEnd = textarea?.selectionEnd ?? 0;
  const wasTextareaFocused = activeEl === textarea;
  const savedScrollTop = root.scrollTop;

  // Update state.commitMessage from live textarea (so render uses latest value)
  if (textarea && !state._messageOverride) {
    state.commitMessage = savedMessage;
  }
  state._messageOverride = false;

  const aheadBehindStr = [
    state.ahead > 0 ? `↑${state.ahead}` : "",
    state.behind > 0 ? `↓${state.behind}` : "",
  ]
    .filter(Boolean)
    .join(" ");

  root.innerHTML = `
    <div class="commit-panel">
      <div class="panel-header">
        <span class="branch-info">
          <span class="branch-icon">⑂</span>
          <span class="branch-name">${escapeHtml(state.branch)}</span>
          ${aheadBehindStr ? `<span class="ahead-behind">${aheadBehindStr}</span>` : ""}
        </span>
        <div class="header-actions">
          <button class="icon-btn" id="btn-stash" title="Stash Changes">📦</button>
          <button class="icon-btn" id="btn-refresh" title="Refresh">↻</button>
        </div>
      </div>

      <div class="files-section">
        ${renderFileSection("Staged Changes", state.stagedFiles, true)}
        ${renderFileSection("Changes", state.unstagedFiles, false)}
      </div>

      ${state.showStashPanel ? renderStashPanel() : ""}

      <div class="commit-section">
        <div class="commit-message-wrapper">
          <textarea id="commit-message" class="commit-message"
                    placeholder="${state.amend ? "Amend commit message..." : "Commit message..."}"
                    rows="3">${escapeHtml(state.commitMessage)}</textarea>
          <div class="char-count" id="char-count"></div>
        </div>
        <div class="commit-options">
          <label class="checkbox-label">
            <input type="checkbox" id="amend-check" ${state.amend ? "checked" : ""} />
            Amend
          </label>
          <label class="checkbox-label">
            <input type="checkbox" id="no-verify" ${state.noVerify ? "checked" : ""} />
            Skip hooks
          </label>
        </div>
        <div class="commit-buttons">
          <button class="commit-btn primary" id="btn-commit"
                  ${state.stagedFiles.length === 0 && !state.amend ? "disabled" : ""}>
            ${state.amend ? "Amend Commit" : "Commit"}
          </button>
          <button class="commit-btn" id="btn-commit-push"
                  ${state.stagedFiles.length === 0 && !state.amend ? "disabled" : ""}>
            ${state.amend ? "Amend && Push" : "Commit && Push"}
          </button>
        </div>
      </div>
    </div>
  `;

  attachEventListeners();
  updateCharCount();

  // Restore textarea state after re-render
  const newTextarea = document.getElementById("commit-message") as HTMLTextAreaElement | null;
  if (newTextarea) {
    newTextarea.value = state.commitMessage;
    if (wasTextareaFocused) {
      newTextarea.focus();
      newTextarea.selectionStart = savedSelStart;
      newTextarea.selectionEnd = savedSelEnd;
    }
  }
  root.scrollTop = savedScrollTop;
}

function renderFileSection(
  title: string,
  files: FileChange[],
  staged: boolean,
): string {
  if (files.length === 0 && staged) {
    return `
      <div class="file-section">
        <div class="section-header">
          <span class="section-title">${title}</span>
          <span class="section-count">0</span>
        </div>
        <div class="section-empty">No staged files</div>
      </div>
    `;
  }

  if (files.length === 0) {
    return "";
  }

  const actionsHtml = staged
    ? `<button class="section-action" data-action="unstage-all" title="Unstage All">−</button>`
    : `<button class="section-action" data-action="stage-all" title="Stage All">+</button>`;

  const items = files
    .map((file) => {
      const statusIcon = getStatusIcon(file.status);
      const statusClass = `file-status-${file.status}`;
      const fileName = file.path.split("/").pop()!;
      const dirPath = file.path.substring(
        0,
        file.path.length - fileName.length,
      );

      return `
      <div class="file-item ${statusClass}" data-path="${escapeHtml(file.path)}">
        <span class="file-status-icon">${statusIcon}</span>
        <span class="file-item-path" title="${escapeHtml(file.path)}">
          <span class="file-dir">${escapeHtml(dirPath)}</span><span class="file-name">${escapeHtml(fileName)}</span>
        </span>
        <div class="file-actions">
          ${
            staged
              ? `<button class="file-action-btn" data-action="unstage" data-path="${escapeHtml(file.path)}" title="Unstage">−</button>`
              : `<button class="file-action-btn" data-action="stage" data-path="${escapeHtml(file.path)}" title="Stage">+</button>
               <button class="file-action-btn danger" data-action="discard" data-path="${escapeHtml(file.path)}" title="Discard">✕</button>`
          }
          <button class="file-action-btn" data-action="diff" data-path="${escapeHtml(file.path)}"
                  data-staged="${staged}" title="Show Diff">⇔</button>
        </div>
      </div>
    `;
    })
    .join("");

  return `
    <div class="file-section">
      <div class="section-header">
        <span class="section-title">${title}</span>
        <span class="section-count">${files.length}</span>
        ${actionsHtml}
      </div>
      <div class="section-files">${items}</div>
    </div>
  `;
}

function getStatusIcon(status: string): string {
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
    case "conflict":
      return "!";
    default:
      return "?";
  }
}

// ============ Stash Panel ============

function renderStashPanel(): string {
  const items = state.stashes.length === 0
    ? '<div class="section-empty">No stashes</div>'
    : state.stashes.map((s) => `
        <div class="stash-item">
          <span class="stash-message" title="${escapeHtml(s.message)}">${escapeHtml(s.message)}</span>
          <div class="stash-actions">
            <button class="file-action-btn" data-action="stash-apply" data-index="${s.index}" title="Apply">✓</button>
            <button class="file-action-btn" data-action="stash-pop" data-index="${s.index}" title="Pop (Apply & Remove)">↑</button>
            <button class="file-action-btn danger" data-action="stash-drop" data-index="${s.index}" title="Drop">✕</button>
          </div>
        </div>
      `).join("");

  return `
    <div class="stash-panel">
      <div class="section-header">
        <span class="section-title">Stashes</span>
        <span class="section-count">${state.stashes.length}</span>
        <button class="section-action" data-action="stash-save" title="Stash Changes">+</button>
        <button class="section-action" data-action="toggle-stash" title="Close">✕</button>
      </div>
      ${items}
    </div>
  `;
}

// ============ Event Listeners ============

function attachEventListeners(): void {
  const root = document.getElementById("root")!;

  root.addEventListener("click", (e) => {
    const target = (e.target as HTMLElement).closest(
      "[data-action]",
    ) as HTMLElement | null;
    if (!target) {
      return;
    }

    const action = target.dataset.action;
    const path = target.dataset.path;

    switch (action) {
      case "stage":
        if (path) {
          vscode.postMessage({ type: "stage-file", path });
        }
        break;
      case "stage-all":
        vscode.postMessage({ type: "stage-all" });
        break;
      case "unstage":
        if (path) {
          vscode.postMessage({ type: "unstage-file", path });
        }
        break;
      case "unstage-all":
        vscode.postMessage({ type: "unstage-all" });
        break;
      case "discard":
        if (path) {
          vscode.postMessage({ type: "discard-file", path });
        }
        break;
      case "diff":
        if (path) {
          vscode.postMessage({
            type: "open-diff",
            path,
            staged: target.dataset.staged === "true",
          });
        }
        break;
      case "stash-apply": {
        const idx = parseInt(target.dataset.index || "0", 10);
        vscode.postMessage({ type: "stash-apply", index: idx });
        break;
      }
      case "stash-pop": {
        const idx = parseInt(target.dataset.index || "0", 10);
        vscode.postMessage({ type: "stash-pop", index: idx });
        break;
      }
      case "stash-drop": {
        const idx = parseInt(target.dataset.index || "0", 10);
        vscode.postMessage({ type: "stash-drop", index: idx });
        break;
      }
      case "stash-save":
        vscode.postMessage({ type: "stash-save" });
        break;
      case "toggle-stash":
        state.showStashPanel = !state.showStashPanel;
        render();
        break;
    }
  });

  // Commit message
  const textArea = document.getElementById(
    "commit-message",
  ) as HTMLTextAreaElement | null;
  if (textArea) {
    textArea.addEventListener("input", () => {
      state.commitMessage = textArea.value;
      updateCharCount();
    });

    // History navigation with Alt+Up/Down
    textArea.addEventListener("keydown", (e) => {
      if (e.altKey && e.key === "ArrowUp") {
        e.preventDefault();
        if (state.commitHistoryIndex < state.commitHistory.length - 1) {
          state.commitHistoryIndex++;
          state.commitMessage =
            state.commitHistory[state.commitHistoryIndex] || "";
          textArea.value = state.commitMessage;
        }
      } else if (e.altKey && e.key === "ArrowDown") {
        e.preventDefault();
        if (state.commitHistoryIndex > 0) {
          state.commitHistoryIndex--;
          state.commitMessage =
            state.commitHistory[state.commitHistoryIndex] || "";
          textArea.value = state.commitMessage;
        } else if (state.commitHistoryIndex === 0) {
          state.commitHistoryIndex = -1;
          state.commitMessage = "";
          textArea.value = "";
        }
      } else if (e.ctrlKey && e.key === "Enter") {
        e.preventDefault();
        doCommit(false);
      }
    });
  }

  // No verify checkbox
  const noVerify = document.getElementById(
    "no-verify",
  ) as HTMLInputElement | null;
  if (noVerify) {
    noVerify.addEventListener("change", () => {
      state.noVerify = noVerify.checked;
    });
  }

  // Amend checkbox
  const amendCheck = document.getElementById("amend-check") as HTMLInputElement | null;
  if (amendCheck) {
    amendCheck.addEventListener("change", () => {
      state.amend = amendCheck.checked;
      if (state.amend && !state.commitMessage) {
        // Load last commit message when amend is checked
        vscode.postMessage({ type: "get-last-commit-message" });
      }
      render();
    });
  }

  // Buttons
  document
    .getElementById("btn-commit")
    ?.addEventListener("click", () => doCommit(false));
  document
    .getElementById("btn-commit-push")
    ?.addEventListener("click", () => doCommit(true));
  document.getElementById("btn-refresh")?.addEventListener("click", () => {
    vscode.postMessage({ type: "refresh" });
  });

  // Stash button
  document.getElementById("btn-stash")?.addEventListener("click", () => {
    if (state.showStashPanel) {
      state.showStashPanel = false;
      render();
    } else {
      state.showStashPanel = true;
      vscode.postMessage({ type: "stash-list" });
      render();
    }
  });
}

function doCommit(andPush: boolean): void {
  if (!state.commitMessage.trim()) {
    showNotification("Please enter a commit message", "error");
    return;
  }
  if (state.stagedFiles.length === 0 && !state.amend) {
    showNotification("No staged files to commit", "error");
    return;
  }
  vscode.postMessage({
    type: andPush ? "commit-and-push" : "commit",
    message: state.commitMessage,
    noVerify: state.noVerify,
    amend: state.amend,
  });
}

function updateCharCount(): void {
  const el = document.getElementById("char-count");
  if (!el) {
    return;
  }
  const firstLine = state.commitMessage.split("\n")[0] || "";
  const len = firstLine.length;
  el.textContent = `${len}/72`;
  el.className = `char-count ${len > 72 ? "over-limit" : ""}`;
}

function showNotification(message: string, type: "info" | "error"): void {
  const el = document.createElement("div");
  el.className = `notification notification-${type}`;
  el.textContent = message;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 3000);
}

function escapeHtml(text: string): string {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML.replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
