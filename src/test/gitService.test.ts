import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { GitService } from "../git/GitService";

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
}

function createRepo(tempRoot: string): string {
  const dir = path.join(tempRoot, "repo with ' shell $ chars");
  fs.mkdirSync(dir, { recursive: true });
  runGit(dir, ["init"]);
  runGit(dir, ["config", "user.name", "Test User"]);
  runGit(dir, ["config", "user.email", "test@example.com"]);
  fs.writeFileSync(path.join(dir, "tracked.txt"), "base\n", "utf-8");
  runGit(dir, ["add", "tracked.txt"]);
  runGit(dir, ["commit", "-m", "init"]);
  return dir;
}

function gitEditorArtifacts(repoRoot: string): string[] {
  return fs
    .readdirSync(path.join(repoRoot, ".git"))
    .filter((name) => /^intellij-git-(?:sequence|message|reword|amend)-/.test(name));
}

describe("GitService", () => {
  let testRoot: string;
  let repoRoot: string;
  let service: GitService;

  beforeEach(() => {
    testRoot = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-service-")),
    );
    repoRoot = createRepo(testRoot);
    service = new GitService(repoRoot);
  });

  afterEach(() => {
    if (testRoot) {
      fs.rmSync(testRoot, { recursive: true, force: true });
    }
  });

  it("resetFileToHead restores tracked file content from HEAD", async () => {
    fs.writeFileSync(path.join(repoRoot, "tracked.txt"), "changed\n", "utf-8");
    runGit(repoRoot, ["add", "tracked.txt"]);

    await service.resetFileToHead("tracked.txt");

    expect(fs.readFileSync(path.join(repoRoot, "tracked.txt"), "utf-8")).toBe(
      "base\n",
    );
    expect(runGit(repoRoot, ["status", "--porcelain"])).toBe("");
  });

  it("resetFileToHead removes newly added staged file", async () => {
    const addedFile = path.join(repoRoot, "added.txt");
    fs.writeFileSync(addedFile, "new file\n", "utf-8");
    runGit(repoRoot, ["add", "added.txt"]);

    await service.resetFileToHead("added.txt");

    expect(fs.existsSync(addedFile)).toBe(false);
    expect(runGit(repoRoot, ["status", "--porcelain"])).toBe("");
  });

  it("revertFile removes newly added staged file", async () => {
    const addedFile = path.join(repoRoot, "revert-me.txt");
    fs.writeFileSync(addedFile, "temp\n", "utf-8");
    runGit(repoRoot, ["add", "revert-me.txt"]);

    await service.revertFile("revert-me.txt");

    expect(fs.existsSync(addedFile)).toBe(false);
    expect(runGit(repoRoot, ["status", "--porcelain"])).toBe("");
  });

  it("Git Console 会记录失败命令及错误输出", async () => {
    await expect(
      service.git(["definitely-not-a-real-git-subcommand"]),
    ).rejects.toBeDefined();

    const entries = service.getConsoleLog();
    expect(entries).toHaveLength(1);
    expect(entries[0].command).toBe(
      "git definitely-not-a-real-git-subcommand",
    );
    expect(entries[0].isError).toBe(true);
    expect(entries[0].output).toMatch(/not a git command|unknown subcommand/i);
  });

  it("Git Console converts structured log separators into readable whitespace", async () => {
    const stdout = await service.git([
      "log",
      "-1",
      "--format=%H%x1f%s%x1e",
    ]);

    expect(stdout).toContain("\x1f");
    expect(stdout).toContain("\x1e");
    const entry = service.getConsoleLog()[0];
    expect(entry.output).not.toMatch(/[\x1e\x1f]/);
    expect(entry.output).toMatch(/\tinit\n/);
  });

  it("getAheadCommits falls back to local branch history when remote ref is missing", async () => {
    runGit(repoRoot, ["checkout", "-b", "feature/test"]);
    fs.writeFileSync(path.join(repoRoot, "feature.txt"), "feature\n", "utf-8");
    runGit(repoRoot, ["add", "feature.txt"]);
    runGit(repoRoot, ["commit", "-m", "feature commit"]);

    const commits = await service.getAheadCommits("origin", "feature/test");

    expect(commits.length).toBeGreaterThan(0);
    expect(commits[0].subject).toBe("feature commit");
  });

  it("getAheadCommits compares against the tracked remote branch when it differs from the local name", async () => {
    const remoteRoot = path.join(testRoot, "ahead-remote.git");
    runGit(process.cwd(), ["init", "--bare", remoteRoot]);

    runGit(repoRoot, ["checkout", "-b", "feature/local"]);
    runGit(repoRoot, ["remote", "add", "origin", remoteRoot]);
    runGit(repoRoot, ["push", "-u", "origin", "feature/local:release/1.x"]);

    fs.writeFileSync(path.join(repoRoot, "tracked.txt"), "local only\n", "utf-8");
    runGit(repoRoot, ["commit", "-am", "local only commit"]);

    const commits = await service.getAheadCommits(
      "origin",
      "feature/local",
      "release/1.x",
    );

    expect(commits).toHaveLength(1);
    expect(commits[0].subject).toBe("local only commit");

  });

  it("getCommitFiles reports renamed files with new path and oldPath", async () => {
    runGit(repoRoot, ["mv", "tracked.txt", "renamed.txt"]);
    runGit(repoRoot, ["commit", "-m", "rename tracked file"]);
    const hash = runGit(repoRoot, ["rev-parse", "HEAD"]);

    const files = await service.getCommitFiles(hash);

    expect(files).toHaveLength(1);
    expect(files[0].status).toBe("renamed");
    expect(files[0].path).toBe("renamed.txt");
    expect(files[0].oldPath).toBe("tracked.txt");
  });

  it("getRemoteUrls parses local remote paths containing spaces", async () => {
    const remoteRoot = path.join(testRoot, "remote with spaces.git");
    runGit(process.cwd(), ["init", "--bare", remoteRoot]);
    runGit(repoRoot, ["remote", "add", "space-remote", remoteRoot]);

    const remotes = await service.getRemoteUrls();
    const parsed = remotes.find((remote) => remote.name === "space-remote");

    expect(parsed).toBeDefined();
    expect(parsed?.fetchUrl).toBe(remoteRoot);
    expect(parsed?.pushUrl).toBe(remoteRoot);

  });

  it("getBranches preserves tab characters in subject and upstream metadata", async () => {
    const remoteRoot = path.join(testRoot, "branch-remote.git");
    runGit(process.cwd(), ["init", "--bare", remoteRoot]);

    fs.writeFileSync(path.join(repoRoot, "tracked.txt"), "tab subject\n", "utf-8");
    runGit(repoRoot, ["commit", "-am", "subject\twith tab"]);
    const currentBranch = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    runGit(repoRoot, ["remote", "add", "origin", remoteRoot]);
    runGit(repoRoot, ["push", "-u", "origin", currentBranch]);

    const { branches, current } = await service.getBranches();
    const currentBranchInfo = branches.find((branch) => branch.name === current);

    expect(currentBranchInfo).toBeDefined();
    expect(currentBranchInfo?.lastCommitMessage).toBe("subject\twith tab");
    expect(currentBranchInfo?.upstream).toBe(`origin/${currentBranch}`);

  });

  it("getBranchesContaining filters symbolic remote HEAD refs", async () => {
    const bareRoot = path.join(testRoot, "contains-remote-head.git");
    runGit(process.cwd(), ["init", "--bare", bareRoot]);
    const currentBranch = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const headHash = runGit(repoRoot, ["rev-parse", "HEAD"]);
    runGit(repoRoot, ["remote", "add", "origin", bareRoot]);
    runGit(repoRoot, ["push", "-u", "origin", currentBranch]);

    const cloneRoot = path.join(testRoot, "contains-clone");
    execFileSync("git", ["clone", bareRoot, cloneRoot], { encoding: "utf-8" });
    const cloneService = new GitService(cloneRoot);

    const branches = await cloneService.getBranchesContaining(headHash);

    expect(branches).toContain(currentBranch);
    expect(branches).toContain(`origin/${currentBranch}`);
    expect(branches.some((branch) => branch.includes("HEAD ->"))).toBe(false);

  });

  it("getStatus keeps oldPath for rename entries that also have unstaged changes", async () => {
    runGit(repoRoot, ["mv", "tracked.txt", "renamed.txt"]);
    fs.writeFileSync(path.join(repoRoot, "renamed.txt"), "base\nextra\n", "utf-8");

    const status = await service.getStatus();
    const stagedRename = status.staged.find((file) => file.path === "renamed.txt");
    const unstagedRename = status.unstaged.find((file) => file.path === "renamed.txt");

    expect(stagedRename?.status).toBe("renamed");
    expect(stagedRename?.oldPath).toBe("tracked.txt");
    expect(unstagedRename?.status).toBe("modified");
    expect(unstagedRename?.oldPath).toBe("tracked.txt");
  });

  it("submoduleList parses submodule paths containing spaces", async () => {
    const subRepo = path.join(testRoot, "submodule source repo");
    fs.mkdirSync(subRepo, { recursive: true });
    runGit(subRepo, ["init"]);
    runGit(subRepo, ["config", "user.name", "Test User"]);
    runGit(subRepo, ["config", "user.email", "test@example.com"]);
    fs.writeFileSync(path.join(subRepo, "README.md"), "submodule\n", "utf-8");
    runGit(subRepo, ["add", "README.md"]);
    runGit(subRepo, ["commit", "-m", "init submodule"]);

    runGit(repoRoot, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      subRepo,
      "modules/with space",
    ]);

    const submodules = await service.submoduleList();

    expect(submodules).toHaveLength(1);
    expect(submodules[0].path).toBe("modules/with space");
    expect(submodules[0].name).toBe("modules/with space");
    expect(submodules[0].hash).toMatch(/^[a-f0-9]+$/);

  });

  it("worktreeList captures main, detached, locked, and prunable states", async () => {
    const mainBranch = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    runGit(repoRoot, ["checkout", "-b", "feature/test"]);
    runGit(repoRoot, ["checkout", mainBranch]);

    const worktreeRoot = path.join(testRoot, "worktree state root");
    fs.mkdirSync(worktreeRoot, { recursive: true });
    const detachedPath = path.join(worktreeRoot, "detached worktree");
    const branchPath = path.join(worktreeRoot, "branch worktree");

    runGit(repoRoot, ["worktree", "add", detachedPath, "HEAD~0"]);
    runGit(repoRoot, ["worktree", "add", branchPath, "feature/test"]);
    runGit(repoRoot, ["worktree", "lock", branchPath, "--reason", "busy now"]);
    fs.rmSync(detachedPath, { recursive: true, force: true });

    const worktrees = await service.worktreeList();

    const mainWorktree = worktrees.find((worktree) => worktree.path === repoRoot);
    const lockedWorktree = worktrees.find((worktree) => worktree.path === branchPath);
    const prunableWorktree = worktrees.find(
      (worktree) => worktree.path === detachedPath,
    );

    expect(mainWorktree?.isMain).toBe(true);
    expect(mainWorktree?.branch).toBe(mainBranch);
    expect(lockedWorktree?.branch).toBe("feature/test");
    expect(lockedWorktree?.locked).toBe(true);
    expect(lockedWorktree?.lockedReason).toBe("busy now");
    expect(prunableWorktree?.detached).toBe(true);
    expect(prunableWorktree?.prunable).toBe(true);
    expect(prunableWorktree?.prunableReason).toContain("non-existent");

  });

  it("line staging works when the workspace is a linked worktree with a .git file", async () => {
    const mainBranch = runGit(repoRoot, ["branch", "--show-current"]);
    runGit(repoRoot, ["branch", "linked-stage"]);
    const linkedRoot = path.join(
      testRoot,
      "linked-stage-worktree",
    );
    runGit(repoRoot, ["worktree", "add", linkedRoot, "linked-stage"]);
    expect(fs.statSync(path.join(linkedRoot, ".git")).isFile()).toBe(true);
    fs.writeFileSync(
      path.join(linkedRoot, "tracked.txt"),
      "base\nlinked\n",
      "utf-8",
    );
    const linkedService = new GitService(linkedRoot);

    await linkedService.stageLines("tracked.txt", ["0:add:2"], false);

    expect(
      runGit(linkedRoot, ["diff", "--cached", "--", "tracked.txt"]),
    ).toContain("+linked");
    runGit(repoRoot, ["worktree", "remove", "--force", linkedRoot]);
    expect(runGit(repoRoot, ["branch", "--show-current"])).toBe(mainBranch);
  });

  it("getCherryPickedCommits returns compared-branch commits already picked into the current branch", async () => {
    const mainBranch = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    runGit(repoRoot, ["checkout", "-b", "feature/base"]);
    fs.writeFileSync(path.join(repoRoot, "tracked.txt"), "base change\n", "utf-8");
    runGit(repoRoot, ["commit", "-am", "base change"]);
    const baseCommit = runGit(repoRoot, ["rev-parse", "HEAD"]);

    runGit(repoRoot, ["checkout", mainBranch]);
    runGit(repoRoot, ["checkout", "-b", "feature/other"]);
    runGit(repoRoot, ["cherry-pick", "-x", baseCommit]);
    const equivalentCommit = runGit(repoRoot, ["rev-parse", "HEAD"]);

    fs.writeFileSync(path.join(repoRoot, "unique.txt"), "unique\n", "utf-8");
    runGit(repoRoot, ["add", "unique.txt"]);
    runGit(repoRoot, ["commit", "-m", "other unique"]);
    const uniqueCommit = runGit(repoRoot, ["rev-parse", "HEAD"]);

    const cherryPicked = await service.getCherryPickedCommits("feature/base");

    // IntelliJ DeepComparator: commits of the compared branch whose patch is already in the current branch.
    expect(cherryPicked.has(baseCommit)).toBe(true);
    expect(cherryPicked.has(equivalentCommit)).toBe(false);
    expect(cherryPicked.has(uniqueCommit)).toBe(false);
  });

  it("stashPush includes untracked files when stashing all changes", async () => {
    const untrackedFile = path.join(repoRoot, "draft.txt");
    fs.writeFileSync(untrackedFile, "draft content\n", "utf-8");

    await service.stashPush("stash with untracked");

    expect(fs.existsSync(untrackedFile)).toBe(false);
    const stashes = await service.stashList();
    expect(stashes[0]?.message).toContain("stash with untracked");
  });

  it("stageLines only stages selected hunk lines", async () => {
    const multiFile = path.join(repoRoot, "multi.txt");
    fs.writeFileSync(
      multiFile,
      ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12"].join(
        "\n",
      ) + "\n",
      "utf-8",
    );
    runGit(repoRoot, ["add", "multi.txt"]);
    runGit(repoRoot, ["commit", "-m", "add multi file"]);

    fs.writeFileSync(
      multiFile,
      ["1", "2 changed", "3", "4", "5", "6", "7", "8", "9", "10 changed", "11", "12"].join(
        "\n",
      ) + "\n",
      "utf-8",
    );

    await service.stageLines("multi.txt", ["0:del:2", "0:add:2"], false);

    const stagedDiff = runGit(repoRoot, ["diff", "--cached", "--", "multi.txt"]);
    const unstagedDiff = runGit(repoRoot, ["diff", "--", "multi.txt"]);

    expect(stagedDiff).toContain("2 changed");
    expect(stagedDiff).not.toContain("10 changed");
    expect(unstagedDiff).toContain("10 changed");
  });

  it("stageLines can select one added line while leaving another line in the same hunk unstaged", async () => {
    const filePath = path.join(repoRoot, "same-hunk.txt");
    fs.writeFileSync(filePath, "a\nd\n", "utf-8");
    runGit(repoRoot, ["add", "same-hunk.txt"]);
    runGit(repoRoot, ["commit", "-m", "add same hunk file"]);
    fs.writeFileSync(filePath, "a\nb\nc\nd\n", "utf-8");

    await service.stageLines("same-hunk.txt", ["0:add:2"], false);

    const stagedDiff = runGit(repoRoot, ["diff", "--cached", "--", "same-hunk.txt"]);
    const unstagedDiff = runGit(repoRoot, ["diff", "--", "same-hunk.txt"]);
    expect(stagedDiff).toContain("+b");
    expect(stagedDiff).not.toContain("+c");
    expect(unstagedDiff).toContain("+c");
    expect(unstagedDiff).not.toContain("+b");
  });

  it("stageLines can unstage one added line while keeping another line in the same hunk staged", async () => {
    const filePath = path.join(repoRoot, "same-hunk-unstage.txt");
    fs.writeFileSync(filePath, "a\nd\n", "utf-8");
    runGit(repoRoot, ["add", "same-hunk-unstage.txt"]);
    runGit(repoRoot, ["commit", "-m", "add unstage file"]);
    fs.writeFileSync(filePath, "a\nb\nc\nd\n", "utf-8");
    runGit(repoRoot, ["add", "same-hunk-unstage.txt"]);

    await service.stageLines("same-hunk-unstage.txt", ["0:add:2"], true);

    const stagedDiff = runGit(repoRoot, [
      "diff",
      "--cached",
      "--",
      "same-hunk-unstage.txt",
    ]);
    const unstagedDiff = runGit(repoRoot, [
      "diff",
      "--",
      "same-hunk-unstage.txt",
    ]);
    expect(stagedDiff).toContain("+c");
    expect(stagedDiff).not.toContain("+b");
    expect(unstagedDiff).toContain("+b");
    expect(unstagedDiff).not.toContain("+c");
  });

  it("stageLines can select one deleted line while leaving another deletion in the same hunk unstaged", async () => {
    const filePath = path.join(repoRoot, "same-hunk-delete.txt");
    fs.writeFileSync(filePath, "a\nb\nc\nd\n", "utf-8");
    runGit(repoRoot, ["add", "same-hunk-delete.txt"]);
    runGit(repoRoot, ["commit", "-m", "add delete file"]);
    fs.writeFileSync(filePath, "a\nd\n", "utf-8");

    await service.stageLines("same-hunk-delete.txt", ["0:del:2"], false);

    const stagedContent = runGit(repoRoot, ["show", ":same-hunk-delete.txt"]);
    expect(stagedContent).toBe("a\nc\nd");
    expect(fs.readFileSync(filePath, "utf-8")).toBe("a\nd\n");
  });

  it("stageLines can unstage one deleted line while keeping another deletion staged", async () => {
    const filePath = path.join(repoRoot, "same-hunk-delete-unstage.txt");
    fs.writeFileSync(filePath, "a\nb\nc\nd\n", "utf-8");
    runGit(repoRoot, ["add", "same-hunk-delete-unstage.txt"]);
    runGit(repoRoot, ["commit", "-m", "add delete unstage file"]);
    fs.writeFileSync(filePath, "a\nd\n", "utf-8");
    runGit(repoRoot, ["add", "same-hunk-delete-unstage.txt"]);

    await service.stageLines(
      "same-hunk-delete-unstage.txt",
      ["0:del:2"],
      true,
    );

    const stagedContent = runGit(repoRoot, [
      "show",
      ":same-hunk-delete-unstage.txt",
    ]);
    expect(stagedContent).toBe("a\nb\nd");
    expect(fs.readFileSync(filePath, "utf-8")).toBe("a\nd\n");
  });

  it("rewordCommit rewrites a non-HEAD commit message", async () => {
    fs.writeFileSync(path.join(repoRoot, "history.txt"), "second\n", "utf-8");
    runGit(repoRoot, ["add", "history.txt"]);
    runGit(repoRoot, ["commit", "-m", "second message"]);
    const target = runGit(repoRoot, ["rev-parse", "HEAD"]);
    fs.writeFileSync(path.join(repoRoot, "history.txt"), "third\n", "utf-8");
    runGit(repoRoot, ["commit", "-am", "third message"]);
    const replacementMessage =
      "renamed second message\n\nbody with 'quotes', $dollar and `backticks`";

    await service.rewordCommit(target, replacementMessage);

    expect(runGit(repoRoot, ["log", "--format=%s", "-2"]).split("\n")).toEqual([
      "third message",
      "renamed second message",
    ]);
    expect(runGit(repoRoot, ["log", "-1", "--format=%B", "HEAD~1"])).toBe(
      replacementMessage,
    );
    expect(gitEditorArtifacts(repoRoot)).toEqual([]);
  });

  it("dropCommit rejects commits that are not on the current branch", async () => {
    const mainBranch = runGit(repoRoot, ["branch", "--show-current"]);
    runGit(repoRoot, ["checkout", "-b", "other"]);
    fs.writeFileSync(path.join(repoRoot, "other.txt"), "one\n", "utf-8");
    runGit(repoRoot, ["add", "other.txt"]);
    runGit(repoRoot, ["commit", "-m", "other one"]);
    fs.writeFileSync(path.join(repoRoot, "other.txt"), "two\n", "utf-8");
    runGit(repoRoot, ["commit", "-am", "other two"]);
    const otherCommit = runGit(repoRoot, ["rev-parse", "HEAD"]);
    runGit(repoRoot, ["checkout", mainBranch]);
    fs.writeFileSync(path.join(repoRoot, "main.txt"), "main\n", "utf-8");
    runGit(repoRoot, ["add", "main.txt"]);
    runGit(repoRoot, ["commit", "-m", "main only"]);
    const mainBefore = runGit(repoRoot, ["rev-parse", "HEAD"]);

    await expect(service.dropCommit(otherCommit)).rejects.toThrow(
      "not part of the current branch",
    );

    expect(runGit(repoRoot, ["rev-parse", "HEAD"])).toBe(mainBefore);
    expect(runGit(repoRoot, ["rev-parse", "other"])).toBe(otherCommit);
  });

  it("createAmendFixup preserves the amend marker and autosquashes the replacement message", async () => {
    fs.writeFileSync(path.join(repoRoot, "target.txt"), "target\n", "utf-8");
    runGit(repoRoot, ["add", "target.txt"]);
    runGit(repoRoot, ["commit", "-m", "target message"]);
    const target = runGit(repoRoot, ["rev-parse", "HEAD"]);
    const parent = runGit(repoRoot, ["rev-parse", `${target}^`]);
    fs.writeFileSync(path.join(repoRoot, "later.txt"), "later\n", "utf-8");
    runGit(repoRoot, ["add", "later.txt"]);
    runGit(repoRoot, ["commit", "-m", "later message"]);
    fs.writeFileSync(path.join(repoRoot, "target.txt"), "amended\n", "utf-8");
    runGit(repoRoot, ["add", "target.txt"]);
    const replacementMessage =
      "replacement target message\n\nbody with 'quotes', $dollar and `backticks`";

    await service.createAmendFixup(target, replacementMessage);

    const fixupMessage = runGit(repoRoot, ["log", "-1", "--format=%B"]);
    expect(fixupMessage).toMatch(/^amend! target message/);
    expect(fixupMessage).toContain(replacementMessage);
    expect(gitEditorArtifacts(repoRoot)).toEqual([]);

    await service.executeInteractiveRebase(parent, [], true);

    const subjects = runGit(repoRoot, ["log", "--format=%s", "-2"]).split("\n");
    expect(subjects).toEqual(["later message", "replacement target message"]);
    expect(runGit(repoRoot, ["log", "-1", "--format=%B", "HEAD~1"])).toBe(
      replacementMessage,
    );
    expect(fs.readFileSync(path.join(repoRoot, "target.txt"), "utf-8")).toBe(
      "amended\n",
    );
  });

  it("resetBranchToRemote updates a non-current branch without moving current HEAD", async () => {
    const remoteRoot = path.join(
      testRoot,
      "reset-non-current-remote.git",
    );
    runGit(process.cwd(), ["init", "--bare", remoteRoot]);
    const mainBranch = runGit(repoRoot, ["branch", "--show-current"]);
    runGit(repoRoot, ["checkout", "-b", "feature/reset"]);
    fs.writeFileSync(path.join(repoRoot, "feature-reset.txt"), "remote\n", "utf-8");
    runGit(repoRoot, ["add", "feature-reset.txt"]);
    runGit(repoRoot, ["commit", "-m", "feature remote target"]);
    const remoteFeatureHash = runGit(repoRoot, ["rev-parse", "HEAD"]);
    runGit(repoRoot, ["remote", "add", "origin", remoteRoot]);
    runGit(repoRoot, ["push", "origin", "feature/reset"]);
    runGit(repoRoot, ["checkout", mainBranch]);
    runGit(repoRoot, ["branch", "-f", "feature/reset", mainBranch]);
    const mainBefore = runGit(repoRoot, ["rev-parse", "HEAD"]);

    await service.resetBranchToRemote(
      "origin",
      "feature/reset",
      "feature/reset",
    );

    expect(runGit(repoRoot, ["branch", "--show-current"])).toBe(mainBranch);
    expect(runGit(repoRoot, ["rev-parse", "HEAD"])).toBe(mainBefore);
    expect(runGit(repoRoot, ["rev-parse", "feature/reset"])).toBe(
      remoteFeatureHash,
    );
  });

  it("updateTrackingBranch fast-forwards a non-current branch without checking it out", async () => {
    const remoteRoot = path.join(
      testRoot,
      "update-branch-remote.git",
    );
    const otherRoot = path.join(
      testRoot,
      "update-branch-other",
    );
    runGit(process.cwd(), ["init", "--bare", remoteRoot]);
    const mainBranch = runGit(repoRoot, ["branch", "--show-current"]);
    runGit(repoRoot, ["remote", "add", "origin", remoteRoot]);
    runGit(repoRoot, ["push", "-u", "origin", mainBranch]);
    runGit(repoRoot, ["checkout", "-b", "feature/update"]);
    fs.writeFileSync(path.join(repoRoot, "shared.txt"), "base\n", "utf-8");
    runGit(repoRoot, ["add", "shared.txt"]);
    runGit(repoRoot, ["commit", "-m", "feature base"]);
    runGit(repoRoot, ["push", "-u", "origin", "feature/update"]);
    runGit(repoRoot, ["checkout", mainBranch]);
    const mainBefore = runGit(repoRoot, ["rev-parse", "HEAD"]);

    execFileSync("git", ["clone", "-b", "feature/update", remoteRoot, otherRoot], {
      encoding: "utf-8",
    });
    runGit(otherRoot, ["config", "user.name", "Remote User"]);
    runGit(otherRoot, ["config", "user.email", "remote@example.com"]);
    fs.writeFileSync(path.join(otherRoot, "remote-update.txt"), "remote\n", "utf-8");
    runGit(otherRoot, ["add", "remote-update.txt"]);
    runGit(otherRoot, ["commit", "-m", "remote update"]);
    runGit(otherRoot, ["push", "origin", "feature/update"]);
    const remoteHead = runGit(otherRoot, ["rev-parse", "HEAD"]);

    await service.updateTrackingBranch("feature/update", "merge");

    expect(runGit(repoRoot, ["branch", "--show-current"])).toBe(mainBranch);
    expect(runGit(repoRoot, ["rev-parse", "HEAD"])).toBe(mainBefore);
    expect(runGit(repoRoot, ["rev-parse", "feature/update"])).toBe(remoteHead);

    // A diverged non-current branch is not merged: Git rejects the
    // non-fast-forward update and the branch stays where it was.
    runGit(repoRoot, ["checkout", "feature/update"]);
    fs.writeFileSync(path.join(repoRoot, "local-update.txt"), "local\n", "utf-8");
    runGit(repoRoot, ["add", "local-update.txt"]);
    runGit(repoRoot, ["commit", "-m", "local divergence"]);
    const localHead = runGit(repoRoot, ["rev-parse", "HEAD"]);
    runGit(repoRoot, ["checkout", mainBranch]);
    fs.writeFileSync(path.join(otherRoot, "remote-update-2.txt"), "remote\n", "utf-8");
    runGit(otherRoot, ["add", "remote-update-2.txt"]);
    runGit(otherRoot, ["commit", "-m", "remote divergence"]);
    runGit(otherRoot, ["push", "origin", "feature/update"]);

    await expect(service.updateTrackingBranch("feature/update", "merge")).rejects.toThrow();
    expect(runGit(repoRoot, ["branch", "--show-current"])).toBe(mainBranch);
    expect(runGit(repoRoot, ["rev-parse", "feature/update"])).toBe(localHead);
  });

  it("getBlockHistory does not include patch text in commit body", async () => {
    const blockFile = path.join(repoRoot, "block.txt");
    fs.writeFileSync(blockFile, "one\ntwo\nthree\n", "utf-8");
    runGit(repoRoot, ["add", "block.txt"]);
    runGit(repoRoot, ["commit", "-m", "add block file"]);

    fs.writeFileSync(blockFile, "one\nTWO\nthree\n", "utf-8");
    runGit(repoRoot, ["commit", "-am", "update selected line"]);

    const { commits } = await service.getBlockHistory("block.txt", 2, 2);

    expect(commits.length).toBeGreaterThan(0);
    expect(commits[0].subject).toBe("update selected line");
    expect(commits[0].body).not.toContain("diff --git");
    expect(commits[0].body).not.toContain("@@");
  });
});
