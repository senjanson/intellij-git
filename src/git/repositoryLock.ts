import { AsyncLocalStorage } from "async_hooks";
import * as fs from "fs";
import * as path from "path";

/**
 * One lock per repository (its real path) for the operations that change its working tree,
 * index, stash or refs: Update Project from saving the local changes to restoring them, the
 * Commit and Git Log views' Git operations, the stash dialogs, GitPreservingProcess, Stash and
 * Checkout, the Shelf. IntelliJ runs these as GitFreezingProcess / DvcsUtil.workingTreeChangeStarted:
 * while one runs, the ChangeListManager is frozen ("Local changes are not available until Git
 * Update is finished", VcsBundle local.changes.freeze.message) and other operations wait their turn.
 *
 * - First in, first out: operations get the lock in the order they asked for it.
 * - Reentrant within one asynchronous call chain (AsyncLocalStorage): an operation that runs
 *   another one that takes the lock (Update → Shelf, a Log action → GitPreservingProcess) does not
 *   wait for itself.
 * - Released when the operation ends, normally or with an error.
 * - Several repositories (Update Project of a multi-root project) are locked in the order of
 *   their paths, so two such operations cannot each hold one and wait for the other — also by an
 *   operation that already holds some: one that holds B and asks for A (A before B) is a
 *   programming error (RepositoryLockOrderError), as it could wait for an operation holding A and
 *   waiting for B.
 * - What the user is asked before an operation changes anything (a confirmation, a name, a choice:
 *   IntelliJ asks on the EDT before it starts the operation's task, GitDropLogAction.actionPerformedAfterChecks,
 *   GitAbortOperationAction, GitCRLFCheckinHandler) is asked without the lock (withoutRepositoryLocks):
 *   the operation lets its locks go while the question is open and takes them again, in its turn,
 *   after the answer. Only what IntelliJ asks in the middle of an operation, inside its freezing
 *   process (GitCheckoutOperation's smart checkout, GitResetOperation's smart reset, the Conflicts
 *   dialog of GitConflictResolver), is asked holding it; such a dialog runs its own Git operations
 *   in the holder's chain (captureRepositoryLocks / runWithRepositoryLocks), so they do not wait for
 *   the operation that is waiting for them.
 * - Lock order: a view's queue slot, then the lock (a queued task of the Commit or Log view
 *   takes the lock inside its slot). A lock holder never waits for a view's queue — refreshes
 *   are started, not awaited, while the lock is held — so the two cannot wait for each other.
 */

/** A holding of a repository's lock: what holds it, while it does. */
export interface RepositoryLockHolding {
  readonly key: string;
  readonly label: string;
  active: boolean;
}

interface Waiter {
  label: string;
  grant(holding: RepositoryLockHolding): void;
}

interface LockState {
  holder?: RepositoryLockHolding;
  waiters: Waiter[];
}

const states = new Map<string, LockState>();

/**
 * The locks an operation (a withRepositoryLocks call) took, in its asynchronous call chain: `own`
 * is replaced when it lets them go for a question and takes them again (withoutRepositoryLocks).
 * A dialog run as part of an operation (runWithRepositoryLocks) borrows that operation's holdings.
 */
interface Frame {
  readonly own: RepositoryLockHolding[];
  /** The keys (and roots) `own` is taken for, in order. */
  readonly keys: ReadonlyArray<readonly [string, string]>;
  readonly label: string;
  readonly parent?: Frame;
  readonly borrowed?: boolean;
  /** The operation has ended (its locks are released for good). */
  ended?: boolean;
}

const frames = new AsyncLocalStorage<Frame>();

/** The lock's key: the repository root's real path (two paths of one repository share it). */
export function repositoryLockKey(root: string): string {
  try {
    return fs.realpathSync.native(root);
  } catch {
    return path.resolve(root);
  }
}

/** What an operation that has to wait is told: what it is, and what it waits for. */
export interface RepositoryLockWait {
  root: string;
  /** The operation waiting. */
  label: string;
  /** The operation holding the lock now. */
  holder: string;
}

export type RepositoryLockWaitReporter = (wait: RepositoryLockWait, granted: Promise<void>) => void;

let waitReporter: RepositoryLockWaitReporter | undefined;

/** Set by the extension: shows the wait (a progress notification) until `granted` settles. */
export function setRepositoryLockWaitReporter(reporter: RepositoryLockWaitReporter | undefined): void {
  waitReporter = reporter;
}

function frameHoldings(frame: Frame | undefined): RepositoryLockHolding[] {
  const result: RepositoryLockHolding[] = [];
  for (let current = frame; current; current = current.parent) {
    for (const holding of current.own) if (holding.active) result.push(holding);
  }
  return result;
}

function activeHoldings(): RepositoryLockHolding[] {
  return frameHoldings(frames.getStore());
}

/** Whether this call chain holds the lock of `root`. */
export function holdsRepositoryLock(root: string): boolean {
  const key = repositoryLockKey(root);
  return activeHoldings().some((holding) => holding.key === key);
}

/** The operation holding the lock of `root`, if any. */
export function repositoryLockHolder(root: string): string | undefined {
  return states.get(repositoryLockKey(root))?.holder?.label;
}

function acquire(key: string, root: string, label: string): Promise<RepositoryLockHolding> {
  let state = states.get(key);
  if (!state) {
    state = { waiters: [] };
    states.set(key, state);
  }
  if (!state.holder && state.waiters.length === 0) {
    const holding = { key, label, active: true };
    state.holder = holding;
    return Promise.resolve(holding);
  }
  const holder = state.holder?.label ?? state.waiters[0]?.label ?? "";
  return new Promise<RepositoryLockHolding>((resolve) => {
    let granted!: () => void;
    const grantedPromise = new Promise<void>((done) => (granted = done));
    state!.waiters.push({
      label,
      grant: (holding) => {
        granted();
        resolve(holding);
      },
    });
    try {
      waitReporter?.({ root, label, holder }, grantedPromise);
    } catch {
      // a failing reporter must not stop the operation
    }
  });
}

function release(holding: RepositoryLockHolding): void {
  holding.active = false;
  const state = states.get(holding.key);
  if (!state || state.holder !== holding) return;
  const next = state.waiters.shift();
  if (next) {
    const granted = { key: holding.key, label: next.label, active: true };
    state.holder = granted;
    next.grant(granted);
  } else {
    states.delete(holding.key);
  }
}

let strictOrder = true;

/**
 * Whether an out-of-order request fails even when it would not wait (tests and development, the
 * default); otherwise only one that would wait fails (it could deadlock), a free lock is taken.
 */
export function setRepositoryLockOrderStrict(strict: boolean): void {
  strictOrder = strict;
}

/**
 * A chain holding a repository's lock asked for one that comes before it (see the module's comment).
 * The message names the operation asking, the locks it holds (and the operations that took them),
 * and the locks asked for (and the operation holding each, when one does).
 */
export class RepositoryLockOrderError extends Error {
  constructor(label: string, held: readonly RepositoryLockHolding[], asked: ReadonlyArray<{ key: string; holder?: string }>) {
    const askedText = asked.map(({ key, holder }) => (holder ? `${key} (held by "${holder}")` : `${key} (free)`)).join(", ");
    const heldText = held.map((holding) => `${holding.key} (taken by "${holding.label}")`).join(", ");
    super(`"${label}" asked for the lock of ${askedText} while holding ${heldText}: repository locks must be taken in the order of their paths`);
    this.name = "RepositoryLockOrderError";
  }
}

/** Runs `task` holding the lock of `root` (`label` names it to those who wait). */
export function withRepositoryLock<T>(root: string, label: string, task: () => Promise<T> | T): Promise<T> {
  return withRepositoryLocks([root], label, task);
}

/**
 * Runs `task` holding the locks of all `roots`, taken in the order of their paths. When none is
 * held by another operation, `task` starts right away (in this very call), as it would without
 * the lock: an operation that does not have to wait is not delayed.
 */
export function withRepositoryLocks<T>(roots: readonly string[], label: string, task: () => Promise<T> | T): Promise<T> {
  const parent = frames.getStore();
  const held = frameHoldings(parent);
  const keys = new Map<string, string>();
  for (const root of roots) keys.set(repositoryLockKey(root), root);
  // Reentrant: the locks this chain holds are not taken again.
  const needed = [...keys.keys()].sort().filter((key) => !held.some((holding) => holding.key === key));
  const last = held.map((holding) => holding.key).sort().at(-1);
  const outOfOrder = last === undefined ? [] : needed.filter((key) => key < last);
  if (outOfOrder.length > 0) {
    const error = new RepositoryLockOrderError(label, held,
      outOfOrder.map((key) => ({ key, holder: states.get(key)?.holder?.label ?? states.get(key)?.waiters[0]?.label })));
    // Waiting for one of them could wait for an operation that waits for this one. Tests and
    // development fail at once; an installed extension takes them when that needs no waiting.
    const free = outOfOrder.every((key) => !states.has(key));
    if (strictOrder || !free) {
      console.error(`[IntelliJ Git] ${error.message}`);
      return Promise.reject(error);
    }
    console.warn(`[IntelliJ Git] ${error.message} (taken: free)`);
  }
  const frame: Frame = { own: [], keys: needed.map((key) => [key, keys.get(key)!] as const), label, parent };
  const releaseAll = () => {
    frame.ended = true;
    for (const holding of frame.own.splice(0).reverse()) release(holding);
  };
  const run = (): Promise<T> => {
    let result: Promise<T>;
    try {
      result = Promise.resolve(frames.run(frame, task));
    } catch (error) {
      result = Promise.reject(error);
    }
    return result.finally(releaseAll);
  };
  // Free ones are taken at once; from the first that is not, the rest are waited for in order.
  let index = 0;
  for (; index < needed.length; index++) {
    const state = states.get(needed[index]);
    if (state && (state.holder || state.waiters.length > 0)) break;
    const holding = { key: needed[index], label, active: true };
    states.set(needed[index], { holder: holding, waiters: [] });
    frame.own.push(holding);
  }
  if (index === needed.length) return run();
  return (async () => {
    try {
      for (; index < needed.length; index++) frame.own.push(await acquire(needed[index], keys.get(needed[index])!, label));
    } catch (error) {
      releaseAll();
      throw error;
    }
    return run();
  })();
}

/**
 * Runs `task` — a question to the user before the operation changes anything — without the
 * operation's locks: they are let go while it runs and taken again afterwards, in their turn
 * (another operation asked for meanwhile runs first). The operation must not rely on what it read
 * before: it reads again what it acts on. An operation that is part of another one (its locks
 * were taken by a caller, or borrowed by a dialog of an operation) keeps them: that one is in the
 * middle of its work.
 */
export async function withoutRepositoryLocks<T>(task: () => PromiseLike<T> | T): Promise<T> {
  const frame = frames.getStore();
  const own = frame?.own.filter((holding) => holding.active) ?? [];
  if (!frame || frame.borrowed || own.length === 0 || frameHoldings(frame.parent).length > 0) return task();
  for (const holding of frame.own.splice(0).reverse()) release(holding);
  try {
    return await task();
  } finally {
    for (const [key, root] of frame.keys) {
      if (frame.ended) break;
      const holding = await acquire(key, root, frame.label);
      // An operation that did not wait for its question has ended meanwhile: nothing is to be held.
      if (frame.ended) release(holding);
      else frame.own.push(holding);
    }
  }
}

/**
 * Runs `task` outside the operation of this call chain: what it starts (a refresh of a view when an
 * operation's freeze ends, VcsFreezingProcess.Listener) takes locks as any other request would,
 * in its turn, and is never mistaken for a part of that operation.
 */
export function runOutsideRepositoryLocks<T>(task: () => T): T {
  return frames.exit(task);
}

/** The locks this call chain holds now, for work started here that runs later (a dialog's actions). */
export function captureRepositoryLocks(): readonly RepositoryLockHolding[] {
  return activeHoldings();
}

/**
 * Runs `task` as part of the operation that captured `captured`: while that operation still holds
 * a lock, taking it again does not wait; once it has released it, it is taken as usual.
 */
export function runWithRepositoryLocks<T>(captured: readonly RepositoryLockHolding[], task: () => T): T {
  const parent = frames.getStore();
  return frames.run({ own: [...captured], keys: [], label: "", parent, borrowed: true }, task);
}

/**
 * Runs `task` holding the lock of `root`, as withRepositoryLock does, for a wait its caller shows
 * itself and may give up (a HEAD | Staged | Local window loading its versions: closing it cancels
 * the loading, as closing IntelliJ's diff window does). The wait is not reported to the reporter
 * (setRepositoryLockWaitReporter), and when `cancelled` settles while it still waits it leaves the
 * queue: `task` does not run and the result is undefined.
 */
export function withRepositoryLockUnlessCancelled<T>(root: string, label: string, task: () => Promise<T> | T, cancelled: Promise<unknown>): Promise<T | undefined> {
  const key = repositoryLockKey(root);
  const parent = frames.getStore();
  const held = frameHoldings(parent);
  // Reentrant: this chain holds it already.
  if (held.some((holding) => holding.key === key)) return Promise.resolve().then(task);
  // A chain holding other repositories' locks takes it as withRepositoryLock does (the lock order).
  if (held.length > 0) return withRepositoryLock(root, label, task);
  /** `task` in a frame of its own holding the lock (withoutRepositoryLocks may let it go and take it again). */
  const runWith = (holding: RepositoryLockHolding): Promise<T> => {
    const frame: Frame = { own: [holding], keys: [[key, root]], label, parent };
    let result: Promise<T>;
    try {
      result = Promise.resolve(frames.run(frame, task));
    } catch (error) {
      result = Promise.reject(error);
    }
    return result.finally(() => {
      frame.ended = true;
      for (const own of frame.own.splice(0).reverse()) release(own);
    });
  };
  const state = states.get(key);
  if (!state || (!state.holder && state.waiters.length === 0)) {
    const holding = { key, label, active: true };
    states.set(key, { holder: holding, waiters: [] });
    return runWith(holding);
  }
  const queue = state;
  return new Promise<T | undefined>((resolve, reject) => {
    let settled = false;
    const waiter: Waiter = {
      label,
      grant: (holding) => {
        if (settled) {
          release(holding);
          return;
        }
        settled = true;
        runWith(holding).then(resolve, reject);
      },
    };
    queue.waiters.push(waiter);
    void cancelled.then(() => {
      if (settled) return;
      settled = true;
      const index = queue.waiters.indexOf(waiter);
      if (index >= 0) queue.waiters.splice(index, 1);
      resolve(undefined);
    });
  });
}
