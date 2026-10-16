/**
 * IntelliJ Git → Resolve Conflicts: the Conflicts dialog in the iterative
 * flow (MultipleFileMergeDialog) and the Merge Revisions window
 * (MergeThreesideViewer), both as editor webview panels.
 */
import * as path from "path";
import * as vscode from "vscode";
import type { GitService } from "../git/GitService";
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
      const revisions = await service.loadMergeRevisions(filePath);
      stamps.set(filePath, revisions.stamp);
      return decodeMergeContents(filePath, revisions, revisions.conflictType);
    },
    async acceptSide(paths, side) {
      for (const filePath of paths) {
        if (side === SIDE_LEFT) await service.acceptYours(filePath, stamps.get(filePath));
        else await service.acceptTheirs(filePath, stamps.get(filePath));
      }
    },
    async writeResolved(filePath, content) {
      await service.markConflictResolvedWithContent(filePath, content, stamps.get(filePath));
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
  private static _nextSession = 0;

  private _state: "loading" | "shown" | "confirming" | "saving" | "ended" = "loading";
  private _view: MergeWindowView | undefined;
  private _titles: [string, string, string] = ["Your version", "Result", "Changes from server"];
  private _lastSnapshot: MergeModelSnapshot | null;
  /** The dialog closed while the request was loading or saving: it ends instead of showing again. */
  private _ownerClosed = false;
  /** The webview got the file: the user saw it, so the request's end is an outcome (onFinish). */
  private _displayed = false;
  private _resolve!: (outcome: MergeWindowOutcome) => void;
  private readonly _done = new Promise<MergeWindowOutcome>((resolve) => (this._resolve = resolve));

  static async show(context: vscode.ExtensionContext, request: MergeWindowRequest): Promise<MergeWindowOutcome> {
    if (MergeViewerPanel.refuseIfBusy()) return MergeViewerPanel._refuse(request, "busy");
    if (request.isCancelled?.()) return MergeViewerPanel._refuse(request, "owner-closed");
    // Taken before anything is awaited: a second request made meanwhile is refused.
    const window = new MergeViewerPanel(context, request);
    MergeViewerPanel._active = window;
    return window._start();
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
        texts: contents.texts,
        conflictType: contents.conflictType,
        snapshot: this._lastSnapshot,
        iterative,
        settings: viewerSettings(this._context),
      },
    };
    panel.webview.onDidReceiveMessage((message: MergeWebviewMessage) => this._onMessage(view, message), null, view.disposables);
    panel.onDidDispose(() => this._onViewDisposed(view), null, view.disposables);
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
    if (MergeViewerPanel._active === this) MergeViewerPanel._active = undefined;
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
    await vscode.commands.executeCommand("vscode.diff", a, b, `${labelA} ↔ ${labelB}`, { viewColumn: vscode.ViewColumn.Beside });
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
    this._panel.webview.onDidReceiveMessage((message: MergeWebviewMessage) => this._onMessage(message), null, this._disposables);
    this._panel.onDidDispose(() => this._onPanelDisposed(), null, this._disposables);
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
  }
}
