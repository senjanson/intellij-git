import * as vscode from "vscode";
import { GitService } from "../git/GitService";
import {
  CommitPanelWebviewMessage,
  CommitPanelExtensionMessage,
} from "../types";
import { getNonce, getWebviewUri } from "../utils/webview";

export class CommitPanelProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "intellijGit.commitPanel";
  private _view?: vscode.WebviewView;
  private _disposables: vscode.Disposable[] = [];

  constructor(
    private readonly _extensionUri: vscode.Uri,
    private readonly _gitService: GitService,
  ) {
    this._disposables.push(
      this._gitService.onDidChange(() => this._refreshStatus()),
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
      (message: CommitPanelWebviewMessage) => this._handleMessage(message),
      undefined,
      this._disposables,
    );
  }

  private _getHtml(webview: vscode.Webview): string {
    const nonce = getNonce();
    const scriptUri = getWebviewUri(webview, this._extensionUri, [
      "dist",
      "webview",
      "commit-panel",
      "index.js",
    ]);
    const styleUri = getWebviewUri(webview, this._extensionUri, [
      "dist",
      "webview",
      "commit-panel",
      "index.css",
    ]);

    return /*html*/ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${webview.cspSource};">
  <link href="${styleUri}" rel="stylesheet">
  <title>Commit</title>
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  private async _handleMessage(
    message: CommitPanelWebviewMessage,
  ): Promise<void> {
    switch (message.type) {
      case "ready":
      case "refresh":
        await this._refreshStatus();
        break;

      case "stage-file":
        await this._gitService.stageFile(message.path);
        await this._refreshStatus();
        break;

      case "stage-all":
        await this._gitService.stageAll();
        await this._refreshStatus();
        break;

      case "unstage-file":
        await this._gitService.unstageFile(message.path);
        await this._refreshStatus();
        break;

      case "unstage-all":
        await this._gitService.unstageAll();
        await this._refreshStatus();
        break;

      case "discard-file": {
        const confirm = await vscode.window.showWarningMessage(
          `Discard changes to ${message.path}?`,
          { modal: true },
          "Discard",
        );
        if (confirm === "Discard") {
          await this._gitService.discardFile(message.path);
          await this._refreshStatus();
        }
        break;
      }

      case "open-diff": {
        if (message.staged) {
          const leftUri = vscode.Uri.parse(
            `intellij-git://index/${message.path}`,
          );
          const rightUri = vscode.Uri.parse(
            `intellij-git://staged/${message.path}`,
          );
          await vscode.commands.executeCommand(
            "vscode.diff",
            leftUri,
            rightUri,
            `${message.path} (Staged)`,
          );
        } else {
          const leftUri = vscode.Uri.parse(
            `intellij-git://staged/${message.path}`,
          );
          const rightUri = vscode.Uri.joinPath(
            vscode.Uri.file(this._gitService.workspaceRoot),
            message.path,
          );
          await vscode.commands.executeCommand(
            "vscode.diff",
            leftUri,
            rightUri,
            `${message.path} (Working)`,
          );
        }
        break;
      }

      case "commit":
        try {
          const hash = await this._gitService.commit(
            message.message,
            message.noVerify,
            message.amend,
          );
          this._postMessage({ type: "commit-success", hash });
          await this._refreshStatus();
        } catch (e: any) {
          this._postMessage({ type: "error", message: e.message });
        }
        break;

      case "commit-and-push":
        try {
          const hash = await this._gitService.commitAndPush(
            message.message,
            message.noVerify,
            message.amend,
          );
          this._postMessage({ type: "commit-success", hash });
          this._postMessage({
            type: "info",
            message: "Committed and pushed successfully",
          });
          await this._refreshStatus();
        } catch (e: any) {
          this._postMessage({ type: "error", message: e.message });
        }
        break;

      case "get-commit-history": {
        const messages = await this._gitService.getRecentCommitMessages();
        this._postMessage({ type: "commit-history", messages });
        break;
      }

      case "get-last-commit-message": {
        const msg = await this._gitService.getLastCommitMessage();
        this._postMessage({ type: "last-commit-message", message: msg });
        break;
      }

      case "stash-save":
        try {
          await this._gitService.stashSave(message.message);
          this._postMessage({ type: "info", message: "Changes stashed" });
          await this._refreshStatus();
          const stashesAfterSave = await this._gitService.stashList();
          this._postMessage({ type: "stash-list-loaded", stashes: stashesAfterSave });
        } catch (e: any) {
          this._postMessage({ type: "error", message: e.message });
        }
        break;

      case "stash-pop":
        try {
          await this._gitService.stashPop(message.index);
          this._postMessage({ type: "info", message: "Stash applied and removed" });
          await this._refreshStatus();
          const stashesAfterPop = await this._gitService.stashList();
          this._postMessage({ type: "stash-list-loaded", stashes: stashesAfterPop });
        } catch (e: any) {
          this._postMessage({ type: "error", message: e.message });
        }
        break;

      case "stash-apply":
        try {
          await this._gitService.stashApply(message.index);
          this._postMessage({ type: "info", message: "Stash applied" });
          await this._refreshStatus();
        } catch (e: any) {
          this._postMessage({ type: "error", message: e.message });
        }
        break;

      case "stash-drop":
        try {
          await this._gitService.stashDrop(message.index);
          this._postMessage({ type: "info", message: "Stash dropped" });
          const stashesAfterDrop = await this._gitService.stashList();
          this._postMessage({ type: "stash-list-loaded", stashes: stashesAfterDrop });
        } catch (e: any) {
          this._postMessage({ type: "error", message: e.message });
        }
        break;

      case "stash-list": {
        const stashes = await this._gitService.stashList();
        this._postMessage({ type: "stash-list-loaded", stashes });
        break;
      }

      case "shelve-files":
        this._postMessage({ type: "info", message: "Shelve is not yet implemented" });
        break;
    }
  }

  private async _refreshStatus(): Promise<void> {
    const [status, branch, aheadBehind] = await Promise.all([
      this._gitService.getStatus(),
      this._gitService.getCurrentBranch(),
      this._gitService.getAheadBehind(),
    ]);
    this._postMessage({
      type: "status-updated",
      staged: status.staged,
      unstaged: status.unstaged,
      branch,
      ahead: aheadBehind.ahead,
      behind: aheadBehind.behind,
    });
  }

  private _postMessage(message: CommitPanelExtensionMessage): void {
    this._view?.webview.postMessage(message);
  }

  dispose(): void {
    for (const d of this._disposables) {
      d.dispose();
    }
  }
}
