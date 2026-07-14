import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type MockPanel = {
  webview: {
    html: string;
    cspSource: string;
    postMessage: ReturnType<typeof vi.fn>;
    onDidReceiveMessage: (
      handler: (message: any) => Promise<void>,
    ) => { dispose(): void };
    asWebviewUri: (uri: any) => any;
  };
  reveal: ReturnType<typeof vi.fn>;
  onDidDispose: (
    handler: () => void,
    thisArg?: unknown,
    disposables?: Array<{ dispose(): void }>,
  ) => { dispose(): void };
  dispatch(message: any): Promise<void>;
  dispose(): void;
};

const panels: MockPanel[] = [];
const showErrorMessage = vi.fn();
const executeCommand = vi.fn();

function createMockPanel(): MockPanel {
  let messageHandler: ((message: any) => Promise<void>) | undefined;
  let disposeHandler: (() => void) | undefined;
  const panel: MockPanel = {
    webview: {
      html: "",
      cspSource: "mock-csp",
      postMessage: vi.fn().mockResolvedValue(true),
      onDidReceiveMessage: (handler) => {
        messageHandler = handler;
        return { dispose() {} };
      },
      asWebviewUri: (uri) => uri,
    },
    reveal: vi.fn(),
    onDidDispose: (handler) => {
      disposeHandler = handler;
      return { dispose() {} };
    },
    async dispatch(message) {
      if (!messageHandler) throw new Error("message handler not registered");
      await messageHandler(message);
    },
    dispose() {
      disposeHandler?.();
    },
  };
  panels.push(panel);
  return panel;
}

vi.mock("vscode", () => ({
  window: {
    createWebviewPanel: vi.fn(() => createMockPanel()),
    showErrorMessage,
    showInformationMessage: vi.fn(),
  },
  commands: { executeCommand },
  env: { clipboard: { writeText: vi.fn() } },
  ViewColumn: { One: 1 },
  Uri: {
    joinPath: (...parts: Array<{ fsPath?: string } | string>) => ({
      fsPath: parts
        .map((part) =>
          typeof part === "string" ? part : (part.fsPath ?? ""),
        )
        .join("/"),
    }),
    file: (fsPath: string) => ({ fsPath }),
    from: (value: unknown) => value,
  },
}));

function createGitService(workspaceRoot = "/repo") {
  return {
    workspaceRoot,
    compareBranchCommits: vi.fn().mockResolvedValue({
      onlyInBranch: [{ hash: "a", shortHash: "a" }],
      onlyInOther: [{ hash: "b", shortHash: "b" }],
    }),
  } as any;
}

describe("CompareBranchesPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    for (const panel of panels.splice(0)) panel.dispose();
  });

  it("加载比较时向 Webview 发送 loading、结果和完成状态", async () => {
    const { CompareBranchesPanel } = await import(
      "../providers/CompareBranchesPanel"
    );
    const gitService = createGitService();

    CompareBranchesPanel.show(
      { fsPath: "/extension" } as any,
      gitService,
      "main",
      "feature",
    );
    await panels[0].dispatch({ type: "webview-ready" });

    expect(gitService.compareBranchCommits).toHaveBeenCalledWith(
      "main",
      "feature",
    );
    expect(panels[0].webview.postMessage.mock.calls.map(([message]) => message))
      .toEqual([
        { type: "loading", loading: true },
        {
          type: "compare-branch-commits-loaded",
          branch: "main",
          otherBranch: "feature",
          onlyInBranch: [{ hash: "a", shortHash: "a" }],
          onlyInOther: [{ hash: "b", shortHash: "b" }],
        },
        { type: "loading", loading: false },
      ]);
  });

  it("同仓库同分支复用面板，不同仓库不会发生键冲突", async () => {
    const { CompareBranchesPanel } = await import(
      "../providers/CompareBranchesPanel"
    );
    const extensionUri = { fsPath: "/extension" } as any;
    const repoA = createGitService("/repo-a");
    const repoB = createGitService("/repo-b");

    CompareBranchesPanel.show(extensionUri, repoA, "main", "feature");
    CompareBranchesPanel.show(extensionUri, repoA, "main", "feature");
    CompareBranchesPanel.show(extensionUri, repoB, "main", "feature");

    expect(panels).toHaveLength(2);
    expect(panels[0].reveal).toHaveBeenCalledTimes(1);
    expect(repoA.compareBranchCommits).toHaveBeenCalledTimes(1);
    expect(panels[1].reveal).not.toHaveBeenCalled();
  });

  it("比较失败会同时反馈给 Webview 与 VS Code", async () => {
    const { CompareBranchesPanel } = await import(
      "../providers/CompareBranchesPanel"
    );
    const gitService = createGitService();
    gitService.compareBranchCommits.mockRejectedValue(new Error("bad refs"));

    CompareBranchesPanel.show(
      { fsPath: "/extension" } as any,
      gitService,
      "main",
      "missing",
    );
    await panels[0].dispatch({ type: "webview-ready" });

    expect(panels[0].webview.postMessage).toHaveBeenCalledWith({
      type: "error",
      message: "Compare failed: bad refs",
    });
    expect(panels[0].webview.postMessage).toHaveBeenLastCalledWith({
      type: "loading",
      loading: false,
    });
    expect(showErrorMessage).toHaveBeenCalledWith(
      "Compare failed: bad refs",
    );
  });

  it("文件历史委托时携带 Compare 面板所属仓库根目录", async () => {
    const { CompareBranchesPanel } = await import(
      "../providers/CompareBranchesPanel"
    );
    const gitService = createGitService("/repo-a");
    CompareBranchesPanel.show(
      { fsPath: "/extension" } as any,
      gitService,
      "main",
      "feature",
    );

    await panels[0].dispatch({
      type: "show-file-history",
      filePath: "src/shared.ts",
    });

    expect(executeCommand).toHaveBeenCalledWith(
      "intellijGit.showFileHistory",
      "src/shared.ts",
      "/repo-a",
    );
  });
});
