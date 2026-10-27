import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// A workspace folder below the repository root (IntelliJ: the project
// directory inside a VCS root). Real Git in throwaway repositories.
const workspace = vi.hoisted(() => ({ folders: [] as string[] }));
vi.mock("vscode", () => ({
  workspace: {
    get workspaceFolders() { return workspace.folders.map((fsPath) => ({ uri: { fsPath } })); },
    getWorkspaceFolder: (uri: { fsPath: string }) => {
      const folder = workspace.folders.find((root) => uri.fsPath === root || uri.fsPath.startsWith(root + path.sep));
      return folder ? { uri: { fsPath: folder } } : undefined;
    },
  },
  window: { activeTextEditor: undefined },
}));

import { findRepositoryRoot } from "../git/GitPaths";
import { GitServiceManager } from "../git/GitServiceManager";
import { ChangelistManager } from "../git/ChangelistManager";
import { ShelfManager } from "../git/ShelfManager";

let base: string;
let outer: string;
let app: string;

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
  // os.tmpdir() is a symbolic link on macOS (/var -> /private/var): Git
  // prints the resolved path, the workspace keeps this spelling.
  base = fs.mkdtempSync(path.join(os.tmpdir(), "repo-root-"));
  outer = path.join(base, "outer");
  app = path.join(outer, "app");
  fs.mkdirSync(app, { recursive: true });
  git(outer, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(outer, "package.json"), "root\n");
  fs.writeFileSync(path.join(app, "package.json"), "app\n");
  fs.writeFileSync(path.join(app, "a.txt"), "a\n");
  git(outer, "add", "-A");
  git(outer, "commit", "-qm", "initial");
  workspace.folders = [app];
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("A workspace folder below the repository root", () => {
  it("belongs to the repository root, spelled like the folder", () => {
    expect(findRepositoryRoot(app)).toBe(outer);
    expect(findRepositoryRoot(outer)).toBe(outer);
    expect(findRepositoryRoot(base)).toBeUndefined();
  });

  it("runs Git at the root: one service for every folder of the repository", () => {
    const other = path.join(outer, "other");
    fs.mkdirSync(other);
    workspace.folders = [app, other];
    const manager = new GitServiceManager();
    const service = manager.getGitService();
    expect(service.workspaceRoot).toBe(outer);
    expect(manager.getGitServiceByRoot(other)).toBe(service);
    // Panels send the service's root back; it selects that repository.
    manager.setPreferredWorkspaceRoot(outer);
    expect(manager.resolveWorkspaceRoot()).toBe(outer);
    expect(manager.getGitService()).toBe(service);
  });

  it("rolls back, stages and diffs the file the status names, not a namesake below the folder", async () => {
    const service = new GitServiceManager().getGitService();
    fs.writeFileSync(path.join(outer, "package.json"), "root changed\n");
    fs.writeFileSync(path.join(app, "package.json"), "app changed\n");
    fs.writeFileSync(path.join(app, "a.txt"), "a changed\n");
    const { unstaged } = await service.getStatus();
    expect(unstaged.map((file) => file.path).sort()).toEqual(["app/a.txt", "app/package.json", "package.json"]);

    await service.revertUnstagedFiles(["package.json"]);
    expect(fs.readFileSync(path.join(outer, "package.json"), "utf8")).toBe("root\n");
    expect(fs.readFileSync(path.join(app, "package.json"), "utf8")).toBe("app changed\n");

    await service.stageFiles(["app/a.txt"]);
    expect(git(outer, "diff", "--cached", "--name-only")).toBe("app/a.txt");
    expect(await service.getWorkingDiff("app/package.json", false)).toContain("+app changed");
  });

  it("ignores a file in the root's .gitignore", async () => {
    const service = new GitServiceManager().getGitService();
    fs.writeFileSync(path.join(app, "new.log"), "x\n");
    await service.ignoreFile("app/new.log");
    expect(fs.existsSync(path.join(app, ".gitignore"))).toBe(false);
    expect(git(outer, "check-ignore", "app/new.log")).toBe("app/new.log");
  });
});

describe("A folder outside any repository", () => {
  it("gets no .git directory from changelists or shelves", async () => {
    const plain = path.join(base, "plain");
    fs.mkdirSync(plain);
    const changelists = new ChangelistManager(plain);
    changelists.create("Later");
    expect(changelists.getAll().map((list) => list.name)).toEqual(["Changes", "Later"]);
    const shelf = new ShelfManager({ workspaceRoot: plain } as any, plain);
    expect(shelf.getEntries()).toEqual([]);
    await expect(shelf.shelveFiles(["a.txt"], "x")).rejects.toThrow("Git repository");
    expect(fs.existsSync(path.join(plain, ".git"))).toBe(false);
  });
});
