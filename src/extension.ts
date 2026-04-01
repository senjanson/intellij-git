import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { GitService } from "./git/GitService";
import { GitLogPanelProvider } from "./providers/GitLogPanelProvider";
import { CommitPanelProvider } from "./providers/CommitPanelProvider";
import { BlameDecorationProvider } from "./providers/BlameDecorationProvider";
import { GitFileContentProvider } from "./providers/GitFileContentProvider";
import { ShelfManager } from "./git/ShelfManager";

let gitService: GitService;
let blameProvider: BlameDecorationProvider;
let shelfManager: ShelfManager;

export function activate(context: vscode.ExtensionContext): void {
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!workspaceRoot) {
    return;
  }

  gitService = new GitService(workspaceRoot);
  blameProvider = new BlameDecorationProvider(gitService);
  shelfManager = new ShelfManager(gitService, workspaceRoot);
  void vscode.commands.executeCommand("setContext", "intellijGitFocus", false);

  // Register content provider for viewing files at revisions
  const contentProvider = new GitFileContentProvider(gitService);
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

  // Watch .git directory via Node.js fs.watch (recursive) — more reliable than VS Code's
  // createFileSystemWatcher for .git internals on macOS/Windows.
  // Mirrors IntelliJ GitRepositoryUpdater: reacts to HEAD, refs/heads, refs/remotes, packed-refs.
  const gitDir = path.join(workspaceRoot, ".git");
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

  if (fs.existsSync(gitDir)) {
    const gitDirWatcher = fs.watch(
      gitDir,
      { recursive: true },
      (_event, filename) => {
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
      },
    );
    context.subscriptions.push({ dispose: () => gitDirWatcher.close() });
  }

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
          vscode.window.showErrorMessage(
            `Commit & Push failed: ${e.message}`,
          );
        }
      })();
    }),
    vscode.commands.registerCommand("intellijGit.toggleBlame", () => {
      blameProvider.toggle();
      vscode.window.showInformationMessage(
        `Git Blame ${blameProvider.enabled ? "enabled" : "disabled"}`,
      );
    }),
    vscode.commands.registerCommand("intellijGit.showFileHistory", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        return;
      }
      const filePath = vscode.workspace.asRelativePath(editor.document.uri);
      await vscode.commands.executeCommand("intellijGit.gitLog.focus");
      // Small delay to ensure webview is ready
      setTimeout(() => {
        gitLogProvider.showFileHistory(filePath);
      }, 300);
    }),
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
                await gitService.push("origin", branch, false);
                await gitService.setUpstream(branch, `origin/${branch}`);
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
        setTimeout(() => {
          gitLogProvider.selectCommit(args.hash);
        }, 300);
      },
    ),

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
        const filePath = vscode.workspace.asRelativePath(editor.document.uri);
        const selection = editor.selection;
        const startLine = selection.start.line + 1;
        const endLine = selection.end.line + 1;
        await vscode.commands.executeCommand("intellijGit.gitLog.focus");
        setTimeout(() => {
          gitLogProvider.postToWebview({
            type: "file-history-mode",
            filePath: `${filePath} (L${startLine}-L${endLine})`,
            commits: [],
          } as any);
          // Trigger actual block history fetch
          gitLogProvider.handleBlockHistory(filePath, startLine, endLine);
        }, 300);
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
