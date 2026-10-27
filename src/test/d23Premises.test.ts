import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openDocument, resetState, state, vscodeMock } from "./d22bVscode";

// D23 I3: what a write depends on is read again after the LAST wait before it. Here:
// #2 updating a branch checked out in another worktree (GitBranchActionsUtil.updateBranches →
//    updateBranchInOtherWorktree) waits for that worktree's lock after the fetch: the worktree may have
//    switched branches (or started a rebase) meanwhile — `merge --ff-only` there would then
//    fast-forward whatever is checked out, so the plan is checked again holding the lock.
// #6 saving documents for an operation (saveWorktreeDocuments, saveWorktreeDocument): a document's
//    repository is the nearest one above it — a repository nested in a root is not that root's.

vi.mock("vscode", async () => (await import("./d22bVscode")).vscodeMock);

beforeAll(() => {
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
  });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_EDITOR: ":" }, stdio: ["ignore", "pipe", "pipe"] }).trim();
const files = (dir: string, ref = "HEAD") => git(dir, "ls-tree", "--name-only", ref).split("\n").sort();

let base: string;
beforeEach(() => {
  resetState();
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d23-premises-")));
});
afterEach(async () => {
  vi.restoreAllMocks();
  (await import("../git/repositoryLock")).setRepositoryLockWaitReporter(undefined);
  fs.rmSync(base, { recursive: true, force: true });
});

/**
 * `a` (on `dev`) with a linked worktree `wt` on feature; main tracks origin/main, feature tracks
 * origin/feature. The remote has a new commit on feature (fe.txt) and main is an ancestor of it, so a
 * fast-forward of main to origin/feature succeeds — the wrong update the worktree's switch would make.
 */
function fixture() {
  const remote = path.join(base, "remote.git");
  git(base, "init", "-q", "--bare", "-b", "main", remote);
  const dir = path.join(base, "a");
  fs.mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(dir, "c.txt"), "c\n");
  git(dir, "add", "-A"); git(dir, "commit", "-qm", "init");
  git(dir, "remote", "add", "origin", remote);
  git(dir, "push", "-q", "-u", "origin", "main");
  git(dir, "branch", "feature"); git(dir, "push", "-q", "-u", "origin", "feature");
  git(dir, "checkout", "-q", "-b", "dev");
  const other = path.join(base, "other");
  git(base, "clone", "-q", "-b", "feature", remote, other);
  git(other, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(other, "fe.txt"), "feature\n");
  git(other, "add", "-A"); git(other, "commit", "-qm", "feature change"); git(other, "push", "-q", "origin", "feature");
  const wt = path.join(base, "wt");
  git(dir, "worktree", "add", "-q", wt, "feature");
  return { dir, wt };
}

/** Holds the worktree's lock until `release()`; `waiting` settles once the update waits for it. */
async function holdWorktree(wt: string) {
  const { withRepositoryLock, setRepositoryLockWaitReporter } = await import("../git/repositoryLock");
  let release!: () => void;
  let waited!: () => void;
  const waiting = new Promise<void>((resolve) => (waited = resolve));
  setRepositoryLockWaitReporter((wait) => {
    if (fs.realpathSync(wait.root) === fs.realpathSync(wt)) waited();
  });
  const held = withRepositoryLock(wt, "Terminal", () => new Promise<void>((resolve) => (release = resolve)));
  return { held, waiting, release: () => release() };
}

describe("D23 #2: updating a branch of another worktree checks that worktree again holding its lock", () => {
  it("the worktree switched to main while the update waited for its lock: main is not fast-forwarded to origin/feature", async () => {
    const { dir, wt } = fixture();
    const { GitService } = await import("../git/GitService");
    const service = new GitService(dir);
    const mainBefore = git(dir, "rev-parse", "main");
    const lock = await holdWorktree(wt);
    const update = service.updateTrackingBranch("feature", "merge").then(() => "done", (error: Error) => error.message);
    await lock.waiting;
    git(wt, "checkout", "-q", "--ignore-other-worktrees", "main"); // switched meanwhile (the terminal)
    lock.release();
    await lock.held;
    await update;
    expect(git(dir, "rev-parse", "main"), "origin/feature is not merged into main").toBe(mainBefore);
    expect(files(wt)).toEqual(["c.txt"]);
    // feature, no longer checked out anywhere, is fast-forwarded by a fetch (re-planned), or left alone.
    expect(["c.txt"].concat(files(dir, "feature").includes("fe.txt") ? ["fe.txt"] : [])).toEqual(files(dir, "feature"));
  }, 30_000);

  it("a rebase was started in the worktree meanwhile: nothing is merged there, and the update says why", async () => {
    const { dir, wt } = fixture();
    const { GitService } = await import("../git/GitService");
    const service = new GitService(dir);
    const lock = await holdWorktree(wt);
    const update = service.updateTrackingBranch("feature", "merge").then(() => "done", (error: Error) => error.message);
    await lock.waiting;
    // An interactive rebase stopped at its first commit (`edit`): rebase-merge exists, HEAD detached.
    fs.writeFileSync(path.join(wt, "x.txt"), "x\n");
    git(wt, "add", "-A"); git(wt, "commit", "-qm", "x");
    const head = git(wt, "rev-parse", "HEAD");
    execFileSync("git", ["rebase", "-i", "HEAD~1"], { cwd: wt, env: { ...process.env, GIT_SEQUENCE_EDITOR: "sed -i.bak s/^pick/edit/" }, stdio: "ignore" });
    expect(fs.existsSync(path.join(git(wt, "rev-parse", "--absolute-git-dir"), "rebase-merge"))).toBe(true);
    lock.release();
    await lock.held;
    const result = await update;
    expect(result).not.toBe("done");
    expect(git(wt, "rev-parse", "HEAD")).toBe(head);
    expect(files(wt)).toEqual(["c.txt", "x.txt"]);
  }, 30_000);

  it("a merge stopped on a conflict in the worktree meanwhile, feature still checked out there: refused, not fast-forwarded", async () => {
    const { dir, wt } = fixture();
    const { GitService } = await import("../git/GitService");
    const service = new GitService(dir);
    const lock = await holdWorktree(wt);
    const update = service.updateTrackingBranch("feature", "merge").then(() => "done", (error: Error) => error.message);
    await lock.waiting;
    // A merge stopped on a conflict: MERGE_HEAD exists, feature is still checked out.
    git(wt, "checkout", "-q", "-b", "side");
    fs.writeFileSync(path.join(wt, "c.txt"), "side\n");
    git(wt, "commit", "-qam", "side");
    git(wt, "checkout", "-q", "feature");
    fs.writeFileSync(path.join(wt, "c.txt"), "feature local\n");
    git(wt, "commit", "-qam", "feature local");
    const head = git(wt, "rev-parse", "HEAD");
    try {
      git(wt, "merge", "side");
    } catch {
      // the conflict
    }
    lock.release();
    await lock.held;
    expect(await update).toMatch(/Could not update branch 'feature' in the worktree at .*unfinished merge/);
    expect(git(wt, "rev-parse", "HEAD")).toBe(head);
  }, 30_000);

  it("nothing changed meanwhile: the worktree's feature is fast-forwarded there", async () => {
    const { dir, wt } = fixture();
    const { GitService } = await import("../git/GitService");
    const service = new GitService(dir);
    const lock = await holdWorktree(wt);
    const update = service.updateTrackingBranch("feature", "merge");
    await lock.waiting;
    lock.release();
    await lock.held;
    await update;
    expect(files(wt)).toEqual(["c.txt", "fe.txt"]);
    expect(git(wt, "branch", "--show-current")).toBe("feature");
  }, 30_000);
});

describe("D23 #6: a document is saved under the lock of its own repository (the nearest .git above it)", () => {
  /** A repository `root` with a repository nested in vendor/lib (not one of the project's roots). */
  function nested() {
    const root = path.join(base, "root");
    fs.mkdirSync(root);
    git(root, "init", "-q", "-b", "main");
    const lib = path.join(root, "vendor", "lib");
    fs.mkdirSync(lib, { recursive: true });
    git(lib, "init", "-q", "-b", "main");
    for (const [dir, name] of [[root, "a.txt"], [lib, "b.txt"]]) fs.writeFileSync(path.join(dir, name), "saved\n");
    const a = openDocument(path.join(root, "a.txt"), "utf8", { text: "edited\n", dirty: true });
    const b = openDocument(path.join(lib, "b.txt"), "utf8", { text: "edited\n", dirty: true });
    vscodeMock.workspace.saveAll = vi.fn(async () => {
      for (const document of state.documents) await document.save();
      return true;
    });
    return { root, lib, a, b };
  }

  it("holding the root's lock: the root's document is saved, the nested repository's is not", async () => {
    const { root, lib, a, b } = nested();
    const { withRepositoryLock } = await import("../git/repositoryLock");
    const { saveWorktreeDocuments } = await import("../providers/worktreeEdits");
    await withRepositoryLock(root, "Commit changes", () => saveWorktreeDocuments([root]));
    expect(a.isDirty).toBe(false);
    expect(b.isDirty, "vendor/lib is another repository: its lock is not held").toBe(true);
    expect(fs.readFileSync(path.join(lib, "b.txt"), "utf8")).toBe("saved\n");
    delete vscodeMock.workspace.saveAll;
  });

  it("holding both locks: both are saved", async () => {
    const { root, lib, a, b } = nested();
    const { withRepositoryLocks } = await import("../git/repositoryLock");
    const { saveWorktreeDocuments } = await import("../providers/worktreeEdits");
    await withRepositoryLocks([root, lib], "Commit changes", () => saveWorktreeDocuments([root, lib]));
    expect([a.isDirty, b.isDirty]).toEqual([false, false]);
    delete vscodeMock.workspace.saveAll;
  });

  it("saveWorktreeDocument / applyWorktreeEdit of the nested repository's document with only the root's lock: refused (WorktreeLockError)", async () => {
    const { root, lib, b } = nested();
    const { withRepositoryLock, withRepositoryLocks } = await import("../git/repositoryLock");
    const { WorktreeLockError } = await import("../git/worktreeFs");
    const { applyWorktreeEdit, saveWorktreeDocument } = await import("../providers/worktreeEdits");
    const edit = new vscodeMock.WorkspaceEdit();
    edit.replace(b.uri, new vscodeMock.Range(0, 0), "x");
    edit.entries = () => [[b.uri, []]];
    await withRepositoryLock(root, "Rollback", async () => {
      expect(() => saveWorktreeDocument(root, b as any)).toThrow(WorktreeLockError);
      expect(() => applyWorktreeEdit(root, edit)).toThrow(WorktreeLockError);
    });
    expect(b.isDirty).toBe(true);
    await withRepositoryLocks([root, lib], "Rollback", async () => {
      expect(await saveWorktreeDocument(root, b as any)).toBe(true);
    });
    expect(fs.readFileSync(path.join(lib, "b.txt"), "utf8")).toBe("edited\n");
    delete vscodeMock.workspace.saveAll;
  });
});
