import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// Several Git roots in one workspace (IntelliJ VcsRootDetector, GitStagePanel with
// several roots): a folder outside Git holding repositories, one with a submodule.
const mocks = vi.hoisted(() => ({
  folders: [] as string[],
  activeFile: undefined as string | undefined,
  info: [] as string[],
  errors: [] as string[],
  commands: [] as unknown[][],
  config: {} as Record<string, unknown>,
}));
vi.mock("vscode", () => ({
  EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} },
  workspace: {
    get workspaceFolders() { return mocks.folders.map((fsPath) => ({ uri: { fsPath } })); },
    // The innermost folder holding the file, like VS Code's.
    getWorkspaceFolder: (uri: { fsPath: string }) => {
      const folder = mocks.folders.filter((root) => uri.fsPath === root || uri.fsPath.startsWith(root + path.sep))
        .sort((x, y) => y.length - x.length)[0];
      return folder ? { uri: { fsPath: folder } } : undefined;
    },
    getConfiguration: () => ({ get: (key: string, fallback: unknown) => (key in mocks.config ? mocks.config[key] : fallback) }),
  },
  window: {
    get activeTextEditor() {
      return mocks.activeFile ? { document: { uri: { fsPath: mocks.activeFile } } } : undefined;
    },
    showInformationMessage: (message: string) => { mocks.info.push(message); },
    showErrorMessage: (message: string) => { mocks.errors.push(message); },
    showWarningMessage: async () => undefined,
  },
  commands: { executeCommand: async (...args: unknown[]) => { mocks.commands.push(args); } },
  ViewColumn: { Beside: -2 },
  Uri: {
    joinPath: (...parts: Array<{ fsPath?: string } | string>) => ({
      fsPath: parts.map((part) => (typeof part === "string" ? part : (part.fsPath ?? ""))).join("/"),
    }),
    file: (fsPath: string) => ({ scheme: "file", fsPath, path: fsPath, query: "" }),
    from: (parts: { scheme: string; path: string; query: string }) => ({ ...parts, fsPath: parts.path }),
  },
}));

import { ignoreRuleFiles, innermostRepositoryRoot, isGitRootDirectory, isIgnoredInRepository, scanRepositoryRoots } from "../git/GitPaths";
import { GitServiceManager } from "../git/GitServiceManager";
import { GitService } from "../git/GitService";
import { CommitPanelProvider, CommitProject, shortRootNames } from "../providers/CommitPanelProvider";
import { GitFileContentProvider } from "../providers/GitFileContentProvider";

let base: string;
let ws: string;
let a: string;
let b: string;
let core: string;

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

function repo(dir: string, files: Record<string, string>, branch = "main"): void {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", branch);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "initial");
}

beforeEach(() => {
  // Watching the ignore rule files outside the workspace is the subject of one test only.
  vi.spyOn(GitServiceManager.prototype as any, "_watchIgnoreRuleFiles").mockResolvedValue(true);
  base = fs.mkdtempSync(path.join(os.tmpdir(), "multi-root-"));
  ws = path.join(base, "ws");
  a = path.join(ws, "a");
  b = path.join(ws, "b");
  core = path.join(b, "libs", "core");
  fs.mkdirSync(ws);
  fs.writeFileSync(path.join(ws, "NOTES.txt"), "not in Git\n");
  repo(a, { "README.md": "a\n" });
  repo(path.join(base, "core-src"), { "core.txt": "core\n" }, "core-dev");
  repo(b, { "README.md": "b\n" });
  git(b, "-c", "protocol.file.allow=always", "submodule", "add", "-q", path.join(base, "core-src"), "libs/core");
  git(b, "commit", "-qm", "add core");
  // Repositories IntelliJ does not look for (registry vcs.root.detector.ignore.pattern, excluded node_modules).
  repo(path.join(ws, ".hidden", "h"), { "h.txt": "h\n" });
  repo(path.join(ws, "node_modules", "dep"), { "dep.txt": "dep\n" });
  mocks.folders = [ws];
  mocks.activeFile = undefined;
  mocks.info = [];
  mocks.errors = [];
  mocks.commands = [];
  mocks.config = {};
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

describe("VcsRootDetector: roots below the workspace folders", () => {
  it("finds nested repositories and submodules, skipping hidden directories and node_modules", async () => {
    expect(await scanRepositoryRoots(ws)).toEqual([a, b, core]);
    expect(isGitRootDirectory(core)).toBe(true);
    expect(isGitRootDirectory(ws)).toBe(false);
  });

  it("maps a file to the innermost root that holds it", () => {
    expect(innermostRepositoryRoot(path.join(core, "core.txt"), ws)).toBe(core);
    expect(innermostRepositoryRoot(path.join(b, "README.md"), ws)).toBe(b);
    expect(innermostRepositoryRoot(path.join(ws, "NOTES.txt"), ws)).toBeUndefined();
    expect(innermostRepositoryRoot(path.join(ws, "node_modules", "dep", "dep.txt"), ws)).toBeUndefined();
  });

  it("gives every root its own service and follows the innermost root of the active file", async () => {
    const manager = new GitServiceManager();
    const changed = vi.fn();
    manager.onDidChangeRepositoryRoots(changed);
    await manager.detectRepositoryRoots();
    expect(changed).toHaveBeenCalledTimes(1);
    await manager.detectRepositoryRoots();
    expect(changed).toHaveBeenCalledTimes(1);

    expect(manager.getRepositoryRoots()).toEqual([a, b, core]);
    expect(manager.getProjectBase()).toBe(ws);
    // The folder itself is no repository: commands use the first root below it.
    expect(manager.getActiveGitService().workspaceRoot).toBe(a);
    expect(manager.getGitService({ fsPath: path.join(core, "core.txt") } as any).workspaceRoot).toBe(core);
    expect(manager.getGitService({ fsPath: path.join(b, "README.md") } as any).workspaceRoot).toBe(b);

    manager.setPreferredWorkspaceRootForUri({ fsPath: path.join(core, "core.txt") } as any);
    expect(manager.getActiveGitService().workspaceRoot).toBe(core);
    manager.setPreferredWorkspaceRootForUri({ fsPath: path.join(b, "README.md") } as any);
    expect(manager.getActiveGitService().workspaceRoot).toBe(b);
  });

  it("does not register a repository whose directory the repository above ignores (VcsRootErrorsHandler)", async () => {
    // b ignores ref/ (a reference checkout) and deps/; a repository below deps/ is ignored with it.
    const ref = path.join(b, "ref");
    const deep = path.join(b, "deps", "lib", "inner");
    fs.writeFileSync(path.join(b, ".gitignore"), "ref/\ndeps/\n");
    git(b, "add", ".gitignore");
    git(b, "commit", "-qm", "ignore ref and deps");
    repo(ref, { "Ref.java": "class Ref {}\n" });
    repo(deep, { "inner.txt": "inner\n" });
    fs.writeFileSync(path.join(ref, "Ref.java"), "class Ref { int changed; }\n");
    expect((await scanRepositoryRoots(ws)).sort()).toEqual([a, b, deep, core, ref].sort());

    const manager = new GitServiceManager();
    await manager.detectRepositoryRoots();
    // Its changes are no project changes: the roots, and so the Commit view and the Log, leave it out.
    expect(manager.getRepositoryRoots()).toEqual([a, b, core]);
    // Its files belong to the repository above, which ignores them.
    expect(manager.getGitService({ fsPath: path.join(ref, "Ref.java") } as any).workspaceRoot).toBe(b);
    manager.setPreferredWorkspaceRootForUri({ fsPath: path.join(deep, "inner.txt") } as any);
    expect(manager.getActiveGitService().workspaceRoot).toBe(b);
    // Not ignored any more: the next detection registers it.
    fs.writeFileSync(path.join(b, ".gitignore"), "deps/\n");
    await manager.detectRepositoryRoots();
    expect(manager.getRepositoryRoots()).toEqual([a, b, core, ref].sort());
    expect(manager.getGitService({ fsPath: path.join(ref, "Ref.java") } as any).workspaceRoot).toBe(ref);
  });

  it("moves a selection made before the detection off a repository that turns out to be no root", async () => {
    const ref = path.join(b, "ref");
    fs.writeFileSync(path.join(b, ".gitignore"), "ref/\n");
    repo(ref, { "Ref.java": "class Ref {}\n" });
    const manager = new GitServiceManager();
    const changed = vi.fn();
    manager.onDidChangeRepositoryRoots(changed);
    // The active file at startup, before the roots are known.
    manager.setPreferredWorkspaceRootForUri({ fsPath: path.join(ref, "Ref.java") } as any);
    expect(manager.getActiveGitService().workspaceRoot).toBe(ref);
    await manager.detectRepositoryRoots();
    expect(manager.getRepositoryRoots()).not.toContain(ref);
    expect(manager.getActiveGitService().workspaceRoot).toBe(b);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("keeps a workspace folder's own repository a root even where the folder above ignores it", async () => {
    // Folders b and b/ref, b ignoring ref/: ref was added explicitly, it is the project's root.
    const ref = path.join(b, "ref");
    fs.writeFileSync(path.join(b, ".gitignore"), "ref/\n");
    repo(ref, { "Ref.java": "class Ref {}\n" });
    mocks.folders = [b, ref];
    const file = { fsPath: path.join(ref, "Ref.java") } as any;
    const manager = new GitServiceManager();
    manager.setPreferredWorkspaceRootForUri(file);
    await manager.detectRepositoryRoots();
    expect(manager.getRepositoryRoots()).toEqual([b, core, ref].sort());
    // Never recorded as a repository that is no root (the list and the routing could disagree).
    expect((manager as any)._unregisteredRoots.has(ref)).toBe(false);
    // The current repository and the file's agree: commands without a file run in ref.
    expect(manager.getGitService(file).workspaceRoot).toBe(ref);
    expect(manager.getActiveGitService().workspaceRoot).toBe(ref);
  });

  it("decides again after the index changes: a submodule no longer tracked can be ignored", async () => {
    fs.writeFileSync(path.join(b, ".gitignore"), "libs/\n");
    const manager = new GitServiceManager();
    await manager.detectRepositoryRoots();
    // Tracked (a submodule): never ignored.
    expect(manager.getRepositoryRoots()).toContain(core);
    git(b, "rm", "-q", "--cached", "libs/core");
    await manager.reevaluateRepositoryRoots();
    expect(manager.getRepositoryRoots()).not.toContain(core);
    git(b, "reset", "-q", "HEAD", "--", "libs/core");
    await manager.reevaluateRepositoryRoots();
    expect(manager.getRepositoryRoots()).toContain(core);
  });

  it("decides again after the repository's core.excludesFile changes", async () => {
    const ref = path.join(b, "ref");
    repo(ref, { "Ref.java": "class Ref {}\n" });
    const manager = new GitServiceManager();
    await manager.detectRepositoryRoots();
    expect(manager.getRepositoryRoots()).toContain(ref);
    const excludes = path.join(base, "excludes");
    fs.writeFileSync(excludes, "ref/\n");
    git(b, "config", "core.excludesFile", excludes);
    await manager.reevaluateRepositoryRoots();
    expect(manager.getRepositoryRoots()).not.toContain(ref);
  });

  it("follows the global ignore rules outside the workspace without a status load", async () => {
    const ref = path.join(b, "ref");
    repo(ref, { "Ref.java": "class Ref {}\n" });
    const home = path.join(base, "home");
    fs.mkdirSync(home);
    const globalConfig = path.join(home, "gitconfig");
    const excludes = path.join(home, "global-ignore");
    fs.writeFileSync(globalConfig, "");
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    vi.restoreAllMocks();
    const manager = new GitServiceManager();
    try {
      await manager.detectRepositoryRoots();
      expect(manager.getRepositoryRoots()).toContain(ref);
      const changed = vi.fn();
      manager.onDidChangeRepositoryRoots(changed);
      // The files are polled once a second.
      const until = async (done: () => boolean, write: () => void) => {
        write();
        for (let i = 0; i < 100 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 100));
      };
      // The global config names an excludes file that ignores ref/: no call, only the watchers.
      fs.writeFileSync(excludes, "ref/\n");
      await until(() => !manager.getRepositoryRoots().includes(ref),
        () => fs.writeFileSync(globalConfig, `[core]\n\texcludesFile = ${excludes}\n`));
      expect(manager.getRepositoryRoots()).not.toContain(ref);
      // The excludes file itself changes.
      await until(() => manager.getRepositoryRoots().includes(ref), () => fs.writeFileSync(excludes, "other/\n"));
      expect(manager.getRepositoryRoots()).toContain(ref);
      expect(changed).toHaveBeenCalledTimes(2);
    } finally {
      manager.dispose();
      process.env.GIT_CONFIG_GLOBAL = os.devNull;
    }
  });

  it("routes the choice with the roots of the moment: an update registering a repository again brings it back", async () => {
    // An update found ref ignored (published, superseded or not), a later one registers it again.
    const ref = path.join(b, "ref");
    fs.writeFileSync(path.join(b, ".gitignore"), "ref/\n");
    repo(ref, { "Ref.java": "class Ref {}\n" });
    const file = { fsPath: path.join(ref, "Ref.java") } as any;
    const manager = new GitServiceManager();
    manager.setPreferredWorkspaceRootForUri(file);
    await manager.detectRepositoryRoots();
    expect(manager.getActiveGitService().workspaceRoot).toBe(b);
    fs.writeFileSync(path.join(b, ".gitignore"), "");
    await manager.reevaluateRepositoryRoots();
    expect(manager.getGitService(file).workspaceRoot).toBe(ref);
    expect(manager.getActiveGitService().workspaceRoot).toBe(ref);
  });

  it("keeps a repository's decision when Git cannot tell (a broken config)", async () => {
    const ref = path.join(b, "ref");
    fs.writeFileSync(path.join(b, ".gitignore"), "ref/\n");
    repo(ref, { "Ref.java": "class Ref {}\n" });
    const manager = new GitServiceManager();
    await manager.detectRepositoryRoots();
    expect(manager.getRepositoryRoots()).not.toContain(ref);
    const config = path.join(b, ".git", "config");
    const valid = fs.readFileSync(config, "utf8");
    fs.writeFileSync(config, valid + "[broken\n");
    GitServiceManager.ignoreRulesRetryMs = 200;
    try {
      await manager.reevaluateRepositoryRoots();
      // Not "not ignored": ref stays out.
      expect(manager.getRepositoryRoots()).not.toContain(ref);
      // Undecided: the update runs again until Git answers (no status load, no call here).
      fs.writeFileSync(path.join(b, ".gitignore"), "");
      fs.writeFileSync(config, valid);
      for (let i = 0; i < 50 && !manager.getRepositoryRoots().includes(ref); i++) await new Promise((resolve) => setTimeout(resolve, 100));
      expect(manager.getRepositoryRoots()).toContain(ref);
    } finally {
      fs.writeFileSync(config, valid);
      GitServiceManager.ignoreRulesRetryMs = 5000;
      manager.dispose();
    }
  });

  it("runs again while check-ignore alone cannot answer (a damaged index, the config readable)", async () => {
    const ref = path.join(b, "ref");
    fs.writeFileSync(path.join(b, ".gitignore"), "ref/\n");
    repo(ref, { "Ref.java": "class Ref {}\n" });
    const manager = new GitServiceManager();
    await manager.detectRepositoryRoots();
    expect(manager.getRepositoryRoots()).not.toContain(ref);
    const index = path.join(b, ".git", "index");
    const valid = fs.readFileSync(index);
    GitServiceManager.ignoreRulesRetryMs = 200;
    try {
      fs.writeFileSync(index, "garbage");
      await manager.reevaluateRepositoryRoots();
      expect(manager.getRepositoryRoots()).not.toContain(ref);
      expect((manager as any)._retry).toBeDefined();
      fs.writeFileSync(path.join(b, ".gitignore"), "");
      fs.writeFileSync(index, valid);
      for (let i = 0; i < 50 && !manager.getRepositoryRoots().includes(ref); i++) await new Promise((resolve) => setTimeout(resolve, 100));
      expect(manager.getRepositoryRoots()).toContain(ref);
    } finally {
      fs.writeFileSync(index, valid);
      GitServiceManager.ignoreRulesRetryMs = 5000;
      manager.dispose();
    }
  });

  it("recovers from a config broken from the start, and from a new include of a broken file", async () => {
    const ref = path.join(b, "ref");
    repo(ref, { "Ref.java": "class Ref {}\n" });
    const home = path.join(base, "home");
    fs.mkdirSync(home);
    const globalConfig = path.join(home, "gitconfig");
    const excludes = path.join(home, "global-ignore");
    const included = path.join(home, "new.inc");
    fs.writeFileSync(excludes, "ref/\n");
    // Broken before the first update: no watcher was set up from an earlier one.
    fs.writeFileSync(globalConfig, "[broken\n");
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    vi.restoreAllMocks();
    GitServiceManager.ignoreRulesRetryMs = 60_000;
    const manager = new GitServiceManager();
    const until = async (done: () => boolean, write: () => void) => {
      write();
      for (let i = 0; i < 100 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    };
    try {
      await manager.detectRepositoryRoots();
      expect(manager.getRepositoryRoots()).toContain(ref);
      // Repaired with core.excludesFile: the global config was watched though Git could not read it.
      await until(() => !manager.getRepositoryRoots().includes(ref),
        () => fs.writeFileSync(globalConfig, `[core]\n\texcludesFile = ${excludes}\n`));
      expect(manager.getRepositoryRoots()).not.toContain(ref);
      // A new include of a broken file: Git names no file; the retry finds the repaired one.
      fs.writeFileSync(globalConfig, "");
      await until(() => manager.getRepositoryRoots().includes(ref), () => undefined);
      expect(manager.getRepositoryRoots()).toContain(ref);
      GitServiceManager.ignoreRulesRetryMs = 300;
      fs.writeFileSync(included, "[broken\n");
      await until(() => (manager as any)._retry !== undefined, () => fs.writeFileSync(globalConfig, `[include]\n\tpath = ${included}\n`));
      expect((manager as any)._retry).toBeDefined();
      await until(() => !manager.getRepositoryRoots().includes(ref),
        () => fs.writeFileSync(included, `[core]\n\texcludesFile = ${excludes}\n`));
      expect(manager.getRepositoryRoots()).not.toContain(ref);
      // Decided again: no retry left.
      expect((manager as any)._retry).toBeUndefined();
    } finally {
      manager.dispose();
      GitServiceManager.ignoreRulesRetryMs = 5000;
      process.env.GIT_CONFIG_GLOBAL = os.devNull;
    }
  });

  it("lists the config files a config includes, empty or not created yet", async () => {
    const home = path.join(base, "home");
    fs.mkdirSync(home);
    const globalConfig = path.join(home, "gitconfig");
    fs.writeFileSync(path.join(home, "empty.inc"), "");
    fs.writeFileSync(globalConfig, "[include]\n\tpath = empty.inc\n[includeIf \"gitdir:/nowhere/\"]\n\tpath = later/to-be.inc\n");
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    try {
      const rules = await ignoreRuleFiles(b);
      expect(rules.complete).toBe(true);
      expect(rules.files).toEqual(expect.arrayContaining([globalConfig, path.join(home, "empty.inc"), path.join(home, "later", "to-be.inc")]));
      // A config Git cannot read: partial, with the files known without Git (the way back).
      fs.writeFileSync(globalConfig, "[broken\n");
      const broken = await ignoreRuleFiles(b);
      expect(broken.complete).toBe(false);
      expect(broken.files).toContain(globalConfig);
    } finally {
      process.env.GIT_CONFIG_GLOBAL = os.devNull;
    }
  });

  it("follows an included config file and keeps watching while the config cannot be read", async () => {
    const ref = path.join(b, "ref");
    repo(ref, { "Ref.java": "class Ref {}\n" });
    const home = path.join(base, "home");
    fs.mkdirSync(home);
    const globalConfig = path.join(home, "gitconfig");
    const included = path.join(home, "empty.inc");
    const excludes = path.join(home, "global-ignore");
    fs.writeFileSync(excludes, "ref/\n");
    fs.writeFileSync(included, "");
    fs.writeFileSync(globalConfig, `[include]\n\tpath = ${included}\n`);
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    vi.restoreAllMocks();
    const manager = new GitServiceManager();
    const until = async (done: () => boolean, write: () => void) => {
      write();
      for (let i = 0; i < 100 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    };
    try {
      await manager.detectRepositoryRoots();
      expect(manager.getRepositoryRoots()).toContain(ref);
      // The empty included file gets core.excludesFile: only its watcher can tell.
      await until(() => !manager.getRepositoryRoots().includes(ref),
        () => fs.writeFileSync(included, `[core]\n\texcludesFile = ${excludes}\n`));
      expect(manager.getRepositoryRoots()).not.toContain(ref);
      // Broken, then repaired without the setting: the watchers survived the broken config.
      fs.writeFileSync(included, "[broken\n");
      await manager.reevaluateRepositoryRoots();
      expect(manager.getRepositoryRoots()).not.toContain(ref);
      await until(() => manager.getRepositoryRoots().includes(ref), () => fs.writeFileSync(included, ""));
      expect(manager.getRepositoryRoots()).toContain(ref);
    } finally {
      manager.dispose();
      process.env.GIT_CONFIG_GLOBAL = os.devNull;
    }
  });

  it("dispose ends the updates: none queued or published after it, no file watched again", async () => {
    const ref = path.join(b, "ref");
    repo(ref, { "Ref.java": "class Ref {}\n" });
    vi.restoreAllMocks();
    const manager = new GitServiceManager();
    const changed = vi.fn();
    manager.onDidChangeRepositoryRoots(changed);
    const watch = (GitServiceManager.prototype as any)._watchIgnoreRuleFiles;
    // Disposed while the rule files are being read.
    vi.spyOn(manager as any, "_watchIgnoreRuleFiles").mockImplementation(function (this: any, holders: unknown) {
      const reading = watch.call(this, holders);
      manager.dispose();
      return reading;
    });
    await manager.detectRepositoryRoots();
    expect((manager as any)._ruleWatchers.size).toBe(0);
    const update = vi.spyOn(manager as any, "_updateRoots");
    await manager.reevaluateRepositoryRoots();
    await manager.detectRepositoryRoots();
    expect(update).not.toHaveBeenCalled();
    // Disposed during a scan: its result is not published.
    const other = new GitServiceManager();
    const otherChanged = vi.fn();
    other.onDidChangeRepositoryRoots(otherChanged);
    const scanning = other.detectRepositoryRoots();
    other.dispose();
    await scanning;
    expect(otherChanged).not.toHaveBeenCalled();
    expect(other.getRepositoryRoots()).not.toContain(ref);
  });

  it("runs one update at a time; requests made meanwhile share the one queued", async () => {
    const manager = new GitServiceManager();
    const update = vi.spyOn(manager as any, "_updateRoots");
    const first = manager.detectRepositoryRoots();
    await Promise.resolve();
    await Promise.resolve();
    // The scan runs: five requests meanwhile share one update behind it.
    await Promise.all([first, ...[1, 2, 3, 4, 5].map(() => manager.reevaluateRepositoryRoots())]);
    expect(update.mock.calls).toEqual([[true], [false]]);
    // Requests made together share one; a scan asked by any of them is done.
    await Promise.all([manager.reevaluateRepositoryRoots(), manager.detectRepositoryRoots(), manager.reevaluateRepositoryRoots()]);
    expect(update.mock.calls.slice(2)).toEqual([[true]]);
  });

  it("checks a directory named like pathspec magic as that directory", async () => {
    const colon = path.join(b, ":ref");
    repo(colon, { "c.txt": "c\n" });
    fs.writeFileSync(path.join(b, ".gitignore"), ":ref/\n");
    expect(await isIgnoredInRepository(b, colon)).toBe(true);
    fs.writeFileSync(path.join(b, ".gitignore"), "ref/\n");
    expect(await isIgnoredInRepository(b, colon)).toBe(false);
    const manager = new GitServiceManager();
    await manager.detectRepositoryRoots();
    expect(manager.getRepositoryRoots()).toContain(colon);
  });

  it("names roots by their directory, extended with parents on a clash", () => {
    const names = shortRootNames(["/x/one/core", "/x/two/core", "/x/app"]);
    expect([...names.values()]).toEqual(["one/core", "two/core", "app"]);
  });
});

describe("Commit view with several roots", () => {
  async function setup() {
    const manager = new GitServiceManager();
    await manager.detectRepositoryRoots();
    const project = (): CommitProject => ({
      base: manager.getProjectBase()!,
      roots: manager.getRepositoryRoots(),
      folders: manager.getAllWorkspaceRoots(),
      service: (root) => manager.getGitServiceByRoot(root),
    });
    const provider = new CommitPanelProvider(
      { fsPath: "/extension" } as any,
      manager.getActiveGitService(),
      () => manager.getActiveGitService(),
    );
    provider.setProject(project);
    const posted: any[] = [];
    let onMessage: ((msg: any) => Promise<void>) | undefined;
    provider.resolveWebviewView({
      onDidDispose: () => undefined,
      webview: {
        options: {},
        html: "",
        postMessage: (msg: any) => { posted.push(msg); return Promise.resolve(true); },
        onDidReceiveMessage: (handler: any) => { onMessage = handler; return { dispose() {} }; },
        asWebviewUri: (value: any) => value,
      },
    } as any, {} as any, {} as any);
    const send = async (msg: any) => { await onMessage!({ workspaceRoot: ws, ...msg }); };
    await send({ type: "webview-ready" });
    const status = () => [...posted].reverse().find((msg) => msg.type === "staged-files-updated");
    return { manager, provider, posted, send, status };
  }

  beforeEach(() => {
    fs.appendFileSync(path.join(a, "README.md"), "a change\n");
    fs.appendFileSync(path.join(b, "README.md"), "b change\n");
    fs.appendFileSync(path.join(core, "core.txt"), "core change\n");
    // A repository inside `a` that is no submodule: its files are not `a`'s.
    repo(path.join(a, "vendor2", "n"), { "n.txt": "n\n" });
  });

  it("lists the changes of every root by path from the project directory, with each root's branch", async () => {
    const { posted, status } = await setup();
    expect(posted.find((msg) => msg.type === "commit-repository-changed")?.workspaceRoot).toBe(ws);
    const update = status();
    expect(update.roots).toEqual([
      { path: "a", name: "a", branch: "main", color: 0 },
      { path: "a/vendor2/n", name: "n", branch: "main", color: 1 },
      { path: "b", name: "b", branch: "main", color: 2 },
      { path: "b/libs/core", name: "core", branch: "core-dev", color: 3 },
    ]);
    const unstaged = update.unstaged.map((file: any) => file.path).sort();
    // The submodule's own change stays with its parent; the nested repository is not untracked in `a`.
    expect(unstaged).toEqual(["a/README.md", "b/README.md", "b/libs/core", "b/libs/core/core.txt"]);
  });

  it("stages each file in its own repository", async () => {
    const { send } = await setup();
    await send({ type: "stage-files", paths: ["a/README.md", "b/libs/core/core.txt"], requestId: 7 });
    expect(git(a, "diff", "--cached", "--name-only")).toBe("README.md");
    expect(git(core, "diff", "--cached", "--name-only")).toBe("core.txt");
    expect(git(b, "diff", "--cached", "--name-only")).toBe("");
  });

  it("answers a diff request with the path the view asked for", async () => {
    const { send, posted } = await setup();
    await send({ type: "get-file-diff", path: "b/libs/core/core.txt", staged: false, requestId: 3 });
    const loaded = posted.find((msg) => msg.type === "file-diff-loaded");
    expect(loaded.filePath).toBe("b/libs/core/core.txt");
    expect(loaded.diff).toContain("+core change");
  });

  it("commits the same message in every checked root with staged changes and reports them together", async () => {
    const { send } = await setup();
    await send({ type: "stage-files", paths: ["a/README.md", "b/README.md", "b/libs/core/core.txt"] });
    await send({ type: "commit", message: "together", amend: false, roots: ["a", "b/libs/core"] });
    expect(git(a, "log", "-1", "--format=%s")).toBe("together");
    expect(git(core, "log", "-1", "--format=%s")).toBe("together");
    // `b` was unchecked: its staged change stays.
    expect(git(b, "log", "-1", "--format=%s")).toBe("add core");
    expect(git(b, "diff", "--cached", "--name-only")).toBe("README.md");
    expect(mocks.info).toContain("Committed 'a', 'core': together");
  });

  it("Commit and Push… opens the Push dialog with every committed root selected (GitPushAfterCommitDialog.showOrPush)", async () => {
    const { send, provider } = await setup();
    const opener = vi.fn().mockResolvedValue(undefined);
    provider.setPushDialogOpener(opener);
    await send({ type: "stage-files", paths: ["a/README.md", "b/README.md"] });
    await send({ type: "commit-and-push", message: "push both", amend: false, roots: ["a", "b"] });
    expect(opener).toHaveBeenCalledTimes(1);
    const [service, committed] = opener.mock.calls[0];
    expect(service.workspaceRoot).toBe(a);
    expect(committed.map((candidate: GitService) => candidate.workspaceRoot)).toEqual([a, b]);
  });

  it("Commit All commits the tracked changes of every root, never the message in another root only", async () => {
    const { send } = await setup();
    await send({ type: "commit", message: "all roots", amend: false, commitAll: true });
    for (const root of [a, b, core]) expect(git(root, "log", "-1", "--format=%s")).toBe("all roots");
    // The submodule commit moved, so its parent's gitlink is a new change, not committed.
    expect(git(b, "status", "--porcelain")).toContain("libs/core");
  });

  it("stages and unstages everything in every root", async () => {
    const { send } = await setup();
    await send({ type: "stage-all" });
    expect(git(a, "diff", "--cached", "--name-only")).toContain("README.md");
    expect(git(core, "diff", "--cached", "--name-only")).toBe("core.txt");
    await send({ type: "unstage-all" });
    expect(git(a, "diff", "--cached", "--name-only")).toBe("");
    expect(git(core, "diff", "--cached", "--name-only")).toBe("");
  });

  it("keeps the view when the active file moves to another root of the project", async () => {
    const { posted, send, manager } = await setup();
    manager.setPreferredWorkspaceRootForUri({ fsPath: path.join(core, "core.txt") } as any);
    await send({ type: "fetch-status" });
    expect(posted.filter((msg) => msg.type === "commit-repository-changed")).toHaveLength(1);
  });
});

describe("Changelists with several roots (ChangeListManager is project-level)", () => {
  async function setup() {
    mocks.config = { enableStagingArea: false };
    const manager = new GitServiceManager();
    await manager.detectRepositoryRoots();
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, manager.getActiveGitService(), () => manager.getActiveGitService());
    provider.setProject(() => ({
      base: manager.getProjectBase()!,
      roots: manager.getRepositoryRoots(),
      folders: manager.getAllWorkspaceRoots(),
      service: (root) => manager.getGitServiceByRoot(root),
    }));
    const posted: any[] = [];
    let onMessage: ((msg: any) => Promise<void>) | undefined;
    provider.resolveWebviewView({
      onDidDispose: () => undefined,
      webview: {
        options: {}, html: "",
        postMessage: (msg: any) => { posted.push(msg); return Promise.resolve(true); },
        onDidReceiveMessage: (handler: any) => { onMessage = handler; return { dispose() {} }; },
        asWebviewUri: (value: any) => value,
      },
    } as any, {} as any, {} as any);
    const send = async (msg: any) => { await onMessage!({ workspaceRoot: ws, ...msg }); };
    await send({ type: "webview-ready" });
    const lists = () => [...posted].reverse().find((msg) => msg.type === "changelists-loaded").changelists as Array<{ id: string; name: string; isDefault: boolean; files: string[]; partial?: string[] }>;
    return { manager, send, lists, posted };
  }

  it("lists every root's changelists with the view's paths and keeps a file of another root in its changelist", async () => {
    fs.appendFileSync(path.join(a, "README.md"), "a change\n");
    fs.appendFileSync(path.join(b, "README.md"), "b change\n");
    const { send, lists } = await setup();
    const active = lists().find((list) => list.isDefault)!;
    expect(active.files.sort()).toEqual(["a/README.md", "b/README.md"]);
    await send({ type: "changelist-create", name: "Feature", filePaths: ["b/README.md"] });
    expect(lists().map((list) => [list.name, list.files])).toEqual([["Changes", ["a/README.md"]], ["Feature", ["b/README.md"]]]);
    // The file is in b's own store, by its path in b; a reload keeps it there.
    const stored = JSON.parse(fs.readFileSync(path.join(b, ".git", "intellij-git", "changelists.json"), "utf8"));
    expect(stored.find((list: any) => list.name === "Feature").files).toEqual(["README.md"]);
    await send({ type: "fetch-status" });
    expect(lists().find((list) => list.name === "Feature")!.files).toEqual(["b/README.md"]);
    // Making it active makes it active in every root; removing it brings its file back.
    const feature = lists().find((list) => list.name === "Feature")!;
    await send({ type: "set-default-changelist", id: feature.id });
    expect(lists().find((list) => list.isDefault)!.name).toBe("Feature");
    await send({ type: "set-default-changelist", id: lists().find((list) => list.name === "Changes")!.id });
    await send({ type: "remove-changelist", id: feature.id });
    expect(lists().map((list) => [list.name, list.files.sort()])).toEqual([["Changes", ["a/README.md", "b/README.md"]]]);
  });

  it("commits the included lines of a partially included file of another root", async () => {
    fs.writeFileSync(path.join(b, "README.md"), "1\n2\n3\n4\n5\n6\n7\n8\n");
    git(b, "commit", "-qam", "lines");
    fs.writeFileSync(path.join(b, "README.md"), "ONE\n2\n3\n4\n5\n6\n7\nEIGHT\n");
    fs.appendFileSync(path.join(a, "README.md"), "a change\n");
    const { send, lists } = await setup();
    await send({ type: "changelist-move-lines", filePath: "b/README.md", ranges: [{ vcs: "8", current: "EIGHT", occurrence: 0 }], newName: "Feature" });
    expect(lists().find((list) => list.name === "Feature")!.partial).toEqual(["b/README.md"]);
    const active = lists().find((list) => list.isDefault)!;
    await send({ type: "commit", message: "partial b", amend: false, changes: ["a/README.md", "b/README.md"], partial: { "b/README.md": [active.id] } });
    expect(mocks.errors).toEqual([]);
    expect(git(b, "show", "HEAD:README.md")).toBe("ONE\n2\n3\n4\n5\n6\n7\n8");
    expect(fs.readFileSync(path.join(b, "README.md"), "utf8")).toBe("ONE\n2\n3\n4\n5\n6\n7\nEIGHT\n");
    expect(git(a, "log", "-1", "--format=%s")).toBe("partial b");
  });

  it("commits a staged rename as a move: the old path's deletion goes with the new path", async () => {
    git(a, "mv", "README.md", "MOVED.md");
    const { send } = await setup();
    await send({ type: "commit", message: "move", amend: false, changes: ["a/MOVED.md"] });
    expect(mocks.errors).toEqual([]);
    expect(git(a, "ls-tree", "--name-only", "HEAD")).toBe("MOVED.md");
    expect(git(a, "status", "--porcelain")).toBe("");
  });

  it("commits a staged rename as a move when a new file was created at the old path: the new file stays, unversioned", async () => {
    git(a, "mv", "README.md", "MOVED.md");
    fs.writeFileSync(path.join(a, "README.md"), "a brand new file\n");
    const { send } = await setup();
    await send({ type: "commit", message: "move", amend: false, changes: ["a/MOVED.md"] });
    expect(mocks.errors).toEqual([]);
    expect(git(a, "ls-tree", "--name-only", "HEAD")).toBe("MOVED.md");
    expect(git(a, "show", "--name-status", "--format=", "-M", "HEAD")).toMatch(/^R\d*\tREADME\.md\tMOVED\.md$/);
    // The new README.md is neither committed nor deleted.
    expect(fs.readFileSync(path.join(a, "README.md"), "utf8")).toBe("a brand new file\n");
    expect(git(a, "status", "--porcelain")).toBe("?? README.md");

    // The same for Amend of an earlier commit (amend! commit from a temporary index).
    git(a, "commit", "-q", "--allow-empty", "-m", "later");
    const target = git(a, "rev-parse", "HEAD~1");
    fs.rmSync(path.join(a, "README.md"));
    git(a, "mv", "MOVED.md", "AGAIN.md");
    fs.writeFileSync(path.join(a, "MOVED.md"), "another new file\n");
    await send({ type: "commit-amend-specific", targetHash: target, message: "move, fixed", changes: ["a/AGAIN.md"] });
    expect(mocks.errors).toEqual([]);
    expect(git(a, "log", "-1", "--format=%s")).toBe("amend! move");
    expect(git(a, "ls-tree", "--name-only", "HEAD")).toBe("AGAIN.md");
    expect(fs.readFileSync(path.join(a, "MOVED.md"), "utf8")).toBe("another new file\n");
    expect(git(a, "status", "--porcelain")).toBe("?? MOVED.md");
  });

  it("Amend of an earlier commit holds the included changes only (changelists) or all tracked changes (Commit All)", async () => {
    fs.writeFileSync(path.join(a, "x.txt"), "x\n");
    git(a, "add", "x.txt");
    git(a, "commit", "-qm", "add x");
    git(a, "commit", "-q", "--allow-empty", "-m", "later");
    const target = git(a, "rev-parse", "HEAD~1");
    fs.writeFileSync(path.join(a, "x.txt"), "x2\n");
    fs.appendFileSync(path.join(a, "README.md"), "not included\n");
    git(a, "add", "README.md");
    const { send } = await setup();
    await send({ type: "commit-amend-specific", targetHash: target, message: "add x, fixed", changes: ["a/x.txt"] });
    expect(mocks.errors).toEqual([]);
    expect(git(a, "log", "-1", "--format=%s")).toBe("amend! add x");
    expect(git(a, "show", "--name-only", "--format=", "HEAD")).toBe("x.txt");
    // The staged change outside the changelist commit stays staged.
    expect(git(a, "diff", "--cached", "--name-only")).toBe("README.md");

    // Staging area with Commit All: the tracked changes are staged first.
    mocks.config = {};
    git(a, "reset", "-q");
    fs.writeFileSync(path.join(a, "x.txt"), "x3\n");
    await send({ type: "commit-amend-specific", targetHash: target, commitAll: true });
    expect(git(a, "show", "--name-only", "--format=", "HEAD").split("\n").sort()).toEqual(["README.md", "x.txt"]);
  });
});

describe("Submodule diff (GitSubmoduleDiffRequestProvider)", () => {
  it("compares the commit the parent records with the one the submodule is at", async () => {
    const recorded = git(core, "rev-parse", "HEAD");
    fs.appendFileSync(path.join(core, "core.txt"), "next\n");
    git(core, "commit", "-qam", "next");
    const current = git(core, "rev-parse", "HEAD");
    const manager = new GitServiceManager();
    const provider = new GitFileContentProvider(manager);
    const side = (ref: string) => provider.provideTextDocumentContent(
      GitFileContentProvider.createUri("libs/core", ref, b) as any,
    );
    expect(await side("HEAD")).toBe(recorded);
    expect(await side("__index__")).toBe(recorded);
    expect(await side("__submodule_head__")).toBe(current);
    expect(await new GitService(b).getGitlinkHash("HEAD", "README.md")).toBe("");
  });

  it("opens the gitlink as a submodule diff instead of a directory", async () => {
    const manager = new GitServiceManager();
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, manager.getGitServiceByRoot(b));
    let onMessage: ((msg: any) => Promise<void>) | undefined;
    provider.resolveWebviewView({
      onDidDispose: () => undefined,
      webview: {
        options: {}, html: "", postMessage: async () => true,
        onDidReceiveMessage: (handler: any) => { onMessage = handler; return { dispose() {} }; },
        asWebviewUri: (value: any) => value,
      },
    } as any, {} as any, {} as any);
    await onMessage!({ type: "open-diff", filePath: "libs/core" });
    const [command, left, right, title] = mocks.commands.at(-1)!;
    expect(command).toBe("vscode.diff");
    expect((left as any).query).toContain("ref=HEAD");
    expect((right as any).query).toContain("ref=__submodule_head__");
    expect(title).toBe("libs/core (Submodule)");
  });
});
