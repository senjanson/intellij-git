import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import { AsyncLocalStorage } from "async_hooks";
import { GitService } from "../git/GitService";
import { ShelfManager } from "../git/ShelfManager";
import { ChangelistManager } from "../git/ChangelistManager";
import { GitFileContentProvider } from "./GitFileContentProvider";
import { getNonce } from "../utils/nonce";
import { WebviewToExtensionMessage, ExtensionToWebviewMessage } from "../types";

export class CommitPanelProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "intellijGit.commitPanel";
  private _view?: vscode.WebviewView;
  private _shelfManager?: ShelfManager;
  private _changelistManager?: ChangelistManager;
  private _managerWorkspaceRoot?: string;
  private readonly _gitServiceContext = new AsyncLocalStorage<GitService>();
  private readonly _fallbackGitService: GitService;
  private readonly _resolveGitService: () => GitService;
  // Serializes git-mutating operations so parallel messages never race on
  // `.git/index.lock`. Each enqueued task runs strictly after the previous.
  private _gitOpChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly _extensionUri: vscode.Uri,
    gitService: GitService,
    resolveGitService?: () => GitService,
  ) {
    this._fallbackGitService = gitService;
    this._resolveGitService = resolveGitService ?? (() => gitService);
  }

  private get _gitService(): GitService {
    return this._gitServiceContext.getStore() ?? this._fallbackGitService;
  }

  private async _runWithResolvedGitService<T>(
    task: () => Promise<T>,
  ): Promise<T> {
    if (this._gitServiceContext.getStore()) {
      return task();
    }
    const gitService = this._resolveGitService();
    return this._gitServiceContext.run(gitService, task);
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
  }

  async refresh(): Promise<void> {
    await this._runWithResolvedGitService(async () => {
      this._ensureManagersForCurrentRoot();
      await this._enqueueGitOp(() => this._refreshState(true, true));
    });
  }

  private async _handleMessage(msg: WebviewToExtensionMessage): Promise<void> {
    await this._runWithResolvedGitService(() =>
      this._handleMessageForService(msg),
    );
  }

  private async _handleMessageForService(
    msg: WebviewToExtensionMessage,
  ): Promise<void> {
    this._ensureManagersForCurrentRoot();
    switch (msg.type) {
      case "webview-ready":
      case "fetch-status":
        await this._loadStatus();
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
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.stageFile(msg.path);
          } finally {
            await this._refreshState();
          }
        });
        break;

      case "unstage-file":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.unstageFile(msg.path);
          } finally {
            await this._refreshState();
          }
        });
        break;

      case "stage-files":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.stageFiles(msg.paths);
          } finally {
            await this._refreshState();
          }
        });
        break;

      case "unstage-files":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.unstageFiles(msg.paths);
          } finally {
            await this._refreshState();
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

      case "revert-file": {
        const confirm = await vscode.window.showWarningMessage(
          `Revert changes to ${msg.path}? This cannot be undone.`,
          { modal: true },
          "Revert",
        );
        if (confirm === "Revert") {
          await this._enqueueGitOp(async () => {
            await this._gitService.revertFile(msg.path);
            await this._refreshState();
          });
        }
        break;
      }

      case "commit":
        if (!msg.message.trim()) {
          vscode.window.showErrorMessage("Commit message cannot be empty");
          return;
        }
        await this._enqueueGitOp(async () => {
          try {
            const hash = await this._gitService.commit(msg.message, msg.amend);
            this._postMessage({ type: "commit-success", hash });
            await this._refreshState();
            vscode.window.showInformationMessage(`Committed: ${hash}`);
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
            const hash = await this._gitService.commit(
              msg.message,
              msg.amend,
              true,
            );
            this._postMessage({ type: "commit-success", hash });
            await this._refreshState();
            vscode.window.showInformationMessage(
              `Committed (no-verify): ${hash}`,
            );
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
            const hash = await this._gitService.commitSigned(
              msg.message,
              msg.amend,
              msg.noVerify,
            );
            this._postMessage({ type: "commit-success", hash });
            await this._refreshState();
            vscode.window.showInformationMessage(
              `Committed (GPG signed): ${hash}`,
            );
          } catch (e: any) {
            this._postMessage({ type: "commit-error", error: e.message });
            vscode.window.showErrorMessage(`Signed commit failed: ${e.message}`);
          }
        });
        break;

      case "commit-and-push":
        if (!msg.message.trim()) {
          vscode.window.showErrorMessage("Commit message cannot be empty");
          return;
        }
        await this._enqueueGitOp(async () => {
          let hash: string;
          try {
            hash = await this._gitService.commit(msg.message, msg.amend);
          } catch (e: any) {
            this._postMessage({ type: "commit-error", error: e.message });
            vscode.window.showErrorMessage(`Commit failed: ${e.message}`);
            return;
          }

          this._postMessage({ type: "commit-success", hash });
          try {
            await this._refreshState();
          } catch (e: any) {
            this._postMessage({
              type: "error",
              message: `Commit ${hash} succeeded, but refreshing status failed: ${e?.message ?? e}`,
            });
          }
          try {
            await this._gitService.push();
            vscode.window.showInformationMessage(`Committed and pushed: ${hash}`);
          } catch (e: any) {
            const error = `Commit ${hash} succeeded, but push failed: ${e.message}`;
            this._postMessage({ type: "error", message: error });
            vscode.window.showErrorMessage(error);
          }
        });
        break;

      case "commit-and-push-no-verify":
        if (!msg.message.trim()) {
          vscode.window.showErrorMessage("Commit message cannot be empty");
          return;
        }
        await this._enqueueGitOp(async () => {
          let hash: string;
          try {
            hash = await this._gitService.commit(
              msg.message,
              msg.amend,
              true,
            );
          } catch (e: any) {
            this._postMessage({ type: "commit-error", error: e.message });
            vscode.window.showErrorMessage(`Commit failed: ${e.message}`);
            return;
          }

          this._postMessage({ type: "commit-success", hash });
          try {
            await this._refreshState();
          } catch (e: any) {
            this._postMessage({
              type: "error",
              message: `Commit ${hash} succeeded, but refreshing status failed: ${e?.message ?? e}`,
            });
          }
          try {
            await this._gitService.push();
            vscode.window.showInformationMessage(
              `Committed and pushed (no-verify): ${hash}`,
            );
          } catch (e: any) {
            const error = `Commit ${hash} succeeded, but push failed: ${e.message}`;
            this._postMessage({ type: "error", message: error });
            vscode.window.showErrorMessage(error);
          }
        });
        break;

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
        );
        break;
      }

      case "fetch-shelves":
        this._postMessage({
          type: "shelves-loaded",
          shelves: this._getShelfManager().getEntries(),
        });
        break;

      case "shelve-files":
        await this._enqueueGitOp(async () => {
          try {
            await this._getShelfManager().shelveFiles(msg.filePaths, msg.name);
            await this._refreshState(true);
            vscode.window.showInformationMessage(
              `Shelved ${msg.filePaths.length} file(s)`,
            );
          } catch (e: any) {
            vscode.window.showErrorMessage(`Shelve failed: ${e.message}`);
          }
        });
        break;

      case "unshelve":
        await this._enqueueGitOp(async () => {
          try {
            await this._getShelfManager().unshelve(msg.id, true);
            await this._refreshState(true);
            vscode.window.showInformationMessage("Unshelved successfully");
          } catch (e: any) {
            vscode.window.showErrorMessage(`Unshelve failed: ${e.message}`);
          }
        });
        break;

      case "apply-shelf":
        await this._enqueueGitOp(async () => {
          try {
            await this._getShelfManager().unshelve(msg.id, false);
            await this._refreshState(true);
            vscode.window.showInformationMessage("Shelf applied (kept)");
          } catch (e: any) {
            vscode.window.showErrorMessage(`Apply shelf failed: ${e.message}`);
          }
        });
        break;

      case "delete-shelf":
        try {
          this._getShelfManager().deleteEntry(msg.id);
          await this._refreshState(true);
        } catch (e: any) {
          vscode.window.showErrorMessage(`Delete shelf failed: ${e.message}`);
        }
        break;

      case "rename-shelf":
        try {
          this._getShelfManager().renameEntry(msg.id, msg.name);
          await this._refreshState(true);
        } catch (e: any) {
          vscode.window.showErrorMessage(`Rename shelf failed: ${e.message}`);
        }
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
        try {
          const entries = await this._gitService.stashList();
          this._postMessage({ type: "stash-list-loaded", entries });
        } catch {
          this._postMessage({ type: "stash-list-loaded", entries: [] });
        }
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
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.stashPop(msg.index);
            vscode.window.showInformationMessage("Stash popped");
            await this._refreshState(false, true);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Stash pop failed: ${e.message}`);
          }
        });
        break;

      case "stash-apply":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.stashApply(msg.index);
            vscode.window.showInformationMessage("Stash applied");
            await this._refreshState(false, true);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Stash apply failed: ${e.message}`);
          }
        });
        break;

      case "stash-drop":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.stashDrop(msg.index);
            vscode.window.showInformationMessage("Stash dropped");
            await this._refreshState(false, true);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Stash drop failed: ${e.message}`);
          }
        });
        break;

      case "stash-clear": {
        const confirmClear = await vscode.window.showWarningMessage(
          "Clear all stash entries? This cannot be undone.",
          { modal: true },
          "Clear All",
        );
        if (confirmClear === "Clear All") {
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
        await this._postOperationState();
        break;
      }

      // ── Conflict resolution (in commit panel) ──

      case "accept-theirs":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.acceptTheirs(msg.path);
            vscode.window.showInformationMessage(
              `Accepted theirs for '${msg.path}'`,
            );
            await this._refreshState();
          } catch (e: any) {
            vscode.window.showErrorMessage(`Accept theirs failed: ${e.message}`);
          }
        });
        break;

      case "accept-yours":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.acceptYours(msg.path);
            vscode.window.showInformationMessage(
              `Accepted yours for '${msg.path}'`,
            );
            await this._refreshState();
          } catch (e: any) {
            vscode.window.showErrorMessage(`Accept yours failed: ${e.message}`);
          }
        });
        break;

      // ── Continuations (merge/rebase/cherry-pick) ──

      case "cherry-pick-continue":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.cherryPickContinue();
            vscode.window.showInformationMessage("Cherry-pick continued");
            await this._refreshState();
          } catch (e: any) {
            vscode.window.showErrorMessage(
              `Cherry-pick continue failed: ${e.message}`,
            );
          }
        });
        break;

      case "cherry-pick-abort":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.cherryPickAbort();
            vscode.window.showInformationMessage("Cherry-pick aborted");
            await this._refreshState();
          } catch (e: any) {
            vscode.window.showErrorMessage(
              `Cherry-pick abort failed: ${e.message}`,
            );
          }
        });
        break;

      case "rebase-continue":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.rebaseContinue();
            vscode.window.showInformationMessage("Rebase continued");
            await this._refreshState();
          } catch (e: any) {
            vscode.window.showErrorMessage(
              `Rebase continue failed: ${e.message}`,
            );
          }
        });
        break;

      case "rebase-abort":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.rebaseAbort();
            vscode.window.showInformationMessage("Rebase aborted");
            await this._refreshState();
          } catch (e: any) {
            vscode.window.showErrorMessage(`Rebase abort failed: ${e.message}`);
          }
        });
        break;

      case "rebase-skip":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.rebaseSkip();
            vscode.window.showInformationMessage("Rebase step skipped");
            await this._refreshState();
          } catch (e: any) {
            vscode.window.showErrorMessage(`Rebase skip failed: ${e.message}`);
          }
        });
        break;

      case "complete-merge":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.completeMerge();
            vscode.window.showInformationMessage("Merge commit created");
            await this._refreshState();
          } catch (e: any) {
            vscode.window.showErrorMessage(`Complete merge failed: ${e.message}`);
          }
        });
        break;

      case "merge-abort":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.mergeAbort();
            vscode.window.showInformationMessage("Merge aborted");
            await this._refreshState();
          } catch (e: any) {
            vscode.window.showErrorMessage(`Merge abort failed: ${e.message}`);
          }
        });
        break;

      case "revert-abort":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.revertAbort();
            vscode.window.showInformationMessage("Revert aborted");
            await this._refreshState();
          } catch (e: any) {
            vscode.window.showErrorMessage(`Revert abort failed: ${e.message}`);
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

      // ── Open exclude file ──

      case "get-file-diff": {
        try {
          const diff = await this._gitService.getWorkingDiff(
            msg.path,
            msg.staged,
          );
          this._postMessage({
            type: "file-diff-loaded",
            filePath: msg.path,
            diff,
            staged: msg.staged,
          });
        } catch (e: any) {
          this._postMessage({
            type: "file-diff-loaded",
            filePath: msg.path,
            diff: "",
            staged: msg.staged,
          });
        }
        break;
      }

      case "stage-hunk":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.stageHunk(msg.patch);
            await this._refreshState();
            const diff = await this._gitService.getWorkingDiff(msg.path, false);
            this._postMessage({
              type: "file-diff-loaded",
              filePath: msg.path,
              diff,
              staged: false,
            });
          } catch (e: any) {
            vscode.window.showErrorMessage(`Stage hunk failed: ${e.message}`);
          }
        });
        break;

      case "unstage-hunk":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.unstageHunk(msg.patch);
            await this._refreshState();
            const diff = await this._gitService.getWorkingDiff(msg.path, true);
            this._postMessage({
              type: "file-diff-loaded",
              filePath: msg.path,
              diff,
              staged: true,
            });
          } catch (e: any) {
            vscode.window.showErrorMessage(`Unstage hunk failed: ${e.message}`);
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

      // ── Line-level staging ──

      case "stage-lines":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.stageLines(
              msg.filePath,
              msg.lineRefs,
              false,
            );
            await this._refreshState();
            const diff = await this._gitService.getWorkingDiff(
              msg.filePath,
              false,
            );
            this._postMessage({
              type: "file-diff-loaded",
              filePath: msg.filePath,
              diff,
              staged: false,
            });
          } catch (e: any) {
            vscode.window.showErrorMessage(`Stage lines failed: ${e.message}`);
          }
        });
        break;

      case "unstage-lines":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.stageLines(
              msg.filePath,
              msg.lineRefs,
              true,
            );
            await this._refreshState();
            const diff = await this._gitService.getWorkingDiff(
              msg.filePath,
              true,
            );
            this._postMessage({
              type: "file-diff-loaded",
              filePath: msg.filePath,
              diff,
              staged: true,
            });
          } catch (e: any) {
            vscode.window.showErrorMessage(`Unstage lines failed: ${e.message}`);
          }
        });
        break;

      case "fetch-recent-commits": {
        try {
          const { commits } = await this._gitService.getLog({
            maxCount: 20,
          });
          this._postMessage({
            type: "recent-commits-loaded",
            commits: commits.map((c) => ({
              hash: c.hash,
              subject: c.subject,
              date: c.authorDate,
            })),
          });
        } catch {
          this._postMessage({ type: "recent-commits-loaded", commits: [] });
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

      case "fetch-ignored-files": {
        const files = await this._gitService.getIgnoredFiles();
        this._postMessage({ type: "ignored-files-loaded", files });
        break;
      }

      case "rollback-changes-dialog":
        await this._showRollbackDialog(msg.paths);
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

      case "delete-file": {
        const confirm = await vscode.window.showWarningMessage(
          `Delete ${msg.path}? This cannot be undone.`,
          { modal: true },
          "Delete",
        );
        if (confirm !== "Delete") break;
        await this._enqueueGitOp(async () => {
          const absPath = path.join(this._gitService.workspaceRoot, msg.path);
          try {
            // If the file is tracked, git rm (removes from index + disk).
            // Otherwise just delete from disk.
            const tracked = (
              await this._gitService
                .gitAllowNonZero(["ls-files", "--", msg.path])
                .catch(() => "")
            ).trim();
            if (tracked) {
              await this._gitService.git(["rm", "-f", "--", msg.path]);
            } else if (fs.existsSync(absPath)) {
              fs.rmSync(absPath, { recursive: true, force: true });
            }
            await this._refreshState();
          } catch (e: any) {
            vscode.window.showErrorMessage(`Delete failed: ${e?.message ?? e}`);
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
              msg.path,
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

      case "rollback-file-dialog": {
        const confirm = await vscode.window.showWarningMessage(
          `Rollback ${msg.path}? This cannot be undone.`,
          { modal: true },
          "Rollback",
        );
        if (confirm !== "Rollback") break;
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.revertFile(msg.path);
            await this._refreshState();
          } catch (e: any) {
            vscode.window.showErrorMessage(
              `Rollback failed: ${e?.message ?? e}`,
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
            await this._refreshState(true);
            vscode.window.showInformationMessage(
              `Shelved ${msg.filePaths.length} file(s)`,
            );
          } catch (e: any) {
            vscode.window.showErrorMessage(`Shelve failed: ${e?.message ?? e}`);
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
        try {
          this._getShelfManager().renameEntry(msg.id, name.trim());
          await this._refreshState(true);
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Rename shelf failed: ${e?.message ?? e}`,
          );
        }
        break;
      }

      case "delete-shelf-dialog": {
        const confirm = await vscode.window.showWarningMessage(
          "Delete this shelf entry? This cannot be undone.",
          { modal: true },
          "Delete",
        );
        if (confirm !== "Delete") break;
        try {
          this._getShelfManager().deleteEntry(msg.id);
          await this._refreshState(true);
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Delete shelf failed: ${e?.message ?? e}`,
          );
        }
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
              msg.path,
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

  private async _showRollbackDialog(paths?: readonly string[]): Promise<void> {
    const { staged, unstaged } = await this._gitService.getStatus();
    // Deduplicate by path (a file can appear in both staged+unstaged), prefer
    // the staged status for display since it's the "more advanced" state.
    const byPath = new Map<
      string,
      { path: string; status: string; staged: boolean }
    >();
    for (const f of unstaged) {
      byPath.set(f.path, { path: f.path, status: f.status, staged: false });
    }
    for (const f of staged) {
      byPath.set(f.path, { path: f.path, status: f.status, staged: true });
    }
    const requestedPaths = paths === undefined ? null : new Set(paths);
    const allFiles = Array.from(byPath.values()).filter(
      (file) => requestedPaths === null || requestedPaths.has(file.path),
    );
    if (allFiles.length === 0) {
      vscode.window.showInformationMessage(
        requestedPaths === null
          ? "Nothing to rollback."
          : "The selected changes are no longer available to rollback.",
      );
      return;
    }

    const statusLabel = (s: string): string => {
      switch (s) {
        case "modified":
          return "M";
        case "added":
          return "A";
        case "deleted":
          return "D";
        case "renamed":
          return "R";
        case "copied":
          return "C";
        case "untracked":
          return "?";
        case "conflicted":
          return "!";
        default:
          return s.charAt(0).toUpperCase();
      }
    };

    type FilePick = vscode.QuickPickItem & { filePath: string; status: string };
    const items: FilePick[] = allFiles.map((f) => {
      const slash = f.path.lastIndexOf("/");
      const name = slash >= 0 ? f.path.substring(slash + 1) : f.path;
      const dir = slash >= 0 ? f.path.substring(0, slash) : "";
      return {
        label: `$(git-commit) ${statusLabel(f.status)}  ${name}`,
        description: dir,
        filePath: f.path,
        status: f.status,
        picked: true,
      };
    });

    const title =
      allFiles.length === 1
        ? "Rollback Changes — 1 file"
        : `Rollback Changes — ${allFiles.length} files`;

    const picked = await vscode.window.showQuickPick(items, {
      title,
      placeHolder: "Select files to rollback (Space to toggle, Enter to confirm)",
      canPickMany: true,
      ignoreFocusOut: true,
      matchOnDescription: true,
    });

    if (!picked || picked.length === 0) return;

    // If any "added" (newly staged) file is selected, ask whether to also
    // delete local copies — matches IntelliJ's "Delete local copies of added
    // files" checkbox.
    const hasAdded = picked.some((p) => p.status === "added");
    let deleteAddedLocal = false;
    if (hasAdded) {
      const choice = await vscode.window.showQuickPick(
        [
          {
            label: "Keep local copies",
            description:
              "Unstage added files but leave them on disk as untracked",
            value: false,
          },
          {
            label: "Delete local copies",
            description:
              "Unstage and delete newly added files from disk (destructive)",
            value: true,
          },
        ],
        {
          title: "Added files found",
          placeHolder: "What should happen to newly added files?",
          ignoreFocusOut: true,
        },
      );
      if (!choice) return;
      deleteAddedLocal = choice.value;
    }

    const confirm = await vscode.window.showWarningMessage(
      `Rollback ${picked.length} file(s)? This cannot be undone.`,
      { modal: true },
      "Rollback",
    );
    if (confirm !== "Rollback") return;

    const failures: Array<{ path: string; error: string }> = [];
    let succeeded = 0;
    await this._enqueueGitOp(async () => {
      for (const p of picked) {
        try {
          if (p.status === "added" && !deleteAddedLocal) {
            // Only unstage, leave on disk as untracked.
            await this._gitService.unstageFile(p.filePath);
          } else {
            await this._gitService.revertFile(p.filePath);
          }
          succeeded += 1;
        } catch (e: any) {
          failures.push({
            path: p.filePath,
            error: e?.message ?? String(e),
          });
        }
      }
      await this._refreshState();
    });

    if (failures.length === 0) {
      vscode.window.showInformationMessage(`Rolled back ${succeeded} file(s)`);
      return;
    }

    const failedPaths = failures.map((failure) => failure.path).join(", ");
    const firstError = failures[0].error;
    if (succeeded === 0) {
      vscode.window.showErrorMessage(
        `Rollback failed for all ${picked.length} file(s): ${failedPaths}. ${firstError}`,
      );
      return;
    }

    vscode.window.showWarningMessage(
      `Rolled back ${succeeded} of ${picked.length} file(s). Failed: ${failedPaths}. ${firstError}`,
    );
  }

  private async _loadStatus(): Promise<void> {
    try {
      const { staged, unstaged } = await this._gitService.getStatus();
      this._postMessage({ type: "staged-files-updated", staged, unstaged });
      this._updateBadge(staged.length + unstaged.length);
      // Sync changelists with current files
      const allFiles = [
        ...staged.map((f) => f.path),
        ...unstaged.map((f) => f.path),
      ];
      this._getChangelistManager().pruneFiles(allFiles);
      this._getChangelistManager().assignUntracked(allFiles);
      this._postMessage({
        type: "changelists-loaded",
        changelists: this._getChangelistManager().getAll(),
      });
    } catch (e: any) {
      this._postMessage({ type: "error", message: e.message });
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
    await this._postOperationState();
    if (includeShelves) {
      this._postMessage({
        type: "shelves-loaded",
        shelves: this._getShelfManager().getEntries(),
      });
    }
    if (includeStashes) {
      const entries = await this._gitService.stashList();
      this._postMessage({ type: "stash-list-loaded", entries });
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
