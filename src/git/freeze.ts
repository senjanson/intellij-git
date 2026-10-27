import { repositoryLockKey, runOutsideRepositoryLocks, withRepositoryLocks } from "./repositoryLock";

/**
 * The freezing of the local changes while an operation that changes the working tree in several
 * steps runs: IntelliJ's VcsFreezingProcess / GitFreezingProcess (Update Project, every
 * GitPreservingProcess — smart checkout, smart merge, smart reset, the Log's commit editing —,
 * checkout, rebase, abort) calls ChangeListManagerImpl.freeze: the changelist updates are paused
 * (updateRequestsQueue.pause) and every local change tracker is frozen
 * (LineStatusTrackerManager.MyFreezeListener → DocumentTracker.freeze), so what the working tree
 * looks like in the middle of the operation (the changes stashed or shelved, a checkout half done)
 * changes nothing that is kept: not the files of the changelists, not the changelists of the lines.
 * When the operation ends — normally, with an error or with conflicts — the changelists are
 * updated once from what is there then (unfreeze → updateRequestsQueue.go; DocumentTracker.unfreeze
 * compares the text before the freeze with the text now). Meanwhile the Changes view shows the
 * changelists as they were with "Local changes are not available until <operation> is finished"
 * (VcsBundle local.changes.freeze.message, ChangesBrowserChangeListNode).
 *
 * Here: an operation freezes its repositories (runFreezing, called holding their locks); whoever
 * derives kept state from the working tree (the Commit view: changelist files, line ranges, tracker
 * states) takes a snapshot before it reads what it derives from and keeps the result only when no
 * freeze has started or ended since (unchangedSince) — a refresh that read the working tree in the
 * middle of an operation is dropped, whenever it finishes —, and updates again when the freeze ends
 * (onDidChangeFreeze).
 */

/** VcsBundle local.changes.freeze.message ({0}: GitBundle local.changes.freeze.message.git.operation.prefix, "Git {0}"). */
export function freezeMessage(title: string): string {
  return `Local changes are not available until ${title} is finished`;
}

/** The operations freezing each repository (its lock key), outermost first. */
const frozen = new Map<string, string[]>();
/** Counts the freezes started and ended per repository: a snapshot is stale once it moved. */
const epochs = new Map<string, number>();

export interface FreezeChange {
  /** The repositories (lock keys) frozen or unfrozen now. */
  keys: string[];
  frozen: boolean;
}

type Listener = (change: FreezeChange) => void;
const listeners = new Set<Listener>();

/** Called when repositories become frozen or unfrozen (VcsFreezingProcess.Listener onFreeze / onUnfreeze). */
export function onDidChangeFreeze(listener: Listener): { dispose(): void } {
  listeners.add(listener);
  return { dispose: () => void listeners.delete(listener) };
}

function fire(change: FreezeChange): void {
  for (const listener of [...listeners]) {
    try {
      // What a listener starts (a view's refresh) is not part of the freezing operation.
      runOutsideRepositoryLocks(() => listener(change));
    } catch (error) {
      console.warn("[IntelliJ Git] A freeze listener failed:", error);
    }
  }
}

function bump(key: string): void {
  epochs.set(key, (epochs.get(key) ?? 0) + 1);
}

/**
 * Runs `task` with the repositories of `roots` frozen (`title` names the operation: "Git Update").
 * Nested freezes of a repository (an Update shelving, a Log action's GitPreservingProcess around a
 * rebase) count: it is unfrozen when the outermost ends. Unfrozen however `task` ends.
 */
export function runFreezing<T>(roots: readonly string[], title: string, task: () => Promise<T> | T): Promise<T> {
  const keys = [...new Set(roots.map((root) => repositoryLockKey(root)))];
  const started: string[] = [];
  for (const key of keys) {
    let titles = frozen.get(key);
    if (!titles) {
      titles = [];
      frozen.set(key, titles);
      bump(key);
      started.push(key);
    }
    titles.push(title);
  }
  if (started.length > 0) fire({ keys: started, frozen: true });
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    const unfrozen: string[] = [];
    for (const key of keys) {
      const titles = frozen.get(key);
      if (!titles) continue;
      const index = titles.lastIndexOf(title);
      titles.splice(index >= 0 ? index : titles.length - 1, 1);
      if (titles.length === 0) {
        frozen.delete(key);
        bump(key);
        unfrozen.push(key);
      }
    }
    if (unfrozen.length > 0) fire({ keys: unfrozen, frozen: false });
  };
  let result: Promise<T>;
  try {
    result = Promise.resolve(task());
  } catch (error) {
    end();
    return Promise.reject(error);
  }
  return result.finally(end);
}

/**
 * GitFreezingProcess as an operation of this extension: the repositories' locks (taken in their
 * turn, reentrant) and, holding them, the freeze — the order IntelliJ has too (the operation's task
 * runs, then freezes; its Git commands take the command lock).
 */
export function withFreezingLocks<T>(roots: readonly string[], title: string, task: () => Promise<T> | T): Promise<T> {
  return withRepositoryLocks(roots, title, () => runFreezing(roots, title, task));
}

/** ChangeListManager.isFreezed: the message for the first of `roots` that is frozen, else undefined. */
export function freezeReason(roots: readonly string[]): string | undefined {
  for (const root of roots) {
    const titles = frozen.get(repositoryLockKey(root));
    if (titles && titles.length > 0) return freezeMessage(titles[0]);
  }
  return undefined;
}

/** Whether a repository of `roots` is frozen now. */
export function isFrozen(roots: readonly string[]): boolean {
  return freezeReason(roots) !== undefined;
}

/** Whether a change concerns one of `roots`. */
export function freezeChangeConcerns(change: FreezeChange, roots: readonly string[]): boolean {
  const keys = new Set(roots.map((root) => repositoryLockKey(root)));
  return change.keys.some((key) => keys.has(key));
}

/** The freezes of some repositories at one moment: taken before reading what kept state is derived from. */
export interface FreezeSnapshot {
  readonly keys: readonly string[];
  readonly epochs: readonly number[];
  readonly frozen: boolean;
}

export function freezeSnapshot(roots: readonly string[]): FreezeSnapshot {
  const keys = [...new Set(roots.map((root) => repositoryLockKey(root)))];
  return {
    keys,
    epochs: keys.map((key) => epochs.get(key) ?? 0),
    frozen: keys.some((key) => (frozen.get(key)?.length ?? 0) > 0),
  };
}

/**
 * Whether what was read after `snapshot` may be kept: no repository was frozen then, none is now,
 * and none was frozen in between (its freezes started and ended count moved).
 */
export function unchangedSince(snapshot: FreezeSnapshot): boolean {
  if (snapshot.frozen) return false;
  return snapshot.keys.every((key, index) => (epochs.get(key) ?? 0) === snapshot.epochs[index] && !(frozen.get(key)?.length));
}

/** A derived update dropped because its repository froze while it read (see unchangedSince). */
export class FrozenWhileReadingError extends Error {
  constructor() {
    super("The local changes were frozen while they were read");
    this.name = "FrozenWhileReadingError";
  }
}
