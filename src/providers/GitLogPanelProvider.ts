import * as vscode from "vscode";
import { GitService } from "../git/GitService";
import { GraphBuilder } from "../git/GraphBuilder";
import { getNonce } from "../utils/nonce";
import {
  WebviewToExtensionMessage,
  ExtensionToWebviewMessage,
  LogFilter,
} from "../types";

export class GitLogPanelProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "intellijGit.gitLog";
  private _view?: vscode.WebviewView;
  private _currentFilter: LogFilter = {};

  constructor(
    private readonly _extensionUri: vscode.Uri,
    private readonly _gitService: GitService,
  ) {}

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
    await Promise.all([
      this._loadLog(this._currentFilter),
      this._loadBranches(),
    ]);
  }

  private async _handleMessage(msg: WebviewToExtensionMessage): Promise<void> {
    switch (msg.type) {
      case "webview-ready":
      case "refresh":
        await Promise.all([
          this._loadLog(this._currentFilter),
          this._loadBranches(),
        ]);
        break;

      case "fetch-log":
        this._currentFilter = msg.filter;
        await this._loadLog(msg.filter);
        break;

      case "fetch-more-log":
        await this._loadLog({ ...msg.filter, maxCount: msg.offset + 1000 });
        break;

      case "fetch-branches":
        await this._loadBranches();
        break;

      case "fetch-commit-detail": {
        const files = await this._gitService.getCommitFiles(msg.hash);
        const { commits } = await this._gitService.getLog({
          branch: msg.hash,
          maxCount: 1,
        });
        if (commits.length > 0) {
          this._postMessage({
            type: "commit-detail-loaded",
            commit: commits[0],
            files,
          });
        }
        break;
      }

      case "open-diff": {
        const leftUri = vscode.Uri.parse(
          `intellij-git:${msg.filePath}?ref=${msg.hash}~1`,
        );
        const rightUri = vscode.Uri.parse(
          `intellij-git:${msg.filePath}?ref=${msg.hash}`,
        );
        const title = `${msg.filePath} (${msg.hash.substring(0, 8)})`;
        await vscode.commands.executeCommand(
          "vscode.diff",
          leftUri,
          rightUri,
          title,
        );
        break;
      }

      case "checkout-branch":
        try {
          await this._gitService.checkoutBranch(msg.name);
          vscode.window.showInformationMessage(
            `Switched to branch '${msg.name}'`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Checkout failed: ${e.message}`);
        }
        break;

      case "create-branch":
        try {
          await this._gitService.createBranch(msg.name, msg.from);
          vscode.window.showInformationMessage(`Created branch '${msg.name}'`);
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Create branch failed: ${e.message}`);
        }
        break;

      case "delete-branch":
        try {
          await this._gitService.deleteBranch(msg.name, msg.force);
          vscode.window.showInformationMessage(`Deleted branch '${msg.name}'`);
          await this.refresh();
        } catch (e: any) {
          // Branch not fully merged — offer force delete
          if (e.message && e.message.includes("not fully merged")) {
            const choice = await vscode.window.showWarningMessage(
              `Branch '${msg.name}' is not fully merged. Force delete?`,
              { modal: true },
              "Force Delete",
            );
            if (choice === "Force Delete") {
              try {
                await this._gitService.deleteBranch(msg.name, true);
                vscode.window.showInformationMessage(
                  `Force deleted branch '${msg.name}'`,
                );
                await this.refresh();
              } catch (e2: any) {
                vscode.window.showErrorMessage(
                  `Delete branch failed: ${e2.message}`,
                );
              }
            }
          } else {
            vscode.window.showErrorMessage(
              `Delete branch failed: ${e.message}`,
            );
          }
        }
        break;

      case "cherry-pick":
        try {
          await this._gitService.cherryPick(msg.hash);
          vscode.window.showInformationMessage(
            `Cherry-picked ${msg.hash.substring(0, 8)}`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Cherry-pick failed: ${e.message}`);
        }
        break;

      case "revert-commit":
        try {
          await this._gitService.revertCommit(msg.hash);
          vscode.window.showInformationMessage(
            `Reverted ${msg.hash.substring(0, 8)}`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Revert failed: ${e.message}`);
        }
        break;

      case "reset-to-commit": {
        const confirm = await vscode.window.showWarningMessage(
          `Reset to ${msg.hash.substring(0, 8)} (${msg.mode})? This may be destructive.`,
          { modal: true },
          "Reset",
        );
        if (confirm === "Reset") {
          try {
            await this._gitService.resetToCommit(msg.hash, msg.mode);
            vscode.window.showInformationMessage(
              `Reset to ${msg.hash.substring(0, 8)} (${msg.mode})`,
            );
            await this.refresh();
          } catch (e: any) {
            vscode.window.showErrorMessage(`Reset failed: ${e.message}`);
          }
        }
        break;
      }

      case "create-tag":
        try {
          await this._gitService.createTag(msg.name, msg.hash);
          vscode.window.showInformationMessage(`Created tag '${msg.name}'`);
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Create tag failed: ${e.message}`);
        }
        break;

      case "copy-to-clipboard":
        await vscode.env.clipboard.writeText(msg.text);
        break;
    }
  }

  private async _loadLog(filter: LogFilter): Promise<void> {
    this._postMessage({ type: "loading", loading: true });
    try {
      const { commits, hasMore } = await this._gitService.getLog(filter);
      GraphBuilder.buildGraph(commits);
      this._postMessage({ type: "git-log-loaded", commits, hasMore });
    } catch (e: any) {
      this._postMessage({ type: "error", message: e.message });
    }
    this._postMessage({ type: "loading", loading: false });
  }

  private async _loadBranches(): Promise<void> {
    try {
      const { branches, tags, current } = await this._gitService.getBranches();
      this._postMessage({ type: "branches-loaded", branches, tags, current });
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
  <title>Git Log</title>
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
