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
  MarkdownString: class {},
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
