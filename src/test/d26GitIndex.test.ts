import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// D26 (real Git):
// #2 What was checked is what is used: syncIndexWithHead resets to the commit it checked HEAD is
//    (its id), never to HEAD read again by the reset — `git reset --soft` from a terminal moves HEAD
//    without the index lock, after the check. The same for Undo Commit (the parent of the commit
//    checked to be the last one).
// #3 The staged entries of a partial commit's files are by path in a Map: files at the root named
//    "constructor", "toString" or "__proto__" commit partially and are brought to the commit
//    afterwards (and by "Update Staging Area" later) like any other.

let testRoot: string;
let repo: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
const staged = (file = "f.txt") => git("show", `:${file}`);
const NAMES = ["constructor", "toString", "__proto__"];

beforeAll(() => {
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
  });
});

beforeEach(() => {
  testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-d26-index-")));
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

async function services() {
  const module = await import("../git/GitService");
  const { verbatim } = await import("../git/contentFidelity");
  return { ...module, verbatim };
}

/**
 * A partial commit of `files` (path → content committed) whose index could not be brought to the
 * commit right after it (the reset refused): IndexNotSyncedError, its state for later.
 */
async function partialCommitNotSynced(files: Record<string, string>) {
  const { GitService, IndexNotSyncedError, verbatim } = await services();
  const service = new GitService(repo);
  const original = service.git.bind(service);
  let blocked = true;
  vi.spyOn(service, "git").mockImplementation(async (args: any, ...rest: any[]) => {
    if (blocked && args[0] === "reset") throw new Error("fatal: Unable to create 'index.lock': File exists.");
    return original(args, ...rest);
  });
  // Own entries (as a message's JSON has them): "__proto__" is a path here, not the prototype.
  const partial = Object.fromEntries(Object.entries(files).map(([file, content]) => [file, verbatim(Buffer.from(content))]));
  const error: any = await service.commit("m", false, false, { only: [], partial }).then(() => undefined, (e) => e);
  blocked = false;
  vi.restoreAllMocks();
  expect(error).toBeInstanceOf(IndexNotSyncedError);
  return { service, error };
}

describe("D26 #2: syncIndexWithHead resets to the commit it checked, never to HEAD read again", () => {
  function base() {
    fs.writeFileSync(path.join(repo, "f.txt"), "a\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    // Staged before the partial commit: another version than the base's.
    fs.writeFileSync(path.join(repo, "f.txt"), "a\nstaged\n");
    git("add", "f.txt");
    fs.writeFileSync(path.join(repo, "f.txt"), "a\nb\n");
  }

  it("`git reset --soft HEAD~1` from a terminal after the check (HEAD moves, the index lock does not stop it): the entries become the checked commit's", async () => {
    base();
    const { service, error } = await partialCommitNotSynced({ "f.txt": "a\nb\n" });
    const checked = error.state.head;
    expect(git("rev-parse", "HEAD").trim()).toBe(checked);
    const original = service.git.bind(service);
    let moved: string | undefined;
    vi.spyOn(service, "git").mockImplementation(async (args: any, ...rest: any[]) => {
      const output = await original(args, ...rest);
      // The entries are read in the lock, after HEAD was checked: then the terminal moves HEAD.
      if (!moved && args[0] === "ls-files") {
        execFileSync("git", ["reset", "--soft", "HEAD~1"], { cwd: repo, stdio: "pipe" });
        moved = git("rev-parse", "HEAD").trim();
      }
      return output;
    });
    await service.syncIndexWithHead(error.paths, error.state).catch(() => undefined);
    vi.restoreAllMocks();
    expect(moved).toBeDefined();
    expect(moved).not.toBe(checked);
    // The terminal's HEAD stays; the staged version is the checked commit's (never the new HEAD's "a\n").
    expect(git("rev-parse", "HEAD").trim()).toBe(moved);
    expect(staged()).toBe("a\nb\n");
    expect(staged()).not.toBe(git("show", "HEAD:f.txt"));
  });

  it("the control: nothing moves, the entries become HEAD's (the commit)", async () => {
    base();
    const { service, error } = await partialCommitNotSynced({ "f.txt": "a\nb\n" });
    await service.syncIndexWithHead(error.paths, error.state);
    expect(staged()).toBe("a\nb\n");
    expect(git("rev-parse", "HEAD").trim()).toBe(error.state.head);
  });

  it("the reset names the commit by its id (no symbolic HEAD after the check)", async () => {
    base();
    const { service, error } = await partialCommitNotSynced({ "f.txt": "a\nb\n" });
    const original = service.git.bind(service);
    const resets: string[][] = [];
    vi.spyOn(service, "git").mockImplementation(async (args: any, ...rest: any[]) => {
      if (args[0] === "reset") resets.push([...args]);
      return original(args, ...rest);
    });
    await service.syncIndexWithHead(error.paths, error.state);
    vi.restoreAllMocks();
    expect(resets).toEqual([["reset", "-q", error.state.head, "--", ":(literal)f.txt"]]);
  });
});

describe("D26 #2 (same kind): Undo Commit resets to the parent of the commit checked", () => {
  function commits() {
    fs.writeFileSync(path.join(repo, "f.txt"), "a\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    fs.writeFileSync(path.join(repo, "f.txt"), "a\nb\n");
    git("commit", "-qam", "last");
    return git("rev-parse", "HEAD").trim();
  }

  it("a commit made after the check (HEAD moved): refused, nothing is reset", async () => {
    const { GitService } = await services();
    const checked = commits();
    // Another commit from the terminal after the caller checked `checked` is the last one.
    fs.writeFileSync(path.join(repo, "f.txt"), "a\nb\nc\n");
    git("commit", "-qam", "newer");
    const newer = git("rev-parse", "HEAD").trim();
    const failure = await new GitService(repo).uncommit(checked).then(() => undefined, (e) => e);
    expect(failure?.message).toMatch(/not the last in the current branch/);
    expect(git("rev-parse", "HEAD").trim()).toBe(newer);
  });

  it("the control: the checked commit is HEAD — HEAD becomes its parent, its changes staged", async () => {
    const { GitService } = await services();
    const checked = commits();
    await new GitService(repo).uncommit(checked);
    expect(git("rev-parse", "HEAD").trim()).toBe(git("rev-parse", `${checked}~1`).trim());
    expect(staged()).toBe("a\nb\n");
  });
});

describe("D26 #3: files at the root named constructor / toString / __proto__", () => {
  function base() {
    for (const name of NAMES) fs.writeFileSync(path.join(repo, name), "a\nb\nc\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    for (const name of NAMES) fs.writeFileSync(path.join(repo, name), "A\nb\nC\n");
  }
  const partial = Object.fromEntries(NAMES.map((name) => [name, "A\nb\nc\n"]));

  it("a partial commit of the three: committed, and their staged versions brought to the commit", async () => {
    const { GitService, verbatim } = await services();
    base();
    const service = new GitService(repo);
    const contents = Object.fromEntries(NAMES.map((name) => [name, verbatim(Buffer.from("A\nb\nc\n"))]));
    await service.commit("partial", false, false, { only: [], partial: contents });
    for (const name of NAMES) {
      expect(git("show", `HEAD:${name}`)).toBe("A\nb\nc\n");
      expect(staged(name)).toBe("A\nb\nc\n");
      expect(fs.readFileSync(path.join(repo, name), "utf8")).toBe("A\nb\nC\n");
    }
  });

  it("not brought to the commit right after it: the state has the three (a Map); Update Staging Area later brings them", async () => {
    base();
    const { service, error } = await partialCommitNotSynced(partial);
    expect(error.state.entries).toBeInstanceOf(Map);
    expect([...error.state.entries.keys()].sort()).toEqual([...NAMES].sort());
    for (const name of NAMES) expect(staged(name)).toBe("a\nb\nc\n");
    await service.syncIndexWithHead(error.paths, error.state);
    for (const name of NAMES) expect(staged(name)).toBe("A\nb\nc\n");
  });

  it("one of them staged again before Update Staging Area: that one is named, nothing is reset", async () => {
    const { StagingAreaChangedError } = await services();
    base();
    const { service, error } = await partialCommitNotSynced(partial);
    fs.writeFileSync(path.join(repo, "constructor"), "restaged\n");
    git("add", "--", "constructor");
    const again = await service.syncIndexWithHead(error.paths, error.state).then(() => undefined, (e) => e);
    expect(again).toBeInstanceOf(StagingAreaChangedError);
    expect(again.changed).toEqual(["constructor"]);
    expect(staged("constructor")).toBe("restaged\n");
    expect(staged("toString")).toBe("a\nb\nc\n");
    expect(staged("__proto__")).toBe("a\nb\nc\n");
  });
});
