/**
 * VcsConfiguration.myLastCommitMessages: the project's recent commit messages, newest first,
 * shared by the Commit view and the commit dialogs (Commit Message History).
 */
export const MAX_STORED_MESSAGES = 25;

interface HistoryStore {
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): unknown;
}

const KEY = "intellijGit.commitMessageHistory";
let store: HistoryStore | undefined;
let history: string[] = [];
const listeners = new Set<(history: string[]) => void>();

export function initCommitMessageHistory(memento: HistoryStore | undefined): void {
  store = memento;
  const saved = memento?.get<unknown>(KEY, []);
  history = Array.isArray(saved) ? saved.filter((entry): entry is string => typeof entry === "string").slice(0, MAX_STORED_MESSAGES) : [];
}

export function getCommitMessageHistory(): string[] {
  return [...history];
}

function save(next: string[], notify: boolean): void {
  history = next.slice(0, MAX_STORED_MESSAGES);
  void store?.update(KEY, history);
  if (notify) for (const listener of listeners) listener(getCommitMessageHistory());
}

/** VcsConfiguration.saveCommitMessage: the message goes first, an older copy of it is dropped. */
export function saveCommitMessage(message: string): void {
  if (!message.trim()) return;
  save([message, ...history.filter((entry) => entry !== message)], true);
}

/** The Commit view's own list (kept in its webview state) joined with the stored one, its entries first. */
export function mergeCommitMessageHistory(messages: readonly string[]): string[] {
  const merged = [...messages, ...history].filter((entry, index, all) => typeof entry === "string" && entry.trim() && all.indexOf(entry) === index);
  save(merged, false);
  return getCommitMessageHistory();
}

export function onCommitMessageHistoryChanged(listener: (history: string[]) => void): { dispose(): void } {
  listeners.add(listener);
  return { dispose: () => listeners.delete(listener) };
}
