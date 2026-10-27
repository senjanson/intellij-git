import { describe, it, expect, vi, beforeEach } from "vitest";

const workspaceFolders = [
  { uri: { fsPath: "/repo-a" } },
  { uri: { fsPath: "/repo-b" } },
];

let activeEditorUri: { fsPath: string } | undefined = undefined;

vi.mock("vscode", () => ({
  EventEmitter: class {
    event = vi.fn();
    fire = vi.fn();
    dispose() {}
  },
  workspace: {
    workspaceFolders,
    getWorkspaceFolder: (uri: { fsPath: string }) => {
      const folder = workspaceFolders.find((candidate) =>
        uri.fsPath.startsWith(candidate.uri.fsPath),
      );
      return folder ?? null;
    },
  },
  window: {
    get activeTextEditor() {
      return activeEditorUri
        ? { document: { uri: activeEditorUri } }
        : undefined;
    },
  },
}));

describe("GitServiceManager", () => {
  beforeEach(() => {
    activeEditorUri = { fsPath: "/repo-a/src/file.ts" };
  });

  it("根据偏好的 URI 解析当前仓库并缓存 GitService 实例", async () => {
    const { GitServiceManager } = await import("../git/GitServiceManager");
    const manager = new GitServiceManager();

    expect(manager.resolveWorkspaceRoot()).toBe("/repo-a");

    manager.setPreferredWorkspaceRootForUri({ fsPath: "/repo-b/lib/file.ts" } as any);
    expect(manager.resolveWorkspaceRoot()).toBe("/repo-b");

    const serviceA1 = manager.getGitServiceByRoot("/repo-a");
    const serviceA2 = manager.getGitServiceByRoot("/repo-a");
    const serviceB = manager.getGitService();

    expect(serviceA1).toBe(serviceA2);
    expect(serviceB.workspaceRoot).toBe("/repo-b");
  });

  it("GitFileContentProvider 根据 URI 中的 root 参数选择正确仓库", async () => {
    // D22-B: Git's bytes of the version, decoded as the file is.
    const getFileBytes = vi.fn().mockResolvedValue(Buffer.from("repo-b content"));
    const manager = {
      getGitServiceByRoot: vi.fn().mockReturnValue({
        workspaceRoot: "/repo-b",
        getFileBytes,
      }),
      getGitService: vi.fn(),
    } as any;

    const { GitFileContentProvider } = await import(
      "../providers/GitFileContentProvider"
    );
    const provider = new GitFileContentProvider(manager);

    const content = await provider.provideTextDocumentContent({
      path: "/src/file.ts",
      query: "ref=HEAD&root=%2Frepo-b",
    } as any);

    expect(manager.getGitServiceByRoot).toHaveBeenCalledWith("/repo-b");
    expect(getFileBytes).toHaveBeenCalledWith("HEAD:src/file.ts");
    expect(content).toBe("repo-b content");
  });

  it("打开虚拟 Git 文档时保留最近一次真实工作区选择", async () => {
    const { GitServiceManager } = await import("../git/GitServiceManager");
    const manager = new GitServiceManager();

    manager.setPreferredWorkspaceRootForUri({
      fsPath: "/repo-b/src/file.ts",
    } as any);
    manager.setPreferredWorkspaceRootForUri({
      fsPath: "/virtual/revision.ts",
      scheme: "intellij-git",
    } as any);

    expect(manager.resolveWorkspaceRoot()).toBe("/repo-b");
    expect(manager.getGitService().workspaceRoot).toBe("/repo-b");
  });

  it("命令上下文在 await 和活动编辑器切换后仍固定原仓库", async () => {
    const { GitServiceManager, createGitServiceProxy } = await import(
      "../git/GitServiceManager"
    );
    const manager = new GitServiceManager();
    const serviceA = manager.getGitServiceByRoot("/repo-a");
    const proxy = createGitServiceProxy(manager);

    await manager.runWithGitService(serviceA, async () => {
      manager.setPreferredWorkspaceRoot("/repo-b");
      activeEditorUri = { fsPath: "/repo-b/src/other.ts" };
      await Promise.resolve();

      expect(proxy.workspaceRoot).toBe("/repo-a");
      expect(manager.getGitService()).toBe(serviceA);
      expect(manager.getActiveGitService().workspaceRoot).toBe("/repo-b");
    });

    expect(manager.getGitService().workspaceRoot).toBe("/repo-b");
  });

  it("外部或虚拟文档处于活动状态时仍回退到可用工作区", async () => {
    const { GitServiceManager } = await import("../git/GitServiceManager");
    const manager = new GitServiceManager();
    activeEditorUri = { fsPath: "/outside/file.ts" };
    expect(manager.getActiveGitService().workspaceRoot).toBe("/repo-a");
  });
});
