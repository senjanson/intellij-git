import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("vscode", () => ({
  window: { showErrorMessage: vi.fn(), showInformationMessage: vi.fn(), showWarningMessage: vi.fn() },
  workspace: { getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback }), textDocuments: [] },
}));

// D21b #14 (review A3): the repository locks are taken in the order of their paths, also by a
// chain that holds some already; asking out of order is reported at once (RepositoryLockOrderError)
// instead of waiting into a deadlock. #15: a Git command run with `-C <path>` changes the repository
// of that path, and takes its lock — not the lock of the repository of the service that runs it.
// Questions before an operation (withoutRepositoryLocks) let the operation's own locks go and take
// them again in their turn.

let base: string;
const dir = (name: string) => {
  const target = path.join(base, name);
  fs.mkdirSync(target, { recursive: true });
  return target;
};
const timeout = <T>(promise: Promise<T>, ms = 1000) =>
  Promise.race([promise.then((value) => ({ value }), (error) => ({ error })), new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), ms))]);

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-d21b-locks-")));
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

describe("D21b #14: lock order", () => {
  it("A3: a chain holding B that asks for [A, B] is refused at once; another asking for [A, B] goes on (no deadlock)", async () => {
    const { withRepositoryLock, withRepositoryLocks } = await import("../git/repositoryLock");
    const a = dir("a");
    const b = dir("b");
    let gotB!: () => void;
    const bHeld = new Promise<void>((resolve) => (gotB = resolve));
    let goOn!: () => void;
    const proceed = new Promise<void>((resolve) => (goOn = resolve));
    const first = withRepositoryLock(b, "single-root op", async () => {
      gotB();
      await proceed;
      await withRepositoryLocks([a, b], "nested project op", async () => undefined);
    });
    await bHeld;
    const second = withRepositoryLocks([a, b], "project op", async () => "second done");
    goOn();
    const [one, two] = await Promise.all([timeout(first), timeout(second)]);
    expect(one).not.toBe("timeout");
    expect((one as { error?: Error }).error?.name).toBe("RepositoryLockOrderError");
    expect(two).toEqual({ value: "second done" });
    // The message names the operation asking, what it holds (taken by which operation) and who holds what it asked for.
    const message = (one as { error: Error }).error.message;
    expect(message).toContain('"nested project op" asked for the lock of');
    expect(message).toContain(`${a} (held by "project op")`);
    expect(message).toContain(`while holding ${b} (taken by "single-root op")`);
  });

  it("in order (holding A, asking for [A, B]) is fine; holding B and asking for B again is reentrant", async () => {
    const { withRepositoryLock, withRepositoryLocks } = await import("../git/repositoryLock");
    const a = dir("a");
    const b = dir("b");
    await expect(withRepositoryLock(a, "outer", () => withRepositoryLocks([a, b], "inner", async () => "ok"))).resolves.toBe("ok");
    await expect(withRepositoryLock(b, "outer", () => withRepositoryLock(b, "inner", async () => "ok"))).resolves.toBe("ok");
  });

  it("installed (not strict): out of order but free is taken (it cannot wait, so it cannot deadlock); busy is refused", async () => {
    const lock = await import("../git/repositoryLock");
    const a = dir("a");
    const b = dir("b");
    lock.setRepositoryLockOrderStrict(false);
    try {
      await expect(lock.withRepositoryLock(b, "outer", () => lock.withRepositoryLock(a, "inner", async () => "free"))).resolves.toBe("free");
      let release!: () => void;
      const holder = lock.withRepositoryLock(a, "holder", () => new Promise<void>((resolve) => (release = resolve)));
      const refused = lock.withRepositoryLock(b, "outer", () => lock.withRepositoryLock(a, "inner", async () => "waited"));
      const outcome = await timeout(refused);
      expect((outcome as { error?: Error }).error?.name).toBe("RepositoryLockOrderError");
      release();
      await holder;
    } finally {
      lock.setRepositoryLockOrderStrict(true);
    }
  });
});

describe("D21b #5 support: withoutRepositoryLocks (a question before the operation)", () => {
  it("lets the operation's locks go while the question is open and takes them again after those asked for meanwhile", async () => {
    const lock = await import("../git/repositoryLock");
    const a = dir("a");
    const order: string[] = [];
    let answer!: () => void;
    const operation = lock.withRepositoryLock(a, "operation", async () => {
      order.push("checks");
      await lock.withoutRepositoryLocks(() => new Promise<void>((resolve) => (answer = resolve)));
      expect(lock.holdsRepositoryLock(a)).toBe(true);
      order.push("operation");
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(lock.repositoryLockHolder(a)).toBeUndefined();
    let releaseOther!: () => void;
    const other = lock.withRepositoryLock(a, "other", async () => {
      order.push("other");
      await new Promise<void>((resolve) => (releaseOther = resolve));
    });
    answer();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(lock.repositoryLockHolder(a)).toBe("other");
    releaseOther();
    await other;
    await operation;
    expect(order).toEqual(["checks", "other", "operation"]);
    expect(lock.repositoryLockHolder(a)).toBeUndefined();
  });

  it("inside another operation (the locks are its caller's) nothing is let go", async () => {
    const lock = await import("../git/repositoryLock");
    const a = dir("a");
    await lock.withRepositoryLock(a, "outer", () => lock.withRepositoryLock(a, "inner", async () => {
      await lock.withoutRepositoryLocks(async () => {
        expect(lock.repositoryLockHolder(a)).toBe("outer");
      });
    }));
  });

  it("an operation that ended without waiting for its question holds nothing afterwards", async () => {
    const lock = await import("../git/repositoryLock");
    const a = dir("a");
    let answer!: () => void;
    let asked!: Promise<void>;
    await lock.withRepositoryLock(a, "operation", async () => {
      asked = lock.withoutRepositoryLocks(() => new Promise<void>((resolve) => (answer = resolve)));
    });
    answer();
    await asked;
    expect(lock.repositoryLockHolder(a)).toBeUndefined();
  });
});

describe("D21b #15: `git -C <path>` takes the lock of that path's repository", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  let repo: string;
  let worktree: string;

  beforeAll(() => {
    Object.assign(process.env, {
      GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
    });
  });
  beforeEach(() => {
    // "zrepo" and "awt": the worktree's path comes first.
    repo = dir("zrepo");
    git(repo, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(repo, "f.txt"), "1\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "one");
    git(repo, "branch", "feature");
    worktree = path.join(base, "awt");
    git(repo, "worktree", "add", "-q", worktree, "feature");
  });

  it("a WRITE command with -C <worktree> runs while the main repository is held, and waits while the worktree is", async () => {
    const lock = await import("../git/repositoryLock");
    const { GitService } = await import("../git/GitService");
    const service = new GitService(repo);
    const head = git(repo, "rev-parse", "HEAD");
    let release!: () => void;
    const holder = lock.withRepositoryLock(repo, "Git Update", () => new Promise<void>((resolve) => (release = resolve)));
    const ran = await timeout(service.git(["-C", worktree, "update-ref", "refs/heads/other", head]));
    expect(ran).not.toBe("timeout");
    release();
    await holder;
    let releaseWorktree!: () => void;
    const worktreeHolder = lock.withRepositoryLock(worktree, "Git Update", () => new Promise<void>((resolve) => (releaseWorktree = resolve)));
    const waiting = service.git(["-C", worktree, "update-ref", "refs/heads/third", head]);
    expect(await timeout(waiting, 200)).toBe("timeout");
    releaseWorktree();
    await worktreeHolder;
    await waiting;
  });

  it("the directory of a command: cwd, then each -C (relative to the one before); its repository: the nearest .git", async () => {
    const { gitCommandDirectory, repositoryRootOf } = await import("../git/gitLocking");
    expect(gitCommandDirectory(["-C", "sub", "-C", "../x", "status"], "/r")).toBe(path.resolve("/r/x"));
    expect(gitCommandDirectory(["-c", "a.b=c", "-C", "", "status"], "/r")).toBe("/r");
    expect(gitCommandDirectory(["merge", "-C", "not-global"], "/r")).toBe("/r");
    fs.mkdirSync(path.join(worktree, "deep"), { recursive: true });
    expect(repositoryRootOf(path.join(worktree, "deep"))).toBe(worktree);
    expect(repositoryRootOf(repo)).toBe(repo);
  });

  it("Update of a branch checked out in another worktree, from an operation holding this repository: no out-of-order lock", async () => {
    const lock = await import("../git/repositoryLock");
    const { GitService } = await import("../git/GitService");
    // The branch tracks a branch of this repository (remote "."): the other worktree is fast-forwarded.
    git(repo, "config", "branch.feature.remote", ".");
    git(repo, "config", "branch.feature.merge", "refs/heads/main");
    fs.writeFileSync(path.join(repo, "f.txt"), "2\n");
    git(repo, "commit", "-qam", "two");
    const service = new GitService(repo);
    await lock.withRepositoryLock(repo, "Git Update", () => service.updateTrackingBranch("feature", "merge"));
    expect(git(worktree, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "main"));
  });
});
