import { describe, it, expect, vi, beforeEach } from "vitest";

const workspaceFolders = [
  { uri: { fsPath: "/repo-a" } },
  { uri: { fsPath: "/repo-b" } },
];

let activeEditorUri: { fsPath: string } | undefined = undefined;

vi.mock("vscode", () => ({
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
    const getFileAtRevision = vi.fn().mockResolvedValue("repo-b content");
    const manager = {
      getGitServiceByRoot: vi.fn().mockReturnValue({
        getFileAtRevision,
        getFileFromIndex: vi.fn(),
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
    expect(getFileAtRevision).toHaveBeenCalledWith("HEAD", "src/file.ts");
    expect(content).toBe("repo-b content");
  });
});
