import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// D27 #2 (real Git): Undo Commit checks HEAD and moves it in one operation holding the repository's
// lock — a commit of this extension running when Undo Commit was asked for (holding the lock)
// finishes first, and the commit checked is then not HEAD: refused, nothing changed, never the
// newer commit undone. D28: the reset is Git's own `git reset --soft <parent of the commit checked>`
// (GitUncommitAction); a commit from a terminal at that very moment is not guarded against (as in
// IntelliJ) — the reset goes to the checked commit's parent by its id, never HEAD~1.

let testRoot: string;
let repo: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
const gitIn = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" });

beforeAll(() => {
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
  });
});

beforeEach(() => {
  testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-d27-undo-")));
  repo = path.join(testRoot, "repo");
  fs.mkdirSync(repo);
  git("init", "-q", "-b", "main");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
});

afterEach(async () => {
  vi.restoreAllMocks();
  (await import("../git/repositoryLock")).setRepositoryLockWaitReporter(undefined);
  fs.rmSync(testRoot, { recursive: true, force: true });
});

/** base, then last (the commit to undo): its id. */
function commits(): string {
  fs.writeFileSync(path.join(repo, "f.txt"), "a\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  fs.writeFileSync(path.join(repo, "f.txt"), "a\nb\n");
  git("commit", "-qam", "last");
  return git("rev-parse", "HEAD").trim();
}

/** intellijGit.uncommit: the last commit read, then GitService.uncommit of it. */
async function undoCommitCommand(service: any): Promise<unknown> {
  const head = (await service.git(["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  return service.uncommit(head).then(() => undefined, (error: unknown) => error);
}

describe("D27 #2: Undo Commit while another operation of the extension holds the repository's lock", () => {
  it("a commit holding the lock when Undo Commit was asked for: it finishes first, Undo Commit is refused — the new commit and the one before stay", async () => {
    const { GitService, CommitNotLastError } = await import("../git/GitService");
    const { setRepositoryLockWaitReporter, withRepositoryLock } = await import("../git/repositoryLock");
    const checked = commits();
    const service = new GitService(repo);
    let waiting!: () => void;
    const waited = new Promise<void>((resolve) => { waiting = resolve; });
    setRepositoryLockWaitReporter((wait) => { if (wait.label !== "Commit changes") waiting(); });
    let newer = "";
    // The Commit view's commit: holds the lock; Undo Commit is asked for meanwhile and waits for it.
    const committing = withRepositoryLock(repo, "Commit changes", async () => {
      await waited;
      fs.writeFileSync(path.join(repo, "f.txt"), "a\nb\nc\n");
      await service.stageFiles(["f.txt"]);
      await service.commit("newer");
      newer = git("rev-parse", "HEAD").trim();
    });
    const undo = undoCommitCommand(service);
    await committing;
    const failure: any = await undo;
    expect(newer).not.toBe("");
    expect(git("rev-parse", "HEAD").trim()).toBe(newer);
    expect(git("rev-parse", "HEAD~1").trim()).toBe(checked);
    expect(failure).toBeInstanceOf(CommitNotLastError);
    expect(failure.message).toBe("The selected commit is not the last in the current branch");
    expect(git("show", ":f.txt")).toBe("a\nb\nc\n");
  });

  it("the control: no other operation — undone, its changes staged, the working tree as it was", async () => {
    const { GitService } = await import("../git/GitService");
    const checked = commits();
    const parent = git("rev-parse", `${checked}~1`).trim();
    const failure = await undoCommitCommand(new GitService(repo));
    expect(failure).toBeUndefined();
    expect(git("rev-parse", "HEAD").trim()).toBe(parent);
    expect(git("symbolic-ref", "HEAD").trim()).toBe("refs/heads/main");
    expect(git("show", ":f.txt")).toBe("a\nb\n");
    expect(fs.readFileSync(path.join(repo, "f.txt"), "utf8")).toBe("a\nb\n");
    expect(git("rev-parse", "ORIG_HEAD").trim()).toBe(checked);
    expect(git("reflog", "-1", "--format=%gs", "HEAD").trim()).toBe(`reset: moving to ${parent}`);
    expect(git("reflog", "-1", "--format=%gs", "refs/heads/main").trim()).toBe(`reset: moving to ${parent}`);
  });
});

describe("D27 #2 / D28: a commit from a terminal between the check and the move of HEAD (not guarded, as in IntelliJ)", () => {
  it("Git's reset --soft goes to the checked commit's parent by its id (never HEAD~1, the terminal commit's parent)", async () => {
    const { GitService } = await import("../git/GitService");
    const checked = commits();
    const parent = git("rev-parse", `${checked}~1`).trim();
    const service = new GitService(repo);
    const original = service.git.bind(service);
    let terminal = "";
    vi.spyOn(service, "git").mockImplementation(async (args: any, ...rest: any[]) => {
      // Right before the write that moves HEAD (after every check): the terminal commits.
      if (!terminal && (args[0] === "reset" || (args[0] === "update-ref" && args.includes("HEAD")))) {
        fs.writeFileSync(path.join(repo, "f.txt"), "a\nb\nterminal\n");
        git("commit", "-qam", "terminal");
        terminal = git("rev-parse", "HEAD").trim();
      }
      return original(args, ...rest);
    });
    const failure: any = await undoCommitCommand(service);
    vi.restoreAllMocks();
    expect(terminal).not.toBe("");
    expect(failure).toBeUndefined();
    expect(git("rev-parse", "HEAD").trim()).toBe(parent);
    expect(git("rev-parse", "ORIG_HEAD").trim()).toBe(terminal);
  });
});

describe("D27 #2: the same as `git reset --soft <parent>`", () => {
  /** The repository as the two leave it (reflog times aside). */
  function outcome(dir: string) {
    const gitDir = path.join(dir, ".git");
    const read = (...args: string[]) => {
      try {
        return gitIn(dir, ...args).trim();
      } catch {
        return "<none>";
      }
    };
    return {
      headFile: fs.readFileSync(path.join(gitDir, "HEAD"), "utf8"),
      head: read("rev-parse", "HEAD"),
      main: read("rev-parse", "refs/heads/main"),
      origHead: read("rev-parse", "ORIG_HEAD"),
      reflogHead: read("reflog", "-1", "--format=%gs", "HEAD"),
      reflogMain: read("reflog", "-1", "--format=%gs", "refs/heads/main"),
      index: read("ls-files", "-s"),
      worktree: fs.readFileSync(path.join(dir, "f.txt"), "utf8"),
      state: ["CHERRY_PICK_HEAD", "REVERT_HEAD", "MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "SQUASH_MSG", "AUTO_MERGE"].filter((name) => fs.existsSync(path.join(gitDir, name))),
    };
  }

  async function compare(prepare: () => string) {
    const { GitService } = await import("../git/GitService");
    const checked = prepare();
    const parent = git("rev-parse", `${checked}~1`).trim();
    const copy = path.join(testRoot, "copy");
    fs.cpSync(repo, copy, { recursive: true });
    let expectedError = "";
    try {
      execFileSync("git", ["reset", "--soft", parent], { cwd: copy, encoding: "utf8", stdio: "pipe" });
    } catch (error: any) {
      expectedError = String(error.stderr).replace(/^fatal: /, "").trim();
    }
    const failure: any = await new GitService(repo).uncommit(checked).then(() => undefined, (error) => error);
    expect(failure ? String(failure.message).replace(/^fatal: /, "").trim() : "").toBe(expectedError);
    expect(outcome(repo)).toEqual(outcome(copy));
    return { failure, expectedError };
  }

  it("on a branch", async () => {
    await compare(commits);
  });

  it("a detached HEAD: HEAD moves, the branch does not", async () => {
    await compare(() => {
      const checked = commits();
      git("checkout", "-q", "--detach");
      return checked;
    });
  });

  it("the messages a squash merge and a merge left (SQUASH_MSG, MERGE_MSG): removed", async () => {
    await compare(() => {
      const checked = commits();
      fs.writeFileSync(path.join(repo, ".git", "SQUASH_MSG"), "squashed\n");
      fs.writeFileSync(path.join(repo, ".git", "MERGE_MSG"), "merged\n");
      return checked;
    });
  });

  it("a cherry-pick stopped by a conflict, the conflict resolved: CHERRY_PICK_HEAD removed", async () => {
    await compare(() => {
      const checked = commits();
      git("checkout", "-q", "-b", "side", `${checked}~1`);
      fs.writeFileSync(path.join(repo, "f.txt"), "a\nside\n");
      git("commit", "-qam", "side");
      git("checkout", "-q", "main");
      try {
        git("cherry-pick", "side");
      } catch {
        // stopped: the conflict
      }
      fs.writeFileSync(path.join(repo, "f.txt"), "a\nb\nside\n");
      git("add", "f.txt");
      expect(fs.existsSync(path.join(repo, ".git", "CHERRY_PICK_HEAD"))).toBe(true);
      return checked;
    });
  });

  it("an unresolved conflict: refused, as `git reset --soft` refuses", async () => {
    const { expectedError } = await compare(() => {
      const checked = commits();
      git("checkout", "-q", "-b", "side", `${checked}~1`);
      fs.writeFileSync(path.join(repo, "f.txt"), "a\nside\n");
      git("commit", "-qam", "side");
      git("checkout", "-q", "main");
      try {
        git("cherry-pick", "side");
      } catch {
        // stopped: the conflict
      }
      return checked;
    });
    expect(expectedError).toMatch(/middle of a merge/);
  });

  it("a merge in progress (MERGE_HEAD): refused, as `git reset --soft` refuses", async () => {
    const { expectedError } = await compare(() => {
      const checked = commits();
      git("checkout", "-q", "-b", "side", `${checked}~1`);
      fs.writeFileSync(path.join(repo, "g.txt"), "side\n");
      git("add", "g.txt");
      git("commit", "-qm", "side");
      git("checkout", "-q", "main");
      git("merge", "--no-commit", "--no-ff", "-q", "side");
      expect(fs.existsSync(path.join(repo, ".git", "MERGE_HEAD"))).toBe(true);
      return checked;
    });
    expect(expectedError).toMatch(/middle of a merge/);
  });
});
