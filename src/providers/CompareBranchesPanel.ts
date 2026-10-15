import * as vscode from "vscode";
import * as path from "path";
import { GitService } from "../git/GitService";
import { GitFileContentProvider } from "./GitFileContentProvider";
import { getFromRevision } from "./getFromRevision";
import { getNonce } from "../utils/nonce";
import {
  ExtensionToWebviewMessage,
  WebviewToExtensionMessage,
} from "../types";

/**
 * Editor-area webview panel that mirrors IntelliJ's "Compare with 'X'" view —
 * a full-width tab opened in the main editor column with a split log of the
 * commits diverged between two branches. Reuses the bundled git-log webview
 * assets but switches it into a compare-only chrome via a window flag.
 */
export class CompareBranchesPanel {
  private static readonly _viewType = "intellijGit.compareBranches";
  private static readonly _panels = new Map<string, CompareBranchesPanel>();

  private readonly _panel: vscode.WebviewPanel;
  private readonly _disposables: vscode.Disposable[] = [];
  private readonly _workspaceRoot: string;
  private _disposed = false;
  private _compareGeneration = 0;
  /** Paths filter of each pane (VcsLogClassicFilterUi structure filter). */
  private readonly _paths = { top: "", bottom: "" };
  private readonly _pathRequests = { top: 0, bottom: 0 };
  /** The paths whose commits the webview shows (_paths may hold pending requests). */
  private readonly _shownPaths = { top: "", bottom: "" };
  /** The webview's number of the latest Paths request per pane. */
  private readonly _webviewRequestIds: { top?: number; bottom?: number } = {};

  static show(
    extensionUri: vscode.Uri,
    gitService: GitService,
    branch: string,
    otherBranch: string,
  ): void {
    const key = CompareBranchesPanel._key(
      gitService.workspaceRoot,
      branch,
      otherBranch,
    );
    const existing = CompareBranchesPanel._panels.get(key);
    if (existing) {
      existing._panel.reveal(vscode.ViewColumn.One);
      void existing._loadCompareData();
      return;
    }
    new CompareBranchesPanel(extensionUri, gitService, branch, otherBranch);
  }

  /** GitCompareBranchesUi.getEditorTabName: "Compare: <branch> and <other>". */
  private static _title(branch: string, otherBranch: string): string {
    return `Compare: ${branch} and ${otherBranch}`;
  }

  private static _key(
    workspaceRoot: string,
    branch: string,
    otherBranch: string,
  ): string {
    return JSON.stringify([workspaceRoot, branch, otherBranch]);
  }

  private constructor(
    private readonly _extensionUri: vscode.Uri,
    private readonly _gitService: GitService,
    private readonly _branch: string,
    private readonly _otherBranch: string,
  ) {
    this._workspaceRoot = _gitService.workspaceRoot;
    this._panel = vscode.window.createWebviewPanel(
      CompareBranchesPanel._viewType,
      CompareBranchesPanel._title(_branch, _otherBranch),
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(_extensionUri, "dist")],
      },
    );

    this._panel.webview.html = this._getHtml(this._panel.webview);
    this._wireMessages();

    this._panel.onDidDispose(() => this._dispose(), null, this._disposables);

    CompareBranchesPanel._panels.set(
      CompareBranchesPanel._key(
        this._workspaceRoot,
        this._branch,
        this._otherBranch,
      ),
      this,
    );
  }

  private _wireMessages(): void {
    this._disposables.push(
      this._panel.webview.onDidReceiveMessage(
        async (msg: WebviewToExtensionMessage) => {
          if (this._disposed) return;
          try {
          switch (msg.type) {
          case "webview-ready":
            await this._loadCompareData();
            break;
          case "fetch-commit-detail":
            try {
              const { commits } = await this._gitService.getCommitDetail(
                msg.hash,
              );
              const commit = commits[0];
              if (!commit) throw new Error("Commit not found");
              const files = await this._gitService.getCommitFiles(msg.hash);
              this._post({
                type: "commit-detail-loaded",
                commit,
                files,
                requestId: msg.requestId,
              });
            } catch (e: any) {
              this._post({
                type: "commit-detail-error",
                hash: msg.hash,
                requestId: msg.requestId,
                message: `Failed to load commit: ${e.message}`,
              });

            }
            break;
          case "fetch-branches-containing":
            try {
              const branches =
                await this._gitService.getBranchesContaining(msg.hash);
              this._post({
                type: "branches-containing-loaded",
                hash: msg.hash,
                branches,
              });
            } catch {
              this._post({
                type: "branches-containing-loaded",
                hash: msg.hash,
                branches: [],
              });
            }
            break;
          case "open-diff": {
            let leftRef = msg.leftRef;
            let rightRef = msg.rightRef;
            if (!leftRef || !rightRef) {
              if (!msg.hash) break;
              const { commits } = await this._gitService.getCommitDetail(
                msg.hash,
              );
              const commit = commits[0];
              rightRef = msg.hash;
              leftRef = commit?.parents[0] || "__empty__";
            }
            if (this._disposed) return;
            const leftPath = msg.leftFilePath || msg.filePath;
            const rightPath = msg.rightFilePath || msg.filePath;
            const leftUri = GitFileContentProvider.createUri(
              leftPath,
              leftRef,
              this._workspaceRoot,
            );
            const rightUri = rightRef === "__working__"
              ? vscode.Uri.file(path.join(this._workspaceRoot, rightPath))
              : GitFileContentProvider.createUri(
                  rightPath,
                  rightRef,
                  this._workspaceRoot,
                );
            const title =
              msg.title ||
              `${msg.filePath} (${leftRef === "__empty__" ? "Initial" : leftRef.substring(0, 8)} ↔ ${rightRef.substring(0, 8)})`;
            await vscode.commands.executeCommand(
              "vscode.diff",
              leftUri,
              rightUri,
              title,
            );
            break;
          }
          case "copy-to-clipboard":
            await vscode.env.clipboard.writeText(msg.text);
            break;
          case "compare-with-local": {
            // Vcs.ShowDiffWithLocal: every file differing from the working tree.
            const files = await this._gitService.compareWithWorkingTree(msg.hash);
            if (this._disposed) return;
            this._post({
              type: "compare-commits-loaded",
              hash1: msg.hash,
              hash2: "__working__",
              files,
            });
            break;
          }
          case "extract-changes-from-commit":
            await getFromRevision(this._gitService, msg.hash, msg.filePaths);
            break;
          case "compare-with-current":
            // Refresh button — re-run the compare against same branches.
            await this._loadCompareData();
            break;
          case "compare-pane-path-filter": {
            const requestedPath = msg.path.trim();
            this._paths[msg.pane] = requestedPath;
            this._webviewRequestIds[msg.pane] = msg.requestId;
            const range = msg.pane === "top"
              ? `${this._otherBranch}..${this._branch}`
              : `${this._branch}..${this._otherBranch}`;
            const generation = this._compareGeneration;
            // A later filter of the same pane supersedes this one.
            const request = ++this._pathRequests[msg.pane];
            const current = () =>
              !this._disposed && generation === this._compareGeneration && request === this._pathRequests[msg.pane];
            let result: Awaited<ReturnType<GitService["compareRangeCommits"]>>;
            try {
              result = await this._gitService.compareRangeCommits(range, requestedPath || undefined);
            } catch (error: any) {
              if (!current()) return;
              const message = `Compare failed: ${error?.message ?? error}`;
              this._failPathRequest(msg.pane, message);
              vscode.window.showErrorMessage(message);
              return;
            }
            if (!current()) return;
            this._paths[msg.pane] = requestedPath;
            this._shownPaths[msg.pane] = requestedPath;
            this._post({
              type: "compare-pane-commits-loaded",
              pane: msg.pane,
              path: requestedPath,
              commits: result.commits,
              ...(result.truncated ? { truncated: true } : {}),
              ...(msg.requestId !== undefined ? { requestId: msg.requestId } : {}),
            });
            break;
          }
          // ── File context menu actions (mirrored from GitLogPanelProvider) ──
          // The compare webview is its own message channel, so the main
          // provider's handlers don't reach it. We re-implement the file-only
          // ones here so right-click actions in the detail file list work.
          case "open-file-readonly": {
            const uri = GitFileContentProvider.createUri(
              msg.filePath,
              msg.hash,
              this._workspaceRoot,
            );
            await vscode.commands.executeCommand("vscode.open", uri);
            break;
          }
          case "diff-with-local": {
            const leftUri = GitFileContentProvider.createUri(
              msg.filePath,
              msg.hash,
              this._workspaceRoot,
            );
            const absPath = path.join(this._workspaceRoot, msg.filePath);
            const rightUri = vscode.Uri.file(absPath);
            const title = `${msg.filePath} (${msg.hash.substring(0, 8)} ↔ Local)`;
            await vscode.commands.executeCommand(
              "vscode.diff",
              leftUri,
              rightUri,
              title,
            );
            break;
          }
          case "show-file-history": {
            // Delegate to the bottom-panel provider via VSCode command — keeps
            // file-history mode owned by a single channel.
            await vscode.commands.executeCommand(
              "intellijGit.showFileHistory",
              msg.filePath,
              this._workspaceRoot,
            );
            break;
          }
          case "copy-file-path": {
            const copyPath = msg.relative
              ? msg.path
              : path.join(this._workspaceRoot, msg.path);
            await vscode.env.clipboard.writeText(copyPath);
            break;
          }
          case "ignore-file":
            try {
              await this._gitService.ignoreFile(msg.path);
              vscode.window.showInformationMessage(
                `Added '${msg.path}' to .gitignore`,
              );
            } catch (e: any) {
              vscode.window.showErrorMessage(`Ignore failed: ${e.message}`);
            }
            break;
          }
          } catch (error: any) {
            if (this._disposed) return;
            this._post({ type: "error", message: `Operation failed: ${error.message}` });
            vscode.window.showErrorMessage(`Operation failed: ${error.message}`);
          }
        },
      ),
    );
  }

  private async _loadCompareData(): Promise<void> {
    if (this._disposed) return;
    const generation = ++this._compareGeneration;
    const pathRequests = { ...this._pathRequests };
    this._post({ type: "loading", loading: true });
    try {
      const { onlyInBranch, onlyInOther, truncatedBranch, truncatedOther } =
        this._paths.top || this._paths.bottom
          ? await this._gitService.compareBranchCommits(this._branch, this._otherBranch, 5000, {
              branch: this._paths.top || undefined,
              other: this._paths.bottom || undefined,
            })
          : await this._gitService.compareBranchCommits(this._branch, this._otherBranch);
      if (this._disposed || generation !== this._compareGeneration) return;
      // A pane filter changed meanwhile: these lists use the old paths.
      if (pathRequests.top !== this._pathRequests.top || pathRequests.bottom !== this._pathRequests.bottom) {
        void this._loadCompareData();
        return;
      }
      this._post({
        type: "compare-branch-commits-loaded",
        branch: this._branch,
        otherBranch: this._otherBranch,
        onlyInBranch,
        onlyInOther,
        ...(truncatedBranch ? { truncatedBranch } : {}),
        ...(truncatedOther ? { truncatedOther } : {}),
        topPath: this._paths.top,
        bottomPath: this._paths.bottom,
      });
      this._shownPaths.top = this._paths.top;
      this._shownPaths.bottom = this._paths.bottom;
    } catch (e: any) {
      if (this._disposed || generation !== this._compareGeneration) return;
      // The reload superseded the pane requests sent before it started: they
      // fail with it. A request sent after it still runs and keeps its path.
      for (const pane of ["top", "bottom"] as const) {
        if (this._pathRequests[pane] === pathRequests[pane]) this._failPathRequest(pane, `Compare failed: ${e.message}`);
      }
      this._post({ type: "error", message: `Compare failed: ${e.message}` });
      vscode.window.showErrorMessage(`Compare failed: ${e.message}`);
    } finally {
      if (generation === this._compareGeneration) this._post({ type: "loading", loading: false });
    }
  }

  /**
   * The pane keeps the commits it shows: later reloads use their path again,
   * and the webview may retry the failed path.
   */
  private _failPathRequest(pane: "top" | "bottom", message: string): void {
    this._paths[pane] = this._shownPaths[pane];
    this._post({ type: "compare-pane-commits-failed", pane, requestId: this._webviewRequestIds[pane], message });
  }

  private _post(message: ExtensionToWebviewMessage): void {
    if (this._disposed) return;
    void this._panel.webview.postMessage(message);
  }

  private _dispose(): void {
    this._disposed = true;
    CompareBranchesPanel._panels.delete(
      CompareBranchesPanel._key(
        this._workspaceRoot,
        this._branch,
        this._otherBranch,
      ),
    );
    while (this._disposables.length) {
      this._disposables.pop()?.dispose();
    }
  }

  private _getHtml(webview: vscode.Webview): string {
    const nonce = getNonce();
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(
        this._extensionUri,
        "dist",
        "webview",
        "git-log",
        "index.js",
      ),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(
        this._extensionUri,
        "dist",
        "webview",
        "git-log",
        "index.css",
      ),
    );
    const codiconsUri = webview.asWebviewUri(
      vscode.Uri.joinPath(
        this._extensionUri,
        "dist",
        "webview",
        "codicons",
        "codicon.css",
      ),
    );

    const initJson = JSON.stringify({
      branch: this._branch,
      otherBranch: this._otherBranch,
    }).replace(/</g, "\\u003c");
    const title = CompareBranchesPanel._title(this._branch, this._otherBranch)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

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
  <link href="${codiconsUri}" rel="stylesheet">
  <link href="${styleUri}" rel="stylesheet">
  <title>${title}</title>
</head>
<body class="ig-compare-panel">
  <div id="root"></div>
  <script nonce="${nonce}">window.__IG_COMPARE__ = ${initJson};</script>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
