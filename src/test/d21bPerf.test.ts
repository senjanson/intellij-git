import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// D21b #7 (review E1, E2): following the editors costs what the edit needs — a change of one
// document resolves that file only, and only a file the view tracks; refreshes asked for while the
// view's queue waits join one; HEAD's version of a file is read once per HEAD commit; files without
// an editor tab and without partial state are released, not resolved (LineStatusTrackerManager
// keeps trackers for open documents and partial files only). #10 (review E3): a read answered by
// its request id (the diff preview) is not queued behind a write waiting for the repository's lock.
// Only APIs the R21snap baseline has too.

const mocks = vi.hoisted(() => ({
  documents: [] as any[],
  tabs: [] as any[],
  documentListeners: [] as Array<(event: any) => void>,
  TabInputText: class { constructor(readonly uri: unknown) {} },
}));
vi.mock("vscode", () => ({
  window: {
    showInformationMessage: vi.fn(async () => undefined),
    showErrorMessage: vi.fn(),
    showWarningMessage: vi.fn(async () => undefined),
    activeTextEditor: undefined,
    tabGroups: { get all() { return [{ tabs: mocks.tabs }]; }, onDidChangeTabs: () => ({ dispose() {} }) },
  },
  TabInputText: mocks.TabInputText,
  TabInputTextDiff: class { constructor(readonly original: unknown, readonly modified: unknown) {} },
  commands: { executeCommand: vi.fn(async () => undefined) },
  workspace: {
    getConfiguration: () => ({ get: (key: string, fallback?: unknown) => (key === "enableStagingArea" ? false : fallback) }),
    get textDocuments() { return mocks.documents; },
    saveAll: async () => true,
    onDidChangeTextDocument: (listener: (event: any) => void) => {
      mocks.documentListeners.push(listener);
      return { dispose: () => mocks.documentListeners.splice(mocks.documentListeners.indexOf(listener), 1) };
    },
  },
  env: { clipboard: { writeText: vi.fn(), readText: vi.fn() } },
  Uri: {
    file: (fsPath: string) => ({ scheme: "file", fsPath, path: fsPath, toString: () => fsPath }),
    from: (parts: any) => ({ ...parts, toString: () => `${parts.scheme}:${parts.path}?${parts.query}` }),
    joinPath: (...parts: Array<{ fsPath?: string } | string>) => ({
      fsPath: parts.map((part) => (typeof part === "string" ? part : (part.fsPath ?? ""))).join("/"),
    }),
  },
  ViewColumn: { Beside: -2 },
  ProgressLocation: { Notification: 15, Window: 10 },
}));

let testRoot: string;
let repo: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
const text = (lines: string[]) => lines.map((line) => `${line}\n`).join("");
const N = 30;
const uriOf = (file: string) => ({ scheme: "file", fsPath: path.join(repo, file), toString: () => path.join(repo, file) });

beforeAll(() => {
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
  });
});

beforeEach(() => {
  testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-d21b-perf-")));
  repo = path.join(testRoot, "repo");
  fs.mkdirSync(repo);
  git("init", "-q", "-b", "main");
  git("config", "commit.gpgsign", "false");
  for (let i = 0; i < N; i++) fs.writeFileSync(path.join(repo, `g${i}.txt`), text(["a", "b", "c"]));
  fs.writeFileSync(path.join(repo, "clean.txt"), "same\n");
  git("add", "-A");
  git("commit", "-qm", "files");
  for (let i = 0; i < N; i++) fs.writeFileSync(path.join(repo, `g${i}.txt`), text(["a", "B", "c"]));
  mocks.documents = [];
  mocks.tabs = [];
  mocks.documentListeners = [];
});
afterEach(() => fs.rmSync(testRoot, { recursive: true, force: true }));

/** The 30 changed files open in editor tabs (their documents' text is the file's). */
function openAll(): void {
  mocks.documents = Array.from({ length: N }, (_, i) => ({ uri: uriOf(`g${i}.txt`), getText: () => fs.readFileSync(path.join(repo, `g${i}.txt`), "utf8"), isDirty: false }));
  mocks.tabs = mocks.documents.map((document) => ({ input: new mocks.TabInputText(document.uri) }));
}

async function createView() {
  const { GitService } = await import("../git/GitService");
  const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
  const service = new GitService(repo);
  const provider: any = new CommitPanelProvider({ fsPath: "/extension" } as any, service);
  const posted: any[] = [];
  provider._postMessage = (message: any) => posted.push(message);
  const send = (message: any) => provider._handleMessage(message);
  await send({ type: "webview-ready" });
  return { provider, service, posted, send };
}

/** Counts the Git processes started while `task` runs. */
async function gitProcesses(task: () => Promise<unknown>): Promise<string[][]> {
  const { GitService } = await import("../git/GitService");
  const started: string[][] = [];
  const prototype = GitService.prototype as any;
  const runGit = prototype._runGit;
  const runGitBuffer = prototype._runGitBuffer;
  prototype._runGit = function (args: string[], ...rest: unknown[]) {
    started.push(args);
    return runGit.call(this, args, ...rest);
  };
  prototype._runGitBuffer = function (args: string[], ...rest: unknown[]) {
    started.push(args);
    return runGitBuffer.call(this, args, ...rest);
  };
  try {
    await task();
  } finally {
    prototype._runGit = runGit;
    prototype._runGitBuffer = runGitBuffer;
  }
  return started;
}

/** A keystroke in `file` (VS Code's onDidChangeTextDocument), then the 300 ms the view waits and its refresh. */
async function keystroke(view: any, file: string): Promise<void> {
  for (const listener of mocks.documentListeners) listener({ document: { uri: uriOf(file) }, contentChanges: [{}] });
  await new Promise((resolve) => setTimeout(resolve, 450));
  await view.provider._gitOpChain;
}

describe("D21b #7: what one keystroke costs", () => {
  it("E1: one keystroke in one of 30 open tracked files resolves that file only (Git processes bounded)", async () => {
    openAll();
    const view = await createView();
    const watching = view.provider.watchDocuments();
    try {
      await view.send({ type: "fetch-status" }); // every open file resolved once
      const resolved: string[] = [];
      const resolveFile = view.provider._resolveFile.bind(view.provider);
      view.provider._resolveFile = (manager: unknown, viewPath: string, ...rest: unknown[]) => {
        resolved.push(viewPath);
        return resolveFile(manager, viewPath, ...rest);
      };
      const started = await gitProcesses(async () => {
        fs.writeFileSync(path.join(repo, "g7.txt"), text(["a", "B", "c", "d"]));
        await keystroke(view, "g7.txt");
      });
      // Only g7 is resolved; the HEAD commit is read, g7's HEAD version is known already (same HEAD commit).
      expect(resolved).toEqual(["g7.txt"]);
      expect(started.length).toBeLessThanOrEqual(2);
    } finally {
      watching.dispose();
    }
  });

  it("a keystroke in a file the view does not track (unchanged, in no changelist) starts no Git process", async () => {
    openAll();
    const view = await createView();
    const watching = view.provider.watchDocuments();
    try {
      await view.send({ type: "fetch-status" });
      let refreshes = 0;
      const update = view.provider._updatePartialChangelists.bind(view.provider);
      view.provider._updatePartialChangelists = (...args: unknown[]) => {
        refreshes++;
        return update(...args);
      };
      const started = await gitProcesses(() => keystroke(view, "clean.txt"));
      expect(started).toEqual([]);
      expect(refreshes).toBe(0);
    } finally {
      watching.dispose();
    }
  });

  it("E1 (review): files opened once and closed: resolved once with their text (one Git process: the HEAD commit) and released; then nothing", async () => {
    openAll();
    const view = await createView();
    await view.send({ type: "fetch-status" });
    mocks.tabs = []; // closed (the documents stay loaded)
    const started = await gitProcesses(() => view.provider.refreshPartialChangelists());
    expect(started.length).toBeLessThanOrEqual(1);
    expect(view.provider._getChangelistManager().filesWithRanges()).toEqual([]);
    const again = await gitProcesses(() => view.provider.refreshPartialChangelists());
    expect(again).toEqual([]);
  });

  it("HEAD's version of a file is read once per HEAD commit: a second resolve reads no blob", async () => {
    openAll();
    const view = await createView();
    await view.send({ type: "fetch-status" });
    const started = await gitProcesses(() => view.provider.refreshPartialChangelists());
    expect(started.filter((args) => args.includes("cat-file"))).toEqual([]);
    expect(started.length).toBeLessThanOrEqual(1);
  });

  it("E2: refreshes asked for while a Commit view task waits for the repository join one (one per typing pause would pile up)", async () => {
    openAll();
    const view = await createView();
    await view.send({ type: "fetch-status" });
    const { withRepositoryLock } = await import("../git/repositoryLock");
    let release!: () => void;
    const update = withRepositoryLock(repo, "Git Update", () => new Promise<void>((resolve) => (release = resolve)));
    const stage = view.send({ type: "stage-files", paths: ["g1.txt"] }); // queued, waits for the Update
    let runs = 0;
    const original = view.provider._updatePartialChangelists.bind(view.provider);
    view.provider._updatePartialChangelists = async (...args: any[]) => {
      runs++;
      return original(...args);
    };
    const refreshes = Array.from({ length: 10 }, (_, i) => view.provider.refreshPartialChangelists([`g${i}.txt`]));
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    await update;
    await stage;
    await Promise.all(refreshes);
    expect(runs).toBeLessThanOrEqual(2); // the stage's own refresh and the joined one
    expect(runs).toBeGreaterThan(0);
  });
});

describe("D21b #10: reads are not queued behind a write waiting for the repository", () => {
  it("E3: the diff preview is answered while a stage of the Commit view waits for an Update", async () => {
    const view = await createView();
    const { withRepositoryLock } = await import("../git/repositoryLock");
    let release!: () => void;
    const update = withRepositoryLock(repo, "Git Update", () => new Promise<void>((resolve) => (release = resolve)));
    const stage = view.send({ type: "stage-files", paths: ["g1.txt"] });
    let previewed = false;
    const preview = view.send({ type: "get-file-diff", path: "g2.txt", staged: false, requestId: 1 }).then(() => (previewed = true));
    await new Promise((resolve) => setTimeout(resolve, 500));
    const previewedWhileWaiting = previewed;
    release();
    await update;
    await stage;
    await preview;
    expect(previewedWhileWaiting).toBe(true);
    expect(view.posted.some((message: any) => message.type === "file-diff-loaded" && message.requestId === 1)).toBe(true);
  });
});
