import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import { AsyncLocalStorage } from "async_hooks";
import { GitService, literalPathspecs } from "../git/GitService";
import { ShelfManager } from "../git/ShelfManager";
import { ChangelistManager } from "../git/ChangelistManager";
import { GitFileContentProvider } from "./GitFileContentProvider";
import { reportSequencerResult } from "./sequencerNotifications";
import { confirmStashClear, confirmStashDrop, stashWithOptions, unstashWithOptions } from "./stashDialogs";
import { getNonce } from "../utils/nonce";
import { WebviewToExtensionMessage, ExtensionToWebviewMessage } from "../types";

/**
 * Result file of a merge editor tab. Its input type (TabInputTextMerge) is
 * still a proposed API, but the object carries base/input1/input2/result.
 */
function mergeResultOf(tab: vscode.Tab | undefined): vscode.Uri | undefined {
  const input = tab?.input as { input1?: unknown; result?: unknown } | undefined;
  return input?.input1 && input.result instanceof vscode.Uri ? input.result : undefined;
}

export class CommitPanelProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "intellijGit.commitPanel";
  private _view?: vscode.WebviewView;
  /** The webview has loaded its script and asked for state. */
  private _webviewReady = false;
  /** A Conflicts dialog requested before the webview was ready. */
  /** The repository whose Conflicts dialog waits for the webview (null: the active one). */
  private _pendingConflictsDialog: GitService | null | undefined;
  /** A repository shown instead of the active one (see _runWithResolvedGitService). */
  private _pinnedService: { service: GitService; activeRoot: string } | undefined;
  private _shelfManager?: ShelfManager;
  private _changelistManager?: ChangelistManager;
  private _managerWorkspaceRoot?: string;
  private readonly _gitServiceContext = new AsyncLocalStorage<{
    service: GitService;
    view?: vscode.WebviewView;
    generation: number;
  }>();
  private _displayedRoot?: string;
  private _repositoryGeneration = 0;
  private readonly _fallbackGitService: GitService;
  private readonly _resolveGitService: () => GitService;
  // Serializes git-mutating operations so parallel messages never race on
  // `.git/index.lock`. Each enqueued task runs strictly after the previous.
  private _gitOpChain: Promise<void> = Promise.resolve();
  private _openPushDialog?: (service: GitService) => Promise<void>;

  constructor(
    private readonly _extensionUri: vscode.Uri,
    gitService: GitService,
    resolveGitService?: () => GitService,
  ) {
    this._fallbackGitService = gitService;
    this._resolveGitService = resolveGitService ?? (() => gitService);
  }

  /** IntelliJ's "Commit and Push…" commits, then shows the Push dialog. */
  setPushDialogOpener(opener: (service: GitService) => Promise<void>): void {
    this._openPushDialog = opener;
  }

  /** IntelliJ Git.ResolveConflicts: the Conflicts dialog (MultipleFileMergeDialog). */
  async showConflictsDialog(service?: GitService): Promise<void> {
    await vscode.commands.executeCommand(`${CommitPanelProvider.viewType}.focus`);
    if (!this._webviewReady) {
      // Focusing creates the webview; messages posted before it loads are lost.
      this._pendingConflictsDialog = service ?? null;
      return;
    }
    // The operation's repository, which may differ from the active editor's.
    await this._runWithResolvedGitService(async () => {
      // The dialog lists the conflicted files of the latest status snapshot.
      await this._refreshState();
      this._postMessage({ type: "show-conflicts-dialog" });
    }, service);
  }

  private get _gitService(): GitService {
    return this._gitServiceContext.getStore()?.service ?? this._fallbackGitService;
  }

  private async _runWithResolvedGitService<T>(
    task: () => Promise<T>,
    service?: GitService,
  ): Promise<T> {
    if (this._gitServiceContext.getStore() && !service) {
      return task();
    }
    const active = this._resolveGitService();
    let gitService = service ?? active;
    if (service && service.workspaceRoot !== active.workspaceRoot) {
      // The Conflicts dialog of another repository: the panel stays on it
      // (conflict details, the merge commit) until the active one changes.
      this._pinnedService = { service, activeRoot: active.workspaceRoot };
    } else if (service) {
      this._pinnedService = undefined;
    } else if (this._pinnedService) {
      if (this._pinnedService.activeRoot === active.workspaceRoot) gitService = this._pinnedService.service;
      else this._pinnedService = undefined;
    }
    if (this._displayedRoot !== gitService.workspaceRoot) {
      this._displayedRoot = gitService.workspaceRoot;
      this._repositoryGeneration++;
      this._postMessage({
        type: "commit-repository-changed",
        workspaceRoot: gitService.workspaceRoot,
        generation: this._repositoryGeneration,
      });
    }
    return this._gitServiceContext.run(
      {
        service: gitService,
        view: this._view,
        generation: this._repositoryGeneration,
      },
      task,
    );
  }

  private _isCurrentContext(): boolean {
    const context = this._gitServiceContext.getStore();
    if (!context) return true;
    // The generation identifies the repository the webview displays. Comparing
    // with the resolved repository instead would drop completion messages when
    // the preferred root changes without a panel switch, leaving the webview
    // busy with no repository reset to unlock it.
    return (
      context.view === this._view &&
      context.generation === this._repositoryGeneration
    );
  }

  /**
   * GitStageCommitter with "Commit All": the tracked changes are staged in the
   * same queued task, right before the commit.
   */
  private async _stageTrackedChanges(): Promise<void> {
    const { unstaged } = await this._gitService.getStatus({ untracked: false });
    const paths = unstaged
      .filter((file) => file.status !== "untracked" && file.status !== "conflicted")
      .map((file) => file.path);
    await this._gitService.stageFiles(paths);
  }

  /** GitStageShowNotificationCommitResultHandler: "Committed '<root>': <message>". */
  private _commitNotification(message: string): string {
    return `Committed '${path.basename(this._gitService.workspaceRoot)}': ${message.trim()}`;
  }

  private _enqueueGitOp<T>(task: () => Promise<T>): Promise<T> {
    const next = this._gitOpChain.then(task, task);
    // Don't let a rejection from one task poison subsequent ones.
    this._gitOpChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private _ensureManagersForCurrentRoot(): void {
    const workspaceRoot = this._gitService.workspaceRoot;
    if (
      workspaceRoot === this._managerWorkspaceRoot &&
      this._shelfManager &&
      this._changelistManager
    ) {
      return;
    }
    this._shelfManager = new ShelfManager(this._gitService, workspaceRoot);
    this._changelistManager = new ChangelistManager(workspaceRoot);
    this._managerWorkspaceRoot = workspaceRoot;
  }

  private _getShelfManager(): ShelfManager {
    this._ensureManagersForCurrentRoot();
    return this._shelfManager!;
  }

  private _getChangelistManager(): ChangelistManager {
    this._ensureManagersForCurrentRoot();
    return this._changelistManager!;
  }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ): void {
    this._view = webviewView;
    this._webviewReady = false;
    this._repositoryGeneration++;
    // A re-created webview must receive the repository identity again, even
    // when it resolves to the same workspace folder.
    this._displayedRoot = undefined;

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
            "[IntelliJ Git] CommitPanel message handler error:",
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
      this._webviewReady = false;
      this._disposeMergeWatchers();
    });
  }

  async refresh(): Promise<void> {
    await this._runWithResolvedGitService(async () => {
      this._ensureManagersForCurrentRoot();
      await this._enqueueGitOp(() => this._refreshState(true, true));
    });
  }

  private async _handleMessage(msg: WebviewToExtensionMessage): Promise<void> {
    await this._runWithResolvedGitService(async () => {
      if (
        (msg.workspaceRoot !== undefined &&
          msg.workspaceRoot !== this._gitService.workspaceRoot) ||
        (msg.repositoryGeneration !== undefined &&
          msg.repositoryGeneration !== this._repositoryGeneration)
      ) {
        if (
          !msg.type.startsWith("fetch-") &&
          // Read-only; also re-requested automatically after status snapshots.
          msg.type !== "get-file-diff" &&
          msg.type !== "webview-ready" &&
          msg.type !== "webview-focus" &&
          msg.type !== "refresh"
        ) {
          throw new Error(
            "The active repository changed. Please retry the action in the current repository.",
          );
        }
        return;
      }
      await this._handleMessageForService(msg);
    });
  }

  private async _handleMessageForService(
    msg: WebviewToExtensionMessage,
  ): Promise<void> {
    this._ensureManagersForCurrentRoot();
    switch (msg.type) {
      case "webview-ready":
      case "fetch-status":
        await this._enqueueGitOp(() => this._loadStatus());
        if (msg.type === "webview-ready") {
          this._webviewReady = true;
          const pending = this._pendingConflictsDialog;
          if (pending !== undefined) {
            this._pendingConflictsDialog = undefined;
            void this.showConflictsDialog(pending ?? undefined);
          }
        }
        break;

      case "refresh":
        await this.refresh();
        break;

      case "fetch-commit-message-template": {
        try {
          const template = await this._gitService.getCommitMessageTemplate();
          this._postMessage({ type: "commit-message-template", template });
        } catch {
          this._postMessage({ type: "commit-message-template", template: "" });
        }
        break;
      }

      case "stage-file":
      case "unstage-file":
      case "stage-files":
      case "unstage-files":
        await this._enqueueGitOp(async () => {
          let error: string | undefined;
          try {
            switch (msg.type) {
              case "stage-file":
                await this._gitService.stageFile(msg.path);
                break;
              case "unstage-file":
                await this._gitService.unstageFile(msg.path);
                break;
              case "stage-files":
                await this._gitService.stageFiles(msg.paths);
                break;
              case "unstage-files":
                await this._gitService.unstageFiles(msg.paths);
                break;
            }
          } catch (e: any) {
            error = e?.message ?? String(e);
            throw e;
          } finally {
            try {
              await this._refreshState();
            } finally {
              if (msg.requestId !== undefined) {
                this._postMessage({
                  type: "staging-operation-finished",
                  requestId: msg.requestId,
                  error,
                });
              }
            }
          }
        });
        break;

      case "stage-all":
        await this._enqueueGitOp(async () => {
          await this._gitService.stageAll();
          await this._refreshState();
        });
        break;

      case "unstage-all":
        await this._enqueueGitOp(async () => {
          await this._gitService.unstageAll();
          await this._refreshState();
        });
        break;

      case "commit":
        if (!msg.message.trim()) {
          vscode.window.showErrorMessage("Commit message cannot be empty");
          return;
        }
        await this._enqueueGitOp(async () => {
          try {
            if (msg.commitAll) await this._stageTrackedChanges();
            const hash = await this._gitService.commit(msg.message, msg.amend, false, {
              author: msg.author,
              signOff: msg.signOff,
            });
            this._postMessage({ type: "commit-success", hash });
            await this._refreshState();
            vscode.window.showInformationMessage(this._commitNotification(msg.message));
          } catch (e: any) {
            this._postMessage({ type: "commit-error", error: e.message });
            vscode.window.showErrorMessage(`Commit failed: ${e.message}`);
          }
        });
        break;

      case "commit-no-verify":
        if (!msg.message.trim()) {
          vscode.window.showErrorMessage("Commit message cannot be empty");
          return;
        }
        await this._enqueueGitOp(async () => {
          try {
            if (msg.commitAll) await this._stageTrackedChanges();
            const hash = await this._gitService.commit(
              msg.message,
              msg.amend,
              true,
              { author: msg.author, signOff: msg.signOff },
            );
            this._postMessage({ type: "commit-success", hash });
            await this._refreshState();
            vscode.window.showInformationMessage(this._commitNotification(msg.message));
          } catch (e: any) {
            this._postMessage({ type: "commit-error", error: e.message });
            vscode.window.showErrorMessage(`Commit failed: ${e.message}`);
          }
        });
        break;

      case "commit-signed":
        if (!msg.message.trim()) {
          vscode.window.showErrorMessage("Commit message cannot be empty");
          return;
        }
        await this._enqueueGitOp(async () => {
          try {
            if (msg.commitAll) await this._stageTrackedChanges();
            const hash = await this._gitService.commitSigned(
              msg.message,
              msg.amend,
              msg.noVerify,
              { author: msg.author, signOff: msg.signOff },
            );
            this._postMessage({ type: "commit-success", hash });
            await this._refreshState();
            vscode.window.showInformationMessage(this._commitNotification(msg.message));
          } catch (e: any) {
            this._postMessage({ type: "commit-error", error: e.message });
            vscode.window.showErrorMessage(`Signed commit failed: ${e.message}`);
          }
        });
        break;

      case "commit-and-push":
      case "commit-and-push-no-verify": {
        if (!msg.message.trim()) {
          vscode.window.showErrorMessage("Commit message cannot be empty");
          return;
        }
        const noVerify = msg.type === "commit-and-push-no-verify";
        const hash = await this._enqueueGitOp(async (): Promise<string | undefined> => {
          let committed: string;
          try {
            if (msg.commitAll) await this._stageTrackedChanges();
            committed = await this._gitService.commit(msg.message, msg.amend, noVerify, {
              author: msg.author,
              signOff: msg.signOff,
            });
          } catch (e: any) {
            this._postMessage({ type: "commit-error", error: e.message });
            vscode.window.showErrorMessage(`Commit failed: ${e.message}`);
            return undefined;
          }

          this._postMessage({ type: "commit-success", hash: committed });
          try {
            await this._refreshState();
          } catch (e: any) {
            this._postMessage({
              type: "error",
              message: `Commit ${committed} succeeded, but refreshing status failed: ${e?.message ?? e}`,
            });
          }
          return committed;
        });
        if (!hash) break;
        if (this._openPushDialog) {
          try {
            await this._openPushDialog(this._gitService);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Commit ${hash} succeeded, but the Push dialog failed: ${e?.message ?? e}`);
          }
          break;
        }
        // Push only updates the remote and remote-tracking refs. Running it
        // outside the queue keeps status, diff and stash reads from waiting on
        // the network or on a credential prompt.
        try {
          await this._gitService.push();
          vscode.window.showInformationMessage(
            noVerify ? `Committed and pushed (no-verify): ${hash}` : `Committed and pushed: ${hash}`,
          );
        } catch (e: any) {
          const error = `Commit ${hash} succeeded, but push failed: ${e.message}`;
          this._postMessage({ type: "error", message: error });
          vscode.window.showErrorMessage(error);
        }
        break;
      }

      case "open-diff": {
        const workspaceRoot = this._gitService.workspaceRoot;
        const leftRef = msg.leftRef || "HEAD";
        const rightRef = msg.rightRef || "__working__";
        const leftPath = msg.leftFilePath || msg.filePath;
        const rightPath = msg.rightFilePath || msg.filePath;
        const leftUri = GitFileContentProvider.createUri(
          leftPath,
          leftRef,
          workspaceRoot,
        );
        const rightUri =
          rightRef === "__working__"
            ? vscode.Uri.file(
                path.join(workspaceRoot, rightPath),
              )
            : GitFileContentProvider.createUri(
                rightPath,
                rightRef,
                workspaceRoot,
              );
        await vscode.commands.executeCommand(
          "vscode.diff",
          leftUri,
          rightUri,
          msg.title || `${msg.filePath} (${leftRef} ↔ ${rightRef})`,
          // Diff.ShowStandaloneDiff opens next to the current editor.
          msg.beside ? { viewColumn: vscode.ViewColumn.Beside } : undefined,
        );
        break;
      }

      case "fetch-shelves":
        await this._enqueueGitOp(async () => {
          this._postMessage({
            type: "shelves-loaded",
            shelves: this._getShelfManager().getEntries(),
          });
        });
        break;

      case "shelve-files":
        await this._enqueueGitOp(async () => {
          try {
            await this._getShelfManager().shelveFiles(msg.filePaths, msg.name);
            vscode.window.showInformationMessage(
              `Shelved ${msg.filePaths.length} file(s)`,
            );
          } catch (e: any) {
            vscode.window.showErrorMessage(`Shelve failed: ${e.message}`);
          } finally {
            await this._refreshState(true);
          }
        });
        break;

      case "unshelve":
        await this._enqueueGitOp(async () => {
          try {
            await this._getShelfManager().unshelve(msg.id, true);
            vscode.window.showInformationMessage("Unshelved successfully");
          } catch (e: any) {
            vscode.window.showErrorMessage(`Unshelve failed: ${e.message}`);
          } finally {
            await this._refreshState(true);
          }
        });
        break;

      case "apply-shelf":
        await this._enqueueGitOp(async () => {
          try {
            await this._getShelfManager().unshelve(msg.id, false);
            vscode.window.showInformationMessage("Shelf applied (kept)");
          } catch (e: any) {
            vscode.window.showErrorMessage(`Apply shelf failed: ${e.message}`);
          } finally {
            await this._refreshState(true);
          }
        });
        break;

      case "delete-shelf":
        await this._enqueueGitOp(async () => {
          try {
            this._getShelfManager().deleteEntry(msg.id);
            await this._refreshState(true);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Delete shelf failed: ${e.message}`);
          }
        });
        break;

      case "rename-shelf":
        await this._enqueueGitOp(async () => {
          try {
            this._getShelfManager().renameEntry(msg.id, msg.name);
            await this._refreshState(true);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Rename shelf failed: ${e.message}`);
          }
        });
        break;

      case "ignore-file":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.ignoreFile(msg.path);
            await this._refreshState();
            vscode.window.showInformationMessage(
              `Added '${msg.path}' to .gitignore`,
            );
          } catch (e: any) {
            vscode.window.showErrorMessage(`Ignore failed: ${e.message}`);
          }
        });
        break;

      // ── Stash operations ──

      case "fetch-stash-list": {
        await this._enqueueGitOp(async () => {
          try {
            const entries = await this._gitService.stashList();
            this._postMessage({ type: "stash-list-loaded", entries });
          } catch (e: any) {
            this._postMessage({ type: "error", message: `Unable to refresh stashes: ${e?.message ?? e}` });
          }
        });
        break;
      }

      case "stash-push":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.stashPush(msg.message, msg.filePaths);
            vscode.window.showInformationMessage("Changes stashed");
            await this._refreshState(false, true);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Stash failed: ${e.message}`);
          }
        });
        break;

      case "stash-pop":
      case "stash-apply":
      case "stash-drop":
        if (msg.type === "stash-drop" && !(await confirmStashDrop(this._gitService, msg.index, msg.hash))) break;
        await this._enqueueGitOp(async () => {
          try {
            if (msg.type === "stash-pop") {
              await this._gitService.stashPop(msg.index, msg.hash);
            } else if (msg.type === "stash-apply") {
              await this._gitService.stashApply(msg.index, msg.hash);
            } else {
              await this._gitService.stashDrop(msg.index, msg.hash);
            }
            vscode.window.showInformationMessage(
              msg.type === "stash-drop" ? "Stash dropped" : "Stash successfully applied",
            );
          } catch (e: any) {
            if (msg.type === "stash-drop") {
              vscode.window.showErrorMessage(`Stash operation failed: ${e?.message ?? e}`);
            } else {
              await reportSequencerResult(this._gitService, "Unstash", e);
            }
          } finally {
            // A conflicted apply/pop still changes the working tree.
            await this._refreshState(false, true);
          }
        });
        break;

      case "stash-clear": {
        if (await confirmStashClear()) {
          await this._enqueueGitOp(async () => {
            try {
              await this._gitService.stashClear();
              vscode.window.showInformationMessage("All stashes cleared");
              await this._refreshState(false, true);
            } catch (e: any) {
              vscode.window.showErrorMessage(`Stash clear failed: ${e.message}`);
            }
          });
        }
        break;
      }

      // ── Operation state ──

      case "fetch-operation-state": {
        await this._enqueueGitOp(() => this._postOperationState());
        break;
      }

      // ── Conflict resolution (in commit panel) ──

      case "accept-theirs":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.acceptTheirs(msg.path);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Accept theirs failed: ${e.message}`);
          } finally {
            await this._refreshState();
          }
        });
        break;

      case "accept-yours":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.acceptYours(msg.path);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Accept yours failed: ${e.message}`);
          } finally {
            await this._refreshState();
          }
        });
        break;

      // ── Continuations (merge/rebase/cherry-pick) ──

      case "cherry-pick-continue":
        await this._enqueueGitOp(async () => {
          let error: string | undefined;
          try {
            await this._gitService.cherryPickContinue();
            await reportSequencerResult(this._gitService, "Cherry-pick");
          } catch (e: any) {
            error = e?.message ?? String(e);
            await reportSequencerResult(this._gitService, "Cherry-pick", e);
          } finally {
            try {
              await this._refreshState();
            } finally {
              if (msg.requestId !== undefined) {
                this._postMessage({ type: "commit-operation-finished", requestId: msg.requestId, error });
              }
            }
          }
        });
        break;

      case "cherry-pick-abort":
        await this._enqueueGitOp(async () => {
          let error: string | undefined;
          try {
            await this._gitService.cherryPickAbort();
            vscode.window.showInformationMessage("Cherry-pick aborted");
          } catch (e: any) {
            error = e?.message ?? String(e);
            vscode.window.showErrorMessage(
              `Cherry-pick abort failed: ${e.message}`,
            );
          } finally {
            try {
              await this._refreshState();
            } finally {
              if (msg.requestId !== undefined) {
                this._postMessage({ type: "commit-operation-finished", requestId: msg.requestId, error });
              }
            }
          }
        });
        break;

      case "rebase-continue":
        await this._enqueueGitOp(async () => {
          let error: string | undefined;
          try {
            await this._gitService.rebaseContinue();
            await reportSequencerResult(this._gitService, "Rebase");
          } catch (e: any) {
            error = e?.message ?? String(e);
            await reportSequencerResult(this._gitService, "Rebase", e);
          } finally {
            try {
              await this._refreshState();
            } finally {
              if (msg.requestId !== undefined) {
                this._postMessage({ type: "commit-operation-finished", requestId: msg.requestId, error });
              }
            }
          }
        });
        break;

      case "rebase-abort":
        await this._enqueueGitOp(async () => {
          let error: string | undefined;
          try {
            await this._gitService.rebaseAbort();
            vscode.window.showInformationMessage("Rebase aborted");
          } catch (e: any) {
            error = e?.message ?? String(e);
            vscode.window.showErrorMessage(`Rebase abort failed: ${e.message}`);
          } finally {
            try {
              await this._refreshState();
            } finally {
              if (msg.requestId !== undefined) {
                this._postMessage({ type: "commit-operation-finished", requestId: msg.requestId, error });
              }
            }
          }
        });
        break;

      case "rebase-skip":
        await this._enqueueGitOp(async () => {
          let error: string | undefined;
          try {
            await this._gitService.rebaseSkip();
            vscode.window.showInformationMessage("Rebase step skipped");
          } catch (e: any) {
            error = e?.message ?? String(e);
            vscode.window.showErrorMessage(`Rebase skip failed: ${e.message}`);
          } finally {
            try {
              await this._refreshState();
            } finally {
              if (msg.requestId !== undefined) {
                this._postMessage({ type: "commit-operation-finished", requestId: msg.requestId, error });
              }
            }
          }
        });
        break;

      case "complete-merge":
        await this._enqueueGitOp(async () => {
          let error: string | undefined;
          try {
            await this._gitService.completeMerge();
          } catch (e: any) {
            error = e?.message ?? String(e);
            vscode.window.showErrorMessage(`Merge commit failed: ${e.message}`);
          } finally {
            try {
              await this._refreshState();
            } finally {
              if (msg.requestId !== undefined) {
                this._postMessage({ type: "commit-operation-finished", requestId: msg.requestId, error });
              }
            }
          }
        });
        break;

      case "merge-abort":
        await this._enqueueGitOp(async () => {
          let error: string | undefined;
          try {
            await this._gitService.mergeAbort();
            vscode.window.showInformationMessage("Merge aborted");
          } catch (e: any) {
            error = e?.message ?? String(e);
            vscode.window.showErrorMessage(`Merge abort failed: ${e.message}`);
          } finally {
            try {
              await this._refreshState();
            } finally {
              if (msg.requestId !== undefined) {
                this._postMessage({ type: "commit-operation-finished", requestId: msg.requestId, error });
              }
            }
          }
        });
        break;

      case "revert-abort":
        await this._enqueueGitOp(async () => {
          let error: string | undefined;
          try {
            await this._gitService.revertAbort();
            vscode.window.showInformationMessage("Revert aborted");
          } catch (e: any) {
            error = e?.message ?? String(e);
            vscode.window.showErrorMessage(`Revert abort failed: ${e.message}`);
          } finally {
            try {
              await this._refreshState();
            } finally {
              if (msg.requestId !== undefined) {
                this._postMessage({ type: "commit-operation-finished", requestId: msg.requestId, error });
              }
            }
          }
        });
        break;

      // ── Create patch (from commit panel) ──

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
          if (msg.output === "file") {
            const uri = await vscode.window.showSaveDialog({
              defaultUri: vscode.Uri.file(
                path.join(this._gitService.workspaceRoot, "changes.patch"),
              ),
              filters: { Patches: ["patch", "diff"] },
            });
            if (uri) {
              fs.writeFileSync(uri.fsPath, patch, "utf-8");
              vscode.window.showInformationMessage(`Patch saved to ${uri.fsPath}`);
            }
          } else {
            await vscode.env.clipboard.writeText(patch);
            vscode.window.showInformationMessage("Patch copied to clipboard");
          }
        } catch (e: any) {
          vscode.window.showErrorMessage(`Create patch failed: ${e.message}`);
        }
        break;
      }

      // ── Partial staging and diff preview ──

      case "get-file-diff":
        await this._enqueueGitOp(() =>
          this._loadFileDiff(msg.path, msg.staged, msg.requestId),
        );
        break;

      case "stage-hunk":
      case "unstage-hunk":
      case "rollback-hunk":
      case "stage-lines":
      case "unstage-lines":
        await this._enqueueGitOp(async () => {
          const filePath = "path" in msg ? msg.path : msg.filePath;
          const staged =
            msg.type === "unstage-hunk" || msg.type === "unstage-lines";
          let error: string | undefined;
          try {
            if (msg.type === "stage-hunk") {
              await this._gitService.stageHunk(msg.patch);
            } else if (msg.type === "unstage-hunk") {
              await this._gitService.unstageHunk(msg.patch);
            } else if (msg.type === "rollback-hunk") {
              await this._gitService.revertHunk(msg.patch);
            } else {
              await this._gitService.stageLines(
                msg.filePath, msg.lineRefs, staged, msg.expectedDiff,
              );
            }
          } catch (e: any) {
            error = e?.message ?? String(e);
            vscode.window.showErrorMessage(`Partial staging failed: ${error}`);
          } finally {
            try {
              await this._refreshState();
              await this._loadFileDiff(filePath, staged, msg.requestId, error);
            } finally {
              if (msg.requestId !== undefined) {
                this._postMessage({
                  type: "staging-operation-finished",
                  requestId: msg.requestId,
                  error,
                });
              }
            }
          }
        });
        break;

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

      case "webview-focus":
        await vscode.commands.executeCommand(
          "setContext",
          "intellijGitFocus",
          msg.focused,
        );
        break;

      case "fetch-recent-commits": {
        try {
          // HEAD first (its message prefills an amend), then the targets
          // offered for amending a specific commit.
          const { commits: [head] } = await this._gitService.getLog({ maxCount: 1, branch: ["HEAD"] });
          const patterns = vscode.workspace
            ?.getConfiguration("intellijGit")
            .get<string[]>("protectedBranches", ["master", "main"]);
          const targets = head
            ? await this._gitService.getAmendSpecificTargets(Array.isArray(patterns) ? patterns : ["master", "main"])
            : [];
          const commits = head ? [head, ...targets] : [];
          const currentUser = await this._gitService.getCurrentUserIdent().catch(() => "");
          this._postMessage({
            type: "recent-commits-loaded",
            requestId: msg.requestId,
            commits: commits.map((c) => ({
              hash: c.hash,
              subject: c.subject,
              date: c.authorDate,
              message: [c.subject, c.body.trimEnd()].filter((part) => part.trim()).join("\n\n"),
              author: c.authorEmail ? `${c.authorName} <${c.authorEmail}>` : c.authorName,
            })),
            currentUser,
          });
        } catch {
          this._postMessage({ type: "recent-commits-loaded", requestId: msg.requestId, commits: [], failed: true });
        }
        break;
      }

      case "commit-amend-specific": {
        const created = await this._enqueueGitOp(async (): Promise<boolean> => {
          try {
            await this._gitService.createAmendFixup(
              msg.targetHash,
              msg.message,
            );
          } catch (e: any) {
            this._postMessage({
              type: "commit-error",
              error: e?.message ?? String(e),
            });
            vscode.window.showErrorMessage(
              `Amend specific commit failed: ${e?.message ?? e}`,
            );
            return false;
          }
          this._postMessage({ type: "commit-success" });
          try {
            await this._refreshState();
          } catch (e: any) {
            this._postMessage({
              type: "error",
              message: `Fixup commit succeeded, but refreshing status failed: ${e?.message ?? e}`,
            });
          }
          return true;
        });
        if (!created) break;
        // Show prompt outside the queue so it doesn't block other ops
        const choice = await vscode.window.showInformationMessage(
          `Created "amend!" fixup commit. Run interactive rebase with --autosquash to apply?`,
          "Run Rebase --autosquash",
          "Later",
        );
        if (choice === "Run Rebase --autosquash") {
          await this._enqueueGitOp(async () => {
            try {
              const output = await this._gitService.git([
                "rev-parse",
                `${msg.targetHash}^`,
              ]);
              const parentHash = output.trim();
              await this._gitService.executeInteractiveRebase(
                parentHash,
                [],
                true,
              );
              vscode.window.showInformationMessage("Rebase completed");
              // Already running inside _gitOpChain. Calling refresh() here
              // would enqueue behind this task and deadlock the queue.
              await this._refreshState(true, true);
            } catch (e: any) {
              vscode.window.showErrorMessage(
                `Autosquash rebase failed: ${e.message}`,
              );
            }
          });
        }
        break;
      }

      // ── Changelist management ──

      case "fetch-changelists": {
        this._postMessage({
          type: "changelists-loaded",
          changelists: this._getChangelistManager().getAll(),
        });
        break;
      }

      case "create-changelist": {
        this._getChangelistManager().create(msg.name);
        this._postMessage({
          type: "changelists-loaded",
          changelists: this._getChangelistManager().getAll(),
        });
        break;
      }

      case "remove-changelist": {
        this._getChangelistManager().remove(msg.id);
        this._postMessage({
          type: "changelists-loaded",
          changelists: this._getChangelistManager().getAll(),
        });
        break;
      }

      case "rename-changelist": {
        this._getChangelistManager().rename(msg.id, msg.name);
        this._postMessage({
          type: "changelists-loaded",
          changelists: this._getChangelistManager().getAll(),
        });
        break;
      }

      case "move-to-changelist": {
        this._getChangelistManager().moveFile(msg.filePath, msg.changelistId);
        this._postMessage({
          type: "changelists-loaded",
          changelists: this._getChangelistManager().getAll(),
        });
        break;
      }

      case "set-default-changelist": {
        this._getChangelistManager().setDefault(msg.id);
        this._postMessage({
          type: "changelists-loaded",
          changelists: this._getChangelistManager().getAll(),
        });
        break;
      }

      case "fetch-amend-commit": {
        // EditedCommitNode: the files of the commit being amended.
        try {
          const files = await this._gitService.getCommitFiles(msg.hash);
          this._postMessage({ type: "amend-commit-loaded", hash: msg.hash, files });
        } catch (e: any) {
          this._postMessage({
            type: "amend-commit-loaded", hash: msg.hash, files: [], error: e?.message ?? String(e),
          });
        }
        break;
      }

      case "fetch-commit-options-info": {
        const [hasCommitHooks, currentUser] = await Promise.all([
          this._gitService.hasCommitHooks().catch(() => false),
          this._gitService.getCurrentUserIdent().catch(() => ""),
        ]);
        this._postMessage({ type: "commit-options-info", hasCommitHooks, currentUser });
        break;
      }

      case "fetch-ignored-files": {
        try {
          const files = await this._gitService.getIgnoredFiles();
          this._postMessage({
            type: "ignored-files-loaded", files, requestId: msg.requestId,
          });
        } catch (e: any) {
          this._postMessage({
            type: "ignored-files-loaded",
            files: [],
            requestId: msg.requestId,
            error: e?.message ?? String(e),
          });
        }
        break;
      }

      case "rollback-unstaged": {
        // IntelliJ GitRevertOperation: only unstaged changes of tracked files
        // are discarded; the index (staged part) is kept.
        const unstaged = new Set(
          (await this._gitService.getStatus({ untracked: false })).unstaged
            .filter((file) => file.status !== "conflicted" && file.status !== "untracked")
            .map((file) => file.path),
        );
        const paths = msg.paths.filter((filePath) => unstaged.has(filePath));
        if (paths.length === 0) {
          vscode.window.showInformationMessage("Nothing to rollback.");
          break;
        }
        const confirm = await vscode.window.showWarningMessage(
          paths.length === 1
            ? `Rollback unstaged changes in ${paths[0]}?`
            : `Rollback unstaged changes in ${paths.length} files?`,
          { modal: true, detail: "Staged changes are kept." },
          "Rollback",
        );
        if (confirm !== "Rollback") break;
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.revertUnstagedFiles(paths);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Failed to Rollback Files: ${e?.message ?? e}`);
          } finally {
            await this._refreshState();
          }
        });
        break;
      }

      case "merge-conflict":
        await this._openMergeEditor(msg.path);
        break;

      case "stash-with-options":
        await this._enqueueGitOp(async () => {
          try {
            await stashWithOptions(this._gitService, msg.message, msg.keepIndex, msg.includeUntracked);
          } finally {
            await this._refreshState(false, true);
          }
        });
        break;

      case "unstash-with-options":
        await this._enqueueGitOp(async () => {
          try {
            await unstashWithOptions(this._gitService, msg.index, msg.hash, msg);
          } finally {
            await this._refreshState(false, true);
          }
        });
        break;

      case "fetch-conflict-context":
        try {
          const [context, statuses] = await Promise.all([
            this._gitService.getMergeConflictContext(),
            this._gitService.getConflictSideStatuses(),
          ]);
          this._postMessage({ type: "conflict-context-loaded", context, statuses });
        } catch {
          // The dialog keeps its plain file list.
        }
        break;

      case "stage-without-content":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.stageWithoutContent(msg.paths);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Failed to Stage Files: ${e?.message ?? e}`);
          } finally {
            await this._refreshState();
          }
        });
        break;

      case "stash-files":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.stashPush(undefined, msg.paths);
            vscode.window.showInformationMessage("Changes stashed");
          } catch (e: any) {
            vscode.window.showErrorMessage(`Failed to stash: ${e?.message ?? e}`);
          } finally {
            await this._refreshState(false, true);
          }
        });
        break;

      case "show-file-history":
        await vscode.commands.executeCommand(
          "intellijGit.showFileHistory",
          msg.filePath,
          this._gitService.workspaceRoot,
        );
        break;

      case "open-file-in-editor": {
        const absPath = path.join(this._gitService.workspaceRoot, msg.path);
        try {
          await vscode.commands.executeCommand(
            "vscode.open",
            vscode.Uri.file(absPath),
          );
        } catch (e: any) {
          vscode.window.showErrorMessage(`Open file failed: ${e?.message ?? e}`);
        }
        break;
      }

      case "delete-files": {
        const paths = [...new Set(msg.paths)];
        if (paths.length === 0) break;
        const confirm = await vscode.window.showWarningMessage(
          paths.length === 1 ? `Delete ${paths[0]}?` : `Delete ${paths.length} files?`,
          { modal: true },
          "Delete",
        );
        if (confirm !== "Delete") break;
        await this._enqueueGitOp(async () => {
          try {
            for (const filePath of paths) {
              const absPath = path.join(this._gitService.workspaceRoot, filePath);
              // Tracked files: git rm (index + disk); otherwise just the disk.
              const tracked = (
                await this._gitService
                  .gitAllowNonZero(["ls-files", "--", ...literalPathspecs([filePath])])
                  .catch(() => "")
              ).trim();
              if (tracked) {
                await this._gitService.git(["rm", "-f", "--", ...literalPathspecs([filePath])]);
              } else if (fs.existsSync(absPath)) {
                fs.rmSync(absPath, { recursive: true, force: true });
              }
            }
          } catch (e: any) {
            vscode.window.showErrorMessage(`Delete failed: ${e?.message ?? e}`);
          } finally {
            await this._refreshState();
          }
        });
        break;
      }

      case "commit-file-dialog": {
        const message = await vscode.window.showInputBox({
          title: `Commit ${msg.path}`,
          prompt: "Commit message",
          ignoreFocusOut: true,
        });
        if (!message?.trim()) break;
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.git([
              "commit",
              "-o",
              "-m",
              message.trim(),
              "--",
              ...literalPathspecs([msg.path]),
            ]);
            this._postMessage({ type: "commit-success", preserveDraft: true });
            vscode.window.showInformationMessage(`Committed ${msg.path}`);
            await this._refreshState();
          } catch (e: any) {
            vscode.window.showErrorMessage(
              `Commit file failed: ${e?.message ?? e}`,
            );
          }
        });
        break;
      }

      case "new-changelist-dialog": {
        const name = await vscode.window.showInputBox({
          title: "New Changelist",
          prompt: "Changelist name",
          ignoreFocusOut: true,
        });
        if (!name?.trim()) break;
        this._getChangelistManager().create(name.trim());
        this._postMessage({
          type: "changelists-loaded",
          changelists: this._getChangelistManager().getAll(),
        });
        break;
      }

      case "edit-changelist-dialog": {
        const cl = this._getChangelistManager().getAll().find((c) => c.id === msg.id);
        if (!cl) break;
        const name = await vscode.window.showInputBox({
          title: "Rename Changelist",
          prompt: "New name",
          value: cl.name,
          ignoreFocusOut: true,
        });
        if (!name?.trim() || name.trim() === cl.name) break;
        this._getChangelistManager().rename(msg.id, name.trim());
        this._postMessage({
          type: "changelists-loaded",
          changelists: this._getChangelistManager().getAll(),
        });
        break;
      }

      case "shelve-file-dialog": {
        const name = await vscode.window.showInputBox({
          title: "Shelve Changes",
          prompt: "Shelf name (optional)",
          ignoreFocusOut: true,
        });
        if (name === undefined) break;
        await this._enqueueGitOp(async () => {
          try {
            await this._getShelfManager().shelveFiles(msg.filePaths, name);
            vscode.window.showInformationMessage(
              `Shelved ${msg.filePaths.length} file(s)`,
            );
          } catch (e: any) {
            vscode.window.showErrorMessage(`Shelve failed: ${e?.message ?? e}`);
          } finally {
            await this._refreshState(true);
          }
        });
        break;
      }

      case "stash-file-dialog": {
        const message = await vscode.window.showInputBox({
          title: "Stash File",
          prompt: "Stash message (optional)",
          ignoreFocusOut: true,
        });
        if (message === undefined) break;
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.stashPush(
              message || undefined,
              msg.filePaths,
            );
            await this._refreshState(false, true);
            vscode.window.showInformationMessage("Stashed file(s)");
          } catch (e: any) {
            vscode.window.showErrorMessage(`Stash failed: ${e?.message ?? e}`);
          }
        });
        break;
      }

      case "stash-all-dialog": {
        const message = await vscode.window.showInputBox({
          title: "Stash All Changes",
          prompt: "Stash message (optional)",
          ignoreFocusOut: true,
        });
        if (message === undefined) break;
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.stashPush(message || undefined);
            await this._refreshState(false, true);
            vscode.window.showInformationMessage("Changes stashed");
          } catch (e: any) {
            vscode.window.showErrorMessage(`Stash failed: ${e?.message ?? e}`);
          }
        });
        break;
      }

      case "delete-changelist-dialog": {
        const cl = this._getChangelistManager()
          .getAll()
          .find((c) => c.id === msg.id);
        if (!cl) break;
        if (cl.isDefault) {
          vscode.window.showErrorMessage(
            "Cannot delete the default changelist.",
          );
          break;
        }
        const confirm = await vscode.window.showWarningMessage(
          `Delete changelist "${cl.name}"? Its files will be moved to the default changelist.`,
          { modal: true },
          "Delete",
        );
        if (confirm !== "Delete") break;
        this._getChangelistManager().remove(msg.id);
        this._postMessage({
          type: "changelists-loaded",
          changelists: this._getChangelistManager().getAll(),
        });
        break;
      }

      case "rename-shelf-dialog": {
        const entries = this._getShelfManager().getEntries();
        const entry = entries.find((s) => s.id === msg.id);
        if (!entry) break;
        const name = await vscode.window.showInputBox({
          title: "Rename Shelf",
          prompt: "New name",
          value: entry.name,
          ignoreFocusOut: true,
        });
        if (!name?.trim() || name.trim() === entry.name) break;
        await this._enqueueGitOp(async () => {
          try {
            this._getShelfManager().renameEntry(msg.id, name.trim());
            await this._refreshState(true);
          } catch (e: any) {
            vscode.window.showErrorMessage(
              `Rename shelf failed: ${e?.message ?? e}`,
            );
          }
        });
        break;
      }

      case "delete-shelf-dialog": {
        const confirm = await vscode.window.showWarningMessage(
          "Delete this shelf entry? This cannot be undone.",
          { modal: true },
          "Delete",
        );
        if (confirm !== "Delete") break;
        await this._enqueueGitOp(async () => {
          try {
            this._getShelfManager().deleteEntry(msg.id);
            await this._refreshState(true);
          } catch (e: any) {
            vscode.window.showErrorMessage(
              `Delete shelf failed: ${e?.message ?? e}`,
            );
          }
        });
        break;
      }

      case "reveal-file": {
        const absPath = path.join(this._gitService.workspaceRoot, msg.path);
        try {
          await vscode.commands.executeCommand(
            "revealInExplorer",
            vscode.Uri.file(absPath),
          );
        } catch {
          // Fall back to opening
          await vscode.commands.executeCommand(
            "vscode.open",
            vscode.Uri.file(absPath),
          );
        }
        break;
      }

      case "commit-single-file": {
        if (!msg.message.trim()) {
          vscode.window.showErrorMessage("Commit message cannot be empty");
          break;
        }
        await this._enqueueGitOp(async () => {
          try {
            // `git commit -o -m <msg> -- <path>` commits ONLY the given path,
            // bypassing the index state of other files.
            await this._gitService.git([
              "commit",
              "-o",
              "-m",
              msg.message,
              "--",
              ...literalPathspecs([msg.path]),
            ]);
            this._postMessage({ type: "commit-success", preserveDraft: true });
            vscode.window.showInformationMessage(`Committed ${msg.path}`);
            await this._refreshState();
          } catch (e: any) {
            this._postMessage({
              type: "commit-error",
              error: e?.message ?? String(e),
            });
            vscode.window.showErrorMessage(
              `Commit file failed: ${e?.message ?? e}`,
            );
          }
        });
        break;
      }
    }
  }

  private readonly _mergeWatchers = new Map<string, vscode.Disposable>();
  /** Merge editors opened by "Merge…", keyed by the result file path. */
  private readonly _mergeSessions = new Map<string, { service: GitService; filePath: string; conflict: string; result: vscode.Uri }>();
  private _mergeTabsListener?: vscode.Disposable;

  /**
   * IntelliJ "Merge…": a 3-way merge of yours / base / theirs in VS Code's
   * merge editor. Like IntelliJ's Apply (and VS Code Git's Complete Merge),
   * only an explicit "Apply" marks the file resolved: the merge editor saves
   * unhandled conflicts as the base text, so a plain save proves nothing.
   */
  private async _openMergeEditor(filePath: string): Promise<void> {
    const service = this._gitService;
    const context = this._gitServiceContext.getStore() ?? {
      service,
      view: this._view,
      generation: this._repositoryGeneration,
    };
    const root = service.workspaceRoot;
    const output = vscode.Uri.file(path.join(root, filePath));
    const stage = (n: 1 | 2 | 3) =>
      GitFileContentProvider.createUri(filePath, `__stage${n}__`, root);
    let conflict: string;
    let markerSize: number;
    try {
      // Applying belongs to this conflict only: an aborted or restarted
      // operation leaves different (or no) unmerged entries for the file.
      conflict = await service.getUnmergedEntries(filePath);
      markerSize = await service.getConflictMarkerSize(filePath);
    } catch {
      conflict = "";
      markerSize = 7;
    }
    // IntelliJ GitDefaultMergeDialogCustomizer titles; during a rebase the
    // replayed commit (stage 3) is "Yours" and goes on the left.
    const titles = await service.getMergeConflictContext().catch(() => null);
    const reversed = titles?.reversed ?? service.isConflictSidesReversed();
    const yours = { uri: stage(reversed ? 3 : 2), title: titles?.yoursTitle ?? "Your version", description: filePath };
    const theirs = { uri: stage(reversed ? 2 : 3), title: titles?.theirsTitle ?? "Changes from server", description: filePath };
    let mergeEditorOpened = true;
    try {
      await vscode.commands.executeCommand("_open.mergeEditor", {
        base: stage(1),
        input1: yours,
        input2: theirs,
        output,
      });
    } catch {
      mergeEditorOpened = false;
    }
    if (mergeEditorOpened) {
      if (conflict) {
        this._mergeSessions.set(output.fsPath, { service, filePath, conflict, result: output });
        this._syncMergeSessions();
      }
      return;
    }
    // Hosts without the merge editor: edit the conflict markers directly;
    // saving them away marks the file resolved.
    await vscode.commands.executeCommand("vscode.open", output);

    const key = `${root}\0${filePath}`;
    this._mergeWatchers.get(key)?.dispose();
    this._mergeWatchers.delete(key);
    if (!conflict) return;
    const markers = new RegExp(`^(?:<{${markerSize}}|>{${markerSize}})(?: |\r?$)`, "m");
    const dispose = () => {
      watcher.dispose();
      if (this._mergeWatchers.get(key) === watcher) this._mergeWatchers.delete(key);
    };
    const watcher = vscode.workspace.onDidSaveTextDocument(async (document) => {
      if (document.uri.fsPath !== output.fsPath) return;
      if (markers.test(document.getText())) return;
      dispose();
      await this._gitServiceContext.run(context, () =>
        this._enqueueGitOp(async () => {
          try {
            // Checked right before staging, after any queued operation ran.
            if ((await service.getUnmergedEntries(filePath)) === conflict) {
              await service.stageFiles([filePath]);
            }
          } catch (e: any) {
            vscode.window.showErrorMessage(`Failed to mark ${filePath} as resolved: ${e?.message ?? e}`);
          } finally {
            await this._refreshState();
          }
        }),
      );
    });
    this._mergeWatchers.set(key, watcher);
  }

  private _disposeMergeWatchers(): void {
    for (const watcher of this._mergeWatchers.values()) watcher.dispose();
    this._mergeWatchers.clear();
  }

  /**
   * "Apply" in the merge editor title (IntelliJ's merge dialog Apply): the
   * merge editor completes the merge, asking first about unhandled
   * conflicts, then the file is staged if it is still the same conflict.
   */
  async applyMergeResult(resource?: unknown): Promise<void> {
    // The editor title passes the result file; the palette uses the active tab.
    const resultUri = resource instanceof vscode.Uri
      ? resource
      : mergeResultOf(vscode.window.tabGroups.activeTabGroup.activeTab);
    if (!resultUri) return;
    const session = this._mergeSessions.get(resultUri.fsPath);
    if (!session) return;
    const result = await vscode.commands.executeCommand<{ successful?: boolean } | undefined>("mergeEditor.acceptMerge");
    if (!result?.successful) return;
    this._mergeSessions.delete(resultUri.fsPath);
    this._syncMergeSessions();
    const { service, filePath, conflict } = session;
    // Refresh the view only while it still shows this repository.
    const context = {
      service,
      view: this._displayedRoot === service.workspaceRoot ? this._view : undefined,
      generation: this._repositoryGeneration,
    };
    await this._gitServiceContext.run(context, () =>
      this._enqueueGitOp(async () => {
        try {
          if ((await service.getUnmergedEntries(filePath)) === conflict) {
            await service.stageFiles([filePath]);
          }
        } catch (e: any) {
          vscode.window.showErrorMessage(`Failed to mark ${filePath} as resolved: ${e?.message ?? e}`);
        } finally {
          await this._refreshState();
        }
      }),
    );
  }

  /** Updates the Apply button; a closed merge editor ends its session. */
  private _syncMergeSessions(): void {
    if (this._mergeSessions.size > 0 && !this._mergeTabsListener) {
      this._mergeTabsListener = vscode.window.tabGroups.onDidChangeTabs((event) => {
        const closed = event.closed.flatMap((tab) => mergeResultOf(tab) ?? []);
        if (closed.length === 0) return;
        for (const result of closed) this._mergeSessions.delete(result.fsPath);
        this._syncMergeSessions();
      });
    } else if (this._mergeSessions.size === 0) {
      this._mergeTabsListener?.dispose();
      this._mergeTabsListener = undefined;
    }
    // The merge editor's `mergeEditorResultUri` context key holds the URI string.
    void vscode.commands.executeCommand(
      "setContext",
      "intellijGit.mergeResults",
      [...this._mergeSessions.values()].flatMap((session) => [session.result.toString(), session.result.fsPath]),
    );
  }

  private async _loadFileDiff(
    filePath: string,
    staged: boolean,
    requestId?: number,
    error?: string,
  ): Promise<void> {
    let diff = "";
    try {
      diff = await this._gitService.getWorkingDiff(filePath, staged);
    } catch (e: any) {
      error = error ?? e?.message ?? String(e);
    }
    this._postMessage({
      type: "file-diff-loaded", filePath, staged, requestId, diff, error,
    });
  }

  private async _loadStatus(): Promise<void> {
    try {
      const { staged, unstaged } = await this._gitService.getStatus();
      if (!this._isCurrentContext()) return;
      this._postMessage({ type: "staged-files-updated", staged, unstaged });
      // Sync changelists with current files
      const allFiles = [
        ...new Set([...staged.map((f) => f.path), ...unstaged.map((f) => f.path)]),
      ];
      this._updateBadge(allFiles.length);
      this._getChangelistManager().pruneFiles(allFiles);
      this._getChangelistManager().assignUntracked(allFiles);
      this._postMessage({
        type: "changelists-loaded",
        changelists: this._getChangelistManager().getAll(),
      });
    } catch (e: any) {
      this._postMessage({ type: "commit-status-error", message: e.message });
    }
  }

  private _updateBadge(count: number): void {
    if (!this._view) return;
    this._view.badge =
      count > 0
        ? {
            value: count,
            tooltip:
              count === 1 ? "1 changed file" : `${count} changed files`,
          }
        : undefined;
  }

  private _postMessage(msg: ExtensionToWebviewMessage): void {
    if (!this._isCurrentContext()) {
      // The panel switched repositories while this commit ran. The shared
      // message box may still hold the committed draft, so report the result
      // tagged with its generation and let the webview clear only that draft.
      const context = this._gitServiceContext.getStore();
      if (msg.type === "commit-success" && !msg.preserveDraft && context && context.view === this._view) {
        this._view?.webview.postMessage({ ...msg, generation: context.generation });
      }
      return;
    }
    this._view?.webview.postMessage(msg);
  }

  private async _postOperationState(): Promise<void> {
    const opState = this._gitService.getOperationState();
    this._postMessage({ type: "operation-state", state: opState });
  }

  private async _refreshState(
    includeShelves: boolean = false,
    includeStashes: boolean = false,
  ): Promise<void> {
    await this._loadStatus();
    try {
      await this._postOperationState();
    } catch (e: any) {
      this._postMessage({ type: "error", message: `Unable to refresh operation state: ${e?.message ?? e}` });
    }
    if (includeShelves) {
      try {
        this._postMessage({
          type: "shelves-loaded",
          shelves: this._getShelfManager().getEntries(),
        });
      } catch (e: any) {
        this._postMessage({ type: "error", message: `Unable to refresh shelves: ${e?.message ?? e}` });
      }
    }
    if (includeStashes) {
      try {
        const entries = await this._gitService.stashList();
        this._postMessage({ type: "stash-list-loaded", entries });
      } catch (e: any) {
        this._postMessage({ type: "error", message: `Unable to refresh stashes: ${e?.message ?? e}` });
      }
    }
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
