import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { GitService } from "../git/GitService";

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    env: { ...process.env, GIT_EDITOR: ":", GIT_SEQUENCE_EDITOR: ":" },
  }).trim();
}

function write(root: string, file: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content, "utf-8");
}

function commitFile(root: string, file: string, content: string, message: string): string {
  write(root, file, content);
  runGit(root, ["add", "--", file]);
  runGit(root, ["commit", "-q", "-m", message]);
  return runGit(root, ["rev-parse", "HEAD"]);
}

describe("GitService history editing safety", () => {
  let testRoot: string;
  let repoRoot: string;
  let service: GitService;

  beforeEach(() => {
    testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-history-")));
    repoRoot = path.join(testRoot, "repo");
    fs.mkdirSync(repoRoot);
    runGit(repoRoot, ["init", "-q", "-b", "main"]);
    runGit(repoRoot, ["config", "user.name", "Test User"]);
    runGit(repoRoot, ["config", "user.email", "test@example.com"]);
    runGit(repoRoot, ["config", "commit.gpgsign", "false"]);
    service = new GitService(repoRoot);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(testRoot, { recursive: true, force: true });
  });

  describe("checkHeadLinearHistory", () => {
    function createMergeHistory() {
      const root = commitFile(repoRoot, "a.txt", "base\n", "base");
      runGit(repoRoot, ["checkout", "-q", "-b", "side"]);
      commitFile(repoRoot, "side.txt", "side\n", "side");
      runGit(repoRoot, ["checkout", "-q", "main"]);
      const beforeMerge = commitFile(repoRoot, "main.txt", "main\n", "main work");
      runGit(repoRoot, ["merge", "-q", "--no-ff", "--no-commit", "side"]);
      // Content that only exists in the merge commit itself.
      write(repoRoot, "merge-only.txt", "resolution\n");
      runGit(repoRoot, ["add", "merge-only.txt"]);
      runGit(repoRoot, ["commit", "-q", "-m", "merge side"]);
      const merge = runGit(repoRoot, ["rev-parse", "HEAD"]);
      const top = commitFile(repoRoot, "top.txt", "top\n", "top");
      return { root, beforeMerge, merge, top };
    }

    it("accepts commits on a merge-free path from HEAD", async () => {
      const { top } = createMergeHistory();
      expect(await service.checkHeadLinearHistory([top])).toBeUndefined();
    });

    it("refuses a selection whose range crosses a merge, like IntelliJ", async () => {
      const { beforeMerge, merge, top } = createMergeHistory();
      expect(await service.checkHeadLinearHistory([beforeMerge, top])).toBe(
        `Commit ${merge} has 2 parents`,
      );
    });

    it("refuses the root commit and commits outside HEAD", async () => {
      const root = commitFile(repoRoot, "a.txt", "base\n", "base");
      const second = commitFile(repoRoot, "b.txt", "b\n", "second");
      expect(await service.checkHeadLinearHistory([root, second])).toBe(`Commit ${root} has 0 parents`);

      runGit(repoRoot, ["checkout", "-q", "-b", "other", root]);
      const other = commitFile(repoRoot, "c.txt", "c\n", "other");
      runGit(repoRoot, ["checkout", "-q", "main"]);
      expect(await service.checkHeadLinearHistory([other])).toBe(
        `Commit ${other} is not in the current branch`,
      );
    });
  });

  describe("Get from Revision", () => {
    it("writes the revision into the working tree and keeps the staged version", async () => {
      const v1 = commitFile(repoRoot, "f.txt", "v1\n", "v1");
      commitFile(repoRoot, "f.txt", "v2\n", "v2");
      write(repoRoot, "f.txt", "staged\n");
      runGit(repoRoot, ["add", "f.txt"]);
      write(repoRoot, "f.txt", "work\n");

      await service.extractChangesFromCommit(v1, ["f.txt"]);

      expect(fs.readFileSync(path.join(repoRoot, "f.txt"), "utf-8")).toBe("v1\n");
      expect(runGit(repoRoot, ["show", ":f.txt"])).toBe("staged");
    });

    it("deletes a file the revision does not have", async () => {
      const before = commitFile(repoRoot, "a.txt", "a\n", "a");
      commitFile(repoRoot, "added.txt", "later\n", "add file");

      await service.extractChangesFromCommit(before, ["added.txt"]);

      expect(fs.existsSync(path.join(repoRoot, "added.txt"))).toBe(false);
    });

    it("reports which files have local changes", async () => {
      commitFile(repoRoot, "clean.txt", "clean\n", "clean");
      commitFile(repoRoot, "dir/changed name.txt", "x\n", "changed");
      write(repoRoot, "dir/changed name.txt", "y\n");
      write(repoRoot, "new.txt", "new\n");

      expect(
        await service.getLocallyModifiedPaths(["clean.txt", "dir/changed name.txt", "new.txt"]),
      ).toEqual(["dir/changed name.txt", "new.txt"]);
    });
  });

  describe("autosquash amend!", () => {
    it("keeps the amend! message as git's fixup -C does", async () => {
      commitFile(repoRoot, "a.txt", "base\n", "base");
      const target = commitFile(repoRoot, "t.txt", "1\n", "target");
      commitFile(repoRoot, "other.txt", "o\n", "other");
      write(repoRoot, "t.txt", "2\n");
      runGit(repoRoot, ["add", "t.txt"]);
      runGit(repoRoot, ["commit", "-q", "-m", "amend! target", "-m", "target reworded"]);
      runGit(repoRoot, ["config", "rebase.autoSquash", "true"]);

      const { onto, entries } = await service.getInteractiveRebaseEntries(target);
      expect(entries.map((entry) => [entry.subject, entry.action, !!entry.overrideMessage])).toEqual([
        ["target", "pick", false],
        ["amend! target", "fixup", true],
        ["other", "pick", false],
      ]);

      await service.executeInteractiveRebase(onto, entries);

      expect(runGit(repoRoot, ["log", "--format=%s", "-n", "3"]).split("\n")).toEqual([
        "other",
        "target reworded",
        "base",
      ]);
    });
  });

  describe("conflict identity", () => {
    function createConflict(attributes?: string) {
      if (attributes) commitFile(repoRoot, ".gitattributes", attributes, "attributes");
      commitFile(repoRoot, "f.txt", "base\n", "base");
      runGit(repoRoot, ["checkout", "-q", "-b", "theirs"]);
      commitFile(repoRoot, "f.txt", "theirs\n", "theirs");
      runGit(repoRoot, ["checkout", "-q", "main"]);
      commitFile(repoRoot, "f.txt", "ours\n", "ours");
      try {
        runGit(repoRoot, ["merge", "-q", "theirs"]);
      } catch {
        // Expected conflict.
      }
    }

    it("reads the conflict-marker-size attribute", async () => {
      createConflict("f.txt conflict-marker-size=32\n");
      expect(await service.getConflictMarkerSize("f.txt")).toBe(32);
      expect(fs.readFileSync(path.join(repoRoot, "f.txt"), "utf-8")).toContain(`${"<".repeat(32)} HEAD`);
      expect(await service.getConflictMarkerSize("other.txt")).toBe(7);
    });

    it("identifies a conflict by its unmerged entries", async () => {
      createConflict();
      const conflict = await service.getUnmergedEntries("f.txt");
      expect(conflict.split("\n")).toHaveLength(3);
      runGit(repoRoot, ["merge", "--abort"]);
      expect(await service.getUnmergedEntries("f.txt")).toBe("");
    });
  });

  describe("pull and push configuration", () => {
    function configValues(values: Record<string, string>) {
      vi.spyOn(service, "gitAllowNonZero").mockImplementation(async (args: string[]) =>
        args[0] === "config" ? values[args[2]] ?? "" : "");
      vi.spyOn(service, "getCurrentBranch").mockResolvedValue("feature");
      return vi.spyOn(service, "git").mockResolvedValue("");
    }

    it("lets branch.<name>.rebase decide the default pull", async () => {
      const git = configValues({ "branch.feature.rebase": "true" });
      await service.pull();
      expect(git).toHaveBeenCalledWith(["pull"]);
    });

    it("lets pull.ff decide the default pull", async () => {
      const git = configValues({ "pull.ff": "only" });
      await service.pull();
      expect(git).toHaveBeenCalledWith(["pull"]);
    });

    it("names the merge strategy when nothing is configured", async () => {
      const git = configValues({});
      await service.pull();
      expect(git).toHaveBeenCalledWith(["pull", "--no-rebase"]);
    });

    it("prefers branch.<name>.pushRemote over remote.pushDefault", async () => {
      runGit(repoRoot, ["config", "remote.pushDefault", "fork"]);
      expect(await service.getConfiguredPushRemote("main")).toBe("fork");
      runGit(repoRoot, ["config", "branch.main.pushRemote", "origin"]);
      expect(await service.getConfiguredPushRemote("main")).toBe("origin");
    });
  });

  describe("push preview and amend targets", () => {
    function withRemote() {
      const remote = path.join(testRoot, "remote.git");
      runGit(testRoot, ["init", "-q", "--bare", "-b", "main", remote]);
      runGit(repoRoot, ["remote", "add", "origin", remote]);
      commitFile(repoRoot, "a.txt", "a\n", "pushed 1");
      commitFile(repoRoot, "b.txt", "b\n", "pushed 2");
      runGit(repoRoot, ["push", "-q", "-u", "origin", "main"]);
    }

    it("lists only the commits no remote branch has for a new branch", async () => {
      withRemote();
      runGit(repoRoot, ["checkout", "-q", "--no-track", "-b", "feature/new", "origin/main"]);
      commitFile(repoRoot, "n.txt", "n\n", "new branch work");

      const commits = await service.getAheadCommits("origin", "feature/new");

      expect(commits.map((commit) => commit.subject)).toEqual(["new branch work"]);
    });

    it("offers unpublished commits below HEAD up to the first merge", async () => {
      withRemote();
      runGit(repoRoot, ["checkout", "-q", "-b", "side"]);
      commitFile(repoRoot, "s.txt", "s\n", "side");
      runGit(repoRoot, ["checkout", "-q", "main"]);
      commitFile(repoRoot, "m.txt", "m\n", "before merge");
      runGit(repoRoot, ["merge", "-q", "--no-ff", "-m", "merge side", "side"]);
      commitFile(repoRoot, "c1.txt", "1\n", "after merge 1");
      commitFile(repoRoot, "c2.txt", "2\n", "after merge 2");

      const targets = await service.getAmendSpecificTargets(["main"]);
      expect(targets.map((commit) => commit.subject)).toEqual(["after merge 1"]);

      // Without a merge, commits pushed to a protected branch are excluded.
      runGit(repoRoot, ["checkout", "-q", "-b", "linear", "origin/main"]);
      commitFile(repoRoot, "l1.txt", "1\n", "local 1");
      commitFile(repoRoot, "l2.txt", "2\n", "local 2");
      expect((await service.getAmendSpecificTargets(["main"])).map((commit) => commit.subject)).toEqual(["local 1"]);
      expect((await service.getAmendSpecificTargets([])).map((commit) => commit.subject)).toEqual([
        "local 1", "pushed 2", "pushed 1",
      ]);
    });
  });

  it("reports the commit added to a text search because of its hash", async () => {
    commitFile(repoRoot, "a.txt", "a\n", "base");
    const target = commitFile(repoRoot, "x.txt", "x\n", "unrelated subject");
    const short = target.substring(0, 10);
    commitFile(repoRoot, "b.txt", "b\n", `mentions ${short} once`);
    commitFile(repoRoot, "c.txt", "c\n", `mentions ${short} twice`);

    const first = await service.getLog({ text: short, maxCount: 1 });
    expect(first.hashMatch).toBe(target);
    expect(first.commits.map((commit) => commit.hash)).toContain(target);

    const second = await service.getLog({ text: short, maxCount: 1, skip: 1 });
    expect(second.hashMatch).toBeUndefined();
    expect(second.commits.map((commit) => commit.subject)).toEqual([`mentions ${short} once`]);
  });
});
