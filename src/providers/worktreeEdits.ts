import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { assertWorktreeLock, WorktreeLockError } from "../git/worktreeFs";
import { repositoryRootOf } from "../git/gitLocking";
import { repositoryLockKey, withRepositoryLocks } from "../git/repositoryLock";

/**
 * The extension's changes of a repository's files through their documents (worktreeFs for the
 * file system): applied and saved holding the repository's lock. A document the user edits and
 * saves is the user's change, not one of these.
 */

/** Symbolic links followed at most (Linux's MAXSYMLINKS): a longer chain is a loop. */
const MAX_LINKS = 40;

/** A link target's separators (Windows takes both). */
const SEPARATORS = path.sep === "\\" ? /[\\/]/ : /\//;

/**
 * The file a save of `file` writes: its real path — the file a symbolic link (it, or a folder above
 * it) points to — also when that is missing (a link whose target an Update or Shelve of the
 * target's repository removed for a while: the save creates it there, through the link).
 * Undefined when that cannot be told (a loop of links, a link or folder that cannot be read).
 * The path is walked as the file system does: a link is replaced by its target before the names
 * after it, so a `..` after a link is the parent of the folder the link leads to (hop/../new.txt
 * with hop → B/sub is B/new.txt) — not the folder the link is in, as path.resolve and the
 * JavaScript fs.realpathSync take it from the link's text; realpathSync.native is realpath(3).
 */
function writtenFile(file: string): string | undefined {
  try {
    return fs.realpathSync.native(file);
  } catch {
    // Missing, or a link to a missing file: walked below.
  }
  const absolute = path.isAbsolute(file) ? file : path.resolve(file);
  let current = path.parse(absolute).root;
  const names = absolute.slice(current.length).split(SEPARATORS).reverse();
  let links = 0;
  let missing = false;
  while (names.length > 0) {
    const name = names.pop()!;
    if (name === "" || name === ".") continue;
    if (name === "..") {
      // A missing folder has no parent to go back to: the save fails there (ENOENT).
      if (missing) return undefined;
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, name);
    if (!missing) {
      let entry: fs.Stats | undefined;
      try {
        entry = fs.lstatSync(next);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
        // Not there: created, with the folders of the rest of the path.
        missing = true;
      }
      if (entry?.isSymbolicLink()) {
        if (++links > MAX_LINKS) return undefined;
        let target: string;
        try {
          target = fs.readlinkSync(next);
        } catch {
          return undefined;
        }
        if (!target) return undefined;
        const root = path.parse(target).root;
        if (root) current = path.resolve(current, root);
        names.push(...target.slice(root.length).split(SEPARATORS).reverse());
        continue;
      }
      // A name after a file: not a folder (ENOTDIR).
      if (entry && !entry.isDirectory() && names.some((rest) => rest !== "" && rest !== ".")) return undefined;
    }
    current = next;
  }
  return current;
}

/**
 * The repository a file belongs to: its nearest directory with a `.git` entry (gitLocking's
 * repositoryRootOf, the root whose lock a Git command there takes) — a nested repository (a
 * vendored one, excluded from the project's roots) is its own, not the one around it. Undefined
 * for a file in no repository. A symbolic link's: the repository of the file it points to, which
 * its save writes (writtenFile; VcsUtil.resolveSymlinkIfNeeded, as the Commit view lists its
 * unsaved changes). Null when that file cannot be told: no lock held covers its save.
 */
function repositoryOfFile(file: string): string | undefined | null {
  const target = writtenFile(file);
  if (target === undefined) return null;
  const repository = repositoryRootOf(path.dirname(target));
  return fs.existsSync(path.join(repository, ".git")) ? repository : undefined;
}

/**
 * The lock a change of the document needs: its repository's (repositoryOfFile) — `root` is the
 * repository the caller means, which holds its lock; a document of another repository below it
 * is refused (WorktreeLockError) unless that one's lock is held too, one whose repository cannot
 * be told always.
 */
function assertDocumentLock(root: string, document: vscode.TextDocument | undefined, what: string): void {
  assertWorktreeLock(root, what);
  const file = document?.uri?.scheme === "file" ? document.uri.fsPath : undefined;
  const repository = file ? repositoryOfFile(file) : undefined;
  if (repository === null) throw new WorktreeLockError(what, `of ${file}`);
  if (repository && repositoryLockKey(repository) !== repositoryLockKey(root)) assertWorktreeLock(repository, what);
}

/** WorkspaceEdit of a document of the repository at `root` (its lock held). */
export function applyWorktreeEdit(root: string, edit: vscode.WorkspaceEdit): Thenable<boolean> {
  assertWorktreeLock(root, "edit a document");
  for (const [uri] of edit.entries?.() ?? []) assertDocumentLock(root, { uri } as vscode.TextDocument, `edit ${uri.fsPath}`);
  return vscode.workspace.applyEdit(edit);
}

/** TextDocument.save of a document of the repository at `root` (its lock held). */
export function saveWorktreeDocument(root: string, document: vscode.TextDocument): Thenable<boolean> {
  assertDocumentLock(root, document, `save ${document.uri?.fsPath ?? "a document"}`);
  return document.save();
}

/**
 * FileDocumentManager.saveAllDocuments before a commit (AbstractCommitWorkflowHandler.executeSession;
 * VcsFreezingProcess.saveAndBlock before an operation), by an operation holding the locks of
 * `roots`: the documents of those repositories, and of files in no repository, are saved; one of
 * a repository whose lock it does not hold is left unsaved — saving it could write into another
 * operation's working tree between its steps (an Update of that repository that stashed the file).
 * A document's repository is the nearest one above it (repositoryOfFile), not any root it is
 * below: a repository nested in a root (excluded from the roots) is another repository. One whose
 * repository cannot be told (a loop of symbolic links) is left unsaved too.
 * DocumentsNotSavedError when one of them could not be saved.
 */
export async function saveWorktreeDocuments(roots: readonly string[]): Promise<void> {
  for (const root of roots) assertWorktreeLock(root, "save the documents");
  const locked = new Set(roots.map(repositoryLockKey));
  const own = (document: vscode.TextDocument) => {
    if (document.uri.scheme !== "file") return true;
    const repository = repositoryOfFile(document.uri.fsPath);
    if (repository === null) return false;
    return repository === undefined || locked.has(repositoryLockKey(repository));
  };
  // An untitled document has no file to save (saveAll(false) leaves it; its save asks for one).
  const dirty = (vscode.workspace.textDocuments ?? []).filter((document) => document.isDirty && !document.isUntitled);
  const mine = dirty.filter(own);
  let failed = false;
  let reason: string | undefined;
  try {
    if (dirty.every(own)) failed = (await vscode.workspace.saveAll?.(false)) === false;
    else for (const document of mine) if (!(await document.save())) failed = true;
  } catch (error) {
    failed = true;
    reason = error instanceof Error ? error.message : String(error);
  }
  // The operation would take the files as they were (a read-only file, a newer one on disk).
  const unsaved = failed ? mine.filter((document) => document.isDirty) : [];
  if (unsaved.length > 0) throw new DocumentsNotSavedError(unsaved.map((document) => document.uri.fsPath), reason);
}

/** Documents an operation saves first that could not be saved: the operation does not run. */
export class DocumentsNotSavedError extends Error {
  constructor(readonly files: readonly string[], reason?: string) {
    super(`Cannot save ${files.map((file) => path.basename(file)).join(", ")}${reason ? `: ${reason}` : ""}`);
    this.name = "DocumentsNotSavedError";
  }
}

/** A document with unsaved changes that saveWorktreeDocuments saves (an untitled one has no file). */
export function hasUnsavedDocuments(): boolean {
  return (vscode.workspace.textDocuments ?? []).some((document) => document.isDirty && !document.isUntitled);
}

/**
 * FileDocumentManager.saveAllDocuments at the start of an action on the local changes of `roots`
 * outside the Commit view's queue (RollbackAction, performStageOperation, ShelveChangesAction): the
 * changes it reads are those of the saved files. Saved holding the repositories' locks.
 */
export async function saveDocumentsForAction(roots: readonly string[], label: string): Promise<void> {
  if (!hasUnsavedDocuments()) return;
  await withRepositoryLocks(roots, label, () => saveWorktreeDocuments(roots));
}
