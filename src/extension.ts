import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { GitService } from "./git/GitService";
import { GitLogPanelProvider } from "./providers/GitLogPanelProvider";
import { CommitPanelProvider } from "./providers/CommitPanelProvider";
import { BlameDecorationProvider } from "./providers/BlameDecorationProvider";
import { GitFileContentProvider } from "./providers/GitFileContentProvider";

let gitService: GitService;
let blameProvider: BlameDecorationProvider;

export function activate(context: vscode.ExtensionContext): void {
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!workspaceRoot) {
    return;
  }

  gitService = new GitService(workspaceRoot);
  blameProvider = new BlameDecorationProvider(gitService);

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
          normalized.startsWith("refs/")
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
      vscode.commands.executeCommand("intellijGit.commitPanel.focus");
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
      vscode.commands.executeCommand("intellijGit.gitLog.focus");
      // The log panel will be opened - we'd need to send a filter message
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
      try {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Pulling...",
          },
          async () => {
            await gitService.pull();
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
      try {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Pushing...",
          },
          async () => {
            await gitService.push();
          },
        );
        vscode.window.showInformationMessage("Push complete");
        gitLogProvider.refresh();
      } catch (e: any) {
        vscode.window.showErrorMessage(`Push failed: ${e.message}`);
      }
    }),
    vscode.commands.registerCommand("intellijGit.shelveChanges", () => {
      vscode.window.showInformationMessage("Shelve Changes: coming soon");
    }),
    vscode.commands.registerCommand("intellijGit.unshelveChanges", () => {
      vscode.window.showInformationMessage("Unshelve Changes: coming soon");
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
