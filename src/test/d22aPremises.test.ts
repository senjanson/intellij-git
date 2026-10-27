import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// D22-A I3: an operation that reads what it acts on, then waits (a fetch, the lock, the user, the
// network), reads it again before it acts. IntelliJ: GitUpdateProcess.updateImpl reads the tracked
// branches again after fetching ("re-read after fetch, remote branch might have been deleted");
// GitBranchActionsUtil updates the branch checked out by GitUpdateExecutionProcess and another one by a
// fetch; GitInteractiveRebaseUsingLog.validateEntries refuses a todo that is not git's own;
// LineStatusTrackerBase.rollbackChanges finds its block again. Only APIs the S22 baseline has too.

const mocks = vi.hoisted(() => ({ info: [] as string[], errors: [] as string[], warnings: [] as string[] }));
vi.mock("vscode", () => ({
  window: {
    showInformationMessage: async (message: string) => { mocks.info.push(message); return undefined; },
    showErrorMessage: async (message: string) => { mocks.errors.push(message); return undefined; },
    showWarningMessage: async (message: string) => { mocks.warnings.push(message); return undefined; },
    withProgress: async (_options: unknown, task: (progress: unknown) => unknown) => task({ report() {} }),
    createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
    createWebviewPanel: () => ({
      webview: { html: "", cspSource: "", asWebviewUri: (uri: unknown) => uri, postMessage: async () => true, onDidReceiveMessage: () => ({ dispose() {} }) },
      onDidDispose: () => ({ dispose() {} }), onDidChangeViewState: () => ({ dispose() {} }), reveal() {}, dispose() {},
    }),
    activeTextEditor: undefined,
    tabGroups: { all: [], onDidChangeTabs: () => ({ dispose() {} }) },
  },
  workspace: {
    getConfiguration: () => ({ get: (key: string, fallback: unknown) => (key === "enableStagingArea" ? true : fallback) }),
    textDocuments: [],
    saveAll: async () => true,
    onDidChangeTextDocument: () => ({ dispose() {} }),
  },
  commands: { executeCommand: async () => undefined },
  env: { clipboard: { writeText: async () => undefined, readText: async () => "" } },
  Uri: {
    file: (fsPath: string) => ({ scheme: "file", fsPath, toString: () => fsPath }),
    joinPath: (...parts: unknown[]) => ({ path: parts.join("/") }),
    from: (parts: any) => ({ ...parts, toString: () => `${parts.scheme}:${parts.path}?${parts.query}` }),
  },
  ViewColumn: { Active: -1, Beside: -2 },
  ProgressLocation: { Notification: 15, Window: 10 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  ThemeIcon: class { constructor(readonly id: string) {} },
  EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} },
}));

import { GitService } from "../git/GitService";
import { updateProject } from "../updateProject";

beforeAll(() => {
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
  });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_EDITOR: ":" }, stdio: ["ignore", "pipe", "pipe"] }).trim();
const tryGit = (cwd: string, ...args: string[]) => {
  try {
    return git(cwd, ...args);
  } catch {
    return undefined;
  }
};
const files = (dir: string, ref = "HEAD") => git(dir, "ls-tree", "--name-only", ref).split("\n").sort();

let base: string;
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d22a-premises-")));
  mocks.info = []; mocks.errors = []; mocks.warnings = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

/**
 * `a` on main tracking origin/main, feature tracking origin/feature; the remote has a new commit on
 * main (m.txt) and on feature (fe.txt).
 */
function fixture(name: string) {
  const root = path.join(base, name);
  fs.mkdirSync(root);
  const remote = path.join(root, "remote.git");
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  const dir = path.join(root, "a");
  fs.mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(dir, "c.txt"), "c\n");
  git(dir, "add", "-A"); git(dir, "commit", "-qm", "init");
  git(dir, "remote", "add", "origin", remote);
  git(dir, "push", "-q", "-u", "origin", "main");
  git(dir, "checkout", "-q", "-b", "feature");
  git(dir, "push", "-q", "-u", "origin", "feature");
  git(dir, "checkout", "-q", "main");
  const other = path.join(root, "other");
  git(root, "clone", "-q", remote, other);
  git(other, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(other, "m.txt"), "main\n");
  git(other, "add", "-A"); git(other, "commit", "-qm", "main change"); git(other, "push", "-q", "origin", "main");
  git(other, "checkout", "-q", "feature");
  fs.writeFileSync(path.join(other, "fe.txt"), "feature\n");
  git(other, "add", "-A"); git(other, "commit", "-qm", "feature change"); git(other, "push", "-q", "origin", "feature");
  return { root, dir, remote, other };
}

/** Runs `during()` once, right after the service's first `git fetch` (the network wait). */
function duringFetch(service: GitService, during: () => void): void {
  const original = service.git.bind(service);
  let done = false;
  vi.spyOn(service, "git").mockImplementation(async (args: string[], ...rest: any[]) => {
    const output = await original(args, ...rest);
    if (!done && args[0] === "fetch") {
      done = true;
      during();
    }
    return output;
  });
}

const update = (service: GitService, method: "merge" | "rebase" = "merge") => updateProject({
  roots: [{ service, name: "a" }], method, saveChangesPolicy: "stash", sync: false, shelve: vi.fn(),
});

describe("D22-A I3: Update Project acts on what is checked out after the fetch", () => {
  it("a branch checked out while fetching: that branch is updated from its own tracked branch, not merged with the first one's", async () => {
    const { dir } = fixture("switch");
    const service = new GitService(dir);
    duringFetch(service, () => git(dir, "checkout", "-q", "feature"));
    await expect(update(service)).resolves.toBe("success");
    expect(git(dir, "branch", "--show-current")).toBe("feature");
    // feature got its own tracked branch's commit, never main's.
    expect(files(dir)).toEqual(["c.txt", "fe.txt"]);
    expect(tryGit(dir, "merge-base", "--is-ancestor", "origin/main", "HEAD")).toBeUndefined();
    // main itself was not touched (it is not checked out any more).
    expect(files(dir, "main")).toEqual(["c.txt"]);
  }, 30_000);

  it("with rebase too: the branch checked out now is rebased on its tracked branch", async () => {
    const { dir } = fixture("switch-rebase");
    fs.writeFileSync(path.join(dir, "l.txt"), "local\n");
    git(dir, "checkout", "-q", "feature");
    git(dir, "add", "-A"); git(dir, "commit", "-qm", "local on feature");
    git(dir, "checkout", "-q", "main");
    const service = new GitService(dir);
    duringFetch(service, () => git(dir, "checkout", "-q", "feature"));
    await expect(update(service, "rebase")).resolves.toBe("success");
    expect(files(dir)).toEqual(["c.txt", "fe.txt", "l.txt"]);
    expect(files(dir, "main")).toEqual(["c.txt"]);
  }, 30_000);

  it("a rebase started while fetching: the update is refused (isUpdateNotReady again), nothing merged", async () => {
    const { dir } = fixture("rebase-started");
    // main has a local commit changing c.txt; side changes it otherwise: rebasing main on side stops.
    git(dir, "checkout", "-q", "-b", "side");
    fs.writeFileSync(path.join(dir, "c.txt"), "c\nside\n");
    git(dir, "commit", "-qam", "side");
    git(dir, "checkout", "-q", "main");
    fs.writeFileSync(path.join(dir, "c.txt"), "c\nlocal\n");
    git(dir, "commit", "-qam", "local");
    const service = new GitService(dir);
    duringFetch(service, () => {
      expect(tryGit(dir, "rebase", "side")).toBeUndefined();
    });
    await expect(update(service)).resolves.toBe("not-ready");
    expect(mocks.errors.join("\n")).toMatch(/unfinished rebase process/);
    // The rebase is as it stopped: nothing was merged into it, nothing stashed.
    expect(fs.existsSync(path.join(dir, ".git", "rebase-merge")) || fs.existsSync(path.join(dir, ".git", "rebase-apply"))).toBe(true);
    expect(tryGit(dir, "merge-base", "--is-ancestor", "origin/main", "HEAD")).toBeUndefined();
    expect(git(dir, "stash", "list")).toBe("");
  }, 30_000);

  it("the tracked branch changed while fetching (another remote): that remote is fetched, its branch merged", async () => {
    const { root, dir } = fixture("upstream");
    const second = path.join(root, "second.git");
    git(root, "init", "-q", "--bare", "-b", "main", second);
    git(dir, "remote", "add", "up2", second);
    git(dir, "push", "-q", "up2", "main:main2");
    git(dir, "fetch", "-q", "up2");
    // up2/main2 gets a commit the repository has not fetched yet.
    const third = path.join(root, "third");
    git(root, "clone", "-q", "-b", "main2", second, third);
    git(third, "config", "commit.gpgsign", "false");
    fs.writeFileSync(path.join(third, "r2.txt"), "second remote\n");
    git(third, "add", "-A"); git(third, "commit", "-qm", "second"); git(third, "push", "-q", "origin", "main2");
    const service = new GitService(dir);
    duringFetch(service, () => {
      git(dir, "config", "branch.main.remote", "up2");
      git(dir, "config", "branch.main.merge", "refs/heads/main2");
    });
    await expect(update(service)).resolves.toBe("success");
    expect(files(dir)).toEqual(["c.txt", "r2.txt"]);
    expect(tryGit(dir, "merge-base", "--is-ancestor", "origin/main", "HEAD")).toBeUndefined();
  }, 30_000);
});

describe("D22-A I3: updating a branch (GitBranchActionsUtil.updateBranches) decides by what is checked out after the fetch", () => {
  it("main is updated while checked out; feature checked out during the fetch: main is fast-forwarded, feature untouched", async () => {
    const { dir } = fixture("branch-update");
    const service = new GitService(dir);
    duringFetch(service, () => git(dir, "checkout", "-q", "feature"));
    await service.updateTrackingBranch("main", "merge");
    expect(git(dir, "branch", "--show-current")).toBe("feature");
    expect(files(dir)).toEqual(["c.txt"]);
    expect(files(dir, "main")).toEqual(["c.txt", "m.txt"]);
  }, 30_000);
});

describe("D22-A I3: Interactive Rebase with the commits of the dialog, when the branch moved meanwhile", () => {
  it("a commit made while the dialog was open is not dropped: the rebase is refused", async () => {
    const { dir } = fixture("interactive");
    for (const name of ["x", "y"]) {
      fs.writeFileSync(path.join(dir, `${name}.txt`), `${name}\n`);
      git(dir, "add", "-A"); git(dir, "commit", "-qm", name);
    }
    const service = new GitService(dir);
    const first = git(dir, "rev-parse", "HEAD~1");
    const { onto, entries } = await service.getInteractiveRebaseEntries(first);
    // The dialog is open; a commit is made from the terminal (or the Commit view).
    fs.writeFileSync(path.join(dir, "z.txt"), "z\n");
    git(dir, "add", "-A"); git(dir, "commit", "-qm", "z");
    const head = git(dir, "rev-parse", "HEAD");
    await expect(service.executeInteractiveRebase(onto, entries.map((entry) => ({ action: entry.hash === first ? "reword" : "pick", hash: entry.hash, message: "x edited" }))))
      .rejects.toThrow(/repository state was changed/);
    expect(git(dir, "rev-parse", "HEAD")).toBe(head);
    expect(files(dir)).toEqual(["c.txt", "x.txt", "y.txt", "z.txt"]);
  }, 30_000);

  it("unchanged meanwhile: the rebase runs", async () => {
    const { dir } = fixture("interactive-ok");
    for (const name of ["x", "y"]) {
      fs.writeFileSync(path.join(dir, `${name}.txt`), `${name}\n`);
      git(dir, "add", "-A"); git(dir, "commit", "-qm", name);
    }
    const service = new GitService(dir);
    const first = git(dir, "rev-parse", "HEAD~1");
    const { onto, entries } = await service.getInteractiveRebaseEntries(first);
    await service.executeInteractiveRebase(onto, entries.map((entry) => ({ action: entry.hash === first ? "drop" : "pick", hash: entry.hash })));
    expect(files(dir)).toEqual(["c.txt", "y.txt"]);
  }, 30_000);
});

describe("D22-A I3: a hunk of the Commit view's diff preview is applied only to the diff it was taken from", () => {
  const LINES = (changed: Record<number, string>) => Array.from({ length: 20 }, (_, index) => `${changed[index] ?? `line ${index}`}\n`).join("");

  async function commitPanel(dir: string) {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const service = new GitService(dir);
    const provider: any = new CommitPanelProvider({ fsPath: "/extension" } as any, service);
    const posted: any[] = [];
    provider._postMessage = (message: any) => posted.push(message);
    provider._view = { webview: { postMessage: (message: any) => posted.push(message) } };
    provider._webviewReady = true;
    return { service, posted, send: (message: any) => provider._handleMessage(message) as Promise<void> };
  }

  function repoWithChange() {
    const dir = path.join(base, "hunk");
    fs.mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "commit.gpgsign", "false");
    fs.writeFileSync(path.join(dir, "f.txt"), LINES({}));
    git(dir, "add", "-A"); git(dir, "commit", "-qm", "init");
    fs.writeFileSync(path.join(dir, "f.txt"), LINES({ 2: "TWO" }));
    return dir;
  }

  for (const type of ["rollback-hunk", "stage-hunk"] as const) {
    it(`${type}: the file changed after the preview (the hunk would still apply): nothing is done, the user is told`, async () => {
      const dir = repoWithChange();
      const view = await commitPanel(dir);
      const preview = await view.service.getWorkingDiff("f.txt", false);
      // Typed in the editor and saved while the request waited (a far line: the hunk still applies).
      fs.writeFileSync(path.join(dir, "f.txt"), LINES({ 2: "TWO", 15: "FIFTEEN" }));
      await view.send({ type, path: "f.txt", patch: preview, expectedDiff: preview, requestId: 1 });
      expect(fs.readFileSync(path.join(dir, "f.txt"), "utf8")).toBe(LINES({ 2: "TWO", 15: "FIFTEEN" }));
      expect(git(dir, "diff", "--cached", "--name-only")).toBe("");
      expect(view.posted).toContainEqual(expect.objectContaining({ type: "staging-operation-finished", requestId: 1, error: expect.stringMatching(/changed/) }));
    }, 30_000);

    it(`${type}: unchanged since the preview: the hunk is applied`, async () => {
      const dir = repoWithChange();
      const view = await commitPanel(dir);
      const preview = await view.service.getWorkingDiff("f.txt", false);
      await view.send({ type, path: "f.txt", patch: preview, expectedDiff: preview, requestId: 1 });
      if (type === "rollback-hunk") expect(fs.readFileSync(path.join(dir, "f.txt"), "utf8")).toBe(LINES({}));
      else expect(git(dir, "diff", "--cached", "--name-only")).toBe("f.txt");
    }, 30_000);
  }
});
