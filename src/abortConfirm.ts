import * as vscode from "vscode";
import * as path from "path";

/** Operations with an abort action (Git.Merge.Abort, Git.Rebase.Abort, Git.CherryPick.Abort, Git.Revert.Abort). */
export type AbortKind = "merge" | "rebase" | "cherry-pick" | "revert";

/**
 * GitAbortOperationAction.confirmAbort ("Abort Merge" / "Abort merge?") and
 * GitAbortRebaseProcess.confirmAbort ("Abort Rebase" / "Abort rebase in repo?").
 */
export function abortConfirmation(kind: AbortKind, repositoryRoot: string): { title: string; message: string } {
  // abort.operation.dialog.title=Abort {0} (StringUtil.capitalizeWords)
  const title = `Abort ${kind.charAt(0).toUpperCase()}${kind.slice(1)}`;
  const message = kind === "rebase"
    ? `Abort rebase in ${path.basename(repositoryRoot)}?` // rebase.abort.dialog.message
    : `Abort ${kind}?`; // abort.operation.dialog.msg (single repository: no mention)
  return { title, message };
}

/** The modal OK/Cancel dialog shown before every abort; true when "Abort" was chosen. */
export async function confirmAbort(kind: AbortKind, repositoryRoot: string): Promise<boolean> {
  const { title, message } = abortConfirmation(kind, repositoryRoot);
  const choice = await vscode.window.showWarningMessage(title, { modal: true, detail: message }, "Abort");
  return choice === "Abort";
}
