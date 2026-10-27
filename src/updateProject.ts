import * as vscode from "vscode";
import { formatStashDate, type GitService } from "./git/GitService";
import { ALL_FILES_UP_TO_DATE, CANNOT_UPDATE, UPDATE_FAILED, errorText, filesUpdatedInCommits, notifyError } from "./notifications";
import { notifyConflicts, reportSequencerResult } from "./providers/sequencerNotifications";
import { fetchTagsArgs } from "./git/GitSettings";
import { restoreFromStash, restoreProblemText, saveToStash, stashName, StashCleanError, type SavedStash } from "./git/savedStash";
import { withRepositoryLocks } from "./git/repositoryLock";
import { runFreezing } from "./git/freeze";

/** GitVcsSettings.updateMethod (the Update Project dialog offers Merge and Rebase). */
export type UpdateMethod = "merge" | "rebase";
/** GitVcsSettings.saveChangesPolicy: "Clean working tree using". */
export type SaveChangesPolicy = "shelve" | "stash";

export interface UpdateRoot {
  service: GitService;
  /** DvcsUtil.getShortRepositoryName */
  name: string;
}

export interface UpdateProjectOptions {
  /** Every Git root of the project (GitUpdateProcess updates them all). */
  roots: UpdateRoot[];
  method: UpdateMethod;
  saveChangesPolicy: SaveChangesPolicy;
  /** "Execute Branch Operations on All Roots" (GitUpdateProcess.isSyncControl). */
  sync: boolean;
  /** GitShelveChangesSaver: shelves the files and returns how to unshelve them. */
  shelve(service: GitService, files: string[], name: string): Promise<{ restore(): Promise<void> }>;
  /** GitUpdateSession "View Commits": the updated ranges of each root. */
  viewCommits?(ranges: UpdatedRange[]): void;
  /** GitUpdateInfoAsLog (git.update.info.auto.open.enabled): the Update Info tab opens, unselected, after an update. */
  showUpdateInfo?(ranges: UpdatedRange[]): void;
}

export interface UpdatedRange {
  service: GitService;
  before: string;
  after: string;
}

export type UpdateResult = "not-ready" | "nothing" | "success" | "incomplete" | "error";

type Tracked = UpdateRoot & { branch: string; upstream: string; remote: string };
/** A root whose changes were saved: `restore` throws when they could not be brought back. */
type Saved = UpdateRoot & { restore(): Promise<void>; stash?: SavedStash };

const git = (service: GitService, args: string[]) => service.gitAllowNonZero(args).then((output) => output.trim(), () => "");

/**
 * GitUpdateProcess.update: checks every root can be updated, fetches the
 * tracked branches, saves local changes where the update needs a clean
 * working tree (GitPreservingProcess with the save policy), merges or rebases
 * each root with incoming changes, restores the changes and reports the
 * result (GitUpdateSession) with "View Commits".
 */
export async function updateProject(options: UpdateProjectOptions): Promise<UpdateResult> {
  const prepared = await prepareUpdate(options);
  if (!prepared) return "not-ready";
  return vscode.window.withProgress(
    // update.process.progress.title
    { location: vscode.ProgressLocation.Notification, title: "Updating…" },
    () => updateTracked(options, prepared),
  );
}

/** What an update acts on: the roots with a tracked branch, and the ones skipped (and why). */
interface PreparedUpdate {
  tracked: Tracked[];
  skipped: Array<{ name: string; reason: string }>;
}

/**
 * GitUpdateProcess.isUpdateNotReady (checkRebaseInProgress, isMergeInProgress, areUnmergedFiles) and
 * checkTrackedBranchesConfiguration: undefined (and the user told why) when the project cannot be
 * updated now.
 */
async function prepareUpdate(options: UpdateProjectOptions): Promise<PreparedUpdate | undefined> {
  const { roots, sync } = options;
  // GitUtil.mention: the root is named when the project has several.
  const mention = (root: UpdateRoot) => (roots.length > 1 ? ` in ${root.name}` : "");

  // isUpdateNotReady: checkRebaseInProgress, isMergeInProgress, areUnmergedFiles
  const states = roots.map((root) => root.service.getOperationState().type);
  if (states.includes("rebase")) {
    void notifyError(CANNOT_UPDATE, "You have unfinished rebase process. These conflicts must be resolved before update.");
    return undefined;
  }
  if (states.includes("merge")) {
    void notifyError(CANNOT_UPDATE, "You have unfinished merge. These conflicts must be resolved before update.");
    return undefined;
  }
  for (const root of roots) {
    if (await git(root.service, ["ls-files", "-u"])) {
      void notifyError(CANNOT_UPDATE, "Unmerged files detected. These conflicts must be resolved before update.");
      return undefined;
    }
  }

  // checkTrackedBranchesConfiguration
  const skipped: Array<{ name: string; reason: string }> = [];
  const current: Array<UpdateRoot & { branch: string }> = [];
  const detached: UpdateRoot[] = [];
  for (const root of roots) {
    const branch = await root.service.getCurrentBranch().catch(() => "");
    if (!branch || branch === "HEAD") detached.push(root);
    else current.push({ ...root, branch });
  }
  if (detached.length > 0 && (current.length === 0 || sync)) {
    // notification.title.can.t.update.no.current.branch / notification.content.detached.state.in.root.checkout.branch
    void notifyError("Cannot Update: No Current Branch",
      `You are in the 'detached HEAD' state, which means that you're not on any branch${mention(detached[0])}. Checkout a branch to be able to update the project.`);
    return undefined;
  }
  for (const root of detached) skipped.push({ name: root.name, reason: "detached HEAD" });
  const tracked: Tracked[] = [];
  const noTracked: Array<UpdateRoot & { branch: string }> = [];
  for (const root of current) {
    const upstream = await git(root.service, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", `${await root.service.safeRev(root.branch)}@{upstream}`]);
    const remote = await git(root.service, ["config", "--get", `branch.${root.branch}.remote`]);
    if (upstream && !upstream.endsWith("@{upstream}") && remote) tracked.push({ ...root, upstream, remote });
    else noTracked.push(root);
  }
  if (noTracked.length > 0 && (tracked.length === 0 || sync)) {
    // notification.content.branch.in.repo.has.no.tracked.branch
    void notifyError(CANNOT_UPDATE, `${noTracked[0].branch}${mention(noTracked[0])} has no tracked branch`);
    return undefined;
  }
  for (const root of noTracked) skipped.push({ name: root.name, reason: "no tracked branch" });
  return { tracked, skipped };
}

/** How many times the update prepares again after fetching, when what it must fetch keeps changing. */
const MAX_PREPARATIONS = 3;

async function updateTracked(options: UpdateProjectOptions, initial: PreparedUpdate): Promise<UpdateResult> {
  const fetchedKey = (root: Tracked) => `${root.service.workspaceRoot}\0${root.remote}`;
  const fetched = new Set<string>();
  let prepared = initial;
  for (let preparation = 1; ; preparation++) {
    // fetchAndNotify: before the working tree change starts (fetch is a READ command).
    for (const root of prepared.tracked) {
      if (root.remote === "." || fetched.has(fetchedKey(root))) continue;
      try {
        await root.service.git(["fetch", ...fetchTagsArgs(), "--", root.remote]);
        fetched.add(fetchedKey(root));
      } catch (error) {
        void notifyError(UPDATE_FAILED, errorText(error));
        return "not-ready";
      }
    }
    // GitUpdatedRanges.calcPublishedTipPositions: the merge base of the branch and its tracked branch.
    const publishedTip = (root: Tracked) => git(root.service, ["merge-base", "--", "HEAD", root.upstream]);
    const before = new Map<GitService, string>();
    // GitUpdateProcess.updateImpl runs within DvcsUtil.workingTreeChangeStarted, and GitPreservingProcess
    // as a GitFreezingProcess ("Local changes are not available until Git Update is finished"): from
    // here until the local changes are restored the repositories' locks are held (taken in the order of
    // their paths; every root of the project, as IntelliJ's command lock is the project's), so nothing
    // else of this extension — a stash popped in the Commit view, a commit, a Log action — runs between
    // saving the changes and bringing them back.
    const outcome = await withRepositoryLocks(options.roots.map((root) => root.service.workspaceRoot), "Git Update", async (): Promise<
      { kind: "done"; result: UpdateResult; prepared: PreparedUpdate } | { kind: "not-ready" } | { kind: "fetch"; prepared: PreparedUpdate }
    > => {
      // GitUpdateProcess.updateImpl: "re-read after fetch" (checkTrackedBranchesConfiguration) — and the
      // checks made before it (isUpdateNotReady): while it fetched and waited for the lock, a branch may
      // have been checked out, its tracked branch changed, a rebase or merge started. The update acts
      // on what is there now: the branch checked out now with its tracked branch now, never the
      // tracked branch of the branch it started on.
      const now = await prepareUpdate(options);
      if (!now) return { kind: "not-ready" };
      // A tracked branch of a remote not fetched yet: fetched first, without the locks.
      if (now.tracked.some((root) => root.remote !== "." && !fetched.has(fetchedKey(root)))) return { kind: "fetch", prepared: now };
      for (const root of now.tracked) before.set(root.service, await publishedTip(root));
      return { kind: "done", result: await updateLocked(options, now.tracked), prepared: now };
    });
    if (outcome.kind === "not-ready") return "not-ready";
    if (outcome.kind === "fetch") {
      if (preparation >= MAX_PREPARATIONS) {
        void notifyError(CANNOT_UPDATE, "The tracked branches kept changing while they were being fetched. Try again.");
        return "not-ready";
      }
      prepared = outcome.prepared;
      continue;
    }
    const { result } = outcome;
    const { tracked, skipped } = outcome.prepared;
    if (result === "nothing") {
      void notifyResult(options, [], skipped);
      return "nothing";
    }
    const ranges: UpdatedRange[] = [];
    for (const root of tracked) {
      const after = await publishedTip(root);
      const start = before.get(root.service);
      if (start && after && start !== after) ranges.push({ service: root.service, before: start, after });
    }
    if (result === "success" || ranges.length > 0) void notifyResult(options, ranges, skipped);
    return result;
  }
}

/** The update itself, holding the repositories' locks: from saving the local changes to restoring them. */
async function updateLocked(options: UpdateProjectOptions, tracked: Tracked[]): Promise<UpdateResult> {
  const { method } = options;
  // defineUpdaters: GitUpdater.isUpdateNeeded (the tracked branch has commits HEAD does not).
  let updaters: Tracked[] = [];
  for (const root of tracked) {
    if (Number(await git(root.service, ["rev-list", "--count", `HEAD..${root.upstream}`])) > 0) updaters.push(root);
  }
  if (updaters.length === 0) return "nothing";
  // tryFastForwardMergeForRebaseUpdaters
  if (method === "rebase") {
    const remaining: Tracked[] = [];
    for (const root of updaters) {
      const fastForward = await root.service.git(["merge-base", "--is-ancestor", "--", "HEAD", root.upstream]).then(() => true, () => false) &&
        await root.service.git(["merge", "--ff-only", "--", root.upstream]).then(() => true, () => false);
      if (!fastForward) remaining.push(root);
    }
    updaters = remaining;
    if (updaters.length === 0) return "success";
  }

  // GitPreservingProcess.execute runs as a GitFreezingProcess ("Git Update"): while the changes are
  // saved, the repositories updated and the changes restored, nothing derived from the working tree
  // (the changelists, the lines' changelists) changes; it is updated once when this ends, whatever
  // the outcome (VcsFreezingProcess.runFreezingInternal: unfreeze in finally).
  return runFreezing(tracked.map((root) => root.service.workspaceRoot), "Git Update", () => preserveAndUpdate(options, updaters));
}

/** GitPreservingProcess: save where needed, update every root, restore when every root was updated. */
async function preserveAndUpdate(options: UpdateProjectOptions, updaters: Tracked[]): Promise<UpdateResult> {
  const { method } = options;
  // GitUpdater.isSaveNeeded, then GitPreservingProcess.save
  const saved: Saved[] = [];
  let result: UpdateResult | undefined;
  for (const root of updaters) {
    if (!(await isSaveNeeded(root, method))) continue;
    try {
      // Nothing saved (e.g. only a submodule's working tree differs): nothing to restore or report.
      const restorable = await saveLocalChanges(options, root);
      if (restorable) saved.push({ ...root, ...restorable });
    } catch (error) {
      // save.notification.failed.title / save.notification.failed.stash.text
      const reason = error instanceof StashCleanError
        ? `${errorText(error)}\nThe changes were saved to stash ${stashName(error.saved)} before the working tree could be cleaned; ` +
          "the working tree may still contain some of them."
        : errorText(error);
      void notifyError("Could not save uncommitted changes on update", `${options.saveChangesPolicy === "shelve"
        ? "Could not shelve local uncommitted changes:"
        : "Could not stash local uncommitted changes:"} ${reason}`);
      result = "error";
      break;
    }
  }

  if (!result) {
    for (const root of updaters) {
      try {
        await root.service.git(method === "rebase" ? ["rebase", "--", root.upstream] : ["merge", "--no-edit", "--", root.upstream]);
        result ??= "success";
      } catch (error) {
        if (root.service.getOperationState().type !== "none") {
          // Conflicts: the merge or rebase stops (GitUpdateResult.INCOMPLETE).
          void reportSequencerResult(root.service, method === "rebase" ? "Rebase" : "Merge", error);
          result = "incomplete";
          continue;
        }
        // notification.title.error.updating.root / notification.content.updating.root.failed.with.error
        void notifyError(`Error updating ${root.name}`, `Update ${root.name} failed with an error: ${errorText(error)}`);
        result = "error";
        break;
      }
    }
  }

  // GitPreservingProcess.load: the changes come back only when every root was updated.
  if (result === "success") {
    for (const root of saved) {
      try {
        await root.restore();
      } catch (error) {
        notRestored(options, root, error);
      }
    }
  } else {
    for (const root of saved) notRestored(options, root);
  }
  return result ?? "success";
}

/**
 * GitRebaseUpdater.isSaveNeeded: any local change; GitMergeUpdater: staged
 * changes, or local changes to files the incoming commits change.
 */
async function isSaveNeeded(root: Tracked, method: UpdateMethod): Promise<boolean> {
  const status = await git(root.service, ["status", "--porcelain=v1", "--untracked-files=no"]);
  if (!status) return false;
  if (method === "rebase") return true;
  if (status.split("\n").some((line) => line[0] !== " " && line[0] !== "?")) return true;
  const local = new Set((await git(root.service, ["diff", "--name-only"])).split("\n").filter(Boolean));
  const incoming = (await git(root.service, ["log", "--name-only", "--format=", `HEAD..${root.upstream}`])).split("\n").filter(Boolean);
  return incoming.some((file) => local.has(file));
}

/**
 * GitStashChangesSaver / GitShelveChangesSaver: "Uncommitted changes before Update at …".
 * Undefined when nothing was saved. The stash entry is created and stored by its commit
 * (savedStash.saveToStash), so it is ours whatever else is pushed to the stash list meanwhile.
 */
async function saveLocalChanges(options: UpdateProjectOptions, root: Tracked): Promise<Pick<Saved, "restore" | "stash"> | undefined> {
  const message = `Uncommitted changes before Update at ${formatStashDate(new Date())}`;
  if (options.saveChangesPolicy === "shelve") {
    const { staged, unstaged } = await root.service.getStatus({ untracked: false });
    const files = [...new Set([...staged, ...unstaged].filter((file) => file.status !== "untracked").map((file) => file.path))];
    const shelved = await options.shelve(root.service, files, message);
    return { restore: () => shelved.restore() };
  }
  const stash = await saveToStash(root.service, message);
  if (!stash) return undefined;
  const where = options.roots.length > 1 ? ` in ${root.name}` : "";
  return { stash, restore: () => popSavedStash(root.service, stash, where) };
}

/** The update could not bring the changes back: the notification says why (and where they are). */
class NotRestoredError extends Error {}

/**
 * GitStashChangesSaver.load: unstashes the entry saved before the update by its commit
 * (savedStash.restoreFromStash: `stash apply [--index] <hash>`, then a drop that checks it
 * dropped that very entry). Throws a NotRestoredError when the changes were not restored (the
 * entry is gone from the stash list, or it could not be applied); conflicts open the Conflicts
 * dialog (UnstashConflictResolver) and keep the entry; changes that came back but whose entry
 * could not be cleaned up are reported as restored, with what is left to do.
 * `stash` may be just the commit (its message is then looked up).
 */
export async function popSavedStash(service: GitService, stash: SavedStash | string, where = ""): Promise<void> {
  const saved = typeof stash === "string" ? { hash: stash, message: await stashMessage(service, stash) } : stash;
  const outcome = await restoreFromStash(service, saved);
  if (outcome.kind === "conflicts") {
    void notifyConflicts(service, "Unstash");
    return;
  }
  const problem = restoreProblemText(outcome, saved, "update", where);
  if (!problem) return;
  if (outcome.kind === "missing" || outcome.kind === "failed") throw new NotRestoredError(problem);
  void vscode.window.showWarningMessage(problem);
}

async function stashMessage(service: GitService, hash: string): Promise<string> {
  const listed = (await git(service, ["stash", "list", "--format=%H%x1f%gs"])).split("\n")
    .map((line) => line.split("\x1f")).find(([entry]) => entry === hash)?.[1];
  return listed || (await git(service, ["show", "-s", "--format=%s", hash])) || hash.slice(0, 8);
}

/** restore.notification.failed.title / restore.notification.failed.shelf.message / .stash.message */
function notRestored(options: UpdateProjectOptions, root: Saved, error?: unknown): void {
  if (error instanceof NotRestoredError) {
    void vscode.window.showWarningMessage(error.message);
    return;
  }
  const where = root.stash ? `stash ${stashName(root.stash)}` : options.saveChangesPolicy === "shelve" ? "shelf" : "stash";
  void vscode.window.showWarningMessage(
    `Local changes were not restored${options.roots.length > 1 ? ` in ${root.name}` : ""}: Before update your uncommitted changes were saved to ${where}.` +
      (error === undefined ? "" : ` ${errorText(error)}`),
  );
}

/** GitUpdateSession.getAdditionalNotificationContent: git.update.repo.was.skipped / git.update.skipped.repositories */
export function skippedRootsText(skipped: Array<{ name: string; reason: string }>): string {
  if (skipped.length === 0) return "";
  if (skipped.length === 1) return `${skipped[0].name} was skipped (${skipped[0].reason})`;
  const byReason = new Map<string, string[]>();
  for (const { name, reason } of skipped) byReason.set(reason, [...(byReason.get(reason) ?? []), name]);
  return `Skipped ${skipped.length} repositories: ${[...byReason].map(([reason, names]) => `${names.join(", ")} (${reason})`).join("; ")}`;
}

/** GitUpdateSession.showNotification: "N files updated in M commits" with "View Commits". */
async function notifyResult(
  options: UpdateProjectOptions,
  ranges: UpdatedRange[],
  skipped: Array<{ name: string; reason: string }>,
): Promise<void> {
  let files = 0;
  let commits = 0;
  for (const range of ranges) {
    const stats = await range.service.getUpdateStats(range.before, range.after).catch(() => ({ files: 0, commits: 0 }));
    files += stats.files;
    commits += stats.commits;
  }
  const extra = skippedRootsText(skipped);
  const title = commits > 0 ? filesUpdatedInCommits(files, commits) : ALL_FILES_UP_TO_DATE;
  const text = extra ? `${title}: ${extra}` : title;
  if (commits > 0) options.showUpdateInfo?.(ranges);
  // action.NotificationAction.GitUpdateSession.text.view.commits
  if (commits > 0 && options.viewCommits) {
    const choice = await vscode.window.showInformationMessage(text, "View Commits");
    if (choice) options.viewCommits(ranges);
  } else {
    void vscode.window.showInformationMessage(text);
  }
}
