import * as vscode from "vscode";
import type { GitService } from "./git/GitService";

/**
 * Texts of IntelliJ's VCS notifications (GitBundle / VcsBundle) and the
 * "Show details in console" action VcsNotifier adds to error notifications.
 */

/** VcsBundle notification.showDetailsInConsole */
export const SHOW_DETAILS_IN_CONSOLE = "Show details in console";

/** GitBundle notification.title.fetch.success / failure */
export const FETCH_SUCCESSFUL = "Fetch successful";
export const FETCH_FAILED = "Fetch failed";
/** VcsBundle message.text.all.files.are.up.to.date */
export const ALL_FILES_UP_TO_DATE = "All files are up to date";
/** GitBundle push.notification.description.up.to.date */
export const EVERYTHING_UP_TO_DATE = "Everything is up to date";
/** GitBundle update.process.generic.error.title / notification.title.update.failed */
export const CANNOT_UPDATE = "Cannot update";
export const UPDATE_FAILED = "Update failed";

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

/** GitBundle merge.action.operation.failed: "Git {0} failed" */
export function gitOperationFailed(actionName: string): string {
  return `Git ${actionName} failed`;
}

/** GitBundle git.update.files.updated.in.commits */
export function filesUpdatedInCommits(files: number, commits: number): string {
  return `${files} ${plural(files, "file", "files")} updated in ${commits} ${plural(commits, "commit", "commits")}`;
}

/** GitBundle push.notification.description.pushed: "Pushed {0} commit(s) to {1}" */
export function pushedCommits(commits: number, target: string): string {
  return `Pushed ${commits} ${plural(commits, "commit", "commits")} to ${target}`;
}

/** GitBundle push.notification.description.new.branch */
export function pushedToNewBranch(source: string, target: string): string {
  return `Pushed ${source} to new branch ${target}`;
}

/** GitBundle push.notification.description.force.pushed */
export function forcePushed(source: string, target: string): string {
  return `Force pushed ${source} to ${target}`;
}

function withDetail(title: string, detail?: string): string {
  const text = detail?.trim();
  return text ? `${title}: ${text}` : title;
}

export function notifySuccess(title: string, detail?: string): void {
  void vscode.window.showInformationMessage(withDetail(title, detail));
}

/** VcsNotifier.notifyError(…, showDetailsAction = true) */
export async function notifyError(title: string, detail?: string): Promise<void> {
  const choice = await vscode.window.showErrorMessage(withDetail(title, detail), SHOW_DETAILS_IN_CONSOLE);
  if (choice === SHOW_DETAILS_IN_CONSOLE) {
    await vscode.commands.executeCommand("intellijGit.showConsole");
  }
}

export function errorText(error: unknown): string {
  return (error as { message?: string } | undefined)?.message ?? String(error);
}

/**
 * GitPushResultNotification for a single repository: "Pushed N commits to
 * origin/main", "Pushed main to new branch origin/main", or "Everything is up
 * to date". Collects what is about to be pushed, then pushes.
 */
export async function pushAndDescribe(
  service: GitService,
  ...args: Parameters<GitService["pushBranch"]>
): Promise<string> {
  const [remote, branch, force, , remoteBranch, upToHash, options] = args;
  const target = remoteBranch || branch;
  const [exists, commits, tags] = await Promise.all([
    service.remoteBranchExists(remote, target).catch(() => true),
    service.getAheadCommits(remote, branch, target, upToHash).catch(() => undefined),
    options?.tags ? tagsToPush(service, remote, options.tags, upToHash || branch).catch(() => [] as string[]) : Promise.resolve([] as string[]),
  ]);
  await service.pushBranch(...args);
  const targetName = `${remote}/${target}`;
  if (!exists) return withPushedTags(pushedToNewBranch(upToHash ? upToHash.substring(0, 8) : branch, targetName), tags, remote);
  if (force) return forcePushed(upToHash ? upToHash.substring(0, 8) : branch, targetName);
  if (commits === undefined) return `Pushed ${branch} to ${targetName}`;
  if (commits.length === 0) {
    // push.notification.description.pushed.single.tag / pushed.many.tags
    if (tags.length === 1) return `Pushed tag ${tags[0]} to ${remote}`;
    if (tags.length > 1) return `Pushed ${tags.length} tags to ${remote}`;
    return EVERYTHING_UP_TO_DATE;
  }
  return withPushedTags(pushedCommits(commits.length, targetName), tags, remote);
}

/**
 * push.notification.description.*.with.single.tag / with.many.tags: ", and tag v2.0 to origin",
 * ", and 2 tags to origin".
 */
export function withPushedTags(message: string, tags: string[], remote: string): string {
  if (tags.length === 1) return `${message}, and tag ${tags[0]} to ${remote}`;
  if (tags.length > 1) return `${message}, and ${tags.length} tags to ${remote}`;
  return message;
}

/** The tags `git push --tags` / `--follow-tags` sends: local ones the remote does not have. */
export async function tagsToPush(
  service: GitService,
  remote: string,
  mode: "--tags" | "--follow-tags",
  revision: string,
): Promise<string[]> {
  const remoteTags = new Set((await service.gitAllowNonZero(["ls-remote", "--tags", "--", remote]))
    .split("\n")
    .map((line) => line.split("\t")[1]?.replace(/^refs\/tags\//, "").replace(/\^\{\}$/, ""))
    .filter((name): name is string => !!name));
  // --follow-tags: the annotated tags reachable from what is pushed.
  const local = (await service.gitAllowNonZero(mode === "--tags"
    ? ["for-each-ref", "--format=%(objecttype) %(refname:short)", "refs/tags"]
    : ["for-each-ref", "--format=%(objecttype) %(refname:short)", `--merged=${revision}`, "refs/tags"]))
    .split("\n")
    .map((line) => line.trim().split(" "))
    .filter(([type, name]) => !!name && (mode === "--tags" || type === "tag"))
    .map(([, name]) => name);
  return local.filter((name) => !remoteTags.has(name));
}

/** GitMergeAction / GitUpdateSession result of a pull or update. */
export async function notifyUpdated(service: GitService, before: string | undefined): Promise<void> {
  if (!before) {
    notifySuccess(ALL_FILES_UP_TO_DATE);
    return;
  }
  const stats = await service.getUpdateStats(before).catch(() => undefined);
  if (!stats || stats.commits === 0) notifySuccess(ALL_FILES_UP_TO_DATE);
  else notifySuccess(filesUpdatedInCommits(stats.files, stats.commits));
}
