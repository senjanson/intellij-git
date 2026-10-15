import * as vscode from "vscode";

/**
 * Vcs.QuickListPopupAction ("VCS Operations", ⌃V / Alt+`) for a Git project:
 * the VcsAware group of Vcs.Operations.Popup with Git's replacement
 * (GitQuickListContentProvider). Only actions this extension implements are
 * listed; like IntelliJ, items are numbered and stay visible.
 */

export interface VcsOperation {
  label: string;
  command: string;
  /** Command arguments; omitted for context-free commands. */
  args?: unknown[];
}

export type VcsOperationEntry = VcsOperation | { separator: string };

export interface VcsOperationsContext {
  /** Active editor shows a file of the repository. */
  hasFile: boolean;
  /** The active file is annotated. */
  annotated: boolean;
  /** Repository is shallow (Git.Unshallow is only visible then). */
  shallow: boolean;
  /** Registered command ids, to skip actions another component has not added yet. */
  availableCommands: ReadonlySet<string>;
}

export function buildVcsOperations(context: VcsOperationsContext): VcsOperationEntry[] {
  const entries: VcsOperationEntry[] = [
    { separator: "Git" },
    { label: "Commit…", command: "intellijGit.commit" },
    { separator: "" },
    { label: "Show History", command: "intellijGit.showFileHistory" },
    {
      label: context.annotated ? "Close Annotations" : "Annotate with Git Blame",
      command: context.annotated ? "intellijGit.closeAnnotations" : "intellijGit.toggleBlame",
    },
    { label: "Compare with Same Repository Version", command: "intellijGit.compareWithSameVersion" },
    { separator: "" },
    { label: "Branches…", command: "intellijGit.showBranches" },
    { label: "Push…", command: "intellijGit.push" },
    { label: "Stash Changes…", command: "intellijGit.stashChanges" },
    { label: "Unstash Changes…", command: "intellijGit.unstashChanges" },
    { separator: "" },
    { label: "Resolve Conflicts…", command: "intellijGit.resolveConflicts" },
  ];
  if (context.shallow) entries.push({ label: "Unshallow repository", command: "intellijGit.unshallow" });

  const fileActions = new Set([
    "intellijGit.showFileHistory",
    "intellijGit.toggleBlame",
    "intellijGit.closeAnnotations",
    "intellijGit.compareWithSameVersion",
  ]);
  const visible = entries.filter((entry) =>
    "separator" in entry ||
    (context.availableCommands.has(entry.command) && (context.hasFile || !fileActions.has(entry.command))),
  );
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

export async function showVcsOperationsPopup(context: VcsOperationsContext): Promise<void> {
  let number = 0;
  const items: OperationItem[] = buildVcsOperations(context).map((entry) => {
    if ("separator" in entry) return { label: entry.separator, kind: vscode.QuickPickItemKind.Separator };
    number += 1;
    // QuickSwitchSchemeAction numbers the first nine actions.
    const label = number <= 9 ? `${number}. ${entry.label}` : entry.label;
    return { label, operation: entry };
  });
  const picked = await vscode.window.showQuickPick(items, { title: "VCS Operations" });
  if (!picked?.operation) return;
  await vscode.commands.executeCommand(picked.operation.command, ...(picked.operation.args ?? []));
}
