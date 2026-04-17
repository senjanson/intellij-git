import { describe, it, expect, vi, beforeEach } from "vitest";

const showErrorMessage = vi.fn();
const showInformationMessage = vi.fn();
const showWarningMessage = vi.fn();
const executeCommand = vi.fn();

const mockShelfEntries: any[] = [];
const mockChangelists = [
  { id: "default", name: "Changes", isDefault: true, files: [] },
];

vi.mock("vscode", () => ({
  window: {
    showErrorMessage,
    showInformationMessage,
    showWarningMessage,
  },
  commands: {
    executeCommand,
  },
  Uri: {
    joinPath: (...parts: Array<{ fsPath?: string } | string>) => ({
      fsPath: parts
        .map((part) => (typeof part === "string" ? part : (part.fsPath ?? "")))
        .join("/"),
    }),
  },
}));

vi.mock("../git/ShelfManager", () => ({
  ShelfManager: class {
    getEntries() {
      return mockShelfEntries;
    }
    async shelveFiles() {}
    async unshelve() {}
    deleteEntry() {}
    renameEntry() {}
  },
}));

vi.mock("../git/ChangelistManager", () => ({
  ChangelistManager: class {
    getAll() {
      return mockChangelists;
    }
    pruneFiles() {}
    assignUntracked() {}
    create() {
      return mockChangelists[0];
    }
    remove() {
      return true;
    }
    rename() {
      return true;
    }
    moveFile() {
      return true;
    }
    setDefault() {
      return true;
    }
  },
}));

function createGitService() {
  return {
    workspaceRoot: "/repo",
    getStatus: vi.fn().mockResolvedValue({
      staged: [{ path: "staged.ts", status: "modified", staged: true }],
      unstaged: [{ path: "unstaged.ts", status: "modified", staged: false }],
    }),
    getOperationState: vi.fn().mockReturnValue({ type: "none" }),
    stashList: vi.fn().mockResolvedValue([]),
    stageFile: vi.fn().mockResolvedValue(undefined),
    unstageFile: vi.fn().mockResolvedValue(undefined),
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

function deferredPromise<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("CommitPanelProvider", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockShelfEntries.length = 0;
    mockChangelists[0].files = [];
  });

  it("webview-ready 会推送状态和 changelist 数据", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const gitService = createGitService();
    const webview = createWebviewView();
    const provider = new CommitPanelProvider(
      { fsPath: "/extension" } as any,
      gitService,
    );

    provider.resolveWebviewView(webview.view, {} as any, {} as any);
    await webview.dispatch({ type: "webview-ready" });

    expect(gitService.getStatus).toHaveBeenCalled();
    expect(webview.postMessage).toHaveBeenCalledWith({
      type: "staged-files-updated",
      staged: [{ path: "staged.ts", status: "modified", staged: true }],
      unstaged: [{ path: "unstaged.ts", status: "modified", staged: false }],
    });
    expect(webview.postMessage).toHaveBeenCalledWith({
      type: "changelists-loaded",
      changelists: mockChangelists,
    });
  });

  it("stage-file 与 unstage-file 会通过队列串行执行", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const gitService = createGitService();
    const firstStage = deferredPromise<void>();
    gitService.stageFile.mockReturnValue(firstStage.promise);

    const provider = new CommitPanelProvider(
      { fsPath: "/extension" } as any,
      gitService,
    );

    const stagePromise = (provider as any)._handleMessage({
      type: "stage-file",
      path: "a.ts",
    });
    const unstagePromise = (provider as any)._handleMessage({
      type: "unstage-file",
      path: "a.ts",
    });

    await Promise.resolve();
    expect(gitService.stageFile).toHaveBeenCalledWith("a.ts");
    expect(gitService.unstageFile).not.toHaveBeenCalled();

    firstStage.resolve();
    await stagePromise;
    await unstagePromise;

    expect(gitService.unstageFile).toHaveBeenCalledWith("a.ts");
  });
});
