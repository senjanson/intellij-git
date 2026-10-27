import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// C13 acceptance fixes with real Git: Shelf (ShelvedChangesPopupMenu Create Patch,
// Delete of files), stash Open Repository Version / Cherry-Pick Selected Changes,
// Add to .gitignore ▸ through the Project View commands.

const showInformationMessage = vi.fn();
const showErrorMessage = vi.fn();
const showWarningMessage = vi.fn();
const executeCommand = vi.fn();
const writeText = vi.fn();

vi.mock("vscode", () => ({
  window: { showInformationMessage, showErrorMessage, showWarningMessage, showInputBox: vi.fn(), showOpenDialog: vi.fn() },
  commands: { executeCommand },
  workspace: { getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback }) },
  env: { clipboard: { writeText, readText: vi.fn() }, openExternal: vi.fn() },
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
  testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-c13-")));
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


describe("Shelf (ShelvedChangesViewManager)", () => {
  it("Copy as Patch to Clipboard：只含选中文件，且能 git apply", async () => {
    const { send, provider } = await createProvider();
    write("a.txt", "a shelved\n");
    write("new.txt", "brand new\n");
    await send({ type: "shelve-files", filePaths: ["a.txt", "new.txt"], name: "Work" });
    const [entry] = (provider as any)._getShelfManager().getEntries();
    await send({ type: "create-shelf-patch", id: entry.id, filePaths: ["a.txt"], output: "clipboard" });
    const patch = writeText.mock.calls.at(-1)![0] as string;
    expect(patch).toContain("+++ b/a.txt");
    expect(patch).not.toContain("new.txt");
    fs.writeFileSync(path.join(testRoot, "a.patch"), patch);
    git(repo, ["apply", path.join(testRoot, "a.patch")]);
    expect(read("a.txt")).toBe("a shelved\n");
  });

  it("Create Patch…：弹 Patch File Settings（带 shelfId、以 shelf 名命名），OK 写出全部文件；Reverse 可反向应用", async () => {
    const { send, provider, posted } = await createProvider();
    write("a.txt", "a shelved\n");
    write("new.txt", "brand new\n");
    await send({ type: "shelve-files", filePaths: ["a.txt", "new.txt"], name: "My work" });
    const [entry] = (provider as any)._getShelfManager().getEntries();
    await send({ type: "create-shelf-patch", id: entry.id, output: "dialog" });
    const settings = posted.find((message) => message.type === "local-patch-settings");
    expect(settings).toMatchObject({ shelfId: entry.id, filePaths: [] });
    expect(path.basename(settings.file)).toBe("My_work.patch");
    const file = path.join(testRoot, "out.patch");
    showInformationMessage.mockResolvedValueOnce(undefined);
    await send({ type: "save-shelf-patch", id: entry.id, toClipboard: false, file, reverse: false, encoding: "UTF-8" });
    const patch = fs.readFileSync(file, "utf-8");
    expect(patch).toContain("+++ b/a.txt");
    expect(patch).toContain("new file mode 100644");
    git(repo, ["apply", file]);
    expect(read("a.txt")).toBe("a shelved\n");
    expect(read("new.txt")).toBe("brand new\n");
    const reverse = path.join(testRoot, "reverse.patch");
    showInformationMessage.mockResolvedValueOnce(undefined);
    await send({ type: "save-shelf-patch", id: entry.id, toClipboard: false, file: reverse, reverse: true, encoding: "UTF-8" });
    git(repo, ["apply", reverse]);
    expect(read("a.txt")).toBe("a\n");
    expect(fs.existsSync(path.join(repo, "new.txt"))).toBe(false);
  });

  it("Delete… 选中文件：文件移到 Recently Deleted，其余留在原 shelf；全部文件则删除整个 shelf", async () => {
    const { send, provider } = await createProvider();
    write("a.txt", "a shelved\n");
    write("b.txt", "b shelved\n");
    await send({ type: "shelve-files", filePaths: ["a.txt", "b.txt"], name: "Two" });
    const manager = (provider as any)._getShelfManager();
    const [entry] = manager.getEntries();
    await send({ type: "delete-shelf-files", id: entry.id, filePaths: ["b.txt"] });
    expect(Object.keys(manager.getEntry(entry.id).patches)).toEqual(["a.txt"]);
    const deleted = manager.getEntries().filter((candidate: any) => candidate.deleted);
    expect(deleted.map((candidate: any) => Object.keys(candidate.patches))).toEqual([["b.txt"]]);
    await send({ type: "delete-shelf-files", id: entry.id, filePaths: ["a.txt"] });
    expect(manager.getEntry(entry.id).deleted).toBe(true);
  });
});

describe("Stash 变更树（Git.Stash.ChangesBrowser.ContextMenu）", () => {
  it("Cherry-Pick Selected Changes 只把选中文件的 stash 改动应用到工作区，stash 保留", async () => {
    const { send, service } = await createProvider();
    write("a.txt", "a stash\n");
    write("b.txt", "b stash\n");
    git(repo, ["stash", "push", "-q", "-m", "wip"]);
    const hash = git(repo, ["rev-parse", "stash@{0}"]).trim();
    await send({ type: "apply-selected-changes", hash, filePaths: ["b.txt"], reverse: false });
    expect(read("b.txt")).toBe("b stash\n");
    expect(read("a.txt")).toBe("a\n");
    expect(git(repo, ["stash", "list"])).toContain("wip");
    expect(showInformationMessage).toHaveBeenCalledWith("Patch successfully applied");
    void service;
  });

  it("Open Repository Version 用只读 git 内容打开该版本", async () => {
    const { send } = await createProvider();
    await send({ type: "open-file-readonly", hash: "abc1234", filePath: "a.txt" });
    expect(executeCommand).toHaveBeenCalledWith("vscode.open", expect.anything());
    const uri = executeCommand.mock.calls.find((call) => call[0] === "vscode.open")![1];
    expect(String(uri)).toContain("abc1234");
  });
});

describe("Add to .gitignore ▸（IgnoreFileActionGroup）", () => {
  it("子菜单项交给 Project View 的 intellijGit.ignore.* 命令处理所选文件", async () => {
    const { send } = await createProvider();
    await send({ type: "ignore-files", paths: ["x.log", "y.log"], target: "exclude" });
    const call = executeCommand.mock.calls.find((entry) => entry[0] === "intellijGit.ignore.exclude")!;
    expect(call[1].fsPath).toBe(path.join(repo, "x.log"));
    expect(call[2].map((uri: any) => uri.fsPath)).toEqual([path.join(repo, "x.log"), path.join(repo, "y.log")]);
  });
});

describe("改动标记（LineStatusMarkerRenderer）", () => {
  it("修改标记是实心色条：关闭 VS Code 默认的斜纹 gutter pattern", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../../package.json"), "utf-8"));
    expect(manifest.contributes.configurationDefaults["scm.diffDecorationsGutterPattern"]).toEqual({ added: false, modified: false });
  });
});

describe("Save to Shelf（SaveToShelveAction）", () => {
  it("当前变更列表的改动进 Shelf，本地文件保持修改", async () => {
    const { provider } = await createProvider();
    write("a.txt", "a local\n");
    write("new.txt", "untracked\n");
    await provider.saveToShelf();
    const [entry] = (provider as any)._getShelfManager().getEntries();
    expect(Object.keys(entry.patches)).toEqual(["a.txt"]);
    expect(read("a.txt")).toBe("a local\n");
    expect(git(repo, ["status", "--porcelain"])).toContain(" M a.txt");
  });
});

describe("Select Opened File（ChangesView.SelectFile）", () => {
  it("把当前编辑器文件的相对路径发给 webview 选中", async () => {
    const vscode: any = await import("vscode");
    const { send, posted } = await createProvider();
    vscode.window.activeTextEditor = { document: { uri: { scheme: "file", fsPath: path.join(repo, "sub", "x.ts") } } };
    await send({ type: "select-opened-file" });
    expect(posted).toContainEqual({ type: "select-file-in-tree", path: "sub/x.ts" });
    vscode.window.activeTextEditor = { document: { uri: { scheme: "file", fsPath: path.join(testRoot, "outside.ts") } } };
    posted.length = 0;
    await send({ type: "select-opened-file" });
    expect(posted.filter((message) => message.type === "select-file-in-tree")).toEqual([]);
    vscode.window.activeTextEditor = undefined;
  });
});
