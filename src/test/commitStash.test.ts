import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { GitService } from "../git/GitService";
import { applyPatchToText } from "../git/ShelfManager";

// Stash Silently and the Stash tab's changes browser against real Git.

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" });
}

let testRoot: string;
let repo: string;
let service: GitService;
const write = (file: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), content);
};

beforeEach(() => {
  testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-stash-")));
  repo = path.join(testRoot, "saved");
  fs.mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.name", "Test User"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  write("src/mod.ts", "one\ntwo\n");
  write("src/keep.ts", "keep\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "init"]);
  service = new GitService(repo);
});

afterEach(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

describe("Stash Silently (GitStashSilentlyAction)", () => {
  it("keeps untracked files, so Pop restores without 'already exists'", async () => {
    write("src/mod.ts", "one\nTWO\n");
    write("src/new.ts", "untracked\n");
    await service.stashPush(undefined, undefined, false);
    expect(fs.readFileSync(path.join(repo, "src/new.ts"), "utf-8")).toBe("untracked\n");
    expect(fs.readFileSync(path.join(repo, "src/mod.ts"), "utf-8")).toBe("one\ntwo\n");
    await service.stashPop(0);
    expect(fs.readFileSync(path.join(repo, "src/mod.ts"), "utf-8")).toBe("one\nTWO\n");
    expect(git(repo, ["stash", "list"])).toBe("");
  });

  it("Stash Files with untracked paths passes -u (GitStageStashFilesAction)", async () => {
    write("src/new.ts", "untracked\n");
    await service.stashPush(undefined, ["src/new.ts"], true);
    expect(fs.existsSync(path.join(repo, "src/new.ts"))).toBe(false);
  });
});

describe("Stash tab changes (GitStashOperations.loadStashChanges)", () => {
  it("lists the stash, its index commit and its untracked files with IntelliJ tags", async () => {
    write("src/keep.ts", "keep\nstaged\n");
    git(repo, ["add", "src/keep.ts"]);
    write("src/mod.ts", "one\nTWO\n");
    write("notes.txt", "untracked\n");
    git(repo, ["stash", "push", "-u", "-m", "First stash message"]);
    const [stash] = await service.stashList();
    const groups = await service.getStashChanges(stash.hash);
    expect(groups[0].tag).toBeUndefined();
    expect(groups[0].files.map((file) => `${file.status}:${file.path}`).sort()).toEqual(["modified:src/keep.ts", "modified:src/mod.ts"]);
    expect(groups[1]).toMatchObject({ tag: "Index on main", rightRef: expect.any(String) });
    expect(groups[1].files.map((file) => file.path)).toEqual(["src/keep.ts"]);
    expect(groups[2]).toMatchObject({ tag: "Untracked files on main", leftRef: "__empty__" });
    expect(groups[2].files).toEqual([{ path: "notes.txt", status: "added", staged: false }]);
    // The diff sides resolve to the stash base and the stash.
    expect(git(repo, ["show", `${groups[0].leftRef}:src/mod.ts`])).toBe("one\ntwo\n");
    expect(git(repo, ["show", `${groups[0].rightRef}:src/mod.ts`])).toBe("one\nTWO\n");
  });

  it("leaves out an empty index commit", async () => {
    write("src/mod.ts", "one\nTWO\n");
    git(repo, ["stash", "push", "-m", "only worktree"]);
    const [stash] = await service.stashList();
    const groups = await service.getStashChanges(stash.hash);
    expect(groups).toHaveLength(1);
  });
});

describe("shelved file versions", () => {
  it("applies a shelf patch to its base text", () => {
    const base = "a\nb\nc\nd\ne\n";
    write("f.txt", base);
    git(repo, ["add", "f.txt"]);
    git(repo, ["commit", "-q", "-m", "f"]);
    write("f.txt", "a\nB\nc\nd\ne\nf");
    const patch = git(repo, ["diff", "--binary", "HEAD", "--", "f.txt"]);
    expect(applyPatchToText(base, patch)).toBe("a\nB\nc\nd\ne\nf");
  });
});
