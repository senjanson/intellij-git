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
    getOperationState: vi.fn().mockReturnValue({ type: "none" }),
    getRemoteUrls: vi.fn().mockResolvedValue([
      {
        name: "origin",
        fetchUrl: "https://example.com/repo.git",
        pushUrl: "https://example.com/repo.git",
      },
    ]),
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
});
