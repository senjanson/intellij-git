import * as vscode from "vscode";
import * as path from "path";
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

  public postToWebview(msg: ExtensionToWebviewMessage): void {
    this._postMessage(msg);
  }

  public async showFileHistory(filePath: string): Promise<void> {
    const { commits } = await this._gitService.getFileLog(filePath);
    GraphBuilder.buildGraph(commits);
    this._postMessage({ type: "file-history-mode", filePath, commits });
  }

  public async selectCommit(hash: string): Promise<void> {
    this._postMessage({ type: "select-commit", hash });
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
        const { commits } = await this._gitService.getCommitDetail(msg.hash);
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

      case "rename-branch":
        try {
          await this._gitService.renameBranch(msg.oldName, msg.newName);
          vscode.window.showInformationMessage(
            `Renamed branch '${msg.oldName}' to '${msg.newName}'`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Rename branch failed: ${e.message}`);
        }
        break;

      case "merge-branch":
        try {
          await this._gitService.mergeBranch(msg.name);
          vscode.window.showInformationMessage(
            `Merged '${msg.name}' into current branch`,
          );
          await this.refresh();
        } catch (e: any) {
          if (e.message && e.message.toLowerCase().includes("conflict")) {
            vscode.window.showWarningMessage(
              `Merge conflicts detected. Please resolve them manually.`,
            );
          } else {
            vscode.window.showErrorMessage(`Merge failed: ${e.message}`);
          }
          await this.refresh();
        }
        break;

      case "rebase-onto":
        try {
          await this._gitService.rebaseOnto(msg.name);
          vscode.window.showInformationMessage(`Rebased onto '${msg.name}'`);
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Rebase failed: ${e.message}`);
          await this.refresh();
        }
        break;

      case "push-branch":
        try {
          await this._gitService.pushBranch(
            msg.remote,
            msg.name,
            msg.force,
            msg.setUpstream,
          );
          vscode.window.showInformationMessage(
            `Pushed '${msg.name}' to '${msg.remote}'`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Push failed: ${e.message}`);
        }
        break;

      case "set-upstream":
        try {
          await this._gitService.setUpstream(msg.branch, msg.upstream);
          vscode.window.showInformationMessage(
            `Set upstream of '${msg.branch}' to '${msg.upstream}'`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Set upstream failed: ${e.message}`);
        }
        break;

      case "compare-with-current":
        try {
          const current = await this._gitService.getCurrentBranch();
          // Show diff-tree summary between current and target branch
          const diffFiles = await this._gitService.getCompareFiles(
            current,
            msg.name,
          );
          if (diffFiles.length === 0) {
            vscode.window.showInformationMessage(
              `No differences between '${current}' and '${msg.name}'`,
            );
          } else {
            // Open the first file's diff as a starting point
            const leftUri = vscode.Uri.parse(
              `intellij-git:${diffFiles[0].path}?ref=${current}`,
            );
            const rightUri = vscode.Uri.parse(
              `intellij-git:${diffFiles[0].path}?ref=${msg.name}`,
            );
            await vscode.commands.executeCommand(
              "vscode.diff",
              leftUri,
              rightUri,
              `${diffFiles[0].path} (${current} ↔ ${msg.name})`,
            );
          }
        } catch (e: any) {
          vscode.window.showErrorMessage(`Compare failed: ${e.message}`);
        }
        break;

      case "sort-order":
        this._currentFilter.sortOrder = msg.order;
        await this._loadLog(this._currentFilter);
        break;

      case "go-to-hash": {
        const targetHash = msg.hash.trim();
        if (targetHash) {
          this._postMessage({ type: "select-commit", hash: targetHash });
          try {
            const files = await this._gitService.getCommitFiles(targetHash);
            const { commits } = await this._gitService.getCommitDetail(
              targetHash,
            );
            if (commits.length > 0) {
              this._postMessage({
                type: "commit-detail-loaded",
                commit: commits[0],
                files,
              });
            }
          } catch (e: any) {
            vscode.window.showErrorMessage(
              `Commit not found: ${targetHash}`,
            );
          }
        }
        break;
      }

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

      case "fetch-authors": {
        try {
          const authors = await this._gitService.getAuthors();
          this._postMessage({ type: "authors-loaded", authors });
        } catch {
          this._postMessage({ type: "authors-loaded", authors: [] });
        }
        break;
      }

      case "fetch-branches-containing": {
        try {
          const branches = await this._gitService.getBranchesContaining(
            msg.hash,
          );
          this._postMessage({
            type: "branches-containing-loaded",
            hash: msg.hash,
            branches,
          });
        } catch {
          this._postMessage({
            type: "branches-containing-loaded",
            hash: msg.hash,
            branches: [],
          });
        }
        break;
      }

      case "show-file-history": {
        try {
          await this.showFileHistory(msg.filePath);
        } catch (e: any) {
          vscode.window.showErrorMessage(`File history failed: ${e.message}`);
        }
        break;
      }

      case "open-file-readonly": {
        const uri = vscode.Uri.parse(
          `intellij-git:${msg.filePath}?ref=${msg.hash}`,
        );
        await vscode.commands.executeCommand("vscode.open", uri);
        break;
      }

      case "diff-with-local": {
        const leftUri = vscode.Uri.parse(
          `intellij-git:${msg.filePath}?ref=${msg.hash}`,
        );
        const absPath = path.join(this._gitService.workspaceRoot, msg.filePath);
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

      case "copy-file-path": {
        let copyPath: string;
        if (msg.relative) {
          copyPath = msg.path;
        } else {
          copyPath = path.join(this._gitService.workspaceRoot, msg.path);
        }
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

      case "new-branch-from-branch":
      case "new-branch-from-commit": {
        const from = msg.from;
        const branchName = await vscode.window.showInputBox({
          title: `New Branch from '${from}'`,
          prompt: "Enter new branch name",
          placeHolder: "branch-name",
          validateInput: (v) =>
            v.trim() ? undefined : "Branch name cannot be empty",
        });
        if (!branchName) {
          break;
        }
        try {
          await this._gitService.createBranch(branchName.trim(), from);
          vscode.window.showInformationMessage(
            `Created and switched to branch '${branchName.trim()}'`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Create branch failed: ${e.message}`);
        }
        break;
      }

      case "rename-branch-dialog": {
        const oldName = msg.name;
        const newName = await vscode.window.showInputBox({
          title: `Rename Branch '${oldName}'`,
          prompt: "Enter new branch name",
          value: oldName,
          validateInput: (v) =>
            v.trim() && v.trim() !== oldName
              ? undefined
              : v.trim() === oldName
                ? "New name must differ from the current name"
                : "Branch name cannot be empty",
        });
        if (!newName) {
          break;
        }
        try {
          await this._gitService.renameBranch(oldName, newName.trim());
          vscode.window.showInformationMessage(
            `Renamed branch '${oldName}' to '${newName.trim()}'`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Rename branch failed: ${e.message}`);
        }
        break;
      }

      case "new-tag-at-commit": {
        const tagName = await vscode.window.showInputBox({
          title: "Create Tag",
          prompt: `Enter tag name for commit ${msg.hash.substring(0, 8)}`,
          placeHolder: "tag-name",
          validateInput: (v) =>
            v.trim() ? undefined : "Tag name cannot be empty",
        });
        if (!tagName) {
          break;
        }
        try {
          await this._gitService.createTag(tagName.trim(), msg.hash);
          vscode.window.showInformationMessage(
            `Created tag '${tagName.trim()}'`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Create tag failed: ${e.message}`);
        }
        break;
      }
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
