import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("vscode", () => ({}));

// D28 (real Git).
// #1 Extract Selected Changes (GitExtractSelectedChangesOperation / GitInMemoryCommitEditingOperation):
//   HEAD is read once, first (initialHeadPosition); the branch check, the linear range
//   (findCommitsRange: from that HEAD along single parents to the commit — empty only when the
//   commit is that HEAD) and update-ref's old value all use it. HEAD moved after it: refused
//   ("HEAD moved during the commit editing operation"), no reference changed.
// #2 Undo Commit (GitUncommitAction): Git's own `git reset --soft <parent of the commit checked>`;
//   the result is exactly the native command's (a cherry-pick sequence's state, ORIG_HEAD.lock).

let testRoot: string;
let repo: string;
const env = () => ({ ...process.env, LC_ALL: "C", LANG: "C", GIT_EDITOR: ":" });
const gitIn = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe", env: env() });
const git = (...args: string[]) => gitIn(repo, ...args).trim();
const write = (file: string, content: string) => fs.writeFileSync(path.join(repo, file), content);

beforeAll(() => {
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
  });
  delete process.env.GIT_DIR;
});

beforeEach(() => {
  testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-d28-")));
  repo = path.join(testRoot, "repo");
  fs.mkdirSync(repo);
  git("init", "-q", "-b", "main");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(testRoot, { recursive: true, force: true });
});

/** base; on main: target (a.txt, e.txt), later; branch other from base: elsewhere. */
function history() {
  write("a.txt", "a\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  write("a.txt", "a\ntarget\n");
  write("e.txt", "e\n");
  git("add", "-A");
  git("commit", "-qm", "target");
  const target = git("rev-parse", "HEAD");
  write("a.txt", "a\ntarget\nlater\n");
  git("commit", "-qam", "later");
  const later = git("rev-parse", "HEAD");
  git("branch", "other", base);
  // "elsewhere" on other, without touching the working tree.
  const tree = git("rev-parse", `${base}^{tree}`);
  const elsewhere = gitIn(repo, "commit-tree", tree, "-p", base, "-m", "elsewhere").trim();
  git("update-ref", "refs/heads/other", elsewhere);
  return { base, target, later, elsewhere };
}

/** The service with `move` run right after its branch check (merge-base --is-ancestor) returned. */
async function serviceMovingHeadAfterCheck(move: () => void) {
  const { GitService } = await import("../git/GitService");
  const service = new GitService(repo);
  const original = service.git.bind(service);
  let moved = false;
  vi.spyOn(service, "git").mockImplementation(async (args: any, ...rest: any[]) => {
    const result = await original(args, ...rest);
    if (!moved && args[0] === "merge-base" && args[1] === "--is-ancestor") {
      moved = true;
      move();
    }
    return result;
  });
  return { service, moved: () => moved };
}

const refs = () => git("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads");

describe("D28 #1: Extract Selected Changes — one HEAD snapshot for the check, the range and update-ref", () => {
  it("after the check HEAD is switched to a branch without the commit: refused, no reference changed (the other branch is not overwritten)", async () => {
    const { target, later, elsewhere } = history();
    const { service, moved } = await serviceMovingHeadAfterCheck(() => git("symbolic-ref", "HEAD", "refs/heads/other"));
    const failure: any = await service.extractSelectedChanges(target, ["e.txt"], "extracted").then(() => undefined, (error) => error);
    expect(moved()).toBe(true);
    expect(failure?.message).toBe("HEAD moved during the commit editing operation");
    expect(git("rev-parse", "refs/heads/other")).toBe(elsewhere);
    expect(git("rev-parse", "refs/heads/main")).toBe(later);
    expect(git("log", "--format=%s", "other")).toBe("elsewhere\nbase");
  });

  it("after the check the branch is moved to a history without the commit: refused, the branch stays where it was moved", async () => {
    const { target, elsewhere } = history();
    let afterMove = "";
    const { service, moved } = await serviceMovingHeadAfterCheck(() => {
      git("update-ref", "refs/heads/main", elsewhere);
      afterMove = refs();
    });
    const failure: any = await service.extractSelectedChanges(target, ["e.txt"], "extracted").then(() => undefined, (error) => error);
    expect(moved()).toBe(true);
    expect(failure?.message).toBe("HEAD moved during the commit editing operation");
    expect(git("rev-parse", "refs/heads/main")).toBe(elsewhere);
    expect(git("rev-parse", "refs/heads/other")).toBe(elsewhere);
    expect(refs()).toBe(afterMove);
  });

  it("the linear range from a commit not in the snapshot's history is never empty-and-accepted (findCommitsRange)", async () => {
    const { GitService } = await import("../git/GitService");
    const { target, later, elsewhere } = history();
    const service: any = new GitService(repo);
    await expect(service._linearCommitsAfter(target, elsewhere)).rejects.toThrow();
    expect(await service._linearCommitsAfter(target, target)).toEqual([]);
    expect(await service._linearCommitsAfter(target, later)).toEqual([later]);
  });

  it("the commit not in HEAD's history: refused before anything is written", async () => {
    const { GitService } = await import("../git/GitService");
    const { target, elsewhere } = history();
    git("symbolic-ref", "HEAD", "refs/heads/other");
    const before = refs();
    await expect(new GitService(repo).extractSelectedChanges(target, ["e.txt"], "extracted")).rejects.toThrow("not part of the current branch");
    expect(refs()).toBe(before);
    expect(git("rev-parse", "HEAD")).toBe(elsewhere);
  });

  it("the control: extracted, the later commit re-created on top, from the HEAD snapshot", async () => {
    const { GitService } = await import("../git/GitService");
    const { target, later } = history();
    const extracted = await new GitService(repo).extractSelectedChanges(target, ["e.txt"], "extracted");
    expect(git("log", "--format=%s", "main")).toBe("later\nextracted\ntarget\nbase");
    expect(git("rev-parse", "HEAD~1")).toBe(extracted);
    expect(git("rev-parse", "HEAD^{tree}")).toBe(git("rev-parse", `${later}^{tree}`));
    expect(git("diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD~1")).toBe("e.txt");
    expect(git("diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD~2")).toBe("a.txt");
    expect(git("reflog", "-1", "--format=%gs", "HEAD")).toBe(`extract changes from ${target.slice(0, 8)}`);
  });
});

describe("D28 #2: Undo Commit is Git's own `git reset --soft <parent>`", () => {
  /** The repository as a command left it (reflog times aside). */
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
      status: read("status"),
      worktree: fs.readdirSync(dir).filter((name) => name !== ".git").sort().map((name) => `${name}:${fs.readFileSync(path.join(dir, name), "utf8")}`),
      state: ["CHERRY_PICK_HEAD", "REVERT_HEAD", "MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "SQUASH_MSG", "AUTO_MERGE", "sequencer", "ORIG_HEAD.lock"]
        .filter((name) => fs.existsSync(path.join(gitDir, name))),
    };
  }

  /** Undo Commit of `checked` here; `git reset --soft <its parent>` in a copy: the same outcome, the same error (or none). */
  async function compare(checked: string) {
    const { GitService } = await import("../git/GitService");
    const parent = git("rev-parse", `${checked}~1`);
    const copy = path.join(testRoot, "copy");
    fs.cpSync(repo, copy, { recursive: true });
    let expectedError = "";
    try {
      gitIn(copy, "reset", "--soft", parent);
    } catch (error: any) {
      expectedError = String(error.stderr).replace(/^fatal: /, "").trim();
    }
    const failure: any = await new GitService(repo).uncommit(checked).then(() => undefined, (error) => error);
    expect(failure ? String(failure.message).replace(/^fatal: /, "").trim() : "").toBe(expectedError);
    expect(outcome(repo)).toEqual(outcome(copy));
    return { failure, parent };
  }

  /** main: base, last; side from base: s1 (g.txt), s2 (conflicts with last on f.txt). */
  function sides() {
    write("f.txt", "a\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    git("checkout", "-qb", "side");
    write("g.txt", "s1\n");
    git("add", "-A");
    git("commit", "-qm", "s1");
    write("f.txt", "a\nside\n");
    git("commit", "-qam", "s2");
    git("checkout", "-q", "main");
    write("f.txt", "a\nmain\n");
    git("commit", "-qam", "last");
  }

  it("a cherry-pick of several commits stopped by a conflict on the last one, resolved: the same status as Git's (the finished sequence removed)", async () => {
    sides();
    try {
      git("cherry-pick", "side~1", "side");
    } catch {
      // stopped: the conflict of s2
    }
    expect(fs.existsSync(path.join(repo, ".git", "sequencer"))).toBe(true);
    write("f.txt", "a\nmain\nside\n");
    git("add", "f.txt");
    const checked = git("rev-parse", "HEAD");
    expect(git("log", "-1", "--format=%s")).toBe("s1");
    const { failure, parent } = await compare(checked);
    expect(failure).toBeUndefined();
    expect(git("rev-parse", "HEAD")).toBe(parent);
    expect(fs.existsSync(path.join(repo, ".git", "sequencer"))).toBe(false);
  });

  it("a cherry-pick of several commits stopped on the first one, resolved and committed: the same as Git's (the sequence kept)", async () => {
    sides();
    try {
      git("cherry-pick", "side", "side~1");
    } catch {
      // stopped: the conflict of s2
    }
    write("f.txt", "a\nmain\nside\n");
    git("add", "f.txt");
    git("commit", "-qm", "s2 resolved");
    const checked = git("rev-parse", "HEAD");
    const { failure } = await compare(checked);
    expect(failure).toBeUndefined();
    expect(fs.existsSync(path.join(repo, ".git", "sequencer"))).toBe(true);
  });

  it("ORIG_HEAD.lock left in the repository: the same as Git's (HEAD reset, no failure — Git only reports ORIG_HEAD)", async () => {
    sides();
    const checked = git("rev-parse", "HEAD");
    fs.writeFileSync(path.join(repo, ".git", "ORIG_HEAD.lock"), "");
    const { failure, parent } = await compare(checked);
    expect(failure).toBeUndefined();
    expect(git("rev-parse", "HEAD")).toBe(parent);
  });

  it("the control: an ordinary undo, the same as Git's", async () => {
    sides();
    const { failure, parent } = await compare(git("rev-parse", "HEAD"));
    expect(failure).toBeUndefined();
    expect(git("rev-parse", "HEAD")).toBe(parent);
    expect(git("show", ":f.txt")).toBe("a\nmain");
  });
});
