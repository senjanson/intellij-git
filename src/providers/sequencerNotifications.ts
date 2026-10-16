import * as vscode from "vscode";
import type { GitService } from "../git/GitService";

/** Operations that can stop on merge conflicts. */
export type ConflictingOperation = "Rebase" | "Cherry-pick" | "Revert" | "Merge" | "Pull" | "Unstash";

/** `operation`: the operation that stopped on the conflicts ("Accept and Finish" continues it). */
type ConflictsDialogOpener = (service: GitService, operation?: ConflictingOperation) => Promise<void> | void;

let conflictsDialogOpener: ConflictsDialogOpener | undefined;

/** Set by the extension: shows the Commit tool window's Conflicts dialog. */
export function setConflictsDialogOpener(opener: ConflictsDialogOpener | undefined): void {
  conflictsDialogOpener = opener;
}

/** IntelliJ Git.ResolveConflicts / "Resolve…" notification action. */
export async function openConflictsDialog(service: GitService, operation?: ConflictingOperation): Promise<void> {
  await conflictsDialogOpener?.(service, operation);
}

async function hasConflicts(service: GitService): Promise<boolean> {
  try {
    return (await service.getConflictFiles()).length > 0;
  } catch {
    return false;
  }
}

/**
 * IntelliJ GitConflictResolver.merge(): an operation that stops on conflicts
 * opens the Conflicts dialog at once, and a notification keeps the way back
 * to it (GitRebaseProcess "Rebase stopped due to conflicts",
 * GitApplyChangesConflictNotification "{0} was performed with conflicts",
 * GitMergeOperation "{0} Merged with Conflicts", unstash).
 */
export async function notifyConflicts(
  service: GitService,
  operation: ConflictingOperation,
  subject?: string,
): Promise<string> {
  void openConflictsDialog(service, operation);
  const resolve = operation === "Unstash" ? "Resolve conflicts…" : "Resolve…";
  const actions: string[] = [resolve];
  let message: string;
  switch (operation) {
    case "Rebase":
      message = "Rebase stopped due to conflicts";
      actions.push("Continue", "Abort");
      break;
    case "Cherry-pick":
      message = "Cherry-pick was performed with conflicts";
      actions.push("Abort Cherry-pick");
      break;
    case "Revert":
      message = "Revert was performed with conflicts";
      actions.push("Abort Revert");
      break;
    case "Merge":
      message = `${subject ? `${subject} ` : ""}Merged with Conflicts. There are pending unresolved conflicts.`;
      break;
    case "Unstash":
      message = "Conflicts were not resolved during unstash. Unstash is not complete, you have unresolved merges in your working tree.";
      break;
    default:
      message = "Pending Unresolved conflicts. There are pending unresolved conflicts.";
      break;
  }
  void vscode.window.showWarningMessage(message, ...actions).then(async (choice) => {
    const commands: Record<string, string> = {
      Continue: "intellijGit.rebaseContinue",
      Abort: "intellijGit.rebaseAbort",
      "Abort Cherry-pick": "intellijGit.cherryPickAbort",
      "Abort Revert": "intellijGit.revertAbort",
    };
    if (choice === resolve) {
      await openConflictsDialog(service, operation);
    } else if (choice && commands[choice]) {
      await vscode.commands.executeCommand(commands[choice]);
    }
  });
  return message;
}

/**
 * Reports the end of an operation that may stop on conflicts, such as
 * `rebase|cherry-pick --continue/--skip`: a new conflict is a normal stop of
 * the sequence, not a failure. Returns the message reported to the user.
 */
export async function reportSequencerResult(
  service: GitService,
  operation: ConflictingOperation,
  error?: unknown,
): Promise<string> {
  const inProgress = service.getOperationState().type !== "none";
  const conflicted = error !== undefined && (inProgress || operation === "Unstash") && (await hasConflicts(service));
  if (error === undefined) {
    const message = inProgress ? `${operation} stopped` : `${operation} successful`;
    vscode.window.showInformationMessage(message);
    return message;
  }
  if (conflicted) return notifyConflicts(service, operation);
  const message = `${operation} failed: ${(error as any)?.message ?? error}`;
  vscode.window.showErrorMessage(message);
  return message;
}
