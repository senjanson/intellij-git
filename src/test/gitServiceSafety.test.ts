import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const { execFileAsyncMock } = vi.hoisted(() => ({ execFileAsyncMock: vi.fn() }));
vi.mock("child_process", async () => {
  const { promisify } = await import("util");
  const execFile = Object.assign(vi.fn(), { [promisify.custom]: execFileAsyncMock });
  return { execFile };
});

import { GitService } from "../git/GitService";
import { resolveGitCommonDir, resolveGitDir } from "../git/GitPaths";

let tempRoot: string;
let service: GitService;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "git-safety ' test-"));
  fs.mkdirSync(path.join(tempRoot, ".git"));
  service = new GitService(tempRoot);
  execFileAsyncMock.mockReset().mockRejectedValue(new Error("Real Git is forbidden in these tests"));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function mockStatus(staged: Array<{ path: string; oldPath?: string; status: "renamed" | "added" }> = []) {
  return vi.spyOn(service, "getStatus").mockResolvedValue({
    staged: staged.map((file) => ({ ...file, staged: true })), unstaged: [],
  });
}

function diff(body: string) {
  return "diff --git a/file.txt b/file.txt\nindex abc..def 100644\n--- a/file.txt\n+++ b/file.txt\n" + body;
}

function selective(fullDiff: string, refs: string[], reverse = false): string {
  return (service as any)._buildSelectivePatch(fullDiff, refs, reverse);
}

describe("literal paths and Git result parsing", () => {
  it("disables pathspec globbing for filenames selected by the user", async () => {
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });
    await service.stageFile("[draft]*.txt");
    expect(execFileAsyncMock).toHaveBeenCalledWith("git", ["add", "--", ":(literal)[draft]*.txt"],
      expect.anything());
  });

  it("does not export literal pathspecs to hooks or Git subprocesses", async () => {
    // git stash -u cleans untracked files with the ":/" pathspec internally.
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });
    await service.git(["stash", "push", "--include-untracked"]);
    const options = execFileAsyncMock.mock.calls.at(-1)?.[2];
    expect(options.env.GIT_LITERAL_PATHSPECS).toBeUndefined();
  });

  it("reads revision contents with untranslated Git messages", async () => {
    // GitFileContentProvider matches "fatal: path ... does not exist".
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });
    await service.getFileAtRevision("HEAD", "a.txt");
    expect(execFileAsyncMock.mock.calls.at(-1)?.[2].env.LC_ALL).toBe("C");
    await service.getFileFromIndex("a.txt");
    expect(execFileAsyncMock.mock.calls.at(-1)?.[2].env.LC_ALL).toBe("C");
  });

  it("skips the untracked scan when only staged rename sources are needed", async () => {
    const git = vi.spyOn(service, "git").mockResolvedValue("");
    await service.unstageFiles(["a.txt"]);
    const statusCalls = git.mock.calls.filter(([args]) => args[0] === "status");
    expect(statusCalls).toHaveLength(1);
    expect(statusCalls[0][0]).toContain("--untracked-files=no");
    expect(git.mock.calls.some(([args]) => args[0] === "config")).toBe(false);
  });

  it("preserves tabs in renamed paths, staged copies, and both sides of partial staging", async () => {
    const rename = " new\tname\n.txt ";
    const original = "old\tname.txt";
    const git = vi.spyOn(service, "git").mockResolvedValue([
      `2 RM N... 100644 100644 100644 aaa bbb R100 ${rename}`, original,
      "2 C. N... 100644 100644 100644 aaa bbb C100 copy.txt", "source.txt",
      "? folder/one.txt", "? folder/two.txt", "",
    ].join("\0"));
    const result = await service.getStatus();
    expect(result.staged).toEqual([
      { path: rename, oldPath: original, status: "renamed", staged: true },
      { path: "copy.txt", oldPath: "source.txt", status: "copied", staged: true },
    ]);
    expect(result.unstaged[0]).toEqual({ path: rename, oldPath: original, status: "modified", staged: false });
    expect(git.mock.calls.find(([args]) => args[0] === "status")?.[0]).toContain("--untracked-files=all");
  });

  it.each(["getCommitFiles", "getCompareFiles", "compareCommits", "compareBranches", "stashShow"] as const)(
    "%s parses NUL-separated names without quoting or truncation", async (method) => {
      const git = vi.spyOn(service, "git").mockResolvedValue(
        ["M", "目录/\"a\"\t.txt ", "R100", " old\n.txt", "new\t.txt", "T", "link", ""].join("\0"),
      );
      const result = method === "getCommitFiles" ? await service.getCommitFiles("a".repeat(40))
        : method === "stashShow" ? await service.stashShow(1)
        : await service[method]("main", "feature");
      expect(result).toEqual([
        { path: "目录/\"a\"\t.txt ", oldPath: undefined, status: "modified", staged: false },
        { path: "new\t.txt", oldPath: " old\n.txt", status: "renamed", staged: false },
        { path: "link", oldPath: undefined, status: "modified", staged: false },
      ]);
      expect(git.mock.calls[0][0]).toContain("-z");
    },
  );

  it("preserves conflict names and rejects incomplete name-status records", async () => {
    vi.spyOn(service, "git").mockResolvedValueOnce(" x\n.txt \0").mockResolvedValueOnce("R100\0old\0");
    expect(await service.getConflictFiles()).toEqual([{ path: " x\n.txt ", status: "conflicted", staged: false }]);
    await expect(service.getCommitFiles("HEAD")).rejects.toThrow("Incomplete");
  });

  it("requests root and first-parent merge diffs without retrying arbitrary failures", async () => {
    const git = vi.spyOn(service, "git").mockRejectedValue(new Error("permission denied"));
    await expect(service.getCommitDiff("HEAD", "a.txt")).rejects.toThrow("permission denied");
    expect(git).toHaveBeenCalledOnce();
    expect(git.mock.calls[0][0]).toEqual(expect.arrayContaining(["diff-tree", "--root", "--diff-merges=first-parent"]));
  });
});

describe("rollback and initial repository state", () => {
  it.each(["head", "tree", "reset", "checkout"])("does not delete files when %s fails", async (failure) => {
    fs.writeFileSync(path.join(tempRoot, "file.txt"), "precious changes");
    mockStatus();
    const git = vi.spyOn(service, "git").mockImplementation(async (args) => {
      const command = args[0];
      const failCommand = { head: "rev-parse", tree: "ls-tree", reset: "reset", checkout: "checkout" }[failure];
      if (command === failCommand) throw Object.assign(new Error("permission denied"), { code: 128, stdout: "" });
      return command === "ls-tree" ? "file.txt\0" : "";
    });
    await expect(service.resetFileToHead("file.txt")).rejects.toThrow("permission denied");
    expect(fs.readFileSync(path.join(tempRoot, "file.txt"), "utf8")).toBe("precious changes");
    if (failure === "head" || failure === "tree") expect(git.mock.calls.some(([args]) => args[0] === "reset")).toBe(false);
  });

  it("removes an added file only after the reset succeeds", async () => {
    fs.writeFileSync(path.join(tempRoot, "new.txt"), "new");
    mockStatus();
    vi.spyOn(service, "git").mockResolvedValue("");
    await service.resetFileToHead("new.txt");
    expect(fs.existsSync(path.join(tempRoot, "new.txt"))).toBe(false);
  });

  it("restores both paths of a staged rename and unstages both paths", async () => {
    fs.writeFileSync(path.join(tempRoot, "new.txt"), "new");
    mockStatus([{ path: "new.txt", oldPath: "old.txt", status: "renamed" }]);
    const git = vi.spyOn(service, "git").mockImplementation(async (args) => args[0] === "ls-tree" ? "old.txt\0" : "");
    await service.resetFileToHead("new.txt");
    expect(git).toHaveBeenCalledWith(["reset", "HEAD", "--", ":(literal)new.txt", ":(literal)old.txt"]);
    expect(git).toHaveBeenCalledWith(["checkout", "--", ":(literal)old.txt"]);
    expect(fs.existsSync(path.join(tempRoot, "new.txt"))).toBe(false);
    await service.unstageFile("new.txt");
    expect(git).toHaveBeenLastCalledWith(["reset", "HEAD", "--", ":(literal)new.txt", ":(literal)old.txt"]);
  });

  it("supports unstage before the first commit without deleting working files", async () => {
    fs.writeFileSync(path.join(tempRoot, "new.txt"), "working version");
    mockStatus();
    const git = vi.spyOn(service, "git").mockImplementation(async (args) => {
      if (args[0] === "rev-parse") throw { code: 1, stdout: "" };
      return "";
    });
    await service.unstageFile("new.txt");
    expect(git).toHaveBeenLastCalledWith(["rm", "--cached", "-r", "-f", "--ignore-unmatch", "--", ":(literal)new.txt"]);
    expect(fs.readFileSync(path.join(tempRoot, "new.txt"), "utf8")).toBe("working version");
    await service.unstageAll();
    expect(git).toHaveBeenLastCalledWith(["rm", "--cached", "-r", "-f", "--ignore-unmatch", "--", "."]);
  });

  it("preserves special untracked filenames and propagates failed status discovery", async () => {
    const name = " white\nspace.txt ";
    fs.writeFileSync(path.join(tempRoot, name), "new");
    const status = mockStatus();
    const git = vi.spyOn(service, "git").mockResolvedValue("");
    await service.revertFile(name);
    expect(fs.existsSync(path.join(tempRoot, name))).toBe(false);
    expect(git).toHaveBeenCalledWith(["reset", "HEAD", "--", `:(literal)${name}`]);
    status.mockRejectedValueOnce(new Error("locked"));
    await expect(service.revertFile("other.txt")).rejects.toThrow("locked");
  });

  it("restores HEAD when a staged deletion also has an untracked file at that path", async () => {
    fs.writeFileSync(path.join(tempRoot, "tracked.txt"), "new content");
    vi.spyOn(service, "getStatus").mockResolvedValue({
      staged: [{ path: "tracked.txt", status: "deleted", staged: true }],
      unstaged: [{ path: "tracked.txt", status: "untracked", staged: false }],
    });
    const git = vi.spyOn(service, "git").mockImplementation(async (args) => args[0] === "ls-tree" ? "tracked.txt\0" : "");
    await service.revertFile("tracked.txt");
    expect(git).toHaveBeenCalledWith(["checkout", "--", ":(literal)tracked.txt"]);
    expect(fs.existsSync(path.join(tempRoot, "tracked.txt"))).toBe(true);
  });

  it.each([".", "../outside.txt", ".git/config"])("rejects unsafe destructive path %s before Git", async (filePath) => {
    const git = vi.spyOn(service, "git");
    await expect(service.resetFileToHead(filePath)).rejects.toThrow("Invalid worktree");
    expect(git).not.toHaveBeenCalled();
  });

  it("captures binary content and rename source paths in shelves and propagates failure", async () => {
    mockStatus([{ path: "new.bin", oldPath: "old.bin", status: "renamed" }]);
    const git = vi.spyOn(service, "gitBuffer").mockRejectedValue(new Error("diff failed"));
    await expect(service.getShelfPatch("new.bin")).rejects.toThrow("diff failed");
    expect(git).toHaveBeenCalledWith(["diff", "--binary", "HEAD", "--", ":(literal)new.bin", ":(literal)old.bin"]);
  });
});

describe("selective patch fidelity", () => {
  it("rejects stale line selections before applying anything", async () => {
    vi.spyOn(service, "git").mockResolvedValue("new diff");
    const apply = vi.spyOn(service as any, "_applyPatch").mockResolvedValue(undefined);
    await expect(service.stageLines("file.txt", ["0:add:2"], false, "old diff")).rejects.toThrow("file changed");
    expect(apply).not.toHaveBeenCalled();
  });

  it("keeps diff-header-like content inside the hunk", () => {
    const patch = selective(diff("@@ -1,2 +1,2 @@\n--- old text\n+++ new text\n unchanged\n"), ["0:del:1", "0:add:1"]);
    expect(patch).toContain("@@ -1,2 +1,2 @@\n--- old text\n+++ new text\n unchanged\n");
  });

  it("does not attach an omitted line's no-newline marker to the previous context", () => {
    const patch = selective(diff("@@ -1 +1,3 @@\n a\n+b\n+c\n\\ No newline at end of file\n"), ["0:add:2"]);
    expect(patch).toContain("+b\n");
    expect(patch).not.toContain("No newline");
  });

  it("keeps the no-newline marker for retained context", () => {
    const patch = selective(diff("@@ -1,2 +1 @@\n-a\n-b\n\\ No newline at end of file\n+c\n"), ["0:del:1"]);
    expect(patch).toContain(" b\n\\ No newline at end of file\n");
  });

  it("partially unstages a new file as a modification instead of deleting it", () => {
    const patch = selective("diff --git a/file.txt b/file.txt\nnew file mode 100644\nindex 000..abc\n--- /dev/null\n+++ b/file.txt\n@@ -0,0 +1,2 @@\n+one\n+two\n", ["0:add:1"], true);
    expect(patch).toContain("--- a/file.txt\n+++ b/file.txt\n");
    expect(patch).toContain("+one\n two\n");
    expect(patch).not.toContain("/dev/null");
    expect(patch).not.toContain("new file mode");
  });

  it("partially stages a deleted file while preserving unselected lines", () => {
    const patch = selective("diff --git a/file.txt b/file.txt\ndeleted file mode 100644\nindex abc..000\n--- a/file.txt\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-one\n-two\n", ["0:del:1"]);
    expect(patch).toContain("--- a/file.txt\n+++ b/file.txt\n");
    expect(patch).toContain("-one\n two\n");
    expect(patch).not.toContain("deleted file mode");
  });
});

describe("blame and repository metadata", () => {
  it("requests per-line metadata so returning to an older commit keeps its author", async () => {
    const record = (hash: string, line: number, author: string) => `${hash} ${line} ${line} 1\nauthor ${author}\nauthor-time 100\nsummary ${author} subject\n\tcontent\n`;
    const git = vi.spyOn(service, "git").mockResolvedValue(record("a".repeat(40), 1, "Alice") + record("b".repeat(40), 2, "Bob") + record("a".repeat(40), 3, "Alice"));
    expect((await service.getBlame("file.txt")).map((line) => line.authorName)).toEqual(["Alice", "Bob", "Alice"]);
    expect(git).toHaveBeenCalledWith(["blame", "--porcelain", "--encoding=UTF-8", "--", "file.txt"]);
  });

  it("annotates the editor buffer through stdin and a past revision by name", async () => {
    const input = vi.spyOn(service as any, "_gitWithInput").mockResolvedValue("");
    const git = vi.spyOn(service, "git").mockResolvedValue("");
    await service.getBlame("file.txt", { contents: "edited\n" });
    expect(input).toHaveBeenCalledWith(
      ["blame", "--porcelain", "--encoding=UTF-8", "--contents", "-", "--", "file.txt"],
      "edited\n",
    );
    await service.getBlame("file.txt", { revision: "abc1234" });
    expect(git).toHaveBeenCalledWith(["blame", "--porcelain", "--encoding=UTF-8", "abc1234", "--", "file.txt"]);
  });

  it("preserves trailing spaces in linked Git and common-directory paths", () => {
    const linked = path.join(tempRoot, "linked");
    const actual = path.join(tempRoot, "git dir ");
    const common = path.join(tempRoot, "common dir ");
    fs.mkdirSync(linked);
    fs.mkdirSync(actual);
    fs.mkdirSync(common);
    fs.writeFileSync(path.join(linked, ".git"), "gitdir: ../git dir \n");
    fs.writeFileSync(path.join(actual, "commondir"), "../common dir \n");
    expect(resolveGitDir(linked)).toBe(actual);
    expect(resolveGitCommonDir(linked)).toBe(common);
  });

  it("quotes the interactive editor path and removes helper files on failure", async () => {
    // D22-A I3: the entries are checked against `git rev-list` first (the commits are still those).
    const git = vi.spyOn(service, "git").mockImplementation(async (args: string[]) =>
      args[0] === "rev-list" ? `${"a".repeat(40)}\n` : Promise.reject(new Error("rebase failed")));
    await expect(service.executeInteractiveRebase("HEAD~2", [{ action: "pick", hash: "a".repeat(40) }])).rejects.toThrow("rebase failed");
    const rebase = git.mock.calls.find((call) => call[0][0] === "rebase")!;
    expect(rebase[2]?.GIT_SEQUENCE_EDITOR).toMatch(/^\. '/);
    expect(rebase[2]?.GIT_SEQUENCE_EDITOR).toContain("'\\''");
    expect(fs.readdirSync(path.join(tempRoot, ".git"))).toEqual([]);
  });
});

describe("stash identity and sequencing", () => {
  const stash = (hash: string, index: number) => ({ hash, index, ref: `stash@{${index}}`, message: hash, date: "" });

  // D20: a stash known by its commit is dropped as stash@{n} looked up again right before the
  // drop, and the "Dropped … (<hash>)" output is checked (savedStash.dropStash).
  const listed = (hash: string, index: number) => `stash@{${index}}\x1f${hash}\x1fOn main: ${hash}\n`;
  it("re-resolves changed indexes by hash and refuses a disappeared selection", async () => {
    vi.spyOn(service, "stashList").mockResolvedValue([stash("aaaaaaa1", 2)]);
    const git = vi.spyOn(service, "git").mockImplementation(async (args: string[]) =>
      args[1] === "list" ? listed("aaaaaaa1", 2) : args[1] === "drop" ? "Dropped stash@{2} (aaaaaaa1)\n" : "");
    await service.stashDrop(0, "aaaaaaa1");
    expect(git).toHaveBeenCalledWith(["stash", "drop", "stash@{2}"], undefined, { LC_ALL: "C" });
    git.mockClear();
    await expect(service.stashPop(0, "gone")).rejects.toThrow("no longer exists");
    expect(git).not.toHaveBeenCalled();
    await service.stashApply(0, "aaaaaaa1");
    expect(git).toHaveBeenLastCalledWith(["stash", "apply", "aaaaaaa1"]);
  });

  it("serializes lookup and mutation across service instances and resumes after failure", async () => {
    const other = new GitService(tempRoot);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(service, "stashList").mockResolvedValue([stash("first", 0)]);
    vi.spyOn(service, "git").mockImplementation(async () => { await pending; throw new Error("conflict"); });
    const nextList = vi.spyOn(other, "stashList").mockResolvedValue([stash("bbbbbbb2", 0)]);
    const nextGit = vi.spyOn(other, "git").mockImplementation(async (args: string[]) =>
      args[1] === "list" ? listed("bbbbbbb2", 0) : args[1] === "drop" ? "Dropped stash@{0} (bbbbbbb2)\n" : "");
    const first = service.stashPop(0, "first");
    const rejected = expect(first).rejects.toThrow("conflict");
    const second = other.stashDrop(1, "bbbbbbb2");
    await Promise.resolve();
    await Promise.resolve();
    expect(nextList).not.toHaveBeenCalled();
    release();
    await rejected;
    await second;
    expect(nextGit).toHaveBeenCalledWith(["stash", "drop", "stash@{0}"], undefined, { LC_ALL: "C" });
  });
});

describe("single-file ignore and browser links", () => {
  it("escapes literal ignore filenames and anchors the entry at repository root", async () => {
    await service.ignoreFile("[draft]*.txt ");
    expect(fs.readFileSync(path.join(tempRoot, ".gitignore"), "utf8")).toBe("/\\[draft\\]\\*.txt\\ \n");
    await service.ignoreFile("!important.txt");
    expect(fs.readFileSync(path.join(tempRoot, ".gitignore"), "utf8")).toContain("/\\!important.txt\n");
  });

  it("rejects newline ignore rules without changing existing rules", async () => {
    fs.writeFileSync(path.join(tempRoot, ".gitignore"), "/keep\n");
    await expect(service.ignoreFile("bad\nname")).rejects.toThrow("line breaks");
    expect(fs.readFileSync(path.join(tempRoot, ".gitignore"), "utf8")).toBe("/keep\n");
  });

  it("does not overwrite a recreated source when rolling back a rename", async () => {
    fs.writeFileSync(path.join(tempRoot, "old.txt"), "new independent work");
    mockStatus([{ path: "new.txt", oldPath: "old.txt", status: "renamed" }]);
    const git = vi.spyOn(service, "git");
    await expect(service.resetFileToHead("new.txt")).rejects.toThrow("already exists");
    expect(git).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(tempRoot, "old.txt"), "utf8")).toBe("new independent work");
  });

  it.each([
    ["git@github.com:owner/repo.git", "https://github.com/owner/repo/blob/feature%2Ftopic/dir/a%23b%3F.txt#L2-L4"],
    ["ssh://git@gitlab.example.com:2222/owner/repo.git", "https://gitlab.example.com/owner/repo/-/blob/feature%2Ftopic/dir/a%23b%3F.txt#L2-4"],
    ["https://user:secret@github.com/owner/repo.git", "https://github.com/owner/repo/blob/feature%2Ftopic/dir/a%23b%3F.txt#L2-L4"],
  ])("constructs safe browser links for %s", async (remote, expected) => {
    vi.spyOn(service, "getRemoteUrls").mockResolvedValue([{ name: "origin", fetchUrl: remote, pushUrl: remote }]);
    vi.spyOn(service, "getCurrentBranch").mockResolvedValue("feature/topic");
    expect(await service.getWebUrl("dir/a#b?.txt", undefined, 2, 4)).toBe(expected);
  });

  it("does not open local Git remotes as browser URLs", async () => {
    vi.spyOn(service, "getRemoteUrls").mockResolvedValue([{ name: "origin", fetchUrl: "/local/repo.git", pushUrl: "" }]);
    expect(await service.getWebUrl()).toBeNull();
  });

  it("links detached HEAD files to the displayed commit", async () => {
    vi.spyOn(service, "getRemoteUrls").mockResolvedValue([{ name: "origin", fetchUrl: "https://github.com/o/r.git", pushUrl: "" }]);
    vi.spyOn(service, "getCurrentBranch").mockResolvedValue("HEAD");
    vi.spyOn(service, "git").mockResolvedValue("a".repeat(40) + "\n");
    expect(await service.getWebUrl("file.txt")).toBe(`https://github.com/o/r/blob/${"a".repeat(40)}/file.txt`);
  });
});

describe("rollback filesystem boundaries", () => {
  it("does not follow a directory symlink installed while Git was awaiting", async () => {
    const directory = path.join(tempRoot, "selected");
    const outside = path.join(tempRoot, "outside");
    fs.mkdirSync(directory);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "file.txt"), "keep");
    mockStatus();
    vi.spyOn(service, "git").mockImplementation(async (args) => {
      if (args[0] === "reset") {
        fs.rmdirSync(directory);
        fs.symlinkSync(outside, directory);
      }
      return "";
    });
    await expect(service.resetFileToHead("selected/file.txt")).rejects.toThrow("symbolic link");
    expect(fs.readFileSync(path.join(outside, "file.txt"), "utf8")).toBe("keep");
  });

  it("removes a newly added dangling symlink itself", async () => {
    const link = path.join(tempRoot, "dangling");
    fs.symlinkSync("nonexistent-target", link);
    mockStatus();
    vi.spyOn(service, "git").mockResolvedValue("");
    await service.resetFileToHead("dangling");
    expect(() => fs.lstatSync(link)).toThrow();
  });

  it("leaves /dev/null-looking contents inside hunks untouched", () => {
    const patch = selective(diff("@@ -1 +1 @@\n--- /dev/null\n+++ /dev/null\n"), ["0:del:1", "0:add:1"]);
    expect(patch).toBe(diff("@@ -1,1 +1,1 @@\n--- /dev/null\n+++ /dev/null\n"));
  });
});
