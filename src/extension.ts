import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { ANNOTATION_MENU_ITEMS } from "./annotationMenu";
import { CommitNotLastError, GitService } from "./git/GitService";
import {
  GitServiceManager,
  createGitServiceProxy,
  resolveFixedGitService,
} from "./git/GitServiceManager";
import { GitLogPanelProvider } from "./providers/GitLogPanelProvider";
import { BranchDiffPanel } from "./providers/BranchDiffPanel";
import { BranchesPopup } from "./providers/BranchesPopup";
import { CloneDialogPanel } from "./providers/CloneDialogPanel";
import { SelectionHistoryPanel } from "./providers/SelectionHistoryPanel";
import { ExternalLogPanel } from "./providers/ExternalLogPanel";
import { initBranchFavorites } from "./git/BranchFavorites";
import { CommitPanelProvider, shortRootNames } from "./providers/CommitPanelProvider";
import { BlameDecorationProvider } from "./providers/BlameDecorationProvider";
import { GitFileContentProvider, executeDiff } from "./providers/GitFileContentProvider";
import { clearPendingRebase, reportSequencerResult, setConflictsDialogOpener, setConflictsDialogWaiter } from "./providers/sequencerNotifications";
import { ConflictsDialogPanel, MergeCompareContentProvider, MergeViewerPanel, showMergeWindowForFile, showThreeVersionsDiff } from "./providers/MergeConflictsPanels";
import { ConflictCodeLensProvider } from "./providers/ConflictCodeLensProvider";
import { setRepositoryLockOrderStrict, setRepositoryLockWaitReporter } from "./git/repositoryLock";
import { setWorktreeLockStrict } from "./git/worktreeFs";
import { ShelfManager } from "./git/ShelfManager";
import { checkGitExecutable, watchGitSettings } from "./gitExecutable";
import { initCommitMessageHistory } from "./git/commitMessageHistory";
import { resolveGitCommonDir, resolveGitDir } from "./git/GitPaths";
import {
  addToVcs,
  annotateRevision,
  compareWithStagedVersion,
  rollbackChanges,
  showCurrentRevision,
  showStagedVersion,
  compareWithBranch,
  setFolderChangesOpener,
  addToGitignore,
  addToGitExclude,
  revertResolved,
  compareWithRevision,
  compareWithSameVersion,
  copyRevisionNumber,
  fileHistoryTarget,
  pickAnnotationColors,
  pickAnnotationNames,
  resolveAnnotatedLine,
  FileTarget,
  showDiffFromAnnotation,
} from "./editorCommands";
import {
  FETCH_FAILED,
  FETCH_SUCCESSFUL,
  errorText,
  notifyError,
  notifySuccess,
} from "./notifications";
import { showVcsOperationsPopup } from "./vcsOperationsPopup";
import { showAnnotatedLineOperations } from "./annotatedLineOperations";
import { selectedLines } from "./providers/LineStatusMarkers";
import { gitRepositoryRoots, registerVcsEditorIntegration } from "./providers/VcsEditorIntegration";
import { saveDocumentsForAction } from "./providers/worktreeEdits";
import { confirmAbort } from "./abortConfirm";
import { shouldExecuteOnAllRoots, type ProjectRoots } from "./git/projectRoots";
import { updateProject, type UpdateMethod } from "./updateProject";
import type { GitDialogRequest, GitLogDateFormat } from "./types";
import type { GitLogMenuAction } from "./types";
import { registerRepositoryBrowser } from "./providers/RepositoryBrowser";
import { isPatch } from "./git/patchFiles";

let gitServiceManager: GitServiceManager;
let gitService: GitService;
let blameProvider: BlameDecorationProvider;

function registerCloneRepositoryCommand(
  context: vscode.ExtensionContext,
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "intellijGit.cloneRepository",
      // CloneDvcsDialog ("Clone Repository"): a panel with URL, Directory and shallow clone.
      () => CloneDialogPanel.show(context.extensionUri),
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
  context.subscriptions.push(watchGitSettings());
  void checkGitExecutable();
  initCommitMessageHistory(context.workspaceState);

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

  const isDirectoryPath = (fsPath: string): boolean => {
    try {
      return fs.statSync(fsPath).isDirectory();
    } catch {
      return false;
    }
  };

  const isStagedVersionUri = (uri: vscode.Uri): boolean =>
    uri.scheme === GitFileContentProvider.scheme && new URLSearchParams(uri.query).get("ref") === "__index__";

  const isUri = (value: unknown): value is vscode.Uri =>
    !!value && typeof value === "object" &&
    typeof (value as vscode.Uri).scheme === "string" && typeof (value as vscode.Uri).fsPath === "string";

  /** Git.Stage.Index.File.Menu of an editor showing the staged version. */
  const stagedVersionAction = async (action: "stagedShowLocal" | "stagedCompareHead" | "stagedCompareLocal" | "stagedCompareThree", arg?: unknown) => {
    const staged = isUri(arg) ? arg : vscode.window.activeTextEditor?.document.uri;
    if (!staged || !isStagedVersionUri(staged)) return;
    const filePath = GitFileContentProvider.filePath(staged);
    const root = new URLSearchParams(staged.query).get("root") ?? gitServiceManager.getGitService().workspaceRoot;
    const local = vscode.Uri.file(path.join(root, filePath));
    const name = path.posix.basename(filePath);
    try {
      if (action === "stagedShowLocal") await vscode.window.showTextDocument(local, { preview: false });
      else if (action === "stagedCompareHead") {
        await executeDiff(GitFileContentProvider.createUri(filePath, "HEAD", root), staged, `${name} (HEAD ↔ Staged)`);
      } else if (action === "stagedCompareLocal") await executeDiff(staged, local, `${name} (Staged ↔ Local)`);
      else await showThreeVersionsDiff(context, gitServiceManager.getGitServiceByRoot(root), filePath, local);
    } catch (e) {
      vscode.window.showErrorMessage(errorText(e));
    }
  };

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

  /** The Project View passes (clicked resource, selected resources): all selected files. */
  const resolveFileTargets = (arg?: unknown, selected?: unknown): FileTarget[] => {
    const uris = Array.isArray(selected) && selected.every(isUri) && selected.length > 0 ? selected : undefined;
    if (!uris) {
      const target = resolveFileTarget(arg);
      return target ? [target] : [];
    }
    return uris.filter((uri) => uri.scheme === "file")
      .map((uri) => ({ service: gitServiceManager.getGitService(uri), uri, relativePath: getRelativePathForUri(uri) }));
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
  // The conflicted file editor's banner (MergeConflictResolveUtil.NotificationProvider).
  const conflictCodeLens = new ConflictCodeLensProvider(gitServiceManager, () => MergeViewerPanel.activeFile());
  context.subscriptions.push(
    conflictCodeLens,
    vscode.languages.registerCodeLensProvider({ scheme: "file" }, conflictCodeLens),
    MergeViewerPanel.onDidChangeActive(() => conflictCodeLens.refresh()),
  );

  let repoStateGeneration = 0;
  const updateRepoStateContext = async (): Promise<void> => {
    conflictCodeLens.refresh();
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
  BranchDiffPanel.memento = context.workspaceState;
  setFolderChangesOpener((service, ref, folder, title) =>
    BranchDiffPanel.show(context.extensionUri, service, ref, undefined, { path: folder, title }));
  /**
   * AbstractVcsHelperImpl.loadAndShowCommittedChangesDetails: the files of a
   * revision, "Changes in {0}" (paths.affected.in.revision); a root commit
   * against the empty tree.
   */
  const showChangesInRevision = async (service: GitService, hash: string): Promise<void> => {
    let parent = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
    try {
      parent = (await service.git(["rev-parse", "--verify", "--quiet", `${await service.safeRev(hash)}^`])).trim() || parent;
    } catch {
      // A root commit has no parent.
    }
    BranchDiffPanel.show(context.extensionUri, service, parent, hash, { path: "", title: `Changes in ${hash.substring(0, 8)}` });
  };
  // E-12 "Show Details" of a merge window pane: the side's commits that changed the conflicted file
  // ("Filter by conflicted file" on; clearing the Paths filter shows all of them), or the side's commit.
  MergeViewerPanel.showSideDetails = async (service, details, filePath) => {
    await vscode.commands.executeCommand("intellijGit.gitLog.focus");
    if ("commit" in details) await gitLogProvider.selectCommit(details.commit, service);
    else gitLogProvider.openLogTab({ branch: [`${details.range[0]}..${details.range[1]}`], paths: [filePath] }, service);
  };
  const branchesPopup = new BranchesPopup(
    {
      getGitService: () => gitServiceManager.getGitService(),
      runBranchAction: (message, service) => gitLogProvider.runBranchAction(message, service),
      repositoryCount: () => gitRepositoryRoots(gitServiceManager).length,
      project: () => projectRoots(),
      runBranchActionInRoots: (message, services) => gitLogProvider.runBranchActionInRoots(message, services),
      repositoryIcon: (root) => {
        // RepositoryColors: the index of the root among the sorted roots.
        const index = projectRoots()?.roots.indexOf(root) ?? -1;
        if (index < 0) return undefined;
        const icon = (theme: string) => vscode.Uri.joinPath(context.extensionUri, "resources", "icons", "repo-colors", `repo-${index % 14}-${theme}.svg`);
        return { light: icon("light"), dark: icon("dark") };
      },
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
  const openPushDialog = async (service: GitService, committed?: GitService[]): Promise<void> => {
    await vscode.commands.executeCommand("intellijGit.gitLog.focus");
    await gitLogProvider.openPushDialog(service, undefined, committed);
  };
  const openGitDialog = async (dialog: GitDialogRequest, service: GitService): Promise<void> => {
    await vscode.commands.executeCommand("intellijGit.gitLog.focus");
    await gitLogProvider.openGitDialog(dialog, service);
  };
  // GitPushAfterCommitDialog.showOrPush: "Commit and Push…" pushes directly when the settings say so.
  const pushAfterCommit = async (service: GitService, committed?: GitService[]): Promise<void> => {
    if (await gitLogProvider.pushWithoutDialog(service, committed)) return;
    await openPushDialog(service, committed);
  };
  commitPanelProvider.setPushDialogOpener(pushAfterCommit);
  // Partial changelists follow the editors' documents (resolved again shortly after a change).
  context.subscriptions.push(commitPanelProvider.watchDocuments());
  // Whatever changed what a repository ignores (its ignore files, config, index) also brought a
  // status load: which nested repositories are roots is decided again after each one.
  context.subscriptions.push(commitPanelProvider.onDidLoadStatus(() => void gitServiceManager.reevaluateRepositoryRoots()));
  commitPanelProvider.setProject(() => {
    const base = gitServiceManager.getProjectBase();
    return base ? {
      base,
      roots: gitServiceManager.getRepositoryRoots(),
      folders: gitServiceManager.getAllWorkspaceRoots(),
      service: (root) => gitServiceManager.getGitServiceByRoot(root),
    } : undefined;
  });
  gitLogProvider.setCommitMessageSetter((message) => commitPanelProvider.setCommitMessage(message));
  // The project's Git roots: with several, one log, Push dialog and branches popup show them all.
  const projectRoots = (): ProjectRoots | undefined => {
    const base = gitServiceManager.getProjectBase();
    return base ? {
      base,
      roots: gitServiceManager.getRepositoryRoots(),
      service: (root) => gitServiceManager.getGitServiceByRoot(root),
      executeOnAllRoots: () => shouldExecuteOnAllRoots(context.workspaceState),
    } : undefined;
  };
  gitLogProvider.setProject(projectRoots);
  commitPanelProvider.setMergeHandlers({
    showConflicts: (service, files) => openConflicts(service, { files }),
    showMergeWindow: (service, filePath) => showMergeWindowForFile(context, service, filePath),
  });
  setConflictsDialogOpener((service, operation) =>
    openConflicts(service, operation && operation !== "Unstash" ? { finishOperation: () => finishConflictingOperation(service) } : {}));
  setConflictsDialogWaiter((service) => ConflictsDialogPanel.whenClosed(service));
  // An operation waiting for the repository's lock says what it waits for (IntelliJ freezes the
  // local changes during an update: "Local changes are not available until Git Update is
  // finished"; other operations run when it is done). Shown only when the wait is not short.
  // Locks asked for out of their order fail in development and tests; installed, a free one is taken.
  setRepositoryLockOrderStrict(context.extensionMode !== vscode.ExtensionMode.Production);
  // A direct change of a repository outside its lock (worktreeFs): an error in development and tests.
  setWorktreeLockStrict(context.extensionMode !== vscode.ExtensionMode.Production);
  setRepositoryLockWaitReporter((wait, granted) => {
    let done = false;
    void granted.then(() => (done = true));
    setTimeout(() => {
      if (done) return;
      void vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `${wait.label}: waiting for ${wait.holder} to finish` },
        async (progress) => {
          progress.report({ message: `Local changes are not available until ${wait.holder} is finished` });
          await granted;
        },
      );
    }, 300);
  });
  context.subscriptions.push({ dispose: () => setRepositoryLockWaitReporter(undefined) });
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      CommitPanelProvider.viewType,
      commitPanelProvider,
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
  );
  // The Commit view's badge before its webview is first shown: a view of its container never shown.
  const commitBadge = vscode.window.createTreeView<vscode.TreeItem>("intellijGit.commitBadge", {
    treeDataProvider: { getChildren: () => [], getTreeItem: (item) => item },
  });
  context.subscriptions.push(commitBadge);
  commitPanelProvider.setBadgeHolder(commitBadge);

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
    // GitRepositoryUpdater: info/exclude changes what is ignored.
    if (normalized === "index" || normalized === "info/exclude") {
      debouncedStatusRefresh();
      return;
    }
    if (
      // GitRepositoryUpdater also reloads on config (remotes, upstreams), ORIG_HEAD, the
      // reftable directory and worktrees (repository.update / worktreesChanged).
      normalized === "config" ||
      normalized === "ORIG_HEAD" ||
      normalized.startsWith("reftable/") ||
      /^worktrees\/[^/]+$/.test(normalized) ||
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
  // Git's own files are watched below. Reacting to them here (index.lock
  // appears during each refresh) refreshed the status in an endless loop.
  const onWorkingTreeChange = (uri: vscode.Uri) => {
    if (!uri.path.split("/").includes(".git")) debouncedStatusRefresh();
  };
  const watchWorkingTree = (watcher: vscode.FileSystemWatcher) => {
    watcher.onDidChange(onWorkingTreeChange);
    watcher.onDidCreate(onWorkingTreeChange);
    watcher.onDidDelete(onWorkingTreeChange);
  };
  watchWorkingTree(workingTreeWatcher);
  context.subscriptions.push(workingTreeWatcher);
  // FileStatusManagerImpl.fileStatusChanged → VcsDirtyScopeManager.fileDirty: a document that gets
  // or loses unsaved changes changes its file's status (the Commit view lists unsaved changes).
  const unsavedDocuments = new Set(vscode.workspace.textDocuments
    .filter((document) => document.uri.scheme === "file" && document.isDirty)
    .map((document) => document.uri.toString()));
  const onDocumentState = (document: vscode.TextDocument) => {
    if (document.uri.scheme !== "file" || document.isDirty === unsavedDocuments.has(document.uri.toString())) return;
    if (document.isDirty) unsavedDocuments.add(document.uri.toString());
    else unsavedDocuments.delete(document.uri.toString());
    debouncedStatusRefresh();
  };
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((event) => onDocumentState(event.document)),
    vscode.workspace.onDidSaveTextDocument(onDocumentState),
    vscode.workspace.onDidCloseTextDocument((document) => {
      if (unsavedDocuments.delete(document.uri.toString())) debouncedStatusRefresh();
    }),
  );

  const isWithin = (dir: string, parent: string) => {
    const relative = path.relative(parent, dir);
    return !relative.startsWith("..") && !path.isAbsolute(relative);
  };
  const installGitDirWatchers = () => {
    while (gitWatchDisposables.length > 0) {
      gitWatchDisposables.pop()?.dispose();
    }
    gitServiceManager.forgetRepositoryRoots();
    const workspaceRoots = gitServiceManager.getAllWorkspaceRoots();
    for (const repositoryRoot of new Set([
      ...workspaceRoots.map((root) => gitServiceManager.repositoryRoot(root)),
      // Nested repositories and submodules (VcsRootDetector).
      ...gitServiceManager.getRepositoryRoots(),
    ])) {
      // A workspace folder below its repository root: the status covers the
      // whole root, so its files outside the folder are watched too.
      if (!workspaceRoots.some((root) => isWithin(repositoryRoot, root))) {
        const rootWatcher = vscode.workspace.createFileSystemWatcher(
          new vscode.RelativePattern(vscode.Uri.file(repositoryRoot), "**/*"),
        );
        watchWorkingTree(rootWatcher);
        gitWatchDisposables.push(rootWatcher);
      }
      let gitDirs: Set<string>;
      try {
        gitDirs = new Set([resolveGitDir(repositoryRoot), resolveGitCommonDir(repositoryRoot)]);
      } catch (error) {
        console.warn(`[IntelliJ Git] Could not watch repository ${repositoryRoot}:`, error);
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
  // VcsRootScanner: roots found below the workspace folders join the views.
  context.subscriptions.push(gitServiceManager.onDidChangeRepositoryRoots(() => {
    installGitDirWatchers();
    void updateRepoStateContext();
    refreshGitLog();
    refreshCommitPanel();
  }));
  void gitServiceManager.detectRepositoryRoots();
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
      void gitServiceManager.detectRepositoryRoots();
      refreshGitLog();
      refreshCommitPanel();
    }),
  );
  context.subscriptions.push({
    dispose: () => {
      if (refsRefreshTimeout) clearTimeout(refsRefreshTimeout);
      if (statusRefreshTimeout) clearTimeout(statusRefreshTimeout);
      gitServiceManager.dispose();
    },
  });
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      // GitStageIndexFileMenuGroup: the "Git" menu of an editor showing the staged version.
      void vscode.commands.executeCommand("setContext", "intellijGit.stagedVersionEditor", !!editor && isStagedVersionUri(editor.document.uri));
      gitServiceManager.setPreferredWorkspaceRootForUri(editor?.document.uri);
      void updateRepoStateContext();
      refreshGitLog();
      refreshCommitPanel();
    }),
  );

  // Pin every command to the repository that was active when the command was
  // invoked. The dynamic proxy then stays on that concrete service across
  // Quick Picks, input boxes, progress callbacks, and other awaits.
  const setStagingAreaEnabled = (enabled: boolean) =>
    vscode.workspace.getConfiguration("intellijGit").update("enableStagingArea", enabled, vscode.ConfigurationTarget.Global);
  const setShowDiffOnDoubleClick = (diff: boolean) =>
    vscode.workspace.getConfiguration("intellijGit").update("commit.showDiffOnDoubleClick", diff, vscode.ConfigurationTarget.Global);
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
    // Git.Log ("Open External Git Repository Log…"): folders chosen by the user (or passed), their Git roots.
    vscode.commands.registerCommand("intellijGit.openExternalLog", async (arg?: unknown) => {
      let folders: string[] | undefined;
      if (typeof arg === "string") folders = [arg];
      else if (isUri(arg)) folders = [arg.fsPath];
      else if (Array.isArray(arg)) folders = arg.map((item) => (isUri(item) ? item.fsPath : String(item)));
      if (!folders) {
        // FileChooserDescriptor(false, true, false, true, false, true): folders, several.
        const picked = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: true, openLabel: "Open" });
        folders = picked?.map((uri) => uri.fsPath);
      }
      const roots = ExternalLogPanel.gitRoots(folders ?? []);
      if (roots.length === 0) return;
      // selectProjectLog: roots of the project show the project's log.
      const real = (value: string) => {
        try {
          return fs.realpathSync(value);
        } catch {
          return path.resolve(value);
        }
      };
      const projectRootPaths = new Set(gitServiceManager.getRepositoryRoots().map(real));
      if (roots.every((root) => projectRootPaths.has(real(root)))) {
        await vscode.commands.executeCommand("intellijGit.gitLog.focus");
        return;
      }
      ExternalLogPanel.show(context.extensionUri, roots);
    }),
    // Vcs.Log.OpenAnotherTabInEditor: the project's log in an editor tab.
    vscode.commands.registerCommand("intellijGit.log.openInEditor", () => {
      const roots = gitServiceManager.getRepositoryRoots();
      if (roots.length > 0) ExternalLogPanel.showEditorTab(context.extensionUri, roots);
    }),
    registerGitCommand("intellijGit.log.settings", () =>
      openGitDialog({ kind: "log-settings" }, gitServiceManager.getGitService())),
    registerGitCommand("intellijGit.showBranches", () => branchesPopup.show()),
    // Git Branches popup keys (GitDefaultBranchesPopup / WizardPopup), bound while it is open.
    vscode.commands.registerCommand("intellijGit.branchesPopup.toggleFavorite", () => branchesPopup.toggleFavoriteInPopup()),
    vscode.commands.registerCommand("intellijGit.branchesPopup.right", () => branchesPopup.rightInPopup()),
    vscode.commands.registerCommand("intellijGit.branchesPopup.left", () => branchesPopup.leftInPopup()),
    registerGitCommand("intellijGit.refreshLog", () => {
      contentProvider.refresh();
      blameProvider.refresh();
      refreshGitLog();
    }),
    registerGitCommand("intellijGit.commit", async () => {
      await vscode.commands.executeCommand("intellijGit.commitPanel.focus");
      // ChangesViewCommitPanel.activate: toolWindow.activate { commitMessage.requestFocusInMessage() }
      await commitPanelProvider.focusCommitMessage();
    }),
    // Git.Stage.ToggleCommitAll in the Commit view's options menu.
    vscode.commands.registerCommand("intellijGit.commitAll.enable", () => commitPanelProvider.setCommitAll(true)),
    vscode.commands.registerCommand("intellijGit.commitAll.disable", () => commitPanelProvider.setCommitAll(false)),
    // Git.Stage.Configure ▸ Display as: Git.Stage.Enable / Git.Stage.Disable (GitVcsApplicationSettings.isStagingAreaEnabled).
    vscode.commands.registerCommand("intellijGit.stage.enable", () => setStagingAreaEnabled(true)),
    vscode.commands.registerCommand("intellijGit.stage.enabled", () => setStagingAreaEnabled(true)),
    vscode.commands.registerCommand("intellijGit.stage.disable", () => setStagingAreaEnabled(false)),
    vscode.commands.registerCommand("intellijGit.stage.disabled", () => setStagingAreaEnabled(false)),
    // CommitView.ShowOnDoubleClick ▸ Diff / Source (ShowOnDoubleClickToggleAction: choosing the
    // checked option outside a context menu switches to the other one).
    vscode.commands.registerCommand("intellijGit.commit.doubleClick.diff", () => setShowDiffOnDoubleClick(true)),
    vscode.commands.registerCommand("intellijGit.commit.doubleClick.diff.checked", () => setShowDiffOnDoubleClick(false)),
    vscode.commands.registerCommand("intellijGit.commit.doubleClick.source", () => setShowDiffOnDoubleClick(false)),
    vscode.commands.registerCommand("intellijGit.commit.doubleClick.source.checked", () => setShowDiffOnDoubleClick(true)),
    vscode.workspace.onDidChangeConfiguration?.((event) => {
      if (event.affectsConfiguration("intellijGit.enableStagingArea")) commitPanelProvider.updateLocalChangesMode();
      if (["commit", "stash", "commitMessage"].some((key) => event.affectsConfiguration(`intellijGit.${key}`))) {
        commitPanelProvider.updateViewSettings();
      }
    }) ?? { dispose: () => undefined },
    registerGitCommand("intellijGit.commitAndPush", async () => {
      // Git.Commit.And.Push.Executor: the Commit view's "Commit and Push…" with its message and options.
      await vscode.commands.executeCommand("intellijGit.commitPanel.focus");
      if (await commitPanelProvider.runCommitAndPush()) return;
      // Resolve once so switching the active editor while a prompt/progress
      // notification is open cannot move the operation to another repository.
      const commandGitService = gitServiceManager.getGitService();
      return runCommitAndPushCommand(commandGitService, async () => {
        await Promise.all([
          refreshGitLog(),
          refreshCommitPanel(),
        ]);
      }, () => pushAfterCommit(commandGitService));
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
    // Vcs.Operations.Popup.Annotate ("Annotated Line Operations") for the caret line of an annotated editor.
    registerGitCommand("intellijGit.annotatedLineOperations", async (arg?: unknown) => {
      const target = resolveAnnotatedLine(arg);
      if (!target || !blameProvider.isAnnotated(target.uri)) return;
      const settings = vscode.workspace.getConfiguration("intellijGit");
      await showAnnotatedLineOperations({ uri: target.uri, lineNumber: target.line + 1 }, {
        committed: !!blameProvider.getLineBlame(target.uri, target.line),
        setting: (key) => settings.get(key),
      });
    }),
    // ShowAnnotateOperationsPopup.ShowAffectedFilesAction: "Changes in <revision>" of the line.
    registerGitCommand("intellijGit.showAffectedFilesFromAnnotation", async (arg?: unknown) => {
      const target = fileHistoryTarget(blameProvider, arg);
      if (target) await showChangesInRevision(target.service, target.hash);
    }),
    // Vcs.MoveChangedLinesToChangelist ("Move Lines to Another Changelist…").
    registerGitCommand("intellijGit.moveLinesToChangelist", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      await commitPanelProvider.moveLinesToAnotherChangelist(editor, selectedLines(editor));
    }),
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

    // ── Git.Ignore.File, Git.RevertResolved ──
    registerGitCommand("intellijGit.ignore.gitignore", async (arg?: unknown, selected?: unknown) => {
      try {
        await addToGitignore(resolveFileTargets(arg, selected));
        debouncedStatusRefresh();
      } catch (e) {
        void notifyError("Ignoring files failed", errorText(e));
      }
    }),
    registerGitCommand("intellijGit.ignore.exclude", async (arg?: unknown, selected?: unknown) => {
      try {
        await addToGitExclude(resolveFileTargets(arg, selected));
        debouncedStatusRefresh();
      } catch (e) {
        void notifyError("Ignoring files failed", errorText(e));
      }
    }),
    registerGitCommand("intellijGit.revertResolved", async (arg?: unknown, selected?: unknown) => {
      try {
        if (await revertResolved(resolveFileTargets(arg, selected))) debouncedStatusRefresh();
      } catch (e) {
        void notifyError("Revert Resolved failed", errorText(e));
      }
    }),

    // ── Git.ContextMenu: Add, Show Current Revision, Rollback…, staged versions ──
    registerGitCommand("intellijGit.addToVcs", async (arg?: unknown) => {
      try {
        const target = resolveFileTarget(arg);
        if (target) await addToVcs(target);
      } catch (e) {
        void notifyError("Adding files failed", errorText(e));
      }
      void refreshCommitPanel();
    }),
    registerGitCommand("intellijGit.showCurrentRevision", async (arg?: unknown) => {
      try {
        const target = resolveFileTarget(arg);
        if (target) await showCurrentRevision(target);
      } catch (e) {
        vscode.window.showErrorMessage(errorText(e));
      }
    }),
    registerGitCommand("intellijGit.rollbackFile", async (arg?: unknown) => {
      try {
        const target = resolveFileTarget(arg);
        if (target && (await rollbackChanges(target))) contentProvider.refresh();
      } catch (e) {
        void notifyError("Rollback failed", errorText(e));
      }
      void refreshCommitPanel();
    }),
    // ChangesView.Revert without a selection: Rollback Changes dialog with every change.
    registerGitCommand("intellijGit.rollbackChanges", async () => {
      await vscode.commands.executeCommand("intellijGit.commitPanel.focus").then(undefined, () => undefined);
      await commitPanelProvider.showRollbackDialog();
    }),
    registerGitCommand("intellijGit.showStagedVersion", async (arg?: unknown) => {
      try {
        const target = resolveFileTarget(arg);
        if (target) await showStagedVersion(target);
      } catch (e) {
        vscode.window.showErrorMessage(errorText(e));
      }
    }),
    registerGitCommand("intellijGit.compareWithStagedVersion", async (arg?: unknown) => {
      try {
        const target = resolveFileTarget(arg);
        if (target) await compareWithStagedVersion(target);
      } catch (e) {
        vscode.window.showErrorMessage(`Compare failed: ${errorText(e)}`);
      }
    }),
    // CheckinFiles ("Commit File…" of the Git menu, changelists mode).
    registerGitCommand("intellijGit.commitFile", async (arg?: unknown, selected?: unknown) => {
      const uris = Array.isArray(selected) && selected.length > 0 ? selected as vscode.Uri[] : arg instanceof vscode.Uri ? [arg] : vscode.window.activeTextEditor ? [vscode.window.activeTextEditor.document.uri] : [];
      await commitPanelProvider.commitFiles(uris.filter((uri) => uri.scheme === "file"));
    }),
    registerGitCommand("intellijGit.commitDirectory", async (arg?: unknown, selected?: unknown) => {
      const uris = Array.isArray(selected) && selected.length > 0 ? selected as vscode.Uri[] : arg instanceof vscode.Uri ? [arg] : [];
      await commitPanelProvider.commitFiles(uris.filter((uri) => uri.scheme === "file"));
    }),
    // Git.Stage.Compare.Three.Versions: HEAD | Staged | Local in the three-pane window.
    registerGitCommand("intellijGit.compareThreeVersions", async (arg?: unknown) => {
      try {
        const target = resolveFileTarget(arg);
        if (target) await showThreeVersionsDiff(context, target.service, target.relativePath, target.uri);
      } catch (e) {
        vscode.window.showErrorMessage(`Compare failed: ${errorText(e)}`);
      }
    }),
    // Git.Stage.Index.File.Menu: Show Local Version / Compare with HEAD Version / Compare with Local Version.
    registerGitCommand("intellijGit.stagedShowLocal", (arg?: unknown) => stagedVersionAction("stagedShowLocal", arg)),
    registerGitCommand("intellijGit.stagedCompareHead", (arg?: unknown) => stagedVersionAction("stagedCompareHead", arg)),
    registerGitCommand("intellijGit.stagedCompareLocal", (arg?: unknown) => stagedVersionAction("stagedCompareLocal", arg)),
    registerGitCommand("intellijGit.stagedCompareThree", (arg?: unknown) => stagedVersionAction("stagedCompareThree", arg)),
    // AnnotateToggleAction shown selected in the Git menu ("✓ Annotate with Git Blame").
    registerGitCommand("intellijGit.toggleBlame.checked", async (arg?: unknown) => {
      const editor = resolveEditor(arg);
      if (editor) blameProvider.close(editor.document.uri);
    }),
    // Annotations ▸ Options ▸ Ignore Whitespaces (GitToggleAnnotationOptionsActionProvider.ToggleIgnoreWhitespaces).
    registerGitCommand("intellijGit.annotate.ignoreWhitespaces.enable", () =>
      vscode.workspace.getConfiguration("intellijGit").update("annotate.ignoreWhitespaces", true, vscode.ConfigurationTarget.Global)),
    registerGitCommand("intellijGit.annotate.ignoreWhitespaces.disable", () =>
      vscode.workspace.getConfiguration("intellijGit").update("annotate.ignoreWhitespaces", false, vscode.ConfigurationTarget.Global)),
    // Annotations ▸ View (columns, Colors, Names, Show Diff On Hover) and the rest of Options ▸.
    ...ANNOTATION_MENU_ITEMS.flatMap((item) => [
      registerGitCommand(item.command, () =>
        vscode.workspace.getConfiguration("intellijGit").update(item.key, item.set, vscode.ConfigurationTarget.Global)),
      registerGitCommand(`${item.command}.checked`, async () => {
        if (item.unset === undefined) return;
        await vscode.workspace.getConfiguration("intellijGit").update(item.key, item.unset, vscode.ConfigurationTarget.Global);
      }),
    ]),

    // ── VCS Operations popup (Vcs.QuickListPopupAction) ──
    registerGitCommand("intellijGit.vcsOperationsPopup", async () => {
      const editor = vscode.window.activeTextEditor;
      const service = gitServiceManager.getGitService();
      const file = editor?.document.uri.scheme === "file" ? editor.document.uri.fsPath : undefined;
      const [commands, shallow, status, stashes] = await Promise.all([
        vscode.commands.getCommands(true),
        service.isShallow().catch(() => false),
        service.gitAllowNonZero(["status", "--porcelain=v1", "-z"]).catch(() => ""),
        service.stashList().catch(() => []),
      ]);
      // porcelain v1: XY path; Y = worktree state of a tracked file, "U"/"AA"/"DD" unmerged.
      const records = status.split("\0").filter((record) => record.length > 3);
      const relative = file ? path.relative(service.workspaceRoot, file).split(path.sep).join("/") : undefined;
      await showVcsOperationsPopup({
        hasFile: !!file,
        fileName: file ? path.basename(file) : undefined,
        fileChanged: !!relative && records.some((record) => record.slice(3) === relative),
        hasChanges: records.some((record) => record[0] !== "?" && record[0] !== "!"),
        annotated: !!editor && blameProvider.isAnnotated(editor.document.uri),
        shallow,
        trackedUnstaged: records.some((record) => record[0] !== "?" && record[1] !== " " && record[1] !== "?"),
        hasStashes: stashes.length > 0,
        hasConflicts: records.some((record) => /^(U.|.U|AA|DD)/.test(record)),
        availableCommands: new Set(commands),
      });
    }),

    // Git.Stage.Add.Tracked: add all unstaged changes in tracked files to index.
    registerGitCommand("intellijGit.stageAllTracked", async () => {
      try {
        // GitStageTrackedAction → performStageOperation: the documents saved first.
        const service = gitServiceManager.getGitService();
        await saveDocumentsForAction([service.workspaceRoot], "Staging Files");
        await service.git(["add", "-u"]);
      } catch (e) {
        void notifyError("Stage failed", errorText(e));
      }
      void refreshCommitPanel();
    }),
    // Vcs.CopyCurrentBranchName
    registerGitCommand("intellijGit.copyCurrentBranchName", async () => {
      const branch = await gitServiceManager.getGitService().getCurrentBranch().catch(() => "");
      if (branch && branch !== "HEAD") await vscode.env.clipboard.writeText(branch);
    }),

    // Vcs.Show.Shelf / Git.Show.Stash (VcsShowToolWindowTabAction): the Commit tool window's tab.
    registerGitCommand("intellijGit.showShelf", async () => {
      await vscode.commands.executeCommand("intellijGit.commitPanel.focus");
      await commitPanelProvider.showSavedWorkTab("shelf");
    }),
    registerGitCommand("intellijGit.saveToShelf", async () => {
      await commitPanelProvider.saveToShelf();
    }),
    registerGitCommand("intellijGit.showStash", async () => {
      await vscode.commands.executeCommand("intellijGit.commitPanel.focus");
      await commitPanelProvider.showSavedWorkTab("stash");
    }),
    // Git.Stash.Refresh (GitRefreshStashesAction).
    registerGitCommand("intellijGit.refreshStashes", () => commitPanelProvider.refreshStashes()),
    // CopyPathFromRepositoryRootProvider: paths relative to their repository root, one per line.
    registerGitCommand("intellijGit.copyPathFromRepositoryRoot", async (arg?: unknown, selected?: unknown) => {
      const targets = resolveFileTargets(arg, selected);
      if (targets.length > 0) await vscode.env.clipboard.writeText(targets.map((target) => target.relativePath).join("\n"));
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
      const config = vscode.workspace.getConfiguration("intellijGit");
      let method: UpdateMethod = config.get<string>("update.method", "merge") === "rebase" ? "rebase" : "merge";
      // VcsConfiguration.StandardOption.UPDATE: the Update Project dialog comes first.
      if (config.get<boolean>("update.showOptions", true) !== false) {
        await vscode.commands.executeCommand("intellijGit.gitLog.focus");
        const answer = await gitLogProvider.askUpdateOptions(method, service);
        if (!answer) return;
        method = answer.method;
        // GitUpdateOptionsPanel binds the choice to GitVcsSettings.updateMethod.
        await config.update("update.method", method, vscode.ConfigurationTarget.Global);
        if (answer.dontShowAgain) await config.update("update.showOptions", false, vscode.ConfigurationTarget.Global);
      }
      // GitUpdateProcess updates every root of the project.
      const project = projectRoots();
      const names = project ? shortRootNames(project.roots) : new Map<string, string>();
      const roots = project && project.roots.length > 1
        ? project.roots.map((root) => ({ service: project.service(root), name: names.get(root) ?? path.basename(root) }))
        : [{ service, name: path.basename(service.workspaceRoot) }];
      try {
        await updateProject({
          roots,
          method,
          saveChangesPolicy: config.get<string>("update.saveChangesPolicy", "shelve") === "stash" ? "stash" : "shelve",
          sync: roots.length > 1 && shouldExecuteOnAllRoots(context.workspaceState),
          shelve: async (rootService, files, name) => {
            const shelf = new ShelfManager(rootService, rootService.workspaceRoot);
            const entry = await shelf.shelveFiles(files, name);
            return { restore: () => shelf.unshelve(entry.id) };
          },
          // GitUpdateInfoAsLog: the commits of the updated ranges in the "Update Info" Log tab.
          showUpdateInfo: (ranges) => gitLogProvider.showUpdateInfo(ranges.map((range) => `${range.before}..${range.after}`), false, service),
          viewCommits: (ranges) => {
            void vscode.commands.executeCommand("intellijGit.gitLog.focus");
            gitLogProvider.showUpdateInfo(ranges.map((range) => `${range.before}..${range.after}`), true, service);
          },
        });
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
              // A folder's history is a filtered Log tab (VcsLogDirectoryHistoryProvider).
              if (filePathArg && typeof filePathArg !== "string" && isDirectoryPath(filePathArg.fsPath)) {
                gitLogProvider.showDirectoryHistory(filePath!, commandGitService);
                return;
              }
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
      // ShelveChangesAction (CheckinActionUtil.updateCommonCommitAction): hidden in the staging
      // area mode, GitStagingAreaCommitMode.isDefaultCommitActionDisabled.
      if (vscode.workspace.getConfiguration("intellijGit").get<boolean>("enableStagingArea", true)) return;
      try {
        const shelfManager = getShelfManager();
        // ShelveChangesAction: the documents saved before the changes are listed.
        await saveDocumentsForAction([gitService.workspaceRoot], "Shelve changes");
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
        const entries = shelfManager.getEntries().filter((entry) => !entry.deleted && !entry.recycled);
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
        // ShelveChanges.UnshelveWithDialog: the Unshelve Changes dialog of the list.
        await commitPanelProvider.showUnshelveDialog(picked.id, gitServiceManager.getGitService().workspaceRoot);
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
        // The last commit, by its hash: its message and its parent are of the same commit.
        const head = (await gitService.git(["rev-parse", "--verify", "HEAD^{commit}"])).trim();
        // GitUncommitAction.onSuccess: the commit's message goes to the commit message field.
        const message = (await gitService.git(["log", "-1", "--format=%B", head, "--"]).catch(() => "")).replace(/\s+$/, "");
        // uncommit checks again, holding the repository's lock, that `head` is HEAD (a commit
        // running now finishes first): refused when not, nothing is changed.
        await gitService.uncommit(head);
        vscode.window.showInformationMessage("Undo commit successful");
        if (message) commitPanelProvider.setCommitMessage(message);
        refreshGitLog();
        refreshCommitPanel();
      } catch (e: any) {
        if (e instanceof CommitNotLastError) {
          vscode.window.showErrorMessage("Cannot Undo Commit", { modal: true, detail: e.message });
          refreshGitLog();
        } else {
          vscode.window.showErrorMessage(`Uncommit failed: ${e.message}`);
        }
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
        // A root created inside the project is a new VCS root of it.
        void gitServiceManager.detectRepositoryRoots();
        refreshGitLog();
        refreshCommitPanel();
      } catch (e) {
        void notifyError("Git init failed", errorText(e));
      }
    }),

    // ── Configure remotes ──
    // Git.Configure.Remotes: the "Git Remotes" dialog (GitConfigureRemotesDialog) of the Git tool window.
    registerGitCommand("intellijGit.configureRemotes", () => vscode.commands.executeCommand("intellijGit.log.manageRemotes")),

    // ── IntelliJ Git dialogs (GitMergeDialog, GitTagDialog, GitResetDialog,
    //    GitRebaseDialog) live in the Git Log webview ──
    registerGitCommand("intellijGit.mergeBranch", () =>
      openGitDialog({ kind: "merge" }, gitServiceManager.getGitService()),
    ),
    // Git.CreateNewBranch (GitNewBranchDialog from HEAD).
    registerGitCommand("intellijGit.createBranch", () =>
      openGitDialog({ kind: "new-branch" }, gitServiceManager.getGitService())),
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
    // The Branches popup of several roots passes the roots of its common branches.
    registerGitCommand("intellijGit.checkoutRevision", (roots?: unknown) => {
      const services = Array.isArray(roots) && roots.every((root) => typeof root === "string")
        ? (roots as string[]).map((root) => gitServiceManager.getGitServiceByRoot(root))
        : undefined;
      return gitLogProvider.checkoutRevision(services?.[0] ?? gitServiceManager.getGitService(), services);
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
    // GitCreateWorkingTreeAction: the New Worktree dialog of the Git tool window.
    registerGitCommand("intellijGit.worktreeAdd", async () => {
      const service = gitServiceManager.getGitService();
      await vscode.commands.executeCommand("intellijGit.gitLog.focus");
      await gitLogProvider.runBranchAction({ type: "new-worktree-from-ref", ref: "" }, service);
    }),

    // ── Apply Patch ──
    // ApplyPatchAction: "Select Patch File", then the Apply Patch dialog; a
    // .patch file of the Project view (ChangesView.ApplyPatch.LangGroup) skips the chooser.
    registerGitCommand("intellijGit.applyPatch", async (uri?: vscode.Uri) => {
      let file = uri instanceof vscode.Uri ? uri : undefined;
      if (!file) {
        const fileUri = await vscode.window.showOpenDialog({
          canSelectFiles: true,
          canSelectFolders: false,
          canSelectMany: false,
          openLabel: "Select Patch File",
          filters: { Patches: ["patch", "diff"] },
        });
        file = fileUri?.[0];
      }
      if (!file) return;
      // The patch's bytes: the patched files' own encodings and line ends.
      let content: Buffer;
      try {
        content = fs.readFileSync(file.fsPath);
      } catch (e: any) {
        vscode.window.showErrorMessage(`Cannot read patch ${path.basename(file.fsPath)}: ${e?.message ?? e}`);
        return;
      }
      if (!isPatch(content)) {
        // VcsBundle patch.apply.not.patch.type.file.error.
        vscode.window.showErrorMessage(`Selected file ${file.fsPath} is not patch type file`);
        return;
      }
      await commitPanelProvider.showApplyPatchDialog(content, file.fsPath);
    }),
    // ApplyPatchFromClipboardAction.
    registerGitCommand("intellijGit.applyPatchFromClipboard", async () => {
      const content = await vscode.env.clipboard.readText();
      if (!isPatch(content)) {
        // VcsBundle patch.apply.not.patch.clipboard.
        vscode.window.showErrorMessage("Clipboard content is not a patch");
        return;
      }
      await commitPanelProvider.showApplyPatchDialog(content);
    }),
    // ChangesView.CreatePatch: "Create Patch from Local Changes…" for all changes.
    registerGitCommand("intellijGit.createPatchFromLocalChanges", async () => {
      await commitPanelProvider.createPatchFromLocalChanges();
    }),

    // ── Stash commands ──
    // IntelliJ Git.Stash: GitStashDialog (message, Keep index, Include untracked).
    registerGitCommand("intellijGit.stashChanges", () =>
      openGitDialog({ kind: "stash" }, gitServiceManager.getGitService()),
    ),
    // IntelliJ Git.Unstash: with the Stash tab available, GitStashUIHandler.showStashes(defaultRoot)
    // opens it on the first stash of the repository (GitUnstash.perform) instead of a dialog.
    registerGitCommand("intellijGit.unstashChanges", async () => {
      const service = gitServiceManager.getGitService();
      try {
        const stashes = await service.stashList();
        if (stashes.length === 0) {
          vscode.window.showInformationMessage("No stashes found");
          return;
        }
        await vscode.commands.executeCommand("intellijGit.commitPanel.focus");
        await commitPanelProvider.showSavedWorkTab("stash", service.workspaceRoot);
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
      if (!(await confirmAbort("merge", gitService.workspaceRoot))) return;
      try {
        await gitService.mergeAbort();
        vscode.window.showInformationMessage("Merge abort succeeded");
        refreshGitLog();
        refreshCommitPanel();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Merge abort failed: ${e.message}`);
      }
    }),
    registerGitCommand("intellijGit.rebaseContinue", () => continueRebase(gitServiceManager.getGitService())),
    registerGitCommand("intellijGit.rebaseAbort", async () => {
      if (!(await confirmAbort("rebase", gitService.workspaceRoot))) return;
      try {
        await gitService.rebaseAbort();
        clearPendingRebase(gitService.workspaceRoot);
        vscode.window.showInformationMessage("Abort rebase succeeded");
        refreshGitLog();
        refreshCommitPanel();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Abort rebase failed: ${e.message}`);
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
      if (!(await confirmAbort("cherry-pick", gitService.workspaceRoot))) return;
      try {
        await gitService.cherryPickAbort();
        vscode.window.showInformationMessage("Cherry-pick abort succeeded");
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
      if (!(await confirmAbort("revert", gitService.workspaceRoot))) return;
      try {
        await gitService.revertAbort();
        vscode.window.showInformationMessage("Revert abort succeeded");
      } catch (e: any) {
        vscode.window.showErrorMessage(`Revert abort failed: ${e?.message ?? e}`);
      } finally {
        refreshGitLog();
        refreshCommitPanel();
      }
    }),
    registerGitCommand("intellijGit.resolveConflicts", () => commitPanelProvider.showConflictsDialog()),

    // ── Vcs.ShowHistoryForBlock: the History for Selection window (VcsSelectionHistoryDialog) ──
    registerGitCommand(
      "intellijGit.showBlockHistory",
      async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) return;
        const document = editor.document;
        const service = gitServiceManager.getGitService(document.uri);
        // VcsSelection: the lines of the selection's start and end offsets (the caret line without one).
        const startLine = Math.min(editor.selection.start.line, editor.selection.end.line);
        const endLine = Math.max(editor.selection.start.line, editor.selection.end.line);
        let modified = Date.now() / 1000;
        try {
          if (document.uri.scheme === "file" && !document.isDirty) modified = fs.statSync(document.uri.fsPath).mtimeMs / 1000;
        } catch {
          // A missing file keeps "now".
        }
        SelectionHistoryPanel.show(context.extensionUri, {
          service,
          filePath: getRelativePathForUri(document.uri),
          text: document.getText(),
          startLine,
          endLine,
          modified,
        }, {
          memento: context.workspaceState,
          dateFormat: () => vscode.workspace.getConfiguration("intellijGit").get<GitLogDateFormat>("dateFormat", "relative"),
          showInLog: async (logService, hash) => {
            await vscode.commands.executeCommand("intellijGit.gitLog.focus");
            await gitLogProvider.selectCommit(hash, logService);
          },
          showAffectedFiles: (affectedService, hash) => void showChangesInRevision(affectedService, hash),
        });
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
    // GitUnshallowRepositoryAction: no confirmation, a background fetch --unshallow
    // (action.Git.Unshallow.progress.title), then unshallow.repository.notification.success.title.
    registerGitCommand("intellijGit.unshallow", async () => {
      try {
        const isShallow = await gitService.isShallow();
        if (!isShallow) {
          vscode.window.showInformationMessage("Repository is not shallow — already has full history.");
          return;
        }
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Unshallowing repository…",
          },
          async () => {
            await gitService.unshallow();
          },
        );
        vscode.window.showInformationMessage("The repository was converted to a complete one");
        refreshGitLog();
      } catch (e) {
        void notifyError("Failed to unshallow repository", errorText(e));
      }
    }),
  );

  // Show Repository at Revision: the "Repositories" tool window.
  registerRepositoryBrowser(context);

  // Change markers, file status colors, the merge/rebase widget and the conflict action of
  // editors, from the statuses the Commit view loads.
  registerVcsEditorIntegration(context, {
    manager: gitServiceManager,
    getActiveGitService: () => gitServiceManager.getActiveGitService(),
    onDidLoadStatus: (listener) => commitPanelProvider.onDidLoadStatus(listener),
    onIndexChanged: () => {
      contentProvider.refresh();
      void refreshCommitPanel();
    },
  });
  context.subscriptions.push(
    // MergeConflictResolveUtil editor notification (editor title and the conflicted file's banner):
    // "Resolve conflicts…" opens the merge window.
    registerGitCommand("intellijGit.resolveFileConflicts", async (arg?: unknown) => {
      const uri = isUri(arg) ? arg : vscode.window.activeTextEditor?.document.uri;
      const target = uri ? conflictCodeLens.resolve(uri) : undefined;
      if (!target) return;
      await showMergeWindowForFile(context, target.service, target.relativePath);
      conflictCodeLens.refresh();
      void refreshCommitPanel();
    }),
  );
  void refreshCommitPanel();
  // Git Log view "⋯" menu: the actions of the Log toolbar's former More Actions popup.
  const runLogMenuAction = async (action: GitLogMenuAction) => {
    const service = gitServiceManager.getGitService();
    await vscode.commands.executeCommand("intellijGit.gitLog.focus");
    gitLogProvider.postToWebview({ type: "log-menu-action", action }, service);
  };
  context.subscriptions.push(
    registerGitCommand("intellijGit.log.manageRemotes", () => runLogMenuAction("manageRemotes")),
    registerGitCommand("intellijGit.log.newBranch", () => runLogMenuAction("newBranch")),
    registerGitCommand("intellijGit.log.saveFilter", () => runLogMenuAction("saveFilter")),
    registerGitCommand("intellijGit.log.loadFilter", () => runLogMenuAction("loadFilter")),
    registerGitCommand("intellijGit.log.clearFilters", () => runLogMenuAction("clearFilters")),
    registerGitCommand("intellijGit.log.stashes", () => runLogMenuAction("stashes")),
    registerGitCommand("intellijGit.log.worktrees", () => runLogMenuAction("worktrees")),
    registerGitCommand("intellijGit.log.submodules", () => runLogMenuAction("submodules")),
    registerGitCommand("intellijGit.log.gpgSigning", () => runLogMenuAction("gpgSigning")),
  );

  context.subscriptions.push(blameProvider);
}

export function deactivate(): void {
  // Cleanup handled by disposables
}
