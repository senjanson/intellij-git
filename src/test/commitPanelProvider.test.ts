import { describe, it, expect, vi, beforeEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const showErrorMessage = vi.fn();
const showInformationMessage = vi.fn();
const showWarningMessage = vi.fn();
const showQuickPick = vi.fn();
const showInputBox = vi.fn();
const executeCommand = vi.fn();
/** The open documents (workspace.textDocuments) and Save All (the view saves before an operation). */
const mockDocuments: Array<{ uri: { scheme: string; fsPath: string }; isDirty: boolean }> = [];
const saveAll = vi.fn().mockResolvedValue(true);

const mockShelfEntries: any[] = [];
const shelveFiles = vi.fn().mockResolvedValue(undefined);
const unshelve = vi.fn().mockResolvedValue(undefined);
const deleteShelfEntry = vi.fn();
const renameShelfEntry = vi.fn();
const mockChangelists = [
  { id: "default", name: "Changes", isDefault: true, files: [] },
];

vi.mock("vscode", () => ({
  window: {
    showErrorMessage,
    showInformationMessage,
    showWarningMessage,
    showQuickPick,
    showInputBox,
  },
  commands: {
    executeCommand,
  },
  workspace: {
    getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback }),
    get textDocuments() { return mockDocuments; },
    saveAll: (...args: unknown[]) => saveAll(...args),
  },
  Uri: {
    joinPath: (...parts: Array<{ fsPath?: string } | string>) => ({
      fsPath: parts
        .map((part) => (typeof part === "string" ? part : (part.fsPath ?? "")))
        .join("/"),
    }),
  },
}));

vi.mock("../git/ShelfManager", () => ({
  ShelfManager: class {
    getEntries() {
      return mockShelfEntries;
    }
    shelveFiles(...args: unknown[]) {
      return shelveFiles(...args);
    }
    unshelve(...args: unknown[]) {
      return unshelve(...args);
    }
    deleteEntry(...args: unknown[]) { deleteShelfEntry(...args); }
    renameEntry(...args: unknown[]) { renameShelfEntry(...args); }
  },
}));

vi.mock("../git/ChangelistManager", () => ({
  ChangelistManager: class {
    getAll() {
      return mockChangelists;
    }
    pruneFiles() {}
    assignUntracked() {}
    create() {
      return mockChangelists[0];
    }
    remove() {
      return true;
    }
    rename() {
      return true;
    }
    moveFile() {
      return true;
    }
    setDefault() {
      return true;
    }
  },
}));

function createGitService(workspaceRoot = "/repo") {
  return {
    workspaceRoot,
    getStatus: vi.fn().mockResolvedValue({
      staged: [{ path: "staged.ts", status: "modified", staged: true }],
      unstaged: [{ path: "unstaged.ts", status: "modified", staged: false }],
    }),
    getOperationState: vi.fn().mockReturnValue({ type: "none" }),
    stashList: vi.fn().mockResolvedValue([]),
    stashApply: vi.fn().mockResolvedValue(undefined),
    stashPop: vi.fn().mockResolvedValue(undefined),
    stashDrop: vi.fn().mockResolvedValue(undefined),
    stageFile: vi.fn().mockResolvedValue(undefined),
    unstageFile: vi.fn().mockResolvedValue(undefined),
    stageFiles: vi.fn().mockResolvedValue(undefined),
    unstageFiles: vi.fn().mockResolvedValue(undefined),
    stageHunk: vi.fn().mockResolvedValue(undefined),
    // D22-B: the webview's hunk text is applied as that hunk of Git's bytes (GitService.hunkPatch).
    hunkPatch: vi.fn(async (_path: string, _staged: boolean, patch: string) => patch),
    unstageHunk: vi.fn().mockResolvedValue(undefined),
    stageLines: vi.fn().mockResolvedValue(undefined),
    getWorkingDiff: vi.fn().mockResolvedValue("diff"),
    getIgnoredFiles: vi.fn().mockResolvedValue([]),
    revertFile: vi.fn().mockResolvedValue(undefined),
    revertUnstagedFiles: vi.fn().mockResolvedValue(undefined),
    commit: vi.fn().mockResolvedValue("abc1234"),
    commitSigned: vi.fn().mockResolvedValue("abc1234"),
    push: vi.fn().mockResolvedValue(undefined),
    createAmendFixup: vi.fn().mockResolvedValue(undefined),
    rebaseSkip: vi.fn().mockResolvedValue(undefined),
    git: vi.fn().mockResolvedValue(""),
    // Git commit checks: on a branch, no config values.
    gitAllowNonZero: vi.fn(async (args: string[]) => (args[0] === "symbolic-ref" ? "refs/heads/main\n" : "")),
    executeInteractiveRebase: vi.fn().mockResolvedValue(undefined),
    headState: vi.fn().mockResolvedValue({ ref: "refs/heads/main", hash: "amend-hash" }),
    squashIntoCommit: vi.fn().mockResolvedValue(undefined),
  } as any;
}

function createWebviewView() {
  const postMessage = vi.fn();
  let onMessage: ((msg: any) => void | Promise<void>) | undefined;
  let onDispose: (() => void) | undefined;
  return {
    view: {
      onDidDispose: (handler: () => void) => { onDispose = handler; },
      webview: {
        options: {},
        html: "",
        postMessage,
        onDidReceiveMessage: (handler: (msg: any) => void | Promise<void>) => {
          onMessage = handler;
          return { dispose() {} };
        },
        asWebviewUri: (value: any) => value,
      },
    } as any,
    postMessage,
    dispose: () => onDispose?.(),
    async dispatch(msg: any) {
      if (!onMessage) {
        throw new Error("Webview handler not registered");
      }
      await onMessage(msg);
    },
  };
}

function deferredPromise<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("CommitPanelProvider", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    shelveFiles.mockResolvedValue(undefined);
    unshelve.mockResolvedValue(undefined);
    mockShelfEntries.length = 0;
    mockChangelists[0].files = [];
    mockDocuments.length = 0;
    saveAll.mockResolvedValue(true);
  });

  it("webview-ready 会推送状态和 changelist 数据", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const gitService = createGitService();
    const webview = createWebviewView();
    const provider = new CommitPanelProvider(
      { fsPath: "/extension" } as any,
      gitService,
    );

    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    await webview.dispatch({ type: "webview-ready" });

    expect(gitService.getStatus).toHaveBeenCalled();
    expect(webview.postMessage).toHaveBeenCalledWith({
      type: "staged-files-updated",
      staged: [{ path: "staged.ts", status: "modified", staged: true }],
      unstaged: [{ path: "unstaged.ts", status: "modified", staged: false }],
    });
    expect(webview.postMessage).toHaveBeenCalledWith({
      type: "changelists-loaded",
      changelists: mockChangelists,
    });
  });

  it("stage-file 与 unstage-file 会通过队列串行执行", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const gitService = createGitService();
    const firstStage = deferredPromise<void>();
    gitService.stageFile.mockReturnValue(firstStage.promise);

    const provider = new CommitPanelProvider(
      { fsPath: "/extension" } as any,
      gitService,
    );

    const stagePromise = (provider as any)._handleMessage({
      type: "stage-file",
      path: "a.ts",
    });
    const unstagePromise = (provider as any)._handleMessage({
      type: "unstage-file",
      path: "a.ts",
    });

    await Promise.resolve();
    expect(gitService.stageFile).toHaveBeenCalledWith("a.ts");
    expect(gitService.unstageFile).not.toHaveBeenCalled();

    firstStage.resolve();
    await stagePromise;
    await unstagePromise;

    expect(gitService.unstageFile).toHaveBeenCalledWith("a.ts");
  });

  it("排队中的消息始终使用入队时解析到的仓库", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const repoA = createGitService("/repo-a");
    const repoB = createGitService("/repo-b");
    const firstStage = deferredPromise<void>();
    repoA.stageFile
      .mockReturnValueOnce(firstStage.promise)
      .mockResolvedValue(undefined);
    let activeService = repoA;
    const provider = new CommitPanelProvider(
      { fsPath: "/extension" } as any,
      repoA,
      () => activeService,
    );

    const first = (provider as any)._handleMessage({
      type: "stage-file",
      path: "a-first.ts",
    });
    const queued = (provider as any)._handleMessage({
      type: "stage-file",
      path: "a-queued.ts",
    });
    await Promise.resolve();
    activeService = repoB;

    firstStage.resolve();
    await first;
    await queued;

    expect(repoA.stageFile).toHaveBeenNthCalledWith(1, "a-first.ts");
    expect(repoA.stageFile).toHaveBeenNthCalledWith(2, "a-queued.ts");
    expect(repoB.stageFile).not.toHaveBeenCalled();

    await (provider as any)._handleMessage({
      type: "stage-file",
      path: "b-next.ts",
    });
    expect(repoB.stageFile).toHaveBeenCalledWith("b-next.ts");
  });

  it("冲突对话框所在的仓库在活动仓库变化前一直保持", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const repoA = createGitService("/repo-a");
    const repoB = createGitService("/repo-b");
    const repoC = createGitService("/repo-c");
    let activeService = repoB;
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, repoB, () => activeService);
    (provider as any)._webviewReady = true;

    await provider.showConflictsDialog(repoA as any);
    await (provider as any)._handleMessage({ type: "stage-file", path: "conflict.txt", workspaceRoot: "/repo-a" });
    expect(repoA.stageFile).toHaveBeenCalledWith("conflict.txt");
    expect(repoB.stageFile).not.toHaveBeenCalled();

    activeService = repoC;
    await (provider as any)._handleMessage({ type: "stage-file", path: "c.txt" });
    expect(repoC.stageFile).toHaveBeenCalledWith("c.txt");
  });

  it("Rollback 不弹确认（performStageOperation），执行中切换仓库不会改变目标仓库", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const repoA = createGitService("/repo-a");
    const repoB = createGitService("/repo-b");
    let activeService = repoA;
    const provider = new CommitPanelProvider(
      { fsPath: "/extension" } as any,
      repoA,
      () => activeService,
    );

    repoA.getStatus.mockResolvedValue({
      staged: [],
      unstaged: [{ path: "repo-a-only.ts", status: "modified", staged: false }],
    });
    const operation = (provider as any)._handleMessage({
      type: "rollback-unstaged",
      paths: ["repo-a-only.ts"],
    });
    activeService = repoB;
    await operation;

    expect(showWarningMessage).not.toHaveBeenCalled();
    expect(repoA.revertUnstagedFiles).toHaveBeenCalledWith(["repo-a-only.ts"]);
    expect(repoB.revertUnstagedFiles).not.toHaveBeenCalled();
    expect(repoA.getStatus).toHaveBeenCalled();
    expect(repoB.getStatus).not.toHaveBeenCalled();
  });

  it("shelve-files 与暂存操作共享同一个 Git 操作队列", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const gitService = createGitService();
    const pendingShelf = deferredPromise<void>();
    shelveFiles.mockReturnValueOnce(pendingShelf.promise);
    const provider = new CommitPanelProvider(
      { fsPath: "/extension" } as any,
      gitService,
    );

    const shelfPromise = (provider as any)._handleMessage({
      type: "shelve-files",
      filePaths: ["a.ts"],
      name: "Work in progress",
    });
    const stagePromise = (provider as any)._handleMessage({
      type: "stage-file",
      path: "b.ts",
    });

    await Promise.resolve();
    await Promise.resolve();
    // D22-B part 2: no changelists given, so no file is shelved partially (empty `partial`).
    expect(shelveFiles).toHaveBeenCalledWith(
      ["a.ts"],
      "Work in progress",
      false,
      {},
    );
    expect(gitService.stageFile).not.toHaveBeenCalled();

    pendingShelf.resolve();
    await shelfPromise;
    await stagePromise;

    expect(gitService.stageFile).toHaveBeenCalledWith("b.ts");
  });

  it("Rollback 只丢弃未暂存改动，不触碰同一文件已暂存的部分", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const gitService = createGitService();
    gitService.getStatus.mockResolvedValue({
      staged: [{ path: "partial.ts", status: "modified", staged: true }],
      unstaged: [
        { path: "partial.ts", status: "modified", staged: false },
        { path: "new.ts", status: "untracked", staged: false },
      ],
    });
    const provider = new CommitPanelProvider(
      { fsPath: "/extension" } as any,
      gitService,
    );
    await (provider as any)._handleMessage({
      type: "rollback-unstaged",
      paths: ["partial.ts", "new.ts", "staged-only.ts"],
    });

    // IntelliJ GitRevertOperation: `git checkout -- paths` for UNSTAGED nodes.
    expect(gitService.revertUnstagedFiles).toHaveBeenCalledWith(["partial.ts"]);
    expect(gitService.revertFile).not.toHaveBeenCalled();
    expect(gitService.unstageFiles).not.toHaveBeenCalled();
  });

  it("Rollback 失败时报告错误并刷新真实状态", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const gitService = createGitService();
    gitService.revertUnstagedFiles.mockRejectedValueOnce(new Error("file is locked"));
    const provider = new CommitPanelProvider(
      { fsPath: "/extension" } as any,
      gitService,
    );
    await (provider as any)._handleMessage({
      type: "rollback-unstaged",
      paths: ["unstaged.ts"],
    });

    expect(showErrorMessage).toHaveBeenCalledWith("Failed to Rollback Files: file is locked");
    expect(gitService.getStatus).toHaveBeenCalledTimes(2);
  });

  it("amend fixup 失败会通知 Webview 且不会显示 autosquash 成功提示", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const gitService = createGitService();
    gitService.createAmendFixup.mockRejectedValueOnce(new Error("fixup failed"));
    const webview = createWebviewView();
    const provider = new CommitPanelProvider(
      { fsPath: "/extension" } as any,
      gitService,
    );
    provider.resolveWebviewView(webview.view, {} as any, {} as any);

    await (provider as any)._handleMessage({
      type: "commit-amend-specific",
      targetHash: "deadbeef",
      message: "fixup message",
    });

    expect(webview.postMessage).toHaveBeenCalledWith({
      type: "commit-error",
      error: "fixup failed",
    });
    expect(showInformationMessage).not.toHaveBeenCalledWith(
      expect.stringContaining('Created "amend!" fixup commit'),
      expect.anything(),
      expect.anything(),
    );
  });

  it("amend fixup 成功会立即刷新，再询问 autosquash", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const gitService = createGitService();
    const webview = createWebviewView();
    const provider = new CommitPanelProvider(
      { fsPath: "/extension" } as any,
      gitService,
    );
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    showInformationMessage.mockResolvedValueOnce("Later");

    await (provider as any)._handleMessage({
      type: "commit-amend-specific",
      targetHash: "deadbeef",
      message: "fixup message",
    });

    expect(webview.postMessage).toHaveBeenCalledWith({ type: "commit-success" });
    expect(gitService.getStatus).toHaveBeenCalled();
    expect(showInformationMessage).toHaveBeenCalledWith(
      expect.stringContaining('Created "amend!" fixup commit'),
      "Run Rebase --autosquash",
      "Later",
    );
  });

  it("amend autosquash 完成后不会让 Git 操作队列自锁", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const gitService = createGitService();
    gitService.git.mockResolvedValue("parent-hash\n");
    showInformationMessage.mockResolvedValueOnce("Run Rebase --autosquash");
    const provider = new CommitPanelProvider(
      { fsPath: "/extension" } as any,
      gitService,
    );

    await (provider as any)._handleMessage({
      type: "commit-amend-specific",
      targetHash: "deadbeef",
      message: "fixup message",
    });
    await (provider as any)._handleMessage({
      type: "stage-file",
      path: "after-rebase.ts",
    });

    // D22-C #8: only the amend! commit just created is squashed into its target
    // (GitAmendSpecificCommitSquasher), not every fixup of the branch (--autosquash).
    expect(gitService.squashIntoCommit).toHaveBeenCalledWith("deadbeef", "amend-hash", { useFixupMessage: true });
    expect(gitService.executeInteractiveRebase).not.toHaveBeenCalled();
    expect(gitService.stageFile).toHaveBeenCalledWith("after-rebase.ts");
  });

  it.each([
    ["commit-and-push", false],
    ["commit-and-push-no-verify", true],
  ])("%s 在 push 失败时保留已成功 commit 的完成状态", async (type, noVerify) => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const gitService = createGitService();
    gitService.push.mockRejectedValueOnce(new Error("remote rejected"));
    const webview = createWebviewView();
    const provider = new CommitPanelProvider(
      { fsPath: "/extension" } as any,
      gitService,
    );
    provider.resolveWebviewView(webview.view, {} as any, {} as any);

    await (provider as any)._handleMessage({
      type,
      message: "completed locally",
      amend: false,
    });

    expect(gitService.commit).toHaveBeenCalledWith(
      "completed locally",
      false,
      noVerify,
      { author: undefined, signOff: undefined },
    );
    expect(webview.postMessage).toHaveBeenCalledWith({
      type: "commit-success",
      hash: "abc1234",
    });
    expect(webview.postMessage).toHaveBeenCalledWith({
      type: "error",
      message: expect.stringContaining("succeeded, but push failed"),
    });
    expect(webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "commit-error" }),
    );
    expect(gitService.getStatus).toHaveBeenCalled();
  });

  it.each([
    ["commit-single-file", { path: "only.ts", message: "single file" }],
    ["commit-file-dialog", { path: "only.ts" }],
  ])("%s 成功时要求 Webview 保留主提交草稿", async (type, payload) => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const gitService = createGitService();
    const webview = createWebviewView();
    const provider = new CommitPanelProvider(
      { fsPath: "/extension" } as any,
      gitService,
    );
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    showInputBox.mockResolvedValueOnce("dialog message");

    await (provider as any)._handleMessage({ type, ...payload });

    expect(webview.postMessage).toHaveBeenCalledWith({
      type: "commit-success",
      preserveDraft: true,
    });
    expect(gitService.getStatus).toHaveBeenCalled();
  });
  it("status reads cannot overtake a queued staging operation", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const git = createGitService();
    const staging = deferredPromise();
    git.stageFiles.mockReturnValueOnce(staging.promise);
    const webview = createWebviewView();
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, git);
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    const operation = (provider as any)._handleMessage({ type: "stage-files", paths: ["a.ts"], requestId: 1 });
    const refresh = (provider as any)._handleMessage({ type: "fetch-status" });
    await Promise.resolve();
    expect(git.getStatus).not.toHaveBeenCalled();
    expect(webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "staged-files-updated" }));
    staging.resolve();
    await Promise.all([operation, refresh]);
    const messages = webview.postMessage.mock.calls.map(([message]) => message);
    expect(messages.findIndex((m) => m.type === "staged-files-updated")).toBeLessThan(
      messages.findIndex((m) => m.type === "staging-operation-finished"),
    );
    expect(messages).toContainEqual({ type: "staging-operation-finished", requestId: 1, error: undefined });
    expect(git.getStatus).toHaveBeenCalledTimes(2);
  });

  it("a failed staging operation still completes when its status refresh also fails", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const git = createGitService();
    git.stageFiles.mockRejectedValueOnce(new Error("index locked"));
    git.getStatus.mockRejectedValueOnce(new Error("status unavailable"));
    const webview = createWebviewView();
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, git);
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    await (provider as any)._handleMessage({ type: "stage-files", paths: ["a.ts"], requestId: 2 });
    // StagingAreaOperation reports the failure in a notification named after the operation.
    expect(showErrorMessage).toHaveBeenCalledWith("Failed to Stage Files: index locked");
    expect(webview.postMessage).toHaveBeenCalledWith({ type: "commit-status-error", message: "status unavailable" });
    expect(webview.postMessage).toHaveBeenCalledWith({ type: "staging-operation-finished", requestId: 2, error: "index locked" });
    await (provider as any)._handleMessage({ type: "fetch-status" });
    expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "staged-files-updated" }));
  });

  it.each(["stage-hunk", "unstage-hunk", "stage-lines", "unstage-lines"])("%s reports failure and settles the matching request", async (type) => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const git = createGitService();
    git.stageHunk.mockRejectedValueOnce(new Error("patch rejected"));
    git.unstageHunk.mockRejectedValueOnce(new Error("patch rejected"));
    git.stageLines.mockRejectedValueOnce(new Error("patch rejected"));
    const webview = createWebviewView();
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, git);
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    await (provider as any)._handleMessage({ type, path: "a.ts", filePath: "a.ts", patch: "patch", lineRefs: [], requestId: 3 });
    expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "file-diff-loaded", filePath: "a.ts", requestId: 3, error: "patch rejected", staged: type.startsWith("unstage"),
    }));
    expect(webview.postMessage).toHaveBeenCalledWith({ type: "staging-operation-finished", requestId: 3, error: "patch rejected" });
    expect(git.getStatus).toHaveBeenCalled();
  });

  it("ignored-file failures retain request identity and a visible error", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const git = createGitService();
    git.getIgnoredFiles.mockRejectedValueOnce(new Error("not a repository"));
    const webview = createWebviewView();
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, git);
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    await (provider as any)._handleMessage({ type: "fetch-ignored-files", requestId: 4 });
    expect(webview.postMessage).toHaveBeenCalledWith({ type: "ignored-files-loaded", files: [], requestId: 4, error: "not a repository" });
  });

  it("discards old responses across an A → B → A repository switch", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const repoA = createGitService("/a");
    const repoB = createGitService("/b");
    const oldRead = deferredPromise<string[]>();
    repoA.getIgnoredFiles.mockReturnValueOnce(oldRead.promise);
    let active = repoA;
    const webview = createWebviewView();
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, repoA, () => active);
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    const previous = (provider as any)._handleMessage({ type: "fetch-ignored-files", requestId: 1 });
    active = repoB;
    await (provider as any)._handleMessage({ type: "fetch-ignored-files", requestId: 2 });
    active = repoA;
    await (provider as any)._handleMessage({ type: "fetch-ignored-files", requestId: 3 });
    oldRead.resolve(["stale"]);
    await previous;
    expect(webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ requestId: 1 }));
    expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ requestId: 3, files: [] }));
    expect(webview.postMessage.mock.calls.filter(([m]) => m.type === "commit-repository-changed")).toHaveLength(3);
  });

  it("a disposed view's late read cannot populate its replacement", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const git = createGitService();
    const read = deferredPromise<any>();
    git.getStatus.mockReturnValueOnce(read.promise);
    const previous = createWebviewView();
    const current = createWebviewView();
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, git);
    provider.resolveWebviewView(previous.view, {} as any, {} as any);
    const pending = (provider as any)._handleMessage({ type: "fetch-status" });
    await Promise.resolve();
    previous.dispose();
    provider.resolveWebviewView(current.view, {} as any, {} as any);
    read.resolve({ staged: [], unstaged: [] });
    await pending;
    expect(previous.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "staged-files-updated" }));
    expect(current.postMessage).not.toHaveBeenCalled();
    await current.dispatch({ type: "fetch-status" });
    expect(current.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "staged-files-updated" }));
  });

  it("counts a partially staged path once in the badge", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const git = createGitService();
    git.getStatus.mockResolvedValue({ staged: [{ path: "a.ts", staged: true }], unstaged: [{ path: "a.ts", staged: false }] });
    const webview = createWebviewView();
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, git);
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    await webview.dispatch({ type: "fetch-status" });
    expect(webview.view.badge).toEqual({ value: 1, tooltip: "1 changed file" });
  });

  it("clears the badge with a badge of 0 when the last change is committed", async () => {
    // A webview view's badge set to undefined keeps the number shown on the activity bar.
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const git = createGitService();
    git.getStatus.mockResolvedValue({ staged: [], unstaged: [{ path: "a.ts", staged: false }, { path: "b.ts", staged: false }] });
    const webview = createWebviewView();
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, git);
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    await webview.dispatch({ type: "fetch-status" });
    expect(webview.view.badge).toEqual({ value: 2, tooltip: "2 changed files" });
    git.getStatus.mockResolvedValue({ staged: [], unstaged: [] });
    await webview.dispatch({ type: "fetch-status" });
    expect(webview.view.badge).toEqual({ value: 0, tooltip: "" });
  });

  it("shows the count before the view is first opened, on the view once it is", async () => {
    // A webview view has no badge until it is resolved; the activity bar adds up the container's badges.
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const git = createGitService();
    git.getStatus.mockResolvedValue({ staged: [], unstaged: [{ path: "a.ts", staged: false }, { path: "b.ts", staged: false }] });
    const holder: { badge?: { value: number; tooltip: string } } = {};
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, git);
    provider.setBadgeHolder(holder);
    expect(holder.badge).toEqual({ value: 0, tooltip: "" });
    await provider.refresh();
    expect(holder.badge).toEqual({ value: 2, tooltip: "2 changed files" });

    const webview = createWebviewView();
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    expect(webview.view.badge).toEqual({ value: 2, tooltip: "2 changed files" });
    expect(holder.badge).toEqual({ value: 0, tooltip: "" });
    git.getStatus.mockResolvedValue({ staged: [], unstaged: [{ path: "a.ts", staged: false }] });
    await webview.dispatch({ type: "fetch-status" });
    expect(webview.view.badge).toEqual({ value: 1, tooltip: "1 changed file" });
    expect(holder.badge).toEqual({ value: 0, tooltip: "" });

    webview.dispose();
    expect(holder.badge).toEqual({ value: 1, tooltip: "1 changed file" });
    git.getStatus.mockResolvedValue({ staged: [], unstaged: [] });
    await provider.refresh();
    expect(holder.badge).toEqual({ value: 0, tooltip: "" });
  });

  it("lists a tracked file's unsaved changes as an unstaged change, not an untracked or ignored file's", async () => {
    // GitStageTracker.doUpdateState: a modified document of a tracked file gets worktree status 'M'
    // unless Git already shows an unstaged change; the change markers and file colors keep Git's status.
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-unsaved-")));
    const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-elsewhere-")));
    for (const name of ["staged.ts", "unstaged.ts", "new.ts", "ignored.log", "src/clean.ts", "saved.ts"]) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), "x\n");
    }
    fs.writeFileSync(path.join(elsewhere, "x.ts"), "x\n");
    const git = createGitService(root);
    const status = {
      staged: [{ path: "staged.ts", status: "modified", staged: true }],
      unstaged: [{ path: "unstaged.ts", status: "modified", staged: false }, { path: "new.ts", status: "untracked", staged: false }],
    };
    git.getStatus.mockResolvedValue(status);
    git.trackedAmong = vi.fn(async (paths: string[]) => new Set(paths.filter((filePath) => filePath !== "ignored.log")));
    const document = (fsPath: string, isDirty = true, scheme = "file") => ({ uri: { scheme, fsPath }, isDirty });
    mockDocuments.push(
      ...["staged.ts", "unstaged.ts", "new.ts", "ignored.log", "src/clean.ts"].map((name) => document(path.join(root, name))),
      document(path.join(root, "saved.ts"), false), document(path.join(root, "gone.ts")), document(path.join(elsewhere, "x.ts")),
      document("Untitled-1", true, "untitled"),
    );
    const webview = createWebviewView();
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, git);
    const loaded = vi.fn();
    provider.onDidLoadStatus(loaded);
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    await webview.dispatch({ type: "fetch-status" });

    expect(git.trackedAmong).toHaveBeenCalledWith(["staged.ts", "ignored.log", "src/clean.ts"]);
    expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "staged-files-updated",
      staged: status.staged,
      unstaged: [
        ...status.unstaged,
        { path: "staged.ts", status: "modified", staged: false },
        { path: "src/clean.ts", status: "modified", staged: false },
      ],
    }));
    expect(webview.view.badge).toEqual({ value: 4, tooltip: "4 changed files" });
    expect(loaded).toHaveBeenCalledWith({ root, ...status });
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(elsewhere, { recursive: true, force: true });
  });

  it("an operation of the view starts from the documents saved, a hunk of the diff preview does not", async () => {
    // StagingAreaOperationAction.performStageOperation / RollbackAction: saveAllDocuments, then the operation.
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const git = createGitService();
    mockDocuments.push({ uri: { scheme: "file", fsPath: "/repo/a.ts" }, isDirty: true });
    const webview = createWebviewView();
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, git);
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    await webview.dispatch({ type: "stage-files", paths: ["a.ts"], requestId: 1 });
    expect(saveAll).toHaveBeenCalledTimes(1);
    expect(saveAll.mock.invocationCallOrder[0]).toBeLessThan(git.stageFiles.mock.invocationCallOrder[0]);

    saveAll.mockClear();
    await webview.dispatch({ type: "stage-hunk", path: "a.ts", patch: "patch", requestId: 2 });
    expect(git.stageHunk).toHaveBeenCalled();
    expect(saveAll).not.toHaveBeenCalled();
    await webview.dispatch({ type: "fetch-status" });
    expect(saveAll).not.toHaveBeenCalled();
  });

  it.each([
    ["Save All answers false", () => saveAll.mockResolvedValue(false)],
    ["Save All throws", () => saveAll.mockRejectedValue(new Error("EACCES: permission denied"))],
  ])("an operation whose documents cannot be saved does not run, and the webview's request is answered (%s)", async (_case, fail) => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const git = createGitService();
    git.rebaseContinue = vi.fn().mockResolvedValue(undefined);
    mockDocuments.push({ uri: { scheme: "file", fsPath: "/repo/a.ts" }, isDirty: true });
    fail();
    const webview = createWebviewView();
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, git);
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    const refused = expect.stringContaining("Cannot save a.ts");

    await webview.dispatch({ type: "stage-files", paths: ["a.ts"], requestId: 7 });
    expect(git.stageFiles).not.toHaveBeenCalled();
    expect(webview.postMessage).toHaveBeenCalledWith({ type: "staging-operation-finished", requestId: 7, error: refused });
    await webview.dispatch({ type: "commit", message: "message" });
    expect(git.commit).not.toHaveBeenCalled();
    expect(webview.postMessage).toHaveBeenCalledWith({ type: "commit-error", error: refused });
    await webview.dispatch({ type: "rebase-continue", requestId: 8 });
    expect(git.rebaseContinue).not.toHaveBeenCalled();
    expect(webview.postMessage).toHaveBeenCalledWith({ type: "commit-operation-finished", requestId: 8, error: refused });
    expect(showErrorMessage).toHaveBeenCalledWith(refused);
    expect(showErrorMessage).not.toHaveBeenCalledWith(expect.stringContaining("Operation failed"));
  });

  it("Rollback of a file with only unsaved changes rolls it back once they are saved", async () => {
    // RollbackAction: saveAllDocuments first, then the changes are collected.
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const git = createGitService();
    git.getStatus.mockResolvedValue({ staged: [], unstaged: [] });
    mockDocuments.push({ uri: { scheme: "file", fsPath: "/repo/a.ts" }, isDirty: true });
    saveAll.mockImplementation(async () => {
      git.getStatus.mockResolvedValue({ staged: [], unstaged: [{ path: "a.ts", status: "modified", staged: false }] });
      return true;
    });
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, git);
    await (provider as any)._handleMessage({ type: "rollback-unstaged", paths: ["a.ts"] });
    expect(git.revertUnstagedFiles).toHaveBeenCalledWith(["a.ts"]);
    expect(showInformationMessage).not.toHaveBeenCalledWith("Nothing to rollback.");
  });

  it("rejects an old view's action after the active repository changes", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const repoA = createGitService("/a");
    const repoB = createGitService("/b");
    let active = repoA;
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, repoA, () => active);
    const webview = createWebviewView();
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    await webview.dispatch({ type: "webview-ready" });
    const identity = webview.postMessage.mock.calls.find(([m]) => m.type === "commit-repository-changed")![0];
    active = repoB;
    const oldMessage = { type: "stage-files", paths: ["same-name.ts"], workspaceRoot: "/a", repositoryGeneration: identity.generation };
    await expect((provider as any)._handleMessage(oldMessage)).rejects.toThrow("active repository changed");
    active = repoA;
    await expect((provider as any)._handleMessage(oldMessage)).rejects.toThrow("active repository changed");
    expect(repoA.stageFiles).not.toHaveBeenCalled();
    expect(repoB.stageFiles).not.toHaveBeenCalled();
  });

  it.each([["stash-drop", false], ["stash-clear", false], ["stash-apply", true]] as const)("%s saves the documents first: %s", async (type, saves) => {
    // GitStashUtils.dropStashWithConfirmation / clearStashesWithConfirmation leave the working tree
    // and save nothing; an unstash changes it (VcsFreezingProcess.saveAndBlock).
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const git = createGitService();
    git.stashList.mockResolvedValue([{ index: 0, hash: "abc", message: "WIP" }]);
    git.stashClear = vi.fn().mockResolvedValue(undefined);
    mockDocuments.push({ uri: { scheme: "file", fsPath: "/repo/a.ts" }, isDirty: true });
    showWarningMessage.mockResolvedValueOnce("Yes");
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, git);
    await (provider as any)._handleMessage(type === "stash-clear" ? { type } : { type, index: 0, hash: "abc" });
    expect(type === "stash-drop" ? git.stashDrop : type === "stash-clear" ? git.stashClear : git.stashApply).toHaveBeenCalled();
    expect(saveAll).toHaveBeenCalledTimes(saves ? 1 : 0);
  });

  it.each(["stash-apply", "stash-pop", "stash-drop"])("%s forwards the selected identity and refreshes after partial failure", async (type) => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const git = createGitService();
    const method = type === "stash-apply" ? git.stashApply : type === "stash-pop" ? git.stashPop : git.stashDrop;
    method.mockRejectedValueOnce(new Error("conflicts remain"));
    // GitDropStashAction asks "Remove Stash stash@{1}?" first.
    if (type === "stash-drop") showWarningMessage.mockResolvedValueOnce("Yes");
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, git);
    await (provider as any)._handleMessage({ type, index: 1, hash: "selected-stash" });
    expect(method).toHaveBeenCalledWith(1, "selected-stash");
    expect(git.getStatus).toHaveBeenCalledTimes(1);
    // The confirmation looks the stash message up; the refresh reloads the list.
    expect(git.stashList).toHaveBeenCalledTimes(type === "stash-drop" ? 2 : 1);
    expect(showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("conflicts remain"));
  });

  it.each(["delete-shelf", "rename-shelf"])("%s waits for a running unshelve before changing its recovery entry", async (type) => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const git = createGitService();
    const pending = deferredPromise();
    unshelve.mockReturnValueOnce(pending.promise);
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, git);
    const apply = (provider as any)._handleMessage({ type: "unshelve", id: "shelf-one" });
    const mutate = (provider as any)._handleMessage({ type, id: "shelf-one", name: "new name" });
    await Promise.resolve();
    expect(unshelve).toHaveBeenCalled();
    expect(deleteShelfEntry).not.toHaveBeenCalled();
    expect(renameShelfEntry).not.toHaveBeenCalled();
    pending.resolve();
    await Promise.all([apply, mutate]);
    expect(type === "delete-shelf" ? deleteShelfEntry : renameShelfEntry).toHaveBeenCalled();
  });

  it("refreshes recovery shelves and actual status when shelving reports a rollback failure", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const git = createGitService();
    const webview = createWebviewView();
    shelveFiles.mockRejectedValueOnce(new Error("recovery shelf retained"));
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, git);
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    await (provider as any)._handleMessage({ type: "shelve-files", filePaths: ["a.ts"], name: "recovery" });
    expect(git.getStatus).toHaveBeenCalled();
    expect(webview.postMessage).toHaveBeenCalledWith({ type: "shelves-loaded", shelves: mockShelfEntries });
  });

  it.each(["commit", "commit-no-verify", "commit-signed"])("%s is not reported as failed if its auxiliary state refresh fails", async (type) => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const git = createGitService();
    const webview = createWebviewView();
    git.getOperationState.mockImplementationOnce(() => { throw new Error("state unavailable"); });
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, git);
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    await (provider as any)._handleMessage({ type, message: "completed commit" });
    expect(webview.postMessage).toHaveBeenCalledWith({ type: "commit-success", hash: "abc1234" });
    expect(webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "commit-error" }));
    expect(webview.postMessage).toHaveBeenCalledWith({ type: "error", message: expect.stringContaining("state unavailable") });
  });

  it("passes the line-preview snapshot to GitService", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const git = createGitService();
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, git);
    await (provider as any)._handleMessage({ type: "stage-lines", filePath: "a.ts", lineRefs: ["0:add:1"], expectedDiff: "shown diff" });
    expect(git.stageLines).toHaveBeenCalledWith("a.ts", ["0:add:1"], false, "shown diff");
  });

  it("acknowledges a failed operation after refreshing its real effects, even if status also fails", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const git = createGitService();
    const webview = createWebviewView();
    git.rebaseSkip.mockRejectedValueOnce(new Error("next commit conflicts"));
    git.getStatus.mockRejectedValueOnce(new Error("status unavailable"));
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, git);
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    await (provider as any)._handleMessage({ type: "rebase-skip", requestId: 23 });
    expect(git.rebaseSkip).toHaveBeenCalledOnce();
    expect(webview.postMessage).toHaveBeenCalledWith({ type: "commit-status-error", message: "status unavailable" });
    expect(webview.postMessage).toHaveBeenLastCalledWith({ type: "commit-operation-finished", requestId: 23, error: "next commit conflicts" });
    await (provider as any)._handleMessage({ type: "rebase-skip", requestId: 24 });
    expect(webview.postMessage).toHaveBeenLastCalledWith({ type: "commit-operation-finished", requestId: 24, error: undefined });
  });

  it("stash-list reads wait for a running stash mutation", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const git = createGitService();
    const pending = deferredPromise();
    git.stashPop.mockReturnValueOnce(pending.promise);
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, git);
    const mutation = (provider as any)._handleMessage({ type: "stash-pop", index: 0, hash: "selected" });
    const read = (provider as any)._handleMessage({ type: "fetch-stash-list" });
    await Promise.resolve();
    expect(git.stashList).not.toHaveBeenCalled();
    pending.resolve();
    await Promise.all([mutation, read]);
    expect(git.stashList).toHaveBeenCalledTimes(2);
  });

  it("status reads do not wait for the push that follows a commit", async () => {
    // A slow network or a credential prompt must not freeze the panel.
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const git = createGitService();
    const push = deferredPromise();
    git.push.mockReturnValueOnce(push.promise);
    const webview = createWebviewView();
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, git);
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    const committing = (provider as any)._handleMessage({ type: "commit-and-push", message: "msg", amend: false });
    await vi.waitFor(() => expect(git.push).toHaveBeenCalled());
    git.getStatus.mockClear();
    await (provider as any)._handleMessage({ type: "fetch-status" });
    expect(git.getStatus).toHaveBeenCalledTimes(1);
    push.resolve();
    await committing;
    expect(showInformationMessage).toHaveBeenCalledWith("Committed and pushed: abc1234");
  });

  it("settles an operation when the preferred root changes without a panel switch", async () => {
    // e.g. Compare Branches → Show History sets the preferred root but does not
    // refresh this panel; the webview still displays A and waits for this reply.
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const repoA = createGitService("/a");
    const repoB = createGitService("/b");
    let active = repoA;
    const staging = deferredPromise();
    repoA.stageFiles.mockReturnValueOnce(staging.promise);
    const webview = createWebviewView();
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, repoA, () => active);
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    const operation = (provider as any)._handleMessage({ type: "stage-files", paths: ["a.ts"], requestId: 5 });
    await Promise.resolve();
    active = repoB;
    staging.resolve();
    await operation;
    expect(webview.postMessage).toHaveBeenCalledWith({ type: "staging-operation-finished", requestId: 5, error: undefined });
  });

  it("reports a commit that finishes after the panel switched repositories with its generation", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const repoA = createGitService("/a");
    const repoB = createGitService("/b");
    let active = repoA;
    const commit = deferredPromise<string>();
    repoA.commit.mockReturnValueOnce(commit.promise);
    const webview = createWebviewView();
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, repoA, () => active);
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    const committing = (provider as any)._handleMessage({ type: "commit", message: "A change", amend: false });
    await Promise.resolve();
    active = repoB;
    const refresh = provider.refresh();
    commit.resolve("abc1234");
    await Promise.all([committing, refresh]);
    const switched = webview.postMessage.mock.calls.map(([m]) => m).filter((m) => m.type === "commit-repository-changed");
    expect(switched.map((m) => m.workspaceRoot)).toEqual(["/a", "/b"]);
    expect(webview.postMessage).toHaveBeenCalledWith({ type: "commit-success", hash: "abc1234", generation: switched[0].generation });
    expect(repoB.getStatus).toHaveBeenCalled();
    // The Git commit checks read the status before the commit; the panel reads it once.
    expect(repoA.getStatus).toHaveBeenCalledTimes(2);
    expect(repoA.getStatus.mock.invocationCallOrder[0]).toBeLessThan(repoA.commit.mock.invocationCallOrder[0]);
  });

  it("Commit All stages the tracked changes in the same queued task before committing", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const git = createGitService();
    git.getStatus.mockResolvedValue({
      staged: [],
      unstaged: [
        { path: "tracked.ts", status: "modified", staged: false },
        { path: "removed.ts", status: "deleted", staged: false },
        { path: "conflict.ts", status: "conflicted", staged: false },
      ],
    });
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, git);
    await (provider as any)._handleMessage({ type: "commit", message: "all tracked", amend: false, commitAll: true });
    expect(git.stageFiles).toHaveBeenCalledWith(["tracked.ts", "removed.ts"]);
    expect(git.stageFiles.mock.invocationCallOrder[0]).toBeLessThan(git.commit.mock.invocationCallOrder[0]);
    expect(showInformationMessage).toHaveBeenCalledWith("Committed 'repo': all tracked");

    git.stageFiles.mockClear();
    await (provider as any)._handleMessage({ type: "commit", message: "staged only", amend: false });
    expect(git.stageFiles).not.toHaveBeenCalled();
  });

  it("reverts one unstaged hunk and acknowledges it like the other partial operations", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const git = createGitService();
    git.revertHunk = vi.fn().mockResolvedValue(undefined);
    const webview = createWebviewView();
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, git);
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    await (provider as any)._handleMessage({ type: "rollback-hunk", path: "a.ts", patch: "patch", requestId: 41 });
    expect(git.revertHunk).toHaveBeenCalledWith("patch");
    expect(git.stageHunk).not.toHaveBeenCalled();
    expect(webview.postMessage).toHaveBeenLastCalledWith({ type: "staging-operation-finished", requestId: 41, error: undefined });
  });

  it("answers the amended commit's files and the commit options state", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const git = createGitService();
    git.getCommitFiles = vi.fn().mockResolvedValue([{ path: "a.ts", status: "modified", staged: false }]);
    git.hasCommitHooks = vi.fn().mockResolvedValue(true);
    git.getCurrentUserIdent = vi.fn().mockResolvedValue("Me <me@example.com>");
    const webview = createWebviewView();
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, git);
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    await (provider as any)._handleMessage({ type: "fetch-amend-commit", hash: "HEAD" });
    expect(webview.postMessage).toHaveBeenCalledWith({
      type: "amend-commit-loaded", hash: "HEAD", files: [{ path: "a.ts", status: "modified", staged: false }],
    });
    await (provider as any)._handleMessage({ type: "fetch-commit-options-info" });
    expect(webview.postMessage).toHaveBeenCalledWith({
      type: "commit-options-info", hasCommitHooks: true, currentUser: "Me <me@example.com>",
    });
  });


  it("Stash Silently stashes tracked changes only; Stash Files includes untracked files", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const gitService = createGitService();
    gitService.stashPush = vi.fn().mockResolvedValue(undefined);
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, gitService);
    await (provider as any)._handleMessage({ type: "stash-files" });
    expect(gitService.stashPush).toHaveBeenLastCalledWith(undefined, undefined, false);
    await (provider as any)._handleMessage({ type: "stash-files", paths: ["new.ts"] });
    expect(gitService.stashPush).toHaveBeenLastCalledWith(undefined, ["new.ts"], true);
  });

  it("fetch-stash-changes answers with the stash groups or the error", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const gitService = createGitService();
    const groups = [{ leftRef: "base", rightRef: "abc", files: [{ path: "a.ts", status: "modified", staged: false }] }];
    gitService.getStashChanges = vi.fn().mockResolvedValueOnce(groups).mockRejectedValueOnce(new Error("gone"));
    const webview = createWebviewView();
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, gitService);
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    await webview.dispatch({ type: "fetch-stash-changes", hash: "abc", requestId: 3 });
    expect(webview.postMessage).toHaveBeenCalledWith({ type: "stash-changes-loaded", hash: "abc", requestId: 3, groups });
    await webview.dispatch({ type: "fetch-stash-changes", hash: "abc", requestId: 4 });
    expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "stash-changes-loaded", requestId: 4, groups: [], error: "gone" }));
  });
});
