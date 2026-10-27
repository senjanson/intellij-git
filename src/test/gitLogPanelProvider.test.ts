import { describe, it, expect, vi, beforeEach } from "vitest";

const executeCommand = vi.fn();
const showErrorMessage = vi.fn();
const showInformationMessage = vi.fn();
const showWarningMessage = vi.fn();
const withProgress = vi.fn(async (_options, task) => task());
const showTextDocument = vi.fn();
const textDocuments: any[] = [];

vi.mock("vscode", () => ({
  window: {
    showErrorMessage,
    showInformationMessage,
    showWarningMessage,
    withProgress,
    showTextDocument,
  },
  commands: {
    executeCommand,
  },
  workspace: {
    getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }),
    textDocuments,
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
    // D22-C I5: revisions given to Git go through safeRev (a revision that does not start with "-" is returned as it is).
    safeRev: vi.fn(async (revision: string) => revision),
    safeRevs: vi.fn(async (revisions: string[]) => [...revisions]),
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
    runWithPreservedLocalChanges: vi.fn(async (_title: string, operation: () => Promise<unknown>) => ({ result: await operation(), localChanges: "none" })),
    stashPop: vi.fn().mockResolvedValue(undefined),
    updateTrackingBranch: vi.fn().mockResolvedValue(undefined),
    getRemotes: vi.fn().mockResolvedValue(["origin"]),
    getConfiguredPushRemote: vi.fn().mockResolvedValue(undefined),
    getAheadCommits: vi.fn().mockResolvedValue([]),
    pushBranch: vi.fn().mockResolvedValue(undefined),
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
  let onMessage: ((msg: any) => void | Promise<void>) | undefined;
  let onDispose: (() => void) | undefined;
  return {
    view: {
      onDidDispose: (handler: () => void) => { onDispose = handler; return { dispose() {} }; },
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
    dispose: () => onDispose?.(),
    async dispatch(msg: any) {
      if (!onMessage) {
        throw new Error("Webview handler not registered");
      }
      await onMessage(msg);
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

  it("closing the Log ends its open Update Project / Drop Commit dialogs as cancelled", async () => {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const webview = createWebviewView();
    const service: any = createGitService();
    service.getCurrentBranch = vi.fn().mockResolvedValue("main");
    const provider = new GitLogPanelProvider({ fsPath: "/extension" } as any, service) as any;
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    await webview.dispatch({ type: "webview-ready" });
    const update = provider.askUpdateOptions("merge");
    const drop = provider._confirmDrop(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "drop-confirm-dialog" }));
    webview.dispose();
    await expect(update).resolves.toBeUndefined();
    await expect(drop).resolves.toBe(false);
  });

  it("a reloaded Log webview (it no longer shows the dialog) ends the open Update Project dialog as cancelled", async () => {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const webview = createWebviewView();
    const provider = new GitLogPanelProvider({ fsPath: "/extension" } as any, createGitService()) as any;
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    await webview.dispatch({ type: "webview-ready" });
    const update = provider.askUpdateOptions("merge");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await webview.dispatch({ type: "webview-ready" });
    await expect(update).resolves.toBeUndefined();
    // A dialog asked for before the webview is ready is shown once it is, and stays open.
    const fresh = createWebviewView();
    const later = new GitLogPanelProvider({ fsPath: "/extension" } as any, createGitService()) as any;
    later.resolveWebviewView(fresh.view, {} as any, {} as any);
    let answered = false;
    const pending = later.askUpdateOptions("rebase").then((answer: unknown) => { answered = true; return answer; });
    await fresh.dispatch({ type: "webview-ready" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(answered).toBe(false);
    expect(fresh.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "show-git-dialog" }));
    await fresh.dispatch({ type: "update-project-options", method: "rebase" });
    await expect(pending).resolves.toMatchObject({ method: "rebase" });
  });

  it("switching the repository ends the previous repository's open dialogs as cancelled", async () => {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const serviceA = createGitService();
    const serviceB = createGitService();
    serviceA.workspaceRoot = "/repo-a";
    serviceB.workspaceRoot = "/repo-b";
    let current = serviceA;
    const webview = createWebviewView();
    const provider = new GitLogPanelProvider({ fsPath: "/extension" } as any, serviceA as any, () => current as any) as any;
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    await webview.dispatch({ type: "webview-ready" });
    const update = provider.askUpdateOptions("rebase", serviceA);
    current = serviceB;
    await webview.dispatch({ type: "fetch-branches" });
    await expect(update).resolves.toBeUndefined();
  });

  it("a Drop request whose view was closed and rebuilt while it read the branch ends as cancelled instead of waiting forever", async () => {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const first = createWebviewView();
    const service: any = createGitService();
    let releaseBranch!: (branch: string) => void;
    service.getCurrentBranch = vi.fn(() => new Promise<string>((resolve) => { releaseBranch = resolve; }));
    const provider = new GitLogPanelProvider({ fsPath: "/extension" } as any, service) as any;
    provider.resolveWebviewView(first.view, {} as any, {} as any);
    await first.dispatch({ type: "webview-ready" });
    // The Drop action's request, as the message handler runs it.
    const drop = provider._requestContext.run(provider._captureWorkspaceRequest(), () => provider._confirmDrop(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The Log is closed and opened again while the branch is read.
    first.dispose();
    const second = createWebviewView();
    provider.resolveWebviewView(second.view, {} as any, {} as any);
    await second.dispatch({ type: "webview-ready" });
    releaseBranch("main");
    const outcome = await Promise.race([drop, new Promise((resolve) => setTimeout(() => resolve("still waiting"), 500))]);
    expect(outcome).toBe(false);
    expect(second.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "drop-confirm-dialog" }));
    // Nothing is left waiting: the next Drop shows its dialog and is answered.
    service.getCurrentBranch = vi.fn().mockResolvedValue("main");
    const next = provider._confirmDrop(1);
    await vi.waitFor(() => expect(second.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "drop-confirm-dialog" })));
    await second.dispatch({ type: "drop-confirm-answer", ok: true, dontAskAgain: false });
    await expect(next).resolves.toBe(true);
  });

  it("an Update Project / push-rejected dialog that could not be shown (another repository is current) ends as cancelled", async () => {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const serviceA = createGitService();
    const serviceB = createGitService();
    serviceA.workspaceRoot = "/repo-a";
    serviceB.workspaceRoot = "/repo-b";
    const webview = createWebviewView();
    const provider = new GitLogPanelProvider({ fsPath: "/extension" } as any, serviceA as any, () => serviceA as any) as any;
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    await webview.dispatch({ type: "webview-ready" });
    const wait = (promise: Promise<unknown>) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve("still waiting"), 500))]);
    expect(await wait(provider.askUpdateOptions("merge", serviceB))).toBeUndefined();
    expect(await wait(provider._askPushRejectedUpdate("rejected", serviceB))).toBeUndefined();
    expect(webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "show-git-dialog" }));
  });

  it("Show History of a folder waits for the Log webview before opening the filtered tab (B8 E-02)", async () => {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const webview = createWebviewView();
    const provider = new GitLogPanelProvider({ fsPath: "/extension" } as any, createGitService());
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    provider.showDirectoryHistory("src");
    const expected = {
      type: "open-log-tab",
      filter: { branch: ["HEAD"], paths: ["src"], sortOrder: "date" },
      showOnlyAffectedChanges: true,
    };
    expect(webview.postMessage).not.toHaveBeenCalledWith(expected);
    await webview.dispatch({ type: "webview-ready" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(webview.postMessage).toHaveBeenCalledWith(expected);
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
    // Git.Merge.Commit ("Commit merge") reports only failures.
    expect(showInformationMessage).not.toHaveBeenCalled();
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

    // update-branch first checks whether the branch is the current one (B7 #13).
    await vi.waitFor(() => expect(gitService.updateTrackingBranch).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 10));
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

    // No conflicted files: an ordinary unstash failure (GitStashOperations).
    expect(showErrorMessage).toHaveBeenCalledWith(
      "Unstash failed: conflict",
    );
    expect(gitService.getLog).toHaveBeenCalledTimes(1);
    // Once to classify the failure, once for the refreshed operation state.
    expect(gitService.getOperationState).toHaveBeenCalledTimes(2);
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
    // Once to tell a conflict stop from a failure, once for the refresh.
    expect(gitService.getOperationState).toHaveBeenCalledTimes(2);
  });

  it("cherry-pick 停在冲突时打开冲突流程而不是报失败（GitApplyChangesProcess）", async () => {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const sequencer = await import("../providers/sequencerNotifications");
    const opener = vi.fn();
    sequencer.setConflictsDialogOpener(opener);
    const gitService = createGitService();
    gitService.cherryPick.mockRejectedValueOnce(new Error("conflict"));
    gitService.getOperationState.mockReturnValue({ type: "cherry-pick" });
    (gitService as any).getConflictFiles = vi.fn().mockResolvedValue([{ path: "a.txt", status: "conflicted", staged: false }]);
    showWarningMessage.mockResolvedValueOnce(undefined);
    const provider = new GitLogPanelProvider({ fsPath: "/extension" } as any, gitService);

    await (provider as any)._handleMessage({ type: "cherry-pick", hash: "1234567890" });

    expect(showErrorMessage).not.toHaveBeenCalledWith("Cherry-pick failed: conflict");
    expect(showWarningMessage).toHaveBeenCalledWith("Cherry-pick was performed with conflicts", expect.anything(), expect.anything());
    expect(opener).toHaveBeenCalledWith(gitService, "Cherry-pick");
    sequencer.setConflictsDialogOpener(undefined);
    gitService.getOperationState.mockReturnValue({ type: "none" });
  });
});

async function providerFixture() {
  const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
  const serviceA = createGitService();
  const serviceB = createGitService();
  serviceA.workspaceRoot = "/repo-a";
  serviceB.workspaceRoot = "/repo-b";
  let active = serviceA;
  const webview = createWebviewView();
  const provider = new GitLogPanelProvider({ fsPath: "/extension" } as any, serviceA, () => active);
  provider.resolveWebviewView(webview.view, {} as any, {} as any);
  await webview.dispatch({ type: "webview-ready" });
  webview.postMessage.mockClear();
  return { provider, serviceA, serviceB, webview, switchTo: (service: any) => { active = service; } };
}

describe("Git Log asynchronous boundaries", () => {
  it("rejects an action from the previously displayed repository before executing Git", async () => {
    const { provider, serviceA, serviceB, webview, switchTo } = await providerFixture();
    switchTo(serviceB);
    await (provider as any)._handleMessage({ type: "cherry-pick", hash: "a", workspaceRoot: "/repo-a", repositoryGeneration: 1 }).catch(() => {});
    expect(serviceA.cherryPick).not.toHaveBeenCalled();
    expect(serviceB.cherryPick).not.toHaveBeenCalled();
    expect(webview.postMessage).toHaveBeenCalledWith({ type: "git-log-repository-changed", workspaceRoot: "/repo-b", generation: 2 });
  });

  it("runs a Git Branches popup action only in the repository the popup was built for", async () => {
    const { provider, serviceA, serviceB, switchTo } = await providerFixture();
    switchTo(serviceB);
    await provider.runBranchAction({ type: "cherry-pick", hash: "a" }, serviceA as any);
    expect(serviceA.cherryPick).not.toHaveBeenCalled();
    expect(serviceB.cherryPick).not.toHaveBeenCalled();
    expect(showWarningMessage).toHaveBeenCalledWith("Repository changed. Run the action again.");
    await provider.runBranchAction({ type: "cherry-pick", hash: "a" }, serviceB as any);
    expect(serviceB.cherryPick).toHaveBeenCalled();
  });

  it("a mutation finishing in A does not switch the displayed B repository back to A", async () => {
    const { provider, serviceA, serviceB, webview, switchTo } = await providerFixture();
    const pending = deferredPromise();
    serviceA.cherryPick.mockReturnValueOnce(pending.promise);
    const mutation = webview.dispatch({ type: "cherry-pick", hash: "a" });
    await Promise.resolve();
    switchTo(serviceB);
    await provider.refresh();
    const generation = (provider as any)._workspaceGeneration;
    webview.postMessage.mockClear();
    pending.resolve();
    await mutation;
    expect((provider as any)._activeWorkspaceRoot).toBe("/repo-b");
    expect((provider as any)._workspaceGeneration).toBe(generation);
    expect(webview.postMessage).not.toHaveBeenCalled();
  });

  it("drops a late A response after A → B → A", async () => {
    const { provider, serviceA, serviceB, webview, switchTo } = await providerFixture();
    const pending = deferredPromise<any>();
    serviceA.getRemoteUrls.mockReturnValueOnce(pending.promise);
    const load = webview.dispatch({ type: "fetch-remotes" });
    switchTo(serviceB);
    await provider.refresh();
    switchTo(serviceA);
    await provider.refresh();
    webview.postMessage.mockClear();
    pending.resolve([{ name: "stale" }]);
    await load;
    expect(webview.postMessage).not.toHaveBeenCalled();
  });

  it("a replaced/disposed webview cannot receive old responses or dispatch operations", async () => {
    const { provider, serviceA, webview } = await providerFixture();
    const pending = deferredPromise<any>();
    serviceA.getRemoteUrls.mockReturnValueOnce(pending.promise);
    const load = webview.dispatch({ type: "fetch-remotes" });
    const replacement = createWebviewView();
    provider.resolveWebviewView(replacement.view, {} as any, {} as any);
    await replacement.dispatch({ type: "webview-ready" });
    replacement.postMessage.mockClear();
    pending.resolve([{ name: "stale" }]);
    await load;
    await webview.dispatch({ type: "cherry-pick", hash: "stale" });
    webview.dispose();
    expect(replacement.postMessage).not.toHaveBeenCalled();
    expect(serviceA.cherryPick).not.toHaveBeenCalled();
    expect((provider as any)._view).toBe(replacement.view);
    replacement.dispose();
    await replacement.dispatch({ type: "cherry-pick", hash: "disposed" });
    expect(serviceA.cherryPick).not.toHaveBeenCalled();
  });

  it("a History tab does not cancel the Log tab's load (FileHistoryTabsManager: both tabs stay)", async () => {
    const { provider, serviceA, webview } = await providerFixture();
    const pending = deferredPromise<any>();
    serviceA.getLog.mockReturnValueOnce(pending.promise);
    serviceA.getFileHistory = vi.fn().mockResolvedValue({ commits: [commit("history")] });
    const log = webview.dispatch({ type: "fetch-log", filter: {} });
    await provider.showFileHistory("file.ts");
    pending.resolve({ commits: [commit("stale-log")], hasMore: false });
    await log;
    expect(webview.postMessage.mock.calls.map(([m]) => m).filter((m) => m.type === "git-log-loaded")).toHaveLength(1);
    expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "file-history-mode", filePath: "file.ts", branches: ["HEAD"] }));
  });

  it("leaving block history rejects its late snapshot and restores normal refreshes", async () => {
    const { provider, serviceA, webview } = await providerFixture();
    const pending = deferredPromise<any>();
    serviceA.getBlockHistory = vi.fn().mockReturnValue(pending.promise);
    const history = provider.handleBlockHistory("file.ts", 1, 3);
    expect((provider as any)._fileHistoryMode).toBe(true);
    await webview.dispatch({ type: "fetch-log", filter: {} });
    pending.resolve({ commits: [commit("stale-history")] });
    await history;
    expect((provider as any)._fileHistoryMode).toBe(false);
    expect(webview.postMessage.mock.calls.map(([m]) => m).filter((m) => m.type === "file-history-mode")).toEqual([]);
  });

  it("failed history restores refresh liveness and reports the failure", async () => {
    const { provider, serviceA, webview } = await providerFixture();
    serviceA.getFileHistory = vi.fn().mockRejectedValue(new Error("missing path"));
    await provider.showFileHistory("missing.ts");
    expect((provider as any)._fileHistoryMode).toBe(false);
    expect(webview.postMessage).toHaveBeenCalledWith({ type: "error", message: "History failed: missing path" });
    serviceA.getLog.mockClear();
    await provider.refresh();
    expect(serviceA.getLog).toHaveBeenCalled();
  });

  it("correlates detail failure and delegates hash navigation to one webview request", async () => {
    const { serviceA, webview } = await providerFixture();
    serviceA.getCommitFiles = vi.fn().mockRejectedValue(new Error("bad object"));
    await webview.dispatch({ type: "fetch-commit-detail", hash: "abcdef", requestId: 8 });
    expect(webview.postMessage).toHaveBeenCalledWith({ type: "commit-detail-error", hash: "abcdef", requestId: 8, message: "bad object" });
    serviceA.getCommitFiles.mockClear();
    await webview.dispatch({ type: "go-to-hash", hash: "abcdef" });
    expect(webview.postMessage).toHaveBeenCalledWith({ type: "select-commit", hash: "abcdef" });
    expect(serviceA.getCommitFiles).not.toHaveBeenCalled();
  });

  it("keeps the displayed stash hash through the queue", async () => {
    const { serviceA, webview } = await providerFixture();
    await webview.dispatch({ type: "stash-pop", index: 0, hash: "shown-stash" });
    expect(serviceA.stashPop).toHaveBeenCalledWith(0, "shown-stash");
  });
  it("old external history/navigation requests do not consume the next repository handshake", async () => {
    const { provider, serviceA, serviceB, webview, switchTo } = await providerFixture();
    serviceA.getFileHistory = vi.fn();
    switchTo(serviceB);
    await provider.showFileHistory("stale.ts", serviceA);
    await provider.selectCommit("stale-hash", serviceA);
    expect(serviceA.getFileHistory).not.toHaveBeenCalled();
    expect((provider as any)._activeWorkspaceRoot).toBe("/repo-a");
    expect(webview.postMessage).not.toHaveBeenCalled();
    await provider.refresh();
    expect(webview.postMessage).toHaveBeenCalledWith({ type: "git-log-repository-changed", workspaceRoot: "/repo-b", generation: 2 });
  });

  it("a watcher refresh after the final workspace closes resolves without unhandled rejection", async () => {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const service = createGitService();
    let removed = false;
    const provider = new GitLogPanelProvider({ fsPath: "/extension" } as any, service, () => {
      if (removed) throw new Error("No workspace folder");
      return service;
    });
    removed = true;
    await expect(provider.refresh()).resolves.toBeUndefined();
    expect(service.getLog).not.toHaveBeenCalled();
  });

  it("file history requested before the view resolves is shown once it is ready", async () => {
    // The focus command can return before VS Code resolves the webview view.
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const service = createGitService();
    const pending = deferredPromise<any>();
    service.getFileHistory = vi.fn().mockReturnValue(pending.promise);
    const provider = new GitLogPanelProvider({ fsPath: "/extension" } as any, service, () => service);
    const history = provider.showFileHistory("file.ts", service);
    const webview = createWebviewView();
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    pending.resolve({ commits: [commit("h1")] });
    await history;
    await webview.dispatch({ type: "webview-ready" });
    expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "file-history-mode", filePath: "file.ts" }));
    // The Log tab loads behind the History tab.
    expect(service.getLog).toHaveBeenCalled();
  });

  it("history from another repository also reloads that repository's refs", async () => {
    const { provider, serviceB, webview, switchTo } = await providerFixture();
    serviceB.getFileHistory = vi.fn().mockResolvedValue({ commits: [commit("h")] });
    switchTo(serviceB);
    await provider.showFileHistory("file.ts", serviceB);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(webview.postMessage).toHaveBeenCalledWith({ type: "git-log-repository-changed", workspaceRoot: "/repo-b", generation: 2 });
    expect(serviceB.getBranches).toHaveBeenCalled();
    expect(serviceB.stashList).toHaveBeenCalled();
    expect(serviceB.getLog).toHaveBeenCalled();
    expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "file-history-mode", filePath: "file.ts" }));
  });

  it("a repository switch detected inside an older request still reaches the webview", async () => {
    const { provider, serviceA, serviceB, webview, switchTo } = await providerFixture();
    const pending = deferredPromise();
    serviceA.fetch = vi.fn().mockReturnValue(pending.promise);
    const fetch = webview.dispatch({ type: "quick-fetch", workspaceRoot: "/repo-a", repositoryGeneration: 1 });
    await Promise.resolve();
    switchTo(serviceB);
    await provider.refresh();
    webview.postMessage.mockClear();
    switchTo(serviceA);
    pending.resolve();
    await fetch;
    expect((provider as any)._workspaceGeneration).toBe(3);
    expect(webview.postMessage).toHaveBeenCalledWith({ type: "git-log-repository-changed", workspaceRoot: "/repo-a", generation: 3 });
  });

});

describe("Git Log review regressions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  async function readyProvider(gitService = createGitService()) {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const webview = createWebviewView();
    const provider = new GitLogPanelProvider({ fsPath: "/extension" } as any, gitService);
    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    await webview.dispatch({ type: "webview-ready" });
    webview.postMessage.mockClear();
    return { provider, gitService, webview };
  }

  function posted(webview: ReturnType<typeof createWebviewView>, type: string) {
    return webview.postMessage.mock.calls.map(([message]) => message).filter((message) => message.type === type);
  }

  it("keeps a Push dialog requested before the webview is ready", async () => {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const gitService = createGitService();
    gitService.getBranches.mockResolvedValue({
      branches: [{ name: "main", remote: false, upstream: "origin/main" }],
      tags: [],
      current: "main",
    });
    const webview = createWebviewView();
    const provider = new GitLogPanelProvider({ fsPath: "/extension" } as any, gitService);
    provider.resolveWebviewView(webview.view, {} as any, {} as any);

    await provider.openPushDialog(gitService);
    expect(posted(webview, "push-preview-loaded")).toHaveLength(0);

    await webview.dispatch({ type: "webview-ready" });
    expect(posted(webview, "push-preview-loaded")).toEqual([
      expect.objectContaining({ remote: "origin", branch: "main" }),
    ]);
  });

  it("previews the push to branch.<name>.pushRemote of a fork setup", async () => {
    const { provider, gitService, webview } = await readyProvider();
    gitService.getRemotes.mockResolvedValue(["origin", "upstream"]);
    gitService.getConfiguredPushRemote.mockResolvedValue("origin");
    gitService.getBranches.mockResolvedValue({
      branches: [{ name: "main", remote: false, upstream: "upstream/main" }],
      tags: [],
      current: "main",
    });

    await provider.openPushDialog(gitService);

    expect(gitService.getAheadCommits).toHaveBeenCalledWith("origin", "main", "main", undefined);
    expect(posted(webview, "push-preview-loaded")[0]).toMatchObject({
      remote: "origin", branch: "main", remoteBranch: "main", upstream: "upstream/main",
    });
  });

  it("runs an Interactive Rebase with the Update refs choice of its own dialog", async () => {
    const gitService = createGitService();
    gitService.executeInteractiveRebase = vi.fn().mockResolvedValue(undefined);
    const { provider } = await readyProvider(gitService);
    const entries = [{ action: "pick", hash: "abcd1234" }];
    await (provider as any)._handleMessage({ type: "execute-interactive-rebase", onto: "base", entries, updateRefs: true });
    await (provider as any)._handleMessage({ type: "execute-interactive-rebase", onto: "base", entries });
    expect(gitService.executeInteractiveRebase).toHaveBeenNthCalledWith(1, "base", entries, undefined, true);
    expect(gitService.executeInteractiveRebase).toHaveBeenNthCalledWith(2, "base", entries, undefined, false);
  });

  it("refuses to drop commits across a merge instead of linearizing it", async () => {
    const gitService = createGitService();
    gitService.checkHeadLinearHistory = vi.fn().mockResolvedValue("Commit abc has 2 parents");
    gitService.findProtectedRemoteBranchContaining = vi.fn().mockResolvedValue(undefined);
    gitService.getInteractiveRebaseEntries = vi.fn();
    gitService.executeInteractiveRebase = vi.fn();
    const { provider } = await readyProvider(gitService);

    await (provider as any)._handleMessage({ type: "drop-commits", hashes: ["old1", "new2"] });
    await (provider as any)._handleMessage({ type: "squash-commits", hashes: ["old1", "new2"] });
    await (provider as any)._handleMessage({ type: "drop-commit", hash: "old1" });

    expect(gitService.checkHeadLinearHistory).toHaveBeenCalledWith(["old1", "new2"]);
    expect(gitService.checkHeadLinearHistory).toHaveBeenCalledWith(["old1"]);
    expect(gitService.executeInteractiveRebase).not.toHaveBeenCalled();
    expect(showErrorMessage).toHaveBeenCalledWith("Could not Drop Commits", {
      modal: true,
      detail: "Commit abc has 2 parents",
    });
    expect(showErrorMessage).toHaveBeenCalledWith("Could not Squash Commits", {
      modal: true,
      detail: "Commit abc has 2 parents",
    });
    // IntelliJ asks for confirmation only once the commits can be dropped.
    expect(showWarningMessage).not.toHaveBeenCalled();
  });

  it("confirms a drop after the checks and drops only on OK", async () => {
    const gitService = createGitService();
    gitService.checkHeadLinearHistory = vi.fn().mockResolvedValue(undefined);
    gitService.findProtectedRemoteBranchContaining = vi.fn().mockResolvedValue(undefined);
    gitService.getCurrentBranch = vi.fn().mockResolvedValue("work");
    gitService.dropCommit = vi.fn().mockResolvedValue(undefined);
    const { provider, webview } = await readyProvider(gitService);
    // GitDropLogAction.askForConfirmation: the Log's dialog with "Don't ask again".
    const answer = async (ok: boolean) => {
      const pending = (provider as any)._handleMessage({ type: "drop-commit", hash: "abc" });
      await vi.waitFor(() => expect(posted(webview, "drop-confirm-dialog")).toHaveLength(1));
      expect(posted(webview, "drop-confirm-dialog")[0]).toEqual({ type: "drop-confirm-dialog", count: 1, branch: "work" });
      await (provider as any)._handleMessage({ type: "drop-confirm-answer", ok, dontAskAgain: false });
      await pending;
      webview.postMessage.mockClear();
    };

    await answer(false);
    expect(showWarningMessage).not.toHaveBeenCalled();
    expect(gitService.dropCommit).not.toHaveBeenCalled();

    await answer(true);
    expect(gitService.dropCommit).toHaveBeenCalledWith("abc");
  });

  it("Extract Selected Changes asks for the new message, then splits the commit (GitExtractSelectedChangesAction)", async () => {
    const gitService = createGitService();
    gitService.checkHeadLinearHistory = vi.fn().mockResolvedValue(undefined);
    gitService.findProtectedRemoteBranchContaining = vi.fn().mockResolvedValue(undefined);
    gitService.getCommitDetail = vi.fn().mockResolvedValue({
      commits: [{ hash: "abcdef1234", subject: "Subject", body: "Body\n", authorName: "Alice" }],
    });
    gitService.extractSelectedChanges = vi.fn().mockResolvedValue("newcommit");
    gitService.git = vi.fn().mockResolvedValue("head\n");
    const { provider, webview } = await readyProvider(gitService);

    await (provider as any)._handleMessage({ type: "extract-selected-changes", hash: "abcdef1234", filePaths: ["a.txt"] });
    expect(posted(webview, "extract-changes-dialog")).toEqual([{
      type: "extract-changes-dialog", hash: "abcdef1234", shortHash: "abcdef12", author: "Alice",
      message: "Subject\n\nBody", filePaths: ["a.txt"],
    }]);
    expect(gitService.extractSelectedChanges).not.toHaveBeenCalled();

    await (provider as any)._handleMessage({ type: "extract-selected-changes", hash: "abcdef1234", filePaths: ["a.txt"], message: "New" });
    expect(gitService.extractSelectedChanges).toHaveBeenCalledWith("abcdef1234", ["a.txt"], "New");
    expect(posted(webview, "select-commit")).toEqual([{ type: "select-commit", hash: "newcommit" }]);
  });

  it("Drop Selected Changes runs with the local changes preserved (GitDropSelectedChangesOperation)", async () => {
    const gitService = createGitService();
    gitService.checkHeadLinearHistory = vi.fn().mockResolvedValue(undefined);
    gitService.findProtectedRemoteBranchContaining = vi.fn().mockResolvedValue(undefined);
    gitService.dropSelectedChanges = vi.fn().mockResolvedValue(undefined);
    gitService.git = vi.fn().mockResolvedValue("head\n");
    const { provider } = await readyProvider(gitService);
    await (provider as any)._handleMessage({ type: "drop-selected-changes", hash: "abc", filePaths: ["a.txt", "b.txt"] });
    expect(gitService.runWithPreservedLocalChanges).toHaveBeenCalledWith("drop selected changes", expect.any(Function));
    expect(gitService.dropSelectedChanges).toHaveBeenCalledWith("abc", ["a.txt", "b.txt"]);
  });

  it("Fixup… opens the Commit Changes dialog; Commit and Rebase… commits, then opens the rebase dialog", async () => {
    const gitService = createGitService();
    gitService.git = vi.fn(async (args: string[]) => (args[0] === "log" ? "Target\n" : ""));
    gitService.findProtectedRemoteBranchContaining = vi.fn().mockResolvedValue(undefined);
    gitService.hasTrackedLocalChanges = vi.fn().mockResolvedValue(true);
    gitService.getStatus = vi.fn().mockResolvedValue({
      staged: [{ path: "a.txt", status: "modified", staged: true }],
      unstaged: [{ path: "a.txt", status: "modified", staged: false }, { path: "b.txt", status: "deleted", staged: false }],
    });
    gitService.commitPaths = vi.fn().mockResolvedValue(undefined);
    gitService.hasCommitHooks = vi.fn().mockResolvedValue(true);
    gitService.getCurrentUserIdent = vi.fn().mockResolvedValue("Alice <alice@example.com>");
    gitService.getInteractiveRebaseEntries = vi.fn().mockResolvedValue({ onto: "parent", entries: [] });
    const { provider, webview } = await readyProvider(gitService);

    await (provider as any)._handleMessage({ type: "fixup-commit", hash: "abc" });
    const [dialog] = posted(webview, "autosquash-commit-dialog");
    expect(dialog).toMatchObject({ hash: "abc", message: "fixup! Target", canRebase: true, repositoryName: "repo", hasCommitHooks: true, currentUser: "Alice <alice@example.com>" });
    expect(dialog.changes.map((change: any) => change.path)).toEqual(["a.txt", "b.txt"]);

    await (provider as any)._handleMessage({ type: "autosquash-commit", hash: "abc", message: "fixup! Target", filePaths: ["a.txt"], then: "rebase" });
    expect(gitService.commitPaths).toHaveBeenCalledWith("fixup! Target", ["a.txt"], undefined);
    expect(gitService.getInteractiveRebaseEntries).toHaveBeenCalledWith("abc");
    expect(posted(webview, "interactive-rebase-loaded")).toHaveLength(1);
  });

  it("C16: the Commit Changes dialog's Refresh, Rollback… and Commit Message History", async () => {
    const history = await import("../git/commitMessageHistory");
    history.initCommitMessageHistory(undefined);
    history.saveCommitMessage("older message");
    const gitService = createGitService();
    gitService.git = vi.fn(async (args: string[]) => (args[0] === "log" ? "Target\n" : ""));
    gitService.findProtectedRemoteBranchContaining = vi.fn().mockResolvedValue(undefined);
    gitService.hasTrackedLocalChanges = vi.fn().mockResolvedValue(true);
    gitService.getStatus = vi.fn().mockResolvedValue({
      staged: [{ path: "new.ts", status: "added", staged: true }],
      unstaged: [{ path: "a.txt", status: "modified", staged: false }],
    });
    gitService.hasCommitHooks = vi.fn().mockResolvedValue(false);
    gitService.getCurrentUserIdent = vi.fn().mockResolvedValue("");
    gitService.commitPaths = vi.fn().mockResolvedValue(undefined);
    gitService.unstageFiles = vi.fn().mockResolvedValue(undefined);
    gitService.revertFile = vi.fn().mockResolvedValue(undefined);
    const { provider, webview } = await readyProvider(gitService);

    await (provider as any)._handleMessage({ type: "fixup-commit", hash: "abc" });
    expect(posted(webview, "autosquash-commit-dialog")[0].messageHistory).toEqual(["older message"]);

    await (provider as any)._handleMessage({ type: "autosquash-refresh" });
    expect(posted(webview, "autosquash-changes")[0].changes.map((change: any) => change.path)).toEqual(["new.ts", "a.txt"]);

    // RollbackWorker: an added file is unversioned unless its local copy is deleted.
    await (provider as any)._handleMessage({ type: "autosquash-rollback", paths: ["new.ts", "a.txt"], deleteAdded: false });
    expect(gitService.unstageFiles).toHaveBeenCalledWith(["new.ts"]);
    expect(gitService.revertFile).toHaveBeenCalledTimes(1);
    expect(gitService.revertFile).toHaveBeenCalledWith("a.txt");
    expect(posted(webview, "autosquash-changes")).toHaveLength(2);

    await (provider as any)._handleMessage({ type: "autosquash-commit", hash: "abc", message: "fixup! Target", filePaths: ["a.txt"] });
    expect(history.getCommitMessageHistory()).toEqual(["fixup! Target", "older message"]);
  });

  it("C12: the Commit Changes dialog's Git options reach the commit; its Diff compares HEAD with the local file", async () => {
    const fsMod = await import("fs");
    const osMod = await import("os");
    const pathMod = await import("path");
    const root = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "c12-ac-"));
    fsMod.writeFileSync(pathMod.join(root, "a.txt"), "one\nTWO\nthree\n");
    const gitService = createGitService();
    gitService.workspaceRoot = root;
    gitService.commitPaths = vi.fn().mockResolvedValue(undefined);
    gitService.getFileAtRevision = vi.fn().mockResolvedValue("one\ntwo\nthree\n");
    gitService.gitAllowNonZero = vi.fn().mockResolvedValue("0123456789abcdef\n");
    const { provider, webview } = await readyProvider(gitService);
    const options = { author: "Bob <bob@example.com>", amend: true, signOff: true, noVerify: true };
    await (provider as any)._handleMessage({ type: "autosquash-commit", hash: "abc", message: "fixup! Target", filePaths: ["a.txt"], options });
    expect(gitService.commitPaths).toHaveBeenCalledWith("fixup! Target", ["a.txt"], options);
    await (provider as any)._handleMessage({ type: "fetch-autosquash-diff", requestId: 7, filePath: "a.txt" });
    const [diff] = posted(webview, "autosquash-diff");
    expect(diff).toMatchObject({ requestId: 7, leftPath: "a.txt", left: { title: "01234567", lines: ["one", "two", "three"] }, right: { title: "Current version", lines: ["one", "TWO", "three"] } });
    expect(diff.fragments.map((fragment: any) => [fragment.startLine1, fragment.endLine1, fragment.startLine2, fragment.endLine2])).toEqual([[1, 2, 1, 2]]);
    fsMod.rmSync(root, { recursive: true, force: true });
  });

  it("Compare Versions shows the Changes Between dialog without opening a diff", async () => {
    const gitService = createGitService();
    gitService.compareCommits = vi.fn().mockResolvedValue([{ path: "a.txt", status: "modified" }]);
    const { provider, webview } = await readyProvider(gitService);
    executeCommand.mockClear();
    await (provider as any)._handleMessage({ type: "compare-two-commits", hash1: "aaa", hash2: "bbb" });
    expect(posted(webview, "compare-commits-loaded")).toHaveLength(1);
    expect(executeCommand).not.toHaveBeenCalledWith("vscode.diff", expect.anything(), expect.anything(), expect.anything());
  });

  it("asks before Get from Revision overwrites a locally modified file", async () => {
    const gitService = createGitService();
    gitService.getLocallyModifiedPaths = vi.fn().mockResolvedValue(["f.txt"]);
    gitService.extractChangesFromCommit = vi.fn().mockResolvedValue(undefined);
    const { provider } = await readyProvider(gitService);

    showWarningMessage.mockResolvedValueOnce(undefined);
    await (provider as any)._handleMessage({ type: "extract-changes-from-commit", hash: "abc", filePaths: ["f.txt"] });
    expect(showWarningMessage).toHaveBeenCalledWith(
      "Get Revision",
      { modal: true, detail: "File f.txt has been locally modified." },
      "Overwrite Modified File",
    );
    expect(gitService.extractChangesFromCommit).not.toHaveBeenCalled();

    showWarningMessage.mockResolvedValueOnce("Overwrite Modified File");
    await (provider as any)._handleMessage({ type: "extract-changes-from-commit", hash: "abc", filePaths: ["f.txt"] });
    expect(gitService.extractChangesFromCommit).toHaveBeenCalledWith("abc", ["f.txt"]);
  });

  it("reloads an unsaved editor once Get from Revision overwrote its file", async () => {
    const gitService = createGitService();
    gitService.getLocallyModifiedPaths = vi.fn().mockResolvedValue([]);
    gitService.extractChangesFromCommit = vi.fn().mockResolvedValue(undefined);
    const document = { isDirty: true, isClosed: false, uri: { scheme: "file", fsPath: "/repo/src/a.ts" } };
    textDocuments.push(document);
    try {
      const { provider } = await readyProvider(gitService);
      showWarningMessage.mockResolvedValueOnce("Overwrite Modified File");

      await (provider as any)._handleMessage({ type: "extract-changes-from-commit", hash: "abc", filePaths: ["src/a.ts"] });

      expect(showWarningMessage).toHaveBeenCalledWith(
        "Get Revision",
        { modal: true, detail: "File src/a.ts has been locally modified." },
        "Overwrite Modified File",
      );
      expect(showTextDocument).toHaveBeenCalledWith(document, { preview: false });
      expect(executeCommand).toHaveBeenCalledWith("workbench.action.files.revert");
    } finally {
      textDocuments.length = 0;
    }
  });

  it("pages a hash search by Git's cursor, not by the displayed count", async () => {
    const { provider, gitService, webview } = await readyProvider();
    gitService.getLog.mockResolvedValueOnce({
      commits: [commit("text-1"), commit("hash-match"), commit("text-2")],
      hasMore: true,
      hashMatch: "hash-match",
    });
    await (provider as any)._handleMessage({ type: "fetch-log", filter: { text: "abcd123" } });

    gitService.getLog.mockResolvedValueOnce({
      commits: [commit("text-3"), commit("hash-match")],
      hasMore: false,
    });
    await (provider as any)._handleMessage({
      type: "fetch-more-log",
      filter: { text: "abcd123" },
      offset: 3,
    });

    expect(gitService.getLog).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: "abcd123", skip: 2 }),
    );
    const appended = posted(webview, "git-log-loaded").find((message) => message.append);
    expect(appended.commits.map((c: any) => c.hash)).toEqual(["text-3"]);
  });
  it("Merge and Rebase from the branch menu run without a confirmation; a merged local branch can be deleted", async () => {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const gitService = createGitService();
    gitService.getCurrentBranch = vi.fn().mockResolvedValue("main");
    gitService.gitAllowNonZero = vi.fn().mockResolvedValue("refs/heads/feature\n");
    gitService.mergeBranch = vi.fn().mockResolvedValue(undefined);
    gitService.rebaseOnto = vi.fn().mockResolvedValue(undefined);
    const provider = new GitLogPanelProvider({ fsPath: "/extension" } as any, gitService);
    (provider as any).refresh = vi.fn().mockResolvedValue(undefined);
    showInformationMessage.mockResolvedValue(undefined);

    await (provider as any)._handleMessage({ type: "merge-branch", name: "feature" });
    await (provider as any)._handleMessage({ type: "rebase-onto", name: "feature" });

    expect(showWarningMessage).not.toHaveBeenCalled();
    expect(gitService.mergeBranch).toHaveBeenCalledWith("feature");
    expect(gitService.rebaseOnto).toHaveBeenCalledWith("feature");
    expect(withProgress).toHaveBeenCalledWith(expect.objectContaining({ title: "Merging feature…" }), expect.any(Function));
    expect(withProgress).toHaveBeenCalledWith(expect.objectContaining({ title: "Rebasing onto feature…" }), expect.any(Function));
    // GitMergeOperation: "Merged X to Y" proposes deleting an unprotected local branch.
    expect(showInformationMessage).toHaveBeenCalledWith("Merged feature to main", "Delete feature");
  });

  it("Delete tag asks nothing and offers Restore and Delete on Remote", async () => {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const gitService = createGitService();
    gitService.git = vi.fn().mockResolvedValue("tagobject\n");
    gitService.deleteTag = vi.fn().mockResolvedValue(undefined);
    const provider = new GitLogPanelProvider({ fsPath: "/extension" } as any, gitService);
    (provider as any)._refreshAfterMutation = vi.fn().mockResolvedValue(undefined);
    showInformationMessage.mockResolvedValue(undefined);

    await (provider as any)._handleMessage({ type: "delete-tag", name: "v1.0" });

    expect(showWarningMessage).not.toHaveBeenCalled();
    expect(gitService.deleteTag).toHaveBeenCalledWith("v1.0");
    expect(showInformationMessage).toHaveBeenCalledWith("Deleted tag v1.0", "Restore", "Delete on Remote");
  });
});
