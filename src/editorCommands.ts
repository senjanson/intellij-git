import * as path from "path";
import * as vscode from "vscode";
import type { GitService } from "./git/GitService";
import type { BlameDecorationProvider } from "./providers/BlameDecorationProvider";
import { GitFileContentProvider } from "./providers/GitFileContentProvider";
import { formatDateTime } from "./providers/blamePresentation";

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
  await vscode.commands.executeCommand("vscode.diff", left, right, title, options);
}

// ── Compare (Git.FileActions) ──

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
  const revisions = await target.service.getFileRevisions(target.relativePath);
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
  const { branches, tags, current } = await target.service.getBranches();
  type RefItem = vscode.QuickPickItem & { ref?: string; isTag?: boolean };
  const items: RefItem[] = [];
  const locals = branches.filter((branch) => !branch.remote && branch.name !== current);
  const remotes = branches.filter((branch) => branch.remote && !branch.name.endsWith("/HEAD"));
  const section = (label: string, refs: Array<{ name: string; isTag?: boolean }>) => {
    if (refs.length === 0) return;
    items.push({ label, kind: vscode.QuickPickItemKind.Separator });
    for (const ref of refs) items.push({ label: ref.name, ref: ref.name, isTag: ref.isTag });
  };
  section("Local", locals);
  section("Remote", remotes);
  section("Tags", tags.map((tag) => ({ name: tag.name, isTag: true })));
  if (!items.some((item) => item.ref)) {
    vscode.window.showInformationMessage("There are no other branches to compare with");
    return;
  }
  const picked = await vscode.window.showQuickPick(items, {
    title: "Compare with Branch or Tag",
    placeHolder: tags.length > 0 ? "Search for branches and tags" : "Search for branches",
  });
  if (!picked?.ref) return;
  if (!(await target.service.pathExistsInRevision(picked.ref, target.relativePath))) {
    vscode.window.showErrorMessage(
      `File ${target.relativePath} doesn't exist in ${picked.isTag ? "tag" : "branch"} '${picked.ref}'`,
    );
    return;
  }
  const left = GitFileContentProvider.createUri(target.relativePath, picked.ref, target.service.workspaceRoot);
  const local = current && current !== "HEAD" ? `${current} (Local)` : "Local";
  await openDiff(left, target.uri, diffTitle(target.relativePath, picked.ref, local), target.line);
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
  if (!resolved) return;
  const { blame, source } = resolved;
  const revision = previous ? blame.previousHash : blame.hash;
  if (!revision) {
    vscode.window.showInformationMessage(`There is no revision before ${short(blame.hash)}`);
    return;
  }
  const filePath = (previous ? blame.previousFilename : blame.filename) || blame.filename || source.relativePath;
  const uri = GitFileContentProvider.createUri(filePath, revision, source.workspaceRoot);
  const document = await vscode.workspace.openTextDocument(uri);
  const line = Math.min(Math.max((blame.originalLineNumber ?? blame.lineNumber) - 1, 0), Math.max(document.lineCount - 1, 0));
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
