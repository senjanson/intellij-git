import * as vscode from "vscode";
import type { GitService } from "../git/GitService";

/**
 * After `rebase|cherry-pick --continue/--skip`: a new conflict is a normal
 * stop of the sequence, not a failure (IntelliJ "Rebase stopped due to
 * conflicts"). Returns the message reported to the user.
 */
export async function reportSequencerResult(
  service: GitService,
  operation: "Rebase" | "Cherry-pick",
  error?: unknown,
): Promise<string> {
  const inProgress = service.getOperationState().type !== "none";
  let conflicted = false;
  if (error !== undefined && inProgress) {
    try {
      conflicted = (await service.getConflictFiles()).length > 0;
    } catch {
      conflicted = false;
    }
  }
  if (error === undefined) {
    const message = inProgress ? `${operation} stopped` : `${operation} successful`;
    vscode.window.showInformationMessage(message);
    return message;
  }
  if (conflicted) {
    const message = `${operation} stopped due to conflicts. Resolve them, then continue.`;
    vscode.window.showWarningMessage(message);
    return message;
  }
  const message = `${operation} continue failed: ${(error as any)?.message ?? error}`;
  vscode.window.showErrorMessage(message);
  return message;
}
