import * as vscode from "vscode";
import { applyWorktreeEdit, saveWorktreeDocument } from "./worktreeEdits";
import * as path from "path";
import type { GitService } from "../git/GitService";
import type { GitServiceManager } from "../git/GitServiceManager";
import { GitFileContentProvider, executeDiff } from "./GitFileContentProvider";
import { MergeCompareContentProvider } from "./MergeConflictsPanels";
import { errorText, notifyError } from "../notifications";
import { writeFile } from "../git/fileWrites";
import { encodeEditedLines, hasLoneCarriageReturn, LosslessContentError, type DecodedContent, type LineEdit } from "../git/contentFidelity";
import { assertSavingKeepsBytes, fileEncoding, versionText } from "./fileEncoding";
import {
  applySelectedChanges,
  compareLineStatus,
  compareStaged,
  changeMarkerCaretLine,
  isSelectedByLine,
  LineStatusRange,
  minimalModification,
  nextChangeRange,
  QuickDiffChange,
  rangeFragments,
  rangeFromQuickDiffChange,
  rollbackModification,
  selectedChangeEdits,
  stageRange,
  stagedBlocksOfRange,
  TextLines,
  TextModification,
  unstageBlocks,
  vcsContent,
} from "../git/lineStatusRanges";

export interface LineStatusHost {
  manager: GitServiceManager;
  /** The Git repositories of the workspace; each gets a source control with the change markers. */
  repositoryRoots(): string[];
  /** Stage / Unstage changed the index of `service`. */
  onIndexChanged(service: GitService): void;
}

const eolText = (document: vscode.TextDocument) => (document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n");

/**
 * The change markers of editors (IntelliJ GitStageLineStatusTracker in staging-area mode): each
 * repository gets a source control whose quick diff compares a file with its index version, so
 * VS Code draws the gutter, overview ruler and minimap markers and opens the change peek. The
 * peek's toolbar (scm/change/title) holds the actions of IntelliJ's marker popup.
 */
export class LineStatusMarkers implements vscode.Disposable {
  private readonly _controls = new Map<string, vscode.SourceControl>();
  /** Whether a file has an index entry (stage 0), by path. */
  private readonly _tracked = new Map<string, Promise<boolean>>();
  private readonly _disposables: vscode.Disposable[] = [];
  private _enabled = false;

  constructor(private readonly _host: LineStatusHost) {
    const register = (command: string, action: (target: PeekTarget) => Promise<void>) =>
      vscode.commands.registerCommand(command, (uri?: vscode.Uri, changes?: QuickDiffChange[], index?: number) =>
        this._runOnChange(uri, changes, index, action));
    this._disposables.push(
      register("intellijGit.lineStatus.rollback", (target) => this._rollback(target)),
      register("intellijGit.lineStatus.showDiff", (target) => this._showDiff(target)),
      register("intellijGit.lineStatus.copy", (target) => this._copy(target)),
      register("intellijGit.lineStatus.stage", (target) => this._stage(target)),
      register("intellijGit.lineStatus.unstage", (target) => this._unstage(target)),
      vscode.commands.registerCommand("intellijGit.rollbackLines", () =>
        this.rollbackSelectedLines().catch((e) => vscode.window.showErrorMessage(errorText(e)))),
      vscode.commands.registerCommand("intellijGit.showDiffForLines", () =>
        this.showDiffForSelectedLines().catch((e) => vscode.window.showErrorMessage(errorText(e)))),
      vscode.commands.registerCommand("intellijGit.changeUnderCaret", () =>
        this.showChangeUnderCaret().catch((e) => vscode.window.showErrorMessage(errorText(e)))),
      vscode.commands.registerCommand("intellijGit.nextChangeMarker", () =>
        this.showNextChange(false).catch((e) => vscode.window.showErrorMessage(errorText(e)))),
      vscode.commands.registerCommand("intellijGit.previousChangeMarker", () =>
        this.showNextChange(true).catch((e) => vscode.window.showErrorMessage(errorText(e)))),
      ...STAGE_DIFF_ACTIONS.map((action) => vscode.commands.registerCommand(action.command, () =>
        this.runStageDiffAction(action).catch((e) => vscode.window.showErrorMessage(errorText(e))))),
      vscode.window.tabGroups.onDidChangeTabs(() => this._updateStageDiffContext()),
      vscode.window.tabGroups.onDidChangeTabGroups(() => this._updateStageDiffContext()),
      vscode.window.onDidChangeActiveTextEditor(() => this._updateStageDiffContext()),
    );
    this._updateStageDiffContext();
  }

  private _stageDiffKind: StageDiffKind | undefined;

  /** `intellijGit.stageDiff`: which staging diff (GitStageDiffUtil) the active diff editor shows. */
  private _updateStageDiffContext(): void {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    const kind = input instanceof vscode.TabInputTextDiff ? stageDiffKind(input.original, input.modified) : undefined;
    if (kind === this._stageDiffKind) return;
    this._stageDiffKind = kind;
    void vscode.commands.executeCommand("setContext", "intellijGit.stageDiff", kind ?? "");
  }

  /** The active staging diff editor's sides and the focused one (`activeTextEditor`). */
  private async _stageDiff(expected: StageDiffKind) {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    const editor = vscode.window.activeTextEditor;
    if (!(input instanceof vscode.TabInputTextDiff) || !editor || stageDiffKind(input.original, input.modified) !== expected) return undefined;
    const focused = editor.document.uri.toString();
    const side: "left" | "right" | undefined = focused === input.modified.toString() ? "right" : focused === input.original.toString() ? "left" : undefined;
    if (!side) return undefined;
    const local = expected === "stagedLocal" ? input.modified : undefined;
    const root = local ? this._rootOf(local.fsPath) : new URLSearchParams(input.modified.query).get("root") ?? undefined;
    const relative = local ? root && this._relativePath(root, local.fsPath) : GitFileContentProvider.filePath(input.modified);
    if (!root || !relative) return undefined;
    return { editor, side, root, relative, service: this._host.manager.getGitServiceByRoot(root), input };
  }

  /**
   * SimpleDiffViewer's ReplaceSelectedChangesAction / AppendSelectedChangesAction in the staging
   * diffs (GitStageDiffUtil): every change the selection of the focused side touches
   * (DiffUtil.getSelectedLines, isSelectedByLine) is applied whole to the other side — the index
   * (written like GitIndexFileSystem does) or the local document. IntelliJ has no partial-line
   * staging here; neither do we.
   */
  async runStageDiffAction(action: StageDiffAction): Promise<void> {
    const diff = await this._stageDiff(action.kind);
    if (!diff || (action.side !== "any" && diff.side !== action.side)) return;
    const { service, relative } = diff;
    let local: vscode.TextDocument | undefined;
    if (action.kind === "stagedLocal") {
      local = vscode.workspace.textDocuments.find((candidate) => candidate.uri.toString() === diff.input.modified.toString())
        ?? await vscode.workspace.openTextDocument(diff.input.modified);
    }
    // Every version decoded with the working file's encoding, as its editor and these diffs show it.
    const encoding = await fileEncoding(local?.uri ?? vscode.Uri.file(path.join(diff.root, relative)), local);
    const index = await readVersion(service, `:${relative}`, encoding, `The staged version of ${relative}`);
    let head: GitVersion | undefined;
    let leftText: string;
    let rightText: string;
    if (local) {
      leftText = index.text;
      rightText = local.getText();
    } else {
      leftText = "";
      if (new URLSearchParams(diff.input.original.query).get("ref") !== "__empty__") {
        head = await readVersion(service, `HEAD:${GitFileContentProvider.filePath(diff.input.original)}`, encoding, `HEAD's version of ${relative}`);
        leftText = head.text;
      }
      rightText = index.text;
    }
    const selected = selectedLines(diff.editor);
    const result = applySelectedChanges(leftText, rightText, selected, diff.side, action.target, action.op, local ? eolText(local) : undefined);
    const edits = selectedChangeEdits(leftText, rightText, selected, diff.side, action.target, action.op);
    if (action.kind === "stagedLocal" && action.target === "left") {
      // The index gets the local lines (Stage) or the local lines after its own (Append to the Left).
      await this._writeIndex(service, relative, index, result, edits, "Failed to Stage Files");
    } else if (local) {
      // The local document gets the staged lines (Revert) or them after its own (Append to the Right):
      // computed from the index and the document read now, applied only to those very texts.
      const document = local;
      await this._applyRollback(service, relative, document, (vcsNow, textNow) =>
        vcsNow === index.text && textNow === rightText ? [minimalModification(rightText, result)] : undefined);
    } else {
      // HEAD ↔ Staged: the index gets the HEAD lines (Unstage) or them after its own (Append).
      await this._writeIndex(service, relative, index, result, edits, "Failed to Unstage Files", head?.decoded);
    }
  }

  /**
   * The index entry of `relative` goes from the version `before` to `after` (GitIndexUtil.write, as
   * GitStageLineStatusTracker writes the staged document): `after` is `before` with the lines of
   * `edits` replaced, written in the encoding of `before` with every other byte of it kept
   * (encodeEditedLines; the lines put in are `from`'s bytes when given), and only while the index
   * still has `before` (writeIndexContent's expected blob). Otherwise nothing is written and the
   * user is told why.
   */
  private async _writeIndex(
    service: GitService,
    relative: string,
    before: GitVersion,
    after: string,
    edits: readonly LineEdit[],
    errorTitle: string,
    from?: DecodedContent,
  ): Promise<void> {
    if (after === before.text) return;
    try {
      // One of the file's writes (fileWrites): in turn with a HEAD | Staged | Local window's.
      await writeFile(service.workspaceRoot, relative, errorTitle === "Failed to Stage Files" ? "Staging Files" : "Unstaging Files",
        () => this._writeIndexBytes(service, relative, before, after, edits, from));
    } catch (e) {
      // GitBundle stage.add.error.title / stage.reset.error.title
      void notifyError(errorTitle, errorText(e));
    }
    this._host.onIndexChanged(service);
  }

  /**
   * _writeIndex's write, for a caller already in the file's turn (writeFile): `after` encoded as the
   * lines of `before` with `edits` replaced (encodeEditedLines), written only while the index still
   * has `before`. Throws a LosslessContentError when that cannot be done byte for byte.
   */
  private async _writeIndexBytes(
    service: GitService,
    relative: string,
    before: GitVersion,
    after: string,
    edits: readonly LineEdit[],
    from?: DecodedContent,
  ): Promise<void> {
    if (after === before.text) return;
    if (!before.decoded) throw new LosslessContentError(before.problem ?? `${relative} is not in the index`);
    // VS Code ends a line at a lone carriage return, Git does not: the lines would not be the editor's.
    if (hasLoneCarriageReturn(before.text)) throw new LosslessContentError(`The staged version of ${relative} has a carriage return that does not end a line`);
    const bytes = await encodeEditedLines(before.decoded, after, edits, `The staged version of ${relative}`, from);
    await service.writeIndexContent(relative, bytes, before.oid);
  }

  get enabled(): boolean {
    return this._enabled;
  }

  setEnabled(enabled: boolean): void {
    if (this._enabled === enabled) return;
    this._enabled = enabled;
    void vscode.commands.executeCommand("setContext", "intellijGit.lineStatusMarkers", enabled);
    this.reconcileRepositories();
  }

  /** One source control per repository root of the workspace. */
  reconcileRepositories(): void {
    const roots = new Set(this._enabled ? this._host.repositoryRoots() : []);
    for (const [root, control] of this._controls) {
      if (roots.has(root)) continue;
      control.dispose();
      this._controls.delete(root);
    }
    for (const root of roots) {
      if (this._controls.has(root)) continue;
      const control = vscode.scm.createSourceControl("intellijGit", "IntelliJ Git", vscode.Uri.file(root));
      control.inputBox.visible = false;
      control.quickDiffProvider = { provideOriginalResource: (uri) => this._originalResource(root, uri) };
      this._controls.set(root, control);
    }
  }

  /**
   * Status of files changed: a file that was added, removed from the index or got a conflict
   * may need markers now (or no longer). VS Code asks for original resources again when a
   * quick diff provider is set.
   */
  onStatusChanged(paths: readonly string[]): void {
    const flipped = new Set<string>();
    const checks = paths.filter((file) => this._tracked.has(file)).map(async (file) => {
      const before = await this._tracked.get(file)!.catch(() => undefined);
      this._tracked.delete(file);
      const root = this._rootOf(file);
      if (!root) return;
      const after = await this._isTracked(root, file).catch(() => undefined);
      if (before !== after) flipped.add(root);
    });
    void Promise.all(checks).then(() => {
      for (const root of flipped) {
        const control = this._controls.get(root);
        if (!control) continue;
        const provider = control.quickDiffProvider;
        control.quickDiffProvider = undefined;
        control.quickDiffProvider = provider;
      }
    });
  }

  dispose(): void {
    for (const control of this._controls.values()) control.dispose();
    this._controls.clear();
    for (const disposable of this._disposables) disposable.dispose();
  }

  /** The deepest repository of a file: a nested repository or submodule, not the one around it. */
  private _rootOf(fsPath: string): string | undefined {
    let found: string | undefined;
    for (const root of this._controls.keys()) {
      const relative = path.relative(root, fsPath);
      if (relative && !relative.startsWith("..") && !path.isAbsolute(relative) && (!found || root.length > found.length)) {
        found = root;
      }
    }
    return found;
  }

  private _relativePath(root: string, fsPath: string): string | undefined {
    const relative = path.relative(root, fsPath);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
    return relative.split(path.sep).join("/");
  }

  /** IntelliJ tracks versioned files only: no markers for unversioned, ignored or conflicted files. */
  private _isTracked(root: string, fsPath: string): Promise<boolean> {
    let tracked = this._tracked.get(fsPath);
    if (!tracked) {
      const relative = this._relativePath(root, fsPath);
      const service = this._host.manager.getGitServiceByRoot(root);
      // `:<path>` names the stage-0 index entry, which a conflicted file does not have.
      tracked = relative ? service.pathExistsInRevision("", relative) : Promise.resolve(false);
      this._tracked.set(fsPath, tracked);
    }
    return tracked;
  }

  private async _originalResource(root: string, uri: vscode.Uri): Promise<vscode.Uri | undefined> {
    if (uri.scheme !== "file") return undefined;
    const relative = this._relativePath(root, uri.fsPath);
    // A nested repository gets its own source control.
    if (!relative || this._rootOf(uri.fsPath) !== root || !(await this._isTracked(root, uri.fsPath))) return undefined;
    return GitFileContentProvider.createUri(relative, "__index__", root);
  }

  private async _target(uri: vscode.Uri): Promise<Omit<PeekTarget, "ranges" | "index"> | undefined> {
    const root = this._rootOf(uri.fsPath);
    const relative = root && this._relativePath(root, uri.fsPath);
    if (!root || !relative || uri.scheme !== "file") return undefined;
    const service = this._host.manager.getGitServiceByRoot(root);
    const document = vscode.workspace.textDocuments.find((candidate) => candidate.uri.toString() === uri.toString())
      ?? await vscode.workspace.openTextDocument(uri);
    // The index version decoded with the document's encoding (the change markers' original is too).
    const encoding = await fileEncoding(uri, document);
    const vcs = await readVersion(service, `:${relative}`, encoding, `The staged version of ${relative}`);
    return { service, document, relative, vcsText: vcs.text, vcs, encoding, originalUri: GitFileContentProvider.createUri(relative, "__index__", root) };
  }

  /** Runs a marker popup action on the change the peek shows (RangeMarkerAction). */
  private async _runOnChange(
    uri: vscode.Uri | undefined,
    changes: QuickDiffChange[] | undefined,
    index: number | undefined,
    action: (target: PeekTarget) => Promise<void>,
  ): Promise<void> {
    if (!uri || !changes || index === undefined || !changes[index]) return;
    try {
      const target = await this._target(uri);
      if (!target) return;
      // The peek's lines are those of the index version VS Code has loaded; give up when Git's
      // index changed since (the markers update with the reloaded version).
      const original = vscode.workspace.textDocuments.find((document) => document.uri.toString() === target.originalUri.toString());
      if (original && !sameLines(original, target.vcsText)) {
        this._host.onIndexChanged(target.service);
        return;
      }
      await action({ ...target, ranges: changes.map(rangeFromQuickDiffChange), index });
    } catch (e) {
      vscode.window.showErrorMessage(errorText(e));
    }
  }

  /** RollbackLineStatusAction for the range: the document gets the index lines again. */
  private async _rollback(target: PeekTarget): Promise<void> {
    const picked = [rangeIdentity(target.vcsText, target.document.getText(), target.ranges[target.index])];
    await this._applyRollback(target.service, target.relative, target.document, (vcsNow, textNow) => rollbackOf(vcsNow, textNow, picked));
  }

  /**
   * Vcs.RollbackChangedLines (Rollback Lines): rolls back the ranges the selections touch
   * (DiffUtil.getSelectedLines, LineStatusTrackerBase.rollbackChanges(lines)).
   */
  async rollbackSelectedLines(editor = vscode.window.activeTextEditor): Promise<void> {
    if (!this._enabled || !editor || editor.document.uri.scheme !== "file") return;
    const root = this._rootOf(editor.document.uri.fsPath);
    if (!root || !(await this._isTracked(root, editor.document.uri.fsPath))) return;
    const target = await this._target(editor.document.uri);
    if (!target) return;
    const document = editor.document;
    const text = document.getText();
    const selected = selectedLines(editor);
    const ranges = compareLineStatus(target.vcsText, text).filter((range) => isSelectedByLine(selected, range.line1, range.line2));
    if (ranges.length === 0) return;
    const picked = ranges.map((range) => rangeIdentity(target.vcsText, text, range));
    await this._applyRollback(target.service, target.relative, document, (vcsNow, textNow) => rollbackOf(vcsNow, textNow, picked));
  }

  /** The changes of the editor's file when it has markers. */
  private async _editorRanges(editor: vscode.TextEditor | undefined) {
    if (!this._enabled || !editor || editor.document.uri.scheme !== "file") return undefined;
    const root = this._rootOf(editor.document.uri.fsPath);
    if (!root || !(await this._isTracked(root, editor.document.uri.fsPath))) return undefined;
    const target = await this._target(editor.document.uri);
    if (!target) return undefined;
    return { target, ranges: compareLineStatus(target.vcsText, editor.document.getText()) };
  }

  /**
   * ShowDiffLineStatusAction (Vcs.ShowDiffChangedLines, "Show Diff for Lines"): the changes
   * of the selected lines, from the first to the last one, as one range.
   */
  async showDiffForSelectedLines(editor = vscode.window.activeTextEditor): Promise<void> {
    const found = await this._editorRanges(editor);
    if (!found || !editor) return;
    const selected = selectedLines(editor);
    const ranges = found.ranges.filter((range) => isSelectedByLine(selected, range.line1, range.line2));
    if (ranges.length === 0) return;
    const start = ranges[0];
    const end = ranges[ranges.length - 1];
    await this._showDiff({ ...found.target, ranges: [{ line1: start.line1, line2: end.line2, vcsLine1: start.vcsLine1, vcsLine2: end.vcsLine2 }], index: 0 });
  }

  /**
   * ShowChangeMarkerAction.Current (VcsShowCurrentChangeMarker, "Change Under Caret"): the
   * marker popup of the change at the caret line — VS Code's change peek; nothing without one.
   */
  async showChangeUnderCaret(editor = vscode.window.activeTextEditor): Promise<boolean> {
    const found = await this._editorRanges(editor);
    if (!found || !editor) return false;
    const line = editor.selection.active.line;
    const range = found.ranges.find((candidate) => isSelectedByLine(new Set([line]), candidate.line1, candidate.line2));
    if (!range) return false;
    // The peek opens on the first change ending at or after the caret line: the one under it.
    for (const close of ["closeQuickDiff", "closeDirtyDiff"]) {
      await Promise.resolve(vscode.commands.executeCommand(close)).catch(() => undefined);
    }
    await vscode.commands.executeCommand("editor.action.dirtydiff.next");
    return true;
  }

  /**
   * ShowChangeMarkerAction.Next / Prev (VcsShowNextChangeMarker ⌃⌥⇧↓, VcsShowPrevChangeMarker
   * ⌃⌥⇧↑): tracker.scrollAndShowHint — the caret moves to the last line of the next (previous)
   * change, centered, and its marker popup (VS Code's change peek) opens. Nothing past the last
   * (first) change.
   */
  async showNextChange(previous: boolean, editor = vscode.window.activeTextEditor): Promise<boolean> {
    const found = await this._editorRanges(editor);
    if (!found || !editor) return false;
    const range = nextChangeRange(found.ranges, editor.selection.active.line, previous);
    if (!range) return false;
    const line = changeMarkerCaretLine(range, editor.document.lineCount);
    const position = new vscode.Position(line, 0);
    editor.selection = new vscode.Selection(position, position);
    editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
    return this.showChangeUnderCaret(editor);
  }

  /**
   * The rollback edits the document (IntelliJ changes the Document, not the file): unsaved
   * changes stay unsaved; a saved file is saved again. It is one of the file's writes (fileWrites:
   * under the repository's lock, in turn with a HEAD | Staged | Local window's local edits), so it
   * may wait — for an Update, a stash pop — while the document and the index change. What it
   * edits is therefore worked out once its turn has come, from the index and the document as they
   * are then (`plan`): IntelliJ edits the block the action was invoked on, found again by its lines
   * (LineStatusTrackerBase.rollbackChanges → findBlock), and does nothing when it is not there any
   * more; here a range is found again by its index lines and the lines of both versions
   * (rollbackOf), and when one is gone nothing is rolled back and the user is told.
   */
  private async _applyRollback(
    service: GitService,
    relative: string,
    document: vscode.TextDocument,
    plan: (vcsText: string, text: string) => Array<TextModification | undefined> | undefined,
  ): Promise<void> {
    const apply = async () => {
      // The index lines are put back as the file's encoding has them: only from a version that decodes
      // without loss (a Latin-1 line read as UTF-8 would come back as replacement characters).
      const vcs = await readVersion(service, `:${relative}`, await fileEncoding(document.uri, document), `The staged version of ${relative}`);
      const refused = vcs.problem ?? (hasLoneCarriageReturn(vcs.text) ? `The staged version of ${relative} has a carriage return that does not end a line` : undefined);
      if (refused) {
        void vscode.window.showErrorMessage(`Nothing was rolled back: ${refused}.`);
        return;
      }
      const vcsText = vcs.text;
      // I3: the offsets are those of the text read here; the check of the file's bytes waits, and the
      // user may type meanwhile. Typed: the edit is worked out again from the text as it is then.
      for (let attempt = 1; ; attempt++) {
        const text = document.getText();
        const wasDirty = document.isDirty;
        const modifications = plan(vcsText, text);
        if (!modifications) {
          void vscode.window.showWarningMessage("Nothing was rolled back: the changed lines were changed meanwhile.");
          return;
        }
        const edits = modifications.filter((modification): modification is TextModification => !!modification);
        if (edits.length === 0) return;
        if (!wasDirty) {
          // The document is saved after the edit: only when saving it gives back the bytes the edit does not touch.
          try {
            await assertSavingKeepsBytes(document, "Nothing was rolled back");
          } catch (e) {
            void vscode.window.showErrorMessage(errorText(e));
            return;
          }
          if (document.getText() !== text || document.isDirty !== wasDirty) {
            if (attempt < 3) continue;
            void vscode.window.showWarningMessage("Nothing was rolled back: the changed lines were changed meanwhile.");
            return;
          }
        }
        const edit = new vscode.WorkspaceEdit();
        for (const modification of edits) {
          edit.replace(document.uri, new vscode.Range(document.positionAt(modification.start), document.positionAt(modification.end)), modification.newText);
        }
        if (!(await applyWorktreeEdit(service.workspaceRoot, edit))) return;
        if (!wasDirty) await saveWorktreeDocument(service.workspaceRoot, document);
        return;
      }
    };
    await writeFile(service.workspaceRoot, relative, "Rollback", apply);
  }

  /** GitStageLineStatusTracker.stageChanges: the range's document lines go to the index. */
  private async _stage(target: PeekTarget): Promise<void> {
    // The write waits its turn (an Update, a stash pop…): the range is found again then, in the index
    // and the document as they are (LineStatusTrackerBase.findBlock, as the rollback does); gone, nothing is staged.
    const picked = rangeIdentity(target.vcsText, target.document.getText(), target.ranges[target.index]);
    let gone = false;
    try {
      await writeFile(target.service.workspaceRoot, target.relative, "Staging Files", async () => {
        const vcs = await readVersion(target.service, `:${target.relative}`, target.encoding, `The staged version of ${target.relative}`);
        const textNow = target.document.getText();
        const range = findRange(vcs.text, textNow, picked);
        if (!range) {
          gone = true;
          return;
        }
        await this._writeIndexBytes(target.service, target.relative, vcs, stageRange(vcs.text, textNow, range, eolText(target.document)), [range]);
      });
      if (gone) void vscode.window.showWarningMessage("Nothing was staged: the changed lines were changed meanwhile.");
    } catch (e) {
      // GitBundle stage.add.error.title
      void notifyError("Failed to Stage Files", errorText(e));
    }
    this._host.onIndexChanged(target.service);
  }

  /** GitStageLineStatusTracker.unstageChanges: the staged part of the range gets the HEAD lines again. */
  private async _unstage(target: PeekTarget): Promise<void> {
    const picked = rangeIdentity(target.vcsText, target.document.getText(), target.ranges[target.index]);
    let gone = false;
    let nothingStaged = false;
    try {
      await writeFile(target.service.workspaceRoot, target.relative, "Unstaging Files", async () => {
        // Read in its turn (see _stage): HEAD, the index and the range found again in them.
        const head = await readVersion(target.service, `HEAD:${target.relative}`, target.encoding, `HEAD's version of ${target.relative}`);
        const vcs = await readVersion(target.service, `:${target.relative}`, target.encoding, `The staged version of ${target.relative}`);
        const textNow = target.document.getText();
        const ranges = compareLineStatus(vcs.text, textNow);
        const range = findRange(vcs.text, textNow, picked, ranges);
        if (!range) {
          gone = true;
          return;
        }
        const blocks = stagedBlocksOfRange(compareStaged(head.text, vcs.text), ranges, ranges.indexOf(range));
        // IntelliJ shows "Unstage" only for ranges with staged changes.
        if (blocks.length === 0) {
          nothingStaged = true;
          return;
        }
        if (head.problem) throw new LosslessContentError(head.problem);
        // The staged blocks get HEAD's lines back: HEAD's bytes for them, the index's for everything else.
        const edits = blocks.map((block) => ({ vcsLine1: block.line1, vcsLine2: block.line2, line1: block.headLine1, line2: block.headLine2 }));
        await this._writeIndexBytes(target.service, target.relative, vcs, unstageBlocks(head.text, vcs.text, blocks), edits, head.decoded);
      });
      if (gone) void vscode.window.showWarningMessage("Nothing was unstaged: the changed lines were changed meanwhile.");
      if (nothingStaged) vscode.window.setStatusBarMessage("No staged changes in this range", 3000);
    } catch (e) {
      // GitBundle stage.reset.error.title
      void notifyError("Failed to Unstage Files", errorText(e));
    }
    this._host.onIndexChanged(target.service);
  }

  /** StageShowDiffAction: "Diff for Range" between the Staged and Local fragments. */
  private async _showDiff(target: PeekTarget): Promise<void> {
    const fragments = rangeFragments(target.vcsText, target.document.getText(), target.ranges[target.index]);
    const name = path.posix.basename(target.relative);
    await executeDiff(MergeCompareContentProvider.uri(fragments.vcs, name, "Staged"),
      MergeCompareContentProvider.uri(fragments.current, name, "Local"),
      `Diff for Range: ${name} (Staged ↔ Local)`,
    );
  }

  /** CopyLineStatusRangeAction: the index lines of the range. */
  private async _copy(target: PeekTarget): Promise<void> {
    const content = vcsContent(target.vcsText, target.ranges[target.index]);
    if (content !== undefined) await vscode.env.clipboard.writeText(content);
  }
}

/** DiffUtil.getSelectedLines: the selected lines, the caret line of an empty selection, and the line after a selection ending the text. */
export function selectedLines(editor: vscode.TextEditor): Set<number> {
  const document = editor.document;
  const text = document.getText();
  const lineCount = new TextLines(text).count;
  const selected = new Set<number>();
  for (const selection of editor.selections) {
    if (selection.isEmpty) {
      selected.add(selection.active.line);
    } else {
      for (let line = selection.start.line; line <= selection.end.line; line++) selected.add(line);
    }
    if (document.offsetAt(selection.end) === text.length) selected.add(lineCount);
  }
  return selected;
}

type StageDiffKind = "stagedLocal" | "headStaged";

interface StageDiffAction {
  command: string;
  kind: StageDiffKind;
  /** The focused side the action is shown on ("any": HEAD is read-only, so both). */
  side: "left" | "right" | "any";
  /** The side that changes. */
  target: "left" | "right";
  op: "replace" | "append";
}

/**
 * The editor popup actions of GitStageDiffUtil's diffs (SimpleDiffViewer.createEditorPopupActions):
 * Staged ↔ Local — Local side "Stage ⌃⌘←" (VCS_DIFF_ACCEPT_RIGHT_ACTION_TEXT) and "Append to the
 * Left", Staged side "Revert ⌃⌘→" (VCS_DIFF_ACCEPT_LEFT_ACTION_TEXT) and "Append to the Right";
 * HEAD ↔ Staged — "Unstage ⌃⌘→" and "Append" on both sides.
 */
export const STAGE_DIFF_ACTIONS: readonly StageDiffAction[] = [
  { command: "intellijGit.diff.stageSelected", kind: "stagedLocal", side: "right", target: "left", op: "replace" },
  { command: "intellijGit.diff.appendToStaged", kind: "stagedLocal", side: "right", target: "left", op: "append" },
  { command: "intellijGit.diff.revertSelected", kind: "stagedLocal", side: "left", target: "right", op: "replace" },
  { command: "intellijGit.diff.appendToLocal", kind: "stagedLocal", side: "left", target: "right", op: "append" },
  { command: "intellijGit.diff.unstageSelected", kind: "headStaged", side: "any", target: "right", op: "replace" },
  { command: "intellijGit.diff.appendHeadToStaged", kind: "headStaged", side: "any", target: "right", op: "append" },
];

/**
 * The staging diffs of GitStageDiffUtil by their sides: Staged ↔ Local (an unstaged file) and
 * HEAD ↔ Staged (a staged file).
 */
export function stageDiffKind(original: vscode.Uri, modified: vscode.Uri): StageDiffKind | undefined {
  if (original.scheme !== GitFileContentProvider.scheme) return undefined;
  const ref = (uri: vscode.Uri) => new URLSearchParams(uri.query).get("ref");
  if (ref(original) === "__index__" && modified.scheme === "file") return "stagedLocal";
  if ((ref(original) === "HEAD" || ref(original) === "__empty__") && modified.scheme === GitFileContentProvider.scheme && ref(modified) === "__index__") return "headStaged";
  return undefined;
}

/** A version of the file in Git: its blob id ("absent": none) and its text (fileEncoding.versionText). */
interface GitVersion {
  oid: string;
  text: string;
  decoded?: DecodedContent;
  problem?: string;
}

/** `spec` (`:path`, `HEAD:path`) decoded with the file's encoding; none is the empty version. */
async function readVersion(service: GitService, spec: string, encoding: string | undefined, what: string): Promise<GitVersion> {
  const blob = await service.getBlob(spec);
  if (!blob) return { oid: "absent", text: "" };
  return { oid: blob.oid, ...(await versionText(blob.bytes, encoding, what)) };
}

interface PeekTarget {
  service: GitService;
  document: vscode.TextDocument;
  relative: string;
  /** The index version of the file (its text is `vcsText`). */
  vcsText: string;
  vcs: GitVersion;
  /** The file's encoding (fileEncoding). */
  encoding?: string;
  originalUri: vscode.Uri;
  /** All changes of the peek, and the one it shows. */
  ranges: LineStatusRange[];
  index: number;
}

function sameLines(document: vscode.TextDocument, text: string): boolean {
  const lines = new TextLines(text);
  if (lines.count !== document.lineCount) return false;
  for (let line = 0; line < lines.count; line++) {
    if (document.lineAt(line).text !== lines.line(line)) return false;
  }
  return true;
}

/** A changed range as the user saw it: its index lines (place and text) and its document lines. */
interface RangeIdentity {
  vcsLine1: number;
  vcsLine2: number;
  vcs: string;
  current: string;
}

function rangeIdentity(vcsText: string, text: string, range: LineStatusRange): RangeIdentity {
  const vcs = new TextLines(vcsText.replace(/\r\n/g, "\n"));
  const local = new TextLines(text.replace(/\r\n/g, "\n"));
  return {
    vcsLine1: range.vcsLine1,
    vcsLine2: range.vcsLine2,
    vcs: vcs.lines(range.vcsLine1, range.vcsLine2).join("\n"),
    current: local.lines(range.line1, range.line2).join("\n"),
  };
}

/**
 * The rollback of the ranges `picked` in the texts of now: each found again by its identity (the
 * document lines may have moved — lines added or removed above it); undefined when one is not
 * there any more (its lines or the index changed): then nothing is rolled back.
 */
/** The range of the texts of now that is `identity` (same index lines and text, same document text), if one is. */
function findRange(vcsText: string, text: string, identity: RangeIdentity, ranges = compareLineStatus(vcsText, text)): LineStatusRange | undefined {
  return ranges.find((candidate) => {
    if (candidate.vcsLine1 !== identity.vcsLine1 || candidate.vcsLine2 !== identity.vcsLine2) return false;
    const now = rangeIdentity(vcsText, text, candidate);
    return now.vcs === identity.vcs && now.current === identity.current;
  });
}

function rollbackOf(vcsText: string, text: string, picked: readonly RangeIdentity[]): Array<TextModification | undefined> | undefined {
  const found: LineStatusRange[] = [];
  for (const identity of picked) {
    const range = findRange(vcsText, text, identity);
    if (!range) return undefined;
    found.push(range);
  }
  // Offsets in `text`: the edits of one WorkspaceEdit all refer to the document before it.
  return found.map((range) => rollbackModification(text, vcsText, range));
}
