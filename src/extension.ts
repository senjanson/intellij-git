import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { GitService } from "./git/GitService";
import {
  GitServiceManager,
  createGitServiceProxy,
} from "./git/GitServiceManager";
import { GitLogPanelProvider } from "./providers/GitLogPanelProvider";
import { CommitPanelProvider } from "./providers/CommitPanelProvider";
import { BlameDecorationProvider } from "./providers/BlameDecorationProvider";
import { GitFileContentProvider } from "./providers/GitFileContentProvider";
import { reportSequencerResult } from "./providers/sequencerNotifications";
import { ShelfManager } from "./git/ShelfManager";
import { resolveGitCommonDir, resolveGitDir } from "./git/GitPaths";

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
        const url = await vscode.window.showInputBox({
          title: "Clone Repository",
          prompt: "Enter repository URL",
          placeHolder: "https://github.com/user/repo.git",
          validateInput: (value) =>
            value.trim() ? undefined : "URL cannot be empty",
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
            .replace(/\.git$/, "")
            .split("/")
            .pop() || "repo";
        const destUri = await vscode.window.showOpenDialog({
          canSelectFiles: false,
          canSelectFolders: true,
          canSelectMany: false,
          openLabel: "Select Destination Folder",
          defaultUri: vscode.Uri.file(defaultDir),
        });
        if (!destUri || destUri.length === 0) return;

        const directory = path.join(destUri[0].fsPath, repoName);
        const cloneDepth = await vscode.window.showQuickPick(
          [
            { label: "Full Clone", shallow: false },
            { label: "Shallow Clone (--depth 1)", shallow: true },
          ],
          { placeHolder: "Clone depth" },
        );
        if (!cloneDepth) return;

        try {
          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: `Cloning ${url}...`,
            },
            async () => {
              const cloneService = new GitService(destUri[0].fsPath);
              await cloneService.cloneRepo(
                url.trim(),
                directory,
                cloneDepth.shallow,
              );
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

  // Register content provider for viewing files at revisions
  const contentProvider = new GitFileContentProvider(gitServiceManager);
  context.subscriptions.push(contentProvider);
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(
      GitFileContentProvider.scheme,
      contentProvider,
    ),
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
  commitPanelProvider.setPushDialogOpener(openPushDialog);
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
    try { await gitLogProvider.refresh(); }
    catch (error) { console.warn("[IntelliJ Git] Log refresh failed:", error); }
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
      blameProvider.refresh();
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
    registerGitCommand("intellijGit.toggleBlame", () => {
      blameProvider.toggle();
      vscode.window.showInformationMessage(
        `Git Blame ${blameProvider.enabled ? "enabled" : "disabled"}`,
      );
    }),
    registerGitCommand(
      "intellijGit.showFileHistory",
      async (filePathArg?: string | vscode.Uri, workspaceRootArg?: string) => {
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
            title: "Fetching...",
          },
          async () => {
            await gitService.fetch();
          },
        );
        vscode.window.showInformationMessage("Fetch complete");
        refreshGitLog();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Fetch failed: ${e.message}`);
      }
    }),
    registerGitCommand("intellijGit.pull", async () => {
      const strategy = await vscode.window.showQuickPick(
        ["Merge (default)", "Rebase"],
        { placeHolder: "Pull strategy" },
      );
      if (!strategy) return;
      const rebase = strategy === "Rebase";
      try {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Pulling...",
          },
          async () => {
            await gitService.pull(rebase ? "rebase" : "merge");
          },
        );
        vscode.window.showInformationMessage("Pull complete");
        refreshGitLog();
        refreshCommitPanel();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Pull failed: ${e.message}`);
      }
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
    registerGitCommand("intellijGit.initRepository", async () => {
      try {
        // IntelliJ GitInit: warn before creating a nested root.
        if (await gitService.isGitRepo()) {
          const choice = await vscode.window.showWarningMessage(
            "Git Init",
            {
              modal: true,
              detail: `The selected directory ${gitService.workspaceRoot} is already under Git.\nAre you sure that you want to create a new VCS root?`,
            },
            "Yes",
          );
          if (choice !== "Yes") return;
        }
        await gitService.initRepo();
        installGitDirWatchers();
        vscode.window.showInformationMessage("Git repository initialized");
        refreshGitLog();
        refreshCommitPanel();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Init failed: ${e.message}`);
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

    // ── Merge dialog ──
    registerGitCommand("intellijGit.mergeBranch", async () => {
      try {
        const { branches } = await gitService.getBranches();
        const current = await gitService.getCurrentBranch();
        const otherBranches = branches
          .filter((b) => b.name !== current)
          .map((b) => ({
            label: b.name,
            description: b.remote ? "remote" : "local",
          }));

        const picked = await vscode.window.showQuickPick(otherBranches, {
          placeHolder: "Select branch to merge into current",
        });
        if (!picked) return;

        const strategy = await vscode.window.showQuickPick(
          [
            { label: "Merge (default)", value: "default" as const },
            { label: "No Fast-Forward (--no-ff)", value: "no-ff" as const },
            { label: "Squash Merge", value: "squash" as const },
            { label: "Fast-Forward Only", value: "ff-only" as const },
          ],
          { placeHolder: "Merge strategy" },
        );
        if (!strategy) return;

        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Merging '${picked.label}'...`,
          },
          async () => {
            await gitService.mergeBranchWithStrategy(
              picked.label,
              strategy.value,
            );
          },
        );
        vscode.window.showInformationMessage(
          `Merged '${picked.label}' (${strategy.label})`,
        );
        refreshGitLog();
        refreshCommitPanel();
      } catch (e: any) {
        // Git reports conflicts on stdout and leaves MERGE_HEAD behind; ask
        // the repository rather than parsing (possibly localized) output.
        const conflicted =
          gitService.getOperationState().type === "merge" ||
          /\bCONFLICT\b/.test(e?.message ?? "");
        if (conflicted) {
          vscode.window.showWarningMessage(
            "Merge conflicts detected. Please resolve them.",
          );
        } else {
          vscode.window.showErrorMessage(`Merge failed: ${e.message}`);
        }
        refreshGitLog();
        refreshCommitPanel();
      }
    }),

    // ── Create Tag ──
    registerGitCommand("intellijGit.createTag", async () => {
      const name = await vscode.window.showInputBox({
        title: "Create Tag",
        prompt: "Enter tag name",
        placeHolder: "v1.0.0",
        validateInput: (v) =>
          v.trim() ? undefined : "Tag name cannot be empty",
      });
      if (!name) return;
      const tagType = await vscode.window.showQuickPick(
        ["Lightweight Tag", "Annotated Tag"],
        { placeHolder: "Tag type" },
      );
      if (!tagType) return;

      try {
        if (tagType === "Annotated Tag") {
          const msg = await vscode.window.showInputBox({
            title: "Tag Message",
            prompt: "Enter tag message",
          });
          if (msg === undefined) return;
          await gitService.createAnnotatedTag(name.trim(), "HEAD", msg);
        } else {
          await gitService.createTag(name.trim(), "HEAD");
        }
        vscode.window.showInformationMessage(`Created tag '${name.trim()}'`);
        refreshGitLog();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Create tag failed: ${e.message}`);
      }
    }),

    // ── Reset HEAD ──
    registerGitCommand("intellijGit.resetHead", async () => {
      const mode = await vscode.window.showQuickPick(
        [
          {
            label: "Soft",
            description: "Keep all changes staged",
            value: "soft" as const,
          },
          {
            label: "Mixed (default)",
            description: "Keep changes but unstage them",
            value: "mixed" as const,
          },
          {
            label: "Hard",
            description: "Discard all changes",
            value: "hard" as const,
          },
          {
            label: "Keep",
            description: "Reset but keep local changes",
            value: "keep" as const,
          },
        ],
        { placeHolder: "Select reset mode" },
      );
      if (!mode) return;

      const ref = await vscode.window.showInputBox({
        title: "Reset HEAD",
        prompt: "Target commit (hash, branch, or HEAD~N)",
        value: "HEAD~1",
        placeHolder: "HEAD~1",
      });
      if (!ref) return;

      if (mode.value === "hard") {
        const confirm = await vscode.window.showWarningMessage(
          `Hard reset to ${ref}? All uncommitted changes will be LOST!`,
          { modal: true },
          "Reset",
        );
        if (confirm !== "Reset") return;
      }

      try {
        if (mode.value === "keep") {
          await gitService.resetToCommitKeep(ref.trim());
        } else {
          await gitService.resetToCommit(ref.trim(), mode.value);
        }
        vscode.window.showInformationMessage(`Reset to ${ref} (${mode.label})`);
        refreshGitLog();
        refreshCommitPanel();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Reset failed: ${e.message}`);
      }
    }),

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
    registerGitCommand("intellijGit.stashChanges", async () => {
      const msg = await vscode.window.showInputBox({
        prompt: "Stash message (optional)",
        placeHolder: "Enter stash message",
      });
      if (msg === undefined) return;
      try {
        await gitService.stashPush(msg || undefined);
        vscode.window.showInformationMessage("Changes stashed");
        refreshCommitPanel();
        refreshGitLog();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Stash failed: ${e.message}`);
      }
    }),
    registerGitCommand("intellijGit.unstashChanges", async () => {
      try {
        const stashes = await gitService.stashList();
        if (stashes.length === 0) {
          vscode.window.showInformationMessage("No stashes found");
          return;
        }
        const items = stashes.map((s) => ({
          label: s.message || `stash@{${s.index}}`,
          description: s.date,
          index: s.index,
          hash: s.hash,
        }));
        const picked = await vscode.window.showQuickPick(items, {
          placeHolder: "Select stash to pop",
        });
        if (!picked) return;
        await gitService.stashPop(picked.index, picked.hash);
        vscode.window.showInformationMessage("Stash popped");
        refreshCommitPanel();
        refreshGitLog();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Unstash failed: ${e.message}`);
      }
    }),

    // ── Merge / Rebase / Cherry-pick abort ──
    registerGitCommand("intellijGit.completeMerge", async () => {
      try {
        await gitService.completeMerge();
        vscode.window.showInformationMessage("Merge commit created");
        refreshGitLog();
        refreshCommitPanel();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Complete merge failed: ${e.message}`);
      }
    }),
    vscode.commands.registerCommand("intellijGit.applyMergeResult", (resource?: unknown) =>
      commitPanelProvider.applyMergeResult(resource),
    ),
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
    registerGitCommand("intellijGit.rebaseContinue", async () => {
      try {
        await gitService.rebaseContinue();
        await reportSequencerResult(gitService, "Rebase");
      } catch (e: any) {
        await reportSequencerResult(gitService, "Rebase", e);
      } finally {
        refreshGitLog();
        refreshCommitPanel();
      }
    }),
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
    registerGitCommand(
      "intellijGit.cherryPickContinue",
      async () => {
        try {
          await gitService.cherryPickContinue();
          await reportSequencerResult(gitService, "Cherry-pick");
        } catch (e: any) {
          await reportSequencerResult(gitService, "Cherry-pick", e);
        } finally {
          refreshGitLog();
          refreshCommitPanel();
        }
      },
    ),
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
            title: "Fetching full history...",
          },
          async () => {
            await gitService.unshallow();
          },
        );
        vscode.window.showInformationMessage("Repository successfully unshallowed");
        refreshGitLog();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Unshallow failed: ${e.message}`);
      }
    }),
  );

  // Enable blame if configured
  const config = vscode.workspace.getConfiguration("intellijGit");
  if (config.get<boolean>("blameEnabled")) {
    blameProvider.enable();
  }

  context.subscriptions.push(blameProvider);
}

export function deactivate(): void {
  // Cleanup handled by disposables
}
