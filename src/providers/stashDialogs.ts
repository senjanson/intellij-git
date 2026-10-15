import * as vscode from "vscode";
import * as path from "path";
import type { GitService } from "../git/GitService";
import { reportSequencerResult } from "./sequencerNotifications";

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

/** GitStashDialog result: `git stash push` with the dialog's options. */
export async function stashWithOptions(
  service: GitService,
  message: string | undefined,
  keepIndex: boolean,
  includeUntracked: boolean,
): Promise<void> {
  try {
    await service.stashPushWithOptions(message, keepIndex, includeUntracked);
    vscode.window.showInformationMessage("Changes stashed");
  } catch (e: any) {
    vscode.window.showErrorMessage(`Failed to stash ${path.basename(service.workspaceRoot)}: ${e?.message ?? e}`);
  }
}

/** GitUnstashAsDialog result (GitStashOperations.unstash). */
export async function unstashWithOptions(
  service: GitService,
  index: number,
  hash: string | undefined,
  options: { pop: boolean; keepIndex: boolean; branch?: string },
): Promise<void> {
  try {
    await service.unstash(index, hash, options);
    vscode.window.showInformationMessage("Stash successfully applied");
  } catch (e: any) {
    await reportSequencerResult(service, "Unstash", e);
  }
}
