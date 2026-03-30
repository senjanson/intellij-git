import * as vscode from "vscode";
import { GitService } from "./git/GitService";
import { GitLogPanelProvider } from "./providers/GitLogPanelProvider";
import { CommitPanelProvider } from "./providers/CommitPanelProvider";
import { BlameDecorationProvider } from "./providers/BlameDecorationProvider";
import { GitContentProvider } from "./providers/GitContentProvider";

let gitService: GitService | undefined;

export function activate(context: vscode.ExtensionContext) {
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!workspaceRoot) {
    return;
  }

  // Initialize Git Service
  gitService = new GitService(workspaceRoot);

  // Register content provider for viewing files at specific commits
  const contentProvider = new GitContentProvider(gitService);
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(
      "intellij-git",
      contentProvider,
    ),
  );

  // Register Git Log Panel (bottom panel)
  const gitLogProvider = new GitLogPanelProvider(
    context.extensionUri,
    gitService,
  );
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      GitLogPanelProvider.viewType,
      gitLogProvider,
      {
        webviewOptions: { retainContextWhenHidden: true },
      },
    ),
  );

  // Register Commit Panel (sidebar)
  const commitPanelProvider = new CommitPanelProvider(
    context.extensionUri,
    gitService,
  );
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      CommitPanelProvider.viewType,
      commitPanelProvider,
      {
        webviewOptions: { retainContextWhenHidden: true },
      },
    ),
  );

  // Register Blame Decoration Provider
  const blameProvider = new BlameDecorationProvider(gitService);
  context.subscriptions.push(blameProvider);

  // Register Commands
  context.subscriptions.push(
    vscode.commands.registerCommand("intellijGit.openLog", () => {
      vscode.commands.executeCommand("intellijGit.gitLog.focus");
    }),

    vscode.commands.registerCommand("intellijGit.openCommitPanel", () => {
      vscode.commands.executeCommand("intellijGit.commitPanel.focus");
    }),

    vscode.commands.registerCommand("intellijGit.toggleBlame", () => {
      blameProvider.toggle();
      vscode.window.showInformationMessage(
        `Git Blame ${blameProvider.isEnabled ? "enabled" : "disabled"}`,
      );
    }),

    vscode.commands.registerCommand("intellijGit.showFileHistory", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        return;
      }
      const filePath = vscode.workspace.asRelativePath(editor.document.uri);
      await vscode.commands.executeCommand("intellijGit.gitLog.focus");
      gitLogProvider.filterByFile(filePath);
    }),

    vscode.commands.registerCommand("intellijGit.fetch", async () => {
      try {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Fetching...",
          },
          () => gitService!.fetch(),
        );
        vscode.window.showInformationMessage("Fetch complete");
      } catch (e: any) {
        vscode.window.showErrorMessage(`Fetch failed: ${e.message}`);
      }
    }),

    vscode.commands.registerCommand("intellijGit.pull", async () => {
      const strategy = await vscode.window.showQuickPick(["Merge", "Rebase"], {
        placeHolder: "Select pull strategy",
      });
      if (!strategy) {
        return;
      }
      try {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Pulling...",
          },
          () => gitService!.pull(strategy.toLowerCase() as "merge" | "rebase"),
        );
        vscode.window.showInformationMessage("Pull complete");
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
          () => gitService!.push(),
        );
        vscode.window.showInformationMessage("Push complete");
      } catch (e: any) {
        vscode.window.showErrorMessage(`Push failed: ${e.message}`);
      }
    }),

    vscode.commands.registerCommand("intellijGit.branches", async () => {
      if (!gitService) {
        return;
      }
      const { local, remote, current } = await gitService.getBranches();
      const items = [
        ...local.map((b) => ({
          label: `$(git-branch) ${b.name}${b.current ? " (current)" : ""}`,
          description: b.ahead > 0 ? `↑${b.ahead}` : undefined,
          branch: b,
        })),
        { label: "", kind: vscode.QuickPickItemKind.Separator } as any,
        ...remote.map((b) => ({
          label: `$(cloud) ${b.name}`,
          branch: b,
        })),
      ];

      const selected = await vscode.window.showQuickPick(items, {
        placeHolder: `Current branch: ${current}`,
      });

      if (selected?.branch) {
        try {
          await gitService.checkout(selected.branch.name);
          vscode.window.showInformationMessage(
            `Switched to ${selected.branch.name}`,
          );
        } catch (e: any) {
          vscode.window.showErrorMessage(`Checkout failed: ${e.message}`);
        }
      }
    }),

    vscode.commands.registerCommand("intellijGit.refresh", () => {
      gitService!.fireChange();
    }),

    vscode.commands.registerCommand("intellijGit.stageFile", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const filePath = vscode.workspace.asRelativePath(editor.document.uri);
      try {
        await gitService!.stageFile(filePath);
      } catch (e: any) {
        vscode.window.showErrorMessage(`Stage failed: ${e.message}`);
      }
    }),

    vscode.commands.registerCommand("intellijGit.unstageFile", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const filePath = vscode.workspace.asRelativePath(editor.document.uri);
      try {
        await gitService!.unstageFile(filePath);
      } catch (e: any) {
        vscode.window.showErrorMessage(`Unstage failed: ${e.message}`);
      }
    }),

    vscode.commands.registerCommand("intellijGit.commit", async () => {
      await vscode.commands.executeCommand("intellijGit.openCommitPanel");
    }),

    vscode.commands.registerCommand("intellijGit.commitAndPush", async () => {
      await vscode.commands.executeCommand("intellijGit.openCommitPanel");
    }),

    vscode.commands.registerCommand("intellijGit.shelveChanges", async () => {
      vscode.window.showInformationMessage("Use the Stash feature in the Commit Panel to shelve changes.");
    }),

    vscode.commands.registerCommand("intellijGit.unshelveChanges", async () => {
      vscode.window.showInformationMessage("Use the Stash feature in the Commit Panel to restore stashed changes.");
    }),
  );

  // Cleanup
  context.subscriptions.push(gitService);
  context.subscriptions.push(gitLogProvider);
  context.subscriptions.push(commitPanelProvider);
  context.subscriptions.push(contentProvider);
}

export function deactivate() {
  gitService?.dispose();
}
