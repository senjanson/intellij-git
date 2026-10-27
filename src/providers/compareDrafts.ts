import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { fileWriteKey } from "../git/fileWrites";

/**
 * What was typed into a HEAD | Staged | Local window that could not be written: its write still
 * failed after the window was closed (the index locked, the file read-only), or the version was
 * changed by someone else since the window read it (a memory / disk conflict: the window's text is
 * not written over it). Kept in the extension's global storage, `three-versions-drafts/`, so it is
 * not lost: one text file per window + side, named after the file, the side, the time it was kept
 * and the window — so no draft ever replaces another one — and a .json beside it (repository,
 * path, side, time, window). The drafts of a file are listed whenever one is kept and whenever a
 * window is opened on the file again; a draft is removed once its text is written (or the version
 * holds it), when the user discards it, or after DRAFT_RETENTION_DAYS (and beyond MAX_DRAFTS, the
 * oldest first): a draft holds the whole text of that version of the file, kept in plain text in the
 * extension's global storage, so it is not kept for ever. A file's drafts are found by the prefix of
 * their names (a hash of the file's key), not by reading every draft.
 */
export type DraftSide = 1 | 2;

const SIDE_NAMES: Record<DraftSide, string> = { 1: "Staged", 2: "Local" };
const OPEN_DRAFT = "Open Draft";
export const DRAFT_RETENTION_DAYS = 30;
export const MAX_DRAFTS = 200;
const DISCARD_DRAFT = "Discard Draft";

export interface CompareDraft {
  side: DraftSide;
  /** The draft's text file. */
  file: string;
  text: string;
  savedAt: string;
  /** The window it was typed in (its number in this session of the extension). */
  window?: number;
}

interface DraftMeta {
  repository: string;
  path: string;
  side: string;
  savedAt: string;
  window?: number;
}

function draftDir(storage: string): string {
  return path.join(storage, "three-versions-drafts");
}

const two = (value: number) => String(value).padStart(2, "0");

/** 20261023-103245-123: the time in a draft's name. */
function fileStamp(date: Date): string {
  return `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}-${String(date.getMilliseconds()).padStart(3, "0")}`;
}

/** 2026-10-23 10:32:45: the time shown to the user. */
export function displayTime(iso: string | Date): string {
  const date = typeof iso === "string" ? new Date(iso) : iso;
  if (Number.isNaN(date.getTime())) return String(iso);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

/** The start of the names of the file's drafts. */
function draftPrefix(root: string, filePath: string): string {
  return `${crypto.createHash("sha1").update(fileWriteKey(root, filePath)).digest("hex").slice(0, 16)}-`;
}

/** A new draft file of the window's side: never the name of another draft. */
function newDraftFile(storage: string, root: string, filePath: string, side: DraftSide, window: number | undefined, date: Date): string {
  const id = draftPrefix(root, filePath).slice(0, -1);
  const name = path.basename(filePath).replace(/[^\w.-]/g, "_") || "file";
  for (;;) {
    const unique = crypto.randomBytes(3).toString("hex");
    const file = path.join(draftDir(storage), `${id}-${SIDE_NAMES[side].toLowerCase()}-${fileStamp(date)}-w${window ?? 0}-${unique}-${name}`);
    if (!fs.existsSync(file) && !fs.existsSync(`${file}.json`)) return file;
  }
}

/** The extension's global storage folder (undefined without one: drafts are then not kept). */
export function draftStorage(context: vscode.ExtensionContext): string | undefined {
  return (context as { globalStorageUri?: { fsPath?: string } }).globalStorageUri?.fsPath;
}

/**
 * Keeps `text` as a draft of this side of the file typed in `window`: in `file` (that window's
 * draft, kept up to date while it cannot be written), else in a new file. Returns the draft's file.
 */
export function saveDraft(storage: string, root: string, filePath: string, side: DraftSide, text: string, window?: number, file?: string): string {
  const date = new Date();
  let savedAt = date.toISOString();
  if (file && fs.existsSync(`${file}.json`)) {
    try {
      savedAt = (JSON.parse(fs.readFileSync(`${file}.json`, "utf8")) as DraftMeta).savedAt ?? savedAt;
    } catch {
      // rewritten below
    }
  } else {
    file = newDraftFile(storage, root, filePath, side, window, date);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
  const meta: DraftMeta = { repository: root, path: filePath, side: SIDE_NAMES[side], savedAt, window };
  fs.writeFileSync(`${file}.json`, JSON.stringify(meta, null, 2), "utf8");
  return file;
}

/** The drafts kept for the file (any name of it), oldest first. Only the file's own drafts are read. */
export function readDrafts(storage: string, root: string, filePath: string): CompareDraft[] {
  const dir = draftDir(storage);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const key = fileWriteKey(root, filePath);
  const prefix = draftPrefix(root, filePath);
  const drafts: CompareDraft[] = [];
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
    const file = path.join(dir, name.slice(0, -".json".length));
    try {
      const meta = JSON.parse(fs.readFileSync(`${file}.json`, "utf8")) as DraftMeta;
      const side: DraftSide | undefined = meta.side === SIDE_NAMES[1] ? 1 : meta.side === SIDE_NAMES[2] ? 2 : undefined;
      if (!side || fileWriteKey(meta.repository, meta.path) !== key) continue;
      drafts.push({ side, file, text: fs.readFileSync(file, "utf8"), savedAt: meta.savedAt, window: meta.window });
    } catch {
      // not a draft, or half removed
    }
  }
  return drafts.sort((a, b) => a.savedAt.localeCompare(b.savedAt) || a.file.localeCompare(b.file));
}

export function removeDraft(file: string): void {
  fs.rmSync(file, { force: true });
  fs.rmSync(`${file}.json`, { force: true });
}

let lastPruned = 0;

/**
 * Removes the drafts older than DRAFT_RETENTION_DAYS, the oldest beyond MAX_DRAFTS, and what is
 * left of broken ones (a text without its .json or the other way round, a .json that cannot be
 * read), older than a minute (another window may be writing one now). Runs at most every ten
 * minutes unless `force`. Returns the files removed.
 */
export function pruneDrafts(storage: string | undefined, now = Date.now(), force = false): string[] {
  if (!storage || (!force && now - lastPruned < 10 * 60_000)) return [];
  lastPruned = now;
  const dir = draftDir(storage);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  const remove = (file: string) => {
    for (const candidate of [file, `${file}.json`]) {
      if (!fs.existsSync(candidate)) continue;
      fs.rmSync(candidate, { force: true });
      removed.push(candidate);
    }
  };
  const ageOf = (file: string) => {
    try {
      return now - fs.statSync(file).mtimeMs;
    } catch {
      return 0;
    }
  };
  const kept: Array<{ file: string; time: number }> = [];
  const present = new Set(names);
  for (const name of names) {
    const file = path.join(dir, name.endsWith(".json") ? name.slice(0, -".json".length) : name);
    const base = path.basename(file);
    if (!name.endsWith(".json")) {
      if (!present.has(`${base}.json`) && ageOf(file) > 60_000) remove(file);
      continue;
    }
    if (!present.has(base)) {
      if (ageOf(`${file}.json`) > 60_000) remove(file);
      continue;
    }
    let time: number;
    try {
      time = Date.parse((JSON.parse(fs.readFileSync(`${file}.json`, "utf8")) as DraftMeta).savedAt);
    } catch {
      time = Number.NaN;
    }
    if (Number.isNaN(time)) {
      if (ageOf(`${file}.json`) > 60_000) remove(file);
      continue;
    }
    if (now - time > DRAFT_RETENTION_DAYS * 24 * 60 * 60_000) remove(file);
    else kept.push({ file, time });
  }
  kept.sort((a, b) => b.time - a.time);
  for (const { file } of kept.slice(MAX_DRAFTS)) remove(file);
  return removed;
}

/** Removes the side's drafts whose text `written` (just written successfully) is; returns their files. */
export function draftWritten(storage: string | undefined, root: string, filePath: string, side: DraftSide, written: string): string[] {
  if (!storage) return [];
  const removed: string[] = [];
  for (const draft of readDrafts(storage, root, filePath)) {
    if (draft.side !== side || draft.text !== written) continue;
    removeDraft(draft.file);
    removed.push(draft.file);
  }
  return removed;
}

/** "Staged version (window #3, 2026-10-23 10:32:45)". */
export function describeDraft(draft: Pick<CompareDraft, "side" | "savedAt" | "window">): string {
  const window = draft.window ? `window #${draft.window}, ` : "";
  return `${SIDE_NAMES[draft.side]} version (${window}${displayTime(draft.savedAt)})`;
}

/** All drafts of the file, for a notification: "Drafts of f.txt: …; …." ("" when `drafts` has one). */
function draftList(filePath: string, drafts: CompareDraft[]): string {
  if (drafts.length < 2) return "";
  return ` Drafts of ${filePath}: ${drafts.map(describeDraft).join("; ")}.`;
}

/** Lets the user pick one of several drafts (the one when there is one). */
async function pickDraft(drafts: CompareDraft[], placeHolder: string): Promise<CompareDraft | undefined> {
  const existing = drafts.filter((draft) => fs.existsSync(draft.file));
  if (existing.length <= 1) return existing[0];
  const picked = await vscode.window.showQuickPick(existing.map((draft) => ({ label: describeDraft(draft), draft })), { placeHolder });
  return picked?.draft;
}

/** Open Draft / Discard Draft for `drafts` (the drafts the notification lists). */
function offer(message: string, drafts: CompareDraft[]): void {
  void Promise.resolve(vscode.window.showWarningMessage(message, OPEN_DRAFT, DISCARD_DRAFT)).then(async (choice) => {
    if (choice === OPEN_DRAFT) {
      const draft = await pickDraft(drafts, "The draft to open");
      if (!draft) return;
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(draft.file));
      await vscode.window.showTextDocument(document, { preview: false });
    } else if (choice === DISCARD_DRAFT) {
      const draft = await pickDraft(drafts, "The draft to discard");
      if (draft) removeDraft(draft.file);
    }
  }, () => undefined);
}

/**
 * A window's side could not be written and the window is gone (closed): the text is kept as a
 * draft (in `file`, the window's draft, when it has one) and the user is told, with every draft of
 * the file. Returns the draft's file.
 */
export function keepDraft(storage: string | undefined, root: string, filePath: string, side: DraftSide, text: string, reason: string, window?: number, file?: string): string | undefined {
  const which = `the ${SIDE_NAMES[side]} version of ${filePath}${window ? ` (window #${window})` : ""}`;
  if (!storage) {
    void vscode.window.showErrorMessage(`Cannot save ${which}: ${reason}`);
    return undefined;
  }
  let kept: string;
  try {
    kept = saveDraft(storage, root, filePath, side, text, window, file);
  } catch (error: any) {
    void vscode.window.showErrorMessage(`Cannot save ${which}: ${reason}. The draft could not be kept either: ${error?.message ?? error}`);
    return undefined;
  }
  const drafts = readDrafts(storage, root, filePath);
  const own = drafts.find((draft) => draft.file === kept);
  offer(`Cannot save ${which}: ${reason}. What was typed is kept in a draft.${draftList(filePath, drafts)}`, own ? [own, ...drafts.filter((draft) => draft !== own)] : drafts);
  return kept;
}

/**
 * A window is opened on the file: drafts whose text the version already has are removed; the
 * others are listed (all of them) and offered. Returns how many are left.
 */
export function offerDrafts(storage: string | undefined, root: string, filePath: string, current: Record<DraftSide, string>): number {
  if (!storage) return 0;
  const drafts: CompareDraft[] = [];
  for (const draft of readDrafts(storage, root, filePath)) {
    if (draft.text === current[draft.side]) removeDraft(draft.file);
    else drafts.push(draft);
  }
  if (drafts.length === 0) return 0;
  if (drafts.length === 1) {
    const [draft] = drafts;
    const window = draft.window ? `window #${draft.window}, ` : "";
    offer(`${filePath} has a draft of its ${SIDE_NAMES[draft.side]} version that could not be saved (${window}${displayTime(draft.savedAt)}).`, drafts);
    return 1;
  }
  offer(`${filePath} has ${drafts.length} drafts that could not be saved: ${drafts.map(describeDraft).join("; ")}.`, drafts);
  return drafts.length;
}
