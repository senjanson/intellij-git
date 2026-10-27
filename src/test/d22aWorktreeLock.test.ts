import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// D22-A I2 (D22-A #3): Get from Revision deletes a file the revision does not have — a direct change
// of the working tree, which must wait for an operation holding the repository (Update Project between
// saving the local changes and restoring them), as its `git restore` does; and the files of one Get
// from Revision are written in one holding of the lock. Only APIs the S22 baseline has too.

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
  },
  workspace: { getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }), textDocuments: [] },
  commands: { executeCommand: async () => undefined },
  ProgressLocation: { Notification: 15, Window: 10 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  ThemeIcon: class { constructor(readonly id: string) {} },
  Uri: { file: (fsPath: string) => ({ scheme: "file", fsPath, toString: () => fsPath }) },
}));

import { GitService } from "../git/GitService";
import { updateProject } from "../updateProject";

beforeAll(() => {
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
  });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_EDITOR: ":" } }).trim();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const exists = (dir: string, file: string) => fs.existsSync(path.join(dir, file));

let base: string;
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d22a-wtlock-")));
  mocks.info = []; mocks.errors = []; mocks.warnings = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

/**
 * `a`: R (no g.txt), then g.txt and h.txt added; tracking a remote with a new commit; an unpushed
 * commit (the update rebases and saves the changes); local changes to g.txt and h.txt.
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
  fs.writeFileSync(path.join(dir, "h.txt"), "h at R\n");
  git(dir, "add", "-A"); git(dir, "commit", "-qm", "R");
  const revision = git(dir, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(dir, "g.txt"), "g\n");
  fs.writeFileSync(path.join(dir, "h.txt"), "h\n");
  git(dir, "add", "-A"); git(dir, "commit", "-qm", "g");
  git(dir, "remote", "add", "origin", remote);
  git(dir, "push", "-q", "-u", "origin", "main");
  fs.writeFileSync(path.join(dir, "l.txt"), "local\n");
  git(dir, "add", "-A"); git(dir, "commit", "-qm", "local");
  const other = path.join(root, "other");
  git(root, "clone", "-q", remote, other);
  git(other, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(other, "remote.txt"), "remote\n");
  git(other, "add", "-A"); git(other, "commit", "-qm", "remote"); git(other, "push", "-q", "origin", "main");
  fs.writeFileSync(path.join(dir, "g.txt"), "g\nmine\n");
  fs.writeFileSync(path.join(dir, "h.txt"), "h\nmine\n");
  return { dir, revision };
}

/** A request from another view comes in on its own call chain (never the Update's). */
function outsideChain() {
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
      item.started({ done: item.run() });
    }
  })();
  return {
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

function after(service: GitService, inject: (args: string[]) => Promise<void> | void): void {
  const original = service.git.bind(service);
  vi.spyOn(service, "git").mockImplementation(async (args: string[], ...rest: any[]) => {
    const output = await original(args, ...rest);
    await inject(args);
    return output;
  });
}

const update = (service: GitService) => updateProject({
  roots: [{ service, name: "a" }], method: "rebase", saveChangesPolicy: "stash", sync: false, shelve: vi.fn(),
});

describe("D22-A I2: Get from Revision during an Update", () => {
  it("the deletion (and the restore) wait for the Update: its changes are restored, then the revision's files written", async () => {
    const { dir, revision } = fixture("get");
    const service = new GitService(dir);
    const chain = outsideChain();
    let request: Promise<unknown> | undefined;
    let duringUpdate: { g: boolean; h: string } | undefined;
    after(service, async (args) => {
      if (request || !(args[0] === "reset" && args[1] === "--hard")) return;
      // Saved and cleaned: the Update now rebases. Get from Revision of R for g.txt (gone at R) and h.txt.
      request = (await chain.post(() => new GitService(dir).extractChangesFromCommit(revision, ["g.txt", "h.txt"]))).done;
      await Promise.race([request, sleep(1000)]);
      duringUpdate = { g: exists(dir, "g.txt"), h: fs.readFileSync(path.join(dir, "h.txt"), "utf8") };
    });
    await expect(update(service)).resolves.toBe("success");
    // While the Update held the repository, nothing was deleted or written.
    expect(duringUpdate).toEqual({ g: true, h: "h\n" });
    // The Update restored its changes without a problem…
    expect(mocks.warnings).toEqual([]);
    expect(git(dir, "stash", "list")).toBe("");
    expect(exists(dir, "remote.txt")).toBe(true);
    // …then Get from Revision ran: g.txt deleted, h.txt as at R.
    await request;
    await chain.stop();
    expect(exists(dir, "g.txt")).toBe(false);
    expect(fs.readFileSync(path.join(dir, "h.txt"), "utf8")).toBe("h at R\n");
  }, 60_000);

  it("Get from Revision of several files holds the lock once: an Update asked for meanwhile waits for all of them", async () => {
    const { dir, revision } = fixture("atomic");
    const { withRepositoryLock } = await import("../git/repositoryLock");
    const getter = new GitService(dir);
    const chain = outsideChain();
    const order: string[] = [];
    const original = getter.git.bind(getter);
    let updateAsked: Promise<unknown> | undefined;
    vi.spyOn(getter, "git").mockImplementation(async (args: string[], ...rest: any[]) => {
      const output = await original(args, ...rest);
      if (args[0] === "restore" && !updateAsked) {
        order.push(`restore ${args.at(-1)}`);
        // Between the files, another operation (another call chain) asks for the repository.
        updateAsked = (await chain.post(() => withRepositoryLock(dir, "Git Update", async () => {
          order.push(`update (g.txt ${exists(dir, "g.txt") ? "present" : "deleted"})`);
        }))).done;
      }
      return output;
    });
    await getter.extractChangesFromCommit(revision, ["h.txt", "g.txt"]);
    await updateAsked;
    await chain.stop();
    // The Update ran after the whole Get from Revision, not between its files.
    expect(order).toEqual(["restore :(literal)h.txt", "update (g.txt deleted)"]);
  }, 30_000);
});
