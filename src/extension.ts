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
import { ShelfManager } from "./git/ShelfManager";

let gitServiceManager: GitServiceManager;
let gitService: GitService;
let blameProvider: BlameDecorationProvider;

export function activate(context: vscode.ExtensionContext): void {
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

  const getShelfManager = (): ShelfManager =>
    new ShelfManager(gitService, gitService.workspaceRoot);

  const getRelativePathForUri = (uri: vscode.Uri): string => {
    gitServiceManager.setPreferredWorkspaceRootForUri(uri);
    const workspaceRoot = gitService.workspaceRoot;
    return path.relative(workspaceRoot, uri.fsPath).replace(/\\/g, "/");
  };

  // Register content provider for viewing files at revisions
  const contentProvider = new GitFileContentProvider(gitServiceManager);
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
  );
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      CommitPanelProvider.viewType,
      commitPanelProvider,
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
  );

  let refsRefreshTimeout: ReturnType<typeof setTimeout> | undefined;
  const debouncedFullRefresh = () => {
    if (refsRefreshTimeout) {
      clearTimeout(refsRefreshTimeout);
    }
    refsRefreshTimeout = setTimeout(() => {
      gitLogProvider.refresh();
      commitPanelProvider.refresh();
    }, 300);
  };

  const gitWatchDisposables: Array<{ dispose(): void }> = [];
  const gitFileFilter = (filename: string | null) => {
    if (!filename) {
      return;
    }
    const normalized = filename.replace(/\\/g, "/");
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
      const gitDir = path.join(workspaceRoot, ".git");
      if (!fs.existsSync(gitDir)) {
        continue;
      }
      try {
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
      gitLogProvider.refresh();
      commitPanelProvider.refresh();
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
      commitPanelProvider.refresh();
    }, 500);
  };
  workingTreeWatcher.onDidChange(debouncedStatusRefresh);
  workingTreeWatcher.onDidCreate(debouncedStatusRefresh);
  workingTreeWatcher.onDidDelete(debouncedStatusRefresh);
  context.subscriptions.push(workingTreeWatcher);
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      gitServiceManager.setPreferredWorkspaceRootForUri(editor?.document.uri);
      gitLogProvider.refresh();
      commitPanelProvider.refresh();
    }),
  );

  // Register commands
  context.subscriptions.push(
    vscode.commands.registerCommand("intellijGit.openLog", () => {
      vscode.commands.executeCommand("intellijGit.gitLog.focus");
    }),
    vscode.commands.registerCommand("intellijGit.refreshLog", () => {
      gitLogProvider.refresh();
    }),
    vscode.commands.registerCommand("intellijGit.commit", () => {
      vscode.commands.executeCommand("intellijGit.commitPanel.focus");
    }),
    vscode.commands.registerCommand("intellijGit.commitAndPush", () => {
      void (async () => {
        const initialValue = await gitService.getCommitMessageTemplate();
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
        try {
          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: "Committing and pushing...",
            },
            async () => {
              await gitService.commit(message);
              await gitService.push();
            },
          );
          vscode.window.showInformationMessage("Commit and push complete");
          gitLogProvider.refresh();
          commitPanelProvider.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Commit & Push failed: ${e.message}`);
        }
      })();
    }),
    vscode.commands.registerCommand("intellijGit.toggleBlame", () => {
      blameProvider.toggle();
      vscode.window.showInformationMessage(
        `Git Blame ${blameProvider.enabled ? "enabled" : "disabled"}`,
      );
    }),
    vscode.commands.registerCommand(
      "intellijGit.showFileHistory",
      async (filePathArg?: string) => {
        try {
          // Programmatic invocation (from CompareBranchesPanel etc.) passes
          // the path explicitly; the keybinding/menu invocation falls back to
          // the active editor.
          let filePath = filePathArg;
          if (!filePath) {
            const editor = vscode.window.activeTextEditor;
            if (!editor) return;
            filePath = getRelativePathForUri(editor.document.uri);
          }
          await vscode.commands.executeCommand("intellijGit.gitLog.focus");
          await gitLogProvider.showFileHistory(filePath);
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Show file history failed: ${e?.message ?? e}`,
          );
        }
      },
    ),
    vscode.commands.registerCommand("intellijGit.fetch", async () => {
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
        gitLogProvider.refresh();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Fetch failed: ${e.message}`);
      }
    }),
    vscode.commands.registerCommand("intellijGit.pull", async () => {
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
        gitLogProvider.refresh();
        commitPanelProvider.refresh();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Pull failed: ${e.message}`);
      }
    }),
    vscode.commands.registerCommand("intellijGit.push", async () => {
      const option = await vscode.window.showQuickPick(
        ["Push", "Push (Force with Lease)", "Push & Set Upstream"],
        { placeHolder: "Push options" },
      );
      if (!option) return;
      try {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Pushing...",
          },
          async () => {
            switch (option) {
              case "Push":
                await gitService.push();
                break;
              case "Push (Force with Lease)":
                await gitService.push(undefined, undefined, true);
                break;
              case "Push & Set Upstream": {
                const branch = await gitService.getCurrentBranch();
                const remotes = await gitService.getRemotes();
                if (!remotes.length) {
                  throw new Error("No git remotes configured");
                }
                // Mirror provider logic: honour existing upstream tracking
                const { branches } = await gitService.getBranches();
                const branchInfo = branches.find(
                  (b) => b.name === branch && !b.remote,
                );
                const upstreamStr = branchInfo?.upstream;
                let remote: string;
                let remoteBranch: string;
                if (upstreamStr) {
                  const slash = upstreamStr.indexOf("/");
                  remote = slash > 0 ? upstreamStr.slice(0, slash) : remotes[0];
                  remoteBranch = slash > 0 ? upstreamStr.slice(slash + 1) : branch;
                } else {
                  remote = remotes[0];
                  remoteBranch = branch;
                }
                await gitService.pushBranch(remote, branch, false, true, remoteBranch);
                break;
              }
            }
          },
        );
        vscode.window.showInformationMessage("Push complete");
        gitLogProvider.refresh();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Push failed: ${e.message}`);
      }
    }),
    vscode.commands.registerCommand("intellijGit.shelveChanges", () => {
      void (async () => {
        try {
          const shelfManager = getShelfManager();
          const { staged, unstaged } = await gitService.getStatus();
          const changes = [...staged, ...unstaged];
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
          gitLogProvider.refresh();
          commitPanelProvider.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Shelve failed: ${e.message}`);
        }
      })();
    }),
    vscode.commands.registerCommand("intellijGit.unshelveChanges", () => {
      void (async () => {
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
          gitLogProvider.refresh();
          commitPanelProvider.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Unshelve failed: ${e.message}`);
        }
      })();
    }),
    vscode.commands.registerCommand(
      "intellijGit.openCommitInLog",
      async (args: { hash: string }) => {
        if (!args?.hash) return;
        await vscode.commands.executeCommand("intellijGit.gitLog.focus");
        await gitLogProvider.selectCommit(args.hash);
      },
    ),

    // ── Uncommit command ──
    vscode.commands.registerCommand("intellijGit.uncommit", async () => {
      try {
        await gitService.uncommit();
        vscode.window.showInformationMessage(
          "Last commit undone, changes preserved",
        );
        gitLogProvider.refresh();
        commitPanelProvider.refresh();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Uncommit failed: ${e.message}`);
      }
    }),

    // ── Clone repository ──
    vscode.commands.registerCommand("intellijGit.cloneRepository", async () => {
      const url = await vscode.window.showInputBox({
        title: "Clone Repository",
        prompt: "Enter repository URL",
        placeHolder: "https://github.com/user/repo.git",
        validateInput: (v) => (v.trim() ? undefined : "URL cannot be empty"),
      });
      if (!url) return;

      const preferredRoot = gitServiceManager.resolveWorkspaceRoot();
      const defaultDir = preferredRoot
        ? path.dirname(preferredRoot)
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
      const shallow = await vscode.window.showQuickPick(
        [
          { label: "Full Clone", shallow: false },
          { label: "Shallow Clone (--depth 1)", shallow: true },
        ],
        { placeHolder: "Clone depth" },
      );
      if (!shallow) return;

      try {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Cloning ${url}...`,
          },
          async () => {
            await gitService.cloneRepo(url.trim(), directory, shallow.shallow);
          },
        );
        const openChoice = await vscode.window.showInformationMessage(
          `Cloned to ${directory}`,
          "Open",
          "Open in New Window",
        );
        if (openChoice === "Open") {
          await vscode.commands.executeCommand(
            "vscode.openFolder",
            vscode.Uri.file(directory),
            false,
          );
        } else if (openChoice === "Open in New Window") {
          await vscode.commands.executeCommand(
            "vscode.openFolder",
            vscode.Uri.file(directory),
            true,
          );
        }
      } catch (e: any) {
        vscode.window.showErrorMessage(`Clone failed: ${e.message}`);
      }
    }),

    // ── Init repository ──
    vscode.commands.registerCommand("intellijGit.initRepository", async () => {
      try {
        await gitService.initRepo();
        vscode.window.showInformationMessage("Git repository initialized");
        gitLogProvider.refresh();
        commitPanelProvider.refresh();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Init failed: ${e.message}`);
      }
    }),

    // ── Configure remotes ──
    vscode.commands.registerCommand(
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
          gitLogProvider.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Configure remotes failed: ${e.message}`,
          );
        }
      },
    ),

    // ── Merge dialog ──
    vscode.commands.registerCommand("intellijGit.mergeBranch", async () => {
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
        gitLogProvider.refresh();
        commitPanelProvider.refresh();
      } catch (e: any) {
        if (e.message?.toLowerCase().includes("conflict")) {
          vscode.window.showWarningMessage(
            "Merge conflicts detected. Please resolve them.",
          );
        } else {
          vscode.window.showErrorMessage(`Merge failed: ${e.message}`);
        }
        gitLogProvider.refresh();
        commitPanelProvider.refresh();
      }
    }),

    // ── Create Tag ──
    vscode.commands.registerCommand("intellijGit.createTag", async () => {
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
        gitLogProvider.refresh();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Create tag failed: ${e.message}`);
      }
    }),

    // ── Reset HEAD ──
    vscode.commands.registerCommand("intellijGit.resetHead", async () => {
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
        gitLogProvider.refresh();
        commitPanelProvider.refresh();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Reset failed: ${e.message}`);
      }
    }),

    // ── Bisect ──
    vscode.commands.registerCommand("intellijGit.bisectStart", async () => {
      const bad = await vscode.window.showInputBox({
        title: "Bisect Start",
        prompt: "Bad commit (leave empty for HEAD)",
        placeHolder: "HEAD",
      });
      if (bad === undefined) return;
      const good = await vscode.window.showInputBox({
        title: "Bisect Start",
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
        gitLogProvider.refresh();
        commitPanelProvider.refresh();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Bisect start failed: ${e.message}`);
      }
    }),

    vscode.commands.registerCommand("intellijGit.bisectGood", async () => {
      try {
        const output = await gitService.bisectGood();
        vscode.window.showInformationMessage(output.trim().substring(0, 200));
        gitLogProvider.refresh();
        commitPanelProvider.refresh();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Bisect good failed: ${e.message}`);
      }
    }),

    vscode.commands.registerCommand("intellijGit.bisectBad", async () => {
      try {
        const output = await gitService.bisectBad();
        vscode.window.showInformationMessage(output.trim().substring(0, 200));
        gitLogProvider.refresh();
        commitPanelProvider.refresh();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Bisect bad failed: ${e.message}`);
      }
    }),

    vscode.commands.registerCommand("intellijGit.bisectReset", async () => {
      try {
        await gitService.bisectReset();
        vscode.window.showInformationMessage("Bisect session ended");
        gitLogProvider.refresh();
        commitPanelProvider.refresh();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Bisect reset failed: ${e.message}`);
      }
    }),

    // ── Submodule ──
    vscode.commands.registerCommand("intellijGit.submoduleUpdate", async () => {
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
        gitLogProvider.refresh();
        commitPanelProvider.refresh();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Submodule update failed: ${e.message}`);
      }
    }),

    // ── Worktree ──
    vscode.commands.registerCommand("intellijGit.worktreeAdd", async () => {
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
        gitLogProvider.refresh();
        commitPanelProvider.refresh();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Add worktree failed: ${e.message}`);
      }
    }),

    // ── Apply Patch ──
    vscode.commands.registerCommand("intellijGit.applyPatch", async () => {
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
        gitLogProvider.refresh();
        commitPanelProvider.refresh();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Apply patch failed: ${e.message}`);
      }
    }),

    // ── Stash commands ──
    vscode.commands.registerCommand("intellijGit.stashChanges", async () => {
      const msg = await vscode.window.showInputBox({
        prompt: "Stash message (optional)",
        placeHolder: "Enter stash message",
      });
      if (msg === undefined) return;
      try {
        await gitService.stashPush(msg || undefined);
        vscode.window.showInformationMessage("Changes stashed");
        commitPanelProvider.refresh();
        gitLogProvider.refresh();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Stash failed: ${e.message}`);
      }
    }),
    vscode.commands.registerCommand("intellijGit.unstashChanges", async () => {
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
        }));
        const picked = await vscode.window.showQuickPick(items, {
          placeHolder: "Select stash to pop",
        });
        if (!picked) return;
        await gitService.stashPop(picked.index);
        vscode.window.showInformationMessage("Stash popped");
        commitPanelProvider.refresh();
        gitLogProvider.refresh();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Unstash failed: ${e.message}`);
      }
    }),

    // ── Merge / Rebase / Cherry-pick abort ──
    vscode.commands.registerCommand("intellijGit.completeMerge", async () => {
      try {
        await gitService.completeMerge();
        vscode.window.showInformationMessage("Merge commit created");
        gitLogProvider.refresh();
        commitPanelProvider.refresh();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Complete merge failed: ${e.message}`);
      }
    }),
    vscode.commands.registerCommand("intellijGit.mergeAbort", async () => {
      try {
        await gitService.mergeAbort();
        vscode.window.showInformationMessage("Merge aborted");
        gitLogProvider.refresh();
        commitPanelProvider.refresh();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Merge abort failed: ${e.message}`);
      }
    }),
    vscode.commands.registerCommand("intellijGit.rebaseContinue", async () => {
      try {
        await gitService.rebaseContinue();
        vscode.window.showInformationMessage("Rebase continued");
        gitLogProvider.refresh();
        commitPanelProvider.refresh();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Rebase continue failed: ${e.message}`);
      }
    }),
    vscode.commands.registerCommand("intellijGit.rebaseAbort", async () => {
      try {
        await gitService.rebaseAbort();
        vscode.window.showInformationMessage("Rebase aborted");
        gitLogProvider.refresh();
        commitPanelProvider.refresh();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Rebase abort failed: ${e.message}`);
      }
    }),
    vscode.commands.registerCommand("intellijGit.rebaseSkip", async () => {
      try {
        await gitService.rebaseSkip();
        vscode.window.showInformationMessage("Rebase step skipped");
        gitLogProvider.refresh();
        commitPanelProvider.refresh();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Rebase skip failed: ${e.message}`);
      }
    }),
    vscode.commands.registerCommand(
      "intellijGit.cherryPickContinue",
      async () => {
        try {
          await gitService.cherryPickContinue();
          vscode.window.showInformationMessage("Cherry-pick continued");
          gitLogProvider.refresh();
          commitPanelProvider.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Cherry-pick continue failed: ${e.message}`,
          );
        }
      },
    ),
    vscode.commands.registerCommand("intellijGit.cherryPickAbort", async () => {
      try {
        await gitService.cherryPickAbort();
        vscode.window.showInformationMessage("Cherry-pick aborted");
        gitLogProvider.refresh();
        commitPanelProvider.refresh();
      } catch (e: any) {
        vscode.window.showErrorMessage(
          `Cherry-pick abort failed: ${e.message}`,
        );
      }
    }),

    // ── Show block history (line history) ──
    vscode.commands.registerCommand(
      "intellijGit.showBlockHistory",
      async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) return;
        const filePath = getRelativePathForUri(editor.document.uri);
        const selection = editor.selection;
        const startLine = selection.start.line + 1;
        const endLine =
          selection.end.character === 0 && !selection.isSingleLine
            ? selection.end.line
            : selection.end.line + 1;
        await vscode.commands.executeCommand("intellijGit.gitLog.focus");
        gitLogProvider.postToWebview({
          type: "file-history-mode",
          filePath: `${filePath} (L${startLine}-L${endLine})`,
          historyFilePath: filePath,
          blockRange: { startLine, endLine },
          commits: [],
        });
        await gitLogProvider.handleBlockHistory(filePath, startLine, endLine);
      },
    ),

    // ── Cleanup merged branches ──
    vscode.commands.registerCommand(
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
          gitLogProvider.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Cleanup failed: ${e.message}`);
        }
      },
    ),

    // ── Unshallow repository ──
    vscode.commands.registerCommand("intellijGit.unshallow", async () => {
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
        gitLogProvider.refresh();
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
