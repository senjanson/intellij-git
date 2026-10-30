import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  commands: new Map<string, (...args: any[]) => any>(),
  watchers: [] as Array<{ callback: (event: string, file: string) => void; close: ReturnType<typeof vi.fn> }>,
  workingTreeEvents: [] as Array<(uri: { path: string }) => void>,
  statusListeners: [] as Array<(status: unknown) => void>,
  documentChanges: [] as Array<(event: { document: unknown }) => void>,
  documentSaves: [] as Array<(document: unknown) => void>,
  documentCloses: [] as Array<(document: unknown) => void>,
  documents: [] as Array<{ uri: { scheme: string; fsPath: string; toString(): string }; isDirty: boolean }>,
  saveAll: vi.fn().mockResolvedValue(true),
  git: vi.fn().mockResolvedValue(""),
  getStatus: vi.fn().mockResolvedValue({ staged: [], unstaged: [] }),
  refreshLog: vi.fn(),
  refreshCommit: vi.fn(),
  refreshContent: vi.fn(),
  showFileHistory: vi.fn(),
  showDirectoryHistory: vi.fn(),
  initRepo: vi.fn().mockResolvedValue(undefined),
  getCommitMessageTemplate: vi.fn().mockResolvedValue(""),
  commit: vi.fn(),
  push: vi.fn().mockResolvedValue(undefined),
  openPushDialog: vi.fn().mockResolvedValue(undefined),
  isGitRepo: vi.fn().mockResolvedValue(false),
  runCommitAndPush: vi.fn().mockResolvedValue(false),
  setBadgeHolder: vi.fn(),
  treeViews: new Map<string, unknown>(),
}));

vi.mock("fs", () => ({
  existsSync: (file: string) => file === "/repo/.git",
  // Source files are files, everything else (repository and .git folders) a directory.
  statSync: (file: string) => ({ isDirectory: () => !String(file).endsWith(".ts") }),
  // No symbolic links: every path is its own real path.
  realpathSync: Object.assign((file: string) => file, { native: (file: string) => file }),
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
    git = mocks.git;
    getStatus = mocks.getStatus;
  },
}));
vi.mock("../providers/GitLogPanelProvider", () => ({
  GitLogPanelProvider: class {
    static viewType = "log";
    refresh = mocks.refreshLog;
    showFileHistory = mocks.showFileHistory;
    showDirectoryHistory = mocks.showDirectoryHistory;
    openPushDialog = mocks.openPushDialog;
    // GitPushAfterCommitDialog.showOrPush with the default settings: show the dialog.
    pushWithoutDialog = vi.fn().mockResolvedValue(false);
    setCommitMessageSetter() {}
    setProject() {}
  },
}));
vi.mock("../providers/CommitPanelProvider", () => ({
  CommitPanelProvider: class {
    static viewType = "commit";
    refresh = mocks.refreshCommit;
    setPushDialogOpener() {}
    setProject() {}
    setMergeHandlers() {}
    setBadgeHolder = mocks.setBadgeHolder;
    runCommitAndPush = mocks.runCommitAndPush;
    onDidLoadStatus(listener: (status: unknown) => void) {
      mocks.statusListeners.push(listener);
      return { dispose() {} };
    }
    watchDocuments() { return { dispose() {} }; }
  },
}));
vi.mock("../providers/VcsEditorIntegration", () => ({
  gitRepositoryRoots: () => ["/repo"],
  registerVcsEditorIntegration: vi.fn(),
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
      get textDocuments() { return mocks.documents; },
      saveAll: mocks.saveAll,
      onDidChangeTextDocument: (handler: (event: { document: unknown }) => void) => { mocks.documentChanges.push(handler); return disposable(); },
      onDidSaveTextDocument: (handler: (document: unknown) => void) => { mocks.documentSaves.push(handler); return disposable(); },
      onDidCloseTextDocument: (handler: (document: unknown) => void) => { mocks.documentCloses.push(handler); return disposable(); },
      onDidChangeWorkspaceFolders: disposable,
      getConfiguration: () => ({ get: () => false }),
      createFileSystemWatcher: () => {
        const listen = (handler: (uri: { path: string }) => void) => { mocks.workingTreeEvents.push(handler); };
        return { ...disposable(), onDidChange: listen, onDidCreate: listen, onDidDelete: listen };
      },
    },
    window: {
      registerWebviewViewProvider: disposable,
      createTreeView: (id: string) => {
        const view = { dispose: vi.fn(), selection: [] };
        mocks.treeViews.set(id, view);
        return view;
      },
      onDidChangeActiveTextEditor: disposable,
      showInformationMessage: vi.fn(),
      showErrorMessage: vi.fn(),
      showInputBox: vi.fn().mockResolvedValue("message"),
      showOpenDialog: vi.fn().mockResolvedValue([{ fsPath: "/repo", scheme: "file" }]),
      withProgress: async (_options: unknown, operation: () => unknown) => operation(),
      createStatusBarItem: () => ({ show: vi.fn(), hide: vi.fn(), dispose: vi.fn() }),
    },
    StatusBarAlignment: { Left: 1, Right: 2 },
    languages: { registerCodeLensProvider: disposable },
    EventEmitter: class { event = vi.fn(); fire = vi.fn(); dispose() {} },
    Uri: { file: (fsPath: string) => ({ fsPath, scheme: "file", toString: () => `file://${fsPath}` }) },
    commands: {
      executeCommand: vi.fn(),
      registerCommand: (name: string, handler: (...args: any[]) => any) => {
        mocks.commands.set(name, handler);
        return disposable();
      },
    },
    ProgressLocation: { Notification: 15 },
    ExtensionMode: { Production: 1, Development: 2, Test: 3 },
  };
});

describe("extension lifecycle and command completion", () => {
  let subscriptions: Array<{ dispose(): void }>;
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.watchers.length = 0;
    mocks.workingTreeEvents.length = 0;
    mocks.statusListeners.length = 0;
    mocks.documentChanges.length = 0;
    mocks.documentSaves.length = 0;
    mocks.documentCloses.length = 0;
    mocks.documents.length = 0;
    mocks.commands.clear();
    subscriptions = [];
    const { activate } = await import("../extension");
    activate({ subscriptions } as any);
    // Activation loads the status once (the change markers and file colors need it).
    mocks.refreshCommit.mockClear();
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

  it("Git's own files in the working tree do not refresh the status, other files do", async () => {
    // Each refresh's `git status` creates .git/index.lock; reacting to it
    // refreshed the status in an endless loop.
    for (const fire of mocks.workingTreeEvents) fire({ path: "/repo/.git/index.lock" });
    for (const fire of mocks.workingTreeEvents) fire({ path: "/repo/sub/.git/HEAD" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.refreshCommit).not.toHaveBeenCalled();
    mocks.workingTreeEvents[0]({ path: "/repo/src/a.git.ts" });
    await vi.advanceTimersByTimeAsync(500);
    expect(mocks.refreshCommit).toHaveBeenCalledTimes(1);
  });

  it("a document that gets or loses unsaved changes refreshes the status, typing more does not", async () => {
    // FileStatusManagerImpl → VcsDirtyScopeManager.fileDirty: the Commit view lists unsaved changes.
    const document = { uri: { scheme: "file", toString: () => "file:///repo/a.ts" }, isDirty: true };
    const fire = <T>(handlers: Array<(value: T) => void>, value: T) => handlers.forEach((handler) => handler(value));
    fire(mocks.documentChanges, { document });
    await vi.advanceTimersByTimeAsync(500);
    fire(mocks.documentChanges, { document });
    await vi.advanceTimersByTimeAsync(500);
    expect(mocks.refreshCommit).toHaveBeenCalledTimes(1);
    document.isDirty = false;
    fire(mocks.documentSaves, document);
    await vi.advanceTimersByTimeAsync(500);
    expect(mocks.refreshCommit).toHaveBeenCalledTimes(2);
    document.isDirty = true;
    fire(mocks.documentChanges, { document });
    await vi.advanceTimersByTimeAsync(500);
    // Closed with Don't Save: the file is as saved again.
    fire(mocks.documentCloses, document);
    await vi.advanceTimersByTimeAsync(500);
    expect(mocks.refreshCommit).toHaveBeenCalledTimes(4);
    fire(mocks.documentChanges, { document: { uri: { scheme: "untitled", toString: () => "untitled:1" }, isDirty: true } });
    await vi.advanceTimersByTimeAsync(500);
    expect(mocks.refreshCommit).toHaveBeenCalledTimes(4);
  });

  it("Stage All Tracked saves the documents before staging (GitStageTrackedAction → performStageOperation)", async () => {
    mocks.documents.push({ uri: { scheme: "file", fsPath: "/repo/a.ts", toString: () => "file:///repo/a.ts" }, isDirty: true });
    await mocks.commands.get("intellijGit.stageAllTracked")!();
    expect(mocks.git).toHaveBeenCalledWith(["add", "-u"]);
    expect(mocks.saveAll).toHaveBeenCalledTimes(1);
    expect(mocks.saveAll.mock.invocationCallOrder[0]).toBeLessThan(mocks.git.mock.invocationCallOrder[0]);
  });

  it("Shelve Changes saves the documents before it lists the changes (ShelveChangesAction)", async () => {
    mocks.documents.push({ uri: { scheme: "file", fsPath: "/repo/a.ts", toString: () => "file:///repo/a.ts" }, isDirty: true });
    await mocks.commands.get("intellijGit.shelveChanges")!();
    expect(mocks.getStatus).toHaveBeenCalled();
    expect(mocks.saveAll).toHaveBeenCalledTimes(1);
    expect(mocks.saveAll.mock.invocationCallOrder[0]).toBeLessThan(mocks.getStatus.mock.invocationCallOrder[0]);
  });

  it("the Commit view's badge is held by its container's hidden view until the webview is shown", () => {
    // A webview view has no badge before it is resolved; package.json contributes intellijGit.commitBadge.
    expect(mocks.treeViews.has("intellijGit.commitBadge")).toBe(true);
    expect(mocks.setBadgeHolder).toHaveBeenCalledWith(mocks.treeViews.get("intellijGit.commitBadge"));
  });

  it("every status load decides again which nested repositories are roots", async () => {
    // Whatever changes what a repository ignores (ignore files, info/exclude, config, the index)
    // brings a status load; the global rules outside the workspace are GitServiceManager's.
    const { GitServiceManager } = await import("../git/GitServiceManager");
    const reevaluate = vi.spyOn(GitServiceManager.prototype, "reevaluateRepositoryRoots").mockResolvedValue(undefined);
    try {
      expect(mocks.statusListeners.length).toBeGreaterThan(0);
      for (const listener of mocks.statusListeners) listener({ root: "/repo", staged: [], unstaged: [] });
      expect(reevaluate).toHaveBeenCalled();
    } finally {
      reevaluate.mockRestore();
    }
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

  it("Show History of a folder opens a Log tab filtered to it (E-02, VcsLogDirectoryHistoryProvider)", async () => {
    mocks.showFileHistory.mockClear();
    await mocks.commands.get("intellijGit.showFileHistory")!({ scheme: "file", fsPath: "/repo/src" });
    expect(mocks.showDirectoryHistory).toHaveBeenCalledWith("src", expect.objectContaining({ workspaceRoot: "/repo" }));
    expect(mocks.showFileHistory).not.toHaveBeenCalled();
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

  it("commit-and-push runs the Commit view's Commit and Push… with its message (Git.Commit.And.Push.Executor)", async () => {
    mocks.runCommitAndPush.mockResolvedValueOnce(true);
    const vscode = await import("vscode");
    await mocks.commands.get("intellijGit.commitAndPush")!();
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith("intellijGit.commitPanel.focus");
    expect(mocks.runCommitAndPush).toHaveBeenCalledOnce();
    expect(vscode.window.showInputBox).not.toHaveBeenCalled();
    expect(mocks.commit).not.toHaveBeenCalled();
  });
});

describe("Project View Git menu", () => {
  it("file history ignores the selected-resources array the explorer passes as second argument", async () => {
    mocks.commands.clear();
    const { activate } = await import("../extension");
    const subscriptions: Array<{ dispose(): void }> = [];
    activate({ subscriptions } as any);
    // Activation loads the status once (the change markers and file colors need it).
    mocks.refreshCommit.mockClear();
    const uri = { scheme: "file", fsPath: "/repo/src/file.ts" };
    await mocks.commands.get("intellijGit.showFileHistory")!(uri, [uri]);
    expect(mocks.showFileHistory).toHaveBeenCalledWith("src/file.ts", expect.objectContaining({ workspaceRoot: "/repo" }));
    subscriptions.forEach((item) => item.dispose());
  });
});
