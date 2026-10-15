import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { GitService } from "../git/GitService";

// This suite deliberately never creates an index. History is built directly
// from blobs/trees/commits; all service calls still execute the real Git binary.
// The command guards fail before spawning any command that could stage files.
const readCommands = new Set(["diff", "diff-tree", "show", "log", "blame", "status", "ls-files", "rev-parse"]);
const fixtureCommands = new Set(["init", "hash-object", "mktree", "commit-tree", "update-ref"]);
const commands = new Map<string, number>();
let tempRoot: string;
let repoRoot: string;
let gitEnvironment: NodeJS.ProcessEnv;
let service: ReadOnlyGitService;
let commitNumber = 0;
let realGitVersion = "";
const workspaceIndex = path.join(process.cwd(), ".git", "index");
let originalIndex: Buffer | undefined;
let originalIndexMtime: number | undefined;

type Files = Record<string, string | Buffer>;

function recordCommand(args: string[]): void {
  const command = args[0] + (args[0] === "apply" ? " --check" : "");
  commands.set(command, (commands.get(command) ?? 0) + 1);
}

function assertNoFixtureIndex(): void {
  expect(fs.existsSync(path.join(repoRoot, ".git", "index"))).toBe(false);
  expect(fs.existsSync(path.join(repoRoot, ".git", "index.lock"))).toBe(false);
}

class ReadOnlyGitService extends GitService {
  override async git(args: string[], cwd?: string, extraEnv?: Record<string, string | undefined>): Promise<string> {
    const configRead = args[0] === "config" && args.includes("--get");
    if (!readCommands.has(args[0]) && !configRead) {
      throw new Error(`Read-only integration guard rejected: git ${args.join(" ")}`);
    }
    recordCommand(args);
    try {
      return await super.git(args, cwd, { ...gitEnvironment, ...extraEnv, GIT_OPTIONAL_LOCKS: "0" });
    } finally {
      assertNoFixtureIndex();
    }
  }
}

function realGit(args: string[], input?: string | Buffer, env?: NodeJS.ProcessEnv): string {
  const checkOnly = args[0] === "apply" && args.includes("--check") &&
    !args.includes("--cached") && !args.includes("--index");
  if (!fixtureCommands.has(args[0]) && !readCommands.has(args[0]) && !checkOnly) {
    throw new Error(`Read-only fixture guard rejected: git ${args.join(" ")}`);
  }
  recordCommand(args);
  try {
    return execFileSync("git", args, {
      cwd: repoRoot,
      env: { ...gitEnvironment, ...env, GIT_OPTIONAL_LOCKS: "0" },
      input,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
  } finally {
    assertNoFixtureIndex();
  }
}

function tree(files: Files): string {
  type Tree = Map<string, string | Tree>;
  const root: Tree = new Map();
  for (const [filePath, content] of Object.entries(files)) {
    const parts = filePath.split("/");
    let current = root;
    for (const component of parts.slice(0, -1)) {
      let child = current.get(component);
      if (!child) current.set(component, child = new Map());
      if (typeof child === "string") throw new Error("Fixture file/directory collision");
      current = child;
    }
    current.set(parts[parts.length - 1], realGit(["hash-object", "-w", "--stdin"], content).trim());
  }
  function write(current: Tree): string {
    const records = [...current].map(([name, content]) => typeof content === "string"
      ? `100644 blob ${content}\t${name}\0`
      : `040000 tree ${write(content)}\t${name}\0`);
    return realGit(["mktree", "-z"], records.join("")).trim();
  }
  return write(root);
}

function commit(files: Files, parents: string[] = [], author = "Alice", message = "fixture commit"): string {
  const timestamp = 1700000000 + commitNumber++;
  return realGit(["commit-tree", tree(files), ...parents.flatMap((parent) => ["-p", parent]), "-m", message], undefined, {
    GIT_AUTHOR_NAME: author,
    GIT_AUTHOR_EMAIL: `${author.toLowerCase()}@example.test`,
    GIT_COMMITTER_NAME: author,
    GIT_COMMITTER_EMAIL: `${author.toLowerCase()}@example.test`,
    GIT_AUTHOR_DATE: `${timestamp} +0000`,
    GIT_COMMITTER_DATE: `${timestamp} +0000`,
  }).trim();
}

function setHead(hash: string): void {
  realGit(["update-ref", "refs/heads/main", hash]);
}

function writeFiles(files: Files): void {
  for (const [filePath, content] of Object.entries(files)) {
    const absolute = path.join(repoRoot, filePath);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
  }
}

function buildSelectivePatch(fullDiff: string, refs: string[], reverse: boolean): string {
  const patch = (service as unknown as {
    _buildSelectivePatch(diff: string, lineRefs: string[], reverse: boolean): string | null;
  })._buildSelectivePatch(fullDiff, refs, reverse);
  expect(patch).not.toBeNull();
  return patch!;
}

beforeAll(() => {
  realGitVersion = execFileSync("git", ["--version"], { encoding: "utf8" }).trim();
  if (fs.existsSync(workspaceIndex)) {
    originalIndex = fs.readFileSync(workspaceIndex);
    originalIndexMtime = fs.statSync(workspaceIndex).mtimeMs;
  }
});

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "git-read-only ' fixture-"));
  repoRoot = path.join(tempRoot, "repository");
  fs.mkdirSync(repoRoot);
  const globalConfig = path.join(tempRoot, "empty-config");
  fs.writeFileSync(globalConfig, "");
  gitEnvironment = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_DIR: undefined,
    GIT_COMMON_DIR: undefined,
    GIT_WORK_TREE: undefined,
    GIT_INDEX_FILE: undefined,
    GIT_OBJECT_DIRECTORY: undefined,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
  };
  realGit(["init", "--quiet", "--initial-branch=main"]);
  service = new ReadOnlyGitService(repoRoot);
});

afterEach(() => {
  assertNoFixtureIndex();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

afterAll(() => {
  if (originalIndex) {
    expect(fs.readFileSync(workspaceIndex)).toEqual(originalIndex);
    expect(fs.statSync(workspaceIndex).mtimeMs).toBe(originalIndexMtime);
  } else {
    expect(fs.existsSync(workspaceIndex)).toBe(false);
  }
  console.info(JSON.stringify({
    gitVersion: realGitVersion,
    realGitCommands: Object.fromEntries(commands),
    fixtures: "index and index.lock absent after every Git process",
    workspaceIndex: originalIndex ? crypto.createHash("sha256").update(originalIndex).digest("hex") : "absent",
    workspaceIndexUnchanged: true,
  }));
});

describe("GitService real Git reads without an index", () => {
  const oddPaths = [" leading.txt", "trailing.txt ", "tab\tfile.txt", "line\nbreak.txt", "目录/文件.txt", 'quote"file.txt', "[draft]*.txt"];

  it("round-trips NUL-separated root-commit filenames without quote/whitespace loss", async () => {
    const files = Object.fromEntries(oddPaths.map((name, index) => [name, `file ${index}\n`]));
    const hash = commit(files);
    const actual = await service.getCommitFiles(hash);
    expect(actual.map((file) => file.path).sort()).toEqual([...oddPaths].sort());
    expect(actual.every((file) => file.status === "added")).toBe(true);
  });

  it("finds a rename containing tabs, Unicode, and newlines in all comparison APIs", async () => {
    const source = "旧\tfile\n.txt ";
    const target = " new\tfile\n.txt";
    const before = commit({ [source]: "unchanged rename contents\n" });
    const after = commit({ [target]: "unchanged rename contents\n" }, [before]);
    for (const read of [
      () => service.getCommitFiles(after),
      () => service.getCompareFiles(before, after),
      () => service.compareCommits(before, after),
      () => service.compareBranches(before, after),
    ]) {
      expect(await read()).toEqual([{ path: target, oldPath: source, status: "renamed", staged: false }]);
    }
  });

  it("reads initial-commit patches and treats glob-like selected paths literally", async () => {
    const hash = commit({ "[x].txt": "wanted line\n", "x.txt": "other line\n" });
    const patch = await service.getCommitDiff(hash, "[x].txt");
    expect(patch).toContain("+wanted line");
    expect(patch).not.toContain("other line");
    expect(patch).toContain("--- /dev/null");
  });

  it("reports a merge relative to its first parent instead of omitting merge files", async () => {
    const base = commit({ "base.txt": "base\n" });
    const left = commit({ "base.txt": "base\n", "left.txt": "left\n" }, [base]);
    const right = commit({ "base.txt": "base\n", "right.txt": "right\n" }, [base]);
    const merge = commit({ "base.txt": "base\n", "left.txt": "left\n", "right.txt": "right\n" }, [left, right]);
    expect(await service.getCommitFiles(merge)).toEqual([{ path: "right.txt", oldPath: undefined, status: "added", staged: false }]);
    const patch = await service.getCommitDiff(merge);
    expect(patch).toContain("+right");
    expect(patch).not.toContain("+left");
  });

  it("propagates actual invalid-revision errors rather than returning an empty diff", async () => {
    await expect(service.getCommitDiff("not-a-revision")).rejects.toThrow();
    expect(service.getConsoleLog()).toHaveLength(1);
    expect(service.getConsoleLog()[0].isError).toBe(true);
  });

  it("preserves author metadata when blame returns from Bob's line to Alice's commit", async () => {
    const before = commit({ "blame.txt": "alice first\nalice middle\nalice last\n" }, [], "Alice");
    const after = commit({ "blame.txt": "alice first\nbob middle\nalice last\n" }, [before], "Bob");
    setHead(after);
    writeFiles({ "blame.txt": "alice first\nbob middle\nalice last\n" });
    const result = await service.getBlame("blame.txt");
    expect(result.map((line) => line.authorName)).toEqual(["Alice", "Bob", "Alice"]);
    expect(result.map((line) => line.hash)).toEqual([before, after, before]);
    expect(result.map((line) => line.lineNumber)).toEqual([1, 2, 3]);
  });

  it("reads ignored names with whitespace, newline and Unicode without refreshing an index", async () => {
    // keep.txt is not ignored, so ignored/ is listed file by file.
    writeFiles({
      ".gitignore": "ignored/*\n!ignored/keep.txt\nnode_modules/\n",
      "ignored/keep.txt": "kept",
      "node_modules/pkg/index.js": "dependency",
      ...Object.fromEntries(oddPaths.map((name) => [`ignored/${name}`, "ignored content"])),
    });
    // Wholly ignored directories (node_modules/, ignored/目录/) collapse to one entry.
    const expected = oddPaths.map((name) => `ignored/${name.includes("/") ? `${name.split("/")[0]}/` : name}`);
    expect((await service.getIgnoredFiles()).sort()).toEqual(["node_modules/", ...expected].sort());
  });

  it("honours status.showUntrackedFiles=no", async () => {
    writeFiles({ "draft.txt": "draft\n" });
    expect((await service.getStatus()).unstaged.map((file) => file.path)).toEqual(["draft.txt"]);
    fs.appendFileSync(path.join(repoRoot, ".git", "config"), "[status]\n\tshowUntrackedFiles = no\n");
    expect((await service.getStatus()).unstaged).toEqual([]);
  });

  it("shows complete untracked filenames and cached deletions in an index-free working tree", async () => {
    setHead(commit({ "tracked.txt": "head contents\n" }));
    writeFiles({ "tracked.txt": "working contents\n", "folder/one.txt": "one\n", "folder/two.txt": "two\n" });
    const status = await service.getStatus();
    expect(status.staged).toEqual([{ path: "tracked.txt", status: "deleted", staged: true }]);
    expect(status.unstaged.map((file) => file.path).sort()).toEqual(["folder/one.txt", "folder/two.txt", "tracked.txt"]);
    expect(await service.getWorkingDiff("tracked.txt", true)).toContain("-head contents");
    expect(await service.getWorkingDiff("tracked.txt", false)).toBe("");
  });

  it("rejects a stale selected-line preview before any apply or index creation", async () => {
    const first = commit({ "file.txt": "first version\n" });
    setHead(first);
    const preview = await service.getWorkingDiff("file.txt", true);
    const second = commit({ "file.txt": "second version\n" }, [first]);
    setHead(second);
    const artifactsBefore = fs.readdirSync(path.join(repoRoot, ".git")).sort();
    await expect(service.stageLines("file.txt", ["0:del:1"], true, preview)).rejects.toThrow("file changed since this preview");
    expect(fs.readdirSync(path.join(repoRoot, ".git")).sort()).toEqual(artifactsBefore);
    expect(service.getConsoleLog().every((entry) => entry.command.startsWith("git diff "))).toBe(true);
  });

  it("returns an empty conflict list from an index-free non-conflicted repository", async () => {
    setHead(commit({ "file.txt": "clean\n" }));
    expect(await service.getConflictFiles()).toEqual([]);
  });
});

describe("selective patches checked by real Git without application", () => {
  it.each([
    { title: "one added line", before: "a\nd\n", after: "a\nb\nc\nd\n", refs: ["0:add:2"], reverse: false },
    { title: "one unstaged added line", before: "a\nd\n", after: "a\nb\nc\nd\n", refs: ["0:add:2"], reverse: true },
    { title: "one deleted line", before: "a\nb\nc\nd\n", after: "a\nd\n", refs: ["0:del:2"], reverse: false },
    { title: "one unstaged deleted line", before: "a\nb\nc\nd\n", after: "a\nd\n", refs: ["0:del:2"], reverse: true },
    { title: "header-like content", before: "-- /dev/null\nkept\n", after: "++ /dev/null\nkept\n", refs: ["0:del:1", "0:add:1"], reverse: false },
    { title: "omitted EOF marker", before: "a\n", after: "a\nb\nc", refs: ["0:add:2"], reverse: false },
    { title: "partial newly created file", before: undefined, after: "one\ntwo\n", refs: ["0:add:1"], reverse: true },
    { title: "partial deleted file", before: "one\ntwo\n", after: undefined, refs: ["0:del:1"], reverse: false },
    { title: "retained EOF marker", before: "a\nb", after: "c\n", refs: ["0:del:1"], reverse: false },
    { title: "replacement with two EOF markers", before: "old", after: "new", refs: ["0:del:1", "0:add:1"], reverse: false },
    { title: "reverse omitted EOF marker", before: "a\nb", after: "a\nc\n", refs: ["0:add:2"], reverse: true },
    { title: "partial empty-file insertion", before: "", after: "one\ntwo\n", refs: ["0:add:1"], reverse: true },
    { title: "complete new-file removal", before: undefined, after: "one\ntwo\n", refs: ["0:add:1", "0:add:2"], reverse: true },
    { title: "complete deleted-file removal", before: "one\ntwo\n", after: undefined, refs: ["0:del:1", "0:del:2"], reverse: false },
    {
      title: "later hunk after an omitted insertion",
      before: Array.from({ length: 20 }, (_, i) => `line${i + 1}\n`).join(""),
      after: Array.from({ length: 20 }, (_, i) => i === 1 ? "line2\ninserted\n" : i === 17 ? "changed18\n" : `line${i + 1}\n`).join(""),
      refs: ["1:del:18", "1:add:19"], reverse: false,
    },
    {
      title: "reverse later hunk after an omitted insertion",
      before: Array.from({ length: 20 }, (_, i) => `line${i + 1}\n`).join(""),
      after: Array.from({ length: 20 }, (_, i) => i === 1 ? "line2\ninserted\n" : i === 17 ? "changed18\n" : `line${i + 1}\n`).join(""),
      refs: ["1:del:18", "1:add:19"], reverse: true,
    },
  ])("validates $title", async ({ before, after, refs, reverse }) => {
    const parent = commit(before === undefined ? {} : { "file.txt": before });
    const child = commit(after === undefined ? {} : { "file.txt": after }, [parent]);
    const fullDiff = await service.getCommitDiff(child, "file.txt");
    const patch = buildSelectivePatch(fullDiff, refs, reverse);
    const working = reverse ? after : before;
    if (working !== undefined) writeFiles({ "file.txt": working });
    realGit(["apply", "--check", ...(reverse ? ["--reverse"] : [])], patch);
    const absolute = path.join(repoRoot, "file.txt");
    if (working === undefined) expect(fs.existsSync(absolute)).toBe(false);
    else expect(fs.readFileSync(absolute, "utf8")).toBe(working);
  });
});

describe("GitService log refs (IntelliJ GitLogUtil.LOG_ALL / GitRefManager)", () => {
  it("classifies refs by namespace and leaves stash commits out of the log", async () => {
    const base = commit({ "log-refs.txt": "base\n" }, [], "Alice", "log refs base");
    const tip = commit({ "log-refs.txt": "tip\n" }, [base], "Alice", "log refs tip");
    const stash = commit({ "log-refs.txt": "stash\n" }, [tip], "Alice", "WIP on main: stash");
    const created = ["refs/heads/feature/slash", "refs/remotes/origin/main", "refs/tags/v-log", "refs/stash"];
    setHead(tip);
    realGit(["update-ref", "refs/heads/feature/slash", base]);
    realGit(["update-ref", "refs/remotes/origin/main", base]);
    realGit(["update-ref", "refs/tags/v-log", base]);
    realGit(["update-ref", "refs/stash", stash]);
    try {
      const { commits } = await service.getLog();
      expect(commits.some((c) => c.hash === stash)).toBe(false);
      const head = commits.find((c) => c.hash === tip)!;
      expect(head.refs).toEqual([{ name: "HEAD", type: "head" }, { name: "main", type: "local" }]);
      const refs = commits.find((c) => c.hash === base)!.refs;
      expect(refs).toContainEqual({ name: "feature/slash", type: "local" });
      expect(refs).toContainEqual({ name: "origin/main", type: "remote", remote: "origin" });
      expect(refs).toContainEqual({ name: "v-log", type: "tag" });
      expect(refs.some((ref) => ref.name.includes("stash"))).toBe(false);
    } finally {
      for (const ref of created) realGit(["update-ref", "-d", ref]);
    }
  });
});
