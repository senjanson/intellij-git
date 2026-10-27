import type { ConfirmRequest, MergeWebviewMessage } from "../../merge/protocol";

interface VsCodeApi {
  postMessage(message: MergeWebviewMessage): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

export const vscode = acquireVsCodeApi();

export function post(message: MergeWebviewMessage): void {
  vscode.postMessage(message);
}

export function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

/**
 * MessageDialogBuilder.yesNo(...).ask(): a modal message dialog with the
 * question/warning icon; Enter accepts, Escape answers "no".
 */
const openDialogs = new Set<(ok: boolean) => void>();

/** Answers every open message dialog with "no" (the window they belong to went away). */
export function closeMessageDialogs(): void {
  for (const answer of [...openDialogs]) answer(false);
}

export function showMessageDialog(request: Omit<ConfirmRequest, "id">): Promise<boolean> {
  return new Promise((resolve) => {
    const overlay = el("div", "ig-modal-overlay");
    const dialog = el("div", "ig-message-dialog");
    dialog.setAttribute("role", "alertdialog");
    dialog.setAttribute("aria-label", request.title);
    const icon = request.icon === "warning" ? "warning" : "question";
    dialog.innerHTML = `
      <div class="ig-message-title">${escapeHtml(request.title)}</div>
      <div class="ig-message-content">
        <span class="ig-message-icon ig-message-icon-${icon} codicon codicon-${icon}"></span>
        <div class="ig-message-text">${escapeHtml(request.message).replace(/\n/g, "<br>")}</div>
      </div>
      <div class="ig-message-buttons">
        <button class="ig-button" data-answer="no" type="button">${escapeHtml(request.noText)}</button>
        <button class="ig-button ig-button-default" data-answer="yes" type="button">${escapeHtml(request.yesText)}</button>
      </div>`;
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);
    const previousFocus = document.activeElement as HTMLElement | null;
    const finish = (ok: boolean) => {
      openDialogs.delete(finish);
      overlay.remove();
      document.removeEventListener("keydown", onKey, true);
      previousFocus?.focus();
      resolve(ok);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        finish(false);
      } else if (event.key === "Enter" && !(event.target instanceof HTMLButtonElement)) {
        event.preventDefault();
        event.stopPropagation();
        finish(true);
      }
    };
    document.addEventListener("keydown", onKey, true);
    openDialogs.add(finish);
    dialog.querySelectorAll<HTMLButtonElement>("button").forEach((button) => {
      button.addEventListener("click", () => finish(button.dataset.answer === "yes"));
    });
    dialog.querySelector<HTMLButtonElement>(".ig-button-default")?.focus();
  });
}

export interface PopupItem {
  label: string;
  icon?: string;
  disabled?: boolean;
  checked?: boolean;
  separator?: boolean;
  /** The action's shortcut, right-aligned. */
  kbd?: string;
  action?: () => void;
}

let openPopup: HTMLElement | null = null;

export function closePopup(): void {
  openPopup?.remove();
  openPopup = null;
}

/** An IntelliJ-style popup menu at the given point. */
export function showPopup(x: number, y: number, items: PopupItem[]): void {
  closePopup();
  const menu = el("div", "ig-popup");
  menu.setAttribute("role", "menu");
  for (const item of items) {
    if (item.separator) {
      menu.appendChild(el("div", "ig-popup-separator"));
      continue;
    }
    const row = el("div", `ig-popup-item${item.disabled ? " disabled" : ""}`);
    row.setAttribute("role", "menuitem");
    row.innerHTML = `<span class="ig-popup-icon">${item.checked ? '<span class="codicon codicon-check"></span>' : item.icon ? `<span class="codicon codicon-${item.icon}"></span>` : ""}</span><span class="ig-popup-label">${escapeHtml(item.label)}</span>${item.kbd ? `<span class="ig-popup-kbd">${escapeHtml(item.kbd)}</span>` : ""}`;
    if (!item.disabled) {
      row.addEventListener("click", (event) => {
        event.stopPropagation();
        closePopup();
        item.action?.();
      });
    }
    menu.appendChild(row);
  }
  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(0, Math.min(x, window.innerWidth - rect.width - 4))}px`;
  menu.style.top = `${Math.max(0, Math.min(y, window.innerHeight - rect.height - 4))}px`;
  openPopup = menu;
}

document.addEventListener("mousedown", (event) => {
  if (openPopup && !openPopup.contains(event.target as Node)) closePopup();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && openPopup) {
    event.stopPropagation();
    closePopup();
  }
}, true);
window.addEventListener("blur", closePopup);
