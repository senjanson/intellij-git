import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { GitService } from "./git/GitService";
import {
  GitServiceManager,
  createGitServiceProxy,
  resolveFixedGitService,
} from "./git/GitServiceManager";
import { GitLogPanelProvider } from "./providers/GitLogPanelProvider";
import { BranchesPopup } from "./providers/BranchesPopup";
import { initBranchFavorites } from "./git/BranchFavorites";
import { CommitPanelProvider } from "./providers/CommitPanelProvider";
import { BlameDecorationProvider } from "./providers/BlameDecorationProvider";
import { GitFileContentProvider } from "./providers/GitFileContentProvider";
import { reportSequencerResult, setConflictsDialogOpener } from "./providers/sequencerNotifications";
import { ConflictsDialogPanel, MergeCompareContentProvider, showMergeWindowForFile } from "./providers/MergeConflictsPanels";
import { ShelfManager } from "./git/ShelfManager";
import { resolveGitCommonDir, resolveGitDir } from "./git/GitPaths";
import {
  annotateRevision,
  compareWithBranch,
  compareWithRevision,
  compareWithSameVersion,
  copyRevisionNumber,
  fileHistoryTarget,
  pickAnnotationColors,
  pickAnnotationNames,
  FileTarget,
  showDiffFromAnnotation,
} from "./editorCommands";
import {
  CANNOT_UPDATE,
  FETCH_FAILED,
  FETCH_SUCCESSFUL,
  UPDATE_FAILED,
  errorText,
  notifyError,
  notifySuccess,
  notifyUpdated,
} from "./notifications";
import { showVcsOperationsPopup } from "./vcsOperationsPopup";
import type { GitDialogRequest } from "./types";

let gitServiceManager: GitServiceManager;
let gitService: GitService;
let blameProvider: BlameDecorationProvider;

function registerCloneRepositoryCommand(
  context: vscode.ExtensionContext,
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "intellijGit.cloneRepository",
      async () => {
        // DvcsBundle clone.* (Get from Version Control: URL, Directory,
        // "Shallow clone with a history truncated to N commits").
        const url = await vscode.window.showInputBox({
          title: "Clone Repository",
          prompt: "URL:",
          placeHolder: "https://github.com/user/repo.git",
          ignoreFocusOut: true,
          validateInput: (value) =>
            value.trim() ? undefined : "Empty repository URL",
        });
        if (!url) return;

        const activeWorkspaceRoot = vscode.window.activeTextEditor
          ? vscode.workspace.getWorkspaceFolder(
              vscode.window.activeTextEditor.document.uri,
            )?.uri.fsPath
          : undefined;
        const workspaceRoot =
          activeWorkspaceRoot ??
          vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        const defaultDir = workspaceRoot
          ? path.dirname(workspaceRoot)
          : require("os").homedir();
        const repoName =
          url
            .trim()
            .replace(/[\\/]+$/, "")
            .replace(/\.git$/, "")
            .split(/[/:]/)
            .pop() || "repo";
        const directoryInput = await vscode.window.showInputBox({
          title: "Clone Repository",
          prompt: "Directory:",
          value: path.join(defaultDir, repoName),
          ignoreFocusOut: true,
          validateInput: (value) => {
            const target = value.trim();
            if (!target || !path.isAbsolute(target)) return "Invalid directory path";
            try {
              if (!fs.existsSync(target)) return undefined;
              if (!fs.statSync(target).isDirectory()) return "Destination is not a directory";
              if (fs.readdirSync(target).length > 0) return "The directory already exists and it is not empty";
            } catch {
              return "Invalid directory path";
            }
            return undefined;
          },
        });
        if (!directoryInput) return;
        const directory = directoryInput.trim();

        const depthInput = await vscode.window.showInputBox({
          title: "Clone Repository",
          prompt: "Shallow clone with a history truncated to … commits (leave empty to clone the full history)",
          placeHolder: "commits",
          ignoreFocusOut: true,
          validateInput: (value) =>
            !value.trim() || /^[1-9]\d*$/.test(value.trim()) ? undefined : "Enter a positive number of commits",
        });
        if (depthInput === undefined) return;
        const depth = depthInput.trim() ? parseInt(depthInput.trim(), 10) : undefined;

        try {
          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: "Cloning repository…",
            },
            async () => {
              const parent = path.dirname(directory);
              fs.mkdirSync(parent, { recursive: true });
              const cloneService = new GitService(parent);
              await cloneService.cloneWithDepth(url.trim(), directory, depth);
            },
          );
          const openChoice = await vscode.window.showInformationMessage(
            `Cloned to ${directory}`,
            "Open",
            "Open in New Window",
          );
          if (openChoice === "Open" || openChoice === "Open in New Window") {
            await vscode.commands.executeCommand(
              "vscode.openFolder",
              vscode.Uri.file(directory),
              openChoice === "Open in New Window",
            );
          }
        } catch (e: any) {
          vscode.window.showErrorMessage(`Clone failed: ${e.message}`);
        }
      },
    ),
  );
}

export async function runCommitAndPushCommand(
  commandGitService: GitService,
  refreshAfterCommit: () => void | Promise<void>,
  /** IntelliJ shows the Push dialog after "Commit and Push…". */
  openPushDialog?: () => Promise<void>,
): Promise<void> {
  let initialValue = "";
  try {
    initialValue = await commandGitService.getCommitMessageTemplate();
  } catch {
    // A missing or invalid commit template should not prevent committing.
  }

  const message = await vscode.window.showInputBox({
    title: "Commit and Push",
    prompt: "Enter commit message",
    value: initialValue,
    ignoreFocusOut: true,
    validateInput: (value) =>
      value.trim() ? undefined : "Commit message cannot be empty",
  });
  if (!message) {
    return;
  }

  let hash: string;
  try {
    hash = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Committing...",
      },
      () => commandGitService.commit(message),
    );
  } catch (e: any) {
    vscode.window.showErrorMessage(`Commit failed: ${e?.message ?? e}`);
    return;
  }

  // The local repository has changed even if the following push fails.
  try {
    await refreshAfterCommit();
  } catch (e) {
    console.error("[IntelliJ Git] Refresh after commit failed:", e);
  }

  if (openPushDialog) {
    await openPushDialog();
    return;
  }

  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Pushing...",
      },
      () => commandGitService.push(),
    );
  } catch (e: any) {
    const shortHash = hash.slice(0, 8);
    vscode.window.showWarningMessage(
      `Commit ${shortHash} succeeded locally, but push failed: ${e?.message ?? e}`,
    );
    return;
  }

  vscode.window.showInformationMessage("Commit and push complete");
}

export function activate(context: vscode.ExtensionContext): void {
  // Clone is useful from an empty VS Code window, where no GitService-backed
  // views can be initialized yet. Register it before the workspace guard.
  registerCloneRepositoryCommand(context);

  if (!vscode.workspace.workspaceFolders?.length) {
    return;
  }

  gitServiceManager = new GitServiceManager();
  gitServiceManager.setPreferredWorkspaceRootForUri(
    vscode.window.activeTextEditor?.document.uri,
  );
  gitService = createGitServiceProxy(gitServiceManager);
  blameProvider = new BlameDecorationProvider(gitServiceManager);
  void vscode.commands.executeCommand("setContext", "intellijGitFocus", false);

  const getShelfManager = (): ShelfManager => {
    const service = gitServiceManager.getGitService();
    return new ShelfManager(service, service.workspaceRoot);
  };

  const getRelativePathForUri = (uri: vscode.Uri): string => {
    if (uri.scheme !== "file") {
      throw new Error("Select a file in the working tree to view its history.");
    }
    const service = gitServiceManager.getGitService(uri);
    gitServiceManager.setPreferredWorkspaceRootForUri(uri);
    return path.relative(service.workspaceRoot, uri.fsPath).split(path.sep).join("/");
  };

  const isUri = (value: unknown): value is vscode.Uri =>
    !!value && typeof value === "object" &&
    typeof (value as vscode.Uri).scheme === "string" && typeof (value as vscode.Uri).fsPath === "string";

  /** File a Git.FileActions command acts on: the context menu's resource, else the active editor. */
  const resolveFileTarget = (arg?: unknown): FileTarget | undefined => {
    const editor = vscode.window.activeTextEditor;
    const uri = isUri(arg) ? arg : editor?.document.uri;
    if (!uri) return undefined;
    if (uri.scheme !== "file") {
      vscode.window.showErrorMessage("Select a file in the working tree.");
      return undefined;
    }
    const relativePath = getRelativePathForUri(uri);
    const line = editor && editor.document.uri.toString() === uri.toString()
      ? editor.selection.active.line
      : undefined;
    return { service: gitServiceManager.getGitService(uri), uri, relativePath, line };
  };

  /** Editor a toggle applies to: the clicked line number's / context menu's document, else the active one. */
  const resolveEditor = (arg?: unknown): vscode.TextEditor | undefined => {
    const target = isUri(arg) ? arg : isUri((arg as { uri?: unknown } | undefined)?.uri)
      ? (arg as { uri: vscode.Uri }).uri
      : undefined;
    const active = vscode.window.activeTextEditor;
    if (!target) return active;
    if (active && active.document.uri.toString() === target.toString()) return active;
    return vscode.window.visibleTextEditors.find((editor) => editor.document.uri.toString() === target.toString());
  };

  // Commands that only apply while a merge, rebase, cherry-pick or revert is
  // in progress (GitRepositoryStateActionGroup) are shown by this context.
  let repoStateGeneration = 0;
  const updateRepoStateContext = async (): Promise<void> => {
    const generation = ++repoStateGeneration;
    let state = "none";
    let conflicts = false;
    try {
      const service = gitServiceManager.getGitService();
      state = service.getOperationState().type;
      if (state !== "none") conflicts = (await service.getConflictFiles()).length > 0;
    } catch {
      // No repository (yet): nothing in progress.
    }
    if (generation !== repoStateGeneration) return;
    void vscode.commands.executeCommand("setContext", "intellijGit.repoState", state);
    void vscode.commands.executeCommand("setContext", "intellijGit.hasConflicts", conflicts);
  };
  void updateRepoStateContext();

  // Register content provider for viewing files at revisions
  const contentProvider = new GitFileContentProvider(gitServiceManager);
  context.subscriptions.push(contentProvider);
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(
      GitFileContentProvider.scheme,
      contentProvider,
    ),
  );

  const mergeCompareContentProvider = new MergeCompareContentProvider();
  context.subscriptions.push(
    mergeCompareContentProvider,
    vscode.workspace.registerTextDocumentContentProvider(MergeCompareContentProvider.scheme, mergeCompareContentProvider),
  );

  // Register Git Log panel (bottom panel)
  const gitLogProvider = new GitLogPanelProvider(
    context.extensionUri,
    gitService,
    () => gitServiceManager.getActiveGitService(),
  );
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      GitLogPanelProvider.viewType,
      gitLogProvider,
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
  );

  // Git branch widget (status bar) and the Git Branches popup.
  initBranchFavorites(context.workspaceState);
  const branchesPopup = new BranchesPopup(
    {
      getGitService: () => gitServiceManager.getGitService(),
      runBranchAction: (message, service) => gitLogProvider.runBranchAction(message, service),
    },
    context.workspaceState,
  );
  context.subscriptions.push(branchesPopup);
  void branchesPopup.refreshStatus();

  // Register Commit panel (sidebar)
  const commitPanelProvider = new CommitPanelProvider(
    context.extensionUri,
    gitService,
    () => gitServiceManager.getActiveGitService(),
  );
  const openPushDialog = async (service: GitService): Promise<void> => {
    await vscode.commands.executeCommand("intellijGit.gitLog.focus");
    await gitLogProvider.openPushDialog(service);
  };
  const openGitDialog = async (dialog: GitDialogRequest, service: GitService): Promise<void> => {
    await vscode.commands.executeCommand("intellijGit.gitLog.focus");
    await gitLogProvider.openGitDialog(dialog, service);
  };
  commitPanelProvider.setPushDialogOpener(openPushDialog);
  commitPanelProvider.setMergeHandlers({
    showConflicts: (service, files) => openConflicts(service, { files }),
    showMergeWindow: (service, filePath) => showMergeWindowForFile(context, service, filePath),
  });
  setConflictsDialogOpener((service, operation) =>
    openConflicts(service, operation && operation !== "Unstash" ? { finishOperation: () => finishConflictingOperation(service) } : {}));
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      CommitPanelProvider.viewType,
      commitPanelProvider,
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
  );

  // A workspace can close while a command or watcher is waiting. Handle
  // refresh failures here because several event listeners cannot await them.
  const refreshGitLog = async (): Promise<void> => {
    void branchesPopup.refreshStatus();
    try { await gitLogProvider.refresh(); }
    catch (error) { console.warn("[IntelliJ Git] Log refresh failed:", error); }
  };
  /** AbstractVcsHelper.showMergeDialog: the Conflicts dialog in the editor area. */
  const openConflicts = (service: GitService, options: { files?: string[]; finishOperation?: () => Promise<void> }): Promise<void> =>
    ConflictsDialogPanel.show(context, service, {
      ...options,
      onDidChange: () => {
        void refreshCommitPanel();
        void refreshGitLog();
      },
    });
  /** GitConflictResolver.proceedAfterAllMerged after "Accept and Finish", in the dialog's repository. */
  const finishConflictingOperation = async (service: GitService): Promise<void> => {
    service = resolveFixedGitService(service);
    const state = service.getOperationState().type;
    if (state === "merge") {
      try {
        await service.completeMerge();
      } catch (e) {
        void notifyError("Merge commit failed", errorText(e));
      }
      void refreshCommitPanel();
      void refreshGitLog();
    } else if (state === "rebase") {
      await continueRebase(service);
    } else if (state === "cherry-pick") {
      await continueCherryPick(service);
    } else if (state === "revert") {
      try {
        await service.revertContinue();
        await reportSequencerResult(service, "Revert");
      } catch (e) {
        await reportSequencerResult(service, "Revert", e);
      }
      void refreshCommitPanel();
      void refreshGitLog();
    }
  };
  const continueRebase = async (service: GitService): Promise<void> => {
    try {
      await service.rebaseContinue();
      await reportSequencerResult(service, "Rebase");
    } catch (e: any) {
      await reportSequencerResult(service, "Rebase", e);
    } finally {
      refreshGitLog();
      refreshCommitPanel();
    }
  };
  const continueCherryPick = async (service: GitService): Promise<void> => {
    try {
      await service.cherryPickContinue();
      await reportSequencerResult(service, "Cherry-pick");
    } catch (e: any) {
      await reportSequencerResult(service, "Cherry-pick", e);
    } finally {
      refreshGitLog();
      refreshCommitPanel();
    }
  };
  const refreshCommitPanel = async (): Promise<void> => {
    try { await commitPanelProvider.refresh(); }
    catch (error) { console.warn("[IntelliJ Git] Commit refresh failed:", error); }
  };

  let refsRefreshTimeout: ReturnType<typeof setTimeout> | undefined;
  const debouncedFullRefresh = () => {
    if (refsRefreshTimeout) {
      clearTimeout(refsRefreshTimeout);
    }
    refsRefreshTimeout = setTimeout(() => {
      refsRefreshTimeout = undefined;
      contentProvider.refresh();
      blameProvider.refresh();
      void updateRepoStateContext();
      refreshGitLog();
      refreshCommitPanel();
    }, 300);
  };

  const gitWatchDisposables: Array<{ dispose(): void }> = [];
  const gitFileFilter = (filename: string | null) => {
    if (!filename) {
      return;
    }
    const normalized = filename.replace(/\\/g, "/");
    // Staging changes only the index. `git status` also rewrites it after
    // worktree edits, so a full log reload here would run on every save.
    if (normalized === "index") {
      debouncedStatusRefresh();
      return;
    }
    if (
      normalized === "HEAD" ||
      normalized === "packed-refs" ||
      normalized === "COMMIT_EDITMSG" ||
      normalized === "MERGE_HEAD" ||
      normalized === "REBASE_HEAD" ||
      normalized === "CHERRY_PICK_HEAD" ||
      normalized === "REVERT_HEAD" ||
      normalized.startsWith("refs/") ||
      normalized.startsWith("rebase-merge/") ||
      normalized.startsWith("rebase-apply/")
    ) {
      debouncedFullRefresh();
    }
  };
  const installGitDirWatchers = () => {
    while (gitWatchDisposables.length > 0) {
      gitWatchDisposables.pop()?.dispose();
    }
    for (const workspaceRoot of gitServiceManager.getAllWorkspaceRoots()) {
      let gitDirs: Set<string>;
      try {
        gitDirs = new Set([resolveGitDir(workspaceRoot), resolveGitCommonDir(workspaceRoot)]);
      } catch (error) {
        console.warn(`[IntelliJ Git] Could not watch repository ${workspaceRoot}:`, error);
        continue;
      }
      for (const gitDir of gitDirs) {
        try {
          if (!fs.existsSync(gitDir) || !fs.statSync(gitDir).isDirectory()) continue;
          const gitDirWatcher = fs.watch(
            gitDir,
            { recursive: true },
            (_event, filename) => gitFileFilter(filename),
          );
          gitWatchDisposables.push({ dispose: () => gitDirWatcher.close() });
        } catch {
          try {
            const gitDirWatcher = fs.watch(
              gitDir,
              (_event, filename) => gitFileFilter(filename),
            );
            gitWatchDisposables.push({ dispose: () => gitDirWatcher.close() });
          } catch {
            // fs.watch not available at all — continue without file watching
          }
        }
      }
    }
  };
  installGitDirWatchers();
  context.subscriptions.push({
    dispose: () => {
      while (gitWatchDisposables.length > 0) {
        gitWatchDisposables.pop()?.dispose();
      }
    },
  });
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      installGitDirWatchers();
      refreshGitLog();
      refreshCommitPanel();
    }),
  );

  // Watch working tree changes for commit panel status refresh
  const workingTreeWatcher = vscode.workspace.createFileSystemWatcher("**/*");
  let statusRefreshTimeout: ReturnType<typeof setTimeout> | undefined;
  const debouncedStatusRefresh = () => {
    if (statusRefreshTimeout) {
      clearTimeout(statusRefreshTimeout);
    }
    statusRefreshTimeout = setTimeout(() => {
      statusRefreshTimeout = undefined;
      contentProvider.refresh();
      // Annotations follow the editor buffer; only the conflict state can change here.
      void updateRepoStateContext();
      refreshCommitPanel();
    }, 500);
  };
  workingTreeWatcher.onDidChange(debouncedStatusRefresh);
  workingTreeWatcher.onDidCreate(debouncedStatusRefresh);
  workingTreeWatcher.onDidDelete(debouncedStatusRefresh);
  context.subscriptions.push(workingTreeWatcher);
  context.subscriptions.push({
    dispose: () => {
      if (refsRefreshTimeout) clearTimeout(refsRefreshTimeout);
      if (statusRefreshTimeout) clearTimeout(statusRefreshTimeout);
    },
  });
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      gitServiceManager.setPreferredWorkspaceRootForUri(editor?.document.uri);
      void updateRepoStateContext();
      refreshGitLog();
      refreshCommitPanel();
    }),
  );

  // Pin every command to the repository that was active when the command was
  // invoked. The dynamic proxy then stays on that concrete service across
  // Quick Picks, input boxes, progress callbacks, and other awaits.
  const registerGitCommand = (
    command: string,
    handler: (...args: any[]) => unknown,
  ): vscode.Disposable =>
    vscode.commands.registerCommand(command, (...args: any[]) => {
      const service = gitServiceManager.getGitService();
      return gitServiceManager.runWithGitService(service, () => handler(...args));
    });

  // Register commands
  context.subscriptions.push(
    registerGitCommand("intellijGit.openLog", () => {
      vscode.commands.executeCommand("intellijGit.gitLog.focus");
    }),
    registerGitCommand("intellijGit.showBranches", () => branchesPopup.show()),
    registerGitCommand("intellijGit.refreshLog", () => {
      contentProvider.refresh();
      blameProvider.refresh();
      refreshGitLog();
    }),
    registerGitCommand("intellijGit.commit", () => {
      vscode.commands.executeCommand("intellijGit.commitPanel.focus");
    }),
    registerGitCommand("intellijGit.commitAndPush", () => {
      // Resolve once so switching the active editor while a prompt/progress
      // notification is open cannot move the operation to another repository.
      const commandGitService = gitServiceManager.getGitService();
      return runCommitAndPushCommand(commandGitService, async () => {
        await Promise.all([
          refreshGitLog(),
          refreshCommitPanel(),
        ]);
      }, () => openPushDialog(commandGitService));
    }),
    // ── Annotate with Git Blame (per editor, like IntelliJ's toggle) ──
    registerGitCommand("intellijGit.toggleBlame", async (arg?: unknown) => {
      let editor = resolveEditor(arg);
      if (!editor && isUri(arg)) editor = await vscode.window.showTextDocument(arg);
      await blameProvider.toggle(editor);
    }),
    registerGitCommand("intellijGit.closeAnnotations", (arg?: unknown) => {
      const editor = resolveEditor(arg);
      if (editor) blameProvider.close(editor.document.uri);
    }),
    registerGitCommand("intellijGit.showDiffFromAnnotation", (arg?: unknown) =>
      showDiffFromAnnotation(blameProvider, arg),
    ),
    registerGitCommand("intellijGit.copyRevisionNumber", (arg?: unknown) =>
      copyRevisionNumber(blameProvider, arg),
    ),
    registerGitCommand("intellijGit.annotateRevision", (arg?: unknown) =>
      annotateRevision(blameProvider, arg, false),
    ),
    registerGitCommand("intellijGit.annotatePreviousRevision", (arg?: unknown) =>
      annotateRevision(blameProvider, arg, true),
    ),
    registerGitCommand("intellijGit.annotationNames", () => pickAnnotationNames()),
    registerGitCommand("intellijGit.annotationColors", () => pickAnnotationColors()),
    registerGitCommand("intellijGit.showInFileHistory", async (arg?: unknown) => {
      const target = fileHistoryTarget(blameProvider, arg);
      if (!target) return;
      await vscode.commands.executeCommand("intellijGit.gitLog.focus");
      await gitLogProvider.showFileHistory(target.relativePath, target.service);
      await gitLogProvider.selectCommit(target.hash, target.service);
    }),

    // ── Compare (Git.FileActions) ──
    registerGitCommand("intellijGit.compareWithSameVersion", async (arg?: unknown) => {
      try {
        const target = resolveFileTarget(arg);
        if (target) await compareWithSameVersion(target);
      } catch (e) {
        vscode.window.showErrorMessage(`Compare failed: ${errorText(e)}`);
      }
    }),
    registerGitCommand("intellijGit.compareWithRevision", async (arg?: unknown) => {
      try {
        const target = resolveFileTarget(arg);
        if (target) await compareWithRevision(target);
      } catch (e) {
        vscode.window.showErrorMessage(`Compare failed: ${errorText(e)}`);
      }
    }),
    registerGitCommand("intellijGit.compareWithBranch", async (arg?: unknown) => {
      try {
        const target = resolveFileTarget(arg);
        if (target) await compareWithBranch(target);
      } catch (e) {
        vscode.window.showErrorMessage(`Compare failed: ${errorText(e)}`);
      }
    }),

    // ── VCS Operations popup (Vcs.QuickListPopupAction) ──
    registerGitCommand("intellijGit.vcsOperationsPopup", async () => {
      const editor = vscode.window.activeTextEditor;
      const service = gitServiceManager.getGitService();
      const [commands, shallow] = await Promise.all([
        vscode.commands.getCommands(true),
        service.isShallow().catch(() => false),
      ]);
      await showVcsOperationsPopup({
        hasFile: editor?.document.uri.scheme === "file",
        annotated: !!editor && blameProvider.isAnnotated(editor.document.uri),
        shallow,
        availableCommands: new Set(commands),
      });
    }),

    // ── Show VCS Console Tab ──
    registerGitCommand("intellijGit.showConsole", async () => {
      const service = gitServiceManager.getGitService();
      await vscode.commands.executeCommand("intellijGit.gitLog.focus");
      gitLogProvider.postToWebview({ type: "show-console-tab" }, service);
    }),

    // ── Update Project (Vcs.UpdateProject) ──
    registerGitCommand("intellijGit.updateProject", async () => {
      const service = gitServiceManager.getGitService();
      // Git Update Settings: "Update method" of the Update Project dialog.
      const method = await vscode.window.showQuickPick(
        [
          { label: "Merge", detail: "Merge incoming changes into the current branch", value: "merge" as const },
          { label: "Rebase", detail: "Rebase the current branch on top of incoming changes", value: "rebase" as const },
        ],
        { title: "Update Project", placeHolder: "Update Type" },
      );
      if (!method) return;
      const operation = service.getOperationState().type;
      if (operation === "merge") {
        void notifyError(CANNOT_UPDATE, "You have unfinished merge. These conflicts must be resolved before update.");
        return;
      }
      if (operation === "rebase") {
        void notifyError(CANNOT_UPDATE, "You have unfinished rebase process. These conflicts must be resolved before update.");
        return;
      }
      const branch = await service.getCurrentBranch().catch(() => "");
      if (!branch || branch === "HEAD") {
        void notifyError(CANNOT_UPDATE, "Git repositories in the Detached Head");
        return;
      }
      const before = await service.getHeadHash().catch(() => undefined);
      try {
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "Updating…" },
          () => service.updateTrackingBranch(branch, method.value),
        );
        await notifyUpdated(service, before);
      } catch (e) {
        const message = errorText(e);
        if (/no upstream configured/i.test(message)) {
          void notifyError(CANNOT_UPDATE, `Tracked branch is not configured for ${branch}`);
        } else if (service.getOperationState().type !== "none") {
          void reportSequencerResult(service, method.value === "rebase" ? "Rebase" : "Merge", e);
        } else {
          void notifyError(UPDATE_FAILED, message);
        }
      } finally {
        void updateRepoStateContext();
        refreshGitLog();
        refreshCommitPanel();
      }
    }),
    registerGitCommand(
      "intellijGit.showFileHistory",
      async (filePathArg?: string | vscode.Uri, rootArg?: unknown) => {
        // The Project View menu passes (resource, selectedResources).
        const workspaceRootArg = typeof rootArg === "string" ? rootArg : undefined;
        try {
          // Programmatic invocation (from CompareBranchesPanel etc.) passes
          // the path explicitly; the keybinding/menu invocation falls back to
          // the active editor.
          let filePath = typeof filePathArg === "string" ? filePathArg : undefined;
          let commandGitService = workspaceRootArg
            ? gitServiceManager.getGitServiceByRoot(workspaceRootArg)
            : gitServiceManager.getGitService();
          if (filePathArg && typeof filePathArg !== "string") {
            filePath = getRelativePathForUri(filePathArg);
            commandGitService = gitServiceManager.getGitService(filePathArg);
          } else if (!filePath) {
            const editor = vscode.window.activeTextEditor;
            if (!editor) return;
            filePath = getRelativePathForUri(editor.document.uri);
            commandGitService = gitServiceManager.getGitService(editor.document.uri);
          }
          if (workspaceRootArg) {
            gitServiceManager.setPreferredWorkspaceRoot(workspaceRootArg);
          }
          await gitServiceManager.runWithGitService(
            commandGitService,
            async () => {
              await vscode.commands.executeCommand("intellijGit.gitLog.focus");
              await gitLogProvider.showFileHistory(filePath!, commandGitService);
            },
          );
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Show file history failed: ${e?.message ?? e}`,
          );
        }
      },
    ),
    registerGitCommand("intellijGit.fetch", async () => {
      try {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Fetching…",
          },
          async () => {
            await gitService.fetch();
          },
        );
        notifySuccess(FETCH_SUCCESSFUL);
        refreshGitLog();
      } catch (e) {
        void notifyError(FETCH_FAILED, errorText(e));
      }
    }),
    // Git.Pull ("Pull…") opens the Pull dialog; Update Project is the
    // one-step Merge/Rebase update.
    registerGitCommand("intellijGit.pull", async () => {
      const service = gitServiceManager.getGitService();
      await vscode.commands.executeCommand("intellijGit.gitLog.focus");
      gitLogProvider.postToWebview({ type: "show-pull-dialog" }, service);
    }),
    // IntelliJ's Push action (Cmd/Ctrl+Shift+K) opens the Push dialog.
    registerGitCommand("intellijGit.push", () =>
      openPushDialog(gitServiceManager.getGitService()),
    ),
    registerGitCommand("intellijGit.shelveChanges", async () => {
      try {
        const shelfManager = getShelfManager();
        const { staged, unstaged } = await gitService.getStatus();
        const changes = [...new Map([...staged, ...unstaged].map((file) => [file.path, file])).values()];
        if (changes.length === 0) {
          vscode.window.showInformationMessage("No changes to shelve");
          return;
        }
        const selected = await vscode.window.showQuickPick(
          changes.map((change) => ({
            label: change.path,
            description: change.staged ? "staged" : "unstaged",
          })),
          {
            canPickMany: true,
            title: "Shelve Changes",
            placeHolder: "Select files to shelve",
          },
        );
        if (!selected || selected.length === 0) {
          return;
        }
        const name = await vscode.window.showInputBox({
          title: "Shelf Name",
          prompt: "Enter shelf name",
          ignoreFocusOut: true,
        });
        if (name === undefined) {
          return;
        }
        await shelfManager.shelveFiles(
          selected.map((item) => item.label),
          name,
        );
        vscode.window.showInformationMessage(
          `Shelved ${selected.length} file(s)`,
        );
        refreshGitLog();
        refreshCommitPanel();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Shelve failed: ${e.message}`);
      }
    }),
    registerGitCommand("intellijGit.unshelveChanges", async () => {
      try {
        const shelfManager = getShelfManager();
        const entries = shelfManager.getEntries();
        if (entries.length === 0) {
          vscode.window.showInformationMessage("No shelf entries found");
          return;
        }
        const picked = await vscode.window.showQuickPick(
          entries.map((entry) => ({
            label: entry.name,
            description: new Date(entry.createdAt).toLocaleString(),
            id: entry.id,
          })),
          {
            title: "Unshelve Changes",
            placeHolder: "Select a shelf entry to restore",
          },
        );
        if (!picked) {
          return;
        }
        await shelfManager.unshelve(picked.id, true);
        vscode.window.showInformationMessage("Unshelved successfully");
        refreshGitLog();
        refreshCommitPanel();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Unshelve failed: ${e.message}`);
      }
    }),
    registerGitCommand(
      "intellijGit.openCommitInLog",
      async (args: { hash: string; workspaceRoot?: string }) => {
        if (!args?.hash) return;
        const service = args.workspaceRoot
          ? gitServiceManager.getGitServiceByRoot(args.workspaceRoot)
          : gitServiceManager.getGitService();
        if (args.workspaceRoot) gitServiceManager.setPreferredWorkspaceRoot(args.workspaceRoot);
        await gitServiceManager.runWithGitService(service, async () => {
          await vscode.commands.executeCommand("intellijGit.gitLog.focus");
          await gitLogProvider.selectCommit(args.hash, service);
        });
      },
    ),

    // ── Uncommit command ──
    registerGitCommand("intellijGit.uncommit", async () => {
      try {
        await gitService.uncommit();
        vscode.window.showInformationMessage(
          "Last commit undone, changes preserved",
        );
        refreshGitLog();
        refreshCommitPanel();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Uncommit failed: ${e.message}`);
      }
    }),

    // ── Init repository ──
    registerGitCommand("intellijGit.initRepository", async (arg?: unknown) => {
      // IntelliJ GitInit: choose the directory (the selected one, else the
      // project), warn before creating a nested root; no success notification.
      const baseDir = isUri(arg) && arg.scheme === "file" && fs.existsSync(arg.fsPath) && fs.statSync(arg.fsPath).isDirectory()
        ? arg
        : vscode.Uri.file(gitService.workspaceRoot);
      const chosen = await vscode.window.showOpenDialog({
        // GitBundle init.destination.directory.title / .description
        title: "Create Git Repository: select directory where the new Git repository will be created",
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        defaultUri: baseDir,
      });
      if (!chosen || chosen.length === 0) return;
      const root = chosen[0].fsPath;
      const rootService = new GitService(root);
      try {
        if (await rootService.isGitRepo()) {
          const choice = await vscode.window.showWarningMessage(
            "Git Init",
            {
              modal: true,
              detail: `The selected directory ${root} is already under Git.\nAre you sure that you want to create a new VCS root?`,
            },
            "Yes",
          );
          if (choice !== "Yes") return;
        }
        await rootService.initRepo(root);
        installGitDirWatchers();
        refreshGitLog();
        refreshCommitPanel();
      } catch (e) {
        void notifyError("Git init failed", errorText(e));
      }
    }),

    // ── Configure remotes ──
    registerGitCommand(
      "intellijGit.configureRemotes",
      async () => {
        try {
          const remotes = await gitService.getRemoteUrls();
          const items = [
            { label: "$(add) Add Remote", action: "add" as const },
            ...remotes.map((r) => ({
              label: r.name,
              description: r.fetchUrl,
              action: "edit" as const,
              remote: r,
            })),
          ];
          const picked = await vscode.window.showQuickPick(items, {
            placeHolder: "Configure Remotes",
          });
          if (!picked) return;

          if (picked.action === "add") {
            const name = await vscode.window.showInputBox({
              prompt: "Remote name",
              placeHolder: "origin",
            });
            if (!name) return;
            const url = await vscode.window.showInputBox({
              prompt: "Remote URL",
              placeHolder: "https://github.com/user/repo.git",
            });
            if (!url) return;
            await gitService.addRemote(name.trim(), url.trim());
            vscode.window.showInformationMessage(
              `Added remote '${name.trim()}'`,
            );
          } else {
            const remote = (picked as any).remote;
            const action = await vscode.window.showQuickPick(
              ["Change URL", "Rename", "Remove"],
              { placeHolder: `Remote '${remote.name}'` },
            );
            if (!action) return;
            if (action === "Remove") {
              await gitService.removeRemote(remote.name);
              vscode.window.showInformationMessage(
                `Removed remote '${remote.name}'`,
              );
            } else if (action === "Rename") {
              const newName = await vscode.window.showInputBox({
                prompt: "New remote name",
                value: remote.name,
              });
              if (newName && newName !== remote.name) {
                await gitService.renameRemote(remote.name, newName.trim());
                vscode.window.showInformationMessage(
                  `Renamed remote to '${newName.trim()}'`,
                );
              }
            } else if (action === "Change URL") {
              const newUrl = await vscode.window.showInputBox({
                prompt: "New URL",
                value: remote.fetchUrl,
              });
              if (newUrl) {
                await gitService.setRemoteUrl(remote.name, newUrl.trim());
                vscode.window.showInformationMessage("Remote URL updated");
              }
            }
          }
          refreshGitLog();
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Configure remotes failed: ${e.message}`,
          );
        }
      },
    ),

    // ── IntelliJ Git dialogs (GitMergeDialog, GitTagDialog, GitResetDialog,
    //    GitRebaseDialog) live in the Git Log webview ──
    registerGitCommand("intellijGit.mergeBranch", () =>
      openGitDialog({ kind: "merge" }, gitServiceManager.getGitService()),
    ),
    registerGitCommand("intellijGit.createTag", () =>
      openGitDialog({ kind: "new-tag" }, gitServiceManager.getGitService()),
    ),
    registerGitCommand("intellijGit.resetHead", () =>
      openGitDialog({ kind: "reset-head" }, gitServiceManager.getGitService()),
    ),
    registerGitCommand("intellijGit.rebase", () =>
      openGitDialog({ kind: "rebase" }, gitServiceManager.getGitService()),
    ),
    // IntelliJ "Checkout Tag or Revision…" (GitCheckoutFromInputAction).
    registerGitCommand("intellijGit.checkoutRevision", () =>
      gitLogProvider.checkoutRevision(gitServiceManager.getGitService()),
    ),

    // ── Bisect ──
    registerGitCommand("intellijGit.bisectStart", async () => {
      const bad = await vscode.window.showInputBox({
        title: "Bisect Start (1/2): Bad Commit",
        prompt: "Bad commit (leave empty for HEAD)",
        placeHolder: "HEAD",
      });
      if (bad === undefined) return;
      const good = await vscode.window.showInputBox({
        title: "Bisect Start (2/2): Good Commit",
        prompt: "Good commit",
        placeHolder: "Enter known good commit hash",
      });
      if (good === undefined) return;

      try {
        const output = await gitService.bisectStart(
          bad.trim() || undefined,
          good.trim() || undefined,
        );
        vscode.window.showInformationMessage(
          `Bisect started: ${output.trim().substring(0, 100)}`,
        );
        refreshGitLog();
        refreshCommitPanel();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Bisect start failed: ${e.message}`);
      }
    }),

    registerGitCommand("intellijGit.bisectGood", async () => {
      try {
        const output = await gitService.bisectGood();
        vscode.window.showInformationMessage(output.trim().substring(0, 200));
        refreshGitLog();
        refreshCommitPanel();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Bisect good failed: ${e.message}`);
      }
    }),

    registerGitCommand("intellijGit.bisectBad", async () => {
      try {
        const output = await gitService.bisectBad();
        vscode.window.showInformationMessage(output.trim().substring(0, 200));
        refreshGitLog();
        refreshCommitPanel();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Bisect bad failed: ${e.message}`);
      }
    }),

    registerGitCommand("intellijGit.bisectReset", async () => {
      try {
        await gitService.bisectReset();
        vscode.window.showInformationMessage("Bisect session ended");
        refreshGitLog();
        refreshCommitPanel();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Bisect reset failed: ${e.message}`);
      }
    }),

    // ── Submodule ──
    registerGitCommand("intellijGit.submoduleUpdate", async () => {
      try {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Updating submodules...",
          },
          async () => {
            await gitService.submoduleUpdate(true);
          },
        );
        vscode.window.showInformationMessage("Submodules updated");
        refreshGitLog();
        refreshCommitPanel();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Submodule update failed: ${e.message}`);
      }
    }),

    // ── Worktree ──
    registerGitCommand("intellijGit.worktreeAdd", async () => {
      const { branches } = await gitService.getBranches();
      const picked = await vscode.window.showQuickPick(
        branches
          .filter((b) => !b.current && !b.remote)
          .map((b) => ({ label: b.name })),
        { placeHolder: "Select branch for worktree" },
      );
      if (!picked) return;

      const destUri = await vscode.window.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        openLabel: "Select Worktree Location",
      });
      if (!destUri || destUri.length === 0) return;

      const wtPath = path.join(destUri[0].fsPath, picked.label);
      try {
        await gitService.worktreeAdd(wtPath, picked.label);
        vscode.window.showInformationMessage(`Added worktree at ${wtPath}`);
        refreshGitLog();
        refreshCommitPanel();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Add worktree failed: ${e.message}`);
      }
    }),

    // ── Apply Patch ──
    registerGitCommand("intellijGit.applyPatch", async () => {
      const fileUri = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        openLabel: "Select Patch File",
        filters: { Patches: ["patch", "diff"] },
      });
      if (!fileUri || fileUri.length === 0) return;

      try {
        await gitService.applyPatchFromFile(fileUri[0].fsPath);
        vscode.window.showInformationMessage("Patch applied successfully");
        refreshGitLog();
        refreshCommitPanel();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Apply patch failed: ${e.message}`);
      }
    }),

    // ── Stash commands ──
    // IntelliJ Git.Stash: GitStashDialog (message, Keep index, Include untracked).
    registerGitCommand("intellijGit.stashChanges", () =>
      openGitDialog({ kind: "stash" }, gitServiceManager.getGitService()),
    ),
    // IntelliJ Git.Unstash: choose a stash, then GitUnstashAsDialog.
    registerGitCommand("intellijGit.unstashChanges", async () => {
      const service = gitServiceManager.getGitService();
      try {
        const stashes = await service.stashList();
        if (stashes.length === 0) {
          vscode.window.showInformationMessage("No stashes found");
          return;
        }
        const picked = await vscode.window.showQuickPick(
          stashes.map((s) => ({
            label: s.message || `stash@{${s.index}}`,
            description: `stash@{${s.index}}`,
            index: s.index,
            hash: s.hash,
          })),
          { title: "Unstash Changes", placeHolder: "Stashes:" },
        );
        if (!picked) return;
        await openGitDialog({ kind: "unstash", index: picked.index, hash: picked.hash }, service);
      } catch (e: any) {
        vscode.window.showErrorMessage(`Unstash failed: ${e.message}`);
      }
    }),

    // ── Merge / Rebase / Cherry-pick abort ──
    // Git.Merge.Commit ("Commit merge"): no success notification.
    registerGitCommand("intellijGit.completeMerge", async () => {
      try {
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "Committing merge…" },
          () => gitService.completeMerge(),
        );
        refreshGitLog();
        refreshCommitPanel();
      } catch (e) {
        void notifyError("Merge commit failed", errorText(e));
      }
    }),
    registerGitCommand("intellijGit.mergeAbort", async () => {
      try {
        await gitService.mergeAbort();
        vscode.window.showInformationMessage("Merge aborted");
        refreshGitLog();
        refreshCommitPanel();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Merge abort failed: ${e.message}`);
      }
    }),
    registerGitCommand("intellijGit.rebaseContinue", () => continueRebase(gitServiceManager.getGitService())),
    registerGitCommand("intellijGit.rebaseAbort", async () => {
      try {
        await gitService.rebaseAbort();
        vscode.window.showInformationMessage("Rebase aborted");
        refreshGitLog();
        refreshCommitPanel();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Rebase abort failed: ${e.message}`);
      }
    }),
    registerGitCommand("intellijGit.rebaseSkip", async () => {
      try {
        await gitService.rebaseSkip();
        vscode.window.showInformationMessage("Rebase step skipped");
        refreshGitLog();
        refreshCommitPanel();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Rebase skip failed: ${e.message}`);
      }
    }),
    registerGitCommand("intellijGit.cherryPickContinue", () => continueCherryPick(gitServiceManager.getGitService())),
    registerGitCommand("intellijGit.cherryPickAbort", async () => {
      try {
        await gitService.cherryPickAbort();
        vscode.window.showInformationMessage("Cherry-pick aborted");
        refreshGitLog();
        refreshCommitPanel();
      } catch (e: any) {
        vscode.window.showErrorMessage(
          `Cherry-pick abort failed: ${e.message}`,
        );
      }
    }),
    // IntelliJ Git.Revert.Abort and Git.ResolveConflicts.
    registerGitCommand("intellijGit.revertAbort", async () => {
      try {
        await gitService.revertAbort();
        vscode.window.showInformationMessage("Revert aborted");
      } catch (e: any) {
        vscode.window.showErrorMessage(`Revert abort failed: ${e?.message ?? e}`);
      } finally {
        refreshGitLog();
        refreshCommitPanel();
      }
    }),
    registerGitCommand("intellijGit.resolveConflicts", () => commitPanelProvider.showConflictsDialog()),

    // ── Show block history (line history) ──
    registerGitCommand(
      "intellijGit.showBlockHistory",
      async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) return;
        const filePath = getRelativePathForUri(editor.document.uri);
        const service = gitServiceManager.getGitService(editor.document.uri);
        const selection = editor.selection;
        const startLine = selection.start.line + 1;
        const endLine =
          selection.end.character === 0 && !selection.isSingleLine
            ? selection.end.line
            : selection.end.line + 1;
        await vscode.commands.executeCommand("intellijGit.gitLog.focus");
        await gitLogProvider.handleBlockHistory(filePath, startLine, endLine, service);
      },
    ),

    // ── Cleanup merged branches ──
    registerGitCommand(
      "intellijGit.cleanupMergedBranches",
      async () => {
        try {
          const merged = await gitService.getMergedBranches();
          if (merged.length === 0) {
            vscode.window.showInformationMessage("No merged branches found");
            return;
          }
          const picked = await vscode.window.showQuickPick(
            merged.map((b) => ({ label: b })),
            { canPickMany: true, placeHolder: "Select branches to delete" },
          );
          if (!picked || picked.length === 0) return;
          await gitService.deleteMultipleBranches(picked.map((p) => p.label));
          vscode.window.showInformationMessage(
            `Deleted ${picked.length} merged branch(es)`,
          );
          refreshGitLog();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Cleanup failed: ${e.message}`);
        }
      },
    ),

    // ── Unshallow repository ──
    registerGitCommand("intellijGit.unshallow", async () => {
      try {
        const isShallow = await gitService.isShallow();
        if (!isShallow) {
          vscode.window.showInformationMessage("Repository is not shallow — already has full history.");
          return;
        }
        const confirm = await vscode.window.showWarningMessage(
          "Unshallow this repository? This will fetch the full git history and may download a large amount of data.",
          { modal: true },
          "Unshallow",
        );
        if (confirm !== "Unshallow") return;
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Unshallowing repository…",
          },
          async () => {
            await gitService.unshallow();
          },
        );
        vscode.window.showInformationMessage("Repository successfully unshallowed");
        refreshGitLog();
      } catch (e) {
        void notifyError("Failed to unshallow repository", errorText(e));
      }
    }),
  );

  context.subscriptions.push(blameProvider);
}

export function deactivate(): void {
  // Cleanup handled by disposables
}
