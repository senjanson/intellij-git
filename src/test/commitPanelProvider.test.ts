import { describe, it, expect, vi, beforeEach } from "vitest";

const showErrorMessage = vi.fn();
const showInformationMessage = vi.fn();
const showWarningMessage = vi.fn();
const showQuickPick = vi.fn();
const showInputBox = vi.fn();
const executeCommand = vi.fn();

const mockShelfEntries: any[] = [];
const shelveFiles = vi.fn().mockResolvedValue(undefined);
const unshelve = vi.fn().mockResolvedValue(undefined);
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
    deleteEntry() {}
    renameEntry() {}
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
    stageFile: vi.fn().mockResolvedValue(undefined),
    unstageFile: vi.fn().mockResolvedValue(undefined),
    revertFile: vi.fn().mockResolvedValue(undefined),
    commit: vi.fn().mockResolvedValue("abc1234"),
    push: vi.fn().mockResolvedValue(undefined),
    createAmendFixup: vi.fn().mockResolvedValue(undefined),
    git: vi.fn().mockResolvedValue(""),
    executeInteractiveRebase: vi.fn().mockResolvedValue(undefined),
  } as any;
}

function createWebviewView() {
  const postMessage = vi.fn();
  let onMessage: ((msg: any) => void) | undefined;
  return {
    view: {
      webview: {
        options: {},
        html: "",
        postMessage,
        onDidReceiveMessage: (handler: (msg: any) => void) => {
          onMessage = handler;
          return { dispose() {} };
        },
        asWebviewUri: (value: any) => value,
      },
    } as any,
    postMessage,
    async dispatch(msg: any) {
      if (!onMessage) {
        throw new Error("Webview handler not registered");
      }
      onMessage(msg);
      await Promise.resolve();
      await Promise.resolve();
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

  it("等待确认期间切换仓库不会改变消息的目标仓库", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const repoA = createGitService("/repo-a");
    const repoB = createGitService("/repo-b");
    let activeService = repoA;
    const confirmation = deferredPromise<string>();
    showWarningMessage.mockReturnValueOnce(confirmation.promise);
    const provider = new CommitPanelProvider(
      { fsPath: "/extension" } as any,
      repoA,
      () => activeService,
    );

    const operation = (provider as any)._handleMessage({
      type: "revert-file",
      path: "repo-a-only.ts",
    });
    await Promise.resolve();
    activeService = repoB;
    confirmation.resolve("Revert");
    await operation;

    expect(repoA.revertFile).toHaveBeenCalledWith("repo-a-only.ts");
    expect(repoB.revertFile).not.toHaveBeenCalled();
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
    expect(shelveFiles).toHaveBeenCalledWith(
      ["a.ts"],
      "Work in progress",
    );
    expect(gitService.stageFile).not.toHaveBeenCalled();

    pendingShelf.resolve();
    await shelfPromise;
    await stagePromise;

    expect(gitService.stageFile).toHaveBeenCalledWith("b.ts");
  });

  it("多选回滚严格限定消息携带的文件路径", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const gitService = createGitService();
    const provider = new CommitPanelProvider(
      { fsPath: "/extension" } as any,
      gitService,
    );

    showQuickPick.mockImplementationOnce(async (items: any[]) => items);
    showWarningMessage.mockResolvedValueOnce("Rollback");

    await (provider as any)._handleMessage({
      type: "rollback-changes-dialog",
      paths: ["unstaged.ts"],
    });

    const displayedItems = showQuickPick.mock.calls[0][0];
    expect(displayedItems).toHaveLength(1);
    expect(displayedItems[0]).toMatchObject({
      filePath: "unstaged.ts",
      picked: true,
    });
    expect(gitService.revertFile).toHaveBeenCalledTimes(1);
    expect(gitService.revertFile).toHaveBeenCalledWith("unstaged.ts");
    expect(gitService.revertFile).not.toHaveBeenCalledWith("staged.ts");
  });

  it("部分文件回滚失败时报告实际成功数和失败路径", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const gitService = createGitService();
    gitService.revertFile.mockImplementation(async (filePath: string) => {
      if (filePath === "staged.ts") {
        throw new Error("file is locked");
      }
    });
    const provider = new CommitPanelProvider(
      { fsPath: "/extension" } as any,
      gitService,
    );
    showQuickPick.mockImplementationOnce(async (items: any[]) => items);
    showWarningMessage.mockResolvedValueOnce("Rollback");

    await (provider as any)._handleMessage({
      type: "rollback-changes-dialog",
    });

    expect(gitService.revertFile).toHaveBeenCalledTimes(2);
    expect(showWarningMessage).toHaveBeenCalledWith(
      "Rolled back 1 of 2 file(s). Failed: staged.ts. file is locked",
    );
    expect(showInformationMessage).not.toHaveBeenCalledWith(
      "Rolled back 2 file(s)",
    );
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

    expect(gitService.executeInteractiveRebase).toHaveBeenCalledWith(
      "parent-hash",
      [],
      true,
    );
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
      ...(noVerify ? [true] : []),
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
});
