import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { GitService } from "../git/GitService";
import { rewriteHistoryParents } from "../git/FileHistoryModel";
import { GraphBuilder } from "../git/GraphBuilder";
import type { CommitInfo } from "../types";

const commit = (hash: string, parents: string[]): CommitInfo => ({
  hash, shortHash: hash, subject: hash, body: "", authorName: "A", authorEmail: "",
  authorDate: "", authorTimestamp: 1, commitDate: "", commitTimestamp: 1, parents, refs: [],
});

describe("FileHistoryModel", () => {
  it("rewrites parents to the nearest commits of the history", () => {
    // c3 -> x2 -> x1 -> c1 in the walk; c2 sits on a side branch merged by m.
    const commits = [commit("m", ["c3", "c2"]), commit("c3", ["x2"]), commit("c2", ["y"]), commit("c1", ["z"])];
    const walk = new Map([
      ["m", ["c3", "c2"]], ["c3", ["x2"]], ["x2", ["x1"]], ["x1", ["c1"]], ["c2", ["c1"]], ["c1", []],
    ]);
    rewriteHistoryParents(commits, walk);
    expect(commits.map((c) => c.parents)).toEqual([["c3", "c2"], ["c1"], ["c1"], []]);
  });

  it("keeps listed parents of commits the walk does not know", () => {
    const commits = [commit("b", ["a", "outside"]), commit("a", [])];
    rewriteHistoryParents(commits, new Map());
    expect(commits[0].parents).toEqual(["a"]);
  });

  it("a rewritten linear history draws one connected lane", () => {
    const commits = [commit("c", ["p2"]), commit("b", ["p1"]), commit("a", ["p0"])];
    rewriteHistoryParents(commits, new Map([["c", ["b"]], ["b", ["a"]], ["a", []]]));
    expect(commits.map((c) => c.parents)).toEqual([["b"], ["a"], []]);
    GraphBuilder.buildGraph(commits);
    // No edge ends in an arrow (an unloaded parent) any more.
    expect(commits.flatMap((c) => c.graphRow!.lines).some((line) => line.arrow || line.terminal)).toBe(false);
    expect(commits.map((c) => c.graphRow!.node)).toEqual([0, 0, 0]);
  });
});

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    env: { ...process.env, GIT_EDITOR: ":", GIT_SEQUENCE_EDITOR: ":" },
  }).trim();
}

describe("GitService file history (real Git)", () => {
  let testRoot: string;
  let repoRoot: string;
  let service: GitService;
  const commitFile = (file: string, line: string, message: string): string => {
    const target = path.join(repoRoot, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.appendFileSync(target, `${line}\n`);
    runGit(repoRoot, ["add", "-A"]);
    runGit(repoRoot, ["commit", "-q", "-m", message]);
    return runGit(repoRoot, ["rev-parse", "HEAD"]);
  };

  beforeEach(() => {
    testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-file-history-")));
    repoRoot = path.join(testRoot, "repo");
    fs.mkdirSync(repoRoot);
    runGit(repoRoot, ["init", "-q", "-b", "main"]);
    runGit(repoRoot, ["config", "user.name", "Test User"]);
    runGit(repoRoot, ["config", "user.email", "test@example.com"]);
    runGit(repoRoot, ["config", "commit.gpgsign", "false"]);
    service = new GitService(repoRoot);
  });

  afterEach(() => {
    fs.rmSync(testRoot, { recursive: true, force: true });
  });

  it("links the revisions of a file across other commits and renames", async () => {
    const first = commitFile("src/a.txt", "1", "a 1");
    commitFile("other.txt", "x", "other");
    const second = commitFile("src/a.txt", "2", "a 2");
    runGit(repoRoot, ["mv", "src/a.txt", "src/b.txt"]);
    runGit(repoRoot, ["commit", "-q", "-m", "rename"]);
    const renamed = runGit(repoRoot, ["rev-parse", "HEAD"]);
    commitFile("other.txt", "y", "other 2");
    const third = commitFile("src/b.txt", "3", "b 3");

    const { commits } = await service.getFileHistory("src/b.txt");
    expect(commits.map((c) => c.hash)).toEqual([third, renamed, second, first]);
    expect(commits.map((c) => c.parents)).toEqual([[renamed], [second], [first], []]);
    expect(commits.map((c) => c.historyPath)).toEqual(["src/b.txt", "src/b.txt", "src/a.txt", "src/a.txt"]);
  });

  it("follows the Branch filter and joins branches at their merge", async () => {
    const base = commitFile("f.txt", "base", "base");
    runGit(repoRoot, ["checkout", "-q", "-b", "side"]);
    const side = commitFile("f.txt", "side", "side");
    runGit(repoRoot, ["checkout", "-q", "main"]);
    commitFile("g.txt", "g", "unrelated");
    const main = commitFile("f.txt", "main", "main");

    const head = await service.getFileHistory("f.txt", ["HEAD"]);
    expect(head.commits.map((c) => c.hash)).toEqual([main, base]);
    expect(head.commits[0].parents).toEqual([base]);

    const all = await service.getFileHistory("f.txt");
    expect(new Set(all.commits.map((c) => c.hash))).toEqual(new Set([main, side, base]));
    for (const c of all.commits.filter((c) => c.hash !== base)) expect(c.parents).toEqual([base]);
  });

  it("block history parents name the previous commit that changed the lines", async () => {
    fs.writeFileSync(path.join(repoRoot, "s.txt"), "l1\nl2\nl3\n");
    runGit(repoRoot, ["add", "-A"]);
    runGit(repoRoot, ["commit", "-q", "-m", "create"]);
    const create = runGit(repoRoot, ["rev-parse", "HEAD"]);
    commitFile("other.txt", "x", "other");
    fs.writeFileSync(path.join(repoRoot, "s.txt"), "l1\nl2 changed\nl3\n");
    runGit(repoRoot, ["commit", "-q", "-am", "change l2"]);
    const change = runGit(repoRoot, ["rev-parse", "HEAD"]);

    const { commits } = await service.getBlockHistory("s.txt", 2, 2);
    expect(commits.map((c) => [c.hash, c.parents])).toEqual([[change, [create]], [create, []]]);
  });
});
