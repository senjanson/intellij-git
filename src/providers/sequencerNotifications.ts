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

type ConflictsDialogWaiter = (service: GitService) => Promise<void>;

let conflictsDialogWaiter: ConflictsDialogWaiter | undefined;

/** Set by the extension: resolves once the repository's Conflicts dialog is closed. */
export function setConflictsDialogWaiter(waiter: ConflictsDialogWaiter | undefined): void {
  conflictsDialogWaiter = waiter;
}

/**
 * GitConflictResolver.merge() for a merge: the dialog is modal there, so
 * "{0} Merged with Conflicts" (GitMergeOperation.notifyUnresolvedRemain, no
 * body) appears only when it is closed with conflicts left. Its "Resolve…"
 * opens the dialog again (mergeNoProceed), and conflicts still left after
 * that are "Pending Unresolved conflicts" (notifyUnresolvedRemainAfterNotification).
 */
async function notifyUnresolvedAfterDialog(service: GitService, title: string): Promise<void> {
  await openConflictsDialog(service, "Merge");
  await conflictsDialogWaiter!(service);
  if (!(await hasConflicts(service))) return;
  const choice = await vscode.window.showWarningMessage(title, "Resolve…");
  if (choice === "Resolve…") await notifyUnresolvedAfterDialog(service, "Pending Unresolved conflicts");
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
  if (operation === "Merge" && subject && conflictsDialogWaiter) {
    // merge.operation.branch.merged.with.conflicts
    const title = `${subject} Merged with Conflicts`;
    void notifyUnresolvedAfterDialog(service, title);
    return title;
  }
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
      message = subject ? `${subject} Merged with Conflicts` : "Pending Unresolved conflicts. There are pending unresolved conflicts.";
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
  /** The merged branch ("{0} Merged with Conflicts"). */
  subject?: string,
  /** GitRebaseProcess canRetryNothingToMerge: partially staged files were already staged once. */
  retried = false,
): Promise<string> {
  const inProgress = service.getOperationState().type !== "none";
  const conflicted = error !== undefined && (inProgress || operation === "Unstash") && (await hasConflicts(service));
  if (error === undefined) {
    if (operation === "Rebase" && inProgress) {
      // GitRebaseProcess.showStoppedForEditingMessage (rebase.notification.editing.title).
      const message = "Rebase stopped for editing";
      void vscode.window.showInformationMessage(message, "Continue", "Abort").then(runRebaseAction);
      return message;
    }
    const message = inProgress ? `${operation} stopped` : `${operation} successful`;
    const resume = operation === "Rebase" && !inProgress ? pendingRebases.get(service.workspaceRoot) : undefined;
    if (resume) {
      // GitRebaseProcess.doRebase goes on with the next roots and notifies once at the end.
      pendingRebases.delete(service.workspaceRoot);
      void resume();
      return message;
    }
    vscode.window.showInformationMessage(message);
    return message;
  }
  if (conflicted) return notifyConflicts(service, operation, subject);
  if (operation === "Rebase" && inProgress && NOTHING_TO_MERGE.test(String((error as any)?.message ?? error))) {
    return continueRebaseWithUnstagedChanges(service, retried);
  }
  const message = `${operation} failed: ${(error as any)?.message ?? error}`;
  vscode.window.showErrorMessage(message);
  return message;
}

/**
 * What `rebase --continue` prints when there is nothing to merge but tracked
 * files have unstaged changes (GitRebaseProcess: isMergeConflict with
 * ResolveConflictResult.NOTHING_TO_MERGE).
 */
const NOTHING_TO_MERGE = /You must edit all merge conflicts/;

/**
 * GitRebaseSpec of a rebase of several roots: GitRebaseProcess rebases them one after another and
 * stops at the first that does not succeed; Continue then rebases the incomplete ones. Keyed by
 * the stopped root, the rest of the run.
 */
const pendingRebases = new Map<string, () => Promise<void>>();

export function setPendingRebase(root: string, resume: () => Promise<void>): void {
  pendingRebases.set(root, resume);
}

/** Abort: GitRebaseUtils clears the ongoing spec, the other roots are not rebased. */
export function clearPendingRebase(root: string): void {
  pendingRebases.delete(root);
}

const runRebaseAction = async (choice: string | undefined): Promise<void> => {
  // rebase.notification.action.continue.text / retry.text / abort.text
  if (choice === "Continue" || choice === "Retry") await vscode.commands.executeCommand("intellijGit.rebaseContinue");
  else if (choice === "Abort") await vscode.commands.executeCommand("intellijGit.rebaseAbort");
};

/**
 * GitRebaseStagingAreaHelper.StagingAreaUpdate: the unstaged changes of tracked files, or
 * undefined when one of them cannot simply be staged (conflict, intent-to-add…).
 */
async function unstagedTrackedChanges(service: GitService, partiallyStagedOnly: boolean): Promise<string[] | undefined> {
  const { staged, unstaged } = await service.getStatus({ untracked: false });
  const stagedPaths = new Set(staged.map((file) => file.path));
  const paths: string[] = [];
  for (const file of unstaged) {
    if (file.status === "untracked") continue;
    if (file.status !== "modified" && file.status !== "deleted") return undefined;
    // tryStagePartiallyStaged: a tracked file without a staged part stops the automatic retry.
    if (partiallyStagedOnly && !stagedPaths.has(file.path)) return undefined;
    paths.push(file.path);
  }
  return paths;
}

/**
 * GitRebaseProcess: "nothing to merge" on Continue. Changes of files that already have
 * staged changes are staged and the rebase retried once (tryStagePartiallyStaged);
 * otherwise "Continue rebase failed" with Stage and Retry / Show Files / Abort
 * (showRebaseContinueHasUnstagedChangesError).
 */
async function continueRebaseWithUnstagedChanges(service: GitService, retried: boolean): Promise<string> {
  if (!retried) {
    const partial = await unstagedTrackedChanges(service, true).catch(() => undefined);
    if (partial && partial.length > 0) {
      try {
        await service.stageFiles(partial);
        await service.rebaseContinue();
        return reportSequencerResult(service, "Rebase");
      } catch (error) {
        return reportSequencerResult(service, "Rebase", error, undefined, true);
      }
    }
  }
  const title = "Continue rebase failed";
  // rebase.notification.continue.failed.unstaged.changes.text
  const message = `${title}: There are unstaged changes in tracked files preventing rebase from continuing`;
  void vscode.window.showErrorMessage(message, "Stage and Retry", "Show Files", "Abort").then(async (choice) => {
    if (choice === "Stage and Retry") {
      // tryStageChangesInTrackedFilesAndRetryInBackground
      const paths = await unstagedTrackedChanges(service, false).catch(() => undefined);
      try {
        if (!paths) throw new Error("not staged");
        if (paths.length > 0) await service.stageFiles(paths);
      } catch {
        // showFatalError(rebase.notification.continue.failed.stage.changes.text)
        void vscode.window.showErrorMessage(`${title}: Failed to stage changes in tracked files`, "Retry", "Abort").then(runRebaseAction);
        return;
      }
      await vscode.commands.executeCommand("intellijGit.rebaseContinue");
    } else if (choice === "Show Files") {
      // showUnstagedTrackedFilesDialog (rebase.tracked.files.with.unstaged.changes.title / .empty.text)
      const { unstaged } = await service.getStatus({ untracked: false }).catch(() => ({ unstaged: [] as { path: string; status: string }[] }));
      const paths = unstaged.filter((file) => file.status !== "untracked" && file.status !== "conflicted").map((file) => file.path);
      await vscode.window.showInformationMessage("Tracked Files with Unstaged Changes", {
        modal: true,
        detail: paths.length > 0 ? paths.join("\n") : "No unstaged files",
      });
    } else {
      await runRebaseAction(choice);
    }
  });
  return message;
}
