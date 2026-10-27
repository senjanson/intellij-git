import * as vscode from "vscode";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { GitService } from "../git/GitService";
import { getNonce } from "../utils/nonce";
import type { ExtensionToWebviewMessage, WebviewToExtensionMessage } from "../types";

/**
 * IntelliJ "Clone Repository" (CloneDvcsDialog / GitCloneDialogComponent): Repository URL on the
 * left; Version control, URL, Directory and "Shallow clone with a history truncated to N commits"
 * on the right; Clone stays disabled without a URL. Reuses the git-log webview bundle in a
 * clone-only mode. (The GitHub / GitLab account pages have no counterpart here.)
 */
export class CloneDialogPanel {
  private static _current: CloneDialogPanel | undefined;
  private readonly _panel: vscode.WebviewPanel;
  private readonly _disposables: vscode.Disposable[] = [];

  static show(extensionUri: vscode.Uri): void {
    if (CloneDialogPanel._current) {
      CloneDialogPanel._current._panel.reveal();
      return;
    }
    CloneDialogPanel._current = new CloneDialogPanel(extensionUri);
  }

  /** CloneDvcsValidationUtils: the default parent is the folder holding the open project. */
  static defaultParent(): string {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    return folder ? path.dirname(folder) : os.homedir();
  }

  /** clone.dir.exists.error / clone.dir.not.empty: an empty or missing folder is accepted. */
  static validateDirectory(directory: string): string | undefined {
    const target = directory.trim();
    if (!target || !path.isAbsolute(target)) return "Invalid directory path";
    try {
      if (!fs.existsSync(target)) return undefined;
      if (!fs.statSync(target).isDirectory()) return "Destination is not a directory";
      if (fs.readdirSync(target).length > 0) return "The directory already exists and it is not empty";
    } catch {
      return "Invalid directory path";
    }
    return undefined;
  }

  private constructor(private readonly _extensionUri: vscode.Uri) {
    this._panel = vscode.window.createWebviewPanel(
      "intellijGit.cloneRepository",
      "Clone Repository",
      vscode.ViewColumn.Active,
      { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(_extensionUri, "dist")] },
    );
    this._panel.webview.html = this._getHtml(this._panel.webview);
    this._disposables.push(
      this._panel.webview.onDidReceiveMessage((msg: WebviewToExtensionMessage) => void this._onMessage(msg)),
      this._panel.onDidDispose(() => this._dispose()),
    );
  }

  private _post(message: ExtensionToWebviewMessage): void {
    void this._panel.webview.postMessage(message);
  }

  private async _onMessage(msg: WebviewToExtensionMessage): Promise<void> {
    switch (msg.type) {
      case "clone-browse-directory": {
        const picked = await vscode.window.showOpenDialog({
          canSelectFiles: false,
          canSelectFolders: true,
          canSelectMany: false,
          defaultUri: vscode.Uri.file(fs.existsSync(msg.current) ? msg.current : path.dirname(msg.current)),
          openLabel: "Select",
        });
        if (picked?.[0]) this._post({ type: "clone-directory-picked", path: picked[0].fsPath });
        break;
      }
      case "clone-cancel":
        this._panel.dispose();
        break;
      case "clone-repository": {
        const error = CloneDialogPanel.validateDirectory(msg.directory);
        if (error) {
          vscode.window.showErrorMessage(error);
          return;
        }
        const directory = msg.directory.trim();
        this._panel.dispose();
        try {
          await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: "Cloning repository…" },
            async () => {
              const parent = path.dirname(directory);
              fs.mkdirSync(parent, { recursive: true });
              await new GitService(parent).cloneWithDepth(msg.url.trim(), directory, msg.depth);
            },
          );
          const openChoice = await vscode.window.showInformationMessage(
            `Cloned to ${directory}`,
            "Open",
            "Open in New Window",
          );
          if (openChoice) {
            await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(directory), openChoice === "Open in New Window");
          }
        } catch (e: any) {
          vscode.window.showErrorMessage(`Clone failed: ${e?.message ?? e}`);
        }
        break;
      }
    }
  }

  private _dispose(): void {
    CloneDialogPanel._current = undefined;
    while (this._disposables.length) this._disposables.pop()?.dispose();
  }

  private _getHtml(webview: vscode.Webview): string {
    const nonce = getNonce();
    const asset = (...segments: string[]) =>
      webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, "dist", "webview", ...segments));
    const initJson = JSON.stringify({ parent: CloneDialogPanel.defaultParent(), separator: path.sep }).replace(/</g, "\\u003c");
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
  <title>Clone Repository</title>
</head>
<body class="ig-clone-panel">
  <div id="root"></div>
  <script nonce="${nonce}">window.__IG_CLONE__ = ${initJson};</script>
  <script nonce="${nonce}" src="${asset("git-log", "index.js")}"></script>
</body>
</html>`;
  }
}
