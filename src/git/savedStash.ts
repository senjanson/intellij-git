import type { GitService } from "./GitService";

/**
 * A stash entry the plugin saved local changes to (GitStashChangesSaver), known by its commit
 * — never by its position stash@{n}, which shifts whenever anyone (a terminal, another tool)
 * pushes or drops an entry.
 */
export interface SavedStash {
  hash: string;
  /** Its message in the stash list ("On main: Uncommitted changes before Update at …"). */
  message: string;
}

/** How restoring a saved stash ended. Only "restored" left nothing for the user to do. */
export type StashRestore =
  /** Applied, and the entry was removed from the stash list. */
  | { kind: "restored" }
  /** Applied; the entry could not be removed and is still in the stash list. */
  | { kind: "restored-not-dropped"; reason: string }
  /** Applied; removing it dropped another entry by mistake, which could not be put back. */
  | { kind: "restored-dropped-other"; other: SavedStash; ownStillListed: boolean; reason: string }
  /** Applied with conflicts; the entry is kept (as `git stash pop` keeps it). */
  | { kind: "conflicts" }
  /** The entry is no longer in the stash list (dropped or popped elsewhere): nothing was applied. */
  | { kind: "missing" }
  /** It could not be applied; nothing was applied and the entry is still in the stash list. */
  | { kind: "failed"; reason: string };

/** How removing a stash entry by its commit ended. */
export type StashDrop =
  | { kind: "dropped" }
  | { kind: "not-dropped"; reason: string }
  | { kind: "dropped-other"; other: SavedStash; ownStillListed: boolean; reason: string };

/**
 * The changes were stored, but cleaning the working tree failed (perhaps partly): the entry is
 * kept, since the working tree may have lost some of the changes already.
 */
export class StashCleanError extends Error {
  constructor(readonly saved: SavedStash, failure: unknown) {
    super(reasonOf(failure));
  }
}

// "Dropped refs/stash@{0} (<hash>)" is matched: Git must not translate it.
const UNTRANSLATED = { LC_ALL: "C" };

function reasonOf(error: unknown): string {
  return String((error as { message?: string } | undefined)?.message ?? error).trim();
}

/** `"<message>" (<short hash>)`, how messages name an entry. */
export function stashName(saved: SavedStash): string {
  return `"${saved.message}" (${saved.hash.slice(0, 8)})`;
}

/** A shell word for `git stash store -m <message>` in a recovery hint. */
function shellWord(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function stashEntries(service: GitService): Promise<Array<{ ref: string; hash: string; message: string }>> {
  const output = await service.gitAllowNonZero(["stash", "list", "--format=%gd%x1f%H%x1f%gs"]).catch(() => "");
  return output.split("\n").filter(Boolean).map((line) => {
    const [ref, hash, message] = line.split("\x1f");
    return { ref, hash, message: message ?? "" };
  });
}

/** The stash@{n} the entry with this commit has now, if it is still in the stash list. */
export async function stashRefOf(service: GitService, hash: string): Promise<string | undefined> {
  return (await stashEntries(service)).find((entry) => entry.hash === hash)?.ref;
}

async function unmergedFiles(service: GitService): Promise<string> {
  return (await service.gitAllowNonZero(["ls-files", "-u", "-z"]).catch(() => "")).trim();
}

/**
 * The local changes changed between saving them and cleaning the working tree, again and again:
 * nothing was cleaned (so nothing is lost) and the entries made were removed again.
 */
export class StashChangedError extends Error {}

/** How many times the changes are saved again when they changed meanwhile. */
const SAVE_ATTEMPTS = 3;

/**
 * GitStashChangesSaver.save (`git stash push -m <message>`, tracked changes only) with the entry
 * known exactly: `git stash create` makes the stash commit (index and working tree of the tracked
 * files, as push without -u), `git stash store` puts that very commit in the stash list, and
 * `git reset --hard -q --no-recurse-submodules` cleans the tracked changes as push itself does
 * (untracked and ignored files and submodule working trees stay, with submodule.recurse=true too).
 * Reading refs/stash after a push instead could name an entry someone else pushed meanwhile.
 *
 * Before cleaning, the working tree and the index must still be what the entry saved: a change
 * made after `stash create` (a stash popped by another tool, a file written) is not in the entry
 * and `reset --hard` would destroy it. They are compared by making the stash commit again right
 * before the reset (`stash create` only writes objects), with the author and committer dates of
 * the first one: the same HEAD, index, working tree and message give the very same commit, so the
 * two hashes are equal exactly when nothing changed — a staged deletion of a file kept on disk
 * included, which `git diff <hash>` would report as a difference. When they differ, nothing is
 * cleaned: the entry is removed again (by its commit, dropStash) and the changes are saved anew,
 * up to SAVE_ATTEMPTS times; then the operation is refused (StashChangedError) with the working
 * tree as it was. (Between that last `stash create` and the reset only Git itself runs, as within
 * `git stash push`, which has the same gap between its snapshot and its reset.)
 *
 * Undefined when there was nothing to save ("No local changes to save").
 * Throws without changing anything when the entry cannot be created or stored, and a
 * StashCleanError (the entry kept) when the working tree could not be cleaned.
 */
export async function saveToStash(service: GitService, message: string): Promise<SavedStash | undefined> {
  for (let attempt = 1; ; attempt++) {
    // The dates `stash create` would take (the environment's, else now in the local time zone),
    // fixed for both commits.
    const now = new Date();
    const offset = -now.getTimezoneOffset();
    const zone = `${offset < 0 ? "-" : "+"}${String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0")}${String(Math.abs(offset) % 60).padStart(2, "0")}`;
    const date = `${Math.floor(now.getTime() / 1000)} ${zone}`;
    const dates = { GIT_AUTHOR_DATE: process.env.GIT_AUTHOR_DATE ?? date, GIT_COMMITTER_DATE: process.env.GIT_COMMITTER_DATE ?? date };
    const hash = (await service.git(["stash", "create", message], undefined, dates)).trim();
    if (!hash) return undefined;
    // The stash list shows what `stash push` stores: the stash commit's subject, "On <branch>: <message>".
    const subject = (await service.git(["show", "-s", "--format=%s", hash])).trim() || message;
    await service.git(["stash", "store", "-m", subject, hash]);
    const saved = { hash, message: subject };
    const again = (await service.git(["stash", "create", message], undefined, dates)).trim();
    if (again === hash) {
      try {
        await service.git(["reset", "--hard", "-q", "--no-recurse-submodules"]);
      } catch (error) {
        throw new StashCleanError(saved, error);
      }
      return saved;
    }
    // Changed since the entry was made: it lacks what changed, so it is removed again and the
    // working tree is left as it is.
    const drop = await dropStash(service, hash);
    if (drop.kind !== "dropped") {
      throw new StashChangedError(`The local changes changed while they were being saved, so the working tree was not cleaned. ` +
        `The stash ${stashName(saved)} made of them could not be removed again: ${dropProblemText(drop, hash)}`);
    }
    if (attempt >= SAVE_ATTEMPTS) {
      throw new StashChangedError("The local changes kept changing while they were being saved, so the working tree was not cleaned and nothing was stashed.");
    }
  }
}

/**
 * GitStashChangesSaver.load (`git stash pop [--index]`) of the entry saved before: applied by its
 * commit (`stash apply <hash>` does not depend on the entry's position), then removed with
 * dropStash. With `index`, the staged state comes back too, and when it cannot ("Conflicts in
 * index") the files are restored without it. Conflicts keep the entry, as pop does.
 */
export async function restoreFromStash(service: GitService, saved: SavedStash, options: { index: boolean } = { index: true }): Promise<StashRestore> {
  // Gone from the list: popped or dropped elsewhere (applying it again would duplicate the changes).
  if (!(await stashRefOf(service, saved.hash))) return { kind: "missing" };
  const unmergedBefore = await unmergedFiles(service);
  let reason = "";
  let applied = false;
  for (const args of options.index ? [["--index"], []] : [[]]) {
    try {
      await service.git(["stash", "apply", ...args, saved.hash]);
      applied = true;
      break;
    } catch (error) {
      reason = reasonOf(error);
      if (!unmergedBefore && (await unmergedFiles(service))) return { kind: "conflicts" };
    }
  }
  if (!applied) return { kind: "failed", reason };
  const drop = await dropStash(service, saved.hash);
  if (drop.kind === "dropped") return { kind: "restored" };
  if (drop.kind === "not-dropped") return { kind: "restored-not-dropped", reason: drop.reason };
  return { kind: "restored-dropped-other", other: drop.other, ownStillListed: drop.ownStillListed, reason: drop.reason };
}

/**
 * Removes the stash entry with this commit. `git stash drop` only takes stash@{n}, which another
 * process can shift between looking the entry up and dropping it: the "Dropped … (<hash>)" output
 * tells which commit was dropped, and an entry dropped by mistake is put back with `stash store`
 * (at the top: the only place it can go) before looking ours up again.
 */
export async function dropStash(service: GitService, hash: string): Promise<StashDrop> {
  let reason = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    const entries = await stashEntries(service);
    const own = entries.find((entry) => entry.hash === hash);
    if (!own) return { kind: "dropped" }; // dropped elsewhere meanwhile: nothing left to clean up
    let output: string;
    try {
      output = await service.git(["stash", "drop", own.ref], undefined, UNTRANSLATED);
    } catch (error) {
      // The list changed between the lookup and the drop (stash@{n} names no entry now, or
      // another one): look again. Still at the same place: the drop itself fails.
      const now = (await stashEntries(service)).find((entry) => entry.hash === hash);
      if (!now) return { kind: "dropped" };
      if (now.ref === own.ref && (await stashEntries(service)).length === entries.length) return { kind: "not-dropped", reason: reasonOf(error) };
      reason = "the stash list kept changing";
      continue;
    }
    const dropped = /\(([0-9a-f]{7,})\)\s*$/.exec(output.trim())?.[1];
    if (!dropped) {
      reason = `unexpected output of git stash drop: ${output.trim()}`;
      continue; // look again whether our entry is gone
    }
    if (hash.startsWith(dropped) || dropped.startsWith(hash)) return { kind: "dropped" };
    // Another entry took stash@{n} between the lookup and the drop: put it back.
    const full = (await service.gitAllowNonZero(["rev-parse", "--verify", "--quiet", `${dropped}^{commit}`]).catch(() => "")).trim() || dropped;
    const listed = entries.find((entry) => entry.hash === full)?.message;
    const message = listed || (await service.gitAllowNonZero(["show", "-s", "--format=%s", full]).catch(() => "")).trim() || "WIP";
    try {
      await service.git(["stash", "store", "-m", message, full]);
    } catch (error) {
      return { kind: "dropped-other", other: { hash: full, message }, ownStillListed: !!(await stashRefOf(service, hash)), reason: reasonOf(error) };
    }
    reason = "the stash list kept changing";
  }
  return (await stashRefOf(service, hash)) ? { kind: "not-dropped", reason } : { kind: "dropped" };
}

/** What to tell after dropping by mistake: which entry, and how to put it back by hand. */
function droppedOtherText(other: SavedStash, reason: string): string {
  return `another stash entry was dropped by mistake and could not be put back (${reason}): ${stashName(other)}. ` +
    `Restore it with: git stash store -m ${shellWord(other.message)} ${other.hash}`;
}

/**
 * The notification text for a restore that did not end cleanly (undefined: restored and removed,
 * or conflicts, which the caller reports with the Conflicts dialog).
 * `operation` names what the changes were saved before ("update", "drop", …; GitBundle
 * restore.notification.failed.stash.message), `where` the root when the project has several.
 */
export function restoreProblemText(outcome: StashRestore, saved: SavedStash, operation: string, where = ""): string | undefined {
  switch (outcome.kind) {
    case "restored":
      return undefined;
    case "restored-not-dropped":
      return `Local changes were restored${where}, but the stash ${stashName(saved)} could not be removed from the stash list: ${outcome.reason}`;
    case "restored-dropped-other":
      return `Local changes were restored${where}, but while removing the stash ${stashName(saved)} ${droppedOtherText(outcome.other, outcome.reason)}` +
        (outcome.ownStillListed ? `. The stash ${stashName(saved)} is still in the stash list.` : "");
    case "conflicts":
      // Reported with the Conflicts dialog by the caller (notifyConflicts "Unstash").
      return undefined;
    case "missing":
      return `Local changes were not restored${where}: Before ${operation} your uncommitted changes were saved to stash ${stashName(saved)}, ` +
        `but it was not found in the stash list any more. If the changes are not in the working tree, apply it with: git stash apply ${saved.hash}`;
    case "failed":
      return `Local changes were not restored${where}: Before ${operation} your uncommitted changes were saved to stash ${stashName(saved)}. ${outcome.reason}`;
  }
}

/** The text for a drop of a stash entry by its commit that did not end cleanly (undefined: dropped). */
export function dropProblemText(outcome: StashDrop, hash: string): string | undefined {
  switch (outcome.kind) {
    case "dropped":
      return undefined;
    case "not-dropped":
      return `The stash ${hash.slice(0, 8)} could not be removed from the stash list: ${outcome.reason}`;
    case "dropped-other":
      return `While removing the stash ${hash.slice(0, 8)} ${droppedOtherText(outcome.other, outcome.reason)}` +
        (outcome.ownStillListed ? `. The stash ${hash.slice(0, 8)} is still in the stash list.` : "");
  }
}
