import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// D22-A I1 (D22-A #1): while an operation that saves the local changes, changes the working tree and
// restores them runs (Update Project with the stash or the shelf, a GitPreservingProcess…), nothing
// derived from the working tree that is kept may change: the files of the changelists, the lines'
// changelists, the trackers set up or released. IntelliJ: GitPreservingProcess.execute runs as a
// GitFreezingProcess → VcsFreezingProcess → ChangeListManagerImpl.freeze (updateRequestsQueue.pause,
// "Local changes are not available until Git Update is finished") and LineStatusTrackerManager freezes
// every tracker (DocumentTracker.freeze; unfreeze compares the text before with the text now). When the
// operation ends — restored, with conflicts, not restored — the changelists are updated once.
// A refresh of the Commit view (its file watcher), a refresh of the partial changelists (a document
// reloaded by VS Code), editor tabs closed and opened all come between saving and restoring here.
// Only APIs the S22 baseline has too.

const mocks = vi.hoisted(() => ({
  info: [] as string[],
  warnings: [] as string[],
  errors: [] as string[],
  documents: [] as any[],
  tabs: [] as any[],
  tabListeners: [] as Array<(event: any) => void>,
  TabInputText: class { constructor(readonly uri: unknown) {} },
}));
vi.mock("vscode", () => {
  class FakePanel {
    disposed = false;
    readonly webview = {
      html: "",
      cspSource: "csp",
      asWebviewUri: (uri: unknown) => uri,
      postMessage: async () => true,
      onDidReceiveMessage: () => ({ dispose() {} }),
    };
    constructor(readonly viewType: string) {}
    onDidDispose() { return { dispose() {} }; }
    onDidChangeViewState() { return { dispose() {} }; }
    reveal() {}
    dispose() { this.disposed = true; }
  }
  return {
    window: {
      showInformationMessage: vi.fn(async (message: string) => { mocks.info.push(message); return undefined; }),
      showWarningMessage: vi.fn(async (message: string) => { mocks.warnings.push(message); return undefined; }),
      showErrorMessage: vi.fn(async (message: string) => { mocks.errors.push(message); return undefined; }),
      withProgress: async (_options: unknown, task: (progress: unknown) => unknown) => task({ report() {} }),
      createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
      createWebviewPanel: (viewType: string) => new FakePanel(viewType),
      activeTextEditor: undefined,
      tabGroups: {
        get all() { return [{ tabs: mocks.tabs }]; },
        onDidChangeTabs: (listener: (event: any) => void) => {
          mocks.tabListeners.push(listener);
          return { dispose() {} };
        },
      },
    },
    TabInputText: mocks.TabInputText,
    TabInputTextDiff: class { constructor(readonly original: unknown, readonly modified: unknown) {} },
    commands: { executeCommand: vi.fn(async () => undefined) },
    workspace: {
      getConfiguration: () => ({ get: (key: string, fallback?: unknown) => (key === "enableStagingArea" ? false : fallback) }),
      get textDocuments() { return mocks.documents; },
      saveAll: async () => true,
      onDidChangeTextDocument: () => ({ dispose() {} }),
      createFileSystemWatcher: () => ({ onDidChange: () => ({ dispose() {} }), onDidCreate: () => ({ dispose() {} }), onDidDelete: () => ({ dispose() {} }), dispose() {} }),
    },
    env: { clipboard: { writeText: vi.fn(), readText: vi.fn() } },
    Uri: {
      file: (fsPath: string) => ({ scheme: "file", fsPath, path: fsPath, toString: () => fsPath }),
      from: (parts: any) => ({ ...parts, toString: () => `${parts.scheme}:${parts.path}?${parts.query}` }),
      joinPath: (...parts: Array<{ fsPath?: string } | string>) => ({
        fsPath: parts.map((part) => (typeof part === "string" ? part : (part.fsPath ?? ""))).join("/"),
      }),
    },
    ViewColumn: { Active: -1, Beside: -2 },
    ProgressLocation: { Notification: 15, Window: 10 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    ThemeIcon: class { constructor(readonly id: string) {} },
    EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} },
  };
});

import { GitService } from "../git/GitService";
import { ShelfManager } from "../git/ShelfManager";
import { updateProject } from "../updateProject";

beforeAll(() => {
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
  });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_EDITOR: ":" } }).trim();
const text = (lines: string[]) => lines.map((line) => `${line}\n`).join("");
const HEAD = text(["a", "b", "c", "d", "e", "f", "g", "h", "i"]);
/** f.txt's local change: B for the active changelist, H moved to Other. */
const LOCAL = text(["a", "B", "c", "d", "e", "f", "g", "H", "i"]);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};
function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([promise, sleep(ms).then(() => { throw new Error(`timed out: ${what}`); })]);
}

let base: string;
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d22a-freeze-")));
  mocks.info = []; mocks.warnings = []; mocks.errors = [];
  mocks.documents = []; mocks.tabs = []; mocks.tabListeners = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

/**
 * Repository `a` tracking a remote with a new commit (remote.txt), an unpushed commit (so the update
 * rebases and must save the changes), and local changes: a.txt, f.txt (two ranges), s.txt staged new.
 * `conflict`: c.txt changed both locally and by the remote commit (the restore conflicts).
 */
function fixture(name: string, conflict = false) {
  const root = path.join(base, name);
  fs.mkdirSync(root);
  const remote = path.join(root, "remote.git");
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  const dir = path.join(root, "a");
  fs.mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  fs.writeFileSync(path.join(dir, "c.txt"), "c\n");
  fs.writeFileSync(path.join(dir, "f.txt"), HEAD);
  git(dir, "add", "-A"); git(dir, "commit", "-qm", "init");
  git(dir, "remote", "add", "origin", remote);
  git(dir, "push", "-q", "-u", "origin", "main");
  fs.writeFileSync(path.join(dir, "l.txt"), "local commit\n");
  git(dir, "add", "-A"); git(dir, "commit", "-qm", "local work");
  const other = path.join(root, "other");
  git(root, "clone", "-q", remote, other);
  git(other, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(other, "remote.txt"), "remote\n");
  if (conflict) fs.writeFileSync(path.join(other, "c.txt"), "c\nremote\n");
  git(other, "add", "-A"); git(other, "commit", "-qm", "remote change"); git(other, "push", "-q", "origin", "main");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\nmine\n");
  fs.writeFileSync(path.join(dir, "f.txt"), LOCAL);
  if (conflict) fs.writeFileSync(path.join(dir, "c.txt"), "c\nmine\n");
  fs.writeFileSync(path.join(dir, "s.txt"), "staged\n");
  git(dir, "add", "s.txt");
  return { dir };
}

/**
 * A webview message comes in on its own call chain, never inside the Update's: requests made from
 * inside the Update are run by this loop, started outside it.
 */
function outsideChain() {
  const queue: Array<{ run: () => Promise<unknown>; done: (value: unknown) => void; fail: (error: unknown) => void }> = [];
  let wake: (() => void) | undefined;
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      const item = queue.shift();
      if (!item) {
        await new Promise<void>((resolve) => (wake = resolve));
        continue;
      }
      item.run().then(item.done, item.fail);
    }
  })();
  return {
    run: <T>(run: () => Promise<T>) => new Promise<T>((done, fail) => {
      queue.push({ run, done: done as (value: unknown) => void, fail });
      wake?.();
    }),
    stop: () => {
      stopped = true;
      wake?.();
      return loop;
    },
  };
}

/** Runs `inject(args, count)` after each Git command of the service (the Update's). */
function after(service: GitService, inject: (args: string[], count: number) => Promise<void> | void): void {
  const original = service.git.bind(service);
  let count = 0;
  vi.spyOn(service, "git").mockImplementation(async (args: string[], ...rest: any[]) => {
    const output = await original(args, ...rest);
    await inject(args, ++count);
    return output;
  });
}

const update = (service: GitService, policy: "stash" | "shelve") => updateProject({
  roots: [{ service, name: "a" }], method: "rebase", saveChangesPolicy: policy, sync: false,
  // extension.ts: GitShelveChangesSaver with the repository's shelf.
  shelve: async (rootService, files, name) => {
    const shelf = new ShelfManager(rootService, rootService.workspaceRoot);
    const entry = await shelf.shelveFiles(files, name);
    return { restore: () => shelf.unshelve(entry.id) };
  },
});

async function commitView(dir: string) {
  const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
  const service = new GitService(dir);
  const provider: any = new CommitPanelProvider({ fsPath: "/extension" } as any, service);
  const posted: any[] = [];
  provider._postMessage = (message: any) => posted.push(message);
  const send = (message: any) => provider._handleMessage(message) as Promise<void>;
  const manager = () => provider._getChangelistManager();
  const lists = (): Array<{ id: string; name: string; files: string[]; partial?: string[]; isDefault?: boolean }> => manager().getAll();
  const idOf = (name: string) => lists().find((list) => list.name === name)!.id;
  const ownerOf = (file: string) => lists().find((list) => list.files.includes(file))?.name;
  const partialIn = (file: string) => lists().filter((list) => (list.partial ?? []).includes(file)).map((list) => list.name);
  const refresh = () => send({ type: "fetch-status" });
  /** What a commit of the changelist takes of f.txt: undefined all of it, null nothing, else the content. */
  const commitOf = async (id: string): Promise<string | undefined | null> => {
    if (!lists().some((list) => list.id === id && (list.files.includes("f.txt") || (list.partial ?? []).includes("f.txt")))) return null;
    const result = await provider._changesToCommit(service, ["f.txt"], { "f.txt": [id] });
    // D22 integration (with D22-B): the content of a partial commit is the file's bytes (FaithfulBytes).
    if (result.partial?.["f.txt"] !== undefined) return Buffer.from(result.partial["f.txt"]).toString("utf8");
    return result.only?.includes("f.txt") ? undefined : null;
  };
  const fileUri = () => ({ scheme: "file", fsPath: path.join(dir, "f.txt"), toString: () => path.join(dir, "f.txt") });
  /** f.txt in an editor tab; its document's text is the file's (VS Code reloads a document that is not dirty). */
  const openTab = () => {
    mocks.documents = [{ uri: fileUri(), getText: () => fs.readFileSync(path.join(dir, "f.txt"), "utf8"), isDirty: false }];
    const opened = [{ input: new mocks.TabInputText(fileUri()) }];
    mocks.tabs = opened;
    for (const listener of mocks.tabListeners) listener({ opened, changed: [], closed: [] });
  };
  const closeTab = () => {
    const closed = mocks.tabs;
    mocks.tabs = [];
    for (const listener of mocks.tabListeners) listener({ opened: [], changed: [], closed });
  };
  const moveLines = async (lines: number[], changelistId: string) => {
    const editor = { document: { uri: { scheme: "file", fsPath: path.join(dir, "f.txt") }, getText: () => fs.readFileSync(path.join(dir, "f.txt"), "utf8") } };
    await provider.moveLinesToAnotherChangelist(editor, new Set(lines));
    const dialog = [...posted].reverse().find((message) => message.type === "show-move-lines-dialog");
    expect(dialog, "the Move Lines dialog").toBeDefined();
    posted.splice(posted.indexOf(dialog), 1);
    await send({ type: "changelist-move-lines", filePath: "f.txt", ranges: dialog.ranges, changelistId });
  };
  /** Everything the view has queued, done. */
  const settled = async () => {
    for (let i = 0; i < 4; i++) {
      await sleep(30);
      await provider._gitOpChain;
    }
  };
  provider.watchDocuments();
  await send({ type: "webview-ready" });
  await send({ type: "changelist-create", name: "Other" });
  return { provider, service, posted, send, lists, idOf, ownerOf, partialIn, refresh, commitOf, openTab, closeTab, moveLines, settled };
}

type View = Awaited<ReturnType<typeof commitView>>;

/** a.txt moved to Other; in f.txt (open in an editor) the H line moved to Other, B stays in Changes. */
async function arrange(view: View) {
  view.openTab();
  await view.settled();
  await view.refresh();
  await view.send({ type: "move-to-changelist", filePath: "a.txt", changelistId: view.idOf("Other") });
  await view.moveLines([7], view.idOf("Other"));
  await view.refresh();
  expectArranged(view, "arranged");
  return await expectCommits(view);
}

function expectArranged(view: View, when: string) {
  expect({ when, a: view.ownerOf("a.txt"), f: view.ownerOf("f.txt"), partial: view.partialIn("f.txt") })
    .toEqual({ when, a: "Other", f: "Changes", partial: ["Other"] });
}

/** Each changelist commits its own lines of f.txt. */
async function expectCommits(view: View) {
  const other = await view.commitOf(view.idOf("Other"));
  const changes = await view.commitOf(view.idOf("Changes"));
  expect({ other, changes }).toEqual({
    other: text(["a", "b", "c", "d", "e", "f", "g", "H", "i"]),
    changes: text(["a", "B", "c", "d", "e", "f", "g", "h", "i"]),
  });
  return { other, changes };
}

/** The kept state of the changelists: the files in the repository's store. */
function stored(dir: string): string {
  const store = path.join(dir, ".git", "intellij-git");
  return ["changelists.json", "changelist-ranges.json"]
    .map((name) => `${name}: ${fs.existsSync(path.join(store, name)) ? fs.readFileSync(path.join(store, name), "utf8") : "-"}`)
    .join("\n");
}

/** Everything a refresh of the view can do while the Update runs: status, partial changelists, the editor's tabs. */
async function refreshEverything(view: View) {
  await view.refresh();
  await view.provider.refreshPartialChangelists(["f.txt"]);
  // The tab closed (its tracker checked with the text it has now: the operation's) and, once that
  // was handled, opened again.
  view.closeTab();
  await view.settled();
  view.openTab();
  await view.settled();
}

const isUpdateCommand = (args: string[]) => args[0] === "rebase" || (args[0] === "merge" && args[1] !== "--ff-only" && args[1] !== "--is-ancestor");

describe("D22-A I1: the local changes are frozen while the Update has them saved", () => {
  for (const policy of ["stash", "shelve"] as const) {
    it(`${policy}: a refresh between saving and restoring changes no changelist; the changes come back to theirs`, async () => {
      const { dir } = fixture(`plain-${policy}`);
      const view = await commitView(dir);
      await arrange(view);
      const before = stored(dir);
      const service = new GitService(dir);
      const chain = outsideChain();
      let during: { stored: string; a?: string; ranges: unknown } | undefined;
      after(service, async (args) => {
        if (during || !isUpdateCommand(args)) return;
        // Saved, updated, not restored yet: the working tree has none of the local changes.
        expect(fs.readFileSync(path.join(dir, "f.txt"), "utf8")).toBe(HEAD);
        await withTimeout(chain.run(() => refreshEverything(view)), 10_000, "the refresh during the update");
        during = { stored: stored(dir), a: view.ownerOf("a.txt"), ranges: view.provider._getChangelistManager().rangeAssignments("f.txt").length };
      });
      await expect(update(service, policy)).resolves.toBe("success");
      await chain.stop();
      expect(during, "the refresh ran during the update").toBeDefined();
      // Nothing kept was changed while frozen.
      expect(during!.stored).toBe(before);
      expect(during!.a).toBe("Other");
      // Updated, the changes back, each in its changelist again (the view updates once when the freeze ends).
      expect(fs.readFileSync(path.join(dir, "remote.txt"), "utf8")).toBe("remote\n");
      expect(fs.readFileSync(path.join(dir, "f.txt"), "utf8")).toBe(LOCAL);
      await view.settled();
      expectArranged(view, "after the update");
      await view.refresh();
      expectArranged(view, "after the next refresh");
      await expectCommits(view);
      expect(mocks.warnings).toEqual([]);
    }, 60_000);
  }

  it("the view says why while frozen (local.changes.freeze.message) and updates once the freeze ends", async () => {
    const { dir } = fixture("message");
    const view = await commitView(dir);
    await arrange(view);
    const service = new GitService(dir);
    const chain = outsideChain();
    let mark = -1;
    after(service, async (args) => {
      if (mark >= 0 || !isUpdateCommand(args)) return;
      mark = view.posted.length;
      await withTimeout(chain.run(() => view.refresh()), 10_000, "refresh");
    });
    await expect(update(service, "stash")).resolves.toBe("success");
    await chain.stop();
    await view.settled();
    const frozen = view.posted.filter((message) => message.type === "changes-frozen");
    expect(frozen[0]).toEqual({ type: "changes-frozen", reason: "Local changes are not available until Git Update is finished" });
    expect(frozen.at(-1)).toEqual({ type: "changes-frozen" });
    // The refresh during the freeze showed no file list; one after the freeze ended did.
    const duringRefresh = view.posted.slice(mark, view.posted.indexOf(frozen.at(-1)));
    expect(duringRefresh.some((message) => message.type === "staged-files-updated" || message.type === "changelists-loaded")).toBe(false);
    const afterEnd = view.posted.slice(view.posted.indexOf(frozen.at(-1)));
    expect(afterEnd.some((message) => message.type === "changelists-loaded")).toBe(true);
    expectArranged(view, "after");
  }, 60_000);

  it("restored with conflicts: the changelists stay as they were (the conflicted file too), the others come back", async () => {
    const { dir } = fixture("conflict", true);
    const view = await commitView(dir);
    await view.refresh();
    await arrange(view);
    await view.send({ type: "move-to-changelist", filePath: "c.txt", changelistId: view.idOf("Other") });
    const before = stored(dir);
    const service = new GitService(dir);
    const chain = outsideChain();
    let duringStored: string | undefined;
    after(service, async (args) => {
      if (duringStored !== undefined || !isUpdateCommand(args)) return;
      await withTimeout(chain.run(() => refreshEverything(view)), 10_000, "refresh");
      duringStored = stored(dir);
    });
    await update(service, "stash");
    await chain.stop();
    expect(duringStored).toBe(before);
    // Unstash conflicts on c.txt (the remote changed it too); a.txt and f.txt came back.
    expect(git(dir, "diff", "--name-only", "--diff-filter=U")).toBe("c.txt");
    expect(fs.readFileSync(path.join(dir, "f.txt"), "utf8")).toBe(LOCAL);
    await view.settled();
    await view.refresh();
    expectArranged(view, "after the conflicting restore");
    expect(view.ownerOf("c.txt")).toBe("Other");
  }, 60_000);

  it("not restored (the stash cannot be applied): nothing changes while frozen; once it ends, the view shows what is there", async () => {
    const { dir } = fixture("not-restored");
    const view = await commitView(dir);
    await arrange(view);
    const before = stored(dir);
    const service = new GitService(dir);
    const chain = outsideChain();
    let duringStored: string | undefined;
    let duringOwner: string | undefined;
    after(service, async (args) => {
      if (duringStored !== undefined || !isUpdateCommand(args)) return;
      // Another tool creates s.txt, which the stash adds: `git stash apply` refuses to restore.
      fs.writeFileSync(path.join(dir, "s.txt"), "someone else's\n");
      await withTimeout(chain.run(() => refreshEverything(view)), 10_000, "refresh");
      duringStored = stored(dir);
      duringOwner = view.ownerOf("a.txt");
    });
    await update(service, "stash");
    await chain.stop();
    expect(duringStored).toBe(before);
    expect(duringOwner).toBe("Other");
    expect(mocks.warnings.join("\n")).toMatch(/not restored|could not be restored|Local changes were not restored/i);
    expect(fs.readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("a\n");
    // The freeze ended: the view updated from what is there (a.txt has no change now, as in IntelliJ's
    // ChangeListManager after the unfreeze: a file without a change is in no changelist).
    await view.settled();
    expect(view.ownerOf("a.txt")).toBeUndefined();
  }, 60_000);
});

describe("D22-A I1: refreshes at random moments of the Update never lose a changelist", () => {
  function mulberry32(seed: number): () => number {
    return () => {
      seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  it("after random Git commands of the Update (stash or shelve), refreshes of every kind: the end state is the arranged one", async () => {
    const violations: string[] = [];
    let betweenSaveAndRestore = 0;
    let injections = 0;
    const commands: number[] = [];
    for (let seed = 1; seed <= 24; seed++) {
      const random = mulberry32(seed);
      const policy = random() < 0.5 ? "stash" : "shelve";
      const { dir } = fixture(`random-${seed}`);
      const view = await commitView(dir);
      await arrange(view);
      const before = stored(dir);
      const service = new GitService(dir);
      const chain = outsideChain();
      const points = new Set(Array.from({ length: 2 + Math.floor(random() * 5) }, () => 1 + Math.floor(random() * 40)));
      const trace: string[] = [];
      let total = 0;
      after(service, async (args, count) => {
        total = count;
        // Between saving and restoring: f.txt has none of its local changes on disk.
        const saved = fs.readFileSync(path.join(dir, "f.txt"), "utf8") === HEAD;
        if (isUpdateCommand(args)) trace.push(`update@${count}`);
        // Random commands anywhere, and half of those between saving and restoring.
        if (!points.has(count) && !(saved && random() < 0.5)) return;
        const kinds = ["status", "partial", "tabs"].filter(() => random() < 0.7);
        if (kinds.length === 0) kinds.push("status");
        trace.push(`${count}:${args.slice(0, 2).join(" ")}:${kinds.join("+")}${saved ? "(saved)" : ""}`);
        injections++;
        await withTimeout(chain.run(async () => {
          for (const kind of kinds) {
            if (kind === "status") await view.refresh();
            if (kind === "partial") await view.provider.refreshPartialChangelists(["f.txt"]);
            if (kind === "tabs") { view.closeTab(); await view.settled(); view.openTab(); }
          }
          await view.settled();
        }), 10_000, `seed ${seed} refresh`);
        if (saved) {
          betweenSaveAndRestore++;
          if (stored(dir) !== before) violations.push(`seed ${seed} (${policy}): the store changed while frozen, ${trace.join(" ")}`);
        }
      });
      const result = await update(service, policy);
      await chain.stop();
      commands.push(total);
      if (result !== "success") violations.push(`seed ${seed} (${policy}): ${result}`);
      await view.settled();
      await view.refresh();
      const state = { a: view.ownerOf("a.txt"), f: view.ownerOf("f.txt"), partial: view.partialIn("f.txt") };
      if (JSON.stringify(state) !== JSON.stringify({ a: "Other", f: "Changes", partial: ["Other"] })) {
        violations.push(`seed ${seed} (${policy}): ${JSON.stringify(state)} after ${trace.join(" ")}`);
        continue;
      }
      const other = await view.commitOf(view.idOf("Other"));
      if (other !== text(["a", "b", "c", "d", "e", "f", "g", "H", "i"])) violations.push(`seed ${seed} (${policy}): Other commits ${JSON.stringify(other)}`);
    }
    expect(violations).toEqual([]);
    // Not an empty run: refreshes did come between saving and restoring, and before and after.
    // The counts, for the record (D22A_COUNTS names a file to append them to).
    if (process.env.D22A_COUNTS) {
      fs.appendFileSync(process.env.D22A_COUNTS, `D22-A I1 random: ${injections} refreshes, ${betweenSaveAndRestore} between saving and restoring; Git commands per update: ${commands.join(",")}\n`);
    }
    expect(injections).toBeGreaterThan(40);
    expect(betweenSaveAndRestore).toBeGreaterThan(10);
    expect(injections - betweenSaveAndRestore).toBeGreaterThan(10);
  }, 600_000);
});
