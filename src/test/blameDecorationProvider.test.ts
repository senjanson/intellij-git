import { beforeEach, describe, expect, it, vi } from "vitest";

const decorationType = { dispose: vi.fn() };
const onDidChangeActiveTextEditor = vi.fn(() => ({ dispose() {} }));
const onDidChangeTextDocument = vi.fn(() => ({ dispose() {} }));
const onDidSaveTextDocument = vi.fn(() => ({ dispose() {} }));
let activeEditor: any;

vi.mock("vscode", () => ({
  window: {
    createTextEditorDecorationType: vi.fn(() => decorationType),
    get activeTextEditor() {
      return activeEditor;
    },
    get visibleTextEditors() {
      return activeEditor ? [activeEditor] : [];
    },
    onDidChangeActiveTextEditor,
  },
  workspace: {
    onDidChangeTextDocument,
    onDidSaveTextDocument,
  },
  ThemeColor: class {
    constructor(readonly id: string) {}
  },
  DecorationRangeBehavior: { ClosedOpen: 1 },
  Range: class {},
  MarkdownString: class {
    value = "";
    appendMarkdown(value: string) { this.value += value; }
  },
}));

function deferredPromise<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("BlameDecorationProvider", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    activeEditor = undefined;
  });

  it("关闭 Blame 后丢弃仍在加载的旧请求", async () => {
    const pending = deferredPromise<any[]>();
    const getBlame = vi.fn().mockReturnValue(pending.promise);
    const setDecorations = vi.fn();
    activeEditor = {
      document: {
        uri: { scheme: "file", fsPath: "/repo/file.ts" },
        version: 1,
        lineCount: 1,
      },
      setDecorations,
    };
    const manager = {
      getGitService: vi.fn().mockReturnValue({ getBlame }),
    } as any;
    const { BlameDecorationProvider } = await import(
      "../providers/BlameDecorationProvider"
    );
    const provider = new BlameDecorationProvider(manager);

    provider.enable();
    provider.disable();
    pending.resolve([
      {
        lineNumber: 1,
        isUncommitted: false,
        authorTimestamp: 1,
        authorName: "Old",
        summary: "stale",
      },
    ]);
    await Promise.resolve();
    await Promise.resolve();

    expect(setDecorations).toHaveBeenCalledTimes(1);
    expect(setDecorations).toHaveBeenCalledWith(decorationType, []);
  });
});

it("does not run disk blame for unsaved edits, and enabling twice does not duplicate listeners", async () => {
  vi.clearAllMocks();
  const getBlame = vi.fn();
  activeEditor = {
    document: { uri: { scheme: "file", fsPath: "/repo/file.ts" }, version: 2, isDirty: true, lineCount: 2 },
    setDecorations: vi.fn(),
  };
  const { BlameDecorationProvider } = await import("../providers/BlameDecorationProvider");
  const provider = new BlameDecorationProvider({ getGitService: () => ({ getBlame }) } as any);
  provider.enable();
  provider.enable();
  expect(getBlame).not.toHaveBeenCalled();
  expect(activeEditor.setDecorations).toHaveBeenCalledWith(decorationType, []);
  expect(onDidChangeActiveTextEditor).toHaveBeenCalledTimes(1);
  provider.dispose();
});

it("hover links use command argument arrays, stay in their repository, and restrict command trust", async () => {
  const { BlameDecorationProvider } = await import("../providers/BlameDecorationProvider");
  const provider = new BlameDecorationProvider({ getGitService: () => ({ workspaceRoot: "/repo-a" }) } as any);
  const hover = (provider as any)._buildHoverMessage({ hash: "abc", shortHash: "abc", authorName: "Author", summary: "\\[command](command:evil)", authorTimestamp: 1 }, { scheme: "file", fsPath: "/repo-a/file" });
  expect(hover.isTrusted).toEqual({ enabledCommands: ["intellijGit.openCommitInLog"] });
  const args = hover.value.match(/openCommitInLog\?([^)]*)/)[1];
  expect(JSON.parse(decodeURIComponent(args))).toEqual([{ hash: "abc", workspaceRoot: "/repo-a" }]);
});

it("repository refresh invalidates cached blame without re-enabling annotations", async () => {
  vi.clearAllMocks();
  const getBlame = vi.fn().mockResolvedValue([]);
  activeEditor = {
    document: { uri: { scheme: "file", fsPath: "/repo/file.ts" }, version: 1, isDirty: false, lineCount: 1 },
    setDecorations: vi.fn(),
  };
  const { BlameDecorationProvider } = await import("../providers/BlameDecorationProvider");
  const provider = new BlameDecorationProvider({ getGitService: () => ({ getBlame }) } as any);
  provider.enable();
  await Promise.resolve();
  await Promise.resolve();
  expect(getBlame).toHaveBeenCalledTimes(1);
  provider.refresh();
  await Promise.resolve();
  expect(getBlame).toHaveBeenCalledTimes(2);
  expect(provider.enabled).toBe(true);
  provider.disable();
  provider.refresh();
  expect(getBlame).toHaveBeenCalledTimes(2);
});
