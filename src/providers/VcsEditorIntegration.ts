import * as vscode from "vscode";
import type { GitService } from "../git/GitService";
import type { GitServiceManager } from "../git/GitServiceManager";
import type { LoadedStatus } from "./CommitPanelProvider";
import { FileStatusDecorationProvider, FileStatusStore } from "./FileStatusDecorations";
import { GitOperationWidget } from "./GitOperationWidget";
import { StagedLineMarkers } from "./StagedLineMarkers";
import { LineStatusMarkers } from "./LineStatusMarkers";

/** The Git repositories of the workspace (workspace folders below a root share it). */
export function gitRepositoryRoots(manager: GitServiceManager): string[] {
  // Nested repositories and submodules included (VcsRootDetector).
  return manager.getRepositoryRoots();
}

/** VS Code's own Git extension is running (its markers, colors and status bar items show). */
export function builtInGitEnabled(): boolean {
  return !!vscode.extensions.getExtension("vscode.git") &&
    vscode.workspace.getConfiguration("git").get<boolean>("enabled", true) !== false;
}

type IntegrationSetting = "intellijGit.lineStatusMarkers" | "intellijGit.fileStatusColors";

/** `auto`: on unless the built-in Git extension already shows its own (two sets would overlap). */
export function integrationEnabled(setting: IntegrationSetting): boolean {
  const [section, key] = setting.split(".");
  const mode = vscode.workspace.getConfiguration(section).get<string>(key, "auto");
  if (mode === "on") return true;
  if (mode === "off") return false;
  return !builtInGitEnabled();
}

const DONT_ASK_KEY = "intellijGit.builtInGitPrompt.dontAsk";
const DISABLE_BUILT_IN = "Disable Built-in Git";
const DONT_ASK_AGAIN = "Don't Ask Again";

/** Once per window while the built-in Git extension runs next to this one. */
async function promptBuiltInGit(state: vscode.Memento | undefined): Promise<void> {
  if (!builtInGitEnabled() || state?.get<boolean>(DONT_ASK_KEY)) return;
  const modes = (["lineStatusMarkers", "fileStatusColors"] as const)
    .map((key) => vscode.workspace.getConfiguration("intellijGit").get<string>(key, "auto"));
  if (modes.every((mode) => mode === "off")) return;
  const choice = await vscode.window.showInformationMessage(
    "The built-in Git extension is enabled, so IntelliJ Git's change markers and file colors are off to avoid duplicates.",
    DISABLE_BUILT_IN,
    DONT_ASK_AGAIN,
  );
  if (choice === DISABLE_BUILT_IN) {
    await vscode.workspace.getConfiguration("git").update("enabled", false, vscode.ConfigurationTarget.Workspace);
  } else if (choice === DONT_ASK_AGAIN) {
    await state?.update(DONT_ASK_KEY, true);
  }
}

export interface VcsEditorIntegrationHost {
  manager: GitServiceManager;
  /** The repository the panels and the branch widget show. */
  getActiveGitService(): GitService;
  /** Statuses loaded by the Commit view. */
  onDidLoadStatus(listener: (status: LoadedStatus) => void): vscode.Disposable;
  /** The index of `service` changed: reload index documents and the Commit view. */
  onIndexChanged(service: GitService): void;
}

/**
 * What `git status` does not report: ignored files and folders (FileStatus.IGNORED, for the file
 * colors) and, while an operation is in progress, the conflicts resolved so far (Git.RevertResolved:
 * the index keeps their stages as "resolve undo" records, which `git checkout -m` restores).
 */
export async function loadRepositoryExtras(
  manager: GitServiceManager,
  root: string,
  store: FileStatusStore,
  loadIgnored: boolean,
): Promise<void> {
  let service: GitService;
  try {
    service = manager.getGitServiceByRoot(root);
  } catch {
    return;
  }
  const split = (output: string) => output.split("\0").filter(Boolean);
  const tasks: Array<Promise<void>> = [];
  if (loadIgnored) {
    tasks.push(service.getIgnoredFiles().then((entries) => store.updateIgnored(root, entries), () => undefined));
  }
  let operation: ReturnType<GitService["getOperationState"]>["type"] = "none";
  try { operation = service.getOperationState().type; } catch { /* not a repository */ }
  if (operation === "none") {
    store.updateResolved(root, []);
  } else {
    // "<mode> <object> <stage>\t<path>" per stage of each resolved path.
    tasks.push(service.git(["ls-files", "--resolve-undo", "-z"])
      .then((output) => store.updateResolved(root, [...new Set(split(output).map((entry) => entry.slice(entry.indexOf("\t") + 1)))]),
        () => undefined));
  }
  await Promise.all(tasks);
}

/**
 * The editor side of IntelliJ's VCS integration: change markers and their actions, file status
 * colors, the merge/rebase widget and the conflict actions of editors, all from the statuses
 * the Commit view loads.
 */
export function registerVcsEditorIntegration(context: vscode.ExtensionContext, host: VcsEditorIntegrationHost): void {
  const store = new FileStatusStore();
  const decorations = new FileStatusDecorationProvider(store);
  const markers = new LineStatusMarkers({
    manager: host.manager,
    repositoryRoots: () => gitRepositoryRoots(host.manager),
    onIndexChanged: host.onIndexChanged,
  });
  const operationWidget = new GitOperationWidget();
  // G-03: the staged ranges' outlines (GitStageLineStatusTracker), staging-area mode only.
  const stagedMarkers = new StagedLineMarkers(context.extensionUri, host.manager);

  const applySettings = () => {
    markers.setEnabled(integrationEnabled("intellijGit.lineStatusMarkers"));
    stagedMarkers.setEnabled(integrationEnabled("intellijGit.lineStatusMarkers") && vscode.workspace.getConfiguration("intellijGit").get<boolean>("enableStagingArea", true));
    decorations.setEnabled(integrationEnabled("intellijGit.fileStatusColors"));
  };
  applySettings();

  context.subscriptions.push(
    store,
    decorations,
    markers,
    stagedMarkers,
    operationWidget,
    store.onDidChange(({ paths }) => {
      markers.onStatusChanged(paths);
      stagedMarkers.schedule();
    }),
    host.onDidLoadStatus(({ root, staged, unstaged }) => {
      store.update(root, staged, unstaged);
      markers.reconcileRepositories();
      stagedMarkers.schedule();
      void loadRepositoryExtras(host.manager, root, store, decorations.enabled);
      let active: GitService | undefined;
      try { active = host.getActiveGitService(); } catch { /* no workspace folder */ }
      if (active?.workspaceRoot === root) {
        let operation: ReturnType<GitService["getOperationState"]>["type"] = "none";
        try { operation = active.getOperationState().type; } catch { /* not a repository */ }
        operationWidget.update(operation, store.hasConflicts(root));
      }
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (
        event.affectsConfiguration("intellijGit.lineStatusMarkers") ||
        event.affectsConfiguration("intellijGit.enableStagingArea") ||
        event.affectsConfiguration("intellijGit.fileStatusColors") ||
        event.affectsConfiguration("git.enabled")
      ) applySettings();
    }),
    vscode.extensions.onDidChange(applySettings),
    vscode.workspace.onDidChangeWorkspaceFolders(() => markers.reconcileRepositories()),
  );
  void promptBuiltInGit(context.globalState).catch(() => undefined);
}
