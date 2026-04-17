import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { GitService } from "../git/GitService";

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
}

function createRepo(): string {
  const tempRoot = path.join(process.cwd(), ".tmp-test-repos");
  fs.mkdirSync(tempRoot, { recursive: true });
  const dir = fs.mkdtempSync(path.join(tempRoot, "git-service-test-"));
  runGit(dir, ["init"]);
  runGit(dir, ["config", "user.name", "Test User"]);
  runGit(dir, ["config", "user.email", "test@example.com"]);
  fs.writeFileSync(path.join(dir, "tracked.txt"), "base\n", "utf-8");
  runGit(dir, ["add", "tracked.txt"]);
  runGit(dir, ["commit", "-m", "init"]);
  return dir;
}

describe("GitService", () => {
  let repoRoot: string;
  let service: GitService;

  beforeEach(() => {
    repoRoot = createRepo();
    service = new GitService(repoRoot);
  });

  afterEach(() => {
    if (repoRoot) {
      fs.rmSync(repoRoot, { recursive: true, force: true });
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
    const remoteRoot = path.join(process.cwd(), ".tmp-test-repos", "ahead-remote.git");
    fs.rmSync(remoteRoot, { recursive: true, force: true });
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

    fs.rmSync(remoteRoot, { recursive: true, force: true });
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
    const remoteRoot = path.join(process.cwd(), ".tmp-test-repos", "remote with spaces.git");
    fs.rmSync(remoteRoot, { recursive: true, force: true });
    runGit(process.cwd(), ["init", "--bare", remoteRoot]);
    runGit(repoRoot, ["remote", "add", "space-remote", remoteRoot]);

    const remotes = await service.getRemoteUrls();
    const parsed = remotes.find((remote) => remote.name === "space-remote");

    expect(parsed).toBeDefined();
    expect(parsed?.fetchUrl).toBe(remoteRoot);
    expect(parsed?.pushUrl).toBe(remoteRoot);

    fs.rmSync(remoteRoot, { recursive: true, force: true });
  });

  it("getBranches preserves tab characters in subject and upstream metadata", async () => {
    const remoteRoot = path.join(process.cwd(), ".tmp-test-repos", "branch-remote.git");
    fs.rmSync(remoteRoot, { recursive: true, force: true });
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

    fs.rmSync(remoteRoot, { recursive: true, force: true });
  });

  it("getBranchesContaining filters symbolic remote HEAD refs", async () => {
    const bareRoot = path.join(process.cwd(), ".tmp-test-repos", "contains-remote-head.git");
    fs.rmSync(bareRoot, { recursive: true, force: true });
    runGit(process.cwd(), ["init", "--bare", bareRoot]);
    const currentBranch = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const headHash = runGit(repoRoot, ["rev-parse", "HEAD"]);
    runGit(repoRoot, ["remote", "add", "origin", bareRoot]);
    runGit(repoRoot, ["push", "-u", "origin", currentBranch]);

    const cloneRoot = path.join(process.cwd(), ".tmp-test-repos", "contains-clone");
    fs.rmSync(cloneRoot, { recursive: true, force: true });
    execFileSync("git", ["clone", bareRoot, cloneRoot], { encoding: "utf-8" });
    const cloneService = new GitService(cloneRoot);

    const branches = await cloneService.getBranchesContaining(headHash);

    expect(branches).toContain(currentBranch);
    expect(branches).toContain(`remotes/origin/${currentBranch}`);
    expect(branches.some((branch) => branch.includes("HEAD ->"))).toBe(false);

    fs.rmSync(cloneRoot, { recursive: true, force: true });
    fs.rmSync(bareRoot, { recursive: true, force: true });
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
    const subRepo = path.join(process.cwd(), ".tmp-test-repos", "submodule source repo");
    fs.rmSync(subRepo, { recursive: true, force: true });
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

    fs.rmSync(subRepo, { recursive: true, force: true });
  });

  it("worktreeList captures main, detached, locked, and prunable states", async () => {
    const mainBranch = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    runGit(repoRoot, ["checkout", "-b", "feature/test"]);
    runGit(repoRoot, ["checkout", mainBranch]);

    const worktreeRoot = path.join(process.cwd(), ".tmp-test-repos", "worktree state root");
    fs.rmSync(worktreeRoot, { recursive: true, force: true });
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

    fs.rmSync(worktreeRoot, { recursive: true, force: true });
  });

  it("getCherryPickedCommits returns only current-branch commits with equivalent patches", async () => {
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

    expect(cherryPicked.has(equivalentCommit)).toBe(true);
    expect(cherryPicked.has(uniqueCommit)).toBe(false);
    expect(cherryPicked.has(baseCommit)).toBe(false);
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
