import { describe, expect, it, vi } from "vitest";

const fired = vi.hoisted(() => vi.fn());
const documents = vi.hoisted(() => [] as any[]);
vi.mock("vscode", () => ({
  Uri: { from: (value: unknown) => value, file: (fsPath: string) => ({ scheme: "file", fsPath }) },
  workspace: { textDocuments: documents },
  EventEmitter: class { event = vi.fn(); fire = fired; dispose() {} },
}));
import { GitFileContentProvider } from "../providers/GitFileContentProvider";

describe("GitFileContentProvider", () => {
  it("preserves reserved filename characters and the originating repository", async () => {
    // D22-B: Git's bytes of the version, decoded as the file is.
    const getFileBytes = vi.fn().mockResolvedValue(Buffer.from("content"));
    const manager = { getGitServiceByRoot: vi.fn().mockReturnValue({ workspaceRoot: "/repo #?", getFileBytes }) };
    const provider = new GitFileContentProvider(manager as any);
    const uri = GitFileContentProvider.createUri("nested/a #?文\t.txt", "abc", "/repo #?");
    expect(await provider.provideTextDocumentContent(uri)).toBe("content");
    expect(manager.getGitServiceByRoot).toHaveBeenCalledWith("/repo #?");
    expect(getFileBytes).toHaveBeenCalledWith("abc:nested/a #?文\t.txt");
  });

  it("an explicit empty side works even after its workspace is removed", async () => {
    const getGitServiceByRoot = vi.fn().mockImplementation(() => { throw new Error("workspace removed"); });
    const provider = new GitFileContentProvider({ getGitServiceByRoot } as any);
    expect(await provider.provideTextDocumentContent(GitFileContentProvider.createUri("f", "__empty__", "/removed"))).toBe("");
    expect(getGitServiceByRoot).not.toHaveBeenCalled();
  });

  it("only missing paths become empty files, while revision failures remain visible", async () => {
    const getFileBytes = vi.fn()
      .mockRejectedValueOnce(new Error("fatal: path 'file' does not exist in 'abc'"))
      .mockRejectedValueOnce(new Error("fatal: invalid object name 'abc'."));
    const provider = new GitFileContentProvider({ getGitService: () => ({ workspaceRoot: "/repo", getFileBytes }) } as any);
    const uri = GitFileContentProvider.createUri("file", "abc");
    expect(await provider.provideTextDocumentContent(uri)).toBe("");
    await expect(provider.provideTextDocumentContent(uri)).rejects.toThrow("invalid object name");
  });
  it("a conflicted file's index side is empty", async () => {
    const getFileBytes = vi.fn().mockRejectedValue(new Error("fatal: path 'file' is in the index, but not at stage 0"));
    const provider = new GitFileContentProvider({ getGitService: () => ({ workspaceRoot: "/repo", getFileBytes }) } as any);
    expect(await provider.provideTextDocumentContent(GitFileContentProvider.createUri("file", "__index__"))).toBe("");
  });

  it("refreshes only open documents whose revisions can change", () => {
    fired.mockClear();
    const index = GitFileContentProvider.createUri("f", "__index__", "/repo");
    const head = GitFileContentProvider.createUri("f", "HEAD", "/repo");
    documents.splice(0, documents.length, ...[
      index, head,
      GitFileContentProvider.createUri("f", "a".repeat(40), "/repo"),
      GitFileContentProvider.createUri("f", "__empty__", "/repo"),
      { scheme: "file", path: "f" },
    ].map((uri) => ({ uri })));
    const provider = new GitFileContentProvider({} as any);
    provider.refresh();
    expect(fired.mock.calls).toEqual([[index], [head]]);
    documents.length = 0;
    fired.mockClear();
    provider.refresh();
    expect(fired).not.toHaveBeenCalled();
  });

});
