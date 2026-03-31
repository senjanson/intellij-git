import * as vscode from "vscode";
import * as path from "path";
import { GitService } from "../git/GitService";
import { ShelfManager } from "../git/ShelfManager";
import { getNonce } from "../utils/nonce";
import { WebviewToExtensionMessage, ExtensionToWebviewMessage } from "../types";

export class CommitPanelProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "intellijGit.commitPanel";
  private _view?: vscode.WebviewView;
  private _shelfManager: ShelfManager;

  constructor(
    private readonly _extensionUri: vscode.Uri,
    private readonly _gitService: GitService,
  ) {
    this._shelfManager = new ShelfManager(
      _gitService,
      _gitService.workspaceRoot,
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
      localResourceRoots: [
        vscode.Uri.joinPath(this._extensionUri, "dist"),
        vscode.Uri.joinPath(this._extensionUri, "resources"),
      ],
    };

    webviewView.webview.html = this._getHtml(webviewView.webview);
    webviewView.webview.onDidReceiveMessage(
      (msg: WebviewToExtensionMessage) => {
        this._handleMessage(msg);
      },
    );
  }

  async refresh(): Promise<void> {
    await this._loadStatus();
  }

  private async _handleMessage(msg: WebviewToExtensionMessage): Promise<void> {
    switch (msg.type) {
      case "webview-ready":
      case "refresh":
      case "fetch-status":
        await this._loadStatus();
        break;

      case "fetch-commit-message-template": {
        try {
          const template =
            await this._gitService.getCommitMessageTemplate();
          this._postMessage({ type: "commit-message-template", template });
        } catch {
          this._postMessage({ type: "commit-message-template", template: "" });
        }
        break;
      }

      case "stage-file":
        await this._gitService.stageFile(msg.path);
        await this._loadStatus();
        break;

      case "unstage-file":
        await this._gitService.unstageFile(msg.path);
        await this._loadStatus();
        break;

      case "stage-all":
        await this._gitService.stageAll();
        await this._loadStatus();
        break;

      case "unstage-all":
        await this._gitService.unstageAll();
        await this._loadStatus();
        break;

      case "revert-file": {
        const confirm = await vscode.window.showWarningMessage(
          `Revert changes to ${msg.path}? This cannot be undone.`,
          { modal: true },
          "Revert",
        );
        if (confirm === "Revert") {
          await this._gitService.revertFile(msg.path);
          await this._loadStatus();
        }
        break;
      }

      case "commit":
        try {
          if (!msg.message.trim()) {
            vscode.window.showErrorMessage("Commit message cannot be empty");
            return;
          }
          const hash = await this._gitService.commit(msg.message, msg.amend);
          this._postMessage({ type: "commit-success", hash });
          await this._loadStatus();
          vscode.window.showInformationMessage(`Committed: ${hash}`);
        } catch (e: any) {
          this._postMessage({ type: "commit-error", error: e.message });
          vscode.window.showErrorMessage(`Commit failed: ${e.message}`);
        }
        break;

      case "commit-no-verify":
        try {
          if (!msg.message.trim()) {
            vscode.window.showErrorMessage("Commit message cannot be empty");
            return;
          }
          const hash = await this._gitService.commit(
            msg.message,
            msg.amend,
            true,
          );
          this._postMessage({ type: "commit-success", hash });
          await this._loadStatus();
          vscode.window.showInformationMessage(
            `Committed (no-verify): ${hash}`,
          );
        } catch (e: any) {
          this._postMessage({ type: "commit-error", error: e.message });
          vscode.window.showErrorMessage(`Commit failed: ${e.message}`);
        }
        break;

      case "commit-and-push":
        try {
          if (!msg.message.trim()) {
            vscode.window.showErrorMessage("Commit message cannot be empty");
            return;
          }
          const hash = await this._gitService.commit(msg.message, msg.amend);
          await this._gitService.push();
          this._postMessage({ type: "commit-success", hash });
          await this._loadStatus();
          vscode.window.showInformationMessage(`Committed and pushed: ${hash}`);
        } catch (e: any) {
          this._postMessage({ type: "commit-error", error: e.message });
          vscode.window.showErrorMessage(`Commit & Push failed: ${e.message}`);
        }
        break;

      case "commit-and-push-no-verify":
        try {
          if (!msg.message.trim()) {
            vscode.window.showErrorMessage("Commit message cannot be empty");
            return;
          }
          const hash = await this._gitService.commit(
            msg.message,
            msg.amend,
            true,
          );
          await this._gitService.push();
          this._postMessage({ type: "commit-success", hash });
          await this._loadStatus();
          vscode.window.showInformationMessage(
            `Committed and pushed (no-verify): ${hash}`,
          );
        } catch (e: any) {
          this._postMessage({ type: "commit-error", error: e.message });
          vscode.window.showErrorMessage(`Commit & Push failed: ${e.message}`);
        }
        break;

      case "open-diff": {
        const fileUri = vscode.Uri.file(
          path.join(this._gitService.workspaceRoot, msg.filePath),
        );
        const headUri = vscode.Uri.parse(
          `intellij-git:${msg.filePath}?ref=HEAD`,
        );
        await vscode.commands.executeCommand(
          "vscode.diff",
          headUri,
          fileUri,
          `${msg.filePath} (Working Tree)`,
        );
        break;
      }

      case "fetch-shelves":
        this._postMessage({
          type: "shelves-loaded",
          shelves: this._shelfManager.getEntries(),
        });
        break;

      case "shelve-files":
        try {
          await this._shelfManager.shelveFiles(msg.filePaths, msg.name);
          await this._loadStatus();
          this._postMessage({
            type: "shelves-loaded",
            shelves: this._shelfManager.getEntries(),
          });
          vscode.window.showInformationMessage(
            `Shelved ${msg.filePaths.length} file(s)`,
          );
        } catch (e: any) {
          vscode.window.showErrorMessage(`Shelve failed: ${e.message}`);
        }
        break;

      case "unshelve":
        try {
          await this._shelfManager.unshelve(msg.id, true);
          await this._loadStatus();
          this._postMessage({
            type: "shelves-loaded",
            shelves: this._shelfManager.getEntries(),
          });
          vscode.window.showInformationMessage("Unshelved successfully");
        } catch (e: any) {
          vscode.window.showErrorMessage(`Unshelve failed: ${e.message}`);
        }
        break;

      case "apply-shelf":
        try {
          await this._shelfManager.unshelve(msg.id, false);
          await this._loadStatus();
          vscode.window.showInformationMessage("Shelf applied (kept)");
        } catch (e: any) {
          vscode.window.showErrorMessage(`Apply shelf failed: ${e.message}`);
        }
        break;

      case "delete-shelf":
        try {
          this._shelfManager.deleteEntry(msg.id);
          this._postMessage({
            type: "shelves-loaded",
            shelves: this._shelfManager.getEntries(),
          });
        } catch (e: any) {
          vscode.window.showErrorMessage(`Delete shelf failed: ${e.message}`);
        }
        break;

      case "rename-shelf":
        try {
          this._shelfManager.renameEntry(msg.id, msg.name);
          this._postMessage({
            type: "shelves-loaded",
            shelves: this._shelfManager.getEntries(),
          });
        } catch (e: any) {
          vscode.window.showErrorMessage(`Rename shelf failed: ${e.message}`);
        }
        break;

      case "ignore-file":
        try {
          await this._gitService.ignoreFile(msg.path);
          await this._loadStatus();
          vscode.window.showInformationMessage(
            `Added '${msg.path}' to .gitignore`,
          );
        } catch (e: any) {
          vscode.window.showErrorMessage(`Ignore failed: ${e.message}`);
        }
        break;
    }
  }

  private async _loadStatus(): Promise<void> {
    try {
      const { staged, unstaged } = await this._gitService.getStatus();
      this._postMessage({ type: "staged-files-updated", staged, unstaged });
    } catch (e: any) {
      this._postMessage({ type: "error", message: e.message });
    }
  }

  private _postMessage(msg: ExtensionToWebviewMessage): void {
    this._view?.webview.postMessage(msg);
  }

  private _getHtml(webview: vscode.Webview): string {
    const nonce = getNonce();
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(
        this._extensionUri,
        "dist",
        "webview",
        "commit-panel",
        "index.js",
      ),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(
        this._extensionUri,
        "dist",
        "webview",
        "commit-panel",
        "index.css",
      ),
    );
    const codiconsUri = webview.asWebviewUri(
      vscode.Uri.joinPath(
        this._extensionUri,
        "node_modules",
        "@vscode/codicons",
        "dist",
        "codicon.css",
      ),
    );

    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none';
    style-src ${webview.cspSource} 'unsafe-inline';
    font-src ${webview.cspSource};
    script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link href="${codiconsUri}" rel="stylesheet">
  <link href="${styleUri}" rel="stylesheet">
  <title>Commit</title>
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
