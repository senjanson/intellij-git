import * as vscode from "vscode";

/**
 * Vcs.QuickListPopupAction ("VCS Operations", ⌃V / Alt+`) for a Git project:
 * VcsQuickListContentProviderBase with GitQuickListContentProvider —
 *   Commit…, Stage All Tracked, Rollback… | Show History for <file>, Annotate, Show Diff |
 *   Branches…, Push…, Stash Changes…, Unstash Changes… | Worktrees…, Copy Branch Name,
 *   Resolve Conflicts…, Unshallow | Show Local History…
 * Like IntelliJ (QuickSwitchSchemeAction), the first ten actions are numbered 1–9, 0, every action
 * shows its icon and shortcut, and a disabled action stays listed but does nothing.
 */

export interface VcsOperation {
  label: string;
  command: string;
  /** Command arguments; omitted for context-free commands. */
  args?: unknown[];
  /** Codicon of the action (AllIcons of the IntelliJ action). */
  icon?: string;
  /** The action's shortcut, shown on the right. */
  shortcut?: string;
  /** Shown grayed out (AnActionEvent.presentation.isEnabled false). */
  disabled?: boolean;
}

export type VcsOperationEntry = VcsOperation | { separator: string };

export interface VcsOperationsContext {
  /** Active editor shows a file of the repository. */
  hasFile: boolean;
  /** The active file's name ("Show History for README.md"). */
  fileName?: string;
  /** The active file has local changes (Show Diff, Rollback…). */
  fileChanged?: boolean;
  /** The project has tracked changes (RollbackAction.hasReversibleFiles). */
  hasChanges?: boolean;
  /** The active file is annotated. */
  annotated: boolean;
  /** Repository is shallow (Git.Unshallow is only visible then). */
  shallow: boolean;
  /** Tracked files have unstaged changes (Git.Stage.Add.Tracked). */
  trackedUnstaged?: boolean;
  /** The repository has stashes (Git.Unstash). */
  hasStashes?: boolean;
  /** Unmerged files (Git.ResolveConflicts is visible only then). */
  hasConflicts?: boolean;
  /** Registered command ids, to skip actions another component has not added yet. */
  availableCommands: ReadonlySet<string>;
}

const isMac = process.platform === "darwin";
const shortcut = (mac: string, other: string) => (isMac ? mac : other);

export function buildVcsOperations(context: VcsOperationsContext): VcsOperationEntry[] {
  const fileDisabled = !context.hasFile;
  const entries: VcsOperationEntry[] = [
    { separator: "Git" },
    { label: "Commit…", command: "intellijGit.commit", icon: "git-commit", shortcut: shortcut("⌘K", "Ctrl+K") },
    { label: "Stage All Tracked", command: "intellijGit.stageAllTracked", icon: "add", disabled: context.trackedUnstaged === false },
    // RollbackAction: enabled while the project has changes; the active file's changes, else all of them.
    {
      label: "Rollback…",
      command: context.fileChanged || context.hasChanges === undefined ? "intellijGit.rollbackFile" : "intellijGit.rollbackChanges",
      icon: "discard",
      shortcut: shortcut("⌥⌘Z", "Ctrl+Alt+Z"),
      disabled: context.hasChanges === undefined ? fileDisabled || context.fileChanged === false : !context.hasChanges,
    },
    { separator: "" },
    {
      label: context.fileName ? `Show History for ${context.fileName}` : "Show History",
      command: "intellijGit.showFileHistory",
      icon: "history",
      disabled: fileDisabled,
    },
    {
      label: context.annotated ? "Close Annotations" : "Annotate",
      command: context.annotated ? "intellijGit.closeAnnotations" : "intellijGit.toggleBlame",
      disabled: fileDisabled,
    },
    {
      label: "Show Diff",
      command: "intellijGit.compareWithSameVersion",
      icon: "diff",
      shortcut: shortcut("⌘D", "Ctrl+D"),
      disabled: fileDisabled || context.fileChanged === false,
    },
    { separator: "" },
    { label: "Branches…", command: "intellijGit.showBranches", icon: "git-branch" },
    { label: "Push…", command: "intellijGit.push", icon: "arrow-up", shortcut: shortcut("⇧⌘K", "Ctrl+Shift+K") },
    { label: "Stash Changes…", command: "intellijGit.stashChanges" },
    { label: "Unstash Changes…", command: "intellijGit.unstashChanges", disabled: context.hasStashes === false },
    { separator: "" },
    { label: "Worktrees…", command: "intellijGit.log.worktrees", icon: "list-tree" },
    { label: "Copy Branch Name", command: "intellijGit.copyCurrentBranchName", icon: "copy" },
  ];
  // GitResolveConflictsAction: visible only with unmerged files.
  if (context.hasConflicts !== false) entries.push({ label: "Resolve Conflicts…", command: "intellijGit.resolveConflicts" });
  if (context.shallow) entries.push({ label: "Unshallow repository", command: "intellijGit.unshallow" });
  // LocalHistory.ShowHistory: VS Code keeps the local history in the Timeline view.
  entries.push({ separator: "" }, { label: "Show Local History…", command: "files.openTimeline", disabled: fileDisabled });

  const visible = entries.filter((entry) => "separator" in entry || context.availableCommands.has(entry.command));
  // Drop separators that no longer separate anything.
  const result: VcsOperationEntry[] = [];
  for (const entry of visible) {
    const last = result[result.length - 1];
    if ("separator" in entry && !entry.separator && (!last || "separator" in last)) continue;
    result.push(entry);
  }
  while (result.length > 0 && "separator" in result[result.length - 1]) result.pop();
  return result;
}

type OperationItem = vscode.QuickPickItem & { operation?: VcsOperation };

/** QuickSwitchSchemeAction: mnemonics 1–9, then 0, for the first ten actions. */
export function vcsOperationItems(entries: VcsOperationEntry[]): OperationItem[] {
  let number = 0;
  return entries.map((entry) => {
    if ("separator" in entry) return { label: entry.separator, kind: vscode.QuickPickItemKind.Separator };
    number += 1;
    const mnemonic = number <= 9 ? String(number) : number === 10 ? "0" : " ";
    return {
      label: `${entry.icon ? `$(${entry.icon})` : "$(blank)"} ${mnemonic} ${entry.label}`,
      // createActionGroupPopup(showDisabledActions = true) lists a disabled action grayed out with
      // no extra text; a QuickPick item cannot be grayed, so it only stays inert.
      description: entry.shortcut,
      operation: entry,
    };
  });
}

export async function showVcsOperationsPopup(context: VcsOperationsContext): Promise<void> {
  const quickPick = vscode.window.createQuickPick<OperationItem>();
  quickPick.title = "VCS Operations";
  quickPick.items = vcsOperationItems(buildVcsOperations(context));
  const picked = await new Promise<VcsOperation | undefined>((resolve) => {
    quickPick.onDidAccept(() => {
      const operation = quickPick.selectedItems[0]?.operation;
      if (!operation || operation.disabled) return;
      resolve(operation);
      quickPick.hide();
    });
    quickPick.onDidHide(() => {
      resolve(undefined);
      quickPick.dispose();
    });
    quickPick.show();
  });
  if (!picked) return;
  await vscode.commands.executeCommand(picked.command, ...(picked.args ?? []));
}
