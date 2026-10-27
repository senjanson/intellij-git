import * as vscode from "vscode";
import type { GitService } from "../git/GitService";

type Operation = ReturnType<GitService["getOperationState"]>["type"];

interface WidgetAction {
  text: string;
  command: string;
}

/**
 * GitMergeRebaseWidget (GitMergeRebaseWidgetGroup) next to the branch widget while a merge,
 * rebase, cherry-pick or revert is in progress: the resolve/continue button (DvcsImplIcons
 * .ResolveContinue) and the abort button (AllIcons.Vcs.Abort, on the stop background).
 */
export function operationWidgetActions(operation: Operation, hasConflicts: boolean): { resolve?: WidgetAction; abort?: WidgetAction } {
  if (operation === "none") return {};
  // GitResolveConflictsAction is hidden while Continue Rebase is available; Commit merge and
  // Continue Cherry-Pick are hidden while it is shown. The group has no Continue Revert.
  const resolve: WidgetAction | undefined = operation === "rebase"
    ? { text: "Continue Rebase", command: "intellijGit.rebaseContinue" }
    : hasConflicts
      ? { text: "Resolve Conflicts…", command: "intellijGit.resolveConflicts" }
      : operation === "merge"
        ? { text: "Commit merge", command: "intellijGit.completeMerge" }
        : operation === "cherry-pick"
          ? { text: "Continue Cherry-Pick", command: "intellijGit.cherryPickContinue" }
          : undefined;
  const abort: Record<Exclude<Operation, "none">, WidgetAction> = {
    rebase: { text: "Abort Rebase", command: "intellijGit.rebaseAbort" },
    merge: { text: "Abort Merge", command: "intellijGit.mergeAbort" },
    "cherry-pick": { text: "Abort Cherry-Pick", command: "intellijGit.cherryPickAbort" },
    revert: { text: "Abort Revert", command: "intellijGit.revertAbort" },
  };
  return { resolve, abort: abort[operation] };
}

export class GitOperationWidget implements vscode.Disposable {
  // Left of the status bar, right after the branch widget (priority 100).
  private readonly _resolve = vscode.window.createStatusBarItem("intellijGit.mergeRebaseWidget.resolve", vscode.StatusBarAlignment.Left, 99.9);
  private readonly _abort = vscode.window.createStatusBarItem("intellijGit.mergeRebaseWidget.abort", vscode.StatusBarAlignment.Left, 99.8);

  constructor() {
    this._resolve.name = "Git Merge/Rebase: Continue";
    this._resolve.text = "$(debug-continue)";
    this._abort.name = "Git Merge/Rebase: Abort";
    this._abort.text = "$(close)";
    this._abort.backgroundColor = new vscode.ThemeColor("statusBarItem.errorBackground");
  }

  update(operation: Operation, hasConflicts: boolean): void {
    const { resolve, abort } = operationWidgetActions(operation, hasConflicts);
    this._show(this._resolve, resolve);
    this._show(this._abort, abort);
  }

  private _show(item: vscode.StatusBarItem, action: WidgetAction | undefined): void {
    if (!action) {
      item.hide();
      return;
    }
    item.tooltip = action.text;
    item.accessibilityInformation = { label: action.text };
    item.command = action.command;
    item.show();
  }

  dispose(): void {
    this._resolve.dispose();
    this._abort.dispose();
  }
}
