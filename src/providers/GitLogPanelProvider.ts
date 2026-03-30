import * as vscode from "vscode";
import { GitService } from "../git/GitService";
import { GraphBuilder } from "../git/GraphBuilder";
import {
  GitLogWebviewMessage,
  GitLogExtensionMessage,
  LogFilter,
} from "../types";
import { getNonce, getWebviewUri } from "../utils/webview";

export class GitLogPanelProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "intellijGit.gitLog";
  private _view?: vscode.WebviewView;
  private _disposables: vscode.Disposable[] = [];
  private _allCommits: import("../types").CommitInfo[] = [];

  constructor(
    private readonly _extensionUri: vscode.Uri,
    private readonly _gitService: GitService,
  ) {
    // Listen for git changes and refresh
    this._disposables.push(
      this._gitService.onDidChange(() => {
        this.sendRefresh();
      }),
    );
  }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ): void {
    this._view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, "dist")],
    };

    webviewView.webview.html = this._getHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage(
      (message: GitLogWebviewMessage) => this._handleMessage(message),
      undefined,
      this._disposables,
    );
  }

  private _getHtml(webview: vscode.Webview): string {
    const nonce = getNonce();
    const scriptUri = getWebviewUri(webview, this._extensionUri, [
      "dist",
      "webview",
      "git-log",
      "index.js",
    ]);
    const styleUri = getWebviewUri(webview, this._extensionUri, [
      "dist",
      "webview",
      "git-log",
      "index.css",
    ]);

    return /*html*/ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${webview.cspSource};">
  <link href="${styleUri}" rel="stylesheet">
  <title>Git Log</title>
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  private async _handleMessage(message: GitLogWebviewMessage): Promise<void> {
    switch (message.type) {
      case "ready":
      case "refresh":
        await this._loadInitialData();
        break;

      case "fetch-log":
        await this._fetchLog(message.filter);
        break;

      case "fetch-more-log":
        await this._fetchMoreLog(message.skip, message.filter);
        break;

      case "select-commit":
        await this._selectCommit(message.hash);
        break;

      case "open-diff":
        await this._openDiff(message.hash, message.filePath);
        break;

      case "open-file-at-commit":
        await this._openFileAtCommit(message.hash, message.filePath);
        break;

      case "checkout-branch":
        await this._runGitAction(() => this._gitService.checkout(message.name));
        break;

      case "checkout-commit":
        await this._runGitAction(() => this._gitService.checkout(message.hash));
        break;

      case "create-branch":
        await this._runGitAction(() =>
          this._gitService.createBranch(message.name, message.fromHash),
        );
        break;

      case "create-tag":
        await this._runGitAction(() =>
          this._gitService.createTag(
            message.name,
            message.hash,
            message.message,
          ),
        );
        break;

      case "cherry-pick":
        await this._runGitAction(() =>
          this._gitService.cherryPick(message.hashes),
        );
        break;

      case "revert-commit":
        await this._runGitAction(() =>
          this._gitService.revertCommit(message.hash),
        );
        break;

      case "reset-to-commit":
        await this._runGitAction(() =>
          this._gitService.resetToCommit(message.hash, message.mode),
        );
        break;

      case "copy-text":
        await vscode.env.clipboard.writeText(message.text);
        break;

      case "show-file-history":
        await this._fetchLog({ path: message.filePath });
        break;

      case "diff-with-local":
        await this._diffWithLocal(message.hash, message.filePath);
        break;

      case "fetch-branches":
        await this._loadBranches();
        break;

      case "rename-branch":
        await this._runGitAction(() =>
          this._gitService.renameBranch(message.oldName, message.newName),
        );
        break;

      case "delete-branch":
        if (message.remote) {
          await this._runGitAction(() =>
            this._gitService.deleteRemoteBranch(message.remote!, message.name),
          );
        } else {
          await this._runGitAction(() =>
            this._gitService.deleteBranch(message.name),
          );
        }
        break;

      case "merge-branch":
        await this._runGitAction(() =>
          this._gitService.mergeBranch(message.name),
        );
        break;

      case "rebase-onto":
        await this._runGitAction(() =>
          this._gitService.rebaseOnto(message.name),
        );
        break;

      case "push-branch":
        await this._runGitAction(() =>
          this._gitService.pushBranch(message.name),
        );
        break;

      case "rebase-interactive":
        // Interactive rebase is not yet supported in the webview
        this._postMessage({ type: "info", message: "Interactive rebase is not supported yet" });
        break;

      case "compare-with-current":
        await this._compareWithCurrent(message.name);
        break;
    }
  }

  private async _loadInitialData(): Promise<void> {
    await Promise.all([this._fetchLog({}), this._loadBranches(), this._loadAuthors()]);
  }

  private async _fetchLog(filter: LogFilter): Promise<void> {
    const { commits, total, hasMore } = await this._gitService.getLog(filter);
    this._allCommits = commits;
    this._postMessage({ type: "log-loaded", commits, total, hasMore });
  }

  private async _fetchMoreLog(skip: number, filter: LogFilter): Promise<void> {
    const result = await this._gitService.getLog({ ...filter, skip });
    // Rebuild graph from all accumulated commits for continuity
    const allRaw = [...this._allCommits, ...result.commits];
    const allWithGraph = GraphBuilder.buildGraph(allRaw);
    const newCommits = allWithGraph.slice(this._allCommits.length);
    this._allCommits = allWithGraph;
    this._postMessage({
      type: "more-log-loaded",
      commits: newCommits,
      hasMore: result.hasMore,
    });
  }

  private async _selectCommit(hash: string): Promise<void> {
    const files = await this._gitService.getCommitFiles(hash);
    const commit = await this._gitService.getCommitInfo(hash);
    if (commit) {
      this._postMessage({ type: "commit-detail", commit, files });
    }
  }

  private async _loadBranches(): Promise<void> {
    const [branches, tags] = await Promise.all([
      this._gitService.getBranches(),
      this._gitService.getTags(),
    ]);
    this._postMessage({
      type: "branches-loaded",
      local: branches.local,
      remote: branches.remote,
      tags,
      current: branches.current,
    });
  }

  private async _loadAuthors(): Promise<void> {
    const authors = await this._gitService.getAuthors();
    this._postMessage({ type: "authors-loaded", authors });
  }

  private async _openDiff(hash: string, filePath: string): Promise<void> {
    const commit = await this._gitService.getCommitInfo(hash);
    const hasParent = commit && commit.parents.length > 0;
    const leftUri = hasParent
      ? vscode.Uri.parse(`intellij-git://show/${hash}~1/${filePath}`)
      : vscode.Uri.parse(`intellij-git://show/4b825dc642cb6eb9a060e54bf8d69288fbee4904/${filePath}`);
    const rightUri = vscode.Uri.parse(
      `intellij-git://show/${hash}/${filePath}`,
    );
    const title = `${filePath} (${hash.substring(0, 8)})`;
    await vscode.commands.executeCommand(
      "vscode.diff",
      leftUri,
      rightUri,
      title,
    );
  }

  private async _openFileAtCommit(
    hash: string,
    filePath: string,
  ): Promise<void> {
    const uri = vscode.Uri.parse(`intellij-git://show/${hash}/${filePath}`);
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { preview: true });
  }

  private async _diffWithLocal(hash: string, filePath: string): Promise<void> {
    const leftUri = vscode.Uri.parse(`intellij-git://show/${hash}/${filePath}`);
    const rightUri = vscode.Uri.joinPath(
      vscode.Uri.file(this._gitService.workspaceRoot),
      filePath,
    );
    const title = `${filePath} (${hash.substring(0, 8)} ↔ Local)`;
    await vscode.commands.executeCommand(
      "vscode.diff",
      leftUri,
      rightUri,
      title,
    );
  }

  private async _compareWithCurrent(branchName: string): Promise<void> {
    try {
      const current = await this._gitService.getCurrentBranch();
      const result = await this._gitService.getLog({
        branch: `${current}...${branchName}`,
        maxCount: 200,
      });
      this._postMessage({
        type: "log-loaded",
        commits: result.commits,
        total: result.total,
        hasMore: result.hasMore,
      });
    } catch (e: any) {
      this._postMessage({ type: "error", message: e.message });
    }
  }

  private async _runGitAction(action: () => Promise<void>): Promise<void> {
    try {
      await action();
      await this._loadInitialData();
      this._postMessage({ type: "refresh-complete" });
    } catch (e: any) {
      this._postMessage({
        type: "error",
        message: e.message || "Git operation failed",
      });
    }
  }

  private sendRefresh(): void {
    // When git changes are detected, notify the webview to re-fetch data
    if (this._view) {
      this._postMessage({ type: "refresh-complete" });
    }
  }

  public filterByFile(filePath: string): void {
    this._postMessage({ type: "filter-by-file", filePath });
  }

  private _postMessage(message: GitLogExtensionMessage): void {
    this._view?.webview.postMessage(message);
  }

  dispose(): void {
    for (const d of this._disposables) {
      d.dispose();
    }
  }
}
