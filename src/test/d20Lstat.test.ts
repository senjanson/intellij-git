import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// D20 #6: whether a working tree entry exists is decided by lstat: a symbolic link (dangling, or
// pointing out of the repository) is an entry Git sees, whatever its target is.
const mocks = vi.hoisted(() => ({ info: [] as string[], errors: [] as string[], warnings: [] as string[], config: {} as Record<string, unknown> }));
vi.mock("vscode", () => ({
  EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} },
  workspace: {
    workspaceFolders: [],
    textDocuments: [],
    getConfiguration: () => ({ get: (key: string, fallback: unknown) => (key in mocks.config ? mocks.config[key] : fallback), update: async () => undefined }),
    onDidChangeTextDocument: () => ({ dispose() {} }),
    createFileSystemWatcher: () => ({ onDidChange: () => ({ dispose() {} }), onDidCreate: () => ({ dispose() {} }), onDidDelete: () => ({ dispose() {} }), dispose() {} }),
  },
  window: {
    showInformationMessage: async (message: string) => { mocks.info.push(message); return undefined; },
    showErrorMessage: async (message: string) => { mocks.errors.push(message); return undefined; },
    showWarningMessage: async (message: string, ...items: unknown[]) => {
      mocks.warnings.push(message);
      return items.includes("Delete") ? "Delete" : undefined;
    },
    withProgress: async (_options: unknown, task: () => unknown) => task(),
    createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
  },
  commands: { executeCommand: async () => undefined },
  env: { clipboard: { writeText: async () => undefined } },
  ProgressLocation: { Notification: 15 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  ViewColumn: { Active: -1, Beside: -2 },
  ThemeIcon: class { constructor(readonly id: string) {} },
  Uri: {
    file: (fsPath: string) => ({ scheme: "file", fsPath, path: fsPath, query: "", toString: () => `file://${fsPath}` }),
    joinPath: (...parts: Array<{ fsPath?: string } | string>) => ({ fsPath: parts.map((part) => (typeof part === "string" ? part : part.fsPath ?? "")).join("/") }),
  },
}));

import { GitService } from "../git/GitService";
import { CommitPanelProvider } from "../providers/CommitPanelProvider";
import { describePatchFiles } from "../providers/applyPatch";
import { suggestPatchFile } from "../providers/GitLogPanelProvider";
import { largeFileProblem } from "../git/commitChecks";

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

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

let base: string;
let repo: string;
let outside: string;
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d20-lstat-")));
  repo = path.join(base, "repo");
  outside = path.join(base, "outside.txt");
  fs.writeFileSync(outside, "OUTSIDE THE REPOSITORY\n");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(repo, "old.txt"), "x\n");
  fs.writeFileSync(path.join(repo, "o.txt"), "o\n");
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "init");
  mocks.info = []; mocks.errors = []; mocks.warnings = []; mocks.config = { enableStagingArea: false };
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

function provider(): any {
  const panel: any = new CommitPanelProvider({ fsPath: "/ext" } as any, new GitService(repo));
  panel._postMessage = () => undefined;
  return panel;
}

/** The link's own state: still a symbolic link to the same target, unversioned, and its target untouched. */
function expectLinkKept(name: string, target: string): void {
  const stat = fs.lstatSync(path.join(repo, name));
  expect(stat.isSymbolicLink()).toBe(true);
  expect(fs.readlinkSync(path.join(repo, name))).toBe(target);
  expect(git(repo, "status", "--porcelain", "--", name)).toBe(`?? ${name}`);
  expect(fs.readFileSync(outside, "utf8")).toBe("OUTSIDE THE REPOSITORY\n");
}

const LINKS: Array<[string, () => string]> = [
  ["a dangling symbolic link", () => "nowhere/missing.txt"],
  ["a symbolic link out of the repository", () => outside],
];

describe("D20 #6 a staged rename whose old path is a symbolic link again", () => {
  for (const [label, target] of LINKS) {
    it(`commits only the deletion of the old path when it is ${label}`, async () => {
      git(repo, "mv", "old.txt", "new.txt");
      fs.symlinkSync(target(), path.join(repo, "old.txt"));
      await provider()._handleMessage({ type: "commit", message: "move", amend: false, changes: ["new.txt"] });
      expect(mocks.errors).toEqual([]);
      expect(git(repo, "ls-tree", "--name-only", "HEAD").split("\n")).toEqual(["new.txt", "o.txt"]);
      expect(git(repo, "show", "--name-status", "--format=", "-M", "HEAD")).toMatch(/^R\d*\told\.txt\tnew\.txt$/);
      expect(git(repo, "ls-tree", "HEAD", "--", "old.txt")).toBe("");
      expectLinkKept("old.txt", target());
    });

    it(`Amend of an earlier commit (temporary index) leaves out the old path when it is ${label}`, async () => {
      git(repo, "commit", "-q", "--allow-empty", "-m", "later");
      const targetHash = git(repo, "rev-parse", "HEAD~1");
      git(repo, "mv", "old.txt", "new.txt");
      fs.symlinkSync(target(), path.join(repo, "old.txt"));
      await provider()._handleMessage({ type: "commit-amend-specific", targetHash, message: "init, fixed", changes: ["new.txt"] });
      expect(mocks.errors).toEqual([]);
      expect(git(repo, "log", "-1", "--format=%s")).toBe("amend! init");
      expect(git(repo, "ls-tree", "--name-only", "HEAD").split("\n")).toEqual(["new.txt", "o.txt"]);
      expectLinkKept("old.txt", target());
    });
  }
});

describe("D20 #6 other decisions about working tree entries", () => {
  it("Delete of an unversioned dangling link deletes the link (and only the link for one leading out)", async () => {
    fs.symlinkSync("nowhere/missing.txt", path.join(repo, "dangling"));
    fs.symlinkSync(outside, path.join(repo, "out"));
    await provider()._handleMessage({ type: "delete-files", paths: ["dangling", "out"] });
    expect(mocks.errors).toEqual([]);
    expect(fs.lstatSync(path.join(repo, "dangling"), { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.lstatSync(path.join(repo, "out"), { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.readFileSync(outside, "utf8")).toBe("OUTSIDE THE REPOSITORY\n");
  });

  it("Apply Patch: a symbolic link (even dangling) is the base of its patch, and a new file's path is taken by one", () => {
    fs.symlinkSync("nowhere/a", path.join(repo, "link"));
    git(repo, "add", "link"); git(repo, "commit", "-qm", "link");
    const change = [
      "diff --git a/link b/link", "index 0000001..0000002 120000", "--- a/link", "+++ b/link",
      "@@ -1 +1 @@", "-nowhere/a", "\\ No newline at end of file", "+nowhere/b", "\\ No newline at end of file", "",
    ].join("\n");
    fs.symlinkSync("nowhere/c", path.join(repo, "taken"));
    const added = [
      "diff --git a/taken b/taken", "new file mode 100644", "index 0000000..0000003", "--- /dev/null", "+++ b/taken",
      "@@ -0,0 +1 @@", "+new", "",
    ].join("\n");
    expect(describePatchFiles(repo, change + added)).toEqual([
      { path: "link", oldPath: undefined, status: "modified", valid: true },
      { path: "taken", oldPath: undefined, status: "added", valid: false },
    ]);
  });

  it("Create Patch: a dangling link takes the suggested file name (writing to it would create its target)", () => {
    const directory = path.join(base, "patches");
    fs.mkdirSync(directory);
    fs.symlinkSync(path.join(base, "elsewhere", "created.patch"), path.join(directory, "message.patch"));
    expect(suggestPatchFile(directory, "message")).toBe(path.join(directory, "message_1.patch"));
  });

  it("the large file check measures a symbolic link, not its target (Git commits the link's text)", async () => {
    fs.writeFileSync(outside, Buffer.alloc(2 * 1024 * 1024, 1));
    fs.symlinkSync(outside, path.join(repo, "big-link"));
    const problem = await largeFileProblem([{ service: new GitService(repo), changes: [{ path: "big-link", status: "added" } as any] }], 1);
    expect(problem).toBeUndefined();
    fs.writeFileSync(path.join(repo, "big.bin"), Buffer.alloc(2 * 1024 * 1024, 1));
    expect(await largeFileProblem([{ service: new GitService(repo), changes: [{ path: "big.bin", status: "added" } as any] }], 1)).toBeDefined();
  });

  it("a working tree path below a dangling link is refused, not resolved past it", async () => {
    fs.symlinkSync(path.join(base, "gone-dir"), path.join(repo, "d"));
    const service = new GitService(repo);
    const head = git(repo, "rev-parse", "HEAD");
    await expect(service.getFileFromRevision(head, "o.txt", "d/o.txt")).rejects.toThrow(/broken symbolic link/);
    expect(fs.existsSync(path.join(base, "gone-dir"))).toBe(false);
  });
});
