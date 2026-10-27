import * as vscode from "vscode";
import * as path from "path";
import { GitService } from "../git/GitService";
import { GitFileContentProvider, executeDiff } from "./GitFileContentProvider";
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
  /** Workspace storage of GitVcsOptions.SWAP_SIDES_IN_COMPARE_BRANCHES (set on activation). */
  static memento?: vscode.Memento;
  private static readonly _swapSidesKey = "intellijGit.swapSidesInCompareBranches";

  /**
   * @param otherBranch undefined compares `branch` with the working tree.
   * @param folder only the changes under this repository-relative folder, titled `folder.title`
   *   (Compare with Revision / Branch of a directory, CompareWithLocalDialog).
   */
  static show(
    extensionUri: vscode.Uri,
    gitService: GitService,
    branch: string,
    otherBranch?: string,
    folder?: { path: string; title: string },
    /** Several repositories (GitShowDiffWithBranchAction of the popup's common branch): the changes of all. */
    services?: GitService[],
  ): void {
    const key = JSON.stringify([(services ?? [gitService]).map((service) => service.workspaceRoot), branch, otherBranch ?? null, folder?.path ?? null]);
    const existing = BranchDiffPanel._panels.get(key);
    if (existing) {
      existing._panel.reveal(vscode.ViewColumn.One);
      void existing._load();
      return;
    }
    BranchDiffPanel._panels.set(key, new BranchDiffPanel(extensionUri, gitService, branch, otherBranch, key, folder, services));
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
    private readonly _folder?: { path: string; title: string },
    private readonly _services?: GitService[],
  ) {
    // Several repositories: the paths are relative to their common folder ("alpha/README.md").
    this._workspaceRoot = _services && _services.length > 1 ? commonFolder(_services.map((service) => service.workspaceRoot)) : _gitService.workspaceRoot;
    this._panel = vscode.window.createWebviewPanel(
      BranchDiffPanel._viewType,
      _folder?.title ?? BranchDiffPanel.title(_branch, _otherBranch),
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
        const uriFor = (ref: string, filePath: string) => {
          const { service, relative } = this._resolve(filePath);
          return ref === "__working__"
            ? vscode.Uri.file(path.join(service.workspaceRoot, relative))
            : GitFileContentProvider.createUri(relative, ref, service.workspaceRoot);
        };
        await executeDiff(uriFor(msg.leftRef, msg.leftFilePath || msg.filePath),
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
      case "set-branch-diff-swap-sides":
        // GitVcsSettings.setSwapSidesInCompareBranches: a project setting, not per tab.
        await BranchDiffPanel.memento?.update(BranchDiffPanel._swapSidesKey, msg.swapSides);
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
      const load = (service: GitService) => this._otherBranch
        ? service.compareBranches(this._branch, this._otherBranch)
        : service.compareWithWorkingTree(this._branch);
      if (this._services && this._services.length > 1) {
        const prefix = (service: GitService) => path.relative(this._workspaceRoot, service.workspaceRoot).split(path.sep).join("/");
        const perRoot = await Promise.all(this._services.map(async (service) => {
          const rootFiles = await load(service);
          const at = (file?: string) => (file === undefined ? undefined : `${prefix(service)}/${file}`);
          return rootFiles.map((file) => ({ ...file, path: at(file.path)!, ...(file.oldPath ? { oldPath: at(file.oldPath) } : {}) }));
        }));
        files = perRoot.flat();
      } else {
        files = await load(this._gitService);
      }
      const folder = this._folder?.path;
      if (folder) {
        const under = (file?: string) => !!file && (file === folder || file.startsWith(`${folder}/`));
        files = files.filter((file) => under(file.path) || under(file.oldPath));
      }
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
    this._post({
      type: "branch-diff-loaded",
      branch: this._branch,
      current,
      files,
      error,
      swapSides: BranchDiffPanel.memento?.get<boolean>(BranchDiffPanel._swapSidesKey, false) ?? false,
      repositoryName: path.basename(this._workspaceRoot),
    });
  }

  /** A path of the panel: its repository and its path there. */
  private _resolve(filePath: string): { service: GitService; relative: string } {
    for (const service of this._services && this._services.length > 1 ? this._services : []) {
      const prefix = path.relative(this._workspaceRoot, service.workspaceRoot).split(path.sep).join("/");
      if (filePath.startsWith(`${prefix}/`)) return { service, relative: filePath.slice(prefix.length + 1) };
    }
    return { service: this._gitService, relative: filePath };
  }

  /** CompareBranchesDiffPanel "Get from Branch": take the branch version of files. */
  private async _getFromBranch(filePaths: string[]): Promise<void> {
    if (filePaths.length === 0 || this._otherBranch) return;
    if (this._services && this._services.length > 1) {
      // Each repository gets its own files.
      const byService = new Map<GitService, string[]>();
      for (const filePath of filePaths) {
        const { service } = this._resolve(filePath);
        byService.set(service, [...(byService.get(service) ?? []), filePath]);
      }
      for (const [service, paths] of byService) await this._getFromBranchIn(service, paths);
      await this._load();
      return;
    }
    await this._getFromBranchIn(this._gitService, filePaths);
    await this._load();
  }

  private async _getFromBranchIn(service: GitService, filePaths: string[]): Promise<void> {
    const relative = (filePath: string) => this._resolve(filePath).relative;
    // `git diff <branch>`: the old side is the branch, the new side the working tree.
    const changes = filePaths.map((filePath) => {
      const file = this._files.find((candidate) => candidate.path === filePath);
      if (!file) return { currentPath: relative(filePath), branchPath: relative(filePath) };
      return {
        currentPath: file.status === "deleted" ? undefined : relative(file.path),
        branchPath: file.status === "added" ? undefined : relative(file.oldPath ?? file.path),
      };
    });
    const touched = [...new Set(changes.flatMap((c) => [c.currentPath, c.branchPath]).filter((p): p is string => !!p))];
    await getFromRevision(service, this._branch, touched, {
      // compare.branches.diff.panel.get.from.branch.title / can.not.copy.changes.error
      title: `Get from Branch '${this._branch}'`,
      errorTitle: "Cannot Copy Changes",
      apply: () => service.getFilesFromBranch(this._branch, changes),
    });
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

/** The deepest folder containing all the roots. */
function commonFolder(roots: string[]): string {
  const split = roots.map((root) => path.resolve(root).split(path.sep));
  const common: string[] = [];
  for (let i = 0; split.every((parts) => i < parts.length - 1 && parts[i] === split[0][i]); i++) common.push(split[0][i]);
  return common.join(path.sep) || path.sep;
}
