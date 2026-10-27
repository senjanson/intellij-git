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

let tempRoot: string;
let service: GitService;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "git-domain-d-"));
  fs.mkdirSync(path.join(tempRoot, ".git"));
  service = new GitService(tempRoot);
  execFileAsyncMock.mockReset().mockResolvedValue({ stdout: "", stderr: "" });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

const gitCalls = () => execFileAsyncMock.mock.calls.map((call) => call[1] as string[]);

/** `git ls-files -u -z` output for the given stages of file.txt. */
function unmerged(stages: number[]): string {
  return stages.map((stage) => `100644 ${String(stage).repeat(40)} ${stage}\tfile.txt`).join("\0") + "\0";
}

function mockLsFiles(stages: number[]): void {
  execFileAsyncMock.mockImplementation(async (_cmd: string, args: string[]) => ({
    stdout: args[0] === "ls-files" ? unmerged(stages) : "",
    stderr: "",
  }));
}

describe("IntelliJ conflict sides (GitMergeUtil.isReverseRoot / acceptOneVersion)", () => {
  it("accepts Git's own sides outside a rebase", async () => {
    mockLsFiles([1, 2, 3]);
    await service.acceptYours("file.txt");
    await service.acceptTheirs("file.txt");
    const checkouts = gitCalls().filter((args) => args[0] === "checkout");
    expect(checkouts.map((args) => args[1])).toEqual(["--ours", "--theirs"]);
  });

  it("swaps Yours and Theirs during a rebase", async () => {
    fs.mkdirSync(path.join(tempRoot, ".git", "rebase-merge"));
    mockLsFiles([1, 2, 3]);
    await service.acceptYours("file.txt");
    await service.acceptTheirs("file.txt");
    const checkouts = gitCalls().filter((args) => args[0] === "checkout");
    expect(checkouts.map((args) => args[1])).toEqual(["--theirs", "--ours"]);
  });

  it("removes the file when the accepted side deleted it", async () => {
    mockLsFiles([1, 2]);
    await service.acceptTheirs("file.txt");
    expect(gitCalls().some((args) => args[0] === "checkout")).toBe(false);
    expect(gitCalls()).toContainEqual(["rm", "--quiet", "--force", "--", ":(literal)file.txt"]);
  });

  it("reports Yours/Theirs statuses swapped during a rebase", async () => {
    fs.mkdirSync(path.join(tempRoot, ".git", "rebase-merge"));
    mockLsFiles([1, 2]);
    await expect(service.getConflictSideStatuses()).resolves.toEqual([
      { path: "file.txt", yours: "Deleted", theirs: "Modified" },
    ]);
  });
});

describe("IntelliJ Git dialogs: commands", () => {
  it("GitNewBranchDialog: checkout, overwrite and tracking flags", async () => {
    await service.createBranchWithOptions("feature", "main^0", true, true, false);
    await service.createBranchWithOptions("topic", "origin/topic", false, false, true);
    // D22-C I5: names and start points after `--` (checkout: `--` ends the revision); the
    // checkout resolves its target first (GitService.checkout: HEAD tells whether it happened).
    expect(gitCalls().filter((args) => args[0] !== "rev-parse")).toEqual([
      ["checkout", "-B", "feature", "--no-track", "main^0", "--"],
      ["branch", "--track", "--", "topic", "origin/topic"],
    ]);
  });

  it("GitTagDialog: annotated and forced tags", async () => {
    await service.createTagWithOptions("v1", "abc123", "Release", true);
    await service.createTagWithOptions("v2", undefined, "", false);
    expect(gitCalls()).toEqual([
      ["tag", "-f", "-a", "-m", "Release", "--", "v1", "abc123"],
      ["tag", "--", "v2"],
    ]);
  });

  it("GitPullDialog: options, merging unless --rebase is chosen", async () => {
    await service.pullWithFlags("origin", "main", ["--no-ff", "--no-verify"]);
    await service.pullWithFlags("origin", "main", ["--rebase"]);
    expect(gitCalls()).toEqual([
      ["pull", "--no-ff", "--no-verify", "--no-rebase", "--", "origin", "main"],
      ["pull", "--rebase", "--", "origin", "main"],
    ]);
  });

  it("GitRebaseDialog: --onto, --root and a source branch", async () => {
    await service.rebaseWithOptions("old", "new", "topic", ["--update-refs"]);
    await service.rebaseWithOptions("ignored", undefined, undefined, ["--root"]);
    expect(gitCalls()).toEqual([
      ["rebase", "--update-refs", "--onto", "new", "--", "old", "topic"],
      ["rebase", "--root", "--"],
    ]);
  });

  it("GitStashDialog and GitUnstashAsDialog", async () => {
    await service.stashPushWithOptions("wip", true, false);
    await service.unstash(1, undefined, { pop: true, keepIndex: true });
    await service.unstash(0, undefined, { pop: false, keepIndex: false, branch: "from-stash" });
    expect(gitCalls()).toEqual([
      ["stash", "push", "--keep-index", "-m", "wip"],
      ["stash", "pop", "--index", "stash@{1}"],
      ["stash", "branch", "from-stash", "stash@{0}"],
    ]);
  });

  it("GitPushOptionsPanel: tags and skipped hooks", async () => {
    await service.pushBranch("origin", "main", false, false, "main", undefined, { tags: "--follow-tags", noVerify: true });
    expect(gitCalls()).toEqual([["push", "--follow-tags", "--no-verify", "--", "origin", "main"]]);
  });
});
