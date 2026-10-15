import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { GitService } from "../git/GitService";

// Real Git in a throwaway repository, isolated from the user's configuration.
let repo: string;
let service: GitService;

beforeAll(() => {
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  });
});

beforeEach(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "git-review-fixes-")));
  git("init", "-q", "-b", "main");
  service = new GitService(repo);
});

afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
}

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), content);
}

function read(file: string): string | undefined {
  const absolute = path.join(repo, file);
  return fs.existsSync(absolute) ? fs.readFileSync(absolute, "utf8") : undefined;
}

function commit(message: string, files: Record<string, string>): string {
  for (const [file, content] of Object.entries(files)) write(file, content);
  git("add", "-A");
  git("commit", "-q", "-m", message);
  return git("rev-parse", "HEAD");
}

function gitVersionAtLeast(major: number, minor: number): boolean {
  const [, a, b] = git("--version").match(/(\d+)\.(\d+)/) ?? [];
  return Number(a) > major || (Number(a) === major && Number(b) >= minor);
}

describe("Get from Branch (GitLocalCommitCompareInfo.copyChangesFromBranch)", () => {
  beforeEach(() => {
    commit("base", { "a.txt": "a\n", "[a].txt": "bracket\n", "old.ts": "old\n" });
    git("checkout", "-q", "-b", "other");
    commit("other", { "[a].txt": "bracket from other\n" });
    git("checkout", "-q", "main");
    commit("main", { "a.txt": "a from main\n" });
    git("mv", "old.ts", "new.ts");
    commit("rename and add", { "added.txt": "added\n" });
  });

  it("takes only the selected file, even when its name is a glob", async () => {
    await service.getFilesFromBranch("other", [{ currentPath: "[a].txt", branchPath: "[a].txt" }]);
    expect(read("[a].txt")).toBe("bracket from other\n");
    expect(read("a.txt")).toBe("a from main\n");
    expect(git("status", "--porcelain")).toBe("M  [a].txt");
  });

  it("brings back a renamed file under its branch path and removes a file the branch lacks", async () => {
    const files = await service.compareWithWorkingTree("other");
    const renamed = files.find((file) => file.path === "new.ts");
    expect(renamed).toMatchObject({ status: "renamed", oldPath: "old.ts" });
    await service.getFilesFromBranch("other", [
      { currentPath: "new.ts", branchPath: "old.ts" },
      { currentPath: "added.txt" },
    ]);
    expect(read("old.ts")).toBe("old\n");
    expect(read("new.ts")).toBeUndefined();
    expect(read("added.txt")).toBeUndefined();
  });
});

describe("non-ASCII paths (core.quotePath=false, as IntelliJ's GitHandler)", () => {
  it("reads blame and history paths as they are", async () => {
    commit("中文", { "目录/中文.txt": "一\n" });
    const blame = await service.getBlame(path.join(repo, "目录/中文.txt"));
    expect(blame[0].filename).toBe("目录/中文.txt");
    const revisions = await service.getFileRevisions("目录/中文.txt");
    expect(revisions.map((revision) => revision.path)).toEqual(["目录/中文.txt"]);
  });
});

describe("file history across a rename", () => {
  it("keeps the path of each revision and gets an old revision into the current file", async () => {
    const first = commit("create", { "old.ts": "version 1\n" });
    git("mv", "old.ts", "new.ts");
    commit("rename", {});
    commit("edit", { "new.ts": "version 2\n" });
    const { commits } = await service.getFileLog("new.ts");
    expect(commits.map((c) => [c.subject, c.historyPath])).toEqual([
      ["edit", "new.ts"],
      ["rename", "new.ts"],
      ["create", "old.ts"],
    ]);
    await service.getFileFromRevision(first, "old.ts", "new.ts");
    expect(read("new.ts")).toBe("version 1\n");
    expect(read("old.ts")).toBeUndefined();
  });
});

describe("Interactive rebase from the Rebase dialog", () => {
  let featureFirst: string;

  beforeEach(() => {
    commit("base", { "base.txt": "base\n" });
    git("checkout", "-q", "-b", "feature");
    featureFirst = commit("F", { "f.txt": "f\n" });
    git("branch", "mid");
    git("checkout", "-q", "main");
    commit("U", { "u.txt": "u\n" });
    git("checkout", "-q", "feature");
    git("merge", "-q", "--no-edit", "main");
    commit("G", { "g.txt": "g\n" });
    git("checkout", "-q", "main");
    commit("U2", { "u2.txt": "u2\n" });
    git("checkout", "-q", "feature");
  });

  it("lists upstream..HEAD only, not the upstream commits merged into the branch", async () => {
    const { onto, entries } = await service.getInteractiveRebaseEntries(featureFirst, { upstream: "main" });
    expect(entries.map((entry) => entry.subject)).toEqual(["F", "G"]);
    expect(onto).toBe(git("rev-parse", "main"));
  });

  it("keeps Update refs: other branches on rebased commits move with them", async () => {
    if (!gitVersionAtLeast(2, 38)) return;
    const { onto, entries } = await service.getInteractiveRebaseEntries(featureFirst, { upstream: "main" });
    await service.executeInteractiveRebase(onto, entries, undefined, true);
    expect(git("log", "--format=%s", "-3")).toBe("G\nF\nU2");
    expect(git("log", "--format=%s", "-1", "mid")).toBe("F");
    expect(git("rev-parse", "mid")).toBe(git("rev-parse", "HEAD~1"));
  });

  it("applies --autosquash ordering when the dialog option is set", async () => {
    commit("fixup! F", { "f.txt": "f2\n" });
    const plain = await service.getInteractiveRebaseEntries(featureFirst, { upstream: "main", autosquash: false });
    expect(plain.entries.map((entry) => `${entry.action} ${entry.subject}`)).toEqual(["pick F", "pick G", "pick fixup! F"]);
    const squashed = await service.getInteractiveRebaseEntries(featureFirst, { upstream: "main", autosquash: true });
    expect(squashed.entries.map((entry) => `${entry.action} ${entry.subject}`)).toEqual(["pick F", "fixup fixup! F", "pick G"]);
  });
});

describe("Get keeps the working tree safe", () => {
  it("keeps the file when the revision cannot be read, deletes it only when the revision lacks it", async () => {
    commit("create", { "old.ts": "v1\n", "other.txt": "o\n" });
    git("mv", "old.ts", "new.ts");
    const renamed = commit("rename", {});
    await expect(service.getFileFromRevision("0".repeat(40), "old.ts", "new.ts")).rejects.toThrow();
    await expect(service.extractChangesFromCommit("0".repeat(40), ["new.ts"])).rejects.toThrow();
    expect(read("new.ts")).toBe("v1\n");
    await service.getFileFromRevision(renamed, "missing.ts", "new.ts");
    expect(read("new.ts")).toBeUndefined();
  });

  it("replaces a symbolic link instead of writing through it, and restores a link as a link", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "git-review-outside-"));
    try {
      fs.writeFileSync(path.join(outside, "victim.txt"), "keep\n");
      const first = commit("create", { "old.ts": "v1\n" });
      git("mv", "old.ts", "new.ts");
      commit("rename", {});
      fs.rmSync(path.join(repo, "new.ts"));
      fs.symlinkSync(path.join(outside, "victim.txt"), path.join(repo, "new.ts"));
      await service.getFileFromRevision(first, "old.ts", "new.ts");
      expect(fs.readFileSync(path.join(outside, "victim.txt"), "utf8")).toBe("keep\n");
      expect(fs.lstatSync(path.join(repo, "new.ts")).isSymbolicLink()).toBe(false);
      expect(read("new.ts")).toBe("v1\n");

      fs.symlinkSync("target.txt", path.join(repo, "link-old"));
      const linked = commit("link", {});
      git("mv", "link-old", "link-new");
      commit("rename link", {});
      fs.rmSync(path.join(repo, "link-new"));
      await service.getFileFromRevision(linked, "link-old", "link-new");
      expect(fs.readlinkSync(path.join(repo, "link-new"))).toBe("target.txt");

      fs.symlinkSync(outside, path.join(repo, "escape"));
      await expect(service.getFileFromRevision(first, "old.ts", "escape/victim.txt")).rejects.toThrow(/outside the repository/);
      expect(fs.readFileSync(path.join(outside, "victim.txt"), "utf8")).toBe("keep\n");
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("Get from Branch changes nothing when a branch path is missing", async () => {
    commit("base", { "keep.txt": "k\n" });
    git("checkout", "-q", "-b", "other");
    git("checkout", "-q", "main");
    write("keep.txt", "staged\n");
    git("add", "keep.txt");
    await expect(service.getFilesFromBranch("other", [{ currentPath: "keep.txt", branchPath: "gone.txt" }])).rejects.toThrow(/does not exist/);
    expect(read("keep.txt")).toBe("staged\n");
    expect(git("status", "--porcelain")).toBe("M  keep.txt");
  });
});

describe("history paths", () => {
  it("block history carries each revision's path across a rename", async () => {
    commit("create", { "old.ts": "1\n2\n3\n" });
    git("mv", "old.ts", "new.ts");
    commit("rename", {});
    commit("edit", { "new.ts": "1\nchanged\n3\n" });
    const { commits } = await service.getBlockHistory("new.ts", 1, 3);
    expect(commits.map((c) => [c.subject, c.historyPath])).toEqual([["edit", "new.ts"], ["create", "old.ts"]]);
  });

  it("reads names with tabs, quotes and trailing spaces exactly", async () => {
    const name = 'a\tb "q" ';
    commit("odd", { [name]: "x\n" });
    const blame = await service.getBlame(path.join(repo, name));
    expect(blame[0].filename).toBe(name);
    const revisions = await service.getFileRevisions(name);
    expect(revisions.map((revision) => revision.path)).toEqual([name]);
    const { commits } = await service.getFileLog(name);
    expect(commits[0].historyPath).toBe(name);
  });
});

describe("Update refs with edited entries", () => {
  it("moves a branch at a dropped commit to the commit before it", async () => {
    if (!gitVersionAtLeast(2, 38)) return;
    const base = commit("base", { "base.txt": "b\n" });
    git("checkout", "-q", "-b", "feature");
    const f = commit("F", { "f.txt": "f\n" });
    git("branch", "mid");
    commit("G", { "g.txt": "g\n" });
    const { onto, entries } = await service.getInteractiveRebaseEntries(f, { upstream: "main" });
    entries[0].action = "drop";
    await service.executeInteractiveRebase(onto, entries, undefined, true);
    expect(git("log", "--format=%s", "-2")).toBe("G\nbase");
    expect(git("rev-parse", "mid")).toBe(base);
  });
});

describe("Get writes atomically", () => {
  it("keeps the current file when writing the restored content fails", async () => {
    const first = commit("create", { "old.ts": "v1\n" });
    git("mv", "old.ts", "new.ts");
    commit("rename", {});
    write("new.ts", "local\n");
    const failure = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    const spy = vi.spyOn(fs.promises, "writeFile").mockRejectedValueOnce(failure);
    try {
      await expect(service.getFileFromRevision(first, "old.ts", "new.ts")).rejects.toThrow(/ENOSPC/);
    } finally {
      spy.mockRestore();
    }
    expect(read("new.ts")).toBe("local\n");
    expect(fs.readdirSync(repo).filter((name) => name.includes("intellij-git"))).toEqual([]);
  });
});

describe("block history older than a scan window", () => {
  it("knows the path of every returned commit", async () => {
    // fast-import: old.ts created, renamed, then 5001 edits outside the block.
    const lines = ["commit refs/heads/main", "committer T <t@e> 1 +0000", "data 6", "create", "M 644 inline old.ts", "data 8", "1\n2\n3\n0\n"];
    lines.push("commit refs/heads/main", "committer T <t@e> 2 +0000", "data 6", "rename", "D old.ts", "M 644 inline new.ts", "data 8", "1\n2\n3\n0\n");
    for (let i = 1; i <= 5001; i++) {
      const body = `1\n2\n3\n${i}\n`;
      lines.push("commit refs/heads/main", `committer T <t@e> ${i + 2} +0000`, `data ${String(i).length + 5}`, `edit ${i}`,
        "M 644 inline new.ts", `data ${Buffer.byteLength(body)}`, body);
    }
    execFileSync("git", ["fast-import", "--quiet"], { cwd: repo, input: lines.join("\n") + "\n" });
    git("checkout", "-q", "-f", "main");
    const { commits } = await service.getBlockHistory("new.ts", 1, 3);
    const create = commits.find((c) => c.subject === "create");
    expect(create?.historyPath).toBe("old.ts");
    expect(commits.every((c) => c.historyPath !== undefined)).toBe(true);
  }, 60000);
});
