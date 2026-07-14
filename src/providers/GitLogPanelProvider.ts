import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import { AsyncLocalStorage } from "async_hooks";
import { GitService } from "../git/GitService";
import { resolveFixedGitService } from "../git/GitServiceManager";
import { GraphBuilder } from "../git/GraphBuilder";
import { GitFileContentProvider } from "./GitFileContentProvider";
import { CompareBranchesPanel } from "./CompareBranchesPanel";
import { getNonce } from "../utils/nonce";
import { resolveGitDir } from "../git/GitPaths";
import {
  WebviewToExtensionMessage,
  ExtensionToWebviewMessage,
  LogFilter,
} from "../types";

type WorkspaceRequestContext = {
  workspaceRoot: string;
  workspaceGeneration: number;
};

type ActiveLogContext = WorkspaceRequestContext & {
  logGeneration: number;
  filterKey: string;
  loadedCommitCount: number | null;
  appendRequestId?: number;
};

export class GitLogPanelProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "intellijGit.gitLog";
  private _view?: vscode.WebviewView;
  private _currentFilter: LogFilter = {};
  private _savedFilters: Map<string, LogFilter> = new Map();
  private _fileHistoryMode = false;
  private _activeWorkspaceRoot?: string;
  private _webviewReady = false;
  private _deferredMessages: ExtensionToWebviewMessage[] = [];
  private _gitOpChain: Promise<void> = Promise.resolve();
  private readonly _serviceContext = new AsyncLocalStorage<GitService>();
  private _workspaceGeneration = 0;
  private _logGeneration = 0;
  private _branchGeneration = 0;
  private _appendRequestSequence = 0;
  private _activeLogContext?: ActiveLogContext;
  private readonly _serializedMessageTypes = new Set<
    WebviewToExtensionMessage["type"]
  >([
    "checkout-branch",
    "checkout-and-rebase",
    "create-branch",
    "delete-branch",
    "cherry-pick",
    "cherry-pick-multiple",
    "revert-commit",
    "extract-changes-from-commit",
    "reset-to-commit",
    "create-tag",
    "rename-branch",
    "merge-branch",
    "rebase-onto",
    "push-branch",
    "set-upstream",
    "update-branch",
    "ignore-file",
    "stash-push",
    "stash-all-dialog",
    "stash-pop",
    "stash-apply",
    "stash-drop",
    "stash-clear",
    "uncommit",
    "reword-commit",
    "drop-commit",
    "fixup-commit",
    "squash-commit",
    "cherry-pick-continue",
    "cherry-pick-abort",
    "rebase-continue",
    "rebase-abort",
    "rebase-skip",
    "complete-merge",
    "merge-abort",
    "revert-abort",
    "delete-tag",
    "push-tag",
    "push-all-tags",
    "create-annotated-tag",
    "new-tag-at-commit",
    "quick-fetch",
    "quick-pull",
    "quick-push",
    "add-remote",
    "remove-remote",
    "rename-remote",
    "set-remote-url",
    "accept-theirs",
    "accept-yours",
    "cleanup-merged-branches",
    "push-up-to-commit",
    "create-patch-from-commit",
    "execute-interactive-rebase",
    "execute-push",
    "merge-branch-with-strategy",
    "pull-with-options",
    "reset-to-commit-with-mode",
    "commit-signed",
    "set-gpg-sign-commits",
    "set-gpg-signing-key",
    "clone-repo",
    "bisect-start",
    "bisect-bad",
    "bisect-good",
    "bisect-reset",
    "submodule-add",
    "submodule-update",
    "submodule-sync",
    "worktree-add",
    "worktree-remove",
    "apply-patch-file",
    "commit-amend-specific",
    "delete-remote-branch",
    "new-branch-from-branch",
    "new-branch-from-commit",
    "rename-branch-dialog",
    "create-branch-dialog",
  ]);

  constructor(
    private readonly _extensionUri: vscode.Uri,
    private readonly _gitServiceProxy: GitService,
  ) {
    this._syncWorkspaceRootState();
  }

  private get _gitService(): GitService {
    return (
      this._serviceContext.getStore() ??
      resolveFixedGitService(this._gitServiceProxy)
    );
  }

  private _getCurrentWorkspaceService(): GitService {
    return resolveFixedGitService(this._gitServiceProxy);
  }

  private _syncWorkspaceRootState(): void {
    const workspaceRoot = this._gitService.workspaceRoot;
    if (workspaceRoot === this._activeWorkspaceRoot) {
      return;
    }
    this._activeWorkspaceRoot = workspaceRoot;
    this._workspaceGeneration += 1;
    this._logGeneration += 1;
    this._branchGeneration += 1;
    this._activeLogContext = undefined;
    this._postMessage({ type: "loading", loading: false });
    this._currentFilter = {};
    this._fileHistoryMode = false;
    this._savedFilters = new Map();
    this._loadSavedFilters();
  }

  private _captureWorkspaceRequest(): WorkspaceRequestContext {
    this._syncWorkspaceRootState();
    return {
      workspaceRoot: this._gitService.workspaceRoot,
      workspaceGeneration: this._workspaceGeneration,
    };
  }

  private _isWorkspaceRequestCurrent(
    context: WorkspaceRequestContext,
  ): boolean {
    return (
      context.workspaceGeneration === this._workspaceGeneration &&
      context.workspaceRoot === this._activeWorkspaceRoot &&
      context.workspaceRoot ===
        this._getCurrentWorkspaceService().workspaceRoot
    );
  }

  private _getLogFilterKey(filter: LogFilter): string {
    const { skip: _skip, maxCount: _maxCount, ...baseFilter } = filter;
    return JSON.stringify(
      Object.fromEntries(
        Object.entries(baseFilter)
          .filter(([, value]) => value !== undefined)
          .sort(([left], [right]) => left.localeCompare(right)),
      ),
    );
  }

  private _enqueueGitOp(task: () => Promise<void>): Promise<void> {
    const next = this._gitOpChain.then(task, task);
    this._gitOpChain = next.catch(() => {});
    return next;
  }

  private async _refreshAfterMutation(
    refreshBranchSync = false,
  ): Promise<void> {
    try {
      await this.refresh();
      if (refreshBranchSync) await this._postBranchSync();
    } catch (error) {
      console.error("[IntelliJ Git] Post-mutation refresh failed:", error);
    }
  }

  private _shouldSerializeMessage(
    type: WebviewToExtensionMessage["type"],
  ): boolean {
    return this._serializedMessageTypes.has(type);
  }

  private _flushDeferredMessages(): void {
    if (!this._view || !this._webviewReady || this._deferredMessages.length === 0) {
      return;
    }
    const messages = this._deferredMessages.splice(0);
    for (const message of messages) {
      void this._view.webview.postMessage(message);
    }
  }

  private _getSavedFiltersPath(): string {
    this._syncWorkspaceRootState();
    return path.join(
      resolveGitDir(this._gitService.workspaceRoot),
      "intellij-git",
      "saved-filters.json",
    );
  }

  private _loadSavedFilters(): void {
    try {
      const filtersPath = this._getSavedFiltersPath();
      if (fs.existsSync(filtersPath)) {
        const data = JSON.parse(fs.readFileSync(filtersPath, "utf-8"));
        this._savedFilters = new Map(Object.entries(data));
      }
    } catch {
      /* ignore */
    }
  }

  private _persistSavedFilters(): void {
    try {
      const filtersPath = this._getSavedFiltersPath();
      const dir = path.dirname(filtersPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const obj = Object.fromEntries(this._savedFilters);
      fs.writeFileSync(filtersPath, JSON.stringify(obj, null, 2), "utf-8");
    } catch {
      /* ignore */
    }
  }

  private async _resolveRemote(preferred?: string): Promise<string> {
    const remotes = await this._gitService.getRemotes();
    if (preferred && remotes.includes(preferred)) {
      return preferred;
    }
    return remotes[0] || preferred || "origin";
  }

  private _parseUpstreamRef(
    upstream?: string,
  ): { remote: string; branch: string } | null {
    if (!upstream) {
      return null;
    }
    const slashIndex = upstream.indexOf("/");
    if (slashIndex <= 0 || slashIndex === upstream.length - 1) {
      return null;
    }
    return {
      remote: upstream.slice(0, slashIndex),
      branch: upstream.slice(slashIndex + 1),
    };
  }

  private async _resolvePushTarget(
    localBranch: string,
    preferredRemote?: string,
    upstream?: string,
  ): Promise<{ remote: string; remoteBranch: string }> {
    const upstreamRef = this._parseUpstreamRef(upstream);
    const remote = await this._resolveRemote(
      preferredRemote || upstreamRef?.remote,
    );
    return {
      remote,
      remoteBranch:
        upstreamRef && upstreamRef.remote === remote
          ? upstreamRef.branch
          : localBranch,
    };
  }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ): void {
    this._view = webviewView;
    this._webviewReady = false;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this._extensionUri, "dist"),
        vscode.Uri.joinPath(this._extensionUri, "resources"),
        vscode.Uri.joinPath(this._extensionUri, "node_modules"),
      ],
    };

    webviewView.webview.html = this._getHtml(webviewView.webview);
    webviewView.webview.onDidReceiveMessage(
      (msg: WebviewToExtensionMessage) => {
        this._handleMessage(msg).catch((e) => {
          console.error(
            "[IntelliJ Git] GitLogPanel message handler error:",
            (msg as any)?.type,
            e,
          );
          vscode.window.showErrorMessage(
            `Operation failed: ${e?.message ?? e}`,
          );
        });
      },
    );
  }

  async refresh(): Promise<void> {
    const service =
      this._serviceContext.getStore() ?? this._getCurrentWorkspaceService();
    await this._serviceContext.run(service, async () => {
      this._syncWorkspaceRootState();
      const workspaceRequest = this._captureWorkspaceRequest();
      if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
      await Promise.all([
        // Skip log reload when showing file/block history — the log message would
        // overwrite state.commits in the webview and corrupt the history view.
        this._fileHistoryMode
          ? Promise.resolve()
          : this._loadLog(this._currentFilter, false, workspaceRequest),
        this._loadBranches(workspaceRequest),
        this._postStashList(workspaceRequest),
        this._postSubmodules(false, workspaceRequest),
        this._postWorktrees(false, workspaceRequest),
        // Status bar ahead/behind: any refresh implies HEAD or remote-tracking
        // could have shifted (push/pull/merge/rebase/checkout/reset/...). Push
        // the fast sync alongside `branches-loaded` so the toolbar arrows update
        // the moment the operation completes, not 30s later on poll.
        this._postBranchSync(workspaceRequest),
      ]);
      if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
      // Also send operation state from the same fixed repository snapshot.
      const opState = this._gitService.getOperationState();
      this._postMessage({ type: "operation-state", state: opState });
    });
  }

  public postToWebview(msg: ExtensionToWebviewMessage): void {
    this._syncWorkspaceRootState();
    this._postMessage(msg);
  }

  public async showFileHistory(
    filePath: string,
    gitService: GitService = this._getCurrentWorkspaceService(),
  ): Promise<void> {
    await this._serviceContext.run(gitService, async () => {
      this._syncWorkspaceRootState();
      const workspaceRequest = this._captureWorkspaceRequest();
      this._fileHistoryMode = true;
      const { commits } = await this._gitService.getFileLog(filePath);
      if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
      GraphBuilder.buildGraph(commits);
      this._postMessage({
        type: "file-history-mode",
        filePath,
        historyFilePath: filePath,
        commits,
      });
    });
  }

  public async selectCommit(hash: string): Promise<void> {
    this._syncWorkspaceRootState();
    this._postMessage({ type: "select-commit", hash });
  }

  public async handleBlockHistory(
    filePath: string,
    startLine: number,
    endLine: number,
  ): Promise<void> {
    this._syncWorkspaceRootState();
    try {
      const result = await this._gitService.getBlockHistory(
        filePath,
        startLine,
        endLine,
      );
      GraphBuilder.buildGraph(result.commits);
      this._postMessage({
        type: "file-history-mode",
        filePath: `${filePath} (L${startLine}-L${endLine})`,
        historyFilePath: filePath,
        blockRange: { startLine, endLine },
        commits: result.commits,
      });
    } catch (e: any) {
      this._postMessage({
        type: "error",
        message: `Block history failed: ${e.message}`,
      });
    }
  }

  private async _handleMessage(msg: WebviewToExtensionMessage): Promise<void> {
    // The service proxy follows the active editor. Capture its concrete
    // repository at message receipt so queued operations and confirmation
    // dialogs cannot jump to another workspace root midway through a task.
    const fixedService = this._getCurrentWorkspaceService();
    await this._serviceContext.run(fixedService, async () => {
      this._syncWorkspaceRootState();
      if (this._shouldSerializeMessage(msg.type)) {
        await this._enqueueGitOp(() =>
          this._serviceContext.run(fixedService, () =>
            this._handleMessageInner(msg),
          ),
        );
        return;
      }
      await this._handleMessageInner(msg);
    });
  }

  private async _handleMessageInner(
    msg: WebviewToExtensionMessage,
  ): Promise<void> {
    switch (msg.type) {
      case "webview-ready":
        this._webviewReady = true;
        await this.refresh();
        this._flushDeferredMessages();
        break;

      case "refresh":
        this._fileHistoryMode = false;
        await this.refresh();
        break;

      case "fetch-log":
        this._fileHistoryMode = false;
        this._currentFilter = { ...msg.filter };
        await this._loadLog(this._currentFilter);
        break;

      case "fetch-more-log":
        await this._loadLog(
          { ...msg.filter, skip: msg.offset, maxCount: 1000 },
          true,
        );
        break;

      case "fetch-branches":
        await this._loadBranches();
        break;

      case "fetch-branch-sync":
        await this._postBranchSync();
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

      case "fetch-commit-files-for-extract": {
        try {
          const files = await this._gitService.getCommitFiles(msg.hash);
          this._postMessage({
            type: "commit-files-for-extract-loaded",
            hash: msg.hash,
            files: files.map((f) => f.path),
          });
        } catch (e: any) {
          vscode.window.showErrorMessage(`Failed to load commit files: ${e.message}`);
        }
        break;
      }

      case "open-diff": {
        const workspaceRoot = this._gitService.workspaceRoot;
        let leftRef = msg.leftRef;
        let rightRef = msg.rightRef;
        if (!leftRef || !rightRef) {
          if (!msg.hash) {
            break;
          }
          const { commits } = await this._gitService.getCommitDetail(msg.hash);
          const commit = commits[0];
          rightRef = msg.hash;
          leftRef = commit?.parents[0] || "__empty__";
        }
        const leftPath = msg.leftFilePath || msg.filePath;
        const rightPath = msg.rightFilePath || msg.filePath;
        const leftUri = GitFileContentProvider.createUri(
          leftPath,
          leftRef,
          workspaceRoot,
        );
        const rightUri = GitFileContentProvider.createUri(
          rightPath,
          rightRef,
          workspaceRoot,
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

      case "checkout-branch": {
        const doCheckout = async (): Promise<string> => {
          const { branches } = await this._gitService.getBranches();
          const targetBranch = branches.find((b) => b.name === msg.name);
          const isRemote = Boolean(targetBranch?.remote);
          let switchedTo = msg.name;
          if (isRemote) {
            const shortName = msg.name.replace(/^[^/]+\//, "");
            const localBranches = await this._gitService.getLocalBranchNames();
            if (localBranches.includes(shortName)) {
              const choice = await vscode.window.showWarningMessage(
                `A local branch '${shortName}' already exists. What would you like to do?`,
                "Checkout Local Branch",
                "Overwrite with Remote",
                "Cancel",
              );
              if (!choice || choice === "Cancel") throw new Error("cancelled");
              if (choice === "Checkout Local Branch") {
                await this._gitService.checkoutBranch(shortName);
                switchedTo = shortName;
              } else {
                await this._gitService.deleteBranch(shortName, true);
                await this._gitService.checkoutRemoteBranch(msg.name, shortName);
                switchedTo = shortName;
              }
            } else {
              await this._gitService.checkoutRemoteBranch(msg.name, shortName);
              switchedTo = shortName;
            }
          } else {
            await this._gitService.checkoutBranch(msg.name);
          }
          return switchedTo;
        };
        try {
          const switchedTo = await doCheckout();
          vscode.window.showInformationMessage(`Switched to '${switchedTo}'`);
          await this.refresh();
        } catch (e: any) {
          if (e.message === "cancelled") break;
          const isUncommitted =
            /Please commit your changes or stash them/i.test(e.message) ||
            /would be overwritten by checkout/i.test(e.message);
          if (isUncommitted) {
            const action = await vscode.window.showWarningMessage(
              `You have local changes that would be overwritten by checkout. What would you like to do?`,
              { modal: true },
              "Stash and Checkout",
              "Discard Changes and Checkout",
              "Cancel",
            );
            if (!action || action === "Cancel") break;
            try {
              if (action === "Stash and Checkout") {
                await this._gitService.stashPush(`Auto stash before checkout to ${msg.name}`);
                const switchedTo = await doCheckout();
                await this._gitService.stashPop(0);
                vscode.window.showInformationMessage(
                  `Switched to '${switchedTo}' (stash restored)`,
                );
              } else {
                await this._gitService.git(["checkout", "--", "."]);
                const switchedTo = await doCheckout();
                vscode.window.showInformationMessage(`Switched to '${switchedTo}'`);
              }
              await this.refresh();
            } catch (e2: any) {
              vscode.window.showErrorMessage(`Checkout failed: ${e2.message}`);
              await this.refresh();
            }
          } else {
            vscode.window.showErrorMessage(`Checkout failed: ${e.message}`);
          }
        }
        break;
      }

      case "checkout-and-rebase": {
        const confirmCAR = await vscode.window.showWarningMessage(
          `Checkout '${msg.name}' and rebase it onto current branch?`,
          { modal: true },
          "Checkout & Rebase",
        );
        if (confirmCAR !== "Checkout & Rebase") break;
        try {
          await this._gitService.checkoutAndRebase(msg.name);
          vscode.window.showInformationMessage(
            `Checked out '${msg.name}' and rebased`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Checkout and rebase failed: ${e.message}`,
          );
          await this.refresh();
        }
        break;
      }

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
          // Force-delete is already confirmed in the webview via
          // showDangerConfirmDialog; only the non-force path keeps the native
          // prompt.
          if (!msg.force) {
            const confirm = await vscode.window.showWarningMessage(
              `Delete branch '${msg.name}'?`,
              { modal: true },
              "Delete",
            );
            if (confirm !== "Delete") break;
          }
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
        } catch (e: any) {
          vscode.window.showErrorMessage(`Cherry-pick failed: ${e.message}`);
        } finally {
          await this._refreshAfterMutation();
        }
        break;

      case "cherry-pick-multiple": {
        let picked = 0;
        try {
          for (const hash of msg.hashes) {
            await this._gitService.cherryPick(hash);
            picked++;
          }
          vscode.window.showInformationMessage(
            `Cherry-picked ${picked} commits`,
          );
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Cherry-pick failed after ${picked}/${msg.hashes.length} commits: ${e.message}`,
          );
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      }

      case "revert-commit":
        try {
          await this._gitService.revertCommit(msg.hash);
          vscode.window.showInformationMessage(
            `Reverted ${msg.hash.substring(0, 8)}`,
          );
        } catch (e: any) {
          vscode.window.showErrorMessage(`Revert failed: ${e.message}`);
        } finally {
          await this._refreshAfterMutation();
        }
        break;

      case "extract-changes-from-commit": {
        try {
          await this._gitService.extractChangesFromCommit(
            msg.hash,
            msg.filePaths,
          );
          vscode.window.showInformationMessage(
            `Extracted ${msg.filePaths.length} file(s) from commit ${msg.hash.substring(0, 8)}`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Extract changes failed: ${e.message}`,
          );
        }
        break;
      }

      case "reset-to-commit": {
        // Webview already handles the confirm modal (info severity for
        // soft/mixed, danger for hard). No native warning needed.
        try {
          await this._gitService.resetToCommit(msg.hash, msg.mode);
          vscode.window.showInformationMessage(
            `Reset to ${msg.hash.substring(0, 8)} (${msg.mode})`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Reset failed: ${e.message}`);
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

      case "rebase-onto": {
        const confirmRO = await vscode.window.showWarningMessage(
          `Rebase current branch onto '${msg.name}'?`,
          { modal: true },
          "Rebase",
        );
        if (confirmRO !== "Rebase") break;
        try {
          await this._gitService.rebaseOnto(msg.name);
          vscode.window.showInformationMessage(`Rebased onto '${msg.name}'`);
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Rebase failed: ${e.message}`);
          await this.refresh();
        }
        break;
      }

      case "push-branch":
        try {
          const { remote, remoteBranch } = await this._resolvePushTarget(
            msg.name,
            msg.remote,
            msg.upstream,
          );
          await this._gitService.pushBranch(
            remote,
            msg.name,
            msg.force,
            msg.setUpstream,
            remoteBranch,
          );
          vscode.window.showInformationMessage(
            `Pushed '${msg.name}' to '${remote}/${remoteBranch}'`,
          );
          await this.refresh();
          await this._postBranchSync();
        } catch (e: any) {
          const errMsg: string = e.message ?? "";
          const isForcePushRejected =
            errMsg.includes("rejected") || errMsg.includes("non-fast-forward");

          if (isForcePushRejected) {
            const choice = await vscode.window.showWarningMessage(
              `Push rejected (non-fast-forward). The remote may have been force-pushed.`,
              "Fetch & Reset to Remote",
              "Cancel",
            );
            if (choice === "Fetch & Reset to Remote") {
              try {
                const { remote, remoteBranch } = await this._resolvePushTarget(
                  msg.name,
                  msg.remote,
                  msg.upstream,
                );
                await this._gitService.resetBranchToRemote(
                  remote,
                  remoteBranch,
                  msg.name,
                );
                vscode.window.showInformationMessage(
                  `Reset '${msg.name}' to '${remote}/${remoteBranch}'`,
                );
                await this.refresh();
                await this._postBranchSync();
              } catch (resetErr: any) {
                vscode.window.showErrorMessage(
                  `Reset failed: ${resetErr.message}`,
                );
              }
            }
          } else {
            vscode.window.showErrorMessage(`Push failed: ${errMsg}`);
          }
        }
        break;

      case "set-upstream":
        try {
          const [preferredRemote, ...rest] = msg.upstream.split("/");
          const resolvedRemote = await this._resolveRemote(preferredRemote);
          const upstreamBranch = rest.join("/") || msg.branch;
          const resolvedUpstream = `${resolvedRemote}/${upstreamBranch}`;
          await this._gitService.setUpstream(msg.branch, resolvedUpstream);
          vscode.window.showInformationMessage(
            `Set upstream of '${msg.branch}' to '${resolvedUpstream}'`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Set upstream failed: ${e.message}`);
        }
        break;

      case "update-branch": {
        try {
          const strategy: "merge" | "rebase" =
            msg.strategy === "rebase" ? "rebase" : "merge";
          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: `Updating branch '${msg.name}'...`,
            },
            async () => {
              await this._gitService.updateTrackingBranch(msg.name, strategy);
            },
          );
          vscode.window.showInformationMessage(
            `Branch '${msg.name}' updated from remote`,
          );
        } catch (e: any) {
          vscode.window.showErrorMessage(`Update branch failed: ${e.message}`);
        } finally {
          await this._refreshAfterMutation(true);
        }
        break;
      }

      case "compare-with-current":
        // Open the compare view in the main editor area as a separate webview
        // panel — mirrors IntelliJ's behaviour where Compare with X opens a
        // full editor tab rather than living in the bottom Git panel.
        try {
          // The main providers use a workspace-switching proxy. An editor tab
          // must stay bound to the repository it was opened from, otherwise
          // changing the active editor can silently redirect refresh/diff
          // actions to another workspace root.
          const compareGitService = new GitService(
            this._gitService.workspaceRoot,
          );
          const current = await compareGitService.getCurrentBranch();
          CompareBranchesPanel.show(
            this._extensionUri,
            compareGitService,
            current,
            msg.name,
          );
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
            const { commits } =
              await this._gitService.getCommitDetail(targetHash);
            if (commits.length > 0) {
              this._postMessage({
                type: "commit-detail-loaded",
                commit: commits[0],
                files,
              });
            }
          } catch (e: any) {
            vscode.window.showErrorMessage(`Commit not found: ${targetHash}`);
          }
        }
        break;
      }

      case "webview-focus":
        await vscode.commands.executeCommand(
          "setContext",
          "intellijGitFocus",
          msg.focused,
        );
        break;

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
      case "fetch-cherry-picked": {
        try {
          const cherryHashes = await this._gitService.getCherryPickedCommits(
            msg.compareBranch,
          );
          this._postMessage({
            type: "cherry-picked-loaded",
            hashes: Array.from(cherryHashes),
          });
        } catch (e: any) {
          this._postMessage({ type: "cherry-picked-loaded", hashes: [] });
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
        const uri = GitFileContentProvider.createUri(
          msg.filePath,
          msg.hash,
          this._gitService.workspaceRoot,
        );
        await vscode.commands.executeCommand("vscode.open", uri);
        break;
      }

      case "diff-with-local": {
        const leftUri = GitFileContentProvider.createUri(
          msg.filePath,
          msg.hash,
          this._gitService.workspaceRoot,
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
        const tagType = await vscode.window.showQuickPick(
          ["Lightweight Tag", "Annotated Tag"],
          { placeHolder: "Tag type" },
        );
        if (!tagType) break;
        try {
          if (tagType === "Annotated Tag") {
            const tagMessage = await vscode.window.showInputBox({
              title: "Tag Message",
              prompt: "Enter tag message",
              placeHolder: "Tag message",
            });
            if (tagMessage !== undefined) {
              await this._gitService.createAnnotatedTag(
                tagName.trim(),
                msg.hash,
                tagMessage,
              );
            } else {
              break;
            }
          } else {
            await this._gitService.createTag(tagName.trim(), msg.hash);
          }
          vscode.window.showInformationMessage(
            `Created tag '${tagName.trim()}'`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Create tag failed: ${e.message}`);
        }
        break;
      }

      // ── Stash operations ──

      case "fetch-stash-list": {
        try {
          const entries = await this._gitService.stashList();
          this._postMessage({ type: "stash-list-loaded", entries });
        } catch {
          this._postMessage({ type: "stash-list-loaded", entries: [] });
        }
        break;
      }

      case "stash-push": {
        try {
          await this._gitService.stashPush(msg.message, msg.filePaths);
          vscode.window.showInformationMessage("Changes stashed");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Stash failed: ${e.message}`);
        }
        break;
      }

      case "stash-all-dialog": {
        const message = await vscode.window.showInputBox({
          title: "Stash All Changes",
          prompt: "Stash message (optional)",
          ignoreFocusOut: true,
        });
        if (message === undefined) break;
        try {
          await this._gitService.stashPush(message || undefined);
          vscode.window.showInformationMessage("Changes stashed");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Stash failed: ${e.message}`);
        }
        break;
      }

      case "stash-pop": {
        try {
          await this._gitService.stashPop(msg.index);
          vscode.window.showInformationMessage("Stash popped");
        } catch (e: any) {
          vscode.window.showErrorMessage(`Stash pop failed: ${e.message}`);
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      }

      case "stash-apply": {
        try {
          await this._gitService.stashApply(msg.index);
          vscode.window.showInformationMessage("Stash applied");
        } catch (e: any) {
          vscode.window.showErrorMessage(`Stash apply failed: ${e.message}`);
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      }

      case "stash-drop": {
        const confirmSD = await vscode.window.showWarningMessage(
          "Drop this stash entry? This cannot be undone.",
          { modal: true },
          "Drop",
        );
        if (confirmSD !== "Drop") break;
        try {
          await this._gitService.stashDrop(msg.index);
          vscode.window.showInformationMessage("Stash dropped");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Stash drop failed: ${e.message}`);
        }
        break;
      }

      case "stash-clear": {
        const confirmClear = await vscode.window.showWarningMessage(
          "Clear all stash entries? This cannot be undone.",
          { modal: true },
          "Clear All",
        );
        if (confirmClear === "Clear All") {
          try {
            await this._gitService.stashClear();
            vscode.window.showInformationMessage("All stashes cleared");
            this._postMessage({ type: "stash-list-loaded", entries: [] });
          } catch (e: any) {
            vscode.window.showErrorMessage(`Stash clear failed: ${e.message}`);
          }
        }
        break;
      }

      // ── Uncommit / Drop / Fixup ──

      case "uncommit": {
        try {
          await this._gitService.uncommit();
          vscode.window.showInformationMessage(
            "Last commit undone, changes preserved",
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Uncommit failed: ${e.message}`);
        }
        break;
      }

      case "reword-commit": {
        const currentMsg = await this._gitService.getCommitDetail(msg.hash);
        const currentSubject =
          currentMsg.commits.length > 0 ? currentMsg.commits[0].subject : "";
        const newMessage = await vscode.window.showInputBox({
          title: "Reword Commit Message",
          prompt: `Enter new message for ${msg.hash.substring(0, 8)}`,
          value: currentSubject,
        });
        if (newMessage !== undefined && newMessage !== currentSubject) {
          try {
            await this._gitService.rewordCommit(msg.hash, newMessage);
            vscode.window.showInformationMessage("Commit message updated");
            await this.refresh();
          } catch (e: any) {
            vscode.window.showErrorMessage(`Reword failed: ${e.message}`);
          }
        }
        break;
      }

      case "drop-commit": {
        // Confirmation handled in webview via showDangerConfirmDialog.
        try {
          await this._gitService.dropCommit(msg.hash);
          vscode.window.showInformationMessage("Commit dropped");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Drop commit failed: ${e.message}`);
        }
        break;
      }

      case "fixup-commit": {
        try {
          await this._gitService.fixupCommit(msg.hash);
          vscode.window.showInformationMessage(
            `Created fixup commit for ${msg.hash.substring(0, 8)}`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Fixup failed: ${e.message}`);
        }
        break;
      }

      case "squash-commit": {
        try {
          await this._gitService.createSquashCommit(msg.hash);
          vscode.window.showInformationMessage(
            `Created squash commit for ${(msg.hash as string).substring(0, 8)}`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Squash commit failed: ${e.message}`);
        }
        break;
      }

      // ── Cherry-pick / Rebase / Merge continuations ──

      case "cherry-pick-continue": {
        try {
          await this._gitService.cherryPickContinue();
          vscode.window.showInformationMessage("Cherry-pick continued");
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Cherry-pick continue failed: ${e.message}`,
          );
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      }

      case "cherry-pick-abort": {
        try {
          await this._gitService.cherryPickAbort();
          vscode.window.showInformationMessage("Cherry-pick aborted");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Cherry-pick abort failed: ${e.message}`,
          );
        }
        break;
      }

      case "rebase-continue": {
        try {
          await this._gitService.rebaseContinue();
          vscode.window.showInformationMessage("Rebase continued");
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Rebase continue failed: ${e.message}`,
          );
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      }

      case "rebase-abort": {
        try {
          await this._gitService.rebaseAbort();
          vscode.window.showInformationMessage("Rebase aborted");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Rebase abort failed: ${e.message}`);
        }
        break;
      }

      case "rebase-skip": {
        try {
          await this._gitService.rebaseSkip();
          vscode.window.showInformationMessage("Rebase step skipped");
        } catch (e: any) {
          vscode.window.showErrorMessage(`Rebase skip failed: ${e.message}`);
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      }

      case "complete-merge": {
        try {
          await this._gitService.completeMerge();
          vscode.window.showInformationMessage("Merge commit created");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Complete merge failed: ${e.message}`);
        }
        break;
      }

      case "merge-abort": {
        try {
          await this._gitService.mergeAbort();
          vscode.window.showInformationMessage("Merge aborted");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Merge abort failed: ${e.message}`);
        }
        break;
      }

      case "revert-abort": {
        try {
          await this._gitService.revertAbort();
          vscode.window.showInformationMessage("Revert aborted");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Revert abort failed: ${e.message}`);
        }
        break;
      }

      // ── Tags (extended) ──

      case "delete-tag": {
        const confirmDT = await vscode.window.showWarningMessage(
          `Delete tag '${msg.name}'?`,
          { modal: true },
          "Delete",
        );
        if (confirmDT !== "Delete") break;
        try {
          await this._gitService.deleteTag(msg.name);
          vscode.window.showInformationMessage(`Deleted tag '${msg.name}'`);
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Delete tag failed: ${e.message}`);
        }
        break;
      }

      case "push-tag": {
        try {
          const remote = await this._resolveRemote(msg.remote);
          await this._gitService.pushTag(msg.name, remote);
          vscode.window.showInformationMessage(
            `Pushed tag '${msg.name}' to '${remote}'`,
          );
        } catch (e: any) {
          vscode.window.showErrorMessage(`Push tag failed: ${e.message}`);
        }
        break;
      }

      case "push-all-tags": {
        try {
          const remote = await this._resolveRemote(msg.remote);
          await this._gitService.pushAllTags(remote);
          vscode.window.showInformationMessage(
            `Pushed all tags to '${remote}'`,
          );
        } catch (e: any) {
          vscode.window.showErrorMessage(`Push tags failed: ${e.message}`);
        }
        break;
      }

      case "create-annotated-tag": {
        try {
          await this._gitService.createAnnotatedTag(
            msg.name,
            msg.hash,
            msg.message,
          );
          vscode.window.showInformationMessage(
            `Created annotated tag '${msg.name}'`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Create tag failed: ${e.message}`);
        }
        break;
      }

      // ── Remotes ──

      case "quick-fetch": {
        try {
          await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: "Fetching all remotes..." },
            async () => { await this._gitService.fetch(); }
          );
          await this.refresh();
          await this._postBranchSync();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Fetch failed: ${e.message}`);
        }
        break;
      }

      case "quick-pull": {
        try {
          await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: "Pulling..." },
            async () => { await this._gitService.pull(); }
          );
        } catch (e: any) {
          vscode.window.showErrorMessage(`Pull failed: ${e.message}`);
        } finally {
          await this._refreshAfterMutation(true);
        }
        break;
      }

      case "quick-push": {
        try {
          const currentBranch = await this._gitService.getCurrentBranch();
          if (!currentBranch) { vscode.window.showErrorMessage("No current branch"); break; }
          const { branches } = await this._gitService.getBranches();
          const currentBranchInfo = branches.find(
            (branch) => branch.name === currentBranch && !branch.remote,
          );
          const { remote, remoteBranch } = await this._resolvePushTarget(
            currentBranch,
            currentBranchInfo?.upstream?.split("/")[0],
            currentBranchInfo?.upstream,
          );
          const setUpstream = !currentBranchInfo?.upstream;
          await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: `Pushing '${currentBranch}'...` },
            async () => {
              await this._gitService.pushBranch(
                remote,
                currentBranch,
                false,
                setUpstream,
                remoteBranch,
              );
            }
          );
          vscode.window.showInformationMessage(
            `Pushed '${currentBranch}' to '${remote}/${remoteBranch}'`,
          );
          await this.refresh();
          await this._postBranchSync();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Push failed: ${e.message}`);
        }
        break;
      }

      case "fetch-remotes": {
        try {
          const remotes = await this._gitService.getRemoteUrls();
          this._postMessage({ type: "remotes-loaded", remotes });
        } catch {
          this._postMessage({ type: "remotes-loaded", remotes: [] });
        }
        break;
      }

      case "add-remote": {
        try {
          await this._gitService.addRemote(msg.name, msg.url);
          vscode.window.showInformationMessage(`Added remote '${msg.name}'`);
          const remotes = await this._gitService.getRemoteUrls();
          this._postMessage({ type: "remotes-loaded", remotes });
        } catch (e: any) {
          vscode.window.showErrorMessage(`Add remote failed: ${e.message}`);
        }
        break;
      }

      case "remove-remote": {
        try {
          await this._gitService.removeRemote(msg.name);
          vscode.window.showInformationMessage(`Removed remote '${msg.name}'`);
          const remotes = await this._gitService.getRemoteUrls();
          this._postMessage({ type: "remotes-loaded", remotes });
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Remove remote failed: ${e.message}`);
        }
        break;
      }

      case "rename-remote": {
        try {
          await this._gitService.renameRemote(msg.oldName, msg.newName);
          vscode.window.showInformationMessage(
            `Renamed remote '${msg.oldName}' to '${msg.newName}'`,
          );
          const remotes = await this._gitService.getRemoteUrls();
          this._postMessage({ type: "remotes-loaded", remotes });
        } catch (e: any) {
          vscode.window.showErrorMessage(`Rename remote failed: ${e.message}`);
        }
        break;
      }

      case "set-remote-url": {
        try {
          await this._gitService.setRemoteUrl(msg.name, msg.url);
          vscode.window.showInformationMessage(
            `Updated URL for remote '${msg.name}'`,
          );
          const remotes = await this._gitService.getRemoteUrls();
          this._postMessage({ type: "remotes-loaded", remotes });
        } catch (e: any) {
          vscode.window.showErrorMessage(`Set URL failed: ${e.message}`);
        }
        break;
      }

      // ── Operation State ──

      case "fetch-operation-state": {
        const opState = this._gitService.getOperationState();
        this._postMessage({ type: "operation-state", state: opState });
        break;
      }

      // ── Compare two commits ──

      case "compare-two-commits": {
        try {
          const files = await this._gitService.compareCommits(
            msg.hash1,
            msg.hash2,
          );
          this._postMessage({
            type: "compare-commits-loaded",
            hash1: msg.hash1,
            hash2: msg.hash2,
            files,
          });
          // Also open the first file's diff
          if (files.length > 0) {
            const leftUri = GitFileContentProvider.createUri(
              files[0].oldPath || files[0].path,
              msg.hash1,
              this._gitService.workspaceRoot,
            );
            const rightUri = GitFileContentProvider.createUri(
              files[0].path,
              msg.hash2,
              this._gitService.workspaceRoot,
            );
            await vscode.commands.executeCommand(
              "vscode.diff",
              leftUri,
              rightUri,
              `${files[0].path} (${msg.hash1.substring(0, 8)} ↔ ${msg.hash2.substring(0, 8)})`,
            );
          }
        } catch (e: any) {
          vscode.window.showErrorMessage(`Compare failed: ${e.message}`);
        }
        break;
      }

      // ── Conflict resolution ──

      case "accept-theirs": {
        try {
          await this._gitService.acceptTheirs(msg.path);
          vscode.window.showInformationMessage(
            `Accepted theirs for '${msg.path}'`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Accept theirs failed: ${e.message}`);
        }
        break;
      }

      case "accept-yours": {
        try {
          await this._gitService.acceptYours(msg.path);
          vscode.window.showInformationMessage(
            `Accepted yours for '${msg.path}'`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Accept yours failed: ${e.message}`);
        }
        break;
      }

      case "fetch-conflict-files": {
        try {
          const files = await this._gitService.getConflictFiles();
          this._postMessage({ type: "conflict-files-loaded", files });
        } catch {
          this._postMessage({ type: "conflict-files-loaded", files: [] });
        }
        break;
      }

      // ── Cleanup merged branches ──

      case "cleanup-merged-branches": {
        try {
          const merged = await this._gitService.getMergedBranches();
          if (merged.length === 0) {
            vscode.window.showInformationMessage(
              "No merged branches to clean up",
            );
            break;
          }
          const selected = await vscode.window.showQuickPick(
            merged.map((b) => ({ label: b, picked: true })),
            {
              canPickMany: true,
              placeHolder: "Select branches to delete",
              title: "Cleanup Merged Branches",
            },
          );
          if (selected && selected.length > 0) {
            await this._gitService.deleteMultipleBranches(
              selected.map((s) => s.label),
            );
            vscode.window.showInformationMessage(
              `Deleted ${selected.length} merged branch(es)`,
            );
            await this.refresh();
          }
        } catch (e: any) {
          vscode.window.showErrorMessage(`Cleanup failed: ${e.message}`);
        }
        break;
      }

      // ── Push up to commit ──

      case "push-up-to-commit": {
        // Webview already confirmed (danger severity). No native warning.
        const remote = await this._resolveRemote(msg.remote);
        try {
          await this._gitService.pushUpToCommit(msg.hash, remote);
          vscode.window.showInformationMessage(
            `Pushed up to ${msg.hash.substring(0, 8)} on '${remote}'`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Push failed: ${e.message}`);
        }
        break;
      }

      // ── Patch ──

      case "create-patch": {
        try {
          const patch = await this._gitService.createPatch(
            msg.filePaths,
            msg.staged,
          );
          if (!patch.trim()) {
            vscode.window.showInformationMessage(
              "No changes to create patch from",
            );
            break;
          }
          const action = await vscode.window.showQuickPick(
            ["Save to File", "Copy to Clipboard"],
            { placeHolder: "Patch output" },
          );
          if (action === "Copy to Clipboard") {
            await vscode.env.clipboard.writeText(patch);
            vscode.window.showInformationMessage("Patch copied to clipboard");
          } else if (action === "Save to File") {
            const uri = await vscode.window.showSaveDialog({
              defaultUri: vscode.Uri.file(
                path.join(this._gitService.workspaceRoot, "changes.patch"),
              ),
              filters: { Patches: ["patch", "diff"] },
            });
            if (uri) {
              fs.writeFileSync(uri.fsPath, patch, "utf-8");
              vscode.window.showInformationMessage(
                `Patch saved to ${uri.fsPath}`,
              );
            }
          }
        } catch (e: any) {
          vscode.window.showErrorMessage(`Create patch failed: ${e.message}`);
        }
        break;
      }

      case "create-patch-from-commit": {
        try {
          const patch = await this._gitService.createPatchFromCommit(msg.hash);
          const action = await vscode.window.showQuickPick(
            ["Save to File", "Copy to Clipboard"],
            { placeHolder: "Patch output" },
          );
          if (action === "Copy to Clipboard") {
            await vscode.env.clipboard.writeText(patch);
            vscode.window.showInformationMessage("Patch copied to clipboard");
          } else if (action === "Save to File") {
            const uri = await vscode.window.showSaveDialog({
              defaultUri: vscode.Uri.file(
                path.join(
                  this._gitService.workspaceRoot,
                  `${msg.hash.substring(0, 8)}.patch`,
                ),
              ),
              filters: { Patches: ["patch", "diff"] },
            });
            if (uri) {
              fs.writeFileSync(uri.fsPath, patch, "utf-8");
              vscode.window.showInformationMessage(
                `Patch saved to ${uri.fsPath}`,
              );
            }
          }
        } catch (e: any) {
          vscode.window.showErrorMessage(`Create patch failed: ${e.message}`);
        }
        break;
      }

      // ── Open in browser / Copy web link ──

      case "open-in-browser": {
        try {
          const webUrl = await this._gitService.getWebUrl(
            msg.filePath,
            msg.hash,
          );
          if (webUrl) {
            await vscode.env.openExternal(vscode.Uri.parse(webUrl));
          } else {
            vscode.window.showWarningMessage("Could not determine remote URL.");
          }
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Open in browser failed: ${e.message}`,
          );
        }
        break;
      }

      case "copy-web-link": {
        try {
          const webUrl = await this._gitService.getWebUrl(
            msg.filePath,
            msg.hash,
          );
          if (webUrl) {
            await vscode.env.clipboard.writeText(webUrl);
            vscode.window.showInformationMessage("Link copied to clipboard");
          } else {
            vscode.window.showWarningMessage("Could not determine remote URL.");
          }
        } catch (e: any) {
          vscode.window.showErrorMessage(`Copy link failed: ${e.message}`);
        }
        break;
      }

      // ── Open exclude file ──

      case "open-exclude-file": {
        try {
          const excludePath = await this._gitService.openExcludeFile();
          const doc = await vscode.workspace.openTextDocument(excludePath);
          await vscode.window.showTextDocument(doc);
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Open exclude file failed: ${e.message}`,
          );
        }
        break;
      }

      // ── Block history ──

      case "show-block-history": {
        try {
          const { commits } = await this._gitService.getBlockHistory(
            msg.filePath,
            msg.startLine,
            msg.endLine,
          );
          GraphBuilder.buildGraph(commits);
          this._postMessage({
            type: "file-history-mode",
            filePath: `${msg.filePath} (L${msg.startLine}-L${msg.endLine})`,
            historyFilePath: msg.filePath,
            blockRange: {
              startLine: msg.startLine,
              endLine: msg.endLine,
            },
            commits,
          });
        } catch (e: any) {
          vscode.window.showErrorMessage(`Block history failed: ${e.message}`);
        }
        break;
      }

      // ── Delete remote branch ──

      case "delete-remote-branch": {
        const confirmRemoteDel = await vscode.window.showWarningMessage(
          `Delete remote branch '${msg.name}' from '${msg.remote}'? This affects the remote.`,
          { modal: true },
          "Delete",
        );
        if (confirmRemoteDel === "Delete") {
          try {
            await this._gitService.git([
              "push",
              msg.remote,
              "--delete",
              msg.name,
            ]);
            vscode.window.showInformationMessage(
              `Deleted remote branch '${msg.remote}/${msg.name}'`,
            );
            await this.refresh();
          } catch (e: any) {
            vscode.window.showErrorMessage(
              `Delete remote branch failed: ${e.message}`,
            );
          }
        }
        break;
      }

      // ── Console log ──

      case "fetch-console-log": {
        const entries = this._gitService.getConsoleLog();
        this._postMessage({ type: "console-output", entries });
        break;
      }

      // ── Interactive Rebase ──

      case "fetch-interactive-rebase": {
        try {
          const entries = await this._gitService.getRebaseEntries(msg.onto);
          this._postMessage({
            type: "interactive-rebase-loaded",
            entries: entries.map((e) => ({
              action: "pick" as const,
              hash: e.hash,
              shortHash: e.hash.substring(0, 8),
              subject: e.subject,
            })),
            onto: msg.onto,
          });
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Load rebase entries failed: ${e.message}`,
          );
        }
        break;
      }

      case "execute-interactive-rebase": {
        try {
          await this._gitService.executeInteractiveRebase(
            msg.onto,
            msg.entries,
            msg.autosquash,
          );
          this._postMessage({ type: "interactive-rebase-done", success: true });
          vscode.window.showInformationMessage("Interactive rebase completed");
        } catch (e: any) {
          this._postMessage({
            type: "interactive-rebase-done",
            success: false,
            error: e.message,
          });
          vscode.window.showErrorMessage(
            `Interactive rebase failed: ${e.message}`,
          );
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      }

      // ── Push preview / dialog ──

      case "fetch-push-preview": {
        try {
          const { remote, remoteBranch } = await this._resolvePushTarget(
            msg.branch,
            msg.remote,
            msg.upstream,
          );
          const commits = await this._gitService.getAheadCommits(
            remote,
            msg.branch,
            remoteBranch,
          );
          this._postMessage({
            type: "push-preview-loaded",
            remote,
            branch: msg.branch,
            upstream:
              msg.upstream ||
              (remoteBranch !== msg.branch
                ? `${remote}/${remoteBranch}`
                : undefined),
            commits,
          });
        } catch (e: any) {
          vscode.window.showErrorMessage(`Push preview failed: ${e.message}`);
        }
        break;
      }

      case "execute-push": {
        try {
          const { remote, remoteBranch } = await this._resolvePushTarget(
            msg.branch,
            msg.remote,
            msg.upstream,
          );
          await this._gitService.pushBranch(
            remote,
            msg.branch,
            msg.force,
            msg.setUpstream,
            remoteBranch,
          );
          vscode.window.showInformationMessage(
            `Pushed '${msg.branch}' to '${remote}/${remoteBranch}'`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Push failed: ${e.message}`);
        }
        break;
      }

      // ── Compare branches (file tree) ──

      case "compare-branches": {
        try {
          const files = await this._gitService.compareBranches(
            msg.from,
            msg.to,
          );
          this._postMessage({
            type: "compare-commits-loaded",
            hash1: msg.from,
            hash2: msg.to,
            files,
          });
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Compare branches failed: ${e.message}`,
          );
        }
        break;
      }

      // ── Merge with strategy ──

      case "merge-branch-with-strategy": {
        try {
          await this._gitService.mergeBranchWithStrategy(
            msg.name,
            msg.strategy,
            msg.message,
            msg.noCommit,
            msg.noVerify,
            msg.allowUnrelatedHistories,
          );
          vscode.window.showInformationMessage(
            `Merged '${msg.name}' into current branch (${msg.strategy})`,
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
      }

      // ── Pull with options ──

      case "pull-with-options": {
        try {
          await this._gitService.pullWithOptions(
            msg.remote,
            msg.branch,
            msg.strategy,
          );
          vscode.window.showInformationMessage("Pull complete");
          await this.refresh();
          await this._postBranchSync();
        } catch (e: any) {
          if (e.message && e.message.toLowerCase().includes("conflict")) {
            vscode.window.showWarningMessage(
              "Pull resulted in conflicts. Please resolve them.",
            );
          } else {
            vscode.window.showErrorMessage(`Pull failed: ${e.message}`);
          }
          await this.refresh();
          await this._postBranchSync();
        }
        break;
      }

      // ── Reset with mode (including keep) ──

      case "reset-to-commit-with-mode": {
        // Webview confirms all modes ("hard" with danger severity, "keep"
        // with info severity). No native warning needed.
        try {
          if (msg.mode === "keep") {
            await this._gitService.resetToCommitKeep(msg.hash);
          } else {
            await this._gitService.resetToCommit(msg.hash, msg.mode);
          }
          vscode.window.showInformationMessage(
            `Reset to ${msg.hash.substring(0, 8)} (${msg.mode})`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Reset failed: ${e.message}`);
        }
        break;
      }

      // ── GPG Config ──

      case "commit-signed": {
        try {
          const hash = await this._gitService.commitSigned(
            msg.message,
            msg.amend,
          );
          vscode.window.showInformationMessage(
            `Signed commit created: ${hash}`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Signed commit failed: ${e.message}`);
        }
        break;
      }

      case "fetch-gpg-config": {
        try {
          const [signCommits, signingKey] = await Promise.all([
            this._gitService.getGpgSignCommits(),
            this._gitService.getGpgSigningKey(),
          ]);
          this._postMessage({
            type: "gpg-config-loaded",
            signCommits,
            signingKey,
          });
        } catch {
          this._postMessage({
            type: "gpg-config-loaded",
            signCommits: false,
            signingKey: "",
          });
        }
        break;
      }

      case "set-gpg-sign-commits": {
        try {
          await this._gitService.setGpgSignCommits(msg.enabled);
          vscode.window.showInformationMessage(
            `GPG signing ${msg.enabled ? "enabled" : "disabled"}`,
          );
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Set GPG signing failed: ${e.message}`,
          );
        }
        break;
      }

      case "set-gpg-signing-key": {
        try {
          await this._gitService.setGpgSigningKey(msg.key.trim());
          vscode.window.showInformationMessage("GPG signing key updated");
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Set GPG signing key failed: ${e.message}`,
          );
        }
        break;
      }

      // ── Clone ──

      case "clone-repo": {
        try {
          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: "Cloning repository...",
              cancellable: false,
            },
            async () => {
              await this._gitService.cloneRepo(
                msg.url,
                msg.directory,
                msg.shallow,
                msg.branch,
              );
            },
          );
          vscode.window.showInformationMessage(`Cloned to ${msg.directory}`);
          // Offer to open the cloned directory
          const open = await vscode.window.showInformationMessage(
            "Open cloned repository?",
            "Open",
            "Open in New Window",
          );
          if (open === "Open") {
            await vscode.commands.executeCommand(
              "vscode.openFolder",
              vscode.Uri.file(msg.directory),
              false,
            );
          } else if (open === "Open in New Window") {
            await vscode.commands.executeCommand(
              "vscode.openFolder",
              vscode.Uri.file(msg.directory),
              true,
            );
          }
        } catch (e: any) {
          vscode.window.showErrorMessage(`Clone failed: ${e.message}`);
        }
        break;
      }

      // ── Bisect ──

      case "bisect-start": {
        try {
          const output = await this._gitService.bisectStart(msg.bad, msg.good);
          this._postMessage({ type: "bisect-output", output });
          vscode.window.showInformationMessage("Bisect started");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Bisect start failed: ${e.message}`);
        }
        break;
      }

      case "bisect-bad": {
        try {
          const output = await this._gitService.bisectBad(msg.ref);
          this._postMessage({ type: "bisect-output", output });
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Bisect bad failed: ${e.message}`);
        }
        break;
      }

      case "bisect-good": {
        try {
          const output = await this._gitService.bisectGood(msg.ref);
          this._postMessage({ type: "bisect-output", output });
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Bisect good failed: ${e.message}`);
        }
        break;
      }

      case "bisect-reset": {
        try {
          await this._gitService.bisectReset();
          vscode.window.showInformationMessage("Bisect session ended");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Bisect reset failed: ${e.message}`);
        }
        break;
      }

      case "bisect-log": {
        try {
          const output = await this._gitService.bisectLog();
          this._postMessage({ type: "bisect-output", output });
        } catch (e: any) {
          vscode.window.showErrorMessage(`Bisect log failed: ${e.message}`);
        }
        break;
      }

      // ── Submodules ──

      case "fetch-submodules": {
        await this._postSubmodules(true);
        break;
      }

      case "submodule-add": {
        try {
          await this._gitService.submoduleAdd(msg.url, msg.path);
          vscode.window.showInformationMessage(
            `Added submodule from ${msg.url}`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Add submodule failed: ${e.message}`);
        }
        break;
      }

      case "submodule-update": {
        try {
          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: "Updating submodules...",
            },
            async () => {
              await this._gitService.submoduleUpdate(msg.init);
            },
          );
          vscode.window.showInformationMessage("Submodules updated");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Submodule update failed: ${e.message}`,
          );
        }
        break;
      }

      case "submodule-sync": {
        try {
          await this._gitService.submoduleSync();
          vscode.window.showInformationMessage("Submodules synced");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Submodule sync failed: ${e.message}`);
        }
        break;
      }

      // ── Worktrees ──

      case "fetch-worktrees": {
        await this._postWorktrees(true);
        break;
      }

      case "worktree-add": {
        try {
          await this._gitService.worktreeAdd(msg.path, msg.branch);
          vscode.window.showInformationMessage(`Added worktree at ${msg.path}`);
          const worktrees = await this._gitService.worktreeList();
          this._postMessage({ type: "worktrees-loaded", worktrees });
        } catch (e: any) {
          vscode.window.showErrorMessage(`Add worktree failed: ${e.message}`);
        }
        break;
      }

      case "worktree-remove": {
        const confirmWt = await vscode.window.showWarningMessage(
          `Remove worktree at '${msg.path}'?`,
          { modal: true },
          "Remove",
        );
        if (confirmWt === "Remove") {
          try {
            await this._gitService.worktreeRemove(msg.path);
            vscode.window.showInformationMessage("Worktree removed");
            const worktrees = await this._gitService.worktreeList();
            this._postMessage({ type: "worktrees-loaded", worktrees });
          } catch (e: any) {
            vscode.window.showErrorMessage(
              `Remove worktree failed: ${e.message}`,
            );
          }
        }
        break;
      }

      case "close-panel": {
        // Close the bottom panel that contains the git-log view
        await vscode.commands.executeCommand("workbench.action.closePanel");
        break;
      }

      case "go-to-hash-dialog": {
        const hash = await vscode.window.showInputBox({
          title: "Go to Commit",
          prompt: "Enter commit hash",
          ignoreFocusOut: true,
        });
        if (!hash?.trim()) break;
        const targetHash = hash.trim();
        this._postMessage({ type: "select-commit", hash: targetHash });
        try {
          const files = await this._gitService.getCommitFiles(targetHash);
          const { commits } =
            await this._gitService.getCommitDetail(targetHash);
          if (commits.length > 0) {
            this._postMessage({
              type: "commit-detail-loaded",
              commit: commits[0],
              files,
            });
          }
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Commit not found: ${e?.message ?? e}`,
          );
        }
        break;
      }

      case "save-filter-dialog": {
        const name = await vscode.window.showInputBox({
          title: "Save Log Filter",
          prompt: "Filter name",
          ignoreFocusOut: true,
        });
        if (!name?.trim()) break;
        this._savedFilters.set(name.trim(), msg.filter);
        this._persistSavedFilters();
        this._postMessage({
          type: "saved-filters-loaded",
          filters: Array.from(this._savedFilters.entries()).map(
            ([n, filter]) => ({ name: n, filter }),
          ),
        });
        vscode.window.showInformationMessage(`Saved filter '${name.trim()}'`);
        break;
      }

      case "create-branch-dialog": {
        const branchName = await vscode.window.showInputBox({
          title: "New Branch",
          prompt: "Enter new branch name",
          placeHolder: "branch-name",
          validateInput: (v) =>
            v.trim() ? undefined : "Branch name cannot be empty",
          ignoreFocusOut: true,
        });
        if (!branchName?.trim()) break;
        try {
          await this._gitService.createBranch(branchName.trim(), "HEAD");
          vscode.window.showInformationMessage(
            `Created branch '${branchName.trim()}'`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Create branch failed: ${e.message}`);
        }
        break;
      }

      // ── Patch Import ──

      case "apply-patch-file": {
        try {
          // First check if patch applies cleanly
          try {
            await this._gitService.applyPatchFromFile(msg.filePath, true);
          } catch (checkErr: any) {
            const proceed = await vscode.window.showWarningMessage(
              `Patch may not apply cleanly: ${checkErr.message}. Apply anyway?`,
              { modal: true },
              "Apply",
            );
            if (proceed !== "Apply") break;
          }
          await this._gitService.applyPatchFromFile(msg.filePath);
          vscode.window.showInformationMessage("Patch applied successfully");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Apply patch failed: ${e.message}`);
        }
        break;
      }

      // ── Saved Filters ──

      case "save-log-filter": {
        this._savedFilters.set(msg.name, msg.filter);
        this._persistSavedFilters();
        this._postMessage({
          type: "saved-filters-loaded",
          filters: Array.from(this._savedFilters.entries()).map(
            ([name, filter]) => ({ name, filter }),
          ),
        });
        break;
      }

      case "fetch-saved-filters": {
        this._loadSavedFilters();
        this._postMessage({
          type: "saved-filters-loaded",
          filters: Array.from(this._savedFilters.entries()).map(
            ([name, filter]) => ({ name, filter }),
          ),
        });
        break;
      }

      case "delete-saved-filter": {
        this._savedFilters.delete(msg.name);
        this._persistSavedFilters();
        this._postMessage({
          type: "saved-filters-loaded",
          filters: Array.from(this._savedFilters.entries()).map(
            ([name, filter]) => ({ name, filter }),
          ),
        });
        break;
      }
    }
  }

  private async _loadLog(
    filter: LogFilter,
    append = false,
    workspaceRequest = this._captureWorkspaceRequest(),
  ): Promise<void> {
    if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
    const filterKey = this._getLogFilterKey(filter);
    let logContext: ActiveLogContext;
    let appendRequestId: number | undefined;

    if (append) {
      const active = this._activeLogContext;
      if (
        !active ||
        active.workspaceGeneration !== workspaceRequest.workspaceGeneration ||
        active.workspaceRoot !== workspaceRequest.workspaceRoot ||
        active.logGeneration !== this._logGeneration ||
        active.filterKey !== filterKey ||
        active.loadedCommitCount === null ||
        filter.skip !== active.loadedCommitCount ||
        active.appendRequestId !== undefined
      ) {
        return;
      }
      logContext = active;
      appendRequestId = ++this._appendRequestSequence;
      active.appendRequestId = appendRequestId;
    } else {
      logContext = {
        ...workspaceRequest,
        logGeneration: ++this._logGeneration,
        filterKey,
        loadedCommitCount: null,
      };
      this._activeLogContext = logContext;
    }

    const isLogContextCurrent = () =>
      this._activeLogContext === logContext &&
      logContext.logGeneration === this._logGeneration &&
      this._isWorkspaceRequestCurrent(logContext);
    const isCurrent = () =>
      isLogContextCurrent() &&
      (!append || logContext.appendRequestId === appendRequestId);

    const service = this._gitService;
    const getLog = service.getLog.bind(service);
    this._postMessage({ type: "loading", loading: true });
    try {
      const { commits, hasMore } = await getLog(filter);
      if (!isCurrent()) return;
      GraphBuilder.buildGraph(commits);
      this._postMessage({ type: "git-log-loaded", commits, hasMore, append });
      if (append) {
        logContext.loadedCommitCount =
          (logContext.loadedCommitCount ?? 0) + commits.length;
        logContext.appendRequestId = undefined;
      } else {
        logContext.loadedCommitCount = commits.length;
      }
    } catch (e: any) {
      if (!isCurrent()) return;
      if (append) logContext.appendRequestId = undefined;
      this._postMessage({ type: "error", message: e.message });
    } finally {
      if (isLogContextCurrent()) {
        this._postMessage({ type: "loading", loading: false });
      }
    }
  }

  private async _loadBranches(
    workspaceRequest = this._captureWorkspaceRequest(),
  ): Promise<void> {
    if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
    const requestGeneration = ++this._branchGeneration;
    const service = this._gitService;
    const getBranches = service.getBranches.bind(service);
    try {
      const { branches, tags, current } = await getBranches();
      if (
        requestGeneration !== this._branchGeneration ||
        !this._isWorkspaceRequestCurrent(workspaceRequest)
      ) {
        return;
      }
      this._postMessage({
        type: "branches-loaded",
        branches,
        tags,
        current,
        workspaceRoot: workspaceRequest.workspaceRoot,
      });
    } catch (e: any) {
      if (
        requestGeneration === this._branchGeneration &&
        this._isWorkspaceRequestCurrent(workspaceRequest)
      ) {
        this._postMessage({ type: "error", message: e.message });
      }
    }
  }

  private async _postBranchSync(
    workspaceRequest = this._captureWorkspaceRequest(),
  ): Promise<void> {
    if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
    const service = this._gitService;
    const getCurrentBranchSync = service.getCurrentBranchSync.bind(service);
    try {
      const { branch, ahead, behind, upstream } =
        await getCurrentBranchSync();
      if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
      this._postMessage({
        type: "branch-sync-loaded",
        branch,
        ahead,
        behind,
        upstream,
      });
    } catch {
      // Soft-fail: status bar will keep its previous values.
    }
  }

  private _postMessage(msg: ExtensionToWebviewMessage): void {
    const taskService = this._serviceContext.getStore();
    if (
      taskService &&
      taskService.workspaceRoot !==
        this._getCurrentWorkspaceService().workspaceRoot
    ) {
      return;
    }
    if (this._view && this._webviewReady) {
      void this._view.webview.postMessage(msg);
      return;
    }
    if (
      msg.type === "select-commit" ||
      msg.type === "file-history-mode" ||
      msg.type === "error"
    ) {
      this._deferredMessages.push(msg);
    }
  }

  private async _postStashList(
    workspaceRequest = this._captureWorkspaceRequest(),
  ): Promise<void> {
    if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
    const service = this._gitService;
    const stashList = service.stashList.bind(service);
    try {
      const entries = await stashList();
      if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
      this._postMessage({ type: "stash-list-loaded", entries });
    } catch {
      if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
      this._postMessage({ type: "stash-list-loaded", entries: [] });
    }
  }

  private async _postSubmodules(
    showDialog = false,
    workspaceRequest = this._captureWorkspaceRequest(),
  ): Promise<void> {
    if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
    const service = this._gitService;
    const submoduleList = service.submoduleList.bind(service);
    try {
      const submodules = await submoduleList();
      if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
      this._postMessage({ type: "submodules-loaded", submodules, showDialog });
    } catch {
      if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
      this._postMessage({
        type: "submodules-loaded",
        submodules: [],
        showDialog,
      });
    }
  }

  private async _postWorktrees(
    showDialog = false,
    workspaceRequest = this._captureWorkspaceRequest(),
  ): Promise<void> {
    if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
    const service = this._gitService;
    const worktreeList = service.worktreeList.bind(service);
    try {
      const worktrees = await worktreeList();
      if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
      this._postMessage({ type: "worktrees-loaded", worktrees, showDialog });
    } catch {
      if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
      this._postMessage({
        type: "worktrees-loaded",
        worktrees: [],
        showDialog,
      });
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
    img-src ${webview.cspSource} https://www.gravatar.com https://gravatar.com data:;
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
