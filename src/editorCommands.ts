import * as fs from "fs";
import { withRepositoryLock } from "./git/repositoryLock";
import * as path from "path";
import * as vscode from "vscode";
import { literalPathspecs, type GitService } from "./git/GitService";
import type { BlameDecorationProvider } from "./providers/BlameDecorationProvider";
import { GitFileContentProvider, executeDiff } from "./providers/GitFileContentProvider";
import { saveDocumentsForAction } from "./providers/worktreeEdits";
import { formatDateTime, formatPrettyDate } from "./providers/blamePresentation";

/**
 * Editor and Project View file actions of IntelliJ's Git menu
 * (Git.FileActions): Compare with Same Repository Version / Revision… /
 * Branch or Tag…, and the actions of the annotation gutter popup.
 */

/** What editor/lineNumber/context passes to its commands. */
export interface LineNumberArgs {
  lineNumber: number;
  uri: vscode.Uri;
}

export interface FileTarget {
  service: GitService;
  uri: vscode.Uri;
  /** Repository-relative path. */
  relativePath: string;
  /** 0-based caret line when invoked from an editor. */
  line?: number;
}

const short = (hash: string) => hash.substring(0, 8);

/** IntelliJ's diff window title is the file name; the two sides are titled by revision. */
export function diffTitle(relativePath: string, left: string, right: string): string {
  return `${path.posix.basename(relativePath)} (${left} ↔ ${right})`;
}

function isLineNumberArgs(value: unknown): value is LineNumberArgs {
  return !!value && typeof value === "object" && typeof (value as LineNumberArgs).lineNumber === "number" &&
    !!(value as LineNumberArgs).uri;
}

async function openDiff(
  left: vscode.Uri,
  right: vscode.Uri,
  title: string,
  line?: number,
): Promise<void> {
  const options: vscode.TextDocumentShowOptions = {};
  if (line !== undefined && line >= 0) options.selection = new vscode.Range(line, 0, line, 0);
  await executeDiff(left, right, title, options);
}

// ── Compare (Git.FileActions) ──

/** Opens the changes of a folder against a revision (CompareWithLocalDialog.showChanges). */
type FolderChangesOpener = (service: GitService, ref: string, folder: string, title: string) => void;
let folderChangesOpener: FolderChangesOpener | undefined;
export function setFolderChangesOpener(opener: FolderChangesOpener): void {
  folderChangesOpener = opener;
}

const isFolder = (target: FileTarget): boolean => {
  try {
    return target.uri.scheme === "file" && fs.statSync(target.uri.fsPath).isDirectory();
  } catch {
    return false;
  }
};

/**
 * DvcsCompareWithAction.showDiffBetweenRevision for a directory: the changes under it,
 * "Difference Between {0} and {1} Versions in {2}" (history.dialog.title.difference.between.versions.in).
 */
function showFolderChanges(target: FileTarget, ref: string, leftTitle: string, rightTitle: string): void {
  const name = path.posix.basename(target.relativePath) || path.basename(target.service.workspaceRoot);
  folderChangesOpener?.(target.service, ref, target.relativePath, `Difference Between ${leftTitle} and ${rightTitle} Versions in ${name}`);
}

/**
 * Compare.SameVersion (DiffActionExecutor.CompareToCurrentExecutor): the
 * revision the file is based on against the local file, scrolled to the caret.
 */
export async function compareWithSameVersion(target: FileTarget): Promise<void> {
  const revision = await target.service.getLastCommitForPath(target.relativePath);
  if (!revision) {
    vscode.window.showErrorMessage(`File ${target.relativePath} is not under version control`);
    return;
  }
  const left = GitFileContentProvider.createUri(target.relativePath, revision, target.service.workspaceRoot);
  await openDiff(left, target.uri, diffTitle(target.relativePath, short(revision), "Local"), target.line);
}

/** Compare.Selected: the "File Revisions" list, then that revision against the local file. */
export async function compareWithRevision(target: FileTarget): Promise<void> {
  const folder = isFolder(target);
  // A folder's history (VcsCachingHistory of the directory) does not follow renames.
  const revisions = folder
    ? await target.service.getFolderRevisions(target.relativePath)
    : await target.service.getFileRevisions(target.relativePath);
  if (revisions.length === 0) {
    vscode.window.showErrorMessage(`File ${target.relativePath} is not under version control`);
    return;
  }
  const picked = await vscode.window.showQuickPick(
    revisions.map((revision) => ({
      label: short(revision.hash),
      description: `${formatDateTime(revision.authorTimestamp)}  ${revision.authorName}`,
      detail: revision.message.split("\n")[0],
      revision,
    })),
    { title: "File Revisions", placeHolder: "Revision", matchOnDescription: true, matchOnDetail: true },
  );
  if (!picked) return;
  if (folder) {
    // VcsDiffUtil.showChangesWithWorkingDirLater: revNumTitle2 = diff.title.local.
    showFolderChanges(target, picked.revision.hash, short(picked.revision.hash), "Local");
    return;
  }
  const left = GitFileContentProvider.createUri(
    picked.revision.path,
    picked.revision.hash,
    target.service.workspaceRoot,
  );
  await openDiff(left, target.uri, diffTitle(target.relativePath, short(picked.revision.hash), "Local"), target.line);
}

/**
 * Git.CompareWithBranch (GitCompareWithRefAction): pick a branch or tag; its
 * version is the left side ("branch"), the local file the right side
 * ("current (Local)").
 */
export async function compareWithBranch(target: FileTarget): Promise<void> {
  const [{ branches, tags, current }, recentCheckouts] = await Promise.all([
    target.service.getBranches(),
    target.service.getRecentCheckoutBranches().catch(() => [] as string[]),
  ]);
  type RefItem = vscode.QuickPickItem & { ref?: string; isTag?: boolean };
  const items: RefItem[] = [];
  const locals = branches.filter((branch) => !branch.remote && branch.name !== current);
  // GitBranchesTreeModel: Recent (checkout order) above Local.
  const recent = recentCheckouts.filter((name) => name !== current && locals.some((branch) => branch.name === name));
  const remotes = branches.filter((branch) => branch.remote && !branch.name.endsWith("/HEAD"));
  const section = (label: string, refs: Array<{ name: string; isTag?: boolean }>) => {
    if (refs.length === 0) return;
    items.push({ label, kind: vscode.QuickPickItemKind.Separator });
    for (const ref of refs) items.push({ label: ref.name, ref: ref.name, isTag: ref.isTag });
  };
  section("Recent", recent.map((name) => ({ name })));
  section("Local", locals);
  section("Remote", remotes);
  section("Tags", tags.map((tag) => ({ name: tag.name, isTag: true })));
  if (!items.some((item) => item.ref)) {
    vscode.window.showInformationMessage("There are no other branches to compare with");
    return;
  }
  const picked = await vscode.window.showQuickPick(items, {
    // DvcsBundle popup.title.select.branch.to.compare
    title: "Select Branch to Compare",
    placeHolder: tags.length > 0 ? "Search for branches and tags" : "Search for branches",
  });
  if (!picked?.ref) return;
  const folder = isFolder(target);
  if (!(await target.service.pathExistsInRevision(picked.ref, target.relativePath))) {
    // git.compare.with.tag.file.not.found.in.tag / error.text.file.not.found.in.branch
    vscode.window.showErrorMessage(
      `${folder ? "Directory" : "File"} ${target.relativePath} doesn't exist in ${picked.isTag ? "tag" : "branch"} '${picked.ref}'`,
    );
    return;
  }
  if (folder) {
    // GitCompareWithRefAction.showDiff: getRevisionTitle(presentable current branch, true).
    const head = current && current !== "HEAD" ? current : "";
    showFolderChanges(target, picked.ref, picked.ref, head ? `${head} (Local)` : "Local");
    return;
  }
  const left = GitFileContentProvider.createUri(target.relativePath, picked.ref, target.service.workspaceRoot);
  const local = current && current !== "HEAD" ? `${current} (Local)` : "Local";
  await openDiff(left, target.uri, diffTitle(target.relativePath, picked.ref, local), target.line);
}

// ── Git.ContextMenu file actions ──

const isUnder = (filePath: string, scope: string) => !scope || filePath === scope || filePath.startsWith(`${scope}/`);

/** Git.Add (ScheduleForAdditionAction): add the file or folder to the index. */
export async function addToVcs(target: FileTarget): Promise<void> {
  await target.service.stageFiles([target.relativePath || "."]);
}

/**
 * Show.Current.Revision (ShowBaseRevisionAction): the popup with
 * current.version.text "{4}<br/><br/>Current version is {3}.<br/>Modified by {0}<br/>{1}<br/>{2}".
 */
export async function showCurrentRevision(target: FileTarget): Promise<void> {
  const [revision] = await target.service.getFileRevisions(target.relativePath);
  if (!revision) {
    vscode.window.showErrorMessage(`File ${target.relativePath} is not under version control`);
    return;
  }
  const pretty = formatPrettyDate(revision.authorTimestamp);
  // DateFormatUtil.formatPrettyDateTime: "Today 8:10 AM", else the date and time.
  const date = pretty === "Today" || pretty === "Yesterday"
    ? `${pretty} ${new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(new Date(revision.authorTimestamp * 1000))}`
    : formatDateTime(revision.authorTimestamp);
  await vscode.window.showInformationMessage(path.posix.basename(target.relativePath), {
    modal: true,
    detail: `Current version is ${revision.hash}.\nModified by ${revision.authorName}\n${date}\n${revision.message}`,
  });
}

/**
 * ChangesView.Revert (RollbackAction → RollbackChangesDialog "Rollback
 * Changes"): the file's or folder's changes go back to HEAD. Added files stay
 * on disk ("Delete local copies of added files" is off by default).
 */
export async function rollbackChanges(target: FileTarget): Promise<boolean> {
  const { service, relativePath } = target;
  // RollbackAction: FileDocumentManager.saveAllDocuments() before the changes are collected.
  await saveDocumentsForAction([service.workspaceRoot], "Rollback");
  const status = await service.getStatus({ untracked: false });
  const changes = [...status.staged, ...status.unstaged].filter((file) => file.status !== "untracked" &&
    (isUnder(file.path, relativePath) || (!!file.oldPath && isUnder(file.oldPath, relativePath))));
  const paths = [...new Set(changes.flatMap((file) => [file.path, ...(file.oldPath ? [file.oldPath] : [])]))];
  if (paths.length === 0) {
    vscode.window.showInformationMessage("There are no changes to rollback");
    return false;
  }
  const shown = paths.slice(0, 10).join("\n") + (paths.length > 10 ? `\n… ${paths.length - 10} more` : "");
  const rollback = "Rollback";
  const choice = await vscode.window.showWarningMessage("Rollback Changes", { modal: true, detail: shown }, rollback);
  if (choice !== rollback) return false;
  // One operation: what is in HEAD read, the files checked out and the new ones unstaged hold the
  // repository's lock together (RollbackWorker), after the question.
  await withRepositoryLock(service.workspaceRoot, "Rollback", async () => {
    let inHead: string[] = [];
    try {
      inHead = (await service.git(["ls-tree", "-r", "-z", "--name-only", "HEAD", "--", ...literalPathspecs(paths)]))
        .split("\0").filter(Boolean);
    } catch {
      // No commit yet: every file is new.
    }
    const added = paths.filter((filePath) => !inHead.includes(filePath));
    if (inHead.length > 0) await service.git(["checkout", "HEAD", "--", ...literalPathspecs(inHead)]);
    if (added.length > 0) await service.unstageFiles(added);
  });
  return true;
}

/** Git.Stage.Show.Staged (GitShowStagedVersionAction): the staged content in an editor, at the caret line. */
export async function showStagedVersion(target: FileTarget): Promise<void> {
  const uri = GitFileContentProvider.createUri(target.relativePath, "__index__", target.service.workspaceRoot);
  const document = await vscode.workspace.openTextDocument(uri);
  const line = Math.min(Math.max(target.line ?? 0, 0), Math.max(document.lineCount - 1, 0));
  await vscode.window.showTextDocument(document, { preview: false, selection: new vscode.Range(line, 0, line, 0) });
}

/** Git.Stage.Compare.Local.Staged (compareStagedWithLocal): "Staged" against "Local". */
export async function compareWithStagedVersion(target: FileTarget): Promise<void> {
  const staged = GitFileContentProvider.createUri(target.relativePath, "__index__", target.service.workspaceRoot);
  await openDiff(staged, target.uri, diffTitle(target.relativePath, "Staged", "Local"), target.line);
}

// ── Annotation gutter popup (AnnotateToggleAction.doAnnotate) ──

export interface AnnotatedLine {
  uri: vscode.Uri;
  line: number;
}

/** The line a popup action applies to: the clicked line number, else the caret. */
export function resolveAnnotatedLine(arg: unknown): AnnotatedLine | undefined {
  if (isLineNumberArgs(arg)) return { uri: arg.uri, line: arg.lineNumber - 1 };
  const editor = vscode.window.activeTextEditor;
  if (!editor) return undefined;
  return { uri: editor.document.uri, line: editor.selection.active.line };
}

function annotatedBlame(blameProvider: BlameDecorationProvider, arg: unknown) {
  const target = resolveAnnotatedLine(arg);
  if (!target) return undefined;
  const blame = blameProvider.getLineBlame(target.uri, target.line);
  const source = blameProvider.getSource(target.uri);
  if (!blame || !source) return undefined;
  return { blame, source, target };
}

/** ShowDiffFromAnnotation: the change the line's revision made to the file. */
export async function showDiffFromAnnotation(blameProvider: BlameDecorationProvider, arg: unknown): Promise<void> {
  const resolved = annotatedBlame(blameProvider, arg);
  if (!resolved) return;
  const { blame, source } = resolved;
  const filePath = blame.filename || source.relativePath;
  const root = source.workspaceRoot;
  const left = blame.previousHash
    ? GitFileContentProvider.createUri(blame.previousFilename || filePath, blame.previousHash, root)
    : GitFileContentProvider.createUri(filePath, "__empty__", root);
  const right = GitFileContentProvider.createUri(filePath, blame.hash, root);
  await openDiff(
    left,
    right,
    diffTitle(filePath, blame.previousHash ? short(blame.previousHash) : "Base version", short(blame.hash)),
    (blame.originalLineNumber ?? blame.lineNumber) - 1,
  );
}

/** CopyRevisionNumberFromAnnotateAction copies the full revision number. */
export async function copyRevisionNumber(blameProvider: BlameDecorationProvider, arg: unknown): Promise<void> {
  const resolved = annotatedBlame(blameProvider, arg);
  if (!resolved) return;
  await vscode.env.clipboard.writeText(resolved.blame.hash);
}

/**
 * AnnotateCurrentRevisionAction / AnnotatePreviousRevisionAction: open the
 * file as of that revision in a new tab and annotate it.
 */
export async function annotateRevision(
  blameProvider: BlameDecorationProvider,
  arg: unknown,
  previous: boolean,
): Promise<void> {
  const resolved = annotatedBlame(blameProvider, arg);
  let revision: string | undefined;
  let filePath: string;
  let source: NonNullable<ReturnType<BlameDecorationProvider["getSource"]>>;
  let line: number;
  if (resolved) {
    const { blame } = resolved;
    source = resolved.source;
    revision = previous ? blame.previousHash : blame.hash;
    if (!revision) {
      vscode.window.showInformationMessage(`There is no revision before ${short(blame.hash)}`);
      return;
    }
    filePath = (previous ? blame.previousFilename : blame.filename) || blame.filename || source.relativePath;
    line = (blame.originalLineNumber ?? blame.lineNumber) - 1;
  } else {
    // AnnotatePreviousRevisionAction on a line not committed yet (ABSENT_LINE_NUMBER):
    // PreviousFileRevisionProvider.getLastRevision, the file's newest revision.
    const target = previous ? resolveAnnotatedLine(arg) : undefined;
    const annotated = target && blameProvider.getSource(target.uri);
    revision = target && blameProvider.getLastRevision(target.uri);
    if (!target || !annotated || !revision) return;
    source = annotated;
    filePath = source.relativePath;
    line = target.line;
  }
  // VcsVirtualFile presentable name: "service.txt (f89c3441)".
  const document = await GitFileContentProvider.openRevision(filePath, revision, source.workspaceRoot, short(revision));
  line = Math.min(Math.max(line, 0), Math.max(document.lineCount - 1, 0));
  const editor = await vscode.window.showTextDocument(document, {
    preview: false,
    selection: new vscode.Range(line, 0, line, 0),
  });
  await blameProvider.annotate(editor);
}

/** ShowInFileHistoryAnnotationAction: the file history with the line's revision selected. */
export function fileHistoryTarget(
  blameProvider: BlameDecorationProvider,
  arg: unknown,
): { service: GitService; relativePath: string; hash: string } | undefined {
  const resolved = annotatedBlame(blameProvider, arg);
  if (!resolved) return undefined;
  return {
    service: resolved.source.service,
    relativePath: resolved.source.relativePath,
    hash: resolved.blame.hash,
  };
}

// ── View ▸ Names / Colors (ShowShortenNames, ShowAnnotationColorsAction) ──

const NAME_OPTIONS = [
  { value: "initials", label: "Initials" },
  { value: "lastname", label: "Last Name" },
  { value: "firstname", label: "First Name" },
  { value: "full", label: "Full Name" },
  { value: "email", label: "Email" },
] as const;

const COLOR_OPTIONS = [
  { value: "author", label: "Author" },
  { value: "order", label: "Order" },
  { value: "none", label: "Hide" },
] as const;

async function pickAnnotationOption(
  key: "annotate.names" | "annotate.colors",
  title: string,
  options: ReadonlyArray<{ value: string; label: string }>,
  fallback: string,
): Promise<void> {
  const config = vscode.workspace.getConfiguration("intellijGit");
  const current = config.get<string>(key, fallback);
  const picked = await vscode.window.showQuickPick(
    options.map((option) => ({
      label: option.label,
      description: option.value === current ? "✓" : undefined,
      value: option.value,
    })),
    { title },
  );
  if (!picked || picked.value === current) return;
  await config.update(key, picked.value, vscode.ConfigurationTarget.Global);
}

export function pickAnnotationNames(): Promise<void> {
  return pickAnnotationOption("annotate.names", "Names", NAME_OPTIONS, "lastname");
}

export function pickAnnotationColors(): Promise<void> {
  return pickAnnotationOption("annotate.colors", "Colors", COLOR_OPTIONS, "order");
}

// ── Git.Ignore.File, Git.RevertResolved ──

/** Targets by repository (GitUtil.sortFilesByRepository). */
function byRepository(targets: FileTarget[]): Map<GitService, FileTarget[]> {
  const groups = new Map<GitService, FileTarget[]>();
  for (const target of targets) groups.set(target.service, [...(groups.get(target.service) ?? []), target]);
  return groups;
}

const ignoreEntry = (target: FileTarget) => ({ path: target.relativePath, directory: isFolder(target) });

/**
 * Git.Ignore.File ▸ .gitignore (IgnoreFileAction / CreateNewIgnoreFileAction): the .gitignore
 * of the files' folder or a folder above it (a choice when there are several), else a new one
 * in the repository root; then the file opens (writeIgnoreFileEntries navigates to it).
 */
export async function addToGitignore(targets: FileTarget[]): Promise<void> {
  for (const [service, group] of byRepository(targets)) {
    // Only ignore files suitable for all selected files.
    const suitable = group.map((target) => service.findGitignoreFiles(target.relativePath))
      .reduce((common, files) => common.filter((file) => files.includes(file)));
    let ignoreFile = suitable[0];
    if (suitable.length > 1) {
      const picked = await vscode.window.showQuickPick(
        suitable.map((file) => ({ label: path.relative(service.workspaceRoot, file).split(path.sep).join("/"), file })),
        { title: "Add to .gitignore" },
      );
      if (!picked) return;
      ignoreFile = picked.file;
    }
    const file = await service.addIgnoreEntries(".gitignore", group.map(ignoreEntry), ignoreFile);
    await vscode.window.showTextDocument(vscode.Uri.file(file));
  }
}

/** Git.Ignore.File ▸ .git/info/exclude (AddToGitExcludeAction). */
export async function addToGitExclude(targets: FileTarget[]): Promise<void> {
  for (const [service, group] of byRepository(targets)) {
    const file = await service.addIgnoreEntries("exclude", group.map(ignoreEntry));
    await vscode.window.showTextDocument(vscode.Uri.file(file));
  }
}

/**
 * Git.RevertResolved (GitRevertResolvedAction): "Revert Resolved Files" asks first (No is the
 * default), then GitMergeUtil.revertMergedFiles runs `git checkout -m` to bring the conflicts back.
 */
export async function revertResolved(targets: FileTarget[]): Promise<boolean> {
  if (targets.length === 0) return false;
  const list = targets.map((target) => target.uri.fsPath).join("\n");
  // action.Git.RevertResolved.confirmation(.title)
  // Yes / No only: "No" closes the dialog, so no extra Cancel button.
  const answer = await vscode.window.showWarningMessage(
    "Revert Resolved Files",
    { modal: true, detail: `Do you want to revert resolved ${targets.length === 1 ? "file" : "files"}: ${list}?` },
    { title: "Yes" },
    { title: "No", isCloseAffordance: true },
  );
  if (answer?.title !== "Yes") return false;
  for (const [service, group] of byRepository(targets)) {
    await service.git(["checkout", "-m", "--", ...literalPathspecs(group.map((target) => target.relativePath))]);
  }
  return true;
}
