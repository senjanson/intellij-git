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
          topPath: "",
          bottomPath: "",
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
  it("latest comparison wins and an older failure cannot stop its loading indicator", async () => {
    const { CompareBranchesPanel } = await import("../providers/CompareBranchesPanel");
    let rejectOld!: (error: Error) => void;
    const pending = new Promise((_resolve, reject) => { rejectOld = reject; });
    const service = createGitService();
    service.compareBranchCommits.mockReturnValueOnce(pending);
    CompareBranchesPanel.show({ fsPath: "/extension" } as any, service, "main", "feature");
    const first = panels[0].dispatch({ type: "webview-ready" });
    await panels[0].dispatch({ type: "compare-with-current", name: "feature" });
    panels[0].webview.postMessage.mockClear();
    rejectOld(new Error("stale"));
    await first;
    expect(panels[0].webview.postMessage).not.toHaveBeenCalled();
    expect(showErrorMessage).not.toHaveBeenCalled();
  });

  it("a disposed panel drops pending failures and ignores subsequent actions", async () => {
    const { CompareBranchesPanel } = await import("../providers/CompareBranchesPanel");
    let rejectLoad!: (error: Error) => void;
    const service = createGitService();
    service.compareBranchCommits.mockReturnValue(new Promise((_resolve, reject) => { rejectLoad = reject; }));
    CompareBranchesPanel.show({ fsPath: "/extension" } as any, service, "main", "feature");
    const load = panels[0].dispatch({ type: "webview-ready" });
    panels[0].dispose();
    rejectLoad(new Error("disposed"));
    await load;
    await panels[0].dispatch({ type: "open-file-readonly", hash: "abc", filePath: "f" });
    expect(showErrorMessage).not.toHaveBeenCalled();
    expect(executeCommand).not.toHaveBeenCalled();
  });

  it("valid branch names containing arrows do not collide in the panel registry", async () => {
    const { CompareBranchesPanel } = await import("../providers/CompareBranchesPanel");
    const service = createGitService();
    CompareBranchesPanel.show({ fsPath: "/extension" } as any, service, "a↔b", "c");
    CompareBranchesPanel.show({ fsPath: "/extension" } as any, service, "a", "b↔c");
    expect(panels).toHaveLength(2);
  });

  it("diff lookup failures are reported instead of escaping the message handler", async () => {
    const { CompareBranchesPanel } = await import("../providers/CompareBranchesPanel");
    const service = createGitService();
    service.getCommitDetail = vi.fn().mockRejectedValue(new Error("bad ref"));
    CompareBranchesPanel.show({ fsPath: "/extension" } as any, service, "main", "feature");
    await expect(panels[0].dispatch({ type: "open-diff", hash: "bad", filePath: "f" })).resolves.toBeUndefined();
    expect(panels[0].webview.postMessage).toHaveBeenCalledWith({ type: "error", message: "Operation failed: bad ref" });
  });

  it("closing the panel during diff lookup does not open a late diff editor", async () => {
    const { CompareBranchesPanel } = await import("../providers/CompareBranchesPanel");
    let resolveDetail!: (detail: any) => void;
    const service = createGitService();
    service.getCommitDetail = vi.fn().mockReturnValue(new Promise((resolve) => { resolveDetail = resolve; }));
    CompareBranchesPanel.show({ fsPath: "/extension" } as any, service, "main", "feature");
    const diff = panels[0].dispatch({ type: "open-diff", hash: "abc", filePath: "f" });
    panels[0].dispose();
    resolveDetail({ commits: [{ parents: ["parent"] }] });
    await diff;
    expect(executeCommand).not.toHaveBeenCalled();
  });

  it("a failed filter or reload falls back to the path the pane shows", async () => {
    const { CompareBranchesPanel } = await import("../providers/CompareBranchesPanel");
    const gitService = createGitService("/repo-fallback");
    gitService.compareRangeCommits = vi.fn().mockResolvedValue({ commits: [{ hash: "a" }], truncated: false });
    CompareBranchesPanel.show({ fsPath: "/extension" } as any, gitService, "feature", "main");
    const panel = panels.at(-1)!;
    await panel.dispatch({ type: "compare-pane-path-filter", pane: "top", path: "A", requestId: 1 });

    // B and C pending, C fails: back to A (shown), not to the pending B.
    let resolveB!: (value: unknown) => void;
    (gitService.compareRangeCommits as any)
      .mockImplementationOnce(() => new Promise((resolve) => { resolveB = resolve; }))
      .mockRejectedValueOnce(new Error("C failed"));
    const b = panel.dispatch({ type: "compare-pane-path-filter", pane: "top", path: "B", requestId: 2 });
    await panel.dispatch({ type: "compare-pane-path-filter", pane: "top", path: "C", requestId: 3 });
    resolveB({ commits: [{ hash: "b" }], truncated: false });
    await b;
    expect(panel.webview.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "compare-pane-commits-failed", pane: "top", requestId: 3,
    }));
    await panel.dispatch({ type: "compare-with-current", name: "main" });
    expect(gitService.compareBranchCommits).toHaveBeenLastCalledWith("feature", "main", 5000, { branch: "A", other: undefined });

    // D pending when a reload starts and fails: D fails with it.
    (gitService.compareRangeCommits as any).mockImplementationOnce(() => new Promise(() => undefined));
    (gitService.compareBranchCommits as any).mockRejectedValueOnce(new Error("reload failed"));
    void panel.dispatch({ type: "compare-pane-path-filter", pane: "top", path: "D", requestId: 4 });
    await Promise.resolve();
    await panel.dispatch({ type: "compare-with-current", name: "main" });
    expect(panel.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "compare-pane-commits-failed", pane: "top", requestId: 4,
    }));
    await panel.dispatch({ type: "compare-with-current", name: "main" });
    expect(gitService.compareBranchCommits).toHaveBeenLastCalledWith("feature", "main", 5000, { branch: "A", other: undefined });

    // A reload starts, then E is requested; the reload fails, E succeeds:
    // E keeps its path and commits.
    let rejectReload!: (error: Error) => void;
    (gitService.compareBranchCommits as any).mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectReload = reject; }));
    let resolveE!: (value: unknown) => void;
    (gitService.compareRangeCommits as any).mockImplementationOnce(() => new Promise((resolve) => { resolveE = resolve; }));
    const reload = panel.dispatch({ type: "compare-with-current", name: "main" });
    await Promise.resolve();
    const e = panel.dispatch({ type: "compare-pane-path-filter", pane: "top", path: "E", requestId: 5 });
    await Promise.resolve();
    rejectReload(new Error("reload failed"));
    await reload;
    expect(panel.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({
      type: "compare-pane-commits-failed", requestId: 5,
    }));
    resolveE({ commits: [{ hash: "e" }], truncated: false });
    await e;
    expect(panel.webview.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "compare-pane-commits-loaded", pane: "top", path: "E", commits: [{ hash: "e" }], requestId: 5,
    }));
    await panel.dispatch({ type: "compare-with-current", name: "main" });
    expect(gitService.compareBranchCommits).toHaveBeenLastCalledWith("feature", "main", 5000, { branch: "E", other: undefined });
  });

  it("uses the IntelliJ tab name and applies a pane Paths filter to that pane only", async () => {
    const vscode = await import("vscode");
    const { CompareBranchesPanel } = await import(
      "../providers/CompareBranchesPanel"
    );
    const gitService = createGitService("/repo-paths");
    gitService.compareRangeCommits = vi.fn().mockResolvedValue({
      commits: [{ hash: "p", shortHash: "p" }],
      truncated: false,
    });
    CompareBranchesPanel.show({ fsPath: "/extension" } as any, gitService, "feature", "main");

    // GitCompareBranchesUi.getEditorTabName: "Compare: <branch> and <other>".
    expect((vscode.window.createWebviewPanel as any).mock.calls.at(-1)[1]).toBe("Compare: feature and main");
    const panel = panels.at(-1)!;
    await panel.dispatch({ type: "compare-pane-path-filter", pane: "bottom", path: " src/a.ts " });

    expect(gitService.compareRangeCommits).toHaveBeenCalledWith("feature..main", "src/a.ts");
    expect(panel.webview.postMessage).toHaveBeenLastCalledWith({
      type: "compare-pane-commits-loaded",
      pane: "bottom",
      path: "src/a.ts",
      commits: [{ hash: "p", shortHash: "p" }],
    });

    // A filter answered after a newer one of the same pane is dropped.
    let resolveSlow!: (value: unknown) => void;
    (gitService.compareRangeCommits as any)
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSlow = resolve; }))
      .mockResolvedValueOnce({ commits: [{ hash: "b", shortHash: "b" }], truncated: false });
    const slow = panel.dispatch({ type: "compare-pane-path-filter", pane: "bottom", path: "A" });
    await panel.dispatch({ type: "compare-pane-path-filter", pane: "bottom", path: "B" });
    resolveSlow({ commits: [{ hash: "a", shortHash: "a" }], truncated: false });
    await slow;
    expect(panel.webview.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "compare-pane-commits-loaded", path: "B", commits: [{ hash: "b", shortHash: "b" }],
    }));
    // A full reload started with path A and answered after the filter
    // changed to B loads again with B instead of showing A's lists.
    let resolveReload!: (value: unknown) => void;
    const lists = (hash: string) => ({ onlyInBranch: [{ hash }], onlyInOther: [], truncatedBranch: false, truncatedOther: false });
    (gitService.compareBranchCommits as any)
      .mockImplementationOnce(() => new Promise((resolve) => { resolveReload = resolve; }))
      .mockResolvedValueOnce(lists("for-B"));
    const reload = panel.dispatch({ type: "compare-with-current", name: "main" });
    await panel.dispatch({ type: "compare-pane-path-filter", pane: "bottom", path: "B" });
    resolveReload(lists("for-A"));
    await reload;
    await vi.waitFor(() => expect(panel.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "compare-branch-commits-loaded", onlyInBranch: [{ hash: "for-B" }], bottomPath: "B",
    })));
    expect(panel.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ onlyInBranch: [{ hash: "for-A" }] }));
    await panel.dispatch({ type: "compare-pane-path-filter", pane: "bottom", path: " src/a.ts " });

    // A failed filter reports its request and leaves the shown path in place.
    (gitService.compareRangeCommits as any).mockRejectedValueOnce(new Error("bad revision"));
    await panel.dispatch({ type: "compare-pane-path-filter", pane: "bottom", path: "broken", requestId: 7 });
    expect(panel.webview.postMessage).toHaveBeenLastCalledWith({
      type: "compare-pane-commits-failed", pane: "bottom", requestId: 7, message: "Compare failed: bad revision",
    });
    // An older failure arriving after a newer request is ignored.
    let rejectOld!: (error: Error) => void;
    (gitService.compareRangeCommits as any)
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject; }))
      .mockResolvedValueOnce({ commits: [{ hash: "n", shortHash: "n" }], truncated: false });
    const old = panel.dispatch({ type: "compare-pane-path-filter", pane: "bottom", path: "old", requestId: 8 });
    await panel.dispatch({ type: "compare-pane-path-filter", pane: "bottom", path: " src/a.ts ", requestId: 9 });
    rejectOld(new Error("late"));
    await old;
    expect(panel.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ requestId: 8 }));
    expect(panel.webview.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "compare-pane-commits-loaded", path: "src/a.ts", requestId: 9,
    }));

    // A full reload keeps the pane filter.
    await panel.dispatch({ type: "compare-with-current", name: "main" });
    expect(gitService.compareBranchCommits).toHaveBeenLastCalledWith("feature", "main", 5000, {
      branch: undefined,
      other: "src/a.ts",
    });
  });
});

describe("C12: Compare of several repositories (GitBranchesUIHandler.compare(repositories, …))", () => {
  afterEach(() => {
    for (const panel of panels.splice(0)) panel.dispose();
  });

  it("one tab lists the commits of every repository, newest first, and routes a commit to its root", async () => {
    const { CompareBranchesPanel } = await import("../providers/CompareBranchesPanel");
    const service = (root: string, top: any[], bottom: any[]) => ({
      workspaceRoot: root,
      compareRangeCommits: vi.fn(async (range: string) => ({ commits: range.startsWith("main..") ? top : bottom, truncated: false })),
      getCommitDetail: vi.fn(async (hash: string) => ({ commits: [{ hash, parents: [] }] })),
      getCommitFiles: vi.fn(async () => []),
      getCurrentBranch: vi.fn(async () => "main"),
    }) as any;
    // Commit hashes (the extension routes by 7–64 hexadecimal digits, as the webview sends them).
    const [a1, b1, b2] = ["a1", "b1", "b2"].map((prefix) => prefix.repeat(20));
    const alpha = service("/w/alpha", [{ hash: a1, commitTimestamp: 10 }], []);
    const beta = service("/w/beta", [{ hash: b1, commitTimestamp: 20 }], [{ hash: b2, commitTimestamp: 5 }]);
    CompareBranchesPanel.show({ fsPath: "/extension" } as any, alpha, "feature", "main", [alpha, beta]);
    const panel = panels[panels.length - 1];
    await panel.dispatch({ type: "webview-ready" });
    const loaded = panel.webview.postMessage.mock.calls.map(([message]) => message).find((message) => message.type === "compare-branch-commits-loaded");
    expect(loaded.onlyInBranch.map((commit: any) => `${commit.hash.slice(0, 2)}@${commit.root}`)).toEqual(["b1@/w/beta", "a1@/w/alpha"]);
    expect(loaded.onlyInOther.map((commit: any) => commit.hash)).toEqual([b2]);
    await panel.dispatch({ type: "fetch-commit-detail", hash: b1, requestId: 1 });
    expect(beta.getCommitDetail).toHaveBeenCalledWith(b1);
    expect(alpha.getCommitDetail).not.toHaveBeenCalled();
  });
});

describe("D19: Compare of two clones sharing a commit", () => {
  afterEach(() => {
    for (const panel of panels.splice(0)) panel.dispose();
  });

  it("a row's action runs in the row's repository (repositoryRoot), not in whichever clone has the hash", async () => {
    const { CompareBranchesPanel } = await import("../providers/CompareBranchesPanel");
    const s1 = "5151515151515151515151515151515151515151";
    const service = (root: string) => ({
      workspaceRoot: root,
      compareRangeCommits: vi.fn(async (range: string) => ({ commits: range.startsWith("main..") ? [{ hash: s1, commitTimestamp: 10 }] : [], truncated: false })),
      getCommitDetail: vi.fn(async (hash: string) => ({ commits: [{ hash, parents: [] }] })),
      getCommitFiles: vi.fn(async () => []),
      getCurrentBranch: vi.fn(async () => "main"),
    }) as any;
    const alpha = service("/w/alpha");
    const beta = service("/w/beta");
    CompareBranchesPanel.show({ fsPath: "/extension" } as any, alpha, "feature", "main", [alpha, beta]);
    const panel = panels[panels.length - 1];
    await panel.dispatch({ type: "webview-ready" });
    // Both clones have s1: alpha's row.
    await panel.dispatch({ type: "fetch-commit-detail", hash: s1, requestId: 1, repositoryRoot: "/w/alpha" });
    expect(alpha.getCommitDetail).toHaveBeenCalledTimes(1);
    expect(beta.getCommitDetail).not.toHaveBeenCalled();
    // beta's row: the answer names beta.
    await panel.dispatch({ type: "fetch-commit-detail", hash: s1, requestId: 2, repositoryRoot: "/w/beta" });
    expect(beta.getCommitDetail).toHaveBeenCalledTimes(1);
    expect(alpha.getCommitDetail).toHaveBeenCalledTimes(1);
    const answers = () => panel.webview.postMessage.mock.calls.map(([message]) => message);
    expect(answers().find((message) => message.type === "commit-detail-loaded" && message.requestId === 2)).toMatchObject({ root: "/w/beta" });
    // D20: without the row's root the repository is not known — refused, not guessed.
    await panel.dispatch({ type: "fetch-commit-detail", hash: s1, requestId: 3 });
    // D20: a root that is not one of the comparison's is refused too.
    await panel.dispatch({ type: "fetch-commit-detail", hash: s1, requestId: 4, repositoryRoot: "/elsewhere" });
    expect(alpha.getCommitDetail).toHaveBeenCalledTimes(1);
    expect(beta.getCommitDetail).toHaveBeenCalledTimes(1);
    expect(answers().filter((message) => message.type === "commit-detail-error").map((message) => message.requestId)).toEqual([3, 4]);
  });
});

describe("D20: the file actions of the details run in the row's repository", () => {
  it("Revert / Cherry-Pick Selected Changes, Show Diff in a New Tab, Compare Before with Local and Edit Source go to the Log's handler with that repository", async () => {
    const { CompareBranchesPanel } = await import("../providers/CompareBranchesPanel");
    const s1 = "6161616161616161616161616161616161616161";
    const service = (root: string) => ({
      workspaceRoot: root,
      compareRangeCommits: vi.fn(async (range: string) => ({ commits: range.startsWith("main..") ? [{ hash: s1, commitTimestamp: 10 }] : [], truncated: false })),
      getCommitDetail: vi.fn(async (hash: string) => ({ commits: [{ hash, parents: [] }] })),
      getCommitFiles: vi.fn(async () => []),
      getCurrentBranch: vi.fn(async () => "main"),
    }) as any;
    const alpha = service("/w/alpha");
    const beta = service("/w/beta");
    const handled: Array<[string, string]> = [];
    const previous = CompareBranchesPanel.logActionHandler;
    CompareBranchesPanel.logActionHandler = async (msg, gitService) => { handled.push([msg.type, gitService.workspaceRoot]); };
    try {
      CompareBranchesPanel.show({ fsPath: "/extension" } as any, alpha, "feature", "main", [alpha, beta]);
      const panel = panels[panels.length - 1];
      await panel.dispatch({ type: "webview-ready" });
      const repositoryRoot = "/w/beta";
      await panel.dispatch({ type: "apply-selected-changes", hash: s1, filePaths: ["f.txt"], reverse: true, repositoryRoot });
      await panel.dispatch({ type: "apply-selected-changes", hash: s1, filePaths: ["f.txt"], reverse: false, repositoryRoot });
      await panel.dispatch({ type: "open-diff-in-new-tab", hash: s1, filePath: "f.txt", repositoryRoot });
      await panel.dispatch({ type: "diff-before-with-local", hash: s1, filePath: "f.txt", repositoryRoot });
      await panel.dispatch({ type: "edit-source", filePath: "f.txt", repositoryRoot });
      expect(handled).toEqual([
        ["apply-selected-changes", "/w/beta"], ["apply-selected-changes", "/w/beta"], ["open-diff-in-new-tab", "/w/beta"],
        ["diff-before-with-local", "/w/beta"], ["edit-source", "/w/beta"],
      ]);
      // Without the row's repository the commit of both clones is refused, not run in one of them.
      await panel.dispatch({ type: "apply-selected-changes", hash: s1, filePaths: ["f.txt"], reverse: true });
      expect(handled).toHaveLength(5);
      expect(showErrorMessage).toHaveBeenLastCalledWith(expect.stringMatching(/several repositories/));
    } finally {
      CompareBranchesPanel.logActionHandler = previous;
    }
  });
});

describe("C12: Show Diff with Working Tree of several repositories", () => {
  afterEach(() => {
    for (const panel of panels.splice(0)) panel.dispose();
  });

  it("one Changes Between tab with each repository's files under its folder", async () => {
    const { BranchDiffPanel } = await import("../providers/BranchDiffPanel");
    const service = (root: string, files: any[]) => ({
      workspaceRoot: root,
      compareWithWorkingTree: vi.fn(async () => files),
      getCurrentBranch: vi.fn(async () => "main"),
    }) as any;
    const alpha = service("/w/alpha", [{ path: "README.md", status: "modified" }]);
    const beta = service("/w/beta", [{ path: "src/b.ts", oldPath: "src/a.ts", status: "renamed" }]);
    BranchDiffPanel.show({ fsPath: "/extension" } as any, alpha, "feature/common", undefined, undefined, [alpha, beta]);
    const panel = panels[panels.length - 1];
    await panel.dispatch({ type: "webview-ready" });
    const loaded = panel.webview.postMessage.mock.calls.map(([message]) => message).find((message) => message.type === "branch-diff-loaded");
    expect(loaded.files).toEqual([
      { path: "alpha/README.md", status: "modified" },
      { path: "beta/src/b.ts", oldPath: "beta/src/a.ts", status: "renamed" },
    ]);
    expect(loaded.repositoryName).toBe("w");
  });
});
