import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import { AsyncLocalStorage } from "async_hooks";
import { GitService } from "../git/GitService";
import { resolveFixedGitService } from "../git/GitServiceManager";
import { GraphBuilder } from "../git/GraphBuilder";
import { GitFileContentProvider } from "./GitFileContentProvider";
import { notifyConflicts, reportSequencerResult } from "./sequencerNotifications";
import { confirmStashClear, confirmStashDrop, stashWithOptions, unstashWithOptions } from "./stashDialogs";
import { getFromRevision } from "./getFromRevision";
import { FETCH_FAILED, FETCH_SUCCESSFUL, gitOperationFailed, notifyError, notifySuccess, notifyUpdated, pushAndDescribe } from "../notifications";
import { CompareBranchesPanel } from "./CompareBranchesPanel";
import { BranchDiffPanel } from "./BranchDiffPanel";
import { getNonce } from "../utils/nonce";
import { resolveGitDir } from "../git/GitPaths";
import { getFavoriteRefs, toggleFavoriteRef } from "../git/BranchFavorites";
import {
  WebviewToExtensionMessage,
  ExtensionToWebviewMessage,
  LogFilter,
  GitDialogRequest,
} from "../types";

type WorkspaceRequestContext = {
  workspaceRoot: string;
  workspaceGeneration: number;
  viewGeneration: number;
  /**
   * Results that target whichever view is current rather than the webview
   * instance that asked. File history is requested right after the focus
   * command, which may resolve the view only while the history is loading.
   */
  anyView?: boolean;
};

type ActiveLogContext = WorkspaceRequestContext & {
  logGeneration: number;
  filterKey: string;
  /** Commits shown in the webview, its offset for the next page. */
  loadedCommitCount: number | null;
  /** Commits consumed from Git's paging: the hash match is not one of them. */
  gitSkip: number;
  hashMatch?: string;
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
  private _viewGeneration = 0;
  private _historyGeneration = 0;
  private readonly _requestContext = new AsyncLocalStorage<WorkspaceRequestContext>();
  private _logGeneration = 0;
  private _branchGeneration = 0;
  private _branchSyncGeneration = 0;
  private _stashGeneration = 0;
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
    "drop-commits",
    "squash-commits",
    "revert-commit",
    "revert-commits",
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
    "create-patch-from-commits",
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
    "checkout-and-update",
    "update-branches",
    "delete-refs",
    "new-worktree-from-ref",
    "create-tag-with-options",
    "create-branch-with-options",
    "reset-head-with-mode",
    "rebase-with-options",
    "checkout-revision",
    "stash-with-options",
    "unstash-with-options",
  ]);

  constructor(
    private readonly _extensionUri: vscode.Uri,
    private readonly _gitServiceProxy: GitService,
    private readonly _resolveCurrentGitService?: () => GitService,
  ) {
    this._syncWorkspaceRootState(false);
  }

  private get _gitService(): GitService {
    return (
      this._serviceContext.getStore() ??
      resolveFixedGitService(this._gitServiceProxy)
    );
  }

  private _getCurrentWorkspaceService(): GitService {
    return this._resolveCurrentGitService?.() ?? resolveFixedGitService(this._gitServiceProxy);
  }

  /**
   * @param loadRepositoryState false when the caller loads the whole panel
   * itself (refresh); other callers only load their own data.
   */
  private _syncWorkspaceRootState(loadRepositoryState = true): void {
    const workspaceRoot = this._getCurrentWorkspaceService().workspaceRoot;
    if (this._gitService.workspaceRoot !== workspaceRoot) return;
    if (workspaceRoot === this._activeWorkspaceRoot) {
      return;
    }
    this._activeWorkspaceRoot = workspaceRoot;
    this._workspaceGeneration += 1;
    this._historyGeneration += 1;
    this._deferredMessages = [];
    this._logGeneration += 1;
    this._branchGeneration += 1;
    this._activeLogContext = undefined;
    this._currentFilter = {};
    this._fileHistoryMode = false;
    this._savedFilters = new Map();
    this._loadSavedFilters();
    // The sync can run inside an older request (e.g. after a slow fetch). The
    // generation has advanced regardless, so the webview must learn about it.
    this._requestContext.exit(() => {
      this._postMessage({ type: "loading", loading: false });
      this._postMessage({
        type: "git-log-repository-changed",
        workspaceRoot,
        generation: this._workspaceGeneration,
      });
      if (!loadRepositoryState || !this._view) return;
      // The webview has just cleared refs, stashes and operation state. Load
      // them after the caller's synchronous setup (history mode) has run.
      queueMicrotask(() => {
        this.refresh().catch((error) => {
          console.warn("[IntelliJ Git] Log refresh after repository switch failed:", error);
        });
      });
    });
  }

  private _captureWorkspaceRequest(): WorkspaceRequestContext {
    this._syncWorkspaceRootState();
    return {
      workspaceRoot: this._gitService.workspaceRoot,
      workspaceGeneration: this._workspaceGeneration,
      viewGeneration: this._viewGeneration,
    };
  }

  private _isWorkspaceRequestCurrent(
    context: WorkspaceRequestContext,
  ): boolean {
    try {
      return (
        (context.anyView === true || context.viewGeneration === this._viewGeneration) &&
        context.workspaceGeneration === this._workspaceGeneration &&
        context.workspaceRoot === this._activeWorkspaceRoot &&
        context.workspaceRoot === this._getCurrentWorkspaceService().workspaceRoot
      );
    } catch {
      return false;
    }
  }

  private _getLogFilterKey(filter: LogFilter): string {
    const { skip: _skip, maxCount: _maxCount, ...baseFilter } = filter;
    // Default values must compare equal to absent ones: the panel loads with
    // {} while the webview pages with { sortOrder: "topo" }.
    const isDefault = (key: string, value: unknown) =>
      value === undefined ||
      value === false ||
      value === "" ||
      (Array.isArray(value) && value.length === 0) ||
      (key === "sortOrder" && value === "topo");
    return JSON.stringify(
      Object.fromEntries(
        Object.entries(baseFilter)
          .filter(([key, value]) => !isDefault(key, value))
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
    return path.join(
      resolveGitDir(this._activeWorkspaceRoot ?? this._gitService.workspaceRoot),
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

  /**
   * IntelliJ GitDeleteBranchOperation: `branch -d`, falling back to `-D` when
   * the branch is not fully merged, then a notification that can restore it.
   */
  private async _deleteBranchLikeIntelliJ(name: string): Promise<void> {
    const service = this._gitService;
    let tip: string;
    let upstream: string | undefined;
    try {
      tip = (await service.git(["rev-parse", "--verify", `refs/heads/${name}^{commit}`])).trim();
      upstream = (await service.gitAllowNonZero([
        "for-each-ref", "--format=%(upstream:short)", `refs/heads/${name}`,
      ])).trim() || undefined;
    } catch (e: any) {
      vscode.window.showErrorMessage(`Branch ${name} wasn't deleted: ${e.message}`);
      return;
    }
    let unmerged = false;
    try {
      try {
        await service.deleteBranch(name, false);
      } catch (e: any) {
        if (!/not fully merged/i.test(e?.message ?? "")) throw e;
        unmerged = true;
        await service.deleteBranch(name, true);
      }
    } catch (e: any) {
      vscode.window.showErrorMessage(`Branch ${name} wasn't deleted: ${e.message}`);
      return;
    } finally {
      await this._refreshAfterMutation();
    }

    const actions = ["Restore"];
    if (unmerged) actions.push("View Commits");
    if (upstream && !(await this._isUpstreamProtectedOrShared(service, upstream, name))) {
      actions.push("Delete Tracked Branch");
    }
    // The notification may stay open indefinitely: never hold the Git queue.
    void vscode.window.showInformationMessage(
      unmerged
        ? `Deleted branch ${name}. Unmerged commits were discarded`
        : `Deleted branch ${name}`,
      ...actions,
    ).then((choice) => {
      if (choice === "View Commits") {
        this.postToWebview({ type: "select-commit", hash: tip }, service);
        return;
      }
      if (choice !== "Restore" && choice !== "Delete Tracked Branch") return;
      return this._enqueueGitOp(() => this._serviceContext.run(service, async () => {
        try {
          if (choice === "Restore") {
            await service.git(["branch", name, tip]);
            if (upstream) await service.setUpstream(name, upstream);
          } else if (upstream) {
            const slash = upstream.indexOf("/");
            await service.git(["push", upstream.slice(0, slash), "--delete", upstream.slice(slash + 1)]);
            vscode.window.showInformationMessage(`Deleted remote branch ${upstream}`);
          }
        } catch (e: any) {
          vscode.window.showErrorMessage(
            choice === "Restore" ? `Could not Restore ${name}: ${e.message}` : `Failed to delete remote branch ${upstream}: ${e.message}`,
          );
        } finally {
          await this._refreshAfterMutation();
        }
      }));
    });
  }

  /**
   * GitDeleteTagOperation: no confirmation; "Deleted tag X" offers Restore
   * and, when there are remotes, Delete on Remote(s).
   */
  private async _deleteTagLikeIntelliJ(name: string): Promise<void> {
    const service = this._gitService;
    let target: string;
    try {
      target = (await service.git(["rev-parse", "--verify", `refs/tags/${name}`])).trim();
      await service.deleteTag(name);
    } catch (e: any) {
      vscode.window.showErrorMessage(`Tag ${name} wasn't deleted: ${e?.message ?? e}`);
      return;
    } finally {
      await this._refreshAfterMutation();
    }
    const remotes = await service.getRemotes().catch(() => [] as string[]);
    const deleteOnRemote = remotes.length === 1 ? "Delete on Remote" : "Delete on Remotes";
    // The notification may stay open indefinitely: never hold the Git queue.
    void vscode.window.showInformationMessage(
      `Deleted tag ${name}`,
      "Restore",
      ...(remotes.length > 0 ? [deleteOnRemote] : []),
    ).then((choice) => {
      if (choice !== "Restore" && choice !== deleteOnRemote) return;
      return this._enqueueGitOp(() => this._serviceContext.run(service, async () => {
        if (choice === "Restore") {
          try {
            await service.git(["update-ref", `refs/tags/${name}`, target]);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Could not restore tag ${name}: ${e?.message ?? e}`);
          } finally {
            await this._refreshAfterMutation();
          }
          return;
        }
        const failures: string[] = [];
        for (const remote of remotes) {
          try {
            await service.deleteRemoteTag(name, remote);
          } catch (e: any) {
            failures.push(`${remote}: ${e?.message ?? e}`);
          }
        }
        if (failures.length > 0) {
          vscode.window.showErrorMessage(`Failed to delete tag ${name} on remote: ${failures.join("; ")}`);
        } else {
          vscode.window.showInformationMessage(`Deleted tag ${name} on ${remotes.join(", ")}`);
        }
      }));
    });
  }

  /** GitDeleteRemoteBranchOperation: one confirmation for all branches. */
  private async _deleteRemoteBranches(branches: Array<{ remote: string; name: string }>): Promise<void> {
    if (branches.length === 0) return;
    const names = branches.map((branch) => `${branch.remote}/${branch.name}`);
    const plural = branches.length > 1;
    const choice = await vscode.window.showWarningMessage(
      `Delete remote ${plural ? "branches" : "branch"} ${names.join(", ")}?`,
      { modal: true, detail: plural ? "Delete Remote Branches" : "Delete Remote Branch" },
      "Delete",
    );
    if (choice !== "Delete") return;
    const failures: string[] = [];
    for (const branch of branches) {
      try {
        await this._gitService.git(["push", branch.remote, "--delete", branch.name]);
      } catch (e: any) {
        failures.push(`${branch.remote}/${branch.name}: ${e?.message ?? e}`);
      }
    }
    if (failures.length > 0) {
      vscode.window.showErrorMessage(`Failed to delete remote branch ${failures.join("; ")}`);
    } else {
      vscode.window.showInformationMessage(`Deleted remote ${plural ? "branches" : "branch"} ${names.join(", ")}`);
    }
    await this.refresh();
  }

  /**
   * GitCreateWorkingTreeAction from a branch or tag. The location defaults to
   * GitWorkingTreeDialog's suggestion, `<repository>-<last ref segment>` next
   * to the repository; the worktree then opens ("Create and Open Worktree").
   */
  private async _createWorktreeFromRef(ref: string): Promise<void> {
    const service = this._gitService;
    const root = service.workspaceRoot;
    const suggested = path.join(path.dirname(root), `${path.basename(root)}-${ref.split("/").pop()}`);
    const location = await vscode.window.showInputBox({
      title: "New Worktree",
      prompt: `Location: the worktree is created from '${ref}'`,
      value: suggested,
      ignoreFocusOut: true,
      validateInput: (value) => {
        const trimmed = value.trim();
        if (!trimmed) return "Provide a worktree location";
        if (!path.isAbsolute(trimmed)) return "Provide an absolute path";
        try {
          if (fs.existsSync(trimmed) && fs.readdirSync(trimmed).length > 0) return `'${trimmed}' is not empty`;
        } catch {
          return `'${trimmed}' is not a directory`;
        }
        return undefined;
      },
    });
    if (!location) return;
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Creating worktree…" },
        () => service.worktreeAdd(location.trim(), ref),
      );
    } catch (e: any) {
      vscode.window.showErrorMessage(`Could not create worktree: ${e?.message ?? e}`);
      return;
    }
    await this._postBranchWorktrees(service);
    await vscode.commands.executeCommand(
      "vscode.openFolder",
      vscode.Uri.file(location.trim()),
      { forceNewWindow: true },
    );
  }

  /** GitSharedSettings.isBranchProtected: `intellijGit.protectedBranches` patterns. */
  private _isProtectedBranchName(branch: string): boolean {
    const patterns = vscode.workspace
      .getConfiguration("intellijGit")
      .get<string[]>("protectedBranches", ["master", "main"]);
    return (Array.isArray(patterns) ? patterns : []).some((pattern) => {
      try {
        return new RegExp(`^(?:${pattern})$`).test(branch);
      } catch {
        return false;
      }
    });
  }

  /** IntelliJ only offers "Delete Tracked Branch" for unprotected, unshared upstreams. */
  private async _isUpstreamProtectedOrShared(
    service: GitService,
    upstream: string,
    deletedBranch: string,
  ): Promise<boolean> {
    const patterns = vscode.workspace
      .getConfiguration("intellijGit")
      .get<string[]>("protectedBranches", ["master", "main"]);
    const remoteBranch = upstream.slice(upstream.indexOf("/") + 1);
    const isProtected = (Array.isArray(patterns) ? patterns : []).some((pattern) => {
      try {
        return new RegExp(`^(?:${pattern})$`).test(remoteBranch);
      } catch {
        return false;
      }
    });
    if (isProtected) return true;
    const output = await service.gitAllowNonZero([
      "for-each-ref", "--format=%(refname:short)%09%(upstream:short)", "refs/heads",
    ]);
    return output.split("\n").some((line) => {
      const [branch, tracked] = line.split("\t");
      return branch && branch !== deletedBranch && tracked === upstream;
    });
  }

  /**
   * IntelliJ GitCommitEditingActionBase: history already pushed to a
   * protected branch must not be rewritten. Returns false after telling the
   * user why.
   */
  /**
   * GitApplyChangesProcess: a cherry-pick or revert that stops on conflicts
   * shows the Conflicts dialog and the "performed with conflicts" notification
   * instead of a failure. Returns whether it did.
   */
  private async _reportConflictStop(operation: "Cherry-pick" | "Revert", error: unknown): Promise<boolean> {
    if (this._gitService.getOperationState().type === "none") return false;
    if ((await this._gitService.getConflictFiles().catch(() => [])).length === 0) return false;
    await reportSequencerResult(this._gitService, operation, error);
    return true;
  }

  private async _ensureCommitEditable(hash: string, failureTitle: string): Promise<boolean> {
    const patterns = vscode.workspace
      .getConfiguration("intellijGit")
      .get<string[]>("protectedBranches", ["master", "main"]);
    let protectedBranch: string | undefined;
    try {
      protectedBranch = await this._gitService.findProtectedRemoteBranchContaining(
        hash,
        Array.isArray(patterns) ? patterns : [],
      );
    } catch (error: any) {
      vscode.window.showErrorMessage(failureTitle, { modal: true, detail: error?.message ?? String(error) });
      return false;
    }
    if (!protectedBranch) return true;
    vscode.window.showErrorMessage(failureTitle, {
      modal: true,
      detail: `The commit is already pushed to protected branch '${protectedBranch}'`,
    });
    return false;
  }

  /**
   * IntelliJ GitMultipleCommitEditingAction (Drop, Squash): the commits must
   * lie on a merge-free path from HEAD before the protected-branch check of
   * the oldest one.
   */
  private async _ensureCommitsEditable(hashes: string[], oldest: string, failureTitle: string): Promise<boolean> {
    let description: string | undefined;
    try {
      description = await this._gitService.checkHeadLinearHistory(hashes);
    } catch (error: any) {
      description = error?.message ?? String(error);
    }
    if (description) {
      vscode.window.showErrorMessage(failureTitle, { modal: true, detail: description });
      return false;
    }
    return this._ensureCommitEditable(oldest, failureTitle);
  }

  /** IntelliJ GitDropLogAction.askForConfirmation, after the editing checks. */
  private async _confirmDrop(count: number): Promise<boolean> {
    const branch = await this._gitService.getCurrentBranch().catch(() => "");
    const commits = count === 1 ? "1 commit" : `${count} commits`;
    const detail = branch && branch !== "HEAD"
      ? `Do you want to drop ${commits} from the ${branch} branch?`
      : `The repository is in the detached HEAD state. Do you want to drop ${commits}?`;
    const choice = await vscode.window.showWarningMessage(
      count === 1 ? "Drop Commit" : "Drop Commits",
      { modal: true, detail },
      "OK",
    );
    return choice === "OK";
  }

  private async _resolveRemote(preferred?: string): Promise<string> {
    const remotes = await this._gitService.getRemotes();
    if (preferred && remotes.includes(preferred)) {
      return preferred;
    }
    // IntelliJ GitUtil.getDefaultOrFirstRemote
    if (remotes.includes("origin")) return "origin";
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
    // A fork setup fetches from the upstream remote but pushes elsewhere.
    const configuredRemote = preferredRemote
      ? undefined
      : await this._gitService.getConfiguredPushRemote(localBranch);
    const remote = await this._resolveRemote(
      preferredRemote || configuredRemote || upstreamRef?.remote,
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
    this._viewGeneration += 1;
    this._webviewReady = false;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this._extensionUri, "dist"),
        vscode.Uri.joinPath(this._extensionUri, "resources"),
      ],
    };

    webviewView.webview.html = this._getHtml(webviewView.webview);
    const subscription = webviewView.webview.onDidReceiveMessage(
      (msg: WebviewToExtensionMessage) => {
        if (this._view !== webviewView) return;
        return this._handleMessage(msg).catch((e) => {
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
    webviewView.onDidDispose(() => {
      subscription.dispose();
      if (this._view !== webviewView) return;
      this._view = undefined;
      this._viewGeneration += 1;
      this._webviewReady = false;
      this._deferredMessages = [];
    });
  }

  async refresh(): Promise<void> {
    const inherited = this._requestContext.getStore();
    if (inherited && !this._isWorkspaceRequestCurrent(inherited)) return;
    let service: GitService;
    try {
      service = this._serviceContext.getStore() ?? this._getCurrentWorkspaceService();
    } catch {
      // Watchers may finish after the final workspace folder is removed.
      return;
    }
    await this._serviceContext.run(service, async () => {
      this._syncWorkspaceRootState(false);
      const workspaceRequest = this._captureWorkspaceRequest();
      if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
      await this._requestContext.run(workspaceRequest, async () => {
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
    });
  }

  public postToWebview(
    msg: ExtensionToWebviewMessage,
    service: GitService = this._gitService,
  ): void {
    this._serviceContext.run(service, () => {
      const request = this._captureWorkspaceRequest();
      if (!this._isWorkspaceRequestCurrent(request)) return;
      this._requestContext.run(request, () => this._postMessage(msg));
    });
  }

  /**
   * IntelliJ's Push dialog for the current branch ("Push…", "Commit and
   * Push…", "Push All up to Here…").
   */
  public async openPushDialog(
    service: GitService = this._gitService,
    upToHash?: string,
  ): Promise<void> {
    await this._serviceContext.run(service, async () => {
      const { branches, current } = await service.getBranches();
      const branch = branches.find((candidate) => !candidate.remote && candidate.name === current);
      if (!current || !branch) {
        vscode.window.showErrorMessage("Cannot push: HEAD is detached");
        return;
      }
      await this._postPushPreview(current, undefined, branch.upstream, upToHash);
    });
  }

  /** Shows one of the IntelliJ Git dialogs the webview implements. */
  public async openGitDialog(
    dialog: GitDialogRequest,
    service: GitService = this._gitService,
  ): Promise<void> {
    await this._serviceContext.run(service, async () => {
      this._postMessage({ type: "show-git-dialog", dialog });
    });
  }

  /**
   * IntelliJ "Checkout Tag or Revision…" (GitCheckoutFromInputAction): a
   * reference name or commit hash, checked out as a detached HEAD.
   */
  public async checkoutRevision(service: GitService = this._gitService): Promise<void> {
    await this._serviceContext.run(service, async () => {
      const { branches, tags } = await service.getBranches();
      type RefItem = vscode.QuickPickItem & { reference: string };
      const refItems: RefItem[] = [
        ...branches.filter((branch) => !branch.remote).map((branch) => ({ label: branch.name, description: "Local", reference: branch.name })),
        ...branches.filter((branch) => branch.remote).map((branch) => ({ label: branch.name, description: "Remote", reference: branch.name })),
        ...tags.map((tag) => ({ label: tag.name, description: "Tag", reference: tag.name })),
      ];
      const quickPick = vscode.window.createQuickPick<RefItem>();
      quickPick.title = "Checkout";
      quickPick.placeholder = "Enter reference (branch, tag) name or commit hash:";
      quickPick.items = refItems;
      const updateItems = () => {
        const typed = quickPick.value.trim();
        quickPick.items = typed && !refItems.some((item) => item.reference === typed)
          ? [{ label: typed, description: "Reference", reference: typed, alwaysShow: true }, ...refItems]
          : refItems;
      };
      const reference = await new Promise<string | undefined>((resolve) => {
        quickPick.onDidChangeValue(updateItems);
        quickPick.onDidAccept(() => {
          const picked = quickPick.selectedItems[0]?.reference ?? quickPick.value.trim();
          resolve(picked || undefined);
          quickPick.hide();
        });
        quickPick.onDidHide(() => {
          resolve(undefined);
          quickPick.dispose();
        });
        quickPick.show();
      });
      if (!reference) return;
      // The list came from `service`: the checkout runs there or not at all.
      await this.runBranchAction({ type: "checkout-revision", reference }, service);
    });
  }

  /** GitRebaseDialog: run the rebase, or open the Interactive Rebase dialog for --interactive. */
  private async _rebaseWithOptions(
    msg: Extract<WebviewToExtensionMessage, { type: "rebase-with-options" }>,
  ): Promise<void> {
    const service = this._gitService;
    const root = msg.options.includes("--root");
    if (msg.options.includes("--interactive")) {
      try {
        if (msg.branch) await service.checkoutBranch(msg.branch);
        const upstream = root ? undefined : msg.upstream;
        const commits = (await service.git(["rev-list", "--reverse", "--no-merges", upstream ? `${upstream}..HEAD` : "HEAD"]))
          .split("\n")
          .filter(Boolean);
        if (commits.length === 0) {
          vscode.window.showInformationMessage("There are no commits to rebase");
          return;
        }
        const { onto, entries } = await service.getInteractiveRebaseEntries(commits[0], {
          upstream,
          ...(msg.options.includes("--autosquash") ? { autosquash: true } : {}),
        });
        const base = msg.onto || upstream;
        const ontoHash = base ? (await service.git(["rev-parse", `${base}^{commit}`])).trim() : onto;
        this._postMessage({
          type: "interactive-rebase-loaded",
          entries: entries.map((e) => ({
            action: e.action,
            hash: e.hash,
            shortHash: e.hash.substring(0, 8),
            subject: e.subject,
            message: e.message,
            ...(e.overrideMessage ? { overrideMessage: true } : {}),
          })),
          // --root --onto <base>: the whole history moves onto the base.
          onto: root && !msg.onto ? null : ontoHash,
          fromHash: commits[0],
          // Kept by this dialog and sent back with its execution.
          ...(msg.options.includes("--update-refs") ? { updateRefs: true } : {}),
        });
      } catch (e: any) {
        vscode.window.showErrorMessage("Cannot Start Rebase", { modal: true, detail: e?.message ?? String(e) });
        await this.refresh();
      }
      return;
    }
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Rebasing…" },
        () => service.rebaseWithOptions(msg.upstream, msg.onto, msg.branch, msg.options),
      );
      vscode.window.showInformationMessage("Rebase successful");
    } catch (e: any) {
      if (await service.isRebaseInProgress()) {
        await reportSequencerResult(service, "Rebase", e);
      } else {
        vscode.window.showErrorMessage(`Rebase failed: ${e?.message ?? e}`);
      }
    } finally {
      await this._refreshAfterMutation();
    }
  }

  private async _postPushPreview(
    branch: string,
    preferredRemote?: string,
    upstream?: string,
    upToHash?: string,
  ): Promise<void> {
    try {
      const { remote, remoteBranch } = await this._resolvePushTarget(
        branch,
        preferredRemote,
        upstream,
      );
      const commits = await this._gitService.getAheadCommits(
        remote,
        branch,
        remoteBranch,
        upToHash,
      );
      this._postMessage({
        type: "push-preview-loaded",
        remote,
        branch,
        remoteBranch,
        upstream:
          upstream ||
          (remoteBranch !== branch ? `${remote}/${remoteBranch}` : undefined),
        commits,
        upToHash,
        protectedBranches: (() => {
          const patterns = vscode.workspace
            ?.getConfiguration("intellijGit")
            .get<string[]>("protectedBranches", ["master", "main"]);
          return Array.isArray(patterns) ? patterns : ["master", "main"];
        })(),
      });
    } catch (e: any) {
      vscode.window.showErrorMessage(`Push preview failed: ${e.message}`);
    }
  }

  public async showFileHistory(
    filePath: string,
    gitService: GitService = this._gitService,
  ): Promise<void> {
    await this._loadHistory(filePath, undefined, gitService);
  }

  /**
   * Runs a Git.Branch action for the active repository from outside the
   * webview (the Git Branches popup), with the same queue and handlers.
   */
  public async runBranchAction(msg: WebviewToExtensionMessage, service?: GitService): Promise<void> {
    if (!service) {
      await this._handleMessage(msg);
      return;
    }
    // The popup was built for `service`: an action picked after the active
    // repository changed must not run in the other one.
    if (service.workspaceRoot !== this._getCurrentWorkspaceService().workspaceRoot) {
      vscode.window.showWarningMessage("Repository changed. Run the action again.");
      return;
    }
    await this._handleMessage({ ...msg, workspaceRoot: service.workspaceRoot });
  }

  public async selectCommit(hash: string, service: GitService = this._gitService): Promise<void> {
    this.postToWebview({ type: "select-commit", hash }, service);
  }

  public async handleBlockHistory(
    filePath: string,
    startLine: number,
    endLine: number,
    service: GitService = this._gitService,
  ): Promise<void> {
    await this._loadHistory(filePath, { startLine, endLine }, service);
  }

  private async _loadHistory(
    filePath: string,
    blockRange: { startLine: number; endLine: number } | undefined,
    service: GitService,
  ): Promise<void> {
    await this._serviceContext.run(service, async () => {
      const request = { ...this._captureWorkspaceRequest(), anyView: true };
      if (!this._isWorkspaceRequestCurrent(request)) return;
      const generation = ++this._historyGeneration;
      this._logGeneration += 1;
      this._activeLogContext = undefined;
      this._fileHistoryMode = true;
      await this._requestContext.run(request, async () => {
        this._postMessage({ type: "loading", loading: true });
        try {
          const { commits } = blockRange
            ? await service.getBlockHistory(filePath, blockRange.startLine, blockRange.endLine)
            : await service.getFileLog(filePath);
          if (generation !== this._historyGeneration || !this._isWorkspaceRequestCurrent(request)) return;
          GraphBuilder.buildGraph(commits);
          this._postMessage({
            type: "file-history-mode",
            filePath: blockRange ? `${filePath} (L${blockRange.startLine}-L${blockRange.endLine})` : filePath,
            historyFilePath: filePath,
            blockRange,
            commits,
          });
        } catch (error: any) {
          if (generation !== this._historyGeneration || !this._isWorkspaceRequestCurrent(request)) return;
          this._fileHistoryMode = false;
          this._postMessage({ type: "error", message: `History failed: ${error.message}` });
        } finally {
          if (generation === this._historyGeneration) this._postMessage({ type: "loading", loading: false });
        }
      });
    });
  }

  private async _handleMessage(msg: WebviewToExtensionMessage): Promise<void> {
    // The service proxy follows the active editor. Capture its concrete
    // repository at message receipt so queued operations and confirmation
    // dialogs cannot jump to another workspace root midway through a task.
    const fixedService = this._getCurrentWorkspaceService();
    await this._serviceContext.run(fixedService, async () => {
      this._syncWorkspaceRootState();
      const request = this._captureWorkspaceRequest();
      if (
        (msg.workspaceRoot !== undefined && msg.workspaceRoot !== request.workspaceRoot) ||
        (msg.repositoryGeneration !== undefined && msg.repositoryGeneration !== request.workspaceGeneration)
      ) {
        if (this._shouldSerializeMessage(msg.type)) {
          throw new Error("Repository changed. Refresh the Git Log and try again.");
        }
        return;
      }
      await this._requestContext.run(request, async () => {
        if (this._shouldSerializeMessage(msg.type)) {
          await this._enqueueGitOp(() =>
            this._serviceContext.run(fixedService, () =>
              this._requestContext.run(request, () => this._handleMessageInner(msg)),
            ),
          );
        } else {
          await this._handleMessageInner(msg);
        }
      });
    });
  }

  private async _handleMessageInner(
    msg: WebviewToExtensionMessage,
  ): Promise<void> {
    switch (msg.type) {
      case "webview-ready":
        this._webviewReady = true;
        this._postMessage({ type: "git-log-repository-changed", workspaceRoot: this._gitService.workspaceRoot, generation: this._workspaceGeneration });
        await this.refresh();
        this._flushDeferredMessages();
        break;

      case "refresh":
        this._historyGeneration += 1;
        this._fileHistoryMode = false;
        await this.refresh();
        break;

      case "fetch-log":
        this._historyGeneration += 1;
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
        try {
          const files = await this._gitService.getCommitFiles(msg.hash);
          const { commits } = await this._gitService.getCommitDetail(msg.hash);
          if (commits.length > 0) {
            this._postMessage({
              type: "commit-detail-loaded",
              commit: commits[0],
              files,
              requestId: msg.requestId,
            });
          } else {
            throw new Error("Commit not found");
          }
        } catch (error: any) {
          this._postMessage({ type: "commit-detail-error", hash: msg.hash, requestId: msg.requestId, message: error.message });
        }
        break;
      }

      case "open-commit-tool-window":
        await vscode.commands.executeCommand("intellijGit.commitPanel.focus");
        break;

      case "fetch-commits-changes": {
        try {
          const changes = [];
          for (const hash of msg.hashes.slice(0, 50)) {
            changes.push({ hash, files: await this._gitService.getCommitFiles(hash) });
          }
          this._postMessage({ type: "commits-changes-loaded", requestId: msg.requestId, changes });
        } catch (error: any) {
          this._postMessage({ type: "commits-changes-error", requestId: msg.requestId, message: error.message });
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
        const rightUri = rightRef === "__working__"
          ? vscode.Uri.file(path.join(workspaceRoot, rightPath))
          : GitFileContentProvider.createUri(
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
          } else if (/is already (?:checked out|used by worktree) at/i.test(e.message)) {
            // GitBranchUiHandler: "Worktree Conflict" with "Checkout Anyway".
            const worktreePath = /at '([^']+)'/.exec(e.message)?.[1];
            const choice = await vscode.window.showWarningMessage(
              "Worktree Conflict",
              {
                modal: true,
                detail: worktreePath
                  ? `Branch '${msg.name}' is already checked out in a worktree at:\n${worktreePath}`
                  : `Branch '${msg.name}' is already checked out in another worktree.`,
              },
              "Checkout Anyway",
            );
            if (choice !== "Checkout Anyway") break;
            try {
              await this._gitService.git(["checkout", "--ignore-other-worktrees", msg.name]);
              vscode.window.showInformationMessage(`Switched to '${msg.name}'`);
            } catch (e2: any) {
              vscode.window.showErrorMessage(`Checkout failed: ${e2.message}`);
            }
            await this.refresh();
          } else {
            vscode.window.showErrorMessage(`Checkout failed: ${e.message}`);
          }
        }
        break;
      }

      case "checkout-and-rebase": {
        // IntelliJ GitCheckoutWithRebaseAction runs at once in the
        // background ("Rebasing X…"), without a confirmation.
        try {
          let target = msg.name;
          const { branches } = await this._gitService.getBranches();
          const remote = branches.find((branch) => branch.remote && branch.name === msg.name)?.remote;
          if (remote) {
            // checkoutAndRebaseRemote: a local branch tracking the remote one
            // (named like it); ask for a name when that name is taken.
            target = msg.name.slice(remote.length + 1);
            const existing = branches.find((branch) => !branch.remote && branch.name === target);
            if (existing && existing.upstream !== msg.name) {
              const name = await vscode.window.showInputBox({
                title: `Checkout ${msg.name}`,
                prompt: "New branch name",
                value: target,
                validateInput: (value) =>
                  !value.trim()
                    ? "Branch name cannot be empty"
                    : branches.some((branch) => !branch.remote && branch.name === value.trim())
                      ? `Branch '${value.trim()}' already exists`
                      : undefined,
              });
              if (!name) break;
              target = name.trim();
            }
            if (!branches.some((branch) => !branch.remote && branch.name === target)) {
              await this._gitService.git(["branch", "--track", target, msg.name]);
            }
          }
          await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: `Rebasing ${target}…` },
            () => this._gitService.checkoutAndRebase(target),
          );
          vscode.window.showInformationMessage(
            `Checked out '${target}' and rebased`,
          );
          await this.refresh();
        } catch (e: any) {
          // Conflicts open the Conflicts dialog (GitConflictResolver.merge).
          void reportSequencerResult(this._gitService, "Rebase", e);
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
        await this._deleteBranchLikeIntelliJ(msg.name);
        break;

      case "cherry-pick":
        try {
          await this._gitService.cherryPick(msg.hash);
          vscode.window.showInformationMessage(
            `Cherry-picked ${msg.hash.substring(0, 8)}`,
          );
        } catch (e: any) {
          if (!(await this._reportConflictStop("Cherry-pick", e))) {
            vscode.window.showErrorMessage(`Cherry-pick failed: ${e.message}`);
          }
        } finally {
          await this._refreshAfterMutation();
        }
        break;

      case "drop-commits": {
        const oldest = msg.hashes[0];
        if (!oldest || !(await this._ensureCommitsEditable(msg.hashes, oldest, "Could not Drop Commits"))) break;
        if (!(await this._confirmDrop(msg.hashes.length))) break;
        try {
          const { onto, entries } = await this._gitService.getInteractiveRebaseEntries(oldest, { autosquash: false });
          const dropped = new Set(msg.hashes);
          if (msg.hashes.some((hash) => !entries.some((entry) => entry.hash === hash))) {
            throw new Error("Selected commits must be non-merge commits of the current branch");
          }
          await this._gitService.executeInteractiveRebase(
            onto,
            entries.map((entry) => ({ hash: entry.hash, action: dropped.has(entry.hash) ? "drop" : "pick" })),
          );
          vscode.window.showInformationMessage(`Dropped ${msg.hashes.length} commits`);
        } catch (e: any) {
          vscode.window.showErrorMessage(`Could not Drop Commits: ${e.message}`);
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      }

      case "squash-commits": {
        const oldest = msg.hashes[0];
        if (!oldest || msg.hashes.length < 2) break;
        if (!(await this._ensureCommitsEditable(msg.hashes, oldest, "Could not Squash Commits"))) break;
        try {
          const { onto, entries } = await this._gitService.getInteractiveRebaseEntries(oldest, { autosquash: false });
          const selected = msg.hashes.map((hash) => entries.find((entry) => entry.hash === hash));
          if (selected.some((entry) => !entry)) {
            throw new Error("Selected commits must be non-merge commits of the current branch");
          }
          if (msg.message === undefined) {
            this._postMessage({
              type: "squash-commits-dialog",
              hashes: msg.hashes,
              message: selected.map((entry) => entry!.message).join("\n\n"),
            });
            break;
          }
          // Keep the oldest selected commit in place and fold the others into it.
          const squashed = new Set(msg.hashes.slice(1));
          const todo: Array<{ action: string; hash: string; message?: string }> = [];
          for (const entry of entries) {
            if (squashed.has(entry.hash)) continue;
            if (entry.hash === oldest) {
              todo.push({ action: "pick", hash: entry.hash, message: msg.message });
              for (const hash of msg.hashes.slice(1)) todo.push({ action: "squash", hash });
            } else {
              todo.push({ action: "pick", hash: entry.hash });
            }
          }
          await this._gitService.executeInteractiveRebase(onto, todo);
          vscode.window.showInformationMessage(`Squashed ${msg.hashes.length} commits`);
        } catch (e: any) {
          vscode.window.showErrorMessage(`Could not Squash Commits: ${e.message}`);
        } finally {
          if (msg.message !== undefined) await this._refreshAfterMutation();
        }
        break;
      }

      case "browse-repo-at-revision": {
        try {
          const files = await this._gitService.listFilesAtRevision(msg.hash);
          const picked = await vscode.window.showQuickPick(files, {
            title: `Repository at ${msg.hash.substring(0, 8)}`,
            placeHolder: "Select a file to open",
            matchOnDescription: true,
          });
          if (!picked) break;
          const uri = GitFileContentProvider.createUri(picked, msg.hash, this._gitService.workspaceRoot);
          await vscode.window.showTextDocument(uri, { preview: true });
        } catch (e: any) {
          vscode.window.showErrorMessage(`Show repository at revision failed: ${e.message}`);
        }
        break;
      }

      case "compare-with-local": {
        try {
          const files = await this._gitService.compareWithWorkingTree(msg.hash);
          this._postMessage({
            type: "compare-commits-loaded",
            hash1: msg.hash,
            hash2: "__working__",
            files,
          });
        } catch (e: any) {
          vscode.window.showErrorMessage(`Compare with local failed: ${e.message}`);
        }
        break;
      }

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
          if (!(await this._reportConflictStop("Cherry-pick", e))) {
            vscode.window.showErrorMessage(
              `Cherry-pick failed after ${picked}/${msg.hashes.length} commits: ${e.message}`,
            );
          }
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
          if (!(await this._reportConflictStop("Revert", e))) {
            vscode.window.showErrorMessage(`Revert failed: ${e.message}`);
          }
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      case "revert-commits":
        // GitRevertAction with several commits: one revert commit per commit, newest first.
        try {
          await this._gitService.revertCommits(msg.hashes);
          vscode.window.showInformationMessage(`Reverted ${msg.hashes.length} commits`);
        } catch (e: any) {
          if (!(await this._reportConflictStop("Revert", e))) {
            vscode.window.showErrorMessage(`Revert failed: ${e.message}`);
          }
        } finally {
          await this._refreshAfterMutation();
        }
        break;

      case "extract-changes-from-commit": {
        const target = msg.targetPath;
        const renamed = target !== undefined && msg.filePaths.length === 1 && msg.filePaths[0] !== target;
        if (await getFromRevision(this._gitService, msg.hash, renamed ? [target] : msg.filePaths, renamed
          ? { apply: () => this._gitService.getFileFromRevision(msg.hash, msg.filePaths[0], target) }
          : {})) {
          await this.refresh();
        }
        break;
      }

      case "reset-to-commit": {
        // Webview already handles the confirm modal (info severity for
        // soft/mixed, danger for hard). No native warning needed.
        try {
          await this._gitService.resetToCommit(msg.hash, msg.mode);
          vscode.window.showInformationMessage(
            "Reset successful",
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
          // IntelliJ GitBrancher.merge: no dialog, a background task, then
          // "Merged X to Y" that proposes deleting a merged local branch.
          const service = this._gitService;
          const target = await service.getCurrentBranch();
          const isLocalBranch = Boolean(
            (await service.gitAllowNonZero(["for-each-ref", "--format=%(refname)", `refs/heads/${msg.name}`])).trim(),
          );
          await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: `Merging ${msg.name}…` },
            () => service.mergeBranch(msg.name),
          );
          await this.refresh();
          const offerDelete = isLocalBranch && !this._isProtectedBranchName(msg.name);
          const deleteLabel = `Delete ${msg.name}`;
          // The notification may stay open indefinitely: never hold the Git queue.
          void vscode.window.showInformationMessage(
            `Merged ${msg.name} to ${target}`,
            ...(offerDelete ? [deleteLabel] : []),
          ).then((choice) => {
            if (choice !== deleteLabel) return;
            return this._enqueueGitOp(() =>
              this._serviceContext.run(service, () => this._deleteBranchLikeIntelliJ(msg.name)),
            );
          });
        } catch (e: any) {
          // Conflicts open the Conflicts dialog (GitConflictResolver.merge).
          void reportSequencerResult(this._gitService, "Merge", e);
          await this.refresh();
        }
        break;

      case "rebase-onto": {
        // IntelliJ GitRebaseBranchAction: no confirmation, background task.
        try {
          await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: `Rebasing onto ${msg.name}…` },
            () => this._gitService.rebaseOnto(msg.name),
          );
          vscode.window.showInformationMessage(`Rebased onto '${msg.name}'`);
          await this.refresh();
        } catch (e: any) {
          void reportSequencerResult(this._gitService, "Rebase", e);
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

      // ── Branches pane (IntelliJ Branches dashboard / Git.Branch actions) ──

      case "toggle-branch-favorite": {
        const service = this._gitService;
        await toggleFavoriteRef(service.workspaceRoot, msg.refType, msg.name);
        const { branches, tags } = await service.getBranches();
        this._postBranchFavorites(service, branches, tags);
        break;
      }

      case "fetch-branch-worktrees":
        await this._postBranchWorktrees(this._gitService);
        break;

      case "open-worktree":
        // OpenWorkingTreeAction / GitOpenExistingWorkingTreeForLocalBranchAction.
        await vscode.commands.executeCommand(
          "vscode.openFolder",
          vscode.Uri.file(msg.path),
          { forceNewWindow: true },
        );
        break;

      case "new-worktree-from-ref":
        await this._createWorktreeFromRef(msg.ref);
        break;

      case "checkout-and-update": {
        // GitCheckoutWithUpdateAction: checkout, then update from the tracked branch.
        await this._handleMessageInner({ type: "checkout-branch", name: msg.name });
        if ((await this._gitService.getCurrentBranch()) !== msg.name) break;
        await this._handleMessageInner({ type: "update-branch", name: msg.name, strategy: "merge" });
        break;
      }

      case "update-branches": {
        // UpdateSelectedBranchAction for several branches.
        const failures: string[] = [];
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "Updating branches…" },
          async () => {
            for (const name of msg.names) {
              try {
                await this._gitService.updateTrackingBranch(name, "merge");
              } catch (e: any) {
                failures.push(`${name}: ${e?.message ?? e}`);
              }
            }
          },
        );
        if (failures.length > 0) {
          vscode.window.showErrorMessage(`Update failed: ${failures.join("; ")}`);
        } else {
          vscode.window.showInformationMessage(
            `Updated ${msg.names.length} ${msg.names.length === 1 ? "branch" : "branches"}`,
          );
        }
        await this._refreshAfterMutation(true);
        break;
      }

      case "delete-refs": {
        // DeleteBranchAction: tags, local branches first, then remote branches.
        for (const name of msg.tags) await this._deleteTagLikeIntelliJ(name);
        for (const name of msg.localBranches) await this._deleteBranchLikeIntelliJ(name);
        if (msg.remoteBranches.length > 0) {
          const { branches } = await this._gitService.getBranches();
          await this._deleteRemoteBranches(
            msg.remoteBranches.flatMap((fullName) => {
              const remote = branches.find((branch) => branch.remote && branch.name === fullName)?.remote;
              return remote ? [{ remote, name: fullName.slice(remote.length + 1) }] : [];
            }),
          );
        }
        break;
      }

      case "compare-two-branches":
        // ShowArbitraryBranchesDiffAction: GitBrancher.compareAny.
        CompareBranchesPanel.show(
          this._extensionUri,
          new GitService(this._gitService.workspaceRoot),
          msg.branch,
          msg.otherBranch,
        );
        break;

      case "show-branches-files-diff":
        // ShowArbitraryBranchesFileDiffAction: GitBrancher.showDiff.
        BranchDiffPanel.show(
          this._extensionUri,
          new GitService(this._gitService.workspaceRoot),
          msg.branch,
          msg.otherBranch,
        );
        break;

      case "show-diff-with-working-tree":
        // GitShowDiffWithRefAction: GitShowDiffWithBranchPanel.showAsTab.
        BranchDiffPanel.show(
          this._extensionUri,
          new GitService(this._gitService.workspaceRoot),
          msg.ref,
        );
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
          // GitBranchesUIHandler.compareWithCurrent: compare(selected, current),
          // so the upper pane lists commits of the selected branch.
          CompareBranchesPanel.show(
            this._extensionUri,
            compareGitService,
            msg.name,
            current,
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
        try {
          const ident = await this._gitService.getCurrentUserIdent();
          const match = ident.match(/^(.*?)\s*<([^>]*)>$/);
          this._postMessage({
            type: "log-current-user",
            name: match ? match[1] : ident,
            email: match ? match[2] : "",
          });
        } catch {
          // No configured user: "me" and My Commits stay unavailable.
        }
        break;
      }

      case "pick-log-filter-paths": {
        const root = this._gitService.workspaceRoot;
        const picked = await vscode.window.showOpenDialog({
          title: "Select Paths",
          defaultUri: vscode.Uri.file(root),
          canSelectFiles: true,
          canSelectFolders: true,
          canSelectMany: true,
          openLabel: "Select",
        });
        if (!picked) break;
        const paths = picked
          .map((uri) => path.relative(root, uri.fsPath).split(path.sep).join("/"))
          .filter((relative) => relative && !relative.startsWith(".."));
        this._postMessage({ type: "log-filter-paths-picked", paths: paths.length > 0 ? paths : [] });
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
        const absPath = path.join(this._gitService.workspaceRoot, msg.localPath ?? msg.filePath);
        const rightUri = vscode.Uri.file(absPath);
        const title = `${msg.localPath ?? msg.filePath} (${msg.hash.substring(0, 8)} ↔ Local)`;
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
      case "new-branch-from-commit":
        // IntelliJ GitNewBranchDialog, shown by the webview.
        this._postMessage({ type: "show-git-dialog", dialog: { kind: "new-branch", from: msg.from } });
        break;

      // ── IntelliJ Git dialogs (domain D) ──

      case "validate-revision": {
        const result = await this._gitService.validateRevision(msg.revision);
        this._postMessage({ type: "revision-validated", requestId: msg.requestId, ...result });
        break;
      }

      case "create-tag-with-options":
        try {
          await this._gitService.createTagWithOptions(msg.name, msg.commit, msg.message, msg.force);
          vscode.window.showInformationMessage(`Created tag '${msg.name}'`);
        } catch (e: any) {
          vscode.window.showErrorMessage(`Create tag failed: ${e?.message ?? e}`);
        } finally {
          await this.refresh();
        }
        break;

      case "create-branch-with-options":
        try {
          await this._gitService.createBranchWithOptions(msg.name, msg.from, msg.checkout, msg.overwrite, msg.track);
          vscode.window.showInformationMessage(
            msg.checkout ? `Checked out new branch '${msg.name}'` : `Created branch '${msg.name}'`,
          );
        } catch (e: any) {
          vscode.window.showErrorMessage(`Create branch failed: ${e?.message ?? e}`);
        } finally {
          await this.refresh();
        }
        break;

      case "reset-head-with-mode":
        try {
          await this._gitService.resetHead(msg.revision, msg.mode);
          vscode.window.showInformationMessage("Reset successful");
        } catch (e: any) {
          vscode.window.showErrorMessage(`Reset Head failed: ${e?.message ?? e}`);
        } finally {
          await this.refresh();
        }
        break;

      case "rebase-with-options":
        await this._rebaseWithOptions(msg);
        break;

      case "stash-with-options":
        await stashWithOptions(this._gitService, msg.message, msg.keepIndex, msg.includeUntracked);
        await this._refreshAfterMutation();
        break;

      case "unstash-with-options":
        await unstashWithOptions(this._gitService, msg.index, msg.hash, msg);
        await this._refreshAfterMutation();
        break;

      case "resolve-conflicts":
        await vscode.commands.executeCommand("intellijGit.resolveConflicts");
        break;

      case "checkout-revision":
        try {
          await this._gitService.checkoutDetached(msg.reference);
          vscode.window.showInformationMessage(`Checked out ${msg.reference}`);
        } catch (e: any) {
          vscode.window.showErrorMessage(`Checkout failed: ${e?.message ?? e}`);
        } finally {
          await this.refresh();
        }
        break;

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
        // IntelliJ GitCreateTagAction: one input, a lightweight tag.
        const tagName = await vscode.window.showInputBox({
          title: `Create New Tag On ${msg.hash}`,
          prompt: "Enter the name of new tag",
          validateInput: (v) =>
            v && !/\s/.test(v) ? undefined : "Enter a tag name without spaces",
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

      // ── Stash operations ──

      case "fetch-stash-list": {
        await this._postStashList();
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
          await this._gitService.stashPop(msg.index, msg.hash);
          vscode.window.showInformationMessage("Stash successfully applied");
        } catch (e: any) {
          await reportSequencerResult(this._gitService, "Unstash", e);
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      }

      case "stash-apply": {
        try {
          await this._gitService.stashApply(msg.index, msg.hash);
          vscode.window.showInformationMessage("Stash successfully applied");
        } catch (e: any) {
          await reportSequencerResult(this._gitService, "Unstash", e);
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      }

      case "stash-drop": {
        if (!(await confirmStashDrop(this._gitService, msg.index, msg.hash))) break;
        try {
          await this._gitService.stashDrop(msg.index, msg.hash);
          vscode.window.showInformationMessage("Stash dropped");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Stash drop failed: ${e.message}`);
        }
        break;
      }

      case "stash-clear": {
        if (await confirmStashClear()) {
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
          const head = (await this._gitService.git(["rev-parse", "HEAD"])).trim();
          if (!(await this._ensureCommitEditable(head, "Cannot Undo Commit"))) break;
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
        if (!(await this._ensureCommitEditable(msg.hash, "Could not Edit Commit Message"))) break;
        if (msg.message === undefined) {
          try {
            const { commits } = await this._gitService.getCommitDetail(msg.hash);
            const commit = commits[0];
            if (!commit) throw new Error("Commit not found");
            this._postMessage({
              type: "reword-dialog",
              hash: commit.hash,
              message: [commit.subject, commit.body.trimEnd()].filter((part) => part.trim()).join("\n\n"),
              author: commit.authorName,
            });
          } catch (e: any) {
            vscode.window.showErrorMessage("Could not Edit Commit Message", { modal: true, detail: e.message });
          }
          break;
        }
        try {
          await this._gitService.rewordCommit(msg.hash, msg.message);
          vscode.window.showInformationMessage("Commit Message Changed");
        } catch (e: any) {
          vscode.window.showErrorMessage(`Could not Edit Commit Message: ${e.message}`);
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      }

      case "drop-commit": {
        // Confirmation handled in webview via showDangerConfirmDialog.
        if (!(await this._ensureCommitsEditable([msg.hash], msg.hash, "Could not Drop Commits"))) break;
        if (!(await this._confirmDrop(1))) break;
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
        if (!(await this._ensureCommitEditable(msg.hash, "Cannot Create Fixup Commit"))) break;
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
        if (!(await this._ensureCommitEditable(msg.hash, "Cannot Create Squash Commit"))) break;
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
          await reportSequencerResult(this._gitService, "Cherry-pick");
        } catch (e: any) {
          await reportSequencerResult(this._gitService, "Cherry-pick", e);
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
          await reportSequencerResult(this._gitService, "Rebase");
        } catch (e: any) {
          await reportSequencerResult(this._gitService, "Rebase", e);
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
          await this.refresh();
        } catch (e: any) {
          void notifyError("Merge commit failed", e.message);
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

      case "delete-tag":
        await this._deleteTagLikeIntelliJ(msg.name);
        break;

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
          notifySuccess(FETCH_SUCCESSFUL);
          await this.refresh();
          await this._postBranchSync();
        } catch (e: any) {
          void notifyError(FETCH_FAILED, e.message);
        }
        break;
      }

      case "quick-pull": {
        try {
          const pullBefore = await this._gitService.getHeadHash().catch(() => undefined);
          await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: "Pulling..." },
            async () => { await this._gitService.pull(); }
          );
          await notifyUpdated(this._gitService, pullBefore);
        } catch (e: any) {
          void notifyError(gitOperationFailed("Pull"), e.message);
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
            undefined,
            currentBranchInfo?.upstream,
          );
          const setUpstream = !currentBranchInfo?.upstream;
          const pushed = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: `Pushing '${currentBranch}'...` },
            async () => {
              return pushAndDescribe(this._gitService,
                remote,
                currentBranch,
                false,
                setUpstream,
                remoteBranch,
              );
            }
          );
          vscode.window.showInformationMessage(
            pushed,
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
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Accept theirs failed: ${e.message}`);
        }
        break;
      }

      case "accept-yours": {
        try {
          await this._gitService.acceptYours(msg.path);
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
        // IntelliJ "Push All up to Here…" opens the Push dialog for the
        // commits up to the selected one; it never force-pushes by itself.
        await this.openPushDialog(this._gitService, msg.hash);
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

      case "create-patch-from-commit":
      case "create-patch-from-commits": {
        const hashes = msg.type === "create-patch-from-commits" ? msg.hashes : [msg.hash];
        try {
          const patch = msg.type === "create-patch-from-commits"
            ? await this._gitService.createPatchFromCommits(hashes)
            : await this._gitService.createPatchFromCommit(msg.hash);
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
                  `${hashes[hashes.length - 1].substring(0, 8)}.patch`,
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
        await this.handleBlockHistory(msg.filePath, msg.startLine, msg.endLine);
        break;
      }

      // ── Delete remote branch ──

      case "delete-remote-branch":
        await this._deleteRemoteBranches([{ remote: msg.remote, name: msg.name }]);
        break;

      // ── Console log ──

      case "fetch-console-log": {
        const entries = this._gitService.getConsoleLog();
        this._postMessage({ type: "console-output", entries });
        break;
      }

      // ── Interactive Rebase ──

      case "fetch-interactive-rebase": {
        if (!(await this._ensureCommitEditable(msg.hash, "Cannot Start Rebase"))) break;
        try {
          const { onto, entries } = await this._gitService.getInteractiveRebaseEntries(msg.hash);
          this._postMessage({
            type: "interactive-rebase-loaded",
            entries: entries.map((e) => ({
              action: e.action,
              hash: e.hash,
              shortHash: e.hash.substring(0, 8),
              subject: e.subject,
              message: e.message,
              ...(e.overrideMessage ? { overrideMessage: true } : {}),
            })),
            onto,
            fromHash: msg.hash,
          });
        } catch (e: any) {
          vscode.window.showErrorMessage("Cannot Start Rebase", { modal: true, detail: e.message });
        }
        break;
      }

      case "execute-interactive-rebase": {
        try {
          await this._gitService.executeInteractiveRebase(msg.onto, msg.entries, undefined, msg.updateRefs === true);
          this._postMessage({ type: "interactive-rebase-done", success: true });
          vscode.window.showInformationMessage("Rebase successful");
        } catch (e: any) {
          this._postMessage({
            type: "interactive-rebase-done",
            success: false,
            error: e.message,
          });
          if (await this._gitService.isRebaseInProgress()) {
            vscode.window.showWarningMessage(
              `Rebase stopped: ${e.message}`,
            );
          } else {
            vscode.window.showErrorMessage(`Rebase failed: ${e.message}`);
          }
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      }

      // ── Push preview / dialog ──

      case "fetch-push-preview": {
        await this._postPushPreview(msg.branch, msg.remote, msg.upstream, msg.upToHash);
        break;
      }

      case "execute-push": {
        let target: { remote: string; remoteBranch: string } | undefined;
        const push = async () => {
          target = msg.targetBranch
            ? { remote: msg.remote, remoteBranch: msg.targetBranch }
            : await this._resolvePushTarget(msg.branch, msg.remote, msg.upstream);
          // ForcePushAction: force push to a protected branch is prohibited.
          if (msg.force && this._isProtectedBranchName(target.remoteBranch)) {
            throw new Error(`Force push to ${target.remote}/${target.remoteBranch} is prohibited`);
          }
          const pushed = await pushAndDescribe(this._gitService,
            target.remote,
            msg.branch,
            msg.force,
            msg.setUpstream && !msg.upToHash,
            target.remoteBranch,
            msg.upToHash,
            { tags: msg.tags, noVerify: msg.noVerify },
          );
          vscode.window.showInformationMessage(
            pushed,
          );
        };
        try {
          await push();
        } catch (e: any) {
          const message = String(e?.message ?? e);
          // GitRejectedPushUpdateDialog: a non-fast-forward rejection offers
          // to update the branch with Merge or Rebase and push again.
          // GitPushOperation offers it only for the current branch: updating
          // pulls into the working tree, which holds the current branch.
          const rejected = !msg.force && target &&
            /\[rejected\]|non-fast-forward|fetch first|Updates were rejected/i.test(message) &&
            await this._gitService.getCurrentBranch().then((current) => current === msg.branch, () => false);
          if (!rejected || !target) {
            vscode.window.showErrorMessage(`Push failed: ${message}`);
          } else {
            const choice = await vscode.window.showWarningMessage(
              `Push of the current branch "${msg.branch}" was rejected.`,
              { modal: true, detail: "Remote changes need to be merged before pushing." },
              "Merge",
              "Rebase",
            );
            if (choice) {
              try {
                await vscode.window.withProgress(
                  { location: vscode.ProgressLocation.Notification, title: "Pushing…" },
                  async () => {
                    if (await this._gitService.getCurrentBranch() !== msg.branch) {
                      throw new Error(`"${msg.branch}" is no longer the current branch`);
                    }
                    await this._gitService.pullWithFlags(
                      target!.remote,
                      target!.remoteBranch,
                      choice === "Rebase" ? ["--rebase"] : [],
                    );
                    await push();
                  },
                );
              } catch (updateError: any) {
                const state = this._gitService.getOperationState();
                if (state.type !== "none") {
                  await reportSequencerResult(this._gitService, state.type === "rebase" ? "Rebase" : "Merge", updateError);
                } else {
                  vscode.window.showErrorMessage(`Push failed: ${updateError?.message ?? updateError}`);
                }
              }
            }
          }
        } finally {
          await this.refresh();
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
          await this.refresh();
          if (this._gitService.getOperationState().type === "merge" || /\bCONFLICT\b/.test(e?.message ?? "")) {
            await notifyConflicts(this._gitService, "Merge", msg.name);
          } else {
            vscode.window.showErrorMessage(`Merge failed: ${e.message}`);
          }
        }
        break;
      }

      // ── Pull with options ──

      case "pull-with-options": {
        try {
          const pullBefore = await this._gitService.getHeadHash().catch(() => undefined);
          if (msg.options) {
            await this._gitService.pullWithFlags(msg.remote, msg.branch, msg.options);
          } else {
            await this._gitService.pullWithOptions(
              msg.remote,
              msg.branch,
              msg.strategy,
            );
          }
          await notifyUpdated(this._gitService, pullBefore);
          await this.refresh();
          await this._postBranchSync();
        } catch (e: any) {
          await this.refresh();
          await this._postBranchSync();
          const operation = this._gitService.getOperationState().type;
          if (operation === "rebase") {
            await notifyConflicts(this._gitService, "Rebase");
          } else if (operation === "merge" || /\bCONFLICT\b/.test(e?.message ?? "")) {
            await notifyConflicts(this._gitService, "Pull");
          } else {
            void notifyError(gitOperationFailed("Pull"), e.message);
          }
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
            "Reset successful",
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
        // GoToHashOrRefPopup: a text field completing branch and tag names
        // (VcsRefCompletionProvider) that also accepts any hash.
        const target = await this._pickHashOrRef();
        if (target) this._postMessage({ type: "select-commit", hash: target });
        break;
      }

      case "save-filter-dialog": {
        const name = await vscode.window.showInputBox({
          title: "Save Log Filter",
          prompt: "Filter name",
          ignoreFocusOut: true,
        });
        if (!name?.trim()) break;
        const request = this._requestContext.getStore();
        if (request && !this._isWorkspaceRequestCurrent(request)) break;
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

      case "create-branch-dialog":
        // IntelliJ GitCreateNewBranchAction: GitNewBranchDialog from HEAD.
        this._postMessage({ type: "show-git-dialog", dialog: { kind: "new-branch" } });
        break;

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
        gitSkip: 0,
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
      const result = await getLog(append ? { ...filter, skip: logContext.gitSkip } : filter);
      if (!isCurrent()) return;
      const { hasMore } = result;
      // The hash match shown on the first page may come up again in Git's
      // text matches later on.
      const commits = append && logContext.hashMatch
        ? result.commits.filter((commit) => commit.hash !== logContext.hashMatch)
        : result.commits;
      GraphBuilder.buildGraph(commits);
      this._postMessage({ type: "git-log-loaded", commits, hasMore, append });
      if (append) {
        logContext.loadedCommitCount =
          (logContext.loadedCommitCount ?? 0) + commits.length;
        logContext.gitSkip += result.commits.length;
        logContext.appendRequestId = undefined;
      } else {
        logContext.loadedCommitCount = commits.length;
        logContext.hashMatch = result.hashMatch;
        logContext.gitSkip = commits.length - (result.hashMatch ? 1 : 0);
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

  /** GitBranchManager favorites of the existing refs (Branches pane icons and order). */
  private _postBranchFavorites(
    service: GitService,
    branches: Array<{ name: string; remote?: string }>,
    tags: Array<{ name: string }>,
  ): void {
    this._postMessage({
      type: "branch-favorites-loaded",
      favorites: getFavoriteRefs(service.workspaceRoot, {
        local: branches.filter((branch) => !branch.remote).map((branch) => branch.name),
        remote: branches.filter((branch) => branch.remote).map((branch) => branch.name),
        tag: tags.map((tag) => tag.name),
      }),
    });
  }

  /** Linked worktrees other than this one ("Open Worktree…", Update in place). */
  private async _postBranchWorktrees(
    service: GitService,
    workspaceRequest = this._captureWorkspaceRequest(),
  ): Promise<void> {
    let worktrees: Awaited<ReturnType<GitService["worktreeList"]>> = [];
    try {
      const realPath = (value: string) => {
        try {
          return fs.realpathSync(value);
        } catch {
          return path.resolve(value);
        }
      };
      const ownRoot = realPath(service.workspaceRoot);
      worktrees = (await service.worktreeList()).filter((worktree) => realPath(worktree.path) !== ownRoot);
    } catch {
      // Worktrees are optional decoration of the branch actions.
    }
    if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
    this._postMessage({ type: "branch-worktrees-loaded", worktrees, workspaceRoot: service.workspaceRoot });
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
      this._postBranchFavorites(service, branches, tags);
      void this._postBranchWorktrees(service, workspaceRequest);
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
    const generation = ++this._branchSyncGeneration;
    const service = this._gitService;
    const getCurrentBranchSync = service.getCurrentBranchSync.bind(service);
    try {
      const { branch, ahead, behind, upstream } =
        await getCurrentBranchSync();
      if (generation !== this._branchSyncGeneration || !this._isWorkspaceRequestCurrent(workspaceRequest)) return;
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

  private async _pickHashOrRef(): Promise<string | undefined> {
    const { branches, tags } = await this._gitService.getBranches().catch(() => ({
      branches: [] as { name: string; remote?: string; current: boolean }[],
      tags: [] as { name: string }[],
    }));
    const refItems: vscode.QuickPickItem[] = [
      ...branches
        .slice()
        .sort((a, b) => Number(b.current) - Number(a.current) || Number(Boolean(a.remote)) - Number(Boolean(b.remote)))
        .map((branch) => ({
          label: branch.name,
          description: branch.current ? "current branch" : branch.remote ? "remote branch" : "local branch",
          iconPath: new vscode.ThemeIcon(branch.remote ? "cloud" : "git-branch"),
        })),
      ...tags.map((tag) => ({ label: tag.name, description: "tag", iconPath: new vscode.ThemeIcon("tag") })),
    ];
    const quickPick = vscode.window.createQuickPick<vscode.QuickPickItem>();
    quickPick.title = "Go To Hash/Branch/Tag";
    quickPick.placeholder = "Enter hash or branch/tag name:";
    quickPick.matchOnDescription = false;
    quickPick.items = refItems;
    quickPick.onDidChangeValue((value) => {
      const text = value.trim();
      const exact = refItems.some((item) => item.label === text);
      quickPick.items = text && !exact
        ? [{ label: text, description: /^[0-9a-f]{4,64}$/i.test(text) ? "hash" : "revision", alwaysShow: true }, ...refItems]
        : refItems;
    });
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: string | undefined) => {
        if (settled) return;
        settled = true;
        resolve(value);
        quickPick.dispose();
      };
      quickPick.onDidAccept(() => {
        finish(quickPick.selectedItems[0]?.label ?? (quickPick.value.trim() || undefined));
      });
      quickPick.onDidHide(() => finish(undefined));
      quickPick.show();
    });
  }

  private _postMessage(msg: ExtensionToWebviewMessage): void {
    const request = this._requestContext.getStore();
    if (request && !this._isWorkspaceRequestCurrent(request)) return;
    const taskService = this._serviceContext.getStore();
    if (taskService) {
      try {
        if (taskService.workspaceRoot !== this._getCurrentWorkspaceService().workspaceRoot) return;
      } catch { return; }
    }
    const opensDialog = msg.type === "push-preview-loaded" || msg.type === "show-git-dialog" ||
      msg.type === "show-pull-dialog" || msg.type === "show-console-tab";
    // A dialog requested from outside the panel (Git Branches popup, editor
    // commands) shows the Git Log tool window first, as IntelliJ does.
    if (opensDialog && !this._view?.visible) {
      void vscode.commands.executeCommand("intellijGit.gitLog.focus");
    }
    if (this._view && this._webviewReady) {
      void this._view.webview.postMessage(msg);
      return;
    }
    if (opensDialog) {
      // Focusing creates the webview, which drops messages posted before it
      // loads: keep only the latest request of each kind until it is ready.
      this._deferredMessages = this._deferredMessages.filter((deferred) => deferred.type !== msg.type);
      this._deferredMessages.push(msg);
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
    const generation = ++this._stashGeneration;
    const service = this._gitService;
    const stashList = service.stashList.bind(service);
    try {
      const entries = await stashList();
      if (generation !== this._stashGeneration || !this._isWorkspaceRequestCurrent(workspaceRequest)) return;
      this._postMessage({ type: "stash-list-loaded", entries });
    } catch {
      if (generation !== this._stashGeneration || !this._isWorkspaceRequestCurrent(workspaceRequest)) return;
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
        "dist",
        "webview",
        "codicons",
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
