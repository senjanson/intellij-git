import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { GitService } from "../git/GitService";

vi.mock("vscode", () => ({}));

const env = { ...process.env, GIT_EDITOR: ":" };
delete (env as Record<string, string | undefined>).GIT_DIR;

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8", env }).trim();
}

function write(repo: string, file: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), content, "utf-8");
}

function read(repo: string, file: string): string {
  return fs.readFileSync(path.join(repo, file), "utf-8");
}

/** "base"; "target" (a.txt changed, dir/new.txt added, b.txt renamed to c.txt, d.txt deleted); "later" (a.txt changed again). */
function createRepo(root: string): string {
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.name", "Test"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  write(repo, "a.txt", "a1\na2\na3\n");
  write(repo, "b.txt", "b content that is long enough to be detected as a rename\nline2\nline3\n");
  write(repo, "d.txt", "d\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "base"]);
  write(repo, "a.txt", "a1\na2 target\na3\n");
  write(repo, "dir/new.txt", "new\n");
  git(repo, ["mv", "b.txt", "c.txt"]);
  git(repo, ["rm", "-q", "d.txt"]);
  git(repo, ["add", "-A"]);
  execFileSync("git", ["commit", "-q", "-m", "target subject\n\ntarget body"], {
    cwd: repo, env: { ...env, GIT_AUTHOR_NAME: "Alice", GIT_AUTHOR_EMAIL: "alice@example.com", GIT_AUTHOR_DATE: "2026-01-02T10:00:00+0000" },
  });
  write(repo, "a.txt", "a1\na2 target\na3\nlater\n");
  git(repo, ["commit", "-q", "-am", "later"]);
  return repo;
}

const files = (repo: string, rev: string) =>
  git(repo, ["diff-tree", "--root", "--no-commit-id", "-r", "-M", "--name-status", rev]).split("\n").filter(Boolean).sort();

describe("Extract Selected Changes to Separate Commit (GitExtractSelectedChangesOperation)", () => {
  let root: string;
  let repo: string;
  let service: GitService;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-extract-")));
    repo = createRepo(root);
    service = new GitService(repo);
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("splits an older commit in memory and keeps later commits and local changes", async () => {
    const headTree = git(repo, ["rev-parse", "HEAD^{tree}"]);
    write(repo, "a.txt", "a1\na2 target\na3\nlater\nlocal\n");
    git(repo, ["add", "a.txt"]);
    write(repo, "dir/new.txt", "new\nunstaged\n");
    const target = git(repo, ["rev-parse", "HEAD~1"]);

    const extracted = await service.extractSelectedChanges(target, ["dir/new.txt", "c.txt"], "Extracted message");

    expect(git(repo, ["log", "--format=%s", "main"]).split("\n")).toEqual(["later", "Extracted message", "target subject", "base"]);
    // The original commit keeps its message, author and the unselected changes.
    expect(git(repo, ["log", "-1", "--format=%B", "HEAD~2"])).toBe("target subject\n\ntarget body");
    // Git 2.54 prints UTC as "Z" in iso-strict dates, older versions as "+00:00".
    expect(git(repo, ["log", "-1", "--format=%an %ae %ad", "--date=iso-strict", "HEAD~2"]).replace(/Z$/, "+00:00")).toBe("Alice alice@example.com 2026-01-02T10:00:00+00:00");
    expect(files(repo, "HEAD~2")).toEqual(["D\td.txt", "M\ta.txt"]);
    expect(files(repo, "HEAD~1")).toEqual(["A\tdir/new.txt", "R100\tb.txt\tc.txt"]);
    expect(git(repo, ["rev-parse", "HEAD~1"])).toBe(extracted);
    expect(git(repo, ["log", "-1", "--format=%an", "HEAD~1"])).toBe("Alice");
    // Same final tree; the working tree and the index are untouched.
    expect(git(repo, ["rev-parse", "HEAD^{tree}"])).toBe(headTree);
    expect(git(repo, ["status", "--porcelain"])).toBe("M  a.txt\n M dir/new.txt".trim());
    expect(read(repo, "dir/new.txt")).toBe("new\nunstaged\n");
  });

  it("extracts from HEAD", async () => {
    write(repo, "e.txt", "e\n");
    write(repo, "a.txt", "changed in head\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "head"]);
    await service.extractSelectedChanges(git(repo, ["rev-parse", "HEAD"]), ["e.txt"], "only e");
    expect(files(repo, "HEAD")).toEqual(["A\te.txt"]);
    expect(files(repo, "HEAD~1")).toEqual(["M\ta.txt"]);
    expect(git(repo, ["status", "--porcelain"])).toBe("");
  });

  it("refuses to extract every change of the commit", async () => {
    const target = git(repo, ["rev-parse", "HEAD"]);
    await expect(service.extractSelectedChanges(target, ["a.txt"], "x")).rejects.toThrow("Unable to extract all changes from the commit");
    expect(git(repo, ["rev-parse", "HEAD"])).toBe(target);
  });

  it("refuses a commit with a merge after it", async () => {
    const target = git(repo, ["rev-parse", "HEAD~1"]);
    git(repo, ["checkout", "-q", "-b", "side", "HEAD~1"]);
    write(repo, "s.txt", "s\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "side"]);
    git(repo, ["checkout", "-q", "main"]);
    git(repo, ["merge", "-q", "--no-ff", "side", "-m", "merge"]);
    const head = git(repo, ["rev-parse", "HEAD"]);
    await expect(service.extractSelectedChanges(target, ["dir/new.txt"], "x")).rejects.toThrow(`Commit ${head} has 2 parents`);
    expect(git(repo, ["rev-parse", "HEAD"])).toBe(head);
  });
});

describe("Drop Selected Changes (GitDropSelectedChangesOperation)", () => {
  let root: string;
  let repo: string;
  let service: GitService;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-dropchanges-")));
    repo = createRepo(root);
    service = new GitService(repo);
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("drops files from an older commit through a fixup rebase, keeping local changes", async () => {
    write(repo, "a.txt", "a1\na2 target\na3\nlater\nlocal\n");
    write(repo, "dir/new.txt", "new\nlocal edit\n");
    const target = git(repo, ["rev-parse", "HEAD~1"]);

    const { localChanges } = await service.runWithPreservedLocalChanges("drop selected changes", () =>
      service.dropSelectedChanges(target, ["c.txt", "d.txt"]));

    expect(localChanges).toBe("restored");
    expect(git(repo, ["log", "--format=%s", "main"]).split("\n")).toEqual(["later", "target subject", "base"]);
    expect(git(repo, ["log", "-1", "--format=%B", "HEAD~1"])).toBe("target subject\n\ntarget body");
    expect(files(repo, "HEAD~1")).toEqual(["A\tdir/new.txt", "M\ta.txt"]);
    expect(fs.existsSync(path.join(repo, "b.txt"))).toBe(true);
    expect(fs.existsSync(path.join(repo, "c.txt"))).toBe(false);
    expect(read(repo, "d.txt")).toBe("d\n");
    expect(read(repo, "a.txt")).toBe("a1\na2 target\na3\nlater\nlocal\n");
    expect(read(repo, "dir/new.txt")).toBe("new\nlocal edit\n");
    expect(git(repo, ["status", "--porcelain"])).toBe("M a.txt\n M dir/new.txt".trim());
  });

  it("amends HEAD", async () => {
    write(repo, "e.txt", "e\n");
    write(repo, "a.txt", "changed in head\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "head"]);
    await service.dropSelectedChanges(git(repo, ["rev-parse", "HEAD"]), ["a.txt"]);
    expect(git(repo, ["log", "-1", "--format=%s"])).toBe("head");
    expect(files(repo, "HEAD")).toEqual(["A\te.txt"]);
    expect(read(repo, "a.txt")).toBe("a1\na2 target\na3\nlater\n");
    expect(git(repo, ["status", "--porcelain"])).toBe("");
  });

  it("refuses to drop every change of the commit", async () => {
    const head = git(repo, ["rev-parse", "HEAD"]);
    await expect(service.dropSelectedChanges(head, ["a.txt"])).rejects.toThrow("Unable to drop all changes from the commit");
    expect(git(repo, ["status", "--porcelain"])).toBe("");
  });
});
