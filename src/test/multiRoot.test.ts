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
    getWorkspaceFolder: (uri: { fsPath: string }) => {
      const folder = mocks.folders.find((root) => uri.fsPath === root || uri.fsPath.startsWith(root + path.sep));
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

import { innermostRepositoryRoot, isGitRootDirectory, scanRepositoryRoots } from "../git/GitPaths";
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
