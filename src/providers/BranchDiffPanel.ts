import * as vscode from "vscode";
import * as path from "path";
import { GitService } from "../git/GitService";
import { GitFileContentProvider } from "./GitFileContentProvider";
import { getFromRevision } from "./getFromRevision";
import { getNonce } from "../utils/nonce";
import {
  ExtensionToWebviewMessage,
  FileChange,
  WebviewToExtensionMessage,
} from "../types";

/**
 * IntelliJ GitShowDiffWithBranchPanel ("Show Diff with Working Tree") and
 * GitBrancher.showDiff ("Show Files Diff" between two branch heads): a tab
 * with the files that differ, opened next to the editors. Reuses the git-log
 * webview bundle in a diff-only mode.
 */
export class BranchDiffPanel {
  private static readonly _viewType = "intellijGit.branchDiff";
  private static readonly _panels = new Map<string, BranchDiffPanel>();

  private readonly _panel: vscode.WebviewPanel;
  private readonly _disposables: vscode.Disposable[] = [];
  private readonly _workspaceRoot: string;
  private _disposed = false;
  private _generation = 0;
  /** The last loaded comparison: Get from Branch maps selected paths to its changes. */
  private _files: FileChange[] = [];

  /** @param otherBranch undefined compares `branch` with the working tree. */
  static show(
    extensionUri: vscode.Uri,
    gitService: GitService,
    branch: string,
    otherBranch?: string,
  ): void {
    const key = JSON.stringify([gitService.workspaceRoot, branch, otherBranch ?? null]);
    const existing = BranchDiffPanel._panels.get(key);
    if (existing) {
      existing._panel.reveal(vscode.ViewColumn.One);
      void existing._load();
      return;
    }
    BranchDiffPanel._panels.set(key, new BranchDiffPanel(extensionUri, gitService, branch, otherBranch, key));
  }

  /** show.diff.between.dialog.title / git.log.diff.handler.changes.between.revisions.title */
  static title(branch: string, otherBranch?: string): string {
    return otherBranch
      ? `Changes Between ${branch} and ${otherBranch}`
      : `Changes Between ${branch} and Current Working Tree`;
  }

  private constructor(
    private readonly _extensionUri: vscode.Uri,
    private readonly _gitService: GitService,
    private readonly _branch: string,
    private readonly _otherBranch: string | undefined,
    private readonly _key: string,
  ) {
    this._workspaceRoot = _gitService.workspaceRoot;
    this._panel = vscode.window.createWebviewPanel(
      BranchDiffPanel._viewType,
      BranchDiffPanel.title(_branch, _otherBranch),
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(_extensionUri, "dist")],
      },
    );
    this._panel.webview.html = this._getHtml(this._panel.webview);
    this._disposables.push(
      this._panel.webview.onDidReceiveMessage((msg: WebviewToExtensionMessage) =>
        this._onMessage(msg).catch((error: any) => {
          if (this._disposed) return;
          vscode.window.showErrorMessage(`Operation failed: ${error?.message ?? error}`);
        }),
      ),
    );
    this._panel.onDidDispose(() => this._dispose(), null, this._disposables);
  }

  private async _onMessage(msg: WebviewToExtensionMessage): Promise<void> {
    if (this._disposed) return;
    switch (msg.type) {
      case "webview-ready":
      case "fetch-branch-diff":
        await this._load();
        break;
      case "open-diff": {
        if (!msg.leftRef || !msg.rightRef) break;
        const uriFor = (ref: string, filePath: string) =>
          ref === "__working__"
            ? vscode.Uri.file(path.join(this._workspaceRoot, filePath))
            : GitFileContentProvider.createUri(filePath, ref, this._workspaceRoot);
        await vscode.commands.executeCommand(
          "vscode.diff",
          uriFor(msg.leftRef, msg.leftFilePath || msg.filePath),
          uriFor(msg.rightRef, msg.rightFilePath || msg.filePath),
          msg.title || msg.filePath,
        );
        break;
      }
      case "open-file-in-editor":
        await vscode.commands.executeCommand(
          "vscode.open",
          vscode.Uri.file(path.join(this._workspaceRoot, msg.path)),
        );
        break;
      case "copy-file-path":
        await vscode.env.clipboard.writeText(
          msg.relative ? msg.path : path.join(this._workspaceRoot, msg.path),
        );
        break;
      case "get-from-branch":
        await this._getFromBranch(msg.filePaths);
        break;
    }
  }

  private async _load(): Promise<void> {
    if (this._disposed) return;
    const generation = ++this._generation;
    let files: FileChange[] = [];
    let error: string | undefined;
    let current = "";
    try {
      files = this._otherBranch
        ? await this._gitService.compareBranches(this._branch, this._otherBranch)
        : await this._gitService.compareWithWorkingTree(this._branch);
      current = await this._gitService.getCurrentBranch();
      if (current === "HEAD") {
        current = (await this._gitService.git(["rev-parse", "--short", "HEAD"])).trim();
      }
    } catch (e: any) {
      // show.diff.between.dialog.could.not.load.diff.with.branch.error
      error = `Could not load diff with ${this._branch}: ${e?.message ?? e}`;
    }
    if (this._disposed || generation !== this._generation) return;
    this._files = files;
    this._post({ type: "branch-diff-loaded", branch: this._branch, current, files, error });
  }

  /** CompareBranchesDiffPanel "Get from Branch": take the branch version of files. */
  private async _getFromBranch(filePaths: string[]): Promise<void> {
    if (filePaths.length === 0 || this._otherBranch) return;
    // `git diff <branch>`: the old side is the branch, the new side the working tree.
    const changes = filePaths.map((filePath) => {
      const file = this._files.find((candidate) => candidate.path === filePath);
      if (!file) return { currentPath: filePath, branchPath: filePath };
      return {
        currentPath: file.status === "deleted" ? undefined : file.path,
        branchPath: file.status === "added" ? undefined : file.oldPath ?? file.path,
      };
    });
    const touched = [...new Set(changes.flatMap((c) => [c.currentPath, c.branchPath]).filter((p): p is string => !!p))];
    await getFromRevision(this._gitService, this._branch, touched, {
      // compare.branches.diff.panel.get.from.branch.title / can.not.copy.changes.error
      title: `Get from Branch '${this._branch}'`,
      errorTitle: "Cannot Copy Changes",
      apply: () => this._gitService.getFilesFromBranch(this._branch, changes),
    });
    await this._load();
  }

  private _post(message: ExtensionToWebviewMessage): void {
    if (this._disposed) return;
    void this._panel.webview.postMessage(message);
  }

  private _dispose(): void {
    this._disposed = true;
    BranchDiffPanel._panels.delete(this._key);
    while (this._disposables.length) this._disposables.pop()?.dispose();
  }

  private _getHtml(webview: vscode.Webview): string {
    const nonce = getNonce();
    const asset = (...segments: string[]) =>
      webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, "dist", "webview", ...segments));
    const initJson = JSON.stringify({ branch: this._branch, otherBranch: this._otherBranch ?? null })
      .replace(/</g, "\\u003c");
    const title = BranchDiffPanel.title(this._branch, this._otherBranch)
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
  <link href="${asset("codicons", "codicon.css")}" rel="stylesheet">
  <link href="${asset("git-log", "index.css")}" rel="stylesheet">
  <title>${title}</title>
</head>
<body class="ig-branch-diff-panel">
  <div id="root"></div>
  <script nonce="${nonce}">window.__IG_BRANCH_DIFF__ = ${initJson};</script>
  <script nonce="${nonce}" src="${asset("git-log", "index.js")}"></script>
</body>
</html>`;
  }
}
