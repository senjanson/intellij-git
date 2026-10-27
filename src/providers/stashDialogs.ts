import * as vscode from "vscode";
import * as path from "path";
import type { GitService } from "../git/GitService";
import { reportSequencerResult } from "./sequencerNotifications";
import { withRepositoryLock } from "../git/repositoryLock";

/**
 * IntelliJ GitStashOperations.dropStashWithConfirmation: a Yes/No question
 * "Remove Stash stash@{0}?" naming the stash message.
 */
export async function confirmStashDrop(service: GitService, index: number, hash?: string): Promise<boolean> {
  const stashes = await service.stashList().catch(() => []);
  const stash = stashes.find((entry) => (hash ? entry.hash === hash : entry.index === index));
  const name = `stash@{${stash?.index ?? index}}`;
  const choice = await vscode.window.showWarningMessage(
    `Remove Stash ${name}?`,
    { modal: true, detail: `Do you want to remove ${name}?\n"${stash?.message ?? ""}"` },
    "Yes",
  );
  return choice === "Yes";
}

/** IntelliJ GitStashOperations.clearStashesWithConfirmation. */
export async function confirmStashClear(): Promise<boolean> {
  const choice = await vscode.window.showWarningMessage(
    "Remove All Stashes?",
    { modal: true, detail: "Remove all stashes? This cannot be undone." },
    "Yes",
  );
  return choice === "Yes";
}

/**
 * GitStashDialog result: `git stash push` with the dialog's options, holding the repository's lock
 * (GitStashUtils.stash runs within DvcsUtil.workingTreeChangeStarted, activity.name.stash).
 */
export async function stashWithOptions(
  service: GitService,
  message: string | undefined,
  keepIndex: boolean,
  includeUntracked: boolean,
): Promise<void> {
  await withRepositoryLock(service.workspaceRoot, "Git stash", async () => {
    try {
      await service.stashPushWithOptions(message, keepIndex, includeUntracked);
      vscode.window.showInformationMessage("Changes stashed");
    } catch (e: any) {
      vscode.window.showErrorMessage(`Failed to stash ${path.basename(service.workspaceRoot)}: ${e?.message ?? e}`);
    }
  });
}

/**
 * GitUnstashAsDialog result (GitStashOperations.unstash), holding the repository's lock
 * (GitStashUtils.unstash: workingTreeChangeStarted, activity.name.unstash). A conflict is reported
 * (the Conflicts dialog opens) without waiting for it.
 */
export async function unstashWithOptions(
  service: GitService,
  index: number,
  hash: string | undefined,
  options: { pop: boolean; keepIndex: boolean; branch?: string },
): Promise<void> {
  await withRepositoryLock(service.workspaceRoot, "Git unstash", async () => {
    try {
      const warning = await service.unstash(index, hash, options);
      if (warning) void vscode.window.showWarningMessage(warning);
      else vscode.window.showInformationMessage("Stash successfully applied");
    } catch (e: any) {
      await reportSequencerResult(service, "Unstash", e);
    }
  });
}
