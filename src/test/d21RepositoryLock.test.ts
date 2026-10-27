import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// D21 #1: Update Project saves the local changes (`stash create` → `stash store` → `reset --hard`),
// updates, and restores them. Nothing else of the extension may change the working tree, the
// index, the stash or refs in between (a stash popped in the Commit view was wiped by the reset):
// a per-repository lock (first in, first out, reentrant within one call chain, released on
// errors; IntelliJ: GitImplBase.lock with GitVcs's fair command lock, GitFreezingProcess) is held
// from saving to restoring. A change made from outside (another tool) between the snapshot and
// the reset is caught by comparing the snapshot with the working tree first: nothing is cleaned.

const mocks = vi.hoisted(() => ({ info: [] as string[], errors: [] as string[], warnings: [] as string[], panels: [] as any[] }));
vi.mock("vscode", () => {
  class FakePanel {
    iconPath: unknown;
    disposed = false;
    readonly posted: any[] = [];
    readonly listeners = new Set<(message: any) => unknown>();
    readonly disposeListeners = new Set<() => void>();
    readonly webview = {
      html: "",
      cspSource: "csp",
      asWebviewUri: (uri: unknown) => uri,
      postMessage: async (message: unknown) => {
        if (!this.disposed) this.posted.push(message);
        return !this.disposed;
      },
      onDidReceiveMessage: (listener: (message: any) => unknown) => {
        this.listeners.add(listener);
        return { dispose: () => this.listeners.delete(listener) };
      },
    };
    constructor(readonly viewType: string) {}
    onDidDispose(listener: () => void) {
      this.disposeListeners.add(listener);
      return { dispose: () => this.disposeListeners.delete(listener) };
    }
    reveal() {}
    dispose() {
      if (this.disposed) return;
      this.disposed = true;
      for (const listener of [...this.disposeListeners]) listener();
    }
    async receive(message: unknown) {
      for (const listener of [...this.listeners]) await listener(message);
    }
  }
  return {
    window: {
      showInformationMessage: async (message: string) => { mocks.info.push(message); return undefined; },
      showErrorMessage: async (message: string) => { mocks.errors.push(message); return undefined; },
      showWarningMessage: async (message: string) => { mocks.warnings.push(message); return undefined; },
      withProgress: async (_options: unknown, task: (progress: unknown) => unknown) => task({ report() {} }),
      createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
      createWebviewPanel: (viewType: string) => {
        const panel = new FakePanel(viewType);
        mocks.panels.push(panel);
        return panel;
      },
    },
    workspace: { getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }), textDocuments: [] },
    commands: { executeCommand: async () => undefined },
    env: { clipboard: { writeText: async () => undefined, readText: async () => "" } },
    Uri: {
      file: (fsPath: string) => ({ fsPath, toString: () => fsPath }),
      joinPath: (...parts: unknown[]) => ({ path: parts.join("/") }),
      from: (parts: any) => ({ ...parts, toString: () => `${parts.scheme}:${parts.path}?${parts.query}` }),
    },
    ViewColumn: { Active: -1, Beside: -2 },
    ProgressLocation: { Notification: 15, Window: 10 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    ThemeIcon: class { constructor(readonly id: string) {} },
    EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} },
  };
});

import { GitService } from "../git/GitService";
import { updateProject } from "../updateProject";

beforeAll(() => {
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_EDITOR: ":" } }).trim();
}
const read = (dir: string, file: string) => (fs.existsSync(path.join(dir, file)) ? fs.readFileSync(path.join(dir, file), "utf8") : null);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};
function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([promise, sleep(ms).then(() => { throw new Error(`timed out: ${what}`); })]);
}

let base: string;
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d21-lock-")));
  mocks.info = []; mocks.errors = []; mocks.warnings = []; mocks.panels = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

describe("D21 #1: the repository lock", () => {
  it("is first in, first out", async () => {
    const { withRepositoryLock } = await import("../git/repositoryLock");
    const order: number[] = [];
    let release!: () => void;
    const first = withRepositoryLock(base, "first", () => new Promise<void>((resolve) => (release = resolve)));
    const waiting = [1, 2, 3, 4].map((index) => withRepositoryLock(base, `op ${index}`, async () => {
      order.push(index);
      await sleep(index % 2 ? 5 : 1);
    }));
    await settle();
    expect(order).toEqual([]);
    release();
    await Promise.all([first, ...waiting]);
    expect(order).toEqual([1, 2, 3, 4]);
  });

  it("is reentrant within one call chain, also for a path of the same repository", async () => {
    const { withRepositoryLock, holdsRepositoryLock } = await import("../git/repositoryLock");
    const link = path.join(base, "link");
    fs.mkdirSync(path.join(base, "repo"));
    fs.symlinkSync(path.join(base, "repo"), link);
    const result = await withTimeout(withRepositoryLock(path.join(base, "repo"), "outer", async () => {
      expect(holdsRepositoryLock(link)).toBe(true);
      return withRepositoryLock(link, "inner", async () => withRepositoryLock(path.join(base, "repo"), "innermost", async () => 42));
    }), 2000, "nested locks");
    expect(result).toBe(42);
    expect(holdsRepositoryLock(link)).toBe(false);
  });

  it("is released when the operation fails", async () => {
    const { withRepositoryLock, repositoryLockHolder } = await import("../git/repositoryLock");
    await expect(withRepositoryLock(base, "failing", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(repositoryLockHolder(base)).toBeUndefined();
    await expect(withTimeout(withRepositoryLock(base, "next", async () => "ran"), 1000, "after failure")).resolves.toBe("ran");
  });

  it("several repositories are locked in the order of their paths: two operations asking in opposite orders do not deadlock", async () => {
    const { withRepositoryLocks } = await import("../git/repositoryLock");
    const a = path.join(base, "a");
    const b = path.join(base, "b");
    fs.mkdirSync(a);
    fs.mkdirSync(b);
    const done: string[] = [];
    await withTimeout(Promise.all(Array.from({ length: 20 }, (_, index) => withRepositoryLocks(index % 2 ? [a, b] : [b, a], `op ${index}`, async () => {
      await sleep(1);
      done.push(`op ${index}`);
    }))), 5000, "opposite orders");
    expect(done).toHaveLength(20);
  });

  it("an operation that has to wait is told what it waits for", async () => {
    const { withRepositoryLock, setRepositoryLockWaitReporter } = await import("../git/repositoryLock");
    const waits: Array<{ label: string; holder: string }> = [];
    let granted: Promise<void> | undefined;
    setRepositoryLockWaitReporter((wait, whenGranted) => {
      waits.push({ label: wait.label, holder: wait.holder });
      granted = whenGranted;
    });
    try {
      let release!: () => void;
      const update = withRepositoryLock(base, "Git Update", () => new Promise<void>((resolve) => (release = resolve)));
      const pop = withRepositoryLock(base, "Git unstash", async () => undefined);
      await settle();
      expect(waits).toEqual([{ label: "Git unstash", holder: "Git Update" }]);
      release();
      await Promise.all([update, pop, granted]);
    } finally {
      setRepositoryLockWaitReporter(undefined);
    }
  });

  it("a dialog that is part of an operation holding the lock runs its own Git commands without waiting for it (captured chain); after the operation it waits as usual", async () => {
    const { withRepositoryLock, captureRepositoryLocks, runWithRepositoryLocks } = await import("../git/repositoryLock");
    let captured: ReturnType<typeof captureRepositoryLocks> = [];
    let dialogDone!: () => void;
    const dialogClosed = new Promise<void>((resolve) => (dialogDone = resolve));
    // The operation opens its dialog and waits for it (a modal dialog in IntelliJ).
    const operation = withRepositoryLock(base, "Git Update", async () => {
      captured = captureRepositoryLocks();
      await dialogClosed;
    });
    await settle();
    // The user acts in the dialog: another call chain (a webview message), run in the operation's.
    await withTimeout(runWithRepositoryLocks(captured, () => withRepositoryLock(base, "Resolve Conflicts", async () => "accepted")), 2000, "dialog action");
    dialogDone();
    await operation;
    // The operation is over: the dialog's chain no longer holds the lock.
    let release!: () => void;
    const other = withRepositoryLock(base, "other", () => new Promise<void>((resolve) => (release = resolve)));
    let ran = false;
    const late = runWithRepositoryLocks(captured, () => withRepositoryLock(base, "late", async () => { ran = true; }));
    await settle();
    expect(ran).toBe(false);
    release();
    await Promise.all([other, late]);
    expect(ran).toBe(true);
  });

  it("the Git commands that take it are IntelliJ's WRITE commands (GitCommand locking policy) and the ones changing the repository here", async () => {
    const { gitCommandTakesLock } = await import("../git/gitLocking");
    const write = [["add", "-A"], ["checkout", "--", "x"], ["commit", "-m", "m"], ["commit-tree", "t"], ["cherry-pick", "h"], ["merge", "x"], ["mv", "a", "b"],
      ["pull"], ["rebase", "x"], ["reset", "--hard"], ["restore", "x"], ["revert", "h"], ["rm", "x"], ["stash", "push"], ["stash", "pop"], ["stash", "create"],
      ["stash", "store", "-m", "m", "h"], ["stash", "drop", "stash@{0}"], ["submodule", "update"], ["update-index", "--add", "x"], ["update-ref", "r", "h"],
      ["hash-object", "-w", "x"], ["apply", "x.patch"], ["apply", "--cached", "x.patch"], ["apply", "--3way", "x.patch"], ["merge-file", "-L", "a", "x", "y", "z"],
      ["read-tree", "HEAD"], ["clean", "-f"], ["remote", "prune", "origin"], ["-c", "core.quotepath=false", "add", "x"]];
    const read = [["status", "--porcelain=v1"], ["log"], ["show", "-s"], ["diff", "--quiet"], ["cat-file", "blob", "h"], ["rev-parse", "HEAD"], ["ls-files", "-s"],
      ["stash", "list"], ["stash", "show", "h"], ["fetch", "origin"], ["push", "origin", "main"], ["branch", "x"], ["tag", "t"], ["config", "a", "b"],
      ["remote", "add", "o", "u"], ["worktree", "list"], ["clone", "u"], ["apply", "--check", "x.patch"], ["merge-file", "-p", "x", "y", "z"], ["blame", "x"]];
    for (const args of write) expect(gitCommandTakesLock(args), args.join(" ")).toBe(true);
    for (const args of read) expect(gitCommandTakesLock(args), args.join(" ")).toBe(false);
  });
});

/**
 * A repository `a` tracking a remote with a new commit (remote.txt), with local changes: a.txt
 * modified, s.txt staged as a new file; an unpushed commit, so the update rebases and must save
 * the changes. A stash entry P (p.txt changed) for the Commit view to pop.
 */
function fixture(name: string) {
  const root = path.join(base, name);
  fs.mkdirSync(root);
  const remote = path.join(root, "remote.git");
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  const dir = path.join(root, "a");
  fs.mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  for (const file of ["a", "b", "c", "p"]) fs.writeFileSync(path.join(dir, `${file}.txt`), `${file}\n`);
  git(dir, "add", "-A"); git(dir, "commit", "-qm", "init");
  git(dir, "remote", "add", "origin", remote);
  git(dir, "push", "-q", "-u", "origin", "main");
  fs.writeFileSync(path.join(dir, "l.txt"), "local commit\n");
  git(dir, "add", "-A"); git(dir, "commit", "-qm", "local work");
  const other = path.join(root, "other");
  git(root, "clone", "-q", remote, other);
  fs.writeFileSync(path.join(other, "remote.txt"), "remote\n");
  git(other, "add", "-A"); git(other, "commit", "-qm", "remote change"); git(other, "push", "-q", "origin", "main");
  fs.writeFileSync(path.join(dir, "p.txt"), "p\npopped\n");
  git(dir, "stash", "push", "-q", "-m", "P", "--", "p.txt");
  const popped = git(dir, "rev-parse", "stash@{0}");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\nmine\n");
  fs.writeFileSync(path.join(dir, "s.txt"), "staged\n");
  git(dir, "add", "s.txt");
  return { dir, popped };
}

async function commitPanel(dir: string) {
  const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
  const service = new GitService(dir);
  const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, service);
  const posted: any[] = [];
  (provider as any)._postMessage = (message: any) => posted.push(message);
  (provider as any)._view = { webview: { postMessage: (message: any) => posted.push(message) } };
  (provider as any)._webviewReady = true;
  return (message: any) => (provider as any)._handleMessage(message) as Promise<void>;
}

/**
 * A webview message comes in on its own call chain, never inside the Update's (whose lock is
 * reentrant within its chain): requests posted from inside the Update are run by this loop, which
 * was started outside it (an awaited promise resumes in the awaiting function's context).
 */
function webviewChain() {
  const queue: Array<{ run: () => Promise<unknown>; started: (running: { done: Promise<unknown> }) => void }> = [];
  let wake: (() => void) | undefined;
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      const item = queue.shift();
      if (!item) {
        await new Promise<void>((resolve) => (wake = resolve));
        continue;
      }
      // Wrapped: resolving with a promise would wait for it.
      item.started({ done: item.run() });
    }
  })();
  return {
    /** Runs `run` on the webview's chain; resolves to `{ done }` once started. */
    post: (run: () => Promise<unknown>) => new Promise<{ done: Promise<unknown> }>((started) => {
      queue.push({ run, started });
      wake?.();
    }),
    stop: () => {
      stopped = true;
      wake?.();
      return loop;
    },
  };
}

/** Runs `inject(args, count)` after the Git commands of the service (other operations interleave there). */
function after(service: GitService, inject: (args: string[], count: number) => Promise<void> | void): void {
  const original = service.git.bind(service);
  let count = 0;
  vi.spyOn(service, "git").mockImplementation(async (args: string[], ...rest: any[]) => {
    const output = await original(args, ...rest);
    await inject(args, ++count);
    return output;
  });
}

const update = (service: GitService) => updateProject({
  roots: [{ service, name: "a" }], method: "rebase", saveChangesPolicy: "stash", sync: false, shelve: vi.fn(),
});
const isStash = (args: string[], sub: string) => args[0] === "stash" && args[1] === sub;

describe("D21 #1: nothing is lost between saving the local changes and cleaning the working tree", () => {
  it("a stash popped in the Commit view right after `stash create` waits for the Update and is not wiped", async () => {
    const { dir, popped } = fixture("pop");
    const service = new GitService(dir);
    const send = await commitPanel(dir);
    const webview = webviewChain();
    let pop: Promise<unknown> | undefined;
    let creates = 0;
    after(service, async (args) => {
      if (isStash(args, "create")) creates++;
      if (!pop && isStash(args, "create")) {
        pop = (await webview.post(() => send({ type: "stash-pop", index: 0, hash: popped }))).done;
        // Without the lock the pop runs now (before the reset); with it, it waits for the Update.
        await Promise.race([pop, sleep(1500)]);
      }
    });
    await expect(update(service)).resolves.toBe("success");
    await withTimeout(pop!, 10000, "the pop after the update");
    await webview.stop();
    // The popped stash's change is in the working tree, and its entry is gone (applied, not lost).
    expect(read(dir, "p.txt")).toBe("p\npopped\n");
    expect(git(dir, "stash", "list")).toBe("");
    expect(read(dir, "remote.txt")).toBe("remote\n");
    expect(read(dir, "a.txt")).toBe("a\nmine\n");
    expect(git(dir, "diff", "--cached", "--name-only")).toBe("s.txt");
    expect(mocks.errors).toEqual([]);
    // The Update did not even have to save its changes again: the pop waited for it (one
    // `stash create` for the entry, one for the comparison).
    expect(creates).toBe(2);
  }, 30_000);

  it("a file written by another tool right after `stash create` is not wiped: the changes are saved again", async () => {
    const { dir } = fixture("external");
    const service = new GitService(dir);
    let written = false;
    after(service, (args) => {
      if (!written && isStash(args, "create")) {
        written = true;
        fs.writeFileSync(path.join(dir, "c.txt"), "c\nexternal\n");
      }
    });
    await expect(update(service)).resolves.toBe("success");
    expect(read(dir, "c.txt")).toBe("c\nexternal\n");
    expect(read(dir, "a.txt")).toBe("a\nmine\n");
    expect(read(dir, "remote.txt")).toBe("remote\n");
    // Only P is left: the first entry (without c.txt) was removed again, the second one restored.
    expect(git(dir, "stash", "list", "--format=%gs")).toBe("On main: P");
  }, 30_000);

  it("changes that keep changing are not cleaned at all: the update is refused and nothing is lost", async () => {
    const { dir } = fixture("keeps-changing");
    const service = new GitService(dir);
    let writes = 0;
    after(service, (args) => {
      if (isStash(args, "store")) fs.writeFileSync(path.join(dir, "c.txt"), `c\nwrite ${++writes}\n`);
    });
    await expect(update(service)).resolves.toBe("error");
    expect(read(dir, "c.txt")).toBe(`c\nwrite ${writes}\n`);
    expect(read(dir, "a.txt")).toBe("a\nmine\n");
    expect(read(dir, "remote.txt")).toBeNull();
    expect(git(dir, "stash", "list", "--format=%gs")).toBe("On main: P");
    expect(mocks.errors.join("\n")).toMatch(/kept changing while they were being saved/);
  }, 30_000);

  /**
   * Random interleavings: after a random Git command of the Update, the Commit view pops P, stages
   * c.txt's change, or another tool writes a file. Invariant: every change made by anyone is in
   * the working tree (or index) at the end — or still in a stash entry —, and the Update's own
   * changes come back.
   */
  it("random interleavings of the Commit view and other tools with the Update: no change is lost", async () => {
    function mulberry32(seed: number): () => number {
      return () => {
        seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }
    const violations: string[] = [];
    let betweenSnapshotAndReset = 0;
    for (let seed = 1; seed <= 24; seed++) {
      const random = mulberry32(seed);
      const { dir, popped } = fixture(`seed-${seed}`);
      const service = new GitService(dir);
      const send = await commitPanel(dir);
      const webview = webviewChain();
      const actions = ["pop", "stage", "external"].filter(() => random() < 0.7);
      if (actions.length === 0) actions.push("pop");
      const at = new Map(actions.map((action) => [action, 1 + Math.floor(random() * 14)] as const));
      const pending: Array<Promise<unknown>> = [];
      // b.txt's change is one of the local changes; the Commit view stages it during the Update.
      fs.writeFileSync(path.join(dir, "b.txt"), "b\nstaged by the view\n");
      let creates = 0;
      /** The command after which only `reset --hard` follows: the gap `git stash push` has too. */
      let inResidualGap = false;
      const trace: string[] = [];
      after(service, async (args, count) => {
        if (isStash(args, "create")) creates++;
        inResidualGap = isStash(args, "create") && creates % 2 === 0;
        trace.push(`${count}:${args.slice(0, 2).join(" ")}`);
        for (const [action, when] of at) {
          if (when !== count) continue;
          if (creates > 0 && !args.includes("--hard")) betweenSnapshotAndReset++;
          if (action === "pop") pending.push((await webview.post(() => send({ type: "stash-pop", index: 0, hash: popped }))).done);
          else if (action === "stage") pending.push((await webview.post(() => send({ type: "stage-files", paths: ["b.txt"] }))).done);
          else if (inResidualGap) at.delete(action); // an outside write there is lost by `git stash push` too
          else fs.writeFileSync(path.join(dir, "c.txt"), "c\nexternal\n");
          await Promise.race([Promise.all(pending), sleep(300)]);
        }
      });
      const result = await update(service);
      await withTimeout(Promise.all(pending), 10000, `seed ${seed}: the Commit view's operations`);
      await webview.stop();
      const context = `seed ${seed} (${[...at].map(([action, when]) => `${action}@${when}`).join(", ")}): result ${result} [${trace.join(" ")}]`;
      const has = (file: string, text: string) => read(dir, file) === text;
      const stashed = git(dir, "stash", "list", "--format=%gs");
      if (result === "success") {
        if (!has("a.txt", "a\nmine\n")) violations.push(`${context}: a.txt is ${JSON.stringify(read(dir, "a.txt"))}`);
        if (!git(dir, "diff", "--cached", "--name-only").split("\n").includes("s.txt")) violations.push(`${context}: s.txt is not staged`);
      } else if (!stashed.includes("Uncommitted changes before Update") && !has("a.txt", "a\nmine\n")) {
        violations.push(`${context}: the Update's own changes are neither back nor stashed`);
      }
      // A change may also be in the Update's own entry (an update that failed keeps it).
      const inStash = (text: string) => git(dir, "stash", "list", "-p").includes(text);
      if (at.has("pop") && !has("p.txt", "p\npopped\n") && !stashed.includes("On main: P") && !inStash("+popped")) violations.push(`${context}: P's change is lost`);
      if (!has("b.txt", "b\nstaged by the view\n") && !inStash("staged by the view")) {
        violations.push(`${context}: b.txt's change is lost`);
      }
      if (at.has("external") && !has("c.txt", "c\nexternal\n") && !inStash("+external")) {
        violations.push(`${context}: c.txt's change is lost`);
      }
      mocks.errors = []; mocks.warnings = [];
      vi.restoreAllMocks();
    }
    expect(violations).toEqual([]);
    expect(betweenSnapshotAndReset).toBeGreaterThan(5);
  }, 240_000);
});

/** A repository stopped on a merge conflict in f.txt. */
function conflicted(name: string): string {
  const dir = path.join(base, name);
  fs.mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "f.txt"), "base\n");
  git(dir, "add", "-A"); git(dir, "commit", "-qm", "base");
  git(dir, "checkout", "-q", "-b", "other");
  fs.writeFileSync(path.join(dir, "f.txt"), "theirs\n");
  git(dir, "commit", "-qam", "theirs");
  git(dir, "checkout", "-q", "main");
  fs.writeFileSync(path.join(dir, "f.txt"), "ours\n");
  git(dir, "commit", "-qam", "ours");
  try { git(dir, "merge", "other"); } catch { /* conflict */ }
  return dir;
}

const dialogContext = () => ({
  extensionUri: { fsPath: "/ext" },
  globalState: { get: () => undefined, update: async () => undefined },
  workspaceState: { get: () => undefined, update: async () => undefined },
});

describe("D21 #1: a conflict dialog shown while the lock is held (deadlock audit)", () => {
  it("an operation holding the lock waits for its Conflicts dialog: Accept Theirs in the dialog completes (timeout 10 s)", async () => {
    const dir = conflicted("modal");
    const service = new GitService(dir);
    const { withRepositoryLock } = await import("../git/repositoryLock");
    const { ConflictsDialogPanel } = await import("../providers/MergeConflictsPanels");
    let shown!: () => void;
    const dialogShown = new Promise<void>((resolve) => (shown = resolve));
    // IntelliJ's GitConflictResolver.merge(): the dialog is modal inside the operation.
    const operation = withRepositoryLock(dir, "Git merge", async () => {
      await ConflictsDialogPanel.show(dialogContext() as any, service);
      shown();
      await ConflictsDialogPanel.whenClosed(service);
    });
    await dialogShown;
    const panel = mocks.panels.find((candidate) => candidate.viewType === "intellijGit.conflicts");
    await panel.receive({ type: "ready" });
    // The user's clicks arrive as webview messages: another call chain. Accept Theirs resolves the
    // file in the dialog; Accept and Finish writes it (git add) and closes the dialog.
    await withTimeout(panel.receive({ type: "accept", paths: ["f.txt"], side: "theirs" }), 10000, "Accept Theirs in the dialog");
    await withTimeout(panel.receive({ type: "accept-and-finish" }), 10000, "Accept and Finish in the dialog");
    await withTimeout(operation, 10000, "the operation after its dialog closed");
    expect(read(dir, "f.txt")).toBe("theirs\n");
    expect(git(dir, "diff", "--name-only", "--diff-filter=U")).toBe("");
  }, 30_000);

  it("Update Project whose restored changes conflict opens the Conflicts dialog under its lock; resolving there completes (timeout 10 s)", async () => {
    // a.txt changed locally and by the remote: unstashing after the rebase conflicts.
    const root = path.join(base, "unstash");
    fs.mkdirSync(root);
    const remote = path.join(root, "remote.git");
    git(root, "init", "-q", "--bare", "-b", "main", remote);
    const dir = path.join(root, "a");
    fs.mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
    git(dir, "add", "-A"); git(dir, "commit", "-qm", "init");
    git(dir, "remote", "add", "origin", remote);
    git(dir, "push", "-q", "-u", "origin", "main");
    fs.writeFileSync(path.join(dir, "l.txt"), "l\n");
    git(dir, "add", "-A"); git(dir, "commit", "-qm", "local");
    const other = path.join(root, "other");
    git(root, "clone", "-q", remote, other);
    fs.writeFileSync(path.join(other, "a.txt"), "a\ntheirs\n");
    git(other, "commit", "-qam", "remote"); git(other, "push", "-q", "origin", "main");
    fs.writeFileSync(path.join(dir, "a.txt"), "a\nmine\n");
    const service = new GitService(dir);
    const { setConflictsDialogOpener } = await import("../providers/sequencerNotifications");
    const { ConflictsDialogPanel } = await import("../providers/MergeConflictsPanels");
    let opened: Promise<void> | undefined;
    setConflictsDialogOpener((target) => (opened = ConflictsDialogPanel.show(dialogContext() as any, target)));
    try {
      await expect(update(service)).resolves.toBe("success");
      await withTimeout(opened!, 10000, "the dialog opening");
      const panel = mocks.panels.find((candidate) => candidate.viewType === "intellijGit.conflicts");
      expect(panel, "the Conflicts dialog").toBeDefined();
      await panel.receive({ type: "ready" });
      await withTimeout(panel.receive({ type: "accept", paths: ["a.txt"], side: "yours" }), 10000, "Accept Yours in the dialog");
      await withTimeout(panel.receive({ type: "accept-and-finish" }), 10000, "Accept and Finish in the dialog");
      expect(git(dir, "diff", "--name-only", "--diff-filter=U")).toBe("");
      expect(read(dir, "remote.txt")).toBeNull();
    } finally {
      setConflictsDialogOpener(undefined);
    }
  }, 30_000);
});
