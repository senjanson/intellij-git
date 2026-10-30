import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// Commit view with real Git: changelist commits (--only), Shelf (Recently
// Deleted / Undo, Unshelve of some files), Rollback of changelists, Apply Patch.

const showInformationMessage = vi.fn();
const showErrorMessage = vi.fn();
const showWarningMessage = vi.fn();
const executeCommand = vi.fn();
const documents: Array<{ uri: { scheme: string; fsPath: string }; isDirty: boolean }> = [];
const saveAll = vi.fn();
const clipboardWrite = vi.fn();

vi.mock("vscode", () => ({
  window: { showInformationMessage, showErrorMessage, showWarningMessage, showInputBox: vi.fn(), showOpenDialog: vi.fn() },
  commands: { executeCommand },
  workspace: { getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback }), get textDocuments() { return documents; }, saveAll: (...args: unknown[]) => saveAll(...args) },
  env: { clipboard: { writeText: (...args: unknown[]) => clipboardWrite(...args), readText: vi.fn() }, openExternal: vi.fn() },
  Uri: {
    file: (fsPath: string) => ({ fsPath, toString: () => fsPath }),
    from: (parts: any) => ({ ...parts, toString: () => `${parts.scheme}:${parts.path}?${parts.query}` }),
    joinPath: (...parts: Array<{ fsPath?: string } | string>) => ({
      fsPath: parts.map((part) => (typeof part === "string" ? part : (part.fsPath ?? ""))).join("/"),
    }),
  },
  ViewColumn: { Beside: -2 },
}));

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" });
}

let testRoot: string;
let repo: string;
const write = (name: string, content: string) => fs.writeFileSync(path.join(repo, name), content);
const read = (name: string) => fs.readFileSync(path.join(repo, name), "utf-8");

async function createProvider() {
  const { GitService } = await import("../git/GitService");
  const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
  const service = new GitService(repo);
  const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, service);
  const posted: any[] = [];
  (provider as any)._postMessage = (message: any) => posted.push(message);
  const send = (message: any) => (provider as any)._handleMessage(message);
  return { provider, service, posted, send };
}

beforeEach(() => {
  vi.clearAllMocks();
  documents.length = 0;
  saveAll.mockReset();
  testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-b9-")));
  repo = path.join(testRoot, "repo");
  fs.mkdirSync(repo);
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.name", "Test User"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  write("a.txt", "a\n");
  write("b.txt", "b\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "base"]);
});

afterEach(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

describe("changelists mode commit", () => {
  it("只提交勾选的改动（含勾选的未跟踪文件），其他已暂存内容保持暂存", async () => {
    const { send } = await createProvider();
    write("a.txt", "a2\n");
    write("b.txt", "b2\n");
    git(repo, ["add", "b.txt"]);
    write("new.txt", "n\n");
    await send({ type: "commit", message: "included only", amend: false, changes: ["a.txt", "new.txt"] });
    expect(git(repo, ["show", "--name-only", "--format=%s", "HEAD"]).trim().split("\n")).toEqual(["included only", "", "a.txt", "new.txt"]);
    expect(git(repo, ["diff", "--cached", "--name-only"]).trim()).toBe("b.txt");
  });
});

describe("Rollback Changes (changelists)", () => {
  it("已跟踪文件回到 HEAD；新增文件默认变为未跟踪，勾选 Delete local copies 时删除", async () => {
    const { send } = await createProvider();
    write("a.txt", "changed\n");
    git(repo, ["add", "a.txt"]);
    write("a.txt", "changed again\n");
    write("added.txt", "x\n");
    write("gone.txt", "y\n");
    git(repo, ["add", "added.txt", "gone.txt"]);
    await send({ type: "rollback-changes", paths: ["a.txt", "added.txt"], deleteAdded: false });
    expect(read("a.txt")).toBe("a\n");
    expect(git(repo, ["status", "--porcelain", "--", "added.txt"]).trim()).toBe("?? added.txt");
    await send({ type: "rollback-changes", paths: ["gone.txt"], deleteAdded: true });
    expect(fs.existsSync(path.join(repo, "gone.txt"))).toBe(false);
  });
});

describe("Shelf", () => {
  it("Delete 进入 Recently Deleted 并提示 Undo；Undo 恢复原日期", async () => {
    const { send, provider } = await createProvider();
    write("a.txt", "shelved\n");
    showInformationMessage.mockResolvedValueOnce(undefined);
    await send({ type: "shelve-files", filePaths: ["a.txt"], name: "Work" });
    const manager = (provider as any)._getShelfManager();
    const [entry] = manager.getEntries();
    const createdAt = entry.createdAt;
    let undo!: (choice: string) => void;
    showInformationMessage.mockReturnValueOnce(new Promise((resolve) => { undo = resolve; }));
    await send({ type: "delete-shelf-dialog", id: entry.id });
    expect(showWarningMessage).not.toHaveBeenCalled();
    expect(manager.getEntry(entry.id).deleted).toBe(true);
    expect(showInformationMessage).toHaveBeenLastCalledWith("The 'Work' changelist deleted from shelf successfully", "Undo");
    undo("Undo");
    await vi.waitFor(() => expect(manager.getEntry(entry.id).deleted).toBe(false));
    expect(manager.getEntry(entry.id).createdAt).toBe(createdAt);
  });

  it("Unshelve and Remove 单个文件：只恢复该文件，其余留在 shelf", async () => {
    const { send, provider } = await createProvider();
    write("a.txt", "a-shelved\n");
    write("b.txt", "b-shelved\n");
    await send({ type: "shelve-files", filePaths: ["a.txt", "b.txt"], name: "Two" });
    expect(read("a.txt")).toBe("a\n");
    const manager = (provider as any)._getShelfManager();
    const [entry] = manager.getEntries();
    await send({ type: "unshelve-changes", id: entry.id, filePaths: ["b.txt"], removeFromShelf: true });
    expect(read("b.txt")).toBe("b-shelved\n");
    expect(read("a.txt")).toBe("a\n");
    expect(Object.keys(manager.getEntry(entry.id).patches)).toEqual(["a.txt"]);
    expect(manager.getEntries().filter((candidate: any) => candidate.recycled).map((candidate: any) => Object.keys(candidate.patches))).toEqual([["b.txt"]]);
  });
});

describe("Apply Patch", () => {
  it("对话框列出补丁文件，OK 只应用勾选的文件", async () => {
    const { provider, send, posted } = await createProvider();
    write("a.txt", "a2\n");
    write("b.txt", "b2\n");
    const patch = git(repo, ["diff"]);
    git(repo, ["checkout", "--", "."]);
    (provider as any)._view = { webview: { postMessage: (message: any) => posted.push(message) } };
    (provider as any)._webviewReady = true;
    await provider.showApplyPatchDialog(patch);
    expect(posted.at(-1)).toMatchObject({
      type: "apply-patch-dialog", title: "Apply Patch", patchPath: undefined,
      files: [{ path: "a.txt", status: "modified", valid: true }, { path: "b.txt", status: "modified", valid: true }],
    });
    await send({ type: "apply-patch-ok", paths: ["b.txt"] });
    expect(read("a.txt")).toBe("a\n");
    expect(read("b.txt")).toBe("b2\n");
    expect(showInformationMessage).toHaveBeenCalledWith("Patch successfully applied");
  });
});

describe("Apply Patch keeps the repository it was opened for", () => {
  it("切换活动仓库后 OK 仍应用到打开对话框时的仓库", async () => {
    const { GitService } = await import("../git/GitService");
    const { createGitServiceProxy } = await import("../git/GitServiceManager");
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const other = path.join(testRoot, "other");
    fs.mkdirSync(other);
    git(other, ["init", "-q"]);
    git(other, ["config", "user.name", "Test User"]);
    git(other, ["config", "user.email", "test@example.com"]);
    fs.writeFileSync(path.join(other, "b.txt"), "b\n");
    git(other, ["add", "."]);
    git(other, ["commit", "-q", "-m", "base"]);
    const services = { repo: new GitService(repo), other: new GitService(other) };
    let active = services.repo;
    // The extension's workspace proxy: it follows the active repository.
    const proxy = createGitServiceProxy({ getGitService: () => active } as any);
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, proxy, () => active);
    const posted: any[] = [];
    (provider as any)._postMessage = (message: any) => posted.push(message);
    (provider as any)._view = { webview: { postMessage: (message: any) => posted.push(message) } };
    (provider as any)._webviewReady = true;
    write("b.txt", "b2\n");
    const patch = git(repo, ["diff"]);
    git(repo, ["checkout", "--", "."]);
    await provider.showApplyPatchDialog(patch);
    active = services.other;
    await (provider as any)._handleMessage({ type: "apply-patch-ok", paths: ["b.txt"] });
    expect(read("b.txt")).toBe("b2\n");
    expect(fs.readFileSync(path.join(other, "b.txt"), "utf-8")).toBe("b\n");
  });
});

describe("Stash with several roots (GitStashProvider)", () => {
  it("列出每个仓库的 stash 并标上仓库；Pop 在该 stash 所在仓库执行", async () => {
    const { GitService } = await import("../git/GitService");
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const other = path.join(repo, "nested");
    fs.mkdirSync(other);
    git(other, ["init", "-q"]);
    git(other, ["config", "user.name", "T"]);
    git(other, ["config", "user.email", "t@e.com"]);
    fs.writeFileSync(path.join(other, "x.txt"), "x\n");
    git(other, ["add", "."]);
    git(other, ["commit", "-qm", "x"]);
    fs.writeFileSync(path.join(other, "x.txt"), "stashed\n");
    git(other, ["stash", "push", "-m", "nested work"]);
    const services = new Map([[repo, new GitService(repo)], [other, new GitService(other)]]);
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, services.get(repo)!);
    provider.setProject(() => ({ base: repo, roots: [repo, other], folders: [repo], service: (root: string) => services.get(root)! }));
    const posted: any[] = [];
    (provider as any)._postMessage = (message: any) => posted.push(message);
    await (provider as any)._handleMessage({ type: "fetch-stash-list" });
    const list = posted.find((message) => message.type === "stash-list-loaded");
    expect(list.entries.map((entry: any) => [entry.root, entry.message])).toEqual([["nested", "On main: nested work"].map((v, i) => (i === 1 ? expect.stringContaining("nested work") : v))]);
    await (provider as any)._handleMessage({ type: "stash-pop", index: 0, hash: list.entries[0].hash, root: "nested" });
    expect(fs.readFileSync(path.join(other, "x.txt"), "utf-8")).toBe("stashed\n");
    expect(git(other, ["stash", "list"]).trim()).toBe("");
  });
});

describe("Unsaved changes with several roots (GitStageTracker, GitChangeProvider)", () => {
  it("a document of a tracked symbolic link is a change of the file it points to (VcsUtil.resolveSymlinkIfNeeded)", async () => {
    fs.mkdirSync(path.join(repo, "config"));
    write("config/dev.json", "{}\n");
    fs.symlinkSync("config/dev.json", path.join(repo, "config.json"));
    fs.mkdirSync(path.join(repo, "real"));
    write("real/d.txt", "d\n");
    fs.symlinkSync("real", path.join(repo, "link"));
    git(repo, ["add", "."]);
    git(repo, ["commit", "-qm", "links"]);
    for (const file of ["config.json", "link/d.txt"]) documents.push({ uri: { scheme: "file", fsPath: path.join(repo, file) }, isDirty: true });
    const { posted, send } = await createProvider();
    await send({ type: "fetch-status" });
    expect(posted.find((message) => message.type === "staged-files-updated").unstaged).toEqual([
      { path: "config/dev.json", status: "modified", staged: false },
      { path: "real/d.txt", status: "modified", staged: false },
    ]);
  });

  it("a link through a folder link then `..` is a change of the file the file system reaches, not its text's", async () => {
    // link.txt → hop/../new.txt with hop → sub/deep: the file system reaches sub/new.txt (the JavaScript
    // realpathSync and path.resolve: new.txt beside the link, tracked too).
    fs.mkdirSync(path.join(repo, "sub", "deep"), { recursive: true });
    write("sub/new.txt", "s\n");
    write("new.txt", "decoy\n");
    fs.symlinkSync("sub/deep", path.join(repo, "hop"));
    fs.symlinkSync("hop/../new.txt", path.join(repo, "link.txt"));
    git(repo, ["add", "."]);
    git(repo, ["commit", "-qm", "links"]);
    documents.push({ uri: { scheme: "file", fsPath: path.join(repo, "link.txt") }, isDirty: true });
    const { posted, send } = await createProvider();
    await send({ type: "fetch-status" });
    expect(posted.find((message) => message.type === "staged-files-updated").unstaged).toEqual([
      { path: "sub/new.txt", status: "modified", staged: false },
    ]);
  });

  it("lists a tracked file with unsaved changes under its own root, not an ignored file or another root's", async () => {
    const { GitService } = await import("../git/GitService");
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    write(".gitignore", "*.log\n");
    git(repo, ["add", ".gitignore"]);
    git(repo, ["commit", "-qm", "ignore"]);
    write("debug.log", "log\n");
    const other = path.join(repo, "nested");
    fs.mkdirSync(other);
    git(other, ["init", "-q"]);
    git(other, ["config", "user.name", "T"]);
    git(other, ["config", "user.email", "t@e.com"]);
    fs.writeFileSync(path.join(other, "x.txt"), "x\n");
    git(other, ["add", "."]);
    git(other, ["commit", "-qm", "x"]);
    for (const file of [path.join(repo, "a.txt"), path.join(repo, "debug.log"), path.join(other, "x.txt")]) {
      documents.push({ uri: { scheme: "file", fsPath: file }, isDirty: true });
    }
    const services = new Map([[repo, new GitService(repo)], [other, new GitService(other)]]);
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, services.get(repo)!);
    provider.setProject(() => ({ base: repo, roots: [repo, other], folders: [repo], service: (root: string) => services.get(root)! }));
    const posted: any[] = [];
    (provider as any)._postMessage = (message: any) => posted.push(message);
    await (provider as any)._handleMessage({ type: "fetch-status" });
    const status = posted.find((message) => message.type === "staged-files-updated");
    expect(status.unstaged).toEqual([
      { path: "a.txt", status: "modified", staged: false },
      { path: "nested/x.txt", status: "modified", staged: false },
    ]);
    // The changelists take them as changes of the active one.
    const changelists = posted.filter((message) => message.type === "changelists-loaded").at(-1).changelists;
    expect(changelists.find((list: any) => list.isDefault).files).toEqual(expect.arrayContaining(["a.txt", "nested/x.txt"]));
  });
});

describe("Create Patch of unsaved changes", () => {
  it("Copy as Patch saves the documents first: the patch has the unsaved changes the view lists", async () => {
    const document = { uri: { scheme: "file", fsPath: path.join(repo, "a.txt") }, isDirty: true };
    documents.push(document);
    saveAll.mockImplementation(async () => {
      fs.writeFileSync(document.uri.fsPath, "a unsaved\n");
      document.isDirty = false;
      return true;
    });
    const { send } = await createProvider();
    await send({ type: "create-patch", filePaths: ["a.txt"], mixed: true, output: "clipboard" });
    expect(clipboardWrite).toHaveBeenCalledWith(expect.stringContaining("+a unsaved"));
  });

  it("the Create Patch dialog does not report an empty patch as created", async () => {
    const { send } = await createProvider();
    await send({ type: "create-local-patch", filePaths: ["a.txt"], mixed: true, toClipboard: true, file: "changes.patch", basePath: repo });
    expect(showInformationMessage).toHaveBeenCalledWith("No changes to create patch from");
    expect(clipboardWrite).not.toHaveBeenCalled();
  });
});
