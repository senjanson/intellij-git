import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { GitService } from "../git/GitService";
import { verbatim } from "../git/contentFidelity";
import { IterativeMergeSession, decodeMergeContents } from "../merge/IterativeMergeSession";
import { SIDE_LEFT, SIDE_RIGHT } from "../merge/MergeModel";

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
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "git-merge-revisions-")));
  git("init", "-q", "-b", "main");
  service = new GitService(repo);
});

afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
}

function gitAllowFailure(...args: string[]): void {
  try {
    execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  } catch {
    // conflicts
  }
}

function commit(message: string, files: Record<string, string | null>): void {
  for (const [file, content] of Object.entries(files)) {
    if (content === null) fs.rmSync(path.join(repo, file));
    else fs.writeFileSync(path.join(repo, file), content);
  }
  git("add", "-A");
  git("commit", "-q", "-m", message);
}

/** main changes line 2 to "main", feature to "feature": both branches conflict on f.txt. */
function conflictingBranches(): void {
  commit("base", { "f.txt": "1\n2\n3\n", "g.txt": "keep\n" });
  git("checkout", "-q", "-b", "feature");
  commit("feature", { "f.txt": "1\nfeature\n3\n", "g.txt": null });
  git("checkout", "-q", "main");
  commit("main", { "f.txt": "1\nmain\n3\n", "g.txt": "changed\n" });
}

function sessionFor(files: string[]): IterativeMergeSession {
  return new IterativeMergeSession(files, {
    loadContents: async (filePath) => {
      const revisions = await service.loadMergeRevisions(filePath);
      return decodeMergeContents(filePath, revisions, revisions.conflictType);
    },
    acceptSide: async (paths, side) => {
      for (const filePath of paths) await (side === SIDE_LEFT ? service.acceptYours(filePath) : service.acceptTheirs(filePath));
    },
    writeResolved: (filePath, content) => service.markConflictResolvedWithContent(filePath, content),
  });
}

describe("GitMergeUtil.loadMergeData", () => {
  it("loads base, yours and theirs of a merge conflict", async () => {
    conflictingBranches();
    gitAllowFailure("merge", "feature");
    const revisions = await service.loadMergeRevisions("f.txt");
    expect(revisions.conflictType).toBe("DEFAULT");
    expect(revisions.base?.toString()).toBe("1\n2\n3\n");
    expect(revisions.yours?.toString()).toBe("1\nmain\n3\n");
    expect(revisions.theirs?.toString()).toBe("1\nfeature\n3\n");
  });

  it("swaps yours and theirs during a rebase", async () => {
    conflictingBranches();
    git("checkout", "-q", "feature");
    gitAllowFailure("rebase", "main");
    const revisions = await service.loadMergeRevisions("f.txt");
    // "Yours" is the commit being rebased, "Theirs" the branch rebased onto.
    expect(revisions.yours?.toString()).toBe("1\nfeature\n3\n");
    expect(revisions.theirs?.toString()).toBe("1\nmain\n3\n");
  });

  it("reports modify/delete conflicts", async () => {
    conflictingBranches();
    gitAllowFailure("merge", "feature");
    const revisions = await service.loadMergeRevisions("g.txt");
    expect(revisions.conflictType).toBe("MODIFIED_DELETED");
    expect(revisions.theirs).toBeNull();
    expect(revisions.yours?.toString()).toBe("changed\n");
  });

  it("an added/added conflict uses the working tree file as the base", async () => {
    commit("base", { "a.txt": "a\n" });
    git("checkout", "-q", "-b", "feature");
    commit("feature", { "new.txt": "feature\n" });
    git("checkout", "-q", "main");
    commit("main", { "new.txt": "main\n" });
    gitAllowFailure("merge", "feature");
    const revisions = await service.loadMergeRevisions("new.txt");
    expect(revisions.conflictType).toBe("ADDED_ADDED");
    expect(revisions.base?.toString()).toContain("<<<<<<<");
  });
});

describe("Conflicts dialog session against Git", () => {
  it("finishing writes the merged result and stages it", async () => {
    conflictingBranches();
    gitAllowFailure("merge", "feature");
    const session = sessionFor(["f.txt", "g.txt"]);
    const model = (await session.prepareModel("f.txt"))!;
    model.executeMergeCommand(() => {
      model.replaceChange(0, SIDE_LEFT, false);
      model.replaceChange(0, SIDE_RIGHT, false);
    });
    expect(session.isFileResolved("f.txt")).toBe(true);
    // Nothing reaches Git before the dialog finishes.
    expect(git("diff", "--name-only", "--diff-filter=U").split("\n")).toContain("f.txt");
    await session.finishResolution();
    expect(fs.readFileSync(path.join(repo, "f.txt"), "utf8")).toBe("1\nmain\nfeature\n3\n");
    expect(git("diff", "--name-only", "--diff-filter=U")).toBe("g.txt");
    expect(git("diff", "--cached", "--name-only")).toContain("f.txt");
  });

  it("accepting the deleting side removes the file in Git", async () => {
    conflictingBranches();
    gitAllowFailure("merge", "feature");
    const session = sessionFor(["g.txt"]);
    await session.acceptForResolution(["g.txt"], SIDE_RIGHT);
    await session.finishResolution();
    expect(fs.existsSync(path.join(repo, "g.txt"))).toBe(false);
    expect(git("diff", "--name-only", "--diff-filter=U")).toBe("f.txt");
  });
});

describe("Conflicts that are not plain text files", () => {
  it("a symlink conflict is not merged as text and is never written through", async () => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "git-merge-outside-")));
    try {
      fs.writeFileSync(path.join(outside, "secret.txt"), "untouched\n");
      const link = (target: string) => {
        fs.rmSync(path.join(repo, "link"), { force: true });
        fs.symlinkSync(target, path.join(repo, "link"));
      };
      link("a.txt");
      commit("base", { "a.txt": "a\n" });
      git("checkout", "-q", "-b", "feature");
      link("b.txt");
      commit("feature", {});
      git("checkout", "-q", "main");
      link(path.join(outside, "secret.txt"));
      commit("main", {});
      gitAllowFailure("merge", "feature");

      const revisions = await service.loadMergeRevisions("link");
      expect(revisions.special).toBe(true);
      expect(decodeMergeContents("link", revisions, revisions.conflictType).texts).toBeNull();

      await service.markConflictResolvedWithContent("link", verbatim(Buffer.from("merged\n")));
      expect(fs.readFileSync(path.join(outside, "secret.txt"), "utf8")).toBe("untouched\n");
      expect(fs.lstatSync(path.join(repo, "link")).isSymbolicLink()).toBe(false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("accepting a side of a submodule conflict records that commit", async () => {
    const gitlink = (oid: string) => git("update-index", "--add", "--cacheinfo", `160000,${oid},sub`);
    const [baseOid, oursOid, theirsOid] = ["1", "2", "3"].map((digit) => digit.repeat(40));
    commit("base", { "a.txt": "a\n" });
    gitlink(baseOid);
    git("commit", "-q", "-m", "sub");
    git("checkout", "-q", "-b", "feature");
    gitlink(theirsOid);
    git("commit", "-q", "-m", "theirs");
    git("checkout", "-q", "main");
    gitlink(oursOid);
    git("commit", "-q", "-m", "ours");
    gitAllowFailure("merge", "feature");
    expect(git("ls-files", "-u", "sub")).not.toBe("");

    const revisions = await service.loadMergeRevisions("sub");
    expect(revisions.special).toBe(true);
    expect(revisions.conflictType).toBe("DEFAULT");
    expect(revisions.yours?.toString()).toBe(`Subproject commit ${oursOid}\n`);

    await service.acceptTheirs("sub");
    expect(git("ls-files", "-u", "sub")).toBe("");
    expect(git("ls-files", "-s", "sub")).toBe(`160000 ${theirsOid} 0\tsub`);
  });
});

describe("Stale merge results", () => {
  it("a result is rejected once the conflict changed in Git", async () => {
    conflictingBranches();
    gitAllowFailure("merge", "feature");
    const { stamp } = await service.loadMergeRevisions("f.txt");
    await expect(service.assertConflictUnchanged("f.txt", stamp)).resolves.toBeUndefined();

    // Resolved outside the dialog.
    fs.writeFileSync(path.join(repo, "f.txt"), "outside\n");
    git("add", "f.txt");
    await expect(service.assertConflictUnchanged("f.txt", stamp)).rejects.toThrow(/no longer in the conflict/);

    // Aborted, and another operation conflicts on the same file.
    git("merge", "--abort");
    git("checkout", "-q", "feature");
    gitAllowFailure("rebase", "main");
    await expect(service.assertConflictUnchanged("f.txt", stamp)).rejects.toThrow(/no longer in the conflict/);
  });
});

describe("Writing a merge result under Git's index lock", () => {
  it("an abort while the result is being written cannot run in between", async () => {
    conflictingBranches();
    gitAllowFailure("merge", "feature");
    const { stamp } = await service.loadMergeRevisions("f.txt");
    const writeFile = fs.promises.writeFile;
    let abortError = "";
    const spy = vi.spyOn(fs.promises, "writeFile").mockImplementation(async (...args: any[]) => {
      // Between the check and the write: the abort must fail.
      try {
        execFileSync("git", ["merge", "--abort"], { cwd: repo, stdio: "pipe" });
      } catch (error: any) {
        abortError = String(error.stderr);
      }
      return (writeFile as any)(...args);
    });
    try {
      await service.markConflictResolvedWithContent("f.txt", verbatim(Buffer.from("merged\n")), stamp);
    } finally {
      spy.mockRestore();
    }
    expect(abortError).toMatch(/index\.lock/);
    expect(git("ls-files", "-u")).not.toContain("f.txt");
    expect(fs.readFileSync(path.join(repo, "f.txt"), "utf8")).toBe("merged\n");
    expect(fs.existsSync(path.join(repo, ".git", "MERGE_HEAD"))).toBe(true);
  });

  it("a result for an earlier run of the same merge is rejected", async () => {
    conflictingBranches();
    gitAllowFailure("merge", "feature");
    const { stamp } = await service.loadMergeRevisions("f.txt");
    git("merge", "--abort");
    gitAllowFailure("merge", "feature");
    await expect(service.markConflictResolvedWithContent("f.txt", verbatim(Buffer.from("stale\n")), stamp)).rejects.toThrow(/no longer in the conflict/);
    expect(fs.readFileSync(path.join(repo, "f.txt"), "utf8")).toContain("<<<<<<<");
  });

  it("another Git process holding the index lock makes the write fail without changes", async () => {
    conflictingBranches();
    gitAllowFailure("merge", "feature");
    const { stamp } = await service.loadMergeRevisions("f.txt");
    fs.writeFileSync(path.join(repo, ".git", "index.lock"), "");
    try {
      await expect(service.markConflictResolvedWithContent("f.txt", verbatim(Buffer.from("x\n")), stamp)).rejects.toThrow(/^Unable to create '.*index\.lock': File exists\./); // D25: Git's own refusal
    } finally {
      fs.rmSync(path.join(repo, ".git", "index.lock"));
    }
    expect(fs.readFileSync(path.join(repo, "f.txt"), "utf8")).toContain("<<<<<<<");
    expect(git("ls-files", "-u")).toContain("f.txt");
  });
});

describe("Replacing the index", () => {
  it("a failure reading the updated index fails the write and keeps the conflict", async () => {
    conflictingBranches();
    gitAllowFailure("merge", "feature");
    const { stamp } = await service.loadMergeRevisions("f.txt");
    const readFile = fs.promises.readFile;
    const spy = vi.spyOn(fs.promises, "readFile").mockImplementation(async (file: any, ...rest: any[]) => {
      if (String(file).includes("index.intellij-merge-")) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      return (readFile as any)(file, ...rest);
    });
    try {
      await expect(service.markConflictResolvedWithContent("f.txt", verbatim(Buffer.from("merged\n")), stamp)).rejects.toThrow(/EIO/);
    } finally {
      spy.mockRestore();
    }
    expect(git("ls-files", "-u")).toContain("f.txt");
    expect(fs.existsSync(path.join(repo, ".git", "index.lock"))).toBe(false);
  });
});
