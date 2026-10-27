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
  fs.writeFileSync(path.join(repo, file), content, "utf-8");
}

function read(repo: string, file: string): string {
  return fs.readFileSync(path.join(repo, file), "utf-8");
}

/** a.txt and b.txt; commits "one", "two" (changes b.txt), "three" (changes a.txt). */
function createRepo(root: string): string {
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.name", "Test"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  write(repo, "a.txt", "a1\na2\na3\n");
  write(repo, "b.txt", "b1\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "one"]);
  write(repo, "b.txt", "b1\nb2\n");
  git(repo, ["commit", "-q", "-am", "two"]);
  write(repo, "a.txt", "a1\na2 changed\na3\n");
  git(repo, ["commit", "-q", "-am", "three"]);
  return repo;
}

describe("Git Log actions with local changes (GitPreservingProcess)", () => {
  let root: string;
  let repo: string;
  let service: GitService;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-logactions-")));
    repo = createRepo(root);
    service = new GitService(repo);
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("drops an older commit with staged and unstaged changes and restores both", async () => {
    write(repo, "a.txt", "a1\na2 changed\na3\nstaged\n");
    git(repo, ["add", "a.txt"]);
    write(repo, "a.txt", "a1\na2 changed\na3\nstaged\nunstaged\n");
    const two = git(repo, ["rev-parse", "HEAD~1"]);

    const { localChanges } = await service.runWithPreservedLocalChanges("drop", () => service.dropCommit(two));

    expect(localChanges).toBe("restored");
    expect(git(repo, ["log", "--format=%s"]).split("\n")).toEqual(["three", "one"]);
    expect(read(repo, "b.txt")).toBe("b1\n");
    expect(read(repo, "a.txt")).toBe("a1\na2 changed\na3\nstaged\nunstaged\n");
    // pop --index: the staged part stays staged.
    expect(git(repo, ["diff", "--cached"])).toContain("+staged");
    expect(git(repo, ["diff"])).toContain("+unstaged");
    expect(git(repo, ["stash", "list"])).toBe("");
  });

  it("rewords an older commit while files are modified", async () => {
    write(repo, "b.txt", "b1\nb2\nwip\n");
    const two = git(repo, ["rev-parse", "HEAD~1"]);

    const { localChanges } = await service.runWithPreservedLocalChanges("reword", () => service.rewordCommit(two, "two edited"));

    expect(localChanges).toBe("restored");
    expect(git(repo, ["log", "--format=%s"]).split("\n")).toEqual(["three", "two edited", "one"]);
    expect(read(repo, "b.txt")).toBe("b1\nb2\nwip\n");
  });

  it("without the preservation the same reword fails on the dirty tree", async () => {
    write(repo, "b.txt", "b1\nb2\nwip\n");
    const two = git(repo, ["rev-parse", "HEAD~1"]);
    await expect(service.rewordCommit(two, "two edited")).rejects.toThrow(/unstaged changes|commit or stash/i);
  });

  it("names the stash like IntelliJ and leaves a clean tree untouched", async () => {
    const run = vi.fn(async () => "done");
    expect(await service.runWithPreservedLocalChanges("rebase", run)).toEqual({ result: "done", localChanges: "none" });
    write(repo, "a.txt", "dirty\n");
    let message = "";
    await service.runWithPreservedLocalChanges("rebase", async () => {
      message = git(repo, ["stash", "list", "--format=%s"]);
    });
    expect(message).toMatch(/^On main: Uncommitted changes before Rebase at \d+\/\d+\/\d\d, \d+:\d\d (AM|PM)$/);
  });

  it("restores the changes when the operation fails before it starts", async () => {
    write(repo, "a.txt", "dirty\n");
    const error = await service
      .runWithPreservedLocalChanges("drop", async () => {
        throw new Error("boom");
      })
      .catch((e) => e);
    expect(error.message).toBe("boom");
    expect(error.localChanges).toBe("restored");
    expect(read(repo, "a.txt")).toBe("dirty\n");
  });

  it("hands the changes to a rebase stopped on conflicts; Git restores them on abort", async () => {
    // "four" rewrites the line "three" changed: dropping "three" conflicts.
    write(repo, "a.txt", "a1\na2 changed again\na3\n");
    git(repo, ["commit", "-q", "-am", "four"]);
    write(repo, "b.txt", "b1\nb2\nlocal\n");
    const three = git(repo, ["rev-parse", "HEAD~1"]);

    const error = await service.runWithPreservedLocalChanges("drop", () => service.dropCommit(three)).catch((e) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error.localChanges).toBe("rebase");
    expect(await service.isRebaseInProgress()).toBe(true);
    expect(git(repo, ["stash", "list"])).toBe("");
    await service.rebaseAbort();
    expect(read(repo, "b.txt")).toBe("b1\nb2\nlocal\n");
    expect(git(repo, ["log", "-1", "--format=%s"])).toBe("four");
  });
});

describe("Revert / Cherry-Pick Selected Changes", () => {
  let root: string;
  let repo: string;
  let service: GitService;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-selected-")));
    repo = createRepo(root);
    service = new GitService(repo);
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("reverts one file of a commit in the working tree only", async () => {
    const three = git(repo, ["rev-parse", "HEAD"]);
    write(repo, "b.txt", "b1\nb2\nstaged\n");
    git(repo, ["add", "b.txt"]);

    expect(await service.applyCommitChangesToWorkingTree(three, ["a.txt"], true)).toEqual({ conflicts: [] });

    expect(read(repo, "a.txt")).toBe("a1\na2\na3\n");
    expect(git(repo, ["diff", "--cached", "--name-only"])).toBe("b.txt");
    expect(git(repo, ["diff", "--name-only"])).toBe("a.txt");
  });

  it("cherry-picks the changes of an older commit onto a reverted file", async () => {
    const two = git(repo, ["rev-parse", "HEAD~1"]);
    git(repo, ["checkout", "-q", two + "~1", "--", "b.txt"]);
    git(repo, ["reset", "-q"]);
    await service.applyCommitChangesToWorkingTree(two, ["b.txt"], false);
    expect(read(repo, "b.txt")).toBe("b1\nb2\n");
  });

  it("merges a file whose patch no longer applies and reports the conflict", async () => {
    const three = git(repo, ["rev-parse", "HEAD"]);
    write(repo, "a.txt", "a1\na2 local\na3\n");

    const { conflicts } = await service.applyCommitChangesToWorkingTree(three, ["a.txt"], true);

    expect(conflicts).toEqual(["a.txt"]);
    expect(read(repo, "a.txt")).toContain("<<<<<<< Local");
    expect(git(repo, ["ls-files", "-u"])).toBe("");
  });
});

describe("Revert / Cherry-Pick Selected Changes never write outside the repository", () => {
  let root: string;
  let repo: string;
  let service: GitService;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-outside-")));
    repo = createRepo(root);
    service = new GitService(repo);
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("a file replaced by a symbolic link to a file outside is not merged through the link", async () => {
    const three = git(repo, ["rev-parse", "HEAD"]);
    const outside = path.join(root, "outside.txt");
    fs.writeFileSync(outside, "a1\na2 changed\na3\nmine\n");
    fs.rmSync(path.join(repo, "a.txt"));
    fs.symlinkSync(outside, path.join(repo, "a.txt"));
    await expect(service.applyCommitChangesToWorkingTree(three, ["a.txt"], true)).rejects.toThrow(/Failed to revert changes: a\.txt/);
    expect(fs.readFileSync(outside, "utf-8")).toBe("a1\na2 changed\na3\nmine\n");
  });

  it("a file under a directory linking outside is not merged either", async () => {
    fs.mkdirSync(path.join(repo, "d"));
    write(repo, "d/f.txt", "f1\nf2\nf3\n");
    git(repo, ["add", "d/f.txt"]);
    git(repo, ["commit", "-q", "-m", "add f"]);
    write(repo, "d/f.txt", "f1\nf2 changed\nf3\n");
    git(repo, ["commit", "-q", "-am", "change f"]);
    const change = git(repo, ["rev-parse", "HEAD"]);
    const elsewhere = path.join(root, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, "f.txt"), "f1\nf2 changed\nf3\nmine\n");
    fs.rmSync(path.join(repo, "d"), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(repo, "d"));
    await expect(service.applyCommitChangesToWorkingTree(change, ["d/f.txt"], true)).rejects.toThrow(/Failed to revert changes: d\/f\.txt/);
    expect(fs.readFileSync(path.join(elsewhere, "f.txt"), "utf-8")).toBe("f1\nf2 changed\nf3\nmine\n");
  });

  it("Add to .gitignore refuses a .gitignore linking outside the repository", async () => {
    const outside = path.join(root, "shared-ignore");
    fs.writeFileSync(outside, "*.log\n");
    fs.symlinkSync(outside, path.join(repo, ".gitignore"));
    await expect(service.addIgnoreEntries(".gitignore", [{ path: "b.txt", directory: false }])).rejects.toThrow(/outside the repository/);
    await expect(service.ignoreFile("b.txt")).rejects.toThrow(/outside the repository/);
    expect(fs.readFileSync(outside, "utf-8")).toBe("*.log\n");
  });
});

describe("Patch File Settings", () => {
  let root: string;
  let repo: string;
  let service: GitService;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-patch-")));
    repo = createRepo(root);
    service = new GitService(repo);
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("writes the selected files of a commit, reversed and relative to a base path", async () => {
    const three = git(repo, ["rev-parse", "HEAD"]);
    const patch = await service.createCommitPatch([three], { filePaths: ["a.txt"], reverse: true });
    expect(patch.toString()).toContain("-a2 changed");
    expect(patch.toString()).toContain("+a2");
    const above = await service.createCommitPatch([three], { basePath: root });
    expect(above.toString()).toContain("--- a/repo/a.txt");
    await expect(service.createCommitPatch([three], { basePath: os.tmpdir() + "/elsewhere" })).rejects.toThrow(/Base path/);
  });
});

describe("Git Log action helpers", () => {
  it("prettySquash drops duplicates and fixup subjects of squashed targets", async () => {
    const { prettySquashMessage } = await import("../providers/GitLogPanelProvider");
    expect(prettySquashMessage(["fixup! base", "two", "base\n\nbody", "two"])).toBe("two\n\n\nbase\n\nbody");
    expect(prettySquashMessage(["squash! base\n\nextra", "base"])).toBe("extra\n\n\nbase");
    expect(prettySquashMessage(["fixup! other", "base"])).toBe("fixup! other\n\n\nbase");
  });

  it("finds the files a Keep reset would overwrite", async () => {
    const { localChangesOverwrittenBy } = await import("../providers/GitLogPanelProvider");
    expect(localChangesOverwrittenBy("error: Entry 'a.txt' not uptodate. Cannot merge.\nfatal: Could not reset index file")).toEqual(["a.txt"]);
    expect(localChangesOverwrittenBy("error: Your local changes to the following files would be overwritten by checkout:\n\tx/y.txt\n\tz.txt\nPlease commit")).toEqual(["x/y.txt", "z.txt"]);
    expect(localChangesOverwrittenBy("fatal: bad revision")).toEqual([]);
  });

  it("suggests a numbered patch file named after the commit message", async () => {
    const { suggestPatchFile } = await import("../providers/GitLogPanelProvider");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-name-"));
    try {
      expect(suggestPatchFile(dir, "Local commit 1")).toBe(path.join(dir, "Local_commit_1.patch"));
      fs.writeFileSync(path.join(dir, "Local_commit_1.patch"), "");
      expect(suggestPatchFile(dir, "Local commit 1")).toBe(path.join(dir, "Local_commit_1_1.patch"));
      expect(suggestPatchFile(dir, "")).toBe(path.join(dir, "unnamed.patch"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
