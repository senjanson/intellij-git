import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// D21b #5 (review A1): what an action asks the user before it changes anything is asked without
// the repository's lock — IntelliJ asks on the EDT before it starts the operation's task
// (GitDropLogAction.actionPerformedAfterChecks: checks, askForConfirmation, then the operation;
// GitAbortOperationAction.confirmAbort before GitFreezingProcess; the stash dialogs' confirmations;
// GitCRLFCheckinHandler before the commit). An operation of another view runs meanwhile; the action
// takes the lock again, in its turn, once answered. What IntelliJ asks in the middle of an
// operation (GitCheckoutOperation's smart checkout, inside workingTreeChangeStarted) is asked
// holding it. Only APIs the R21snap baseline has too.

const ui = vi.hoisted(() => ({
  /** The pending question: what holds the repository while it is open, and how to answer it. */
  asked: [] as Array<{ what: string; holder: string | undefined; answer: (value: unknown) => void }>,
  holderOf: (() => undefined) as () => string | undefined,
  waits: [] as Array<{ label: string; holder: string }>,
}));

const ask = (what: string) => (..._args: unknown[]) => new Promise((resolve) => {
  ui.asked.push({ what, holder: ui.holderOf(), answer: resolve });
});

vi.mock("vscode", () => ({
  window: {
    showErrorMessage: vi.fn(async () => undefined),
    showInformationMessage: vi.fn(async () => undefined),
    showWarningMessage: vi.fn((...args: unknown[]) => ask("warning")(...args)),
    showQuickPick: vi.fn((...args: unknown[]) => ask("quick pick")(...args)),
    showInputBox: vi.fn((...args: unknown[]) => ask("input box")(...args)),
    withProgress: vi.fn(async (_options: unknown, task: (progress: unknown) => unknown) => task({ report() {} })),
    showTextDocument: vi.fn(),
    activeTextEditor: undefined,
    tabGroups: { all: [], onDidChangeTabs: () => ({ dispose() {} }) },
  },
  commands: { executeCommand: vi.fn(async () => undefined) },
  workspace: {
    getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback, update: vi.fn(async () => undefined) }),
    textDocuments: [],
    saveAll: async () => true,
  },
  env: { clipboard: { writeText: vi.fn(), readText: vi.fn() } },
  ConfigurationTarget: { Global: 1 },
  ProgressLocation: { Notification: 15, Window: 10 },
  ViewColumn: { Beside: -2 },
  Uri: {
    file: (fsPath: string) => ({ scheme: "file", fsPath, path: fsPath, toString: () => fsPath }),
    joinPath: (...parts: Array<{ fsPath?: string } | string>) => ({
      fsPath: parts.map((part) => (typeof part === "string" ? part : (part.fsPath ?? ""))).join("/"),
    }),
  },
}));

const ROOT = "/repo";

function createGitService() {
  return {
    workspaceRoot: ROOT,
    getLog: vi.fn().mockResolvedValue({ commits: [], hasMore: false }),
    getBranches: vi.fn().mockResolvedValue({ branches: [], tags: [], current: "main" }),
    stashList: vi.fn().mockResolvedValue([]),
    submoduleList: vi.fn().mockResolvedValue([]),
    worktreeList: vi.fn().mockResolvedValue([]),
    getCurrentBranchSync: vi.fn().mockResolvedValue({ branch: "main", ahead: 0, behind: 0, upstream: "origin/main" }),
    getOperationState: vi.fn().mockReturnValue({ type: "none" }),
    getRemoteUrls: vi.fn().mockResolvedValue([]),
    getRemotes: vi.fn().mockResolvedValue(["origin"]),
    getCurrentBranch: vi.fn().mockResolvedValue("main"),
    checkHeadLinearHistory: vi.fn().mockResolvedValue(undefined),
    findProtectedRemoteBranchContaining: vi.fn().mockResolvedValue(undefined),
    git: vi.fn(async (args: string[]) => (args[0] === "rev-parse" ? "head1\n" : "")),
    gitAllowNonZero: vi.fn(async () => ""),
    runWithPreservedLocalChanges: vi.fn(async (_title: string, operation: () => Promise<unknown>) => ({ result: await operation(), localChanges: "none" })),
    getInteractiveRebaseEntries: vi.fn(async () => ({ onto: "base", entries: [{ hash: "abc", subject: "s" }, { hash: "def", subject: "t" }] })),
    executeInteractiveRebase: vi.fn(async () => undefined),
    dropCommit: vi.fn(async () => undefined),
    stashDrop: vi.fn(async () => undefined),
    stashClear: vi.fn(async () => undefined),
    cherryPickAbort: vi.fn(async () => undefined),
    rebaseAbort: vi.fn(async () => undefined),
    mergeAbort: vi.fn(async () => undefined),
    revertAbort: vi.fn(async () => undefined),
    getMergedBranches: vi.fn(async () => ["merged"]),
    deleteMultipleBranches: vi.fn(async () => undefined),
    worktreeRemove: vi.fn(async () => undefined),
    applyPatchFromFile: vi.fn(async (_file: string, check?: boolean) => {
      if (check) throw new Error("patch does not apply");
    }),
    getLocalBranchNames: vi.fn(async () => ["feature"]),
    checkoutBranch: vi.fn(async () => undefined),
    checkoutRemoteBranch: vi.fn(async () => undefined),
    deleteBranch: vi.fn(async () => undefined),
    checkoutAndRebase: vi.fn(async () => undefined),
    isRebaseInProgress: vi.fn(async () => false),
    getConflictFiles: vi.fn(async () => []),
  } as any;
}

function createWebviewView() {
  const postMessage = vi.fn();
  let onMessage: ((msg: any) => void | Promise<void>) | undefined;
  return {
    view: {
      onDidDispose: () => ({ dispose() {} }),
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
    dispatch: (msg: any) => onMessage!(msg),
  };
}

async function createLog(service = createGitService()) {
  const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
  const webview = createWebviewView();
  const provider = new GitLogPanelProvider({ fsPath: "/extension" } as any, service) as any;
  provider.resolveWebviewView(webview.view, {} as any, {} as any);
  await webview.dispatch({ type: "webview-ready" });
  return { provider, webview, service };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

beforeAll(async () => {
  const lock = await import("../git/repositoryLock");
  ui.holderOf = () => lock.repositoryLockHolder(ROOT);
});

beforeEach(() => {
  ui.asked = [];
  ui.waits = [];
});

describe("D21b #5: the Log asks before its operation, without the repository's lock", () => {
  it("A1: Drop Commits — while the confirmation is open nothing holds the repository; a commit of the Commit view runs; then the drop runs holding it", async () => {
    const { withRepositoryLock, repositoryLockHolder } = await import("../git/repositoryLock");
    const { webview, service } = await createLog();
    let holderAtRebase: string | undefined;
    service.executeInteractiveRebase.mockImplementation(async () => {
      holderAtRebase = repositoryLockHolder(ROOT);
    });
    const drop = webview.dispatch({ type: "drop-commits", hashes: ["abc"] });
    await vi.waitFor(() => expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "drop-confirm-dialog" })));
    const holderWhileAsking = repositoryLockHolder(ROOT);
    let committed = false;
    const commit = withRepositoryLock(ROOT, "Commit changes", async () => {
      committed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const committedWhileAsking = committed;
    await webview.dispatch({ type: "drop-confirm-answer", ok: true, dontAskAgain: false });
    await drop;
    await commit;
    expect({ holderWhileAsking, committedWhileAsking }).toEqual({ holderWhileAsking: undefined, committedWhileAsking: true });
    expect(service.executeInteractiveRebase).toHaveBeenCalledTimes(1);
    expect(holderAtRebase).toBe("Git rebase");
  });

  it("answered while another operation holds the repository: the drop waits for it, and says what it waits for", async () => {
    const lock = await import("../git/repositoryLock");
    lock.setRepositoryLockWaitReporter((wait) => ui.waits.push({ label: wait.label, holder: wait.holder }));
    try {
      const { webview, service } = await createLog();
      const drop = webview.dispatch({ type: "drop-commits", hashes: ["abc"] });
      await vi.waitFor(() => expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "drop-confirm-dialog" })));
      let release!: () => void;
      const commit = lock.withRepositoryLock(ROOT, "Commit changes", () => new Promise<void>((resolve) => (release = resolve)));
      await webview.dispatch({ type: "drop-confirm-answer", ok: true, dontAskAgain: false });
      await settle();
      const rebasedEarly = service.executeInteractiveRebase.mock.calls.length > 0;
      const waits = [...ui.waits];
      release();
      await commit;
      await drop;
      expect(rebasedEarly).toBe(false);
      // Not "waiting for Git rebase" while the question was open: the drop waits for the commit now.
      expect(waits).toEqual([{ label: "Git rebase", holder: "Commit changes" }]);
      expect(service.executeInteractiveRebase).toHaveBeenCalledTimes(1);
    } finally {
      lock.setRepositoryLockWaitReporter(undefined);
    }
  });

  it("HEAD moved while the question was open: the drop's checks run again on what is there now", async () => {
    const { webview, service } = await createLog();
    let head = "head1";
    service.git.mockImplementation(async (args: string[]) => (args[0] === "rev-parse" ? `${head}\n` : ""));
    const drop = webview.dispatch({ type: "drop-commits", hashes: ["abc"] });
    await vi.waitFor(() => expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "drop-confirm-dialog" })));
    expect(service.checkHeadLinearHistory).toHaveBeenCalledTimes(1);
    head = "head2"; // a commit meanwhile
    service.checkHeadLinearHistory.mockResolvedValue("The selected commits are not in the current branch any more");
    await webview.dispatch({ type: "drop-confirm-answer", ok: true, dontAskAgain: false });
    await drop;
    expect(service.checkHeadLinearHistory).toHaveBeenCalledTimes(2);
    expect(service.executeInteractiveRebase).not.toHaveBeenCalled();
  });

  /** Log actions that ask first: [message, what is asked, setup]. */
  const askingFirst: Array<[string, any, string, (service: any) => void]> = [
    ["drop-commit", { type: "drop-commit", hash: "abc" }, "drop dialog", () => undefined],
    ["stash-drop", { type: "stash-drop", index: 0, hash: "s1" }, "warning", () => undefined],
    ["stash-clear", { type: "stash-clear" }, "warning", () => undefined],
    ["cherry-pick-abort", { type: "cherry-pick-abort" }, "warning", () => undefined],
    ["rebase-abort", { type: "rebase-abort" }, "warning", () => undefined],
    ["merge-abort", { type: "merge-abort" }, "warning", () => undefined],
    ["revert-abort", { type: "revert-abort" }, "warning", () => undefined],
    ["worktree-remove", { type: "worktree-remove", path: "/wt" }, "warning", () => undefined],
    ["apply-patch-file", { type: "apply-patch-file", filePath: "/p.patch" }, "warning", () => undefined],
    ["checkout-branch (remote, local name taken)", { type: "checkout-branch", name: "origin/feature" }, "warning", (service) => {
      service.getBranches.mockResolvedValue({ branches: [{ name: "origin/feature", remote: "origin" }, { name: "feature" }], tags: [], current: "main" });
    }],
    ["checkout-and-rebase (remote, local name taken)", { type: "checkout-and-rebase", name: "origin/feature" }, "input box", (service) => {
      service.getBranches.mockResolvedValue({ branches: [{ name: "origin/feature", remote: "origin" }, { name: "feature", upstream: "origin/other" }], tags: [], current: "main" });
    }],
    ["delete-refs (remote branch)", { type: "delete-refs", tags: [], localBranches: [], remoteBranches: ["origin/feature"] }, "warning", (service) => {
      service.getBranches.mockResolvedValue({ branches: [{ name: "origin/feature", remote: "origin" }], tags: [], current: "main" });
    }],
  ];

  for (const [name, message, what, setup] of askingFirst) {
    it(`${name}: the question is asked without the repository's lock`, async () => {
      const { repositoryLockHolder } = await import("../git/repositoryLock");
      const service = createGitService();
      setup(service);
      const { webview } = await createLog(service);
      const running = webview.dispatch(message);
      let seen: { asked: string; holder: string | undefined };
      if (what === "drop dialog") {
        await vi.waitFor(() => expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "drop-confirm-dialog" })));
        seen = { asked: what, holder: repositoryLockHolder(ROOT) };
        await webview.dispatch({ type: "drop-confirm-answer", ok: false, dontAskAgain: false });
      } else {
        await vi.waitFor(() => expect(ui.asked.length).toBeGreaterThan(0));
        seen = { asked: ui.asked[0].what, holder: ui.asked[0].holder };
        ui.asked[0].answer(undefined);
      }
      await running;
      expect(seen).toEqual({ asked: what, holder: undefined });
    });
  }

  it("mid-operation: the smart checkout question (the checkout failed on local changes) is asked holding the lock, as in GitCheckoutOperation", async () => {
    const service = createGitService();
    service.checkoutBranch.mockRejectedValue(new Error("Your local changes to the following files would be overwritten by checkout"));
    const { webview } = await createLog(service);
    const running = webview.dispatch({ type: "checkout-branch", name: "feature" });
    await vi.waitFor(() => expect(ui.asked.length).toBeGreaterThan(0));
    expect(ui.asked[0].holder).toBe("Git checkout");
    ui.asked[0].answer(undefined);
    await running;
  });
});

describe("D21b #5: the Commit view's commit checks ask without the lock (GitCRLFCheckinHandler)", () => {
  let testRoot: string;
  let repo: string;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });

  beforeAll(() => {
    Object.assign(process.env, {
      GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
    });
  });
  beforeEach(() => {
    testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-d21b-crlf-")));
    repo = path.join(testRoot, "repo");
    fs.mkdirSync(repo);
    git("init", "-q", "-b", "main");
    git("config", "commit.gpgsign", "false");
    fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
    git("add", "-A");
    git("commit", "-qm", "init");
  });
  afterEach(() => fs.rmSync(testRoot, { recursive: true, force: true }));

  it("Line Separators Warning: open without the repository's lock; Cancel commits nothing", async () => {
    const lock = await import("../git/repositoryLock");
    ui.holderOf = () => lock.repositoryLockHolder(repo);
    try {
      const { GitService } = await import("../git/GitService");
      const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
      fs.writeFileSync(path.join(repo, "a.txt"), "a\r\nb\r\n");
      git("add", "a.txt");
      const provider: any = new CommitPanelProvider({ fsPath: "/extension" } as any, new GitService(repo));
      provider._postMessage = () => undefined;
      const commit = provider._handleMessage({ type: "commit", message: "crlf", amend: false });
      await vi.waitFor(() => expect(ui.asked.length).toBeGreaterThan(0), { timeout: 5000 });
      const seen = { asked: ui.asked[0].what, holder: ui.asked[0].holder };
      ui.asked[0].answer(undefined);
      await commit;
      expect(seen).toEqual({ asked: "warning", holder: undefined });
      expect(git("log", "--format=%s")).toBe("init\n");
    } finally {
      ui.holderOf = () => lock.repositoryLockHolder(ROOT);
    }
  });
});
