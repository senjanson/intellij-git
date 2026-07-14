import { describe, it, expect, vi, beforeEach } from "vitest";

const executeCommand = vi.fn();
const showErrorMessage = vi.fn();
const showInformationMessage = vi.fn();
const showWarningMessage = vi.fn();
const withProgress = vi.fn(async (_options, task) => task());

vi.mock("vscode", () => ({
  window: {
    showErrorMessage,
    showInformationMessage,
    showWarningMessage,
    withProgress,
  },
  commands: {
    executeCommand,
  },
  ProgressLocation: {
    Notification: 15,
  },
  Uri: {
    joinPath: (...parts: Array<{ fsPath?: string } | string>) => ({
      fsPath: parts
        .map((part) => (typeof part === "string" ? part : (part.fsPath ?? "")))
        .join("/"),
    }),
  },
}));

function createGitService() {
  return {
    workspaceRoot: "/repo",
    getLog: vi.fn().mockResolvedValue({ commits: [], hasMore: false }),
    getBranches: vi.fn().mockResolvedValue({
      branches: [],
      tags: [],
      current: "main",
    }),
    stashList: vi.fn().mockResolvedValue([]),
    submoduleList: vi.fn().mockResolvedValue([]),
    worktreeList: vi.fn().mockResolvedValue([]),
    getCurrentBranchSync: vi.fn().mockResolvedValue({
      branch: "main",
      ahead: 0,
      behind: 0,
      upstream: "origin/main",
    }),
    getOperationState: vi.fn().mockReturnValue({ type: "none" }),
    getRemoteUrls: vi.fn().mockResolvedValue([
      {
        name: "origin",
        fetchUrl: "https://example.com/repo.git",
        pushUrl: "https://example.com/repo.git",
      },
    ]),
    completeMerge: vi.fn().mockResolvedValue("merge-hash"),
    cherryPick: vi.fn().mockResolvedValue(undefined),
    stashPop: vi.fn().mockResolvedValue(undefined),
    updateTrackingBranch: vi.fn().mockResolvedValue(undefined),
    getRemotes: vi.fn().mockResolvedValue(["origin"]),
    pushBranch: vi.fn().mockResolvedValue(undefined),
    resetBranchToRemote: vi.fn().mockResolvedValue(undefined),
  } as any;
}

function deferredPromise<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function commit(hash: string, subject = hash) {
  return {
    hash,
    shortHash: hash.substring(0, 8),
    parents: [],
    refs: [],
    subject,
    body: "",
    authorName: "Test",
    authorEmail: "test@example.com",
    authorTimestamp: 1,
    commitTimestamp: 1,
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

describe("GitLogPanelProvider", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("在 webview ready 之前延迟 select-commit 消息并在 ready 后发送", async () => {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const gitService = createGitService();
    const webview = createWebviewView();
    const provider = new GitLogPanelProvider(
      { fsPath: "/extension" } as any,
      gitService,
    );

    provider.resolveWebviewView(webview.view, {} as any, {} as any);

    await provider.selectCommit("abc123");
    expect(webview.postMessage).not.toHaveBeenCalledWith({
      type: "select-commit",
      hash: "abc123",
    });
    expect((provider as any)._deferredMessages).toEqual([
      { type: "select-commit", hash: "abc123" },
    ]);

    await webview.dispatch({ type: "webview-ready" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(webview.postMessage).toHaveBeenCalledWith({
      type: "select-commit",
      hash: "abc123",
    });
  });

  it("fetch-remotes 会向 webview 发送 remotes-loaded", async () => {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const gitService = createGitService();
    const webview = createWebviewView();
    const provider = new GitLogPanelProvider(
      { fsPath: "/extension" } as any,
      gitService,
    );

    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    await webview.dispatch({ type: "webview-ready" });
    webview.postMessage.mockClear();

    await webview.dispatch({ type: "fetch-remotes" });

    expect(gitService.getRemoteUrls).toHaveBeenCalled();
    expect(webview.postMessage).toHaveBeenCalledWith({
      type: "remotes-loaded",
      remotes: [
        {
          name: "origin",
          fetchUrl: "https://example.com/repo.git",
          pushUrl: "https://example.com/repo.git",
        },
      ],
    });
  });

  it("webview-ready 时发送的 branches-loaded 会包含当前仓库根", async () => {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const gitService = createGitService();
    const webview = createWebviewView();
    const provider = new GitLogPanelProvider(
      { fsPath: "/extension" } as any,
      gitService,
    );

    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    await webview.dispatch({ type: "webview-ready" });

    expect(webview.postMessage).toHaveBeenCalledWith({
      type: "branches-loaded",
      branches: [],
      tags: [],
      current: "main",
      workspaceRoot: "/repo",
    });
  });

  it("complete-merge 会完成合并并刷新 Log 状态", async () => {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const gitService = createGitService();
    const webview = createWebviewView();
    const provider = new GitLogPanelProvider(
      { fsPath: "/extension" } as any,
      gitService,
    );

    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    await webview.dispatch({ type: "webview-ready" });
    await webview.dispatch({ type: "complete-merge" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(gitService.completeMerge).toHaveBeenCalledTimes(1);
    expect(showInformationMessage).toHaveBeenCalledWith(
      "Merge commit created",
    );
    expect(gitService.getLog).toHaveBeenCalledTimes(2);
  });

  it("update-branch 会通过 Git 操作队列串行执行", async () => {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const gitService = createGitService();
    const firstUpdate = deferredPromise<void>();
    gitService.updateTrackingBranch
      .mockReturnValueOnce(firstUpdate.promise)
      .mockResolvedValue(undefined);
    const provider = new GitLogPanelProvider(
      { fsPath: "/extension" } as any,
      gitService,
    );

    const first = (provider as any)._handleMessage({
      type: "update-branch",
      name: "main",
      strategy: "merge",
    });
    const second = (provider as any)._handleMessage({
      type: "update-branch",
      name: "main",
      strategy: "rebase",
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(gitService.updateTrackingBranch).toHaveBeenCalledTimes(1);
    expect(gitService.updateTrackingBranch).toHaveBeenCalledWith(
      "main",
      "merge",
    );

    firstUpdate.resolve();
    await first;
    await second;

    expect(gitService.updateTrackingBranch).toHaveBeenNthCalledWith(
      2,
      "main",
      "rebase",
    );
  });

  it("快速切换过滤器时忽略晚返回的旧 Log 请求", async () => {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const gitService = createGitService();
    const oldRequest = deferredPromise<any>();
    const newRequest = deferredPromise<any>();
    gitService.getLog
      .mockReset()
      .mockReturnValueOnce(oldRequest.promise)
      .mockReturnValueOnce(newRequest.promise);
    const webview = createWebviewView();
    const provider = new GitLogPanelProvider(
      { fsPath: "/extension" } as any,
      gitService,
    );
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    (provider as any)._webviewReady = true;

    const oldLoad = (provider as any)._handleMessage({
      type: "fetch-log",
      filter: { text: "old" },
    });
    const newLoad = (provider as any)._handleMessage({
      type: "fetch-log",
      filter: { text: "new" },
    });

    newRequest.resolve({ commits: [commit("new-hash")], hasMore: false });
    await newLoad;
    oldRequest.resolve({ commits: [commit("old-hash")], hasMore: false });
    await oldLoad;

    const loaded = webview.postMessage.mock.calls
      .map(([message]) => message)
      .filter((message) => message.type === "git-log-loaded");
    expect(loaded).toHaveLength(1);
    expect(loaded[0].commits[0].hash).toBe("new-hash");
  });

  it("新过滤代次开始后丢弃旧代次的分页 append", async () => {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const gitService = createGitService();
    const webview = createWebviewView();
    const provider = new GitLogPanelProvider(
      { fsPath: "/extension" } as any,
      gitService,
    );
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    (provider as any)._webviewReady = true;

    gitService.getLog.mockResolvedValueOnce({
      commits: [commit("base-hash")],
      hasMore: true,
    });
    await (provider as any)._handleMessage({
      type: "fetch-log",
      filter: { text: "base" },
    });
    webview.postMessage.mockClear();

    const staleAppend = deferredPromise<any>();
    gitService.getLog
      .mockReturnValueOnce(staleAppend.promise)
      .mockResolvedValueOnce({
        commits: [commit("new-filter-hash")],
        hasMore: false,
      });
    const appendLoad = (provider as any)._handleMessage({
      type: "fetch-more-log",
      filter: { text: "base" },
      offset: 1,
    });
    const replacementLoad = (provider as any)._handleMessage({
      type: "fetch-log",
      filter: { text: "replacement" },
    });
    await replacementLoad;
    staleAppend.resolve({
      commits: [commit("stale-page-hash")],
      hasMore: false,
    });
    await appendLoad;

    const loaded = webview.postMessage.mock.calls
      .map(([message]) => message)
      .filter((message) => message.type === "git-log-loaded");
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({ append: false });
    expect(loaded[0].commits[0].hash).toBe("new-filter-hash");
  });

  it("排队的 Git 操作固定在消息接收时的仓库", async () => {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const { fixedGitService } = await import("../git/GitServiceManager");
    const serviceA = createGitService();
    const serviceB = createGitService();
    serviceA.workspaceRoot = "/repo-a";
    serviceB.workspaceRoot = "/repo-b";
    const firstUpdate = deferredPromise<void>();
    serviceA.updateTrackingBranch
      .mockReturnValueOnce(firstUpdate.promise)
      .mockResolvedValue(undefined);
    let currentService = serviceA;
    const dynamicProxy = new Proxy(
      {},
      {
        get(_target, property) {
          if (property === fixedGitService) return currentService;
          const value = (currentService as any)[property];
          return typeof value === "function"
            ? value.bind(currentService)
            : value;
        },
      },
    ) as any;
    const provider = new GitLogPanelProvider(
      { fsPath: "/extension" } as any,
      dynamicProxy,
    );

    const first = (provider as any)._handleMessage({
      type: "update-branch",
      name: "main",
      strategy: "merge",
    });
    const queued = (provider as any)._handleMessage({
      type: "update-branch",
      name: "main",
      strategy: "rebase",
    });
    await Promise.resolve();
    currentService = serviceB;
    firstUpdate.resolve();
    await first;
    await queued;

    expect(serviceA.updateTrackingBranch).toHaveBeenCalledTimes(2);
    expect(serviceB.updateTrackingBranch).not.toHaveBeenCalled();
  });

  it("多根切换时 Log 和 Branches 只发布同一最新仓库的快照", async () => {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const { fixedGitService } = await import("../git/GitServiceManager");
    const serviceA = createGitService();
    const serviceB = createGitService();
    serviceA.workspaceRoot = "/repo-a";
    serviceB.workspaceRoot = "/repo-b";
    const logA = deferredPromise<any>();
    const branchesA = deferredPromise<any>();
    serviceA.getLog.mockReturnValueOnce(logA.promise);
    serviceA.getBranches.mockReturnValueOnce(branchesA.promise);
    serviceB.getLog.mockResolvedValueOnce({
      commits: [commit("repo-b-hash")],
      hasMore: false,
    });
    serviceB.getBranches.mockResolvedValueOnce({
      branches: [],
      tags: [],
      current: "repo-b-main",
    });
    let currentService = serviceA;
    const dynamicProxy = new Proxy(
      {},
      {
        get(_target, property) {
          if (property === fixedGitService) return currentService;
          const value = (currentService as any)[property];
          return typeof value === "function"
            ? value.bind(currentService)
            : value;
        },
      },
    ) as any;
    const webview = createWebviewView();
    const provider = new GitLogPanelProvider(
      { fsPath: "/extension" } as any,
      dynamicProxy,
    );
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    (provider as any)._webviewReady = true;

    const refreshA = provider.refresh();
    await Promise.resolve();
    currentService = serviceB;
    const refreshB = provider.refresh();
    await refreshB;
    logA.resolve({ commits: [commit("repo-a-hash")], hasMore: false });
    branchesA.resolve({ branches: [], tags: [], current: "repo-a-main" });
    await refreshA;

    const messages = webview.postMessage.mock.calls.map(([message]) => message);
    const logs = messages.filter((message) => message.type === "git-log-loaded");
    const branches = messages.filter(
      (message) => message.type === "branches-loaded",
    );
    expect(logs).toHaveLength(1);
    expect(logs[0].commits[0].hash).toBe("repo-b-hash");
    expect(branches).toHaveLength(1);
    expect(branches[0]).toMatchObject({
      current: "repo-b-main",
      workspaceRoot: "/repo-b",
    });
  });

  it("stash-pop 冲突失败后仍刷新操作状态和文件列表", async () => {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const gitService = createGitService();
    gitService.stashPop.mockRejectedValueOnce(new Error("conflict"));
    const provider = new GitLogPanelProvider(
      { fsPath: "/extension" } as any,
      gitService,
    );

    await (provider as any)._handleMessage({ type: "stash-pop", index: 0 });

    expect(showErrorMessage).toHaveBeenCalledWith(
      "Stash pop failed: conflict",
    );
    expect(gitService.getLog).toHaveBeenCalledTimes(1);
    expect(gitService.getOperationState).toHaveBeenCalledTimes(1);
  });

  it("cherry-pick 冲突失败后仍刷新 Log 和 operation state", async () => {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const gitService = createGitService();
    gitService.cherryPick.mockRejectedValueOnce(new Error("conflict"));
    const provider = new GitLogPanelProvider(
      { fsPath: "/extension" } as any,
      gitService,
    );

    await (provider as any)._handleMessage({
      type: "cherry-pick",
      hash: "1234567890",
    });

    expect(showErrorMessage).toHaveBeenCalledWith(
      "Cherry-pick failed: conflict",
    );
    expect(gitService.getLog).toHaveBeenCalledTimes(1);
    expect(gitService.getOperationState).toHaveBeenCalledTimes(1);
  });

  it("非当前分支 Push 被拒后只重置消息指定的本地分支", async () => {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const gitService = createGitService();
    gitService.pushBranch.mockRejectedValueOnce(
      new Error("non-fast-forward rejected"),
    );
    showWarningMessage.mockResolvedValueOnce("Fetch & Reset to Remote");
    const provider = new GitLogPanelProvider(
      { fsPath: "/extension" } as any,
      gitService,
    );

    await (provider as any)._handleMessage({
      type: "push-branch",
      name: "feature/local",
      remote: "origin",
      upstream: "origin/release/1.x",
      force: false,
      setUpstream: false,
    });

    expect(gitService.resetBranchToRemote).toHaveBeenCalledWith(
      "origin",
      "release/1.x",
      "feature/local",
    );
  });
});
