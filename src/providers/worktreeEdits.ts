import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { assertWorktreeLock } from "../git/worktreeFs";
import { repositoryRootOf } from "../git/gitLocking";
import { repositoryLockKey } from "../git/repositoryLock";

/**
 * The extension's changes of a repository's files through their documents (worktreeFs for the
 * file system): applied and saved holding the repository's lock. A document the user edits and
 * saves is the user's change, not one of these.
 */

/**
 * The repository a file belongs to: its nearest directory with a `.git` entry (gitLocking's
 * repositoryRootOf, the root whose lock a Git command there takes) — a nested repository (a
 * vendored one, excluded from the project's roots) is its own, not the one around it. Undefined
 * for a file in no repository.
 */
function repositoryOfFile(file: string): string | undefined {
  const repository = repositoryRootOf(path.dirname(file));
  return fs.existsSync(path.join(repository, ".git")) ? repository : undefined;
}

/**
 * The lock a change of the document needs: its repository's (repositoryOfFile) — `root` is the
 * repository the caller means, which holds its lock; a document of another repository below it
 * is refused (WorktreeLockError) unless that one's lock is held too.
 */
function assertDocumentLock(root: string, document: vscode.TextDocument | undefined, what: string): void {
  assertWorktreeLock(root, what);
  const file = document?.uri?.scheme === "file" ? document.uri.fsPath : undefined;
  const repository = file ? repositoryOfFile(file) : undefined;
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
 * below: a repository nested in a root (excluded from the roots) is another repository.
 */
export async function saveWorktreeDocuments(roots: readonly string[]): Promise<void> {
  for (const root of roots) assertWorktreeLock(root, "save the documents");
  const locked = new Set(roots.map(repositoryLockKey));
  const own = (document: vscode.TextDocument) => {
    if (document.uri.scheme !== "file") return true;
    const repository = repositoryOfFile(document.uri.fsPath);
    return repository === undefined || locked.has(repositoryLockKey(repository));
  };
  const dirty = (vscode.workspace.textDocuments ?? []).filter((document) => document.isDirty);
  if (dirty.every(own)) {
    await vscode.workspace.saveAll?.(false);
    return;
  }
  for (const document of dirty.filter(own)) await document.save();
}
