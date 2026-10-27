import * as vscode from "vscode";
import * as path from "path";
import type { GitService } from "../git/GitService";
import { GitFileContentProvider, executeDiff } from "./GitFileContentProvider";
import { getNonce } from "../utils/nonce";
import {
  blockLines,
  changedRevisionIndexes,
  diffBlocks,
  EMPTY_BLOCK,
  previousBlock,
  SelectionBlock,
  tokenizeLines,
} from "../git/selectionHistory";
import type {
  ExtensionToWebviewMessage,
  GitLogDateFormat,
  SelectionHistoryDiffSide,
  SelectionHistoryRevision,
  WebviewToExtensionMessage,
} from "../types";

/** What the window needs from the rest of the extension. */
export interface SelectionHistoryHost {
  /** Vcs.Log.SelectInLog. */
  showInLog(service: GitService, hash: string): Promise<void>;
  /** VcsHistory.ShowAllAffected: "Changes in <revision>". */
  showAffectedFiles(service: GitService, hash: string): void;
  /** VcsConfiguration.SHOW_ONLY_CHANGED_IN_SELECTION_DIFF. */
  memento?: vscode.Memento;
  dateFormat(): GitLogDateFormat;
}

export interface SelectionHistoryTarget {
  service: GitService;
  /** Repository-relative path of the file. */
  filePath: string;
  /** The document's text (unsaved edits included, like IntelliJ's Document). */
  text: string;
  /** 0-based lines of the selection, both inclusive (VcsSelection start / end line). */
  startLine: number;
  endLine: number;
  /** CurrentRevision date: the file's modification time, in seconds. */
  modified: number;
}

const CHANGES_ONLY_KEY = "intellijGit.selectionHistory.changesOnly";

/**
 * IntelliJ VcsSelectionHistoryDialog ("History for Selection", a window of its
 * own): the diff of the selected block on top; "Changes only", the revisions
 * table (Version / Date / Author / Commit Message) with the loading status and
 * the commit message below. The editor tab is moved into a window of its own,
 * like IntelliJ's frame. Reuses the git-log webview bundle in a selection-history mode.
 */
export class SelectionHistoryPanel {
  private static readonly _viewType = "intellijGit.selectionHistory";
  private readonly _panel: vscode.WebviewPanel;
  private readonly _disposables: vscode.Disposable[] = [];
  private _disposed = false;
  private _revisions: Array<SelectionHistoryRevision & { path: string }> = [];
  private readonly _blocks: SelectionBlock[] = [];
  private _loading = true;
  private _loadingRevision: string | undefined;
  private _error: string | undefined;
  private _changesOnly: boolean;
  private _ready = false;
  private _postTimer: ReturnType<typeof setTimeout> | undefined;

  static show(extensionUri: vscode.Uri, target: SelectionHistoryTarget, host: SelectionHistoryHost): SelectionHistoryPanel {
    return new SelectionHistoryPanel(extensionUri, target, host);
  }

  private constructor(
    private readonly _extensionUri: vscode.Uri,
    private readonly _target: SelectionHistoryTarget,
    private readonly _host: SelectionHistoryHost,
  ) {
    this._changesOnly = _host.memento?.get<boolean>(CHANGES_ONLY_KEY, true) ?? true;
    // BlockLoader: the first block is the selection in the current document.
    this._revisions = [{ hash: "", authorName: "", timestamp: _target.modified, message: "[Current]", path: _target.filePath }];
    this._blocks.push({ lines: tokenizeLines(_target.text), start: _target.startLine, end: _target.endLine + 1 });
    // show.history.dialog.title.template: "History for {0}" with action.name.show.history.for.selection.
    this._panel = vscode.window.createWebviewPanel(
      SelectionHistoryPanel._viewType,
      "History for Selection",
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(_extensionUri, "dist")] },
    );
    this._panel.webview.html = this._getHtml(this._panel.webview);
    this._disposables.push(
      this._panel.webview.onDidReceiveMessage((msg: WebviewToExtensionMessage) =>
        this._onMessage(msg).catch((error: any) => {
          if (!this._disposed) void vscode.window.showErrorMessage(`Operation failed: ${error?.message ?? error}`);
        })),
      this._panel.onDidDispose(() => this._dispose()),
    );
    // FrameWrapper: a window of its own (VS Code's auxiliary editor window); it stays a tab where unsupported.
    void Promise.resolve(vscode.commands.executeCommand("workbench.action.moveEditorToNewWindow")).catch(() => undefined);
    void this._load();
  }

  /** Test access to the revision list and blocks. */
  get revisions(): ReadonlyArray<SelectionHistoryRevision> {
    return this._revisions;
  }

  private _post(message: ExtensionToWebviewMessage): void {
    if (!this._disposed && this._ready) void this._panel.webview.postMessage(message);
  }

  /** BlockLoader.notifyUpdate through a MergingUpdateQueue: state updates are merged. */
  private _queueState(flush = false): void {
    if (flush) {
      if (this._postTimer) clearTimeout(this._postTimer);
      this._postTimer = undefined;
      this._postState();
      return;
    }
    if (this._postTimer) return;
    this._postTimer = setTimeout(() => {
      this._postTimer = undefined;
      this._postState();
    }, 150);
  }

  private _postState(): void {
    this._post({
      type: "selection-history-state",
      revisions: this._revisions.map(({ hash, authorName, timestamp, message }) => ({ hash, authorName, timestamp, message })),
      changed: changedRevisionIndexes(this._blocks, this._revisions.length),
      changesOnly: this._changesOnly,
      loadedBlocks: this._blocks.length,
      loading: this._loading,
      loadingRevision: this._loadingRevision,
      error: this._error,
    });
  }

  /** BlockLoader.start: the file's history (VcsCachingHistory.collectSession), then a block per revision. */
  private async _load(): Promise<void> {
    const { service, filePath } = this._target;
    try {
      const { commits } = await service.getFileHistory(filePath, ["HEAD"]);
      if (this._disposed) return;
      for (const commit of commits) {
        this._revisions.push({
          hash: commit.hash,
          authorName: commit.authorName,
          timestamp: commit.authorTimestamp,
          message: commit.body.trim() ? `${commit.subject}\n\n${commit.body.trim()}` : commit.subject,
          path: commit.historyPath ?? filePath,
        });
      }
      this._queueState(true);
      for (let index = 1; index < this._revisions.length; index++) {
        const block = this._blocks[index - 1];
        const revision = this._revisions[index];
        this._loadingRevision = revision.hash;
        this._queueState();
        const next = block === EMPTY_BLOCK
          ? EMPTY_BLOCK
          : previousBlock(block, await service.getFileAtRevision(revision.hash, revision.path));
        if (this._disposed) return;
        this._blocks.push(next);
        this._queueState();
      }
    } catch (error: any) {
      // selection.history.can.not.load.message
      this._error = `Cannot load revision contents${error?.message ? `: ${String(error.message).trim()}` : ""}`;
    } finally {
      this._loading = false;
      this._loadingRevision = undefined;
      this._queueState(true);
    }
  }

  /** createDiffContentTitle: "Revision {0}" (diff.content.title.revision.number). */
  private _side(index: number): SelectionHistoryDiffSide | null | undefined {
    if (index >= this._revisions.length) return { title: null, lines: [], start: 0 };
    const block = this._blocks[index];
    if (!block) return undefined;
    const revision = this._revisions[index];
    const title = `Revision ${revision.hash || "Local Changes"}`;
    if (block === EMPTY_BLOCK) return { title, lines: [], start: 0 };
    return { title, lines: blockLines(block), start: block.start };
  }

  /** VcsSelectionHistoryDialog.updateDiff for the selected rows [first, last]. */
  private _diff(requestId: number, first: number, last: number): ExtensionToWebviewMessage {
    const count = this._revisions.length;
    const revIndex1 = last + 1;
    const revIndex2 = first;
    if (revIndex1 >= count && revIndex2 >= count) return { type: "selection-history-diff", requestId };
    const left = this._side(revIndex1);
    const right = this._side(revIndex2);
    if (left && right) {
      return { type: "selection-history-diff", requestId, left, right, fragments: diffBlocks(left.lines, right.lines) };
    }
    // LoadingDiffRequest / MessageDiffRequest(canNoLoadMessage).
    return { type: "selection-history-diff", requestId, message: this._loading ? "Loading…" : (this._error ?? "Cannot load revision contents") };
  }

  private async _onMessage(msg: WebviewToExtensionMessage): Promise<void> {
    switch (msg.type) {
      case "selection-history-ready":
        this._ready = true;
        this._postState();
        break;
      case "selection-history-diff-request":
        this._post(this._diff(msg.requestId, msg.first, msg.last));
        break;
      case "selection-history-changes-only":
        this._changesOnly = msg.value;
        await this._host.memento?.update(CHANGES_ONLY_KEY, msg.value);
        this._postState();
        break;
      case "selection-history-action":
        await this._runAction(msg.action, msg.first, msg.last);
        break;
    }
  }

  private _uri(index: number): vscode.Uri {
    const { service, filePath } = this._target;
    const revision = this._revisions[index];
    if (!revision) return GitFileContentProvider.createUri(filePath, "__empty__", service.workspaceRoot);
    if (!revision.hash) return vscode.Uri.file(path.join(service.workspaceRoot, filePath));
    return GitFileContentProvider.createUri(revision.path, revision.hash, service.workspaceRoot);
  }

  private _label(index: number): string {
    const revision = this._revisions[index];
    if (!revision) return "Base version";
    return revision.hash ? revision.hash.substring(0, 8) : "Local Changes";
  }

  private async _runAction(action: string, first: number, last: number): Promise<void> {
    const { service, filePath } = this._target;
    const revision = this._revisions[first];
    if (!revision) return;
    const name = path.posix.basename(filePath);
    switch (action) {
      case "compare": {
        // MyDiffAction: the revision below the selection against its first row (showDiffForOne / ForTwo).
        const before = last + 1;
        await executeDiff(this._uri(before), this._uri(first), `${name} (${this._label(before)} ↔ ${this._label(first)})`);
        break;
      }
      case "compareWithLocal":
        // MyDiffAfterWithLocalAction: the selected revision against the local file.
        if (!revision.hash) return;
        await executeDiff(this._uri(first), this._uri(0), `${name} (${this._label(first)} ↔ Local Changes)`);
        break;
      case "showAllAffected":
        if (revision.hash) this._host.showAffectedFiles(service, revision.hash);
        break;
      case "copyRevision": {
        // CopyRevisionNumberAction: the selected revisions, newest last, separated by spaces.
        const hashes = this._revisions.slice(first, last + 1).map((item) => item.hash).filter(Boolean).reverse();
        if (hashes.length > 0) await vscode.env.clipboard.writeText(hashes.join(" "));
        break;
      }
      case "showInLog":
        if (revision.hash) await this._host.showInLog(service, revision.hash);
        break;
    }
  }

  private _dispose(): void {
    this._disposed = true;
    if (this._postTimer) clearTimeout(this._postTimer);
    while (this._disposables.length) this._disposables.pop()?.dispose();
  }

  private _getHtml(webview: vscode.Webview): string {
    const nonce = getNonce();
    const asset = (...segments: string[]) =>
      webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, "dist", "webview", ...segments));
    const initJson = JSON.stringify({
      filePath: this._target.filePath,
      dateFormat: this._host.dateFormat(),
    }).replace(/</g, "\\u003c");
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
  <link href="${asset("git-log", "index.css")}" rel="stylesheet">
  <title>History for Selection</title>
</head>
<body class="ig-selection-history-panel">
  <div id="root"></div>
  <script nonce="${nonce}">window.__IG_SELECTION_HISTORY__ = ${initJson};</script>
  <script nonce="${nonce}" src="${asset("git-log", "index.js")}"></script>
</body>
</html>`;
  }
}
