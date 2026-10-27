import * as vscode from "vscode";
import * as path from "path";
import { AsyncLocalStorage } from "async_hooks";
import { GitService } from "../git/GitService";
import { GitFileContentProvider, executeDiff } from "./GitFileContentProvider";
import { getFromRevision } from "./getFromRevision";
import { getNonce } from "../utils/nonce";
import { joinRootLogs } from "../git/projectRoots";
import { ambiguousCommit, hasCommitObject, messageCommitHashes, notOfThisLog } from "../git/commitMessageHashes";
import {
  CommitInfo,
  ExtensionToWebviewMessage,
  WebviewToExtensionMessage,
} from "../types";

/** Where a message of the panel acts: a compared repository, or refused (with the reason shown). */
type Route = { service?: GitService; refused?: string };

/**
 * Editor-area webview panel that mirrors IntelliJ's "Compare with 'X'" view —
 * a full-width tab opened in the main editor column with a split log of the
 * commits diverged between two branches. Reuses the bundled git-log webview
 * assets but switches it into a compare-only chrome via a window flag.
 */
export class CompareBranchesPanel {
  private static readonly _viewType = "intellijGit.compareBranches";
  private static readonly _panels = new Map<string, CompareBranchesPanel>();
  /** The Git Log's handler for the Log actions of the panes (Cherry-Pick), set by GitLogPanelProvider. */
  static logActionHandler: ((msg: WebviewToExtensionMessage, service: GitService) => Promise<void>) | undefined;

  private readonly _panel: vscode.WebviewPanel;
  private readonly _disposables: vscode.Disposable[] = [];
  /** The repository a message acts in: the root of its commit with several repositories. */
  private readonly _serviceContext = new AsyncLocalStorage<GitService>();
  /**
   * Several repositories (GitCompareBranchesUi with all the repositories of the branch): the roots
   * of each hash — clones share commits, so one hash can be a commit of several of them.
   */
  private readonly _hashRoots = new Map<string, GitService[]>();
  /** The repository of the commit whose details were loaded last (file actions of an older webview). */
  private _detailService?: GitService;
  /** The Git lookups of commits that route messages, pending (_route). */
  private _lookups?: Promise<Route>;
  private _disposed = false;
  private _compareGeneration = 0;
  /** Paths filter of each pane (VcsLogClassicFilterUi structure filter). */
  private readonly _paths = { top: "", bottom: "" };
  private readonly _pathRequests = { top: 0, bottom: 0 };
  /** The paths whose commits the webview shows (_paths may hold pending requests). */
  private readonly _shownPaths = { top: "", bottom: "" };
  /** The webview's number of the latest Paths request per pane. */
  private readonly _webviewRequestIds: { top?: number; bottom?: number } = {};

  /** @param services several repositories: one comparison of all of them (GitBranchesUIHandler.compare(repositories, …)). */
  static show(
    extensionUri: vscode.Uri,
    gitService: GitService,
    branch: string,
    otherBranch: string,
    services: GitService[] = [gitService],
  ): void {
    const key = CompareBranchesPanel._key(
      services.map((service) => service.workspaceRoot).join("\n"),
      branch,
      otherBranch,
    );
    const existing = CompareBranchesPanel._panels.get(key);
    if (existing) {
      existing._panel.reveal(vscode.ViewColumn.One);
      void existing._loadCompareData();
      return;
    }
    new CompareBranchesPanel(extensionUri, gitService, branch, otherBranch, services);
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
    private readonly _primaryService: GitService,
    private readonly _branch: string,
    private readonly _otherBranch: string,
    private readonly _services: GitService[] = [_primaryService],
  ) {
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

    CompareBranchesPanel._panels.set(this._panelKey(), this);
  }

  private _panelKey(): string {
    return CompareBranchesPanel._key(this._services.map((service) => service.workspaceRoot).join("\n"), this._branch, this._otherBranch);
  }

  /** The repository of the running message (see _serviceFor). */
  private get _gitService(): GitService {
    return this._serviceContext.getStore() ?? this._primaryService;
  }

  private get _workspaceRoot(): string {
    return this._gitService.workspaceRoot;
  }

  /**
   * A message about a commit acts in the commit's repository — the one of the row it came from
   * (`repositoryRoot`, VcsLogUtil.getRoot), which must be one of this comparison's; without it,
   * the one repository that has the commits it names. A commit of several repositories without
   * the row's, or a repository not compared here, is refused rather than run in a guessed one.
   * Messages naming no commit (a file of the shown details from an older webview) act in the
   * repository of the details loaded last.
   */
  private _route(msg: WebviewToExtensionMessage): Route | Promise<Route> {
    const route = this._lookups ? this._lookups.then(() => this._routeMessage(msg)) : this._routeMessage(msg);
    if (!(route instanceof Promise)) return route;
    // A Git lookup: the messages after it wait for it, in the order they came.
    const tracked = route.catch((error: unknown): Route => ({ refused: `Cannot run the action: ${error instanceof Error ? error.message : String(error)}` }));
    this._lookups = tracked;
    void tracked.then(() => {
      if (this._lookups === tracked) this._lookups = undefined;
    });
    return tracked;
  }

  private _routeMessage(msg: WebviewToExtensionMessage): Route | Promise<Route> {
    if (msg.repositoryRoot) {
      const own = this._services.find((service) => service.workspaceRoot === msg.repositoryRoot);
      return own ? { service: own } : { refused: notOfThisLog(msg.repositoryRoot) };
    }
    const hashes = messageCommitHashes(msg);
    const fallback = this._detailService ?? this._primaryService;
    if (this._services.length === 1) return { service: this._primaryService };
    const known = hashes.map((hash) => this._knownServicesOfCommit(hash));
    const byServices = (services: GitService[][]): Route => {
      const all = [...new Set(services.flat())];
      if (all.length > 1) {
        return { refused: ambiguousCommit(hashes.find((_, index) => services[index].length > 1), all.map((service) => service.workspaceRoot)) };
      }
      return { service: all[0] ?? fallback };
    };
    if (known.every((services) => services.length > 0)) return byServices(known);
    // A commit the panes do not list: each compared repository is asked.
    return Promise.all(hashes.map((hash, index) => known[index].length > 0 ? known[index] : this._lookUpServicesOfCommit(hash))).then(byServices);
  }

  /** The compared repositories whose rows (shown so far) list the commit. */
  private _knownServicesOfCommit(hash: string): GitService[] {
    const known = new Set<GitService>();
    for (const [commit, services] of this._hashRoots) if (commit.startsWith(hash)) for (const service of services) known.add(service);
    return [...known];
  }

  /** The compared repositories that have the commit, asking each one. */
  private async _lookUpServicesOfCommit(hash: string): Promise<GitService[]> {
    const found = await Promise.all(this._services.map((service) =>
      hasCommitObject(service, hash).then((found) => (found ? service : undefined), () => undefined)));
    return found.filter((service): service is GitService => !!service);
  }

  /** The answers name the repository of a comparison of several (the rows carry it too). */
  private _rowRoot(): { root?: string } {
    return this._services.length > 1 ? { root: this._gitService.workspaceRoot } : {};
  }

  /** A refused message: the error, and the answer a request waits for. */
  private _refuse(msg: WebviewToExtensionMessage, reason: string): void {
    if (msg.type === "fetch-commit-detail") {
      this._post({ type: "commit-detail-error", hash: msg.hash, requestId: msg.requestId, message: reason });
    } else if (msg.type === "fetch-branches-containing") {
      this._post({ type: "branches-containing-loaded", hash: msg.hash, branches: [] });
    } else {
      void vscode.window.showErrorMessage(reason);
    }
  }

  private _wireMessages(): void {
    this._disposables.push(
      this._panel.webview.onDidReceiveMessage(
        async (msg: WebviewToExtensionMessage) => {
          let route = this._route(msg);
          if (route instanceof Promise) route = await route;
          if (this._disposed) return;
          if (route.refused) {
            this._refuse(msg, route.refused);
            return;
          }
          return this._serviceContext.run(route.service ?? this._primaryService, async () => {
          if (this._disposed) return;
          try {
          switch (msg.type) {
          case "webview-ready": {
            await this._loadCompareData();
            // "me" of the panes' User filter.
            const ident = await Promise.resolve().then(() => this._gitService.getCurrentUserIdent()).catch(() => "");
            if (ident && !this._disposed) {
              const match = ident.match(/^(.*?)\s*<([^>]*)>$/);
              this._post({ type: "log-current-user", name: match?.[1] ?? ident, email: match?.[2] ?? "" });
            }
            break;
          }
          case "cherry-pick":
            // VcsCherryPickAction of a pane runs as in the Log, then the panes reload.
            await CompareBranchesPanel.logActionHandler?.(msg, this._gitService);
            await this._loadCompareData();
            break;
          // The changes browser of the details has the Log's file actions (VcsLogChangesBrowser):
          // they run as in the Log, in the repository of the commit they name.
          case "apply-selected-changes":
          case "open-diff-in-new-tab":
          case "diff-before-with-local":
          case "edit-source":
            await CompareBranchesPanel.logActionHandler?.(msg, this._gitService);
            break;
          case "fetch-commit-detail":
            this._detailService = this._gitService;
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
                ...this._rowRoot(),
              });
            } catch (e: any) {
              this._post({
                type: "commit-detail-error",
                hash: msg.hash,
                requestId: msg.requestId,
                message: `Failed to load commit: ${e.message}`,
                ...this._rowRoot(),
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
                ...this._rowRoot(),
              });
            } catch {
              this._post({
                type: "branches-containing-loaded",
                hash: msg.hash,
                branches: [],
                ...this._rowRoot(),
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
            await executeDiff(leftUri,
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
              ...this._rowRoot(),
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
              result = await this._rangeCommits(range, requestedPath || undefined);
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
            await executeDiff(leftUri,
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
          });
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
      const { onlyInBranch, onlyInOther, truncatedBranch, truncatedOther } = this._services.length > 1
        ? await Promise.all([
          this._rangeCommits(`${this._otherBranch}..${this._branch}`, this._paths.top || undefined),
          this._rangeCommits(`${this._branch}..${this._otherBranch}`, this._paths.bottom || undefined),
        ]).then(([top, bottom]) => ({
          onlyInBranch: top.commits,
          onlyInOther: bottom.commits,
          truncatedBranch: top.truncated || undefined,
          truncatedOther: bottom.truncated || undefined,
        }))
        : this._paths.top || this._paths.bottom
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
        currentBranch: await Promise.resolve().then(() => this._gitService.getCurrentBranch()).catch(() => undefined),
        ...(this._services.length > 1 ? { roots: this._services.map((service) => service.workspaceRoot).sort() } : {}),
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
   * One pane's commits: `git log <range>` of each repository having both branches, newest first
   * (the log of several roots), each commit with its root.
   */
  private async _rangeCommits(range: string, filePath?: string): Promise<{ commits: CommitInfo[]; truncated: boolean }> {
    if (this._services.length === 1) return this._primaryService.compareRangeCommits(range, filePath);
    const results = await Promise.all(this._services.map(async (service) => {
      const result = await service.compareRangeCommits(range, filePath).catch(() => ({ commits: [] as CommitInfo[], truncated: false }));
      for (const commit of result.commits) {
        const roots = this._hashRoots.get(commit.hash) ?? [];
        if (!roots.includes(service)) this._hashRoots.set(commit.hash, [...roots, service]);
      }
      return { ...result, commits: result.commits.map((commit) => ({ ...commit, root: service.workspaceRoot })) };
    }));
    return {
      // VcsLogMultiRepoJoiner: by commit time, each root keeping its order.
      commits: joinRootLogs(results.map((result, index) => ({ root: this._services[index].workspaceRoot, commits: result.commits }))),
      truncated: results.some((result) => result.truncated),
    };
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
    CompareBranchesPanel._panels.delete(this._panelKey());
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
