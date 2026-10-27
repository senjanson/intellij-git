/**
 * IntelliJ Git → Resolve Conflicts: the Conflicts dialog in the iterative
 * flow (MultipleFileMergeDialog) and the Merge Revisions window
 * (MergeThreesideViewer), both as editor webview panels.
 */
import * as crypto from "crypto";
import * as path from "path";
import * as vscode from "vscode";
import { applyWorktreeEdit, saveWorktreeDocument } from "./worktreeEdits";
import { IndexChangedError, literalPathspecs, type GitService } from "../git/GitService";
import type { MergeSideDetails } from "../types";
import { resolveGitDir } from "../git/GitPaths";
import { resolveFixedGitService } from "../git/GitServiceManager";
import {
  IterativeMergeSession,
  decodeMergeContents,
  type MergeFileContents,
  type MergeSessionBackend,
} from "../merge/IterativeMergeSession";
import { SIDE_LEFT, SIDE_RIGHT, type MergeModelSnapshot } from "../merge/MergeModel";
import type {
  CompareContentsMode,
  ConfirmRequest,
  ConflictsDialogFile,
  ConflictsDialogState,
  MergeExtensionMessage,
  MergeResultKind,
  MergeViewerInit,
  MergeViewerSettings,
  MergeWebviewMessage,
} from "../merge/protocol";
import { getNonce } from "../utils/nonce";
import { executeDiff, isBinaryText } from "./GitFileContentProvider";
import { hasFileWrites, lastFileWrite, recordFileWrite, trackFileWrite, whenFileWritesDone, writeFile } from "../git/fileWrites";
import {
  captureRepositoryLocks,
  holdsRepositoryLock,
  repositoryLockHolder,
  runWithRepositoryLocks,
  withRepositoryLock,
  withRepositoryLockUnlessCancelled,
  type RepositoryLockHolding,
} from "../git/repositoryLock";
import { displayTime, draftStorage, draftWritten, keepDraft, offerDrafts, pruneDrafts, readDrafts, removeDraft, saveDraft } from "./compareDrafts";
import { checkedEncoding, hasMixedLineSeparators } from "../git/contentFidelity";
import { assertFileRoundTrips } from "./fileEncoding";

const SETTINGS_KEY = "intellijGit.mergeViewerSettings";
const GROUP_KEY = "intellijGit.conflictsGroupByDirectory";

/** VcsBundle / DiffBundle choice formats used by the dialogs. */
const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

function mergeHtml(webview: vscode.Webview, extensionUri: vscode.Uri, title: string, mode: "conflicts" | "viewer"): string {
  const nonce = getNonce();
  const asset = (...segments: string[]) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "dist", "webview", ...segments));
  const escapedTitle = title.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none';
    img-src ${webview.cspSource} data:;
    style-src ${webview.cspSource} 'unsafe-inline';
    font-src ${webview.cspSource};
    script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link href="${asset("codicons", "codicon.css")}" rel="stylesheet">
  <link href="${asset("merge", "index.css")}" rel="stylesheet">
  <title>${escapedTitle}</title>
</head>
<body class="ig-merge ig-merge-${mode}">
  <div id="root"></div>
  <script nonce="${nonce}">window.__IG_MERGE_MODE__ = ${JSON.stringify(mode)};</script>
  <script nonce="${nonce}" src="${asset("merge", "index.js")}"></script>
</body>
</html>`;
}

/**
 * The GitService side of a merge session, pinned to one repository. Results
 * are written only while the file is still in the conflict they were made
 * for (an abort, a new operation or an outside resolution invalidates them).
 */
function sessionBackend(service: GitService): MergeSessionBackend {
  // Checked and written under Git's index lock (GitService), so nothing changes in between.
  const stamps = new Map<string, string>();
  return {
    async loadContents(filePath) {
      // Read after the operations already queued on the repository (a Commit view Rollback, an
      // Update): the conflict shown is the one they leave. The stamp still guards every write.
      const revisions = await withRepositoryLock(service.workspaceRoot, `Reading ${path.basename(filePath)}`, () => service.loadMergeRevisions(filePath));
      stamps.set(filePath, revisions.stamp);
      return decodeMergeContents(filePath, revisions, revisions.conflictType);
    },
    // Writes of the file (fileWrites): under the repository's lock, in turn with the file's other
    // writers (a HEAD | Staged | Local window, the editor's Stage).
    async acceptSide(paths, side) {
      for (const filePath of paths) {
        await writeFile(service.workspaceRoot, filePath, "Resolve Conflicts", () => (side === SIDE_LEFT
          ? service.acceptYours(filePath, stamps.get(filePath))
          : service.acceptTheirs(filePath, stamps.get(filePath))));
      }
    },
    async writeResolved(filePath, content) {
      await writeFile(service.workspaceRoot, filePath, "Resolve Conflicts", () => service.markConflictResolvedWithContent(filePath, content, stamps.get(filePath)));
    },
  };
}

function viewerSettings(context: vscode.ExtensionContext): MergeViewerSettings {
  return context.globalState.get<MergeViewerSettings>(SETTINGS_KEY) ?? {
    ignorePolicy: "DEFAULT",
    highlightWords: true,
    syncScroll: true,
    autoApplyNonConflicted: false,
  };
}

function newSession(context: vscode.ExtensionContext, service: GitService, files: string[]): IterativeMergeSession {
  return new IterativeMergeSession(files, sessionBackend(service), () => viewerSettings(context).ignorePolicy);
}

const errorText = (error: any): string => error?.message ?? String(error);

/** In-memory documents for "Compare Contents" diffs of the merge window, released when closed. */
export class MergeCompareContentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  static readonly scheme = "intellij-git-merge";
  private static readonly _contents = new Map<string, string>();
  private static _next = 0;
  private readonly _closeListener = vscode.workspace.onDidCloseTextDocument((document) => {
    if (document.uri.scheme === MergeCompareContentProvider.scheme) MergeCompareContentProvider._contents.delete(document.uri.query);
  });

  static uri(content: string, fileName: string, label: string): vscode.Uri {
    const key = String(++MergeCompareContentProvider._next);
    MergeCompareContentProvider._contents.set(key, content);
    return vscode.Uri.from({ scheme: MergeCompareContentProvider.scheme, path: `/${label}/${fileName}`, query: key });
  }

  /** Documents kept in memory (for tests). */
  static get size(): number {
    return MergeCompareContentProvider._contents.size;
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return MergeCompareContentProvider._contents.get(uri.query) ?? "";
  }

  dispose(): void {
    this._closeListener.dispose();
    MergeCompareContentProvider._contents.clear();
  }
}

// ── Merge Revisions window ──

interface MergeWindowRequest {
  service: GitService;
  contents: MergeFileContents;
  snapshot: MergeModelSnapshot | null;
  iterative: boolean;
  /** The Conflicts dialog the window belongs to; closing the dialog closes it. */
  owner?: object;
  /** Live model updates (kept when the tab is closed without a button). */
  onState?: (snapshot: MergeModelSnapshot) => void;
  /**
   * Applies the outcome of a window the user saw (a CANCEL also marks the file
   * reviewed), while the window is still open: a failure keeps it open for
   * another try. Never called for a request that was not shown.
   */
  onFinish: (outcome: MergeWindowOutcome) => Promise<void>;
  /** The requester went away (checked before the window opens). */
  isCancelled?: () => boolean;
}

/**
 * Why a merge window request ended:
 * - `applied`: a button's result (Apply, Accept Left / Right, Save and Close, Cancel) was applied;
 * - `closed`: the tab was closed (after "Cancel Merge" when the result had unsaved changes);
 * - `owner-closed`: the Conflicts dialog it belongs to closed (its models keep the last state);
 * - `busy`: another merge window is in progress (one at a time, as IntelliJ's window is modal).
 */
export type MergeWindowEnd = "applied" | "closed" | "owner-closed" | "busy";

interface MergeWindowOutcome {
  result: MergeResultKind;
  snapshot: MergeModelSnapshot | null;
  reason?: MergeWindowEnd;
}

/** One webview panel showing the request's file; a request gets a new one when its window comes back. */
interface MergeWindowView {
  panel: vscode.WebviewPanel;
  init: MergeViewerInit;
  disposables: vscode.Disposable[];
}

/**
 * DiffManager.showMerge for one file. A request owns the merge window from
 * the moment it is made until it ends, and only one request exists at a time
 * (IntelliJ's merge window is modal): another file is not opened over it.
 *
 * Lifecycle: loading → shown ⇄ saving → ended. The tab closed while shown
 * asks "Cancel Merge" when the result has unsaved changes ("Continue Merge"
 * shows the window again); closed while saving, the window comes back when
 * the save fails. A request never ends with a result the user did not apply
 * or discard: it ends only through {@link _end}.
 */
export class MergeViewerPanel {
  private static readonly _viewType = "intellijGit.mergeRevisions";
  /** The request in progress (loading, shown, asking or saving). */
  private static _active: MergeViewerPanel | undefined;
  private static readonly _activeListeners = new Set<() => void>();
  private static _nextSession = 0;

  private _state: "loading" | "shown" | "confirming" | "saving" | "ended" = "loading";
  private _view: MergeWindowView | undefined;
  private _titles: [string, string, string] = ["Your version", "Result", "Changes from server"];
  private _details: [MergeSideDetails | undefined, MergeSideDetails | undefined] = [undefined, undefined];
  /**
   * "Show Details" (MergeConflictMultipleCommitInfoDialog / ChangeListViewerDialog): set by the Git
   * Log, which shows the side's commits filtered by the conflicted file, or the side's commit.
   */
  static showSideDetails?: (service: GitService, details: MergeSideDetails, filePath: string) => Promise<void>;
  private _lastSnapshot: MergeModelSnapshot | null;
  /** The dialog closed while the request was loading or saving: it ends instead of showing again. */
  private _ownerClosed = false;
  /** The webview got the file: the user saw it, so the request's end is an outcome (onFinish). */
  private _displayed = false;
  private _resolve!: (outcome: MergeWindowOutcome) => void;
  private readonly _done = new Promise<MergeWindowOutcome>((resolve) => (this._resolve = resolve));
  /**
   * The repository locks held by the operation that opened the window (through its Conflicts
   * dialog): the window's writes are part of it and do not wait for it (repositoryLock).
   */
  private readonly _locks: readonly RepositoryLockHolding[] = captureRepositoryLocks();

  static async show(context: vscode.ExtensionContext, request: MergeWindowRequest): Promise<MergeWindowOutcome> {
    if (MergeViewerPanel.refuseIfBusy()) return MergeViewerPanel._refuse(request, "busy");
    if (request.isCancelled?.()) return MergeViewerPanel._refuse(request, "owner-closed");
    // Taken before anything is awaited: a second request made meanwhile is refused.
    const window = new MergeViewerPanel(context, request);
    MergeViewerPanel._active = window;
    MergeViewerPanel._fireActiveChanged();
    return window._start();
  }

  /** The file of the merge window in progress (MergeConflictResolveUtil.hasActiveMergeWindow). */
  static activeFile(): { workspaceRoot: string; path: string } | undefined {
    const active = MergeViewerPanel._active;
    return active && { workspaceRoot: active._request.service.workspaceRoot, path: active._request.contents.path };
  }

  static onDidChangeActive(listener: () => void): vscode.Disposable {
    MergeViewerPanel._activeListeners.add(listener);
    return { dispose: () => MergeViewerPanel._activeListeners.delete(listener) } as vscode.Disposable;
  }

  private static _fireActiveChanged(): void {
    for (const listener of MergeViewerPanel._activeListeners) listener();
  }

  /**
   * The merge window is taken (one at a time): shows the window in progress,
   * says so, and returns true. Callers check it before doing anything else.
   */
  static refuseIfBusy(): boolean {
    const active = MergeViewerPanel._active;
    if (!active) return false;
    active._view?.panel.reveal(vscode.ViewColumn.Active);
    void vscode.window.showInformationMessage(
      active._state === "saving" && !active._view
        ? `The merge result of ${active._request.contents.path} is still being saved.`
        : `Merge Revisions for ${active._request.contents.path} is open. Finish or cancel that merge first.`,
    );
    return true;
  }

  /** The Conflicts dialog closed: its merge window closes too (CANCEL keeps the result in the dialog's models). */
  static closeOwnedBy(owner: object): void {
    const active = MergeViewerPanel._active;
    if (!active || active._request.owner !== owner) return;
    active._ownerClosed = true;
    if (active._state === "shown") void active._end("owner-closed", { result: "CANCEL", snapshot: active._lastSnapshot });
    else if (active._state === "saving") active._closeView();
    // loading: ends when loading is done; saving: ends when the save is done.
  }

  /**
   * A request that does not get the window ends as CANCEL without an outcome:
   * nothing was shown, so nothing changes (the file is not marked reviewed).
   */
  private static async _refuse(request: MergeWindowRequest, reason: MergeWindowEnd): Promise<MergeWindowOutcome> {
    return { result: "CANCEL", snapshot: request.snapshot, reason };
  }

  private constructor(private readonly _context: vscode.ExtensionContext, private readonly _request: MergeWindowRequest) {
    this._lastSnapshot = _request.snapshot;
  }

  private async _start(): Promise<MergeWindowOutcome> {
    const titles = await this._request.service.getMergeConflictContext().catch(() => null);
    if (titles) this._titles = [titles.yoursTitle, "Result", titles.theirsTitle];
    this._details = [titles?.yoursDetails, titles?.theirsDetails];
    if (this._ownerClosed || this._request.isCancelled?.()) {
      void this._end("owner-closed", { result: "CANCEL", snapshot: this._lastSnapshot });
    } else {
      this._showView();
    }
    return this._done;
  }

  /** A new panel with the request's latest result: one panel shows one file, from its first message to its close. */
  private _showView(): void {
    const { contents, iterative } = this._request;
    const panel = vscode.window.createWebviewPanel(MergeViewerPanel._viewType, `Merge Revisions for ${path.basename(contents.path)}`, vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(this._context.extensionUri, "dist")],
    });
    panel.iconPath = new vscode.ThemeIcon("git-merge");
    const view: MergeWindowView = {
      panel,
      disposables: [],
      init: {
        sessionId: ++MergeViewerPanel._nextSession,
        path: contents.path,
        windowTitle: `Merge Revisions for ${contents.path}`,
        titles: this._titles,
        details: [!!this._details[0] && !!MergeViewerPanel.showSideDetails, !!this._details[1] && !!MergeViewerPanel.showSideDetails],
        texts: contents.texts,
        conflictType: contents.conflictType,
        snapshot: this._lastSnapshot,
        iterative,
        settings: viewerSettings(this._context),
      },
    };
    panel.webview.onDidReceiveMessage((message: MergeWebviewMessage) => runWithRepositoryLocks(this._locks, () => this._onMessage(view, message)), null, view.disposables);
    panel.onDidDispose(() => runWithRepositoryLocks(this._locks, () => this._onViewDisposed(view)), null, view.disposables);
    panel.webview.html = mergeHtml(panel.webview, this._context.extensionUri, "Merge Revisions", "viewer");
    this._view = view;
    this._state = "shown";
  }

  /** Closes the panel without treating it as the user's close. */
  private _closeView(): void {
    const view = this._view;
    this._view = undefined;
    if (!view) return;
    view.disposables.forEach((disposable) => disposable.dispose());
    view.panel.dispose();
  }

  private async _onMessage(view: MergeWindowView, message: MergeWebviewMessage): Promise<void> {
    if (view !== this._view) return;
    switch (message.type) {
      case "ready":
        this._displayed = true;
        void view.panel.webview.postMessage({ type: "viewer-init", init: view.init } satisfies MergeExtensionMessage);
        break;
      case "viewer-state":
        if (message.sessionId !== view.init.sessionId || this._state !== "shown") break;
        this._lastSnapshot = message.snapshot;
        this._request.onState?.(message.snapshot);
        break;
      case "viewer-finish":
        if (message.sessionId !== view.init.sessionId || this._state !== "shown") break;
        await this._apply({ result: message.result, snapshot: message.snapshot ?? this._lastSnapshot });
        break;
      case "viewer-settings":
        await this._context.globalState.update(SETTINGS_KEY, message.settings);
        break;
      case "viewer-compare":
        await this._compare(view, message.mode, message.result);
        break;
      case "viewer-show-details": {
        const details = this._details[message.side === 0 ? 0 : 1];
        if (details) await MergeViewerPanel.showSideDetails?.(this._request.service, details, this._request.contents.path);
        break;
      }
    }
  }

  /** A button's result: applied while the window stays open, and the window stays when that fails. */
  private async _apply(outcome: MergeWindowOutcome): Promise<void> {
    // The webview froze the result when it sent it: this is the final state.
    this._lastSnapshot = outcome.snapshot;
    this._state = "saving";
    try {
      await this._request.onFinish(outcome);
    } catch (error) {
      void vscode.window.showErrorMessage(`Error saving merged data: ${errorText(error)}`);
      if (this._ownerClosed) {
        // The dialog went away: its models keep the result (CANCEL).
        await this._end("owner-closed", { result: "CANCEL", snapshot: this._lastSnapshot });
      } else if (this._view) {
        this._state = "shown";
        void this._view.panel.webview.postMessage({ type: "viewer-finish-failed", sessionId: this._view.init.sessionId } satisfies MergeExtensionMessage);
      } else {
        // The tab was closed while saving: the window comes back with the result.
        this._showView();
      }
      return;
    }
    await this._end("applied", outcome, true);
  }

  /** The tab's own close: CANCEL, after "Cancel Merge" when a standalone result has unsaved changes. */
  private _onViewDisposed(view: MergeWindowView): void {
    if (view !== this._view) return;
    this._view = undefined;
    view.disposables.forEach((disposable) => disposable.dispose());
    if (this._state === "saving") return; // the save decides (see _apply)
    if (this._state !== "shown") return;
    if (this._request.iterative || !this._lastSnapshot?.contentModified) {
      void this._end("closed", { result: "CANCEL", snapshot: this._lastSnapshot });
      return;
    }
    void this._confirmClose();
  }

  /** MergeUtil.showExitWithoutApplyingChangesDialog for the closed tab: discard, or show the window again. */
  private async _confirmClose(): Promise<void> {
    this._state = "confirming";
    const discard: vscode.MessageItem = { title: "Discard Changes and Cancel Merge" };
    const choice = await vscode.window.showWarningMessage(
      "Cancel Merge",
      { modal: true, detail: "There are unsaved changes in the result file. Discard changes and cancel merge anyway?" },
      discard,
      { title: "Continue Merge", isCloseAffordance: true },
    );
    if (choice === discard) await this._end("closed", { result: "CANCEL", snapshot: this._lastSnapshot });
    else this._showView();
  }

  /**
   * The only way a request ends. The window is free again before the
   * requester hears about it, so it can open the next file right away.
   */
  private async _end(reason: MergeWindowEnd, outcome: MergeWindowOutcome, applied = false): Promise<void> {
    if (this._state === "ended") return;
    this._state = "ended";
    if (MergeViewerPanel._active === this) {
      MergeViewerPanel._active = undefined;
      MergeViewerPanel._fireActiveChanged();
    }
    this._closeView();
    // A window never shown (closed before its webview loaded, or its dialog closed while loading) has no outcome.
    if (!applied && this._displayed) {
      await this._request.onFinish(outcome).catch((error) => void vscode.window.showErrorMessage(`Error saving merged data: ${errorText(error)}`));
    }
    this._resolve({ ...outcome, reason });
  }

  /** TextShowPartialDiffAction / ShowDiffWithBaseAction. */
  private async _compare(view: MergeWindowView, mode: CompareContentsMode, result: string): Promise<void> {
    if (!view.init.texts) return;
    const [left, base, right] = view.init.texts;
    const [leftTitle, , rightTitle] = view.init.titles;
    const fileName = path.basename(view.init.path);
    const sides: Record<CompareContentsMode, () => [[string, string], [string, string]]> = {
      LEFT_MIDDLE: () => [[left, leftTitle], [result, "Result"]],
      RIGHT_MIDDLE: () => [[result, "Result"], [right, rightTitle]],
      LEFT_RIGHT: () => [[left, leftTitle], [right, rightTitle]],
      BASE_LEFT: () => [[base, "Base version"], [left, leftTitle]],
      BASE_RESULT: () => [[base, "Base version"], [result, "Result"]],
      BASE_RIGHT: () => [[base, "Base version"], [right, rightTitle]],
    };
    const [[contentA, labelA], [contentB, labelB]] = sides[mode]();
    const a = MergeCompareContentProvider.uri(contentA, fileName, labelA);
    const b = MergeCompareContentProvider.uri(contentB, fileName, labelB);
    await executeDiff(a, b, `${labelA} ↔ ${labelB}`, { viewColumn: vscode.ViewColumn.Beside });
  }
}

/**
 * GitChangesViewNodeAction.handleDoubleClick → GitConflictsUtil.showMergeWindow:
 * a single conflicted file in the merge window, outside the dialog.
 */
export async function showMergeWindowForFile(context: vscode.ExtensionContext, service: GitService, filePath: string): Promise<void> {
  service = resolveFixedGitService(service);
  if (MergeViewerPanel.refuseIfBusy()) return;
  const session = newSession(context, service, [filePath]);
  try {
    await session.prepareModel(filePath);
    const contents = session.getContents(filePath);
    if (!contents) return;
    await MergeViewerPanel.show(context, {
      service,
      contents,
      snapshot: session.getModel(filePath)?.snapshot() ?? null,
      iterative: false,
      onFinish: (outcome) => session.onMergeWindowFinished(filePath, outcome.result, outcome.snapshot, false),
    });
  } catch (error: any) {
    void vscode.window.showErrorMessage(`Cannot Show Merge Dialog: ${error?.message ?? error}`);
  } finally {
    session.dispose();
  }
}

// ── Compare HEAD, Staged and Local Versions ──

/** MemoryDiskConflictResolver.askReloadFromDisk (UIBundle file.cache.conflict.*): OK, Cancel, and Show Difference. */
const LOAD_FILE_SYSTEM_CHANGES = "Load File System Changes";
const KEEP_MEMORY_CHANGES = "Keep Memory Changes";
const SHOW_DIFFERENCE = "Show Difference";

/**
 * A version of a side as read: its text, and what identifies it for the check before a write —
 * like GitIndexVirtualFile.data's hash and a file's stamp, any change of the bytes is a change:
 * "absent"; "blob:<oid>" (the index entry); "file:<sha1 of the bytes>" (the saved file);
 * "doc:<sha1 of the text>" (the file's document with unsaved changes: they are the local version).
 */
interface SideVersion {
  text: string;
  id: string;
  /** Where it is: the conflict dialog and Show Difference say so. */
  where: "index" | "file" | "editor" | "absent";
  /** The bytes as stored (the index): compared with what would be written. */
  bytes?: Uint8Array;
  /** Its encoding (VS Code's name: TextDocument.encoding), when known. */
  encoding?: string;
  /** Decoded with substitutions (its bytes do not round-trip): what the window shows cannot be written back. */
  lossy?: boolean;
  binary?: boolean;
}

/**
 * GitStageCompareThreeVersionsAction / compareThreeVersions: HEAD | Staged |
 * Local of one file in the three-pane window. The left title is the short HEAD hash
 * (getPresentableRevision), the others stage.content.staged / stage.content.local.
 *
 * DiffManager.showDiff with a request producer: the window opens at once and shows "Loading..."
 * (CacheDiffRequestProcessor → LoadingDiffRequest) while its versions are read — here after the
 * writes of the file asked for before (a closed window's retry, another window's edit, the editor's
 * Stage) and after the operations already queued on the repository (a Commit view Rollback, an
 * Update): it reads what they leave. The wait is shown in the window, which can be cancelled
 * (Cancel, Esc, or closing the tab): the wait is given up, the writes waited for go on.
 *
 * The action is enabled only when the HEAD, staged and local versions all exist
 * (GitStageCompareThreeVersionsAction.update, GitFileStatus.has); a version that cannot be read
 * shows the error in the window, as ErrorDiffRequest does — for a file with unmerged index entries
 * the staged content (stage 0) cannot be got (GitIndexUtil.listStaged keeps stage 0 only).
 */
export async function showThreeVersionsDiff(context: vscode.ExtensionContext, service: GitService, filePath: string, localUri: vscode.Uri): Promise<void> {
  service = resolveFixedGitService(service);
  const root = service.workspaceRoot;
  const name = path.basename(filePath);
  const storage = draftStorage(context);
  const sessionId = ++threeVersionsSession;
  /** How dialogs, notifications and drafts name this window. */
  const windowName = `HEAD | Staged | Local window #${sessionId} (opened ${displayTime(new Date())})`;
  const panel = vscode.window.createWebviewPanel("intellijGit.compareThreeVersions", name, vscode.ViewColumn.Active, {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, "dist")],
  });
  panel.iconPath = new vscode.ThemeIcon("diff");
  panel.webview.html = mergeHtml(panel.webview, context.extensionUri, filePath, "viewer");
  let ready = false;
  let disposed = false;
  let init: MergeViewerInit | undefined;
  /** What the window shows until its versions are read: the wait, or why they cannot be shown. */
  let placeholder: MergeExtensionMessage | undefined;
  /** The loaded window: its messages and its closing (until then there is nothing to write). */
  let session: { onMessage(message: MergeWebviewMessage): Promise<void>; onDispose(): void } | undefined;
  let markDisposed!: () => void;
  const whenDisposed = new Promise<undefined>((resolve) => (markDisposed = () => resolve(undefined)));
  const post = (message: MergeExtensionMessage) => {
    if (disposed) return;
    try {
      void Promise.resolve(panel.webview.postMessage(message)).catch(() => undefined);
    } catch {
      // the window is going away
    }
  };
  panel.onDidDispose(() => {
    disposed = true;
    markDisposed();
    session?.onDispose();
  });
  panel.webview.onDidReceiveMessage(async (message: MergeWebviewMessage) => {
    if (message.type === "ready") {
      ready = true;
      if (init) post({ type: "viewer-init", init });
      else if (placeholder) post(placeholder);
    } else if (message.type === "viewer-cancel") {
      if (!init && message.sessionId === sessionId) panel.dispose();
    } else await session?.onMessage(message);
  });
  const showPlaceholder = (message: MergeExtensionMessage) => {
    placeholder = message;
    if (ready) post(message);
  };
  const showLoading = (detail: string) => showPlaceholder({ type: "viewer-loading", sessionId, message: "Loading...", detail });
  /** ErrorDiffRequest: the window says why it cannot show the versions. */
  const showError = (message: string, detail = "") => showPlaceholder({ type: "viewer-error", sessionId, message, detail });
  /** VcsBundle local.changes.freeze.message for the operation holding the repository, if another one does. */
  const frozenBy = () => {
    const holder = holdsRepositoryLock(root) ? undefined : repositoryLockHolder(root);
    return holder ? ` Local changes are not available until ${holder} is finished.` : "";
  };

  // ── Reading the versions ──
  const openDocument = () => vscode.workspace.textDocuments.find((document) => document.uri.toString() === localUri.toString());
  /** The encoding of the file's document (VS Code 1.100+), which also decodes the index and HEAD versions. */
  const documentEncoding = () => (openDocument() as { encoding?: string } | undefined)?.encoding;
  const readBlob = async (oid: string, encoding?: string): Promise<SideVersion> => blobVersion(oid, await service.gitBuffer(["cat-file", "blob", oid]), encoding);
  /** The version of a blob's bytes (read from Git, or the ones the window wrote as that blob). */
  const blobVersion = async (oid: string, bytes: Uint8Array, encoding?: string): Promise<SideVersion> => {
    // A byte order mark decides; the document's encoding otherwise (without the mark it does not have).
    const bom = bomEncoding(bytes);
    const picked = bom ?? (encoding === "utf8bom" ? "utf8" : encoding);
    const decoded = await decodeVersion(bytes, localUri, picked);
    const again = decoded.binary ? undefined : await encodeVersion(decoded.text, localUri, decoded.encoding ?? picked, !!bom);
    return {
      text: decoded.text,
      id: `blob:${oid}`,
      where: "index",
      bytes,
      encoding: decoded.encoding ?? picked,
      binary: decoded.binary,
      // Lines separated both ways: the window joins them with one separator when it writes.
      lossy: !again || !Buffer.from(again).equals(Buffer.from(bytes)) || hasMixedLineSeparators(decoded.text),
    };
  };
  /** The HEAD version (none on an unborn branch or for a file HEAD does not have). */
  const readHead = async (): Promise<SideVersion> => {
    const tree = await service.git(["ls-tree", "HEAD", "--", ...literalPathspecs([filePath])]).catch(() => "");
    const entry = /^\d{6} (\w+) ([0-9a-f]{40,64})\t/.exec(tree);
    if (!entry || entry[1] !== "blob") return { text: "", id: "absent", where: "absent" };
    return readBlob(entry[2], documentEncoding());
  };
  /**
   * The index entry (GitIndexUtil.listStaged: stage 0). "unmerged": the file has conflict stages and
   * no staged content; none: not in the index. A failure to read throws (it is not "none").
   */
  const readIndex = async (): Promise<SideVersion | "unmerged"> => {
    const listing = await service.git(["ls-files", "-s", "--", ...literalPathspecs([filePath])]);
    const entries = listing.split("\n").map((line) => /^\d{6} ([0-9a-f]{40,64}) (\d)\t/.exec(line)).filter((entry): entry is RegExpExecArray => !!entry);
    if (entries.some((entry) => entry[2] !== "0")) return "unmerged";
    if (entries.length === 0) return { text: "", id: "absent", where: "absent" };
    return readBlob(entries[0][1], documentEncoding());
  };
  /**
   * The local version: the document's text when it has unsaved changes (they are the local
   * version); else the file's bytes decoded as VS Code decodes them (an unmodified document follows
   * its file only a moment after a Git operation changed it). A file that does not exist is none; a
   * file that cannot be read throws.
   */
  const readLocal = async (document = openDocument()): Promise<SideVersion> => {
    if (document?.isDirty) {
      const text = document.getText();
      return { text, id: `doc:${sha1(text)}`, where: "editor" };
    }
    let bytes: Uint8Array;
    try {
      bytes = await vscode.workspace.fs.readFile(localUri);
    } catch (error) {
      if (isNotFound(error)) return { text: "", id: "absent", where: "absent" };
      throw error;
    }
    const id = `file:${sha1(bytes)}`;
    if (document && typeof encodingApi().decode !== "function") {
      // Older VS Code (no workspace.decode): the document decoded it; wait until it has followed the file.
      await documentFollowsFile(document, localUri);
      return { text: document.getText(), id, where: "file" };
    }
    const decoded = await decodeVersion(bytes, localUri, bomEncoding(bytes) ?? (document as { encoding?: string } | undefined)?.encoding);
    return { text: decoded.text, id, where: "file", binary: decoded.binary, encoding: decoded.encoding };
  };
  /** The file as saved (not the document's unsaved text): a draft of the local version goes only once its text is saved. */
  const readSavedLocal = async (): Promise<string> => {
    const document = openDocument();
    if (!document?.isDirty) return (await readLocal(document)).text;
    try {
      const bytes = await vscode.workspace.fs.readFile(localUri);
      return (await decodeVersion(bytes, localUri, bomEncoding(bytes) ?? documentEncoding())).text;
    } catch {
      return "";
    }
  };

  if (hasFileWrites(root, filePath)) {
    showLoading(`Waiting for ${name} to be saved…${frozenBy()}`);
    await Promise.race([whenFileWritesDone(root, filePath), whenDisposed]);
  }
  if (disposed) return;
  const queued = frozenBy();
  if (queued) showLoading(`Waiting for the operation in progress to finish…${queued}`);
  const readAll = async () => {
    const [head, staged, local, revision] = await Promise.all([
      readHead(),
      readIndex(),
      readLocal(),
      service.git(["rev-parse", "--verify", "-q", "HEAD"]).catch(() => ""),
    ]);
    // What the window's writes are checked against later (and who wrote the version last).
    return { head, staged, local, revision, written: [lastFileWrite(root, filePath, 1)?.sequence ?? 0, lastFileWrite(root, filePath, 2)?.sequence ?? 0] };
  };
  let versions: Awaited<ReturnType<typeof readAll>> | undefined;
  try {
    // Behind the operations already queued on the repository; not shown as a waiting operation
    // (the window shows it), and given up when the window is closed.
    versions = await Promise.race([
      withRepositoryLockUnlessCancelled(root, `Reading ${name} from Git index`, () => (disposed ? undefined : readAll()), whenDisposed),
      whenDisposed,
    ]);
  } catch (error) {
    showError(`Error: Cannot show diff`, errorText(error));
    return;
  }
  if (!versions || disposed) return;
  const { head, local, revision } = versions;
  // GitStageDiffUtil.stagedContentFile / localDiffContent: VcsException texts (GitBundle stage.diff.*.exception.message).
  if (versions.staged === "unmerged" || versions.staged.where === "absent") {
    showError(`Cannot get staged content: '${filePath}'`, versions.staged === "unmerged" ? "The file has unresolved conflicts: it has no staged version until they are resolved." : "The file is not in the index.");
    return;
  }
  const staged = versions.staged;
  if (local.where === "absent") {
    showError(`Cannot get local file: '${filePath}'`);
    return;
  }
  if (head.where === "absent") {
    showError("Cannot get content from this revision", `${filePath} is not in HEAD: Compare HEAD, Staged and Local Versions needs all three versions.`);
    return;
  }
  if ([head, staged, local].some((version) => version.binary || isBinaryText(version.text))) {
    // TwosideBinaryDiffViewer has no text panes either.
    panel.dispose();
    void vscode.window.showInformationMessage(`${filePath}: Files contents are different`);
    return;
  }
  // What windows could not save: offered again (removed when the version has it already); old drafts go.
  pruneDrafts(storage);
  /** Drafts of the file exist: only then does a successful write look for drafts with its text. */
  let fileHasDrafts = offerDrafts(storage, root, filePath, { 1: staged.text, 2: await readSavedLocal() }) > 0;
  if (disposed) return;
  // The staged (GitIndexVirtualFile) and local documents are editable. IntelliJ edits those documents
  // directly; here the window sends each edit (the whole text, with a version and what it was made
  // from) and the extension writes the latest text of each side, in order, and confirms the version
  // it saved (viewer-compare-saved). Changes made elsewhere (Stage in the Commit view, the editor, the
  // disk) come in, except into a side with an edit not saved yet (GitIndexFileSystemRefresher.reloadDocuments
  // skips unsaved documents). Such an edit is written only while the version still is what it was
  // made from (getApplyChangesHandler: a version changed since is a memory / disk conflict); else the
  // user is asked, as MemoryDiskConflictResolver asks: modal, Load File System Changes (OK) /
  // Keep Memory Changes (Cancel, Esc) / Show Difference.
  /** The text of each version as the window knows it (its line separators are what edits get). */
  const known: Record<1 | 2, string> = { 1: staged.text, 2: local.text };
  /** What identifies each version as the window knows it: a version read with another id changed. */
  const knownId: Record<1 | 2, string> = { 1: staged.id, 2: local.id };
  /**
   * What each side's text in the window is made from: `revision` = the outside version the window
   * took last (0: the one it opened with); `expected` = the id the version has as far as that text
   * goes — that outside version, then each of the window's own writes; `sequence` = the last
   * recorded write of the version it includes; `lossy` = the version was not decoded exactly.
   */
  const lineage: Record<1 | 2, { revision: number; expected: string; sequence: number; lossy?: boolean }> = {
    1: { revision: 0, expected: staged.id, sequence: versions.written[0], lossy: staged.lossy },
    2: { revision: 0, expected: local.id, sequence: versions.written[1] },
  };
  /** The encoding the staged version is written in, and whether with a byte order mark. */
  const stagedEncoding = staged.encoding;
  const stagedBom = !!staged.bytes && !!bomEncoding(staged.bytes);
  /** The outside versions offered to the window (viewer-compare-update) that it may still take. */
  const offered: Record<1 | 2, Map<number, { id: string; sequence: number; lossy?: boolean }>> = { 1: new Map(), 2: new Map() };
  let nextRevision = 0;
  /**
   * The latest edit of each side not saved yet: the window's to save until it is written (and, for
   * the local document, saved to disk). Only success clears it (or Load File System Changes); Finish
   * keeps the window open while any is left.
   */
  const pending: { 1?: PendingCompareEdit; 2?: PendingCompareEdit } = {};
  /** Failed edits to try again when the next write runs (Finish, or the tab closing): kept apart from new ones so a failure is reported once per attempt asked for. */
  const retry = new Set<PendingCompareEdit>();
  /** The window's draft of each side (a version it could not write), kept up to date until written or discarded. */
  const ownDrafts: { 1?: string; 2?: string } = {};
  const draftTimers: { 1?: NodeJS.Timeout; 2?: NodeJS.Timeout } = {};
  /**
   * The local document holds an edit the window applied that is not saved to disk yet (its save
   * failed, or the next edit could not be applied): the window still has to save it. Only a
   * successful save clears it.
   */
  let localUnsaved = false;
  /**
   * While the window's applied text is unsaved (localUnsaved): the id of the file's version it was
   * made from, still on disk. The editor may drop the unsaved text and show the file again (VS Code
   * reverts the document, e.g. when the file stops being read-only): finding that version is not a
   * change made by someone else — the window's next text was made from it too.
   */
  let localSavedBase: string | undefined;
  /**
   * Writes, conflicts, and reads of outside changes, one after another. Each write of a side is one
   * of the file's writes (fileWrites): under the repository's lock, after the writes of the file
   * asked for before it, by this window or any other.
   */
  let queue: Promise<void> = Promise.resolve();
  const enqueue = (task: () => Promise<void>) => {
    queue = queue.then(task).catch(() => undefined); // a failed task must not stop the ones after it
    return queue;
  };
  const disposables: vscode.Disposable[] = [];
  const sideName = (side: 1 | 2) => (side === 1 ? "Staged" : "Local");
  const readSide = async (side: 1 | 2): Promise<SideVersion | undefined> => {
    if (side === 2) return readLocal();
    const version = await readIndex();
    return version === "unmerged" ? undefined : version;
  };

  /** The window's draft of the side now holds `text` (when drafts can be kept). */
  const keepOwnDraft = (side: 1 | 2, text: string) => {
    clearTimeout(draftTimers[side]);
    if (!storage) return;
    try {
      ownDrafts[side] = saveDraft(storage, root, filePath, side, text, sessionId, ownDrafts[side]);
      fileHasDrafts = true;
    } catch {
      // reported when the window is closed with it (keepDraft)
    }
  };
  /** Typing while the side has a draft: the draft follows once the typing pauses. */
  const scheduleOwnDraft = (side: 1 | 2) => {
    clearTimeout(draftTimers[side]);
    draftTimers[side] = setTimeout(() => {
      const edit = pending[side];
      if (edit && ownDrafts[side]) keepOwnDraft(side, edit.text);
    }, 500);
  };
  const dropOwnDraft = (side: 1 | 2) => {
    clearTimeout(draftTimers[side]);
    if (!ownDrafts[side]) return;
    removeDraft(ownDrafts[side]!);
    delete ownDrafts[side];
  };

  /**
   * The local document is the file's document: edited in place and saved — unless it had unsaved
   * edits of its own before the window edited it (they stay unsaved, as the editor left them).
   */
  const writeLocal = async (document: vscode.TextDocument, text: string) => {
    if (document.getText() !== text) {
      const ours = !document.isDirty || localUnsaved;
      if (ours && !localUnsaved) localSavedBase = lineage[2].expected;
      const edit = new vscode.WorkspaceEdit();
      edit.replace(localUri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), text);
      // Both report failure by returning false (a read-only or deleted file, a failed save participant).
      if (!(await applyWorktreeEdit(root, edit))) throw new Error("The document could not be edited");
      if (ours) localUnsaved = true;
    }
    // The document holds the window's text now, saved or not: it is what the next write is made from.
    const written = document.getText();
    if (document.isDirty) {
      known[2] = written;
      lineage[2].expected = knownId[2] = `doc:${sha1(written)}`;
    }
    if (localUnsaved) {
      if (!(await saveWorktreeDocument(root, document))) throw new Error("The file could not be saved");
      localUnsaved = false;
      localSavedBase = undefined;
    }
    // The file saved is the window's own write only when it holds just the window's text: typing in
    // the editor while it was being saved is saved with it, and is a change the window has not seen.
    const after = await readLocal(document);
    if (after.text !== written) return;
    known[2] = after.text;
    lineage[2].expected = knownId[2] = after.id;
  };
  /**
   * Writes the edit, under the repository's lock, when the version still is what the edit was made
   * from (or already is the edit). Otherwise nothing is written and the version found is returned.
   */
  const writeSide = async (side: 1 | 2, edit: PendingCompareEdit): Promise<{ conflict: SideVersion } | undefined> => {
    if (side === 1) {
      const current = await readIndex();
      if (current === "unmerged") throw new Error(`Cannot get staged content: '${filePath}'`);
      const encoding = current.encoding ?? stagedEncoding;
      const bytes = await encodeVersion(edit.text, localUri, encoding, current.bytes ? !!bomEncoding(current.bytes) : stagedBom);
      if (!bytes) throw new Error(`The text cannot be written in the encoding of ${filePath}${encoding ? ` (${encodingLabel(encoding)})` : ""}`);
      if (current.bytes && Buffer.from(current.bytes).equals(Buffer.from(bytes))) {
        // The index holds this text already.
        known[1] = current.text;
        lineage[1].expected = knownId[1] = current.id;
      } else {
        if (current.id !== lineage[1].expected) return { conflict: current };
        if (lineage[1].lossy) {
          throw new Error(hasMixedLineSeparators(current.text)
            ? "The staged version separates its lines in more than one way: writing what the window shows would change bytes that were not edited"
            : `The staged version is not valid ${encodingLabel(encoding ?? "utf8")} text: writing what the window shows would change bytes that were not edited`);
        }
        // The bytes in the encoding VS Code uses for the file, checked to decode to the window's text.
        const checked = await checkedEncoding(edit.text, bytes, async (written) => (await decodeVersion(written, localUri, encoding)).text, `The staged version of ${filePath}`);
        // I3: the entry is checked again in the repository's lock, at the write itself: staged
        // content changed by another Git tool during the waits above is a version the window has not
        // seen — MemoryDiskConflictResolver asks about it, nothing is written over it.
        let blob: string;
        try {
          blob = await service.writeIndexContent(filePath, checked, current.id === "absent" ? "absent" : current.id.replace(/^blob:/, ""));
        } catch (error) {
          if (!(error instanceof IndexChangedError)) throw error;
          const found = await readIndex();
          if (found === "unmerged") throw new Error(`Cannot get staged content: '${filePath}'`);
          return { conflict: found };
        }
        // The version the window knows now is the blob it wrote — not the index read again: another
        // Git tool's change right after the write is a version the window has not seen (asked about
        // at the next write, never taken as the window's own and written over).
        const written = await blobVersion(blob, checked, encoding);
        known[1] = written.text;
        lineage[1].expected = knownId[1] = written.id;
        lineage[1].lossy = written.lossy;
      }
    } else {
      const document = await vscode.workspace.openTextDocument(localUri);
      const before = { version: document.version, dirty: document.isDirty };
      const current = await readLocal(document);
      // Typing in the editor while the file was read: the version is the editor's now.
      if (document.version !== before.version || document.isDirty !== before.dirty) return { conflict: await readLocal(document) };
      const ownUnsavedDropped = localUnsaved && localSavedBase !== undefined && current.id === localSavedBase;
      if (current.id !== lineage[2].expected && current.text !== edit.text && !ownUnsavedDropped) return { conflict: current };
      if (!document.isDirty && current.where === "file") {
        // The window saves the document: only when the file's text gives its bytes back (its encoding
        // decodes it without loss, one line separator), so what it does not edit keeps its bytes.
        await assertFileRoundTrips(localUri, document, "The local version was not written");
        // I3: typing in the editor while the file's encoding was checked is a version the window has
        // not seen either — checked again after that last wait, right before the document is replaced.
        if (document.version !== before.version || document.isDirty !== before.dirty) return { conflict: await readLocal(document) };
      }
      await writeLocal(document, edit.text);
    }
    lineage[side].sequence = recordFileWrite(root, filePath, side, windowName).sequence;
    return undefined;
  };

  /** Show Difference: the version as it is now and the window's text (DiffContentFactory contents of the conflict dialog). */
  const showConflictDifference = async (side: 1 | 2, text: string) => {
    const current = await readSide(side).catch(() => undefined);
    const editor = current?.where === "editor";
    const a = MergeCompareContentProvider.uri(current?.text ?? "", name, editor ? "Editor content (not saved)" : "File system content");
    const b = MergeCompareContentProvider.uri(text, name, "Memory content");
    const presentable = side === 1 ? `Staged: ${filePath}` : filePath;
    await executeDiff(a, b, `File Cache Conflict ${presentable}`, { viewColumn: vscode.ViewColumn.Beside });
  };
  /**
   * MemoryDiskConflictResolver.askReloadFromDisk for a side whose version changed since the window's
   * text was made from it: a modal dialog — Load File System Changes (OK, the default), Keep Memory
   * Changes (Cancel: Esc and closing the dialog), Show Difference (then the question again).
   */
  const askReloadFromDisk = async (side: 1 | 2, edit: PendingCompareEdit, current: SideVersion): Promise<"load" | "keep"> => {
    const last = lastFileWrite(root, filePath, side);
    const writer = last && last.sequence > lineage[side].sequence ? last.writer : undefined;
    const presentable = side === 1 ? `Staged: ${filePath}` : filePath;
    const message = current.where === "editor"
      ? `Changes have been made to '${presentable}' in memory and in its editor (not saved).`
      : `Changes have been made to '${presentable}' in memory and on disk.`;
    const changed = current.where === "editor"
      ? `Editor: ${filePath} has changes that are not saved.`
      : `Disk: ${side === 1 ? "the index" : "the file"}${current.where === "absent" ? " (deleted)" : ""}, changed ${writer ? `by ${writer}` : "outside the window"}.`;
    const detail = `Memory: what was typed in the ${sideName(side)} pane of ${windowName}${disposed ? ", now closed" : ""}.\n${changed}`;
    const load: vscode.MessageItem = { title: LOAD_FILE_SYSTEM_CHANGES };
    const keep: vscode.MessageItem = { title: KEEP_MEMORY_CHANGES, isCloseAffordance: true };
    const show: vscode.MessageItem = { title: SHOW_DIFFERENCE };
    for (;;) {
      let choice: vscode.MessageItem | undefined;
      try {
        choice = await vscode.window.showWarningMessage(message, { modal: true, detail }, load, keep, show);
      } catch {
        choice = undefined;
      }
      if (choice?.title === SHOW_DIFFERENCE) {
        await showConflictDifference(side, edit.text).catch(() => undefined);
        continue;
      }
      return choice?.title === LOAD_FILE_SYSTEM_CHANGES ? "load" : "keep";
    }
  };
  /** Load File System Changes: the side shows the version now; what was typed there is discarded. */
  const loadVersion = async (side: 1 | 2) => {
    const current = await readSide(side).catch(() => undefined);
    const edit = pending[side];
    if (edit) retry.delete(edit);
    delete pending[side];
    delete failures[side];
    if (side === 2) {
      localUnsaved = false;
      localSavedBase = undefined;
    }
    dropOwnDraft(side);
    if (!current) return;
    const revision = ++nextRevision;
    lineage[side] = { revision, expected: current.id, sequence: lastFileWrite(root, filePath, side)?.sequence ?? 0, lossy: current.lossy };
    for (const offeredRevision of [...offered[side].keys()]) if (offeredRevision <= revision) offered[side].delete(offeredRevision);
    known[side] = current.text;
    knownId[side] = current.id;
    post({ type: "viewer-compare-update", sessionId, side, text: toDocumentText(current.text), revision, force: true });
  };

  /**
   * Writes the latest edit of each side; queued once however many edits come while it waits. An
   * edit whose write failed is tried again when the window sends it again (it does after a failure)
   * or when asked to (`retryFailed`: Finish, the tab closing). A side whose version changed since its
   * text was made from it is not written until the user answers the conflict dialog (also for a
   * closed window: its text is in its draft meanwhile).
   */
  let writeQueued = false;
  /** Why the last write of each side failed (for the draft's notification). */
  const failures: { 1?: unknown; 2?: unknown } = {};
  const writePending = (retryFailed = false) => {
    if (retryFailed) for (const side of [1, 2] as const) if (pending[side]?.failed) retry.add(pending[side]!);
    if (writeQueued) return queue;
    writeQueued = true;
    // Asked for now: a window opened from now on waits for it.
    return trackFileWrite(root, filePath, enqueue(async () => {
      writeQueued = false;
      let failure: unknown;
      for (const side of [1, 2] as const) {
        for (;;) {
          const edit = pending[side];
          if (!edit || (edit.failed && !retry.has(edit))) break;
          retry.delete(edit);
          let outcome: { conflict: SideVersion } | undefined;
          try {
            outcome = await withRepositoryLock(root, side === 1 ? `Writing ${name} to Git index` : `Saving ${name}`, () => writeSide(side, edit));
          } catch (error) {
            edit.failed = true;
            failures[side] = error;
            post({ type: "viewer-compare-save-failed", sessionId, version: edit.version, sides: [side] });
            failure ??= error;
            break;
          }
          if (!outcome) {
            // A newer edit that came meanwhile is still to be written (by the write it asked for).
            if (pending[side] === edit) delete pending[side];
            delete failures[side];
            if (fileHasDrafts) {
              for (const file of draftWritten(storage, root, filePath, side, edit.text)) if (ownDrafts[side] === file) delete ownDrafts[side];
              fileHasDrafts = !!storage && readDrafts(storage, root, filePath).length > 0;
            }
            post({ type: "viewer-compare-saved", sessionId, version: edit.version, sides: [side] });
            break;
          }
          // Not written: kept in the window and in its draft while the user decides.
          keepOwnDraft(side, edit.text);
          if ((await askReloadFromDisk(side, edit, outcome.conflict)) === "load") {
            await loadVersion(side);
            break;
          }
          // Keep Memory Changes: as after FileDocumentManager took the file's new stamp, the next
          // write goes over that version — and only over it (changed again: asked again). The edit
          // is written now, also one whose earlier write had failed (the user asked for it).
          edit.failed = false;
          lineage[side] = {
            ...lineage[side],
            expected: outcome.conflict.id,
            sequence: lastFileWrite(root, filePath, side)?.sequence ?? lineage[side].sequence,
            lossy: outcome.conflict.lossy,
          };
        }
      }
      // A closed window reports its failures with the drafts instead.
      if (failure !== undefined && !disposed) void vscode.window.showErrorMessage(`Cannot save ${filePath}: ${errorText(failure)}`);
    }));
  };
  /** The window is closed: what still could not be written is kept as a draft, and the user told. */
  const keepClosedDrafts = () => {
    for (const side of [1, 2] as const) {
      clearTimeout(draftTimers[side]);
      const edit = pending[side];
      if (!edit) continue;
      ownDrafts[side] = keepDraft(storage, root, filePath, side, edit.text, errorText(failures[side] ?? "it could not be written"), sessionId, ownDrafts[side]) ?? ownDrafts[side];
    }
  };
  const reload = () => {
    void enqueue(async () => {
      const sequences = [lastFileWrite(root, filePath, 1)?.sequence ?? 0, lastFileWrite(root, filePath, 2)?.sequence ?? 0];
      const now: Record<1 | 2, SideVersion | undefined> = {
        1: await readSide(1).catch(() => undefined),
        2: await readSide(2).catch(() => undefined),
      };
      for (const side of [1, 2] as const) {
        const version = now[side];
        // The window's own writes come back here too: they are what it knows already.
        if (!version || version.binary || version.id === knownId[side]) continue;
        knownId[side] = version.id;
        known[side] = version.text;
        if (pending[side]) continue;
        const update = ++nextRevision;
        offered[side].set(update, { id: version.id, sequence: sequences[side - 1], lossy: version.lossy });
        post({ type: "viewer-compare-update", sessionId, side, text: toDocumentText(version.text), revision: update });
      }
    });
  };
  let reloadTimer: NodeJS.Timeout | undefined;
  const scheduleReload = () => {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(reload, 300);
  };
  const gitDir = resolveGitDir(service.workspaceRoot);
  const indexWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(gitDir), "index"));
  const localWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(path.dirname(localUri.fsPath)), path.basename(localUri.fsPath)));
  disposables.push(indexWatcher, localWatcher);
  for (const watcher of [indexWatcher, localWatcher]) {
    disposables.push(watcher.onDidChange(scheduleReload), watcher.onDidCreate(scheduleReload), watcher.onDidDelete(scheduleReload));
  }
  disposables.push(vscode.workspace.onDidChangeTextDocument((event) => {
    if (event.document.uri.toString() === localUri.toString() && event.contentChanges.length > 0) scheduleReload();
  }));
  session = {
    onDispose: () => {
      clearTimeout(reloadTimer);
      disposables.forEach((disposable) => disposable.dispose());
      // Closing the tab cannot wait, but what the window sent is still written (and saved), in its
      // turn among the file's writes, checked as always (writePending records it: a window opened
      // now waits for it); what still cannot be written is kept as a draft by the task after it —
      // recorded too, so a window opened now finds the draft.
      void writePending(true);
      void trackFileWrite(root, filePath, enqueue(async () => keepClosedDrafts()));
    },
    onMessage: async (message: MergeWebviewMessage) => {
      if (message.type === "viewer-settings") await context.globalState.update(SETTINGS_KEY, message.settings);
      else if (message.type === "viewer-finish") {
        // The edits posted before Finish are queued already (the webview sends them first); the window
        // closes only once they are all written and saved (a conflict is answered in the dialog first),
        // so a failed save loses nothing. Edits that failed before are tried once more.
        await writePending(true);
        if (!pending[1] && !pending[2]) {
          panel.dispose();
          return;
        }
        post({ type: "viewer-finish-failed", sessionId });
      } else if (message.type === "viewer-compare-edit" && message.sessionId === sessionId) {
        // The editors join lines with "\n": the versions keep their own line separators.
        const withEol = (text: string, like: string) => (like.includes("\r\n") ? text.replace(/\r?\n/g, "\r\n") : text);
        const version = typeof message.version === "number" ? message.version : 0;
        for (const side of [1, 2] as const) {
          const text = side === 1 ? message.staged : message.local;
          if (text === undefined) continue;
          const base = message.base?.[side] ?? lineage[side].revision;
          // Made before the side was replaced by Load File System Changes: discarded with what it held.
          if (base < lineage[side].revision) continue;
          const taken = base > lineage[side].revision ? offered[side].get(base) : undefined;
          if (taken) {
            // The window took that outside version: its text is made from it from now on.
            lineage[side] = { revision: base, expected: taken.id, sequence: taken.sequence, lossy: taken.lossy };
            for (const offeredRevision of [...offered[side].keys()]) if (offeredRevision <= base) offered[side].delete(offeredRevision);
          }
          pending[side] = { text: withEol(text, known[side]), version };
          if (ownDrafts[side]) scheduleOwnDraft(side);
        }
        await writePending();
      } else if (message.type === "viewer-compare-sides") {
        const [first, second] = message.sides;
        const a = MergeCompareContentProvider.uri(message.texts[first], name, init!.titles[first]);
        const b = MergeCompareContentProvider.uri(message.texts[second], name, init!.titles[second]);
        await executeDiff(a, b, `${init!.titles[first]} ↔ ${init!.titles[second]}`, { viewColumn: vscode.ViewColumn.Beside });
      }
    },
  };
  init = {
    sessionId,
    path: filePath,
    windowTitle: filePath,
    titles: [revision.trim().slice(0, 8) || "HEAD", "Staged", "Local"],
    // DiffContentFactory: documents use "\n" whatever the version's separators, so a CRLF
    // working file and an LF index (core.autocrlf) differ only where the text does.
    texts: [head.text, staged.text, local.text].map(toDocumentText) as [string, string, string],
    conflictType: "DEFAULT",
    snapshot: null,
    iterative: false,
    settings: viewerSettings(context),
    compare: true,
  };
  if (ready) post({ type: "viewer-init", init });
}

/** HEAD | Staged | Local: the latest edit of a side the window sent, until it is written. */
interface PendingCompareEdit {
  text: string;
  version: number;
  /** Its write failed: tried again when the window sends it again, on Finish or when the tab closes. */
  failed?: boolean;
}

/** A version's text as a document: line separators normalized to "\n". */
function toDocumentText(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

const sha1 = (data: string | Uint8Array) => crypto.createHash("sha1").update(data).digest("hex");

/** workspace.fs reports a missing file as FileSystemError FileNotFound ("EntryNotFound (FileSystemError)"). */
function isNotFound(error: unknown): boolean {
  const { code, name, message } = (error ?? {}) as { code?: string; name?: string; message?: string };
  return code === "FileNotFound" || code === "ENOENT" || /EntryNotFound|FileNotFound|ENOENT/.test(`${name} ${message}`);
}

/** workspace.decode / workspace.encode (VS Code 1.100+; the extension's engine allows older VS Code). */
interface EncodingApi {
  decode?: (content: Uint8Array, options: { encoding: string } | { uri: vscode.Uri }) => Thenable<string>;
  encode?: (content: string, options: { encoding: string } | { uri: vscode.Uri }) => Thenable<Uint8Array>;
}
const encodingApi = () => vscode.workspace as unknown as EncodingApi;

/** Byte order marks, by the name VS Code gives their encoding. */
const BOMS: Array<[string, number[]]> = [["utf8bom", [0xef, 0xbb, 0xbf]], ["utf16le", [0xff, 0xfe]], ["utf16be", [0xfe, 0xff]]];

/** An encoding as the status bar names it. */
function encodingLabel(encoding: string): string {
  return ({ utf8: "UTF-8", utf8bom: "UTF-8 with BOM", utf16le: "UTF-16 LE", utf16be: "UTF-16 BE" } as Record<string, string>)[encoding] ?? encoding;
}

function bomEncoding(bytes: Uint8Array): string | undefined {
  return BOMS.find(([, mark]) => mark.every((byte, i) => bytes[i] === byte))?.[0];
}

/**
 * A version's bytes as VS Code shows the file (workspace.decode): the encoding given (a byte order
 * mark's, the file's document's), else the one configured or detected for the file. Without that
 * API: UTF-8, or UTF-16 by its byte order mark. Binary content (decode throws) is reported so.
 */
async function decodeVersion(bytes: Uint8Array, uri: vscode.Uri, encoding?: string): Promise<{ text: string; binary: boolean; encoding?: string }> {
  const api = encodingApi();
  if (typeof api.decode === "function") {
    try {
      const text = await api.decode(bytes, encoding ? { encoding } : { uri });
      return { text: text.replace(/^﻿/, ""), binary: false, encoding };
    } catch {
      return { text: "", binary: true };
    }
  }
  const bom = bomEncoding(bytes);
  if (bom === "utf16le" || bom === "utf16be") return { text: new TextDecoder(bom === "utf16le" ? "utf-16le" : "utf-16be").decode(bytes), binary: false, encoding: bom };
  if (Buffer.from(bytes.subarray(0, 8000)).includes(0)) return { text: "", binary: true };
  // UTF-8 whatever was asked for: the encoding reported is the one used (another one cannot be written back either).
  return { text: new TextDecoder("utf-8").decode(bytes), binary: false, encoding: bom ?? "utf8" };
}

/**
 * `text` in `encoding`, with the byte order mark of that encoding exactly when `bom` (the version
 * had one); undefined when it cannot be encoded so.
 */
async function encodeVersion(text: string, uri: vscode.Uri, encoding: string | undefined, bom: boolean): Promise<Uint8Array | undefined> {
  const api = encodingApi();
  let bytes: Uint8Array;
  if (typeof api.encode === "function") {
    try {
      bytes = await api.encode(text, encoding ? { encoding } : { uri });
    } catch {
      return undefined;
    }
  } else if (!encoding || encoding === "utf8" || encoding === "utf8bom") bytes = Buffer.from(text, "utf8");
  else if (encoding === "utf16le") bytes = Buffer.from(text, "utf16le");
  else if (encoding === "utf16be") bytes = Buffer.from(text, "utf16le").swap16();
  else return undefined;
  const mark = BOMS.find(([name]) => name === (encoding === "utf8" ? "utf8bom" : encoding))?.[1];
  const marked = (data: Uint8Array) => !!mark && mark.every((byte, i) => data[i] === byte);
  if (marked(bytes) && !bom) bytes = Buffer.from(bytes).subarray(mark!.length);
  else if (!marked(bytes) && bom && mark) bytes = Buffer.concat([Buffer.from(mark), Buffer.from(bytes)]);
  return bytes;
}

/**
 * Without workspace.decode the open document's text is the local version's; an unmodified document
 * follows its file a moment after the file changed: when it changed just now, wait (up to a
 * second) until the document changes.
 */
async function documentFollowsFile(document: vscode.TextDocument, uri: vscode.Uri): Promise<void> {
  let mtime: number;
  try {
    mtime = (await vscode.workspace.fs.stat(uri)).mtime;
  } catch {
    return;
  }
  if (Date.now() - mtime > 2000) return;
  const version = document.version;
  await new Promise<void>((resolve) => {
    let listener: vscode.Disposable | undefined;
    const done = () => {
      listener?.dispose();
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, 1000);
    listener = vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document === document && document.version !== version) done();
    });
  });
}

let threeVersionsSession = 0;

// ── Conflicts dialog ──

export interface ConflictsDialogOptions {
  /** Only these files (the Unmerged node's Resolve link passes its files). */
  files?: string[];
  /** The operation that stopped on the conflicts: "Accept and Finish" continues it. */
  finishOperation?: () => Promise<void>;
  /** Called after the dialog changed files in Git. */
  onDidChange?: () => void;
}

export class ConflictsDialogPanel {
  private static readonly _viewType = "intellijGit.conflicts";
  private static readonly _panels = new Map<string, ConflictsDialogPanel>();
  private static readonly _opening = new Map<string, Promise<void>>();
  /** Dialogs closed by their tab that are still saving or asking: a new dialog waits for them. */
  private static readonly _closing = new Map<string, Promise<void>>();
  /** whenClosed() callers per repository root. */
  private static readonly _closeWaiters = new Map<string, Array<() => void>>();

  private readonly _panel: vscode.WebviewPanel;
  private readonly _disposables: vscode.Disposable[] = [];
  private readonly _session: IterativeMergeSession;
  private _ready = false;
  private _disposed = false;
  private _closing = false;
  private _busy = false;
  private _resolvingConflicts = false;
  private _wasResolveAutomaticallyPressedOnce = false;
  private _isResolveAutomaticallyPressed = false;
  private _resolveStatus = "";
  private _groupByDirectory: boolean;
  private _description = "Loading merge details…";
  private _yoursColumn = "Yours";
  private _theirsColumn = "Theirs";
  private _statuses = new Map<string, { yours: string; theirs: string }>();
  private _nextConfirm = 0;
  private readonly _confirms = new Map<number, (ok: boolean) => void>();
  private _queue: Promise<void> = Promise.resolve();
  /**
   * The repository locks held by the operation that opened the dialog (an Update whose unstash
   * conflicts, a merge, a rebase): GitConflictResolver.merge() shows the dialog inside the operation,
   * so the dialog's Git commands are part of it — they do not wait for the operation, which may be
   * waiting for the dialog (repositoryLock). Once the operation has ended they take the lock as usual.
   */
  private readonly _locks: readonly RepositoryLockHolding[] = captureRepositoryLocks();

  /** AbstractVcsHelper.showMergeDialog for the repository's conflicted files. */
  static async show(context: vscode.ExtensionContext, service: GitService, options: ConflictsDialogOptions = {}): Promise<void> {
    // The dialog works on the repository it was opened for, whatever becomes current later.
    service = resolveFixedGitService(service);
    const root = service.workspaceRoot;
    // A dialog that was just closed comes back itself when its results are not saved yet.
    await ConflictsDialogPanel._closing.get(root);
    const existing = ConflictsDialogPanel._panels.get(root);
    if (existing) {
      existing._panel.reveal(vscode.ViewColumn.Active);
      return;
    }
    const opening = ConflictsDialogPanel._opening.get(root);
    if (opening) return opening;
    const open = (async () => {
      let files = (await service.getConflictFiles()).map((file) => file.path);
      if (options.files) files = files.filter((file) => options.files!.includes(file));
      if (files.length === 0) return;
      ConflictsDialogPanel._panels.set(root, new ConflictsDialogPanel(context, service, newSession(context, service, files), options));
    })();
    ConflictsDialogPanel._opening.set(root, open);
    try {
      await open;
    } finally {
      ConflictsDialogPanel._opening.delete(root);
    }
  }

  /** Resolves once no Conflicts dialog of the repository is open (the modal dialog has returned). */
  static whenClosed(service: GitService): Promise<void> {
    const root = resolveFixedGitService(service).workspaceRoot;
    if (!ConflictsDialogPanel._panels.has(root) && !ConflictsDialogPanel._opening.has(root) && !ConflictsDialogPanel._closing.has(root)) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const waiters = ConflictsDialogPanel._closeWaiters.get(root) ?? [];
      waiters.push(resolve);
      ConflictsDialogPanel._closeWaiters.set(root, waiters);
    });
  }

  static isOpen(service: GitService): boolean {
    return ConflictsDialogPanel._panels.has(service.workspaceRoot);
  }

  private constructor(
    private readonly _context: vscode.ExtensionContext,
    private readonly _service: GitService,
    session: IterativeMergeSession,
    private readonly _options: ConflictsDialogOptions,
  ) {
    this._session = session;
    this._groupByDirectory = _context.workspaceState.get<boolean>(GROUP_KEY) ?? false;
    this._panel = vscode.window.createWebviewPanel(ConflictsDialogPanel._viewType, "Conflicts", vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(_context.extensionUri, "dist")],
    });
    this._panel.iconPath = new vscode.ThemeIcon("git-merge");
    this._panel.webview.html = mergeHtml(this._panel.webview, _context.extensionUri, "Conflicts", "conflicts");
    this._panel.webview.onDidReceiveMessage((message: MergeWebviewMessage) => runWithRepositoryLocks(this._locks, () => this._onMessage(message)), null, this._disposables);
    this._panel.onDidDispose(() => runWithRepositoryLocks(this._locks, () => this._onPanelDisposed()), null, this._disposables);
    void this._loadDetails();
  }

  private async _loadDetails(): Promise<void> {
    const [context, statuses] = await Promise.all([
      this._service.getMergeConflictContext().catch(() => null),
      this._service.getConflictSideStatuses(this._session.files).catch(() => []),
    ]);
    if (context) {
      this._description = context.description;
      this._yoursColumn = context.yoursColumn;
      this._theirsColumn = context.theirsColumn;
    }
    this._statuses = new Map(statuses.map((status) => [status.path, { yours: status.yours, theirs: status.theirs }]));
    this._postState();
  }

  private _state(): ConflictsDialogState {
    const files: ConflictsDialogFile[] = this._session.unresolvedFiles.map((filePath) => {
      const state = this._session.fileState(filePath);
      const status = this._statuses.get(filePath);
      return {
        path: filePath,
        yours: status?.yours ?? "",
        theirs: status?.theirs ?? "",
        resolved: state.resolved,
        reviewed: state.reviewed,
        resolvedChanges: state.resolvedChanges,
        totalChanges: state.totalChanges,
        autoResolvable: state.autoResolvable,
        binary: state.binary,
      };
    });
    return {
      description: this._description,
      yoursColumn: this._yoursColumn,
      theirsColumn: this._theirsColumn,
      files,
      groupByDirectory: this._groupByDirectory,
      busy: this._busy || this._resolvingConflicts,
      resolvingConflicts: this._resolvingConflicts,
      wasResolveAutomaticallyPressedOnce: this._wasResolveAutomaticallyPressedOnce,
      isResolveAutomaticallyPressed: this._isResolveAutomaticallyPressed,
      resolveStatus: this._resolveStatus,
      canAcceptAndFinish: this._session.canAcceptAndFinish,
      allFilesResolvedAndReviewed: this._session.allFilesResolvedAndReviewed,
    };
  }

  private _postState(): void {
    if (!this._ready || this._disposed) return;
    void this._panel.webview.postMessage({ type: "conflicts-state", state: this._state() } satisfies MergeExtensionMessage);
  }

  /** MessageDialogBuilder.yesNo(...).ask(), rendered by the webview. */
  private _confirm(request: Omit<ConfirmRequest, "id">): Promise<boolean> {
    // A dialog closed meanwhile has nobody to answer.
    if (this._disposed) return Promise.resolve(false);
    const id = ++this._nextConfirm;
    return new Promise<boolean>((resolve) => {
      this._confirms.set(id, resolve);
      void this._panel.webview.postMessage({ type: "confirm", request: { ...request, id } } satisfies MergeExtensionMessage);
    });
  }

  /** Dialog actions run one at a time (the IntelliJ dialog is modal while they run). */
  private _run(task: () => Promise<void>): Promise<void> {
    const run = this._queue.then(async () => {
      if (this._disposed) return;
      try {
        await task();
      } catch (error: any) {
        void vscode.window.showErrorMessage(`Error saving merged data: ${error?.message ?? error}`);
      } finally {
        this._afterChange();
      }
    });
    this._queue = run.catch(() => undefined);
    return run;
  }

  /** updateModelFromFiles: an empty dialog closes itself. */
  private _afterChange(): void {
    this._options.onDidChange?.();
    if (this._disposed) return;
    if (this._session.isEmpty) {
      this._closePanel();
      return;
    }
    this._postState();
  }

  private async _onMessage(message: MergeWebviewMessage): Promise<void> {
    switch (message.type) {
      case "ready":
        this._ready = true;
        this._postState();
        break;
      case "confirm-result": {
        const resolve = this._confirms.get(message.id);
        this._confirms.delete(message.id);
        resolve?.(message.ok);
        break;
      }
      case "group-by-directory":
        this._groupByDirectory = message.value;
        await this._context.workspaceState.update(GROUP_KEY, message.value);
        this._postState();
        break;
      case "clear-resolve-status":
        this._resolveStatus = "";
        this._postState();
        break;
      case "accept":
        await this._run(() => this._accept(message.paths, message.side));
        break;
      case "resolve-automatically":
        await this._run(() => this._resolveAutomatically(message.order));
        break;
      case "revert":
        await this._run(() => this._revert(message.paths));
        break;
      case "open-merge":
        await this._run(() => this._openMerge(message.selected, message.order));
        break;
      case "close":
        await this._run(() => this._close());
        break;
      case "accept-and-finish":
        await this._run(() => this._acceptAndFinish());
        break;
    }
  }

  private async _accept(paths: string[], side: "yours" | "theirs"): Promise<void> {
    this._resolveStatus = "";
    this._busy = true;
    this._postState();
    try {
      if (await this._session.needsAcceptConfirmation(paths)) {
        const label = side === "yours" ? this._yoursColumn : this._theirsColumn;
        const confirmed = await this._confirm({
          title: "Overwrite Changes",
          message: `${plural(paths.length, "This file already contains merged changes", "These files already contain merged changes")}. Accepting changes from ‘${label}’ will discard and overwrite them.`,
          yesText: "Discard and Accept",
          noText: "Cancel",
          icon: "question",
        });
        if (!confirmed) return;
      }
      if (this._disposed) return;
      await this._session.acceptForResolution(paths, side === "yours" ? SIDE_LEFT : SIDE_RIGHT);
    } finally {
      this._busy = false;
    }
  }

  private async _resolveAutomatically(order: string[]): Promise<void> {
    this._wasResolveAutomaticallyPressedOnce = true;
    this._isResolveAutomaticallyPressed = true;
    this._resolvingConflicts = true;
    this._resolveStatus = "";
    this._postState();
    try {
      const { resolvedByAutoResolve, totalUnresolved, filesWithUnresolved } = await this._session.resolveAutomatically(order);
      if (resolvedByAutoResolve === 0) this._resolveStatus = "No conflicts were resolved automatically";
      else if (totalUnresolved === 0) this._resolveStatus = "All conflicts were resolved automatically";
      else {
        this._resolveStatus = `${plural(resolvedByAutoResolve, "1 conflict", `${resolvedByAutoResolve} conflicts`)} resolved. ${plural(totalUnresolved, "1 conflict", `${totalUnresolved} conflicts`)} in ${plural(filesWithUnresolved, "1 file", `${filesWithUnresolved} files`)} still ${plural(totalUnresolved, "requires", "require")} attention`;
      }
    } finally {
      this._resolvingConflicts = false;
    }
  }

  private async _revert(paths: string[]): Promise<void> {
    const confirmed = await this._confirm({
      title: "Confirm Revert",
      message: `All changes will be reverted. The ${plural(paths.length, "file will return to its", "selected files will return to their")} original conflicted state.`,
      yesText: "Revert",
      noText: "Cancel",
      icon: "question",
    });
    if (!confirmed) return;
    this._resolveStatus = "";
    this._session.revert(paths);
    this._isResolveAutomaticallyPressed = false;
  }

  /** showMergeDialog: the files one after another until a window is cancelled. */
  private async _openMerge(selected: string[], order: string[]): Promise<void> {
    // A merge window in progress elsewhere: the Review is refused before it loads or changes anything.
    if (MergeViewerPanel.refuseIfBusy()) return;
    this._resolveStatus = "";
    const files = this._session.getFilesToOpen(selected, order);
    this._busy = true;
    this._postState();
    try {
      for (const filePath of files) {
        if (this._disposed) return;
        let contents: MergeFileContents | undefined;
        try {
          await this._session.prepareModel(filePath);
          contents = this._session.getContents(filePath);
        } catch (error: any) {
          void vscode.window.showErrorMessage(`Error loading revisions to merge: ${error?.message ?? error}`);
          return;
        }
        if (!contents || this._disposed) return;
        const model = this._session.getModel(filePath);
        const outcome = await MergeViewerPanel.show(this._context, {
          service: this._service,
          contents,
          snapshot: model?.snapshot() ?? null,
          iterative: true,
          owner: this,
          isCancelled: () => this._disposed,
          onState: (snapshot) => {
            // The dialog is not refreshed while its window is open: it would take the keyboard focus.
            try {
              this._session.updateFromMergeWindow(filePath, snapshot);
            } catch (error) {
              console.warn("[IntelliJ Git] Merge window state was not applied:", error);
            }
          },
          onFinish: (result) => this._session.onMergeWindowFinished(filePath, result.result, result.snapshot, true),
        });
        this._options.onDidChange?.();
        if (outcome.result === "CANCEL" || this._disposed) return;
        this._postState();
      }
    } finally {
      this._busy = false;
    }
  }

  /** The Close button: partially resolved files are discarded after a confirmation. */
  private async _close(): Promise<void> {
    if (this._session.hasPartiallyResolvedFiles) {
      const confirmed = await this._confirm({
        title: "Discard Changes?",
        message: "Closing the dialog will discard your changes in partially resolved files",
        yesText: "Discard Changes",
        noText: "Continue Merge",
        icon: "question",
      });
      if (!confirmed) return;
    }
    await this._session.finishResolution();
    this._closePanel();
  }

  private async _acceptAndFinish(): Promise<void> {
    if (!this._session.canAcceptAndFinish) return;
    await this._session.finishResolution();
    this._closePanel();
    if (this._options.finishOperation && (await this._service.getConflictFiles().catch(() => [1])).length === 0) {
      await this._options.finishOperation();
    }
  }

  private _closePanel(): void {
    if (this._disposed) return;
    this._closing = true;
    this._panel.dispose();
  }

  /** The tab's own close (DialogWrapper's window close = doCancelAction): resolved files are finished. */
  private _onPanelDisposed(): void {
    const closedByUser = !this._closing;
    this._disposed = true;
    if (ConflictsDialogPanel._panels.get(this._service.workspaceRoot) === this) {
      ConflictsDialogPanel._panels.delete(this._service.workspaceRoot);
    }
    for (const resolve of this._confirms.values()) resolve(false);
    this._confirms.clear();
    this._disposables.forEach((disposable) => disposable.dispose());
    // The open merge window goes with the dialog; its last state is already in the session.
    MergeViewerPanel.closeOwnedBy(this);
    if (!closedByUser) {
      this._release();
      return;
    }
    // Wait for a running action (a merge window being applied) before finishing.
    const root = this._service.workspaceRoot;
    const closing = this._queue.then(() => this._finishClosedByUser());
    ConflictsDialogPanel._closing.set(root, closing);
    void closing.finally(() => {
      if (ConflictsDialogPanel._closing.get(root) === closing) ConflictsDialogPanel._closing.delete(root);
    });
  }

  /**
   * The tab closed by the user is the Close button: partially resolved files
   * are discarded only after "Discard Changes?", and resolved files are
   * written. "Continue Merge" or a failed write brings the dialog back with
   * its results, so none of them is lost.
   */
  private async _finishClosedByUser(): Promise<void> {
    if (this._session.hasPartiallyResolvedFiles) {
      const discard: vscode.MessageItem = { title: "Discard Changes" };
      const choice = await vscode.window.showWarningMessage(
        "Discard Changes?",
        { modal: true, detail: "Closing the dialog will discard your changes in partially resolved files" },
        discard,
        { title: "Continue Merge", isCloseAffordance: true },
      );
      if (choice !== discard) {
        this._reopen();
        return;
      }
    }
    try {
      await this._session.finishResolution();
    } catch (error) {
      void vscode.window.showErrorMessage(`Error saving merged data: ${errorText(error)}`);
      this._options.onDidChange?.();
      if (!this._session.isEmpty) {
        this._reopen();
        return;
      }
    }
    this._release();
  }

  /** The dialog comes back with the same session (its results and models). */
  private _reopen(): void {
    const root = this._service.workspaceRoot;
    if (ConflictsDialogPanel._panels.has(root)) {
      // Another dialog was opened meanwhile; it works from Git's state.
      this._release();
      return;
    }
    ConflictsDialogPanel._panels.set(root, new ConflictsDialogPanel(this._context, this._service, this._session, this._options));
  }

  private _release(): void {
    this._session.dispose();
    this._options.onDidChange?.();
    const root = this._service.workspaceRoot;
    if (ConflictsDialogPanel._panels.has(root)) return;
    const waiters = ConflictsDialogPanel._closeWaiters.get(root) ?? [];
    ConflictsDialogPanel._closeWaiters.delete(root);
    for (const resolve of waiters) resolve();
  }
}
