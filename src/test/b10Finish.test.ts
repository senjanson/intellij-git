import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// B10: binary diffs (TwosideBinaryDiffViewer), dialogs on a short Log panel,
// HEAD | Staged | Local (compareThreeVersions), and Shelf / operation widget /
// amend message with several roots.

const showInformationMessage = vi.fn();
const showErrorMessage = vi.fn();
const showWarningMessage = vi.fn();
const showQuickPick = vi.fn();
const executeCommand = vi.fn();
const openTextDocument = vi.fn();
const createWebviewPanel = vi.fn();

vi.mock("vscode", () => ({
  window: { showInformationMessage, showErrorMessage, showWarningMessage, showQuickPick, showInputBox: vi.fn(), createWebviewPanel },
  commands: { executeCommand },
  workspace: {
    getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback }),
    openTextDocument,
    textDocuments: [],
    createFileSystemWatcher: () => ({ onDidChange: () => ({ dispose() {} }), onDidCreate: () => ({ dispose() {} }), onDidDelete: () => ({ dispose() {} }), dispose() {} }),
    onDidChangeTextDocument: () => ({ dispose() {} }),
    fs: { readFile: async (uri: { fsPath: string }) => fs.readFileSync(uri.fsPath) },
  },
  env: { clipboard: { writeText: vi.fn(), readText: vi.fn() }, openExternal: vi.fn() },
  EventEmitter: class {
    event = () => ({ dispose() {} });
    fire() {}
    dispose() {}
  },
  ThemeIcon: class {
    constructor(readonly id: string) {}
  },
  Uri: {
    file: (fsPath: string) => ({ scheme: "file", fsPath, query: "", toString: () => `file://${fsPath}` }),
    from: (parts: any) => ({ ...parts, toString: () => `${parts.scheme}:${parts.path}?${parts.query}` }),
    joinPath: (...parts: Array<{ fsPath?: string } | string>) => ({
      fsPath: parts.map((part) => (typeof part === "string" ? part : (part.fsPath ?? ""))).join("/"),
    }),
  },
  ViewColumn: { Active: -1, Beside: -2 },
  RelativePattern: class {
    constructor(readonly base: unknown, readonly pattern: string) {}
  },
}));

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" });
}

function initRepo(dir: string, files: Record<string, string>): void {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.name", "T"]);
  git(dir, ["config", "user.email", "t@e.com"]);
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", "init"]);
}

let testRoot: string;

beforeEach(() => {
  vi.clearAllMocks();
  testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-b10-")));
});

afterEach(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

describe("binary content is not decoded as text (DiffContentFactoryImpl.isBinaryContent)", () => {
  it("detects a NUL in the first 8000 characters and oversized content", async () => {
    const { isBinaryText } = await import("../providers/GitFileContentProvider");
    expect(isBinaryText("plain\ntext\n")).toBe(false);
    expect(isBinaryText("PNG\u0000\u0001")).toBe(true);
    expect(isBinaryText(`${"x".repeat(9000)}\u0000`)).toBe(false);
    expect(isBinaryText("x".repeat(20 * 1000 * 1024 + 1))).toBe(true);
  });

  it("a binary revision reads as a placeholder, not as garbled text", async () => {
    const repo = path.join(testRoot, "repo");
    initRepo(repo, { "img.bin": "\u0000\u0001\u0002binary", "a.txt": "a\n" });
    const { GitService } = await import("../git/GitService");
    const { GitFileContentProvider } = await import("../providers/GitFileContentProvider");
    const service = new GitService(repo);
    const provider = new GitFileContentProvider({ getGitServiceByRoot: () => service, getGitService: () => service } as any);
    const binary = GitFileContentProvider.createUri("img.bin", "HEAD", repo);
    expect(await provider.provideTextDocumentContent(binary as any)).toBe("Binary file (9 bytes)\n");
    expect(GitFileContentProvider.binaryContent.has(binary.toString())).toBe(true);
    const text = GitFileContentProvider.createUri("a.txt", "HEAD", repo);
    expect(await provider.provideTextDocumentContent(text as any)).toBe("a\n");
    expect(GitFileContentProvider.binaryContent.has(text.toString())).toBe(false);
  });

  it("a binary pair reports 'Files contents are different / identical' instead of opening a text diff", async () => {
    const { GitFileContentProvider, executeDiff } = await import("../providers/GitFileContentProvider");
    const vscode = await import("vscode");
    const changed = path.join(testRoot, "changed.bin");
    fs.writeFileSync(changed, "\u0000new");
    const head = GitFileContentProvider.createUri("changed.bin", "HEAD", testRoot);
    GitFileContentProvider.binaryContent.set(head.toString(), { size: 4, digest: "old" });
    await executeDiff(head, vscode.Uri.file(changed), "changed.bin (HEAD ↔ Local)");
    expect(executeCommand).not.toHaveBeenCalled();
    expect(showInformationMessage).toHaveBeenCalledWith("changed.bin (HEAD ↔ Local): Files contents are different");

    const { gitBlobId } = await import("../providers/GitFileContentProvider");
    GitFileContentProvider.binaryContent.set(head.toString(), {
      size: 4, digest: `blob:${gitBlobId(Buffer.from("\u0000new"))}`,
    });
    await executeDiff(head, vscode.Uri.file(changed), "same");
    expect(showInformationMessage).toHaveBeenLastCalledWith("same: Files contents are identical");
    expect(executeCommand).not.toHaveBeenCalled();
  });

  it("binary sides are compared by their bytes: 00 FF and 00 FE differ although both decode to the same text", async () => {
    const repo = path.join(testRoot, "bytes");
    initRepo(repo, { "a.txt": "a\n" });
    fs.writeFileSync(path.join(repo, "x.bin"), Buffer.from([0x00, 0xff]));
    git(repo, ["add", "x.bin"]);
    git(repo, ["commit", "-qm", "bin"]);
    const { GitService } = await import("../git/GitService");
    const { GitFileContentProvider, executeDiff } = await import("../providers/GitFileContentProvider");
    const vscode = await import("vscode");
    const service = new GitService(repo);
    const provider = new GitFileContentProvider({ getGitServiceByRoot: () => service, getGitService: () => service } as any);
    const head = GitFileContentProvider.createUri("x.bin", "HEAD", repo);
    const index = GitFileContentProvider.createUri("x.bin", "__index__", repo);
    const local = vscode.Uri.file(path.join(repo, "x.bin"));
    // Same bytes in HEAD and the working tree: identical.
    await provider.provideTextDocumentContent(head as any);
    await executeDiff(head, local, "same");
    expect(showInformationMessage).toHaveBeenLastCalledWith("same: Files contents are identical");
    // 00 FE staged and in the working tree: HEAD's 00 FF differs from both.
    fs.writeFileSync(path.join(repo, "x.bin"), Buffer.from([0x00, 0xfe]));
    git(repo, ["add", "x.bin"]);
    await provider.provideTextDocumentContent(index as any);
    await executeDiff(head, local, "local");
    expect(showInformationMessage).toHaveBeenLastCalledWith("local: Files contents are different");
    await executeDiff(head, index, "staged");
    expect(showInformationMessage).toHaveBeenLastCalledWith("staged: Files contents are different");
    await executeDiff(index, local, "index");
    expect(showInformationMessage).toHaveBeenLastCalledWith("index: Files contents are identical");
    // A side only known as text (a shelf) is never "identical" to a Git side.
    const shelf = GitFileContentProvider.createUri("x.bin", "__shelf_after__:s1", repo);
    GitFileContentProvider.binaryContent.set(shelf.toString(), { size: 2, digest: "text:whatever" });
    await executeDiff(shelf, index, "shelf");
    expect(showInformationMessage).toHaveBeenLastCalledWith("shelf: Files contents are different");
  });

  it("in a SHA-256 repository the working file is hashed with SHA-256: equal bytes identical, different bytes different", async () => {
    const repo = path.join(testRoot, "sha256");
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ["init", "-q", "--object-format=sha256", "-b", "main"]);
    git(repo, ["config", "user.name", "T"]);
    git(repo, ["config", "user.email", "t@e.com"]);
    fs.writeFileSync(path.join(repo, "x.bin"), Buffer.from([0x00, 0xff, 0x01]));
    git(repo, ["add", "x.bin"]);
    git(repo, ["commit", "-qm", "bin"]);
    const { GitService } = await import("../git/GitService");
    const { GitFileContentProvider, executeDiff } = await import("../providers/GitFileContentProvider");
    const vscode = await import("vscode");
    const service = new GitService(repo);
    const provider = new GitFileContentProvider({ getGitServiceByRoot: () => service, getGitService: () => service } as any);
    const head = GitFileContentProvider.createUri("x.bin", "HEAD", repo);
    const local = vscode.Uri.file(path.join(repo, "x.bin"));
    await provider.provideTextDocumentContent(head as any);
    expect(GitFileContentProvider.binaryContent.get(head.toString())?.digest).toMatch(/^blob:[0-9a-f]{64}$/);
    await executeDiff(head, local, "same");
    expect(showInformationMessage).toHaveBeenLastCalledWith("same: Files contents are identical");
    await executeDiff(local, head, "same reversed");
    expect(showInformationMessage).toHaveBeenLastCalledWith("same reversed: Files contents are identical");
    fs.writeFileSync(path.join(repo, "x.bin"), Buffer.from([0x00, 0xfe, 0x01]));
    await executeDiff(head, local, "changed");
    expect(showInformationMessage).toHaveBeenLastCalledWith("changed: Files contents are different");
  });

  it("a text pair still opens vscode.diff with the same arguments", async () => {
    const { GitFileContentProvider, executeDiff } = await import("../providers/GitFileContentProvider");
    const vscode = await import("vscode");
    const local = path.join(testRoot, "a.txt");
    fs.writeFileSync(local, "a\n");
    const head = GitFileContentProvider.createUri("a.txt", "HEAD", testRoot);
    GitFileContentProvider.binaryContent.delete(head.toString());
    const right = vscode.Uri.file(local);
    await executeDiff(head, right, "a.txt", { preview: true });
    expect(openTextDocument).toHaveBeenCalledWith(head);
    expect(executeCommand).toHaveBeenCalledWith("vscode.diff", head, right, "a.txt", { preview: true });
    expect(showInformationMessage).not.toHaveBeenCalled();
  });
});

describe("Log panel dialogs on a short panel", () => {
  it("the dialog body scrolls instead of painting under the footer", () => {
    const css = fs.readFileSync(path.join(__dirname, "../webview/git-log/index.css"), "utf8");
    const rule = /\.ij-dialog \.modal-body \{([^}]*)\}/.exec(css)![1];
    expect(rule).toContain("overflow-y: auto");
    expect(rule).not.toMatch(/overflow:\s*visible/);
  });
});

describe("Compare HEAD, Staged and Local Versions (compareThreeVersions)", () => {
  it("opens the three-pane window read-only with HEAD | Staged | Local", async () => {
    const repo = path.join(testRoot, "repo");
    initRepo(repo, { "f.txt": "head\n" });
    fs.writeFileSync(path.join(repo, "f.txt"), "staged\n");
    git(repo, ["add", "f.txt"]);
    fs.writeFileSync(path.join(repo, "f.txt"), "local\n");
    const posted: any[] = [];
    let receive: (message: any) => Promise<void> = async () => undefined;
    const panel = {
      iconPath: undefined,
      dispose: vi.fn(),
      onDidDispose: () => ({ dispose() {} }),
      webview: {
        html: "",
        cspSource: "csp",
        asWebviewUri: (uri: unknown) => uri,
        postMessage: async (message: unknown) => posted.push(message),
        onDidReceiveMessage: (listener: (message: any) => Promise<void>) => {
          receive = listener;
          return { dispose() {} };
        },
      },
    };
    createWebviewPanel.mockReturnValue(panel);
    const { GitService } = await import("../git/GitService");
    const { showThreeVersionsDiff } = await import("../providers/MergeConflictsPanels");
    const vscode = await import("vscode");
    const context = { extensionUri: { fsPath: "/ext" }, globalState: { get: () => undefined, update: vi.fn() } };
    await showThreeVersionsDiff(context as any, new GitService(repo), "f.txt", vscode.Uri.file(path.join(repo, "f.txt")) as any);
    expect(createWebviewPanel).toHaveBeenCalledWith("intellijGit.compareThreeVersions", "f.txt", -1, expect.anything());
    expect(panel.webview.html).toContain('window.__IG_MERGE_MODE__ = "viewer"');
    await receive({ type: "ready" });
    const init = posted.find((message) => message.type === "viewer-init").init;
    const head = git(repo, ["rev-parse", "HEAD"]).trim();
    expect(init).toMatchObject({ compare: true, titles: [head.slice(0, 8), "Staged", "Local"], texts: ["head\n", "staged\n", "local\n"] });
    await receive({ type: "viewer-finish", sessionId: init.sessionId, result: "CANCEL", snapshot: null });
    expect(panel.dispose).toHaveBeenCalled();
  });
});

describe("three-side diff chunks (ThreeSideDiffColors.LEFT_TO_RIGHT)", () => {
  it("HEAD | Staged | Local of commit-ij-diff-three.png: 2 changes, no conflicts", async () => {
    const { MergeConflictModel } = await import("../merge/MergeModel");
    const lines = (edit: (n: number) => string) => Array.from({ length: 10 }, (_, i) => edit(i + 1)).join("\n") + "\n";
    const head = lines((n) => `line ${n}`);
    const staged = lines((n) => (n === 1 || n === 10 ? `staged change ${n}` : `line ${n}`));
    const local = lines((n) => (n === 1 || n === 10 ? `staged change ${n}` : n === 9 ? "unstaged change 9" : `line ${n}`));
    const merge = new MergeConflictModel([head, staged, local]);
    merge.rediff();
    expect(merge.getConflictsCount()).toBe(1);
    const diff = new MergeConflictModel([head, staged, local]);
    diff.leftToRight = true;
    diff.rediff();
    expect([diff.getChangesCount(), diff.getConflictsCount()]).toEqual([2, 0]);
    expect(diff.getAllChanges().map((change) => change.diffType)).toEqual(["MODIFIED", "MODIFIED"]);
  });
});

describe("several roots: Shelf, the merge/rebase widget and the amend message", () => {
  async function multiRoot() {
    const repo = path.join(testRoot, "repo");
    initRepo(repo, { "a.txt": "a\n" });
    const nested = path.join(repo, "nested");
    initRepo(nested, { "x.txt": "x\n" });
    fs.writeFileSync(path.join(repo, ".git", "info", "exclude"), "nested/\n");
    const { GitService } = await import("../git/GitService");
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const services = new Map([[repo, new GitService(repo)], [nested, new GitService(nested)]]);
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, services.get(repo)!);
    provider.setProject(() => ({ base: repo, roots: [repo, nested], folders: [repo], service: (root: string) => services.get(root)! }));
    const posted: any[] = [];
    (provider as any)._postMessage = (message: any) => posted.push(message);
    const send = (message: any) => (provider as any)._handleMessage(message);
    return { repo, nested, provider, posted, send };
  }

  it("the Shelf lists every root's shelves; Unshelve runs in the shelf's own repository", async () => {
    const { nested, posted, send } = await multiRoot();
    fs.writeFileSync(path.join(nested, "x.txt"), "shelved\n");
    await send({ type: "shelve-files", filePaths: ["nested/x.txt"], name: "nested work" });
    expect(fs.readFileSync(path.join(nested, "x.txt"), "utf-8")).toBe("x\n");
    posted.length = 0;
    await send({ type: "fetch-shelves" });
    const shelves = posted.find((message) => message.type === "shelves-loaded").shelves;
    expect(shelves.map((shelf: any) => shelf.name)).toEqual(["nested work"]);
    expect(shelves[0].id).toMatch(/^nested::shelf_/);
    await send({ type: "unshelve", id: shelves[0].id });
    expect(fs.readFileSync(path.join(nested, "x.txt"), "utf-8")).toBe("shelved\n");
  });

  it("the widget shows another root's merge, and Abort Merge acts on that root", async () => {
    const { repo, nested, posted, send } = await multiRoot();
    git(nested, ["checkout", "-qb", "feature"]);
    fs.writeFileSync(path.join(nested, "x.txt"), "feature\n");
    git(nested, ["commit", "-qam", "feature"]);
    git(nested, ["checkout", "-q", "main"]);
    fs.writeFileSync(path.join(nested, "x.txt"), "main\n");
    git(nested, ["commit", "-qam", "main"]);
    try {
      git(nested, ["merge", "feature"]);
    } catch {
      // the conflict is the point
    }
    await send({ type: "fetch-operation-state" });
    expect(posted.filter((message) => message.type === "operation-state").at(-1).state.type).toBe("merge");
    showWarningMessage.mockResolvedValue("Abort");
    await send({ type: "merge-abort" });
    expect(fs.existsSync(path.join(nested, ".git", "MERGE_HEAD"))).toBe(false);
    expect(fs.existsSync(path.join(repo, ".git", "MERGE_HEAD"))).toBe(false);
    expect(showQuickPick).not.toHaveBeenCalled();
  });

  it("with several roots in a merge, Abort Merge asks which root (GitSelectRootDialog)", async () => {
    const { provider } = await multiRoot();
    const project = (provider as any)._project();
    const states = new Map([[project.roots[0], "merge"], [project.roots[1], "merge"]]);
    const fakeProject = { ...project, service: (root: string) => ({ getOperationState: () => ({ type: states.get(root) }) }) };
    showQuickPick.mockResolvedValueOnce(undefined);
    expect(await (provider as any)._operationRoot(fakeProject, "merge")).toBeNull();
    expect(showQuickPick.mock.calls[0][1].placeHolder).toBe(
      "Multiple Git roots have unfinished merge process, please select root to perform action on.");
    states.set(project.roots[0], "none");
    expect(await (provider as any)._operationRoot(fakeProject, "merge")).toBe(project.roots[1]);
  });

  it("Amend prefills the distinct last messages of the included roots", async () => {
    const { nested, posted, send } = await multiRoot();
    fs.writeFileSync(path.join(nested, "x.txt"), "y\n");
    git(nested, ["commit", "-qam", "nested last"]);
    await send({ type: "fetch-recent-commits", requestId: 1, roots: ["", "nested"] });
    const loaded = posted.find((message) => message.type === "recent-commits-loaded");
    expect(loaded.commits[0].message).toBe("init\nnested last");
    posted.length = 0;
    await send({ type: "fetch-recent-commits", requestId: 2 });
    expect(posted.find((message) => message.type === "recent-commits-loaded").commits[0].message).toBe("init");
  });
});
