import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  commands: new Map<string, (...args: any[]) => any>(),
  watchers: [] as Array<{ callback: (event: string, file: string) => void; close: ReturnType<typeof vi.fn> }>,
  refreshLog: vi.fn(),
  refreshCommit: vi.fn(),
  refreshContent: vi.fn(),
  showFileHistory: vi.fn(),
  initRepo: vi.fn().mockResolvedValue(undefined),
  getCommitMessageTemplate: vi.fn().mockResolvedValue(""),
  commit: vi.fn(),
  push: vi.fn().mockResolvedValue(undefined),
  openPushDialog: vi.fn().mockResolvedValue(undefined),
  isGitRepo: vi.fn().mockResolvedValue(false),
}));

vi.mock("fs", () => ({
  existsSync: (file: string) => file === "/repo/.git",
  statSync: () => ({ isDirectory: () => true }),
  watch: (_path: string, _options: unknown, callback: (event: string, file: string) => void) => {
    const watcher = { callback, close: vi.fn() };
    mocks.watchers.push(watcher);
    return watcher;
  },
}));
vi.mock("../git/GitService", () => ({
  GitService: class {
    constructor(readonly workspaceRoot: string) {}
    initRepo = mocks.initRepo;
    getCommitMessageTemplate = mocks.getCommitMessageTemplate;
    commit = mocks.commit;
    push = mocks.push;
    isGitRepo = mocks.isGitRepo;
  },
}));
vi.mock("../providers/GitLogPanelProvider", () => ({
  GitLogPanelProvider: class {
    static viewType = "log";
    refresh = mocks.refreshLog;
    showFileHistory = mocks.showFileHistory;
    openPushDialog = mocks.openPushDialog;
  },
}));
vi.mock("../providers/CommitPanelProvider", () => ({
  CommitPanelProvider: class {
    static viewType = "commit";
    refresh = mocks.refreshCommit;
    setPushDialogOpener() {}
    setMergeHandlers() {}
  },
}));
vi.mock("../providers/BlameDecorationProvider", () => ({
  BlameDecorationProvider: class { dispose() {} refresh() {} },
}));
vi.mock("../providers/GitFileContentProvider", () => ({
  GitFileContentProvider: class {
    static scheme = "intellij-git";
    refresh = mocks.refreshContent;
    dispose() {}
  },
}));

vi.mock("vscode", () => {
  const disposable = () => ({ dispose: vi.fn() });
  return {
    workspace: {
      workspaceFolders: [{ uri: { fsPath: "/repo" } }],
      getWorkspaceFolder: (uri: any) => uri.fsPath?.startsWith("/repo/") ? { uri: { fsPath: "/repo" } } : undefined,
      registerTextDocumentContentProvider: disposable,
      onDidCloseTextDocument: disposable,
      onDidChangeWorkspaceFolders: disposable,
      getConfiguration: () => ({ get: () => false }),
      createFileSystemWatcher: () => ({ ...disposable(), onDidChange() {}, onDidCreate() {}, onDidDelete() {} }),
    },
    window: {
      registerWebviewViewProvider: disposable,
      onDidChangeActiveTextEditor: disposable,
      showInformationMessage: vi.fn(),
      showErrorMessage: vi.fn(),
      showInputBox: vi.fn().mockResolvedValue("message"),
      showOpenDialog: vi.fn().mockResolvedValue([{ fsPath: "/repo", scheme: "file" }]),
      withProgress: async (_options: unknown, operation: () => unknown) => operation(),
      createStatusBarItem: () => ({ show: vi.fn(), hide: vi.fn(), dispose: vi.fn() }),
    },
    StatusBarAlignment: { Left: 1, Right: 2 },
    Uri: { file: (fsPath: string) => ({ fsPath, scheme: "file", toString: () => `file://${fsPath}` }) },
    commands: {
      executeCommand: vi.fn(),
      registerCommand: (name: string, handler: (...args: any[]) => any) => {
        mocks.commands.set(name, handler);
        return disposable();
      },
    },
    ProgressLocation: { Notification: 15 },
  };
});

describe("extension lifecycle and command completion", () => {
  let subscriptions: Array<{ dispose(): void }>;
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.watchers.length = 0;
    mocks.commands.clear();
    subscriptions = [];
    const { activate } = await import("../extension");
    activate({ subscriptions } as any);
  });
  afterEach(() => {
    subscriptions.forEach((item) => item.dispose());
    vi.useRealTimers();
  });

  it("external index changes refresh status without reloading the log", async () => {
    // git status rewrites the index after worktree edits; reloading the whole
    // log for that would run on every save.
    mocks.watchers[0].callback("change", "index");
    await vi.advanceTimersByTimeAsync(500);
    expect(mocks.refreshLog).not.toHaveBeenCalled();
    expect(mocks.refreshCommit).toHaveBeenCalledTimes(1);
    expect(mocks.refreshContent).toHaveBeenCalledTimes(1);
  });

  it("disposal cancels delayed refresh callbacks", async () => {
    mocks.watchers[0].callback("change", "HEAD");
    subscriptions.forEach((item) => item.dispose());
    subscriptions = [];
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.refreshLog).not.toHaveBeenCalled();
    expect(mocks.refreshCommit).not.toHaveBeenCalled();
    expect(mocks.refreshContent).not.toHaveBeenCalled();
    expect(mocks.watchers[0].close).toHaveBeenCalledTimes(1);
  });

  it("workspace removal during an event refresh does not leak a rejected promise", async () => {
    mocks.refreshLog.mockRejectedValueOnce(new Error("workspace removed"));
    mocks.refreshCommit.mockRejectedValueOnce(new Error("workspace removed"));
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      mocks.watchers[0].callback("change", "HEAD");
      await vi.advanceTimersByTimeAsync(300);
      expect(warning).toHaveBeenCalledTimes(2);
    } finally {
      warning.mockRestore();
    }
  });

  it("repository initialization reinstalls Git directory watchers", async () => {
    await mocks.commands.get("intellijGit.initRepository")!();
    // GitInit: the chosen directory, no success notification.
    expect(mocks.initRepo).toHaveBeenCalledWith("/repo");
    expect(mocks.watchers).toHaveLength(2);
    expect(mocks.watchers[0].close).toHaveBeenCalledOnce();
    const vscode = await import("vscode");
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
  });

  it("editor context menu file history accepts a Uri argument", async () => {
    await mocks.commands.get("intellijGit.showFileHistory")!({ scheme: "file", fsPath: "/repo/src/file.ts" });
    expect(mocks.showFileHistory).toHaveBeenCalledWith("src/file.ts", expect.objectContaining({ workspaceRoot: "/repo" }));
  });

  it("commit-and-push command promise waits for the actual operation", async () => {
    let release!: (hash: string) => void;
    mocks.commit.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const pending = mocks.commands.get("intellijGit.commitAndPush")!();
    expect(pending).toBeInstanceOf(Promise);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.openPushDialog).not.toHaveBeenCalled();
    release("abc123");
    await pending;
    // Like IntelliJ, "Commit and Push…" ends in the Push dialog.
    expect(mocks.openPushDialog).toHaveBeenCalledOnce();
    expect(mocks.push).not.toHaveBeenCalled();
  });
});

describe("Project View Git menu", () => {
  it("file history ignores the selected-resources array the explorer passes as second argument", async () => {
    mocks.commands.clear();
    const { activate } = await import("../extension");
    const subscriptions: Array<{ dispose(): void }> = [];
    activate({ subscriptions } as any);
    const uri = { scheme: "file", fsPath: "/repo/src/file.ts" };
    await mocks.commands.get("intellijGit.showFileHistory")!(uri, [uri]);
    expect(mocks.showFileHistory).toHaveBeenCalledWith("src/file.ts", expect.objectContaining({ workspaceRoot: "/repo" }));
    subscriptions.forEach((item) => item.dispose());
  });
});
