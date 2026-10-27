import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// D22-A I1: which operations freeze the local changes, as IntelliJ's do (GitFreezingProcess /
// VcsFreezingProcess), and that the freeze always ends:
// - GitCheckoutOperation / GitCheckoutNewBranchOperation (GitFreezingProcess "checkout"),
// - GitRebaseProcess / GitAbortRebaseProcess ("Rebase"), GitAbortOperationAction ("Abort"),
// - GitPreservingProcess (GitPreservingProcess.execute → GitFreezingProcess): Update, smart
//   checkout ("Stash and Checkout"), smart reset, the Log's commit editing,
// - GitPull / branch Update → GitUpdateExecutionProcess → GitUpdateProcess → GitPreservingProcess ("Update").
// Not frozen in IntelliJ, not here: cherry-pick (GitApplyChangesProcess), merge (GitMergeOperation
// without smart merge, GitMergeAction), reset (GitResetOperation without smart reset), stash, staging,
// commit. The Git commands are faked: what is checked is the freeze while each one runs.

const ui = vi.hoisted(() => ({ warnings: [] as string[], errors: [] as string[], answer: undefined as string | undefined }));
vi.mock("vscode", () => ({
  window: {
    showErrorMessage: vi.fn(async (message: string) => { ui.errors.push(message); return undefined; }),
    showInformationMessage: vi.fn(async () => undefined),
    showWarningMessage: vi.fn(async (message: string) => { ui.warnings.push(message); return ui.answer; }),
    showQuickPick: vi.fn(async () => undefined),
    showInputBox: vi.fn(async () => undefined),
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

import { GitService } from "../git/GitService";
import { freezeReason, isFrozen, onDidChangeFreeze } from "../git/freeze";

let roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  roots = [];
  ui.warnings = [];
  ui.errors = [];
  ui.answer = undefined;
});

/** A service on a directory of its own whose Git commands are recorded with the freeze reason then. */
function fakeService(answer: (args: string[]) => string | Error = () => "") {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d22a-ops-")));
  fs.mkdirSync(path.join(root, ".git"));
  fs.writeFileSync(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
  roots.push(root);
  const service = new GitService(root);
  const calls: Array<{ args: string[]; reason?: string }> = [];
  const run = async (args: string[]) => {
    calls.push({ args, reason: freezeReason([root]) });
    const result = answer(args);
    if (result instanceof Error) throw result;
    return result;
  };
  vi.spyOn(service, "git").mockImplementation(run as any);
  vi.spyOn(service, "gitAllowNonZero").mockImplementation(run as any);
  vi.spyOn(service, "getCurrentBranch").mockImplementation(async () => "main");
  return { root, service, calls };
}

const reasonOf = (calls: Array<{ args: string[]; reason?: string }>, command: string) =>
  calls.find((call) => call.args[0] === command)?.reason;

const FROZEN = (title: string) => `Local changes are not available until ${title} is finished`;

describe("D22-A I1: the operations IntelliJ runs as a GitFreezingProcess freeze the local changes", () => {
  const upstream = (args: string[]) => (args[0] === "rev-parse" && args.includes("--symbolic-full-name") ? "origin/main" : args[0] === "config" ? (args[2]?.endsWith(".merge") ? "refs/heads/main" : "origin") : "");
  const freezing: Array<{ name: string; command: string; title: string; run: (service: GitService) => Promise<unknown>; answer?: (args: string[]) => string }> = [
    { name: "checkoutBranch", command: "checkout", title: "Git checkout", run: (s) => s.checkoutBranch("feature") },
    { name: "checkoutRemoteBranch", command: "checkout", title: "Git checkout", run: (s) => s.checkoutRemoteBranch("origin/feature") },
    { name: "createBranch (checkout -b)", command: "checkout", title: "Git checkout", run: (s) => s.createBranch("feature", "main") },
    { name: "createBranchWithOptions (checkout)", command: "checkout", title: "Git checkout", run: (s) => s.createBranchWithOptions("feature", "main", true, false, false) },
    { name: "checkoutDetached", command: "checkout", title: "Git checkout", run: (s) => s.checkoutDetached("abc123") },
    { name: "rebaseOnto", command: "rebase", title: "Git Rebase", run: (s) => s.rebaseOnto("main") },
    { name: "rebaseWithOptions", command: "rebase", title: "Git Rebase", run: (s) => s.rebaseWithOptions("main", undefined, undefined, []) },
    // D22 integration: checkoutAndRebase resolves HEAD first and runs one `git rebase -- <hash> <target>` (D22-C #7).
    { name: "checkoutAndRebase", command: "rebase", title: "Git Rebase", run: (s) => s.checkoutAndRebase("feature"), answer: (args) => (args[0] === "rev-parse" ? "0".repeat(40) : "") },
    { name: "rebaseContinue", command: "rebase", title: "Git Rebase", run: (s) => s.rebaseContinue() },
    { name: "rebaseSkip", command: "rebase", title: "Git Rebase", run: (s) => s.rebaseSkip() },
    { name: "rebaseAbort", command: "rebase", title: "Git Rebase", run: (s) => s.rebaseAbort() },
    { name: "mergeAbort", command: "merge", title: "Git Abort", run: (s) => s.mergeAbort() },
    { name: "cherryPickAbort", command: "cherry-pick", title: "Git Abort", run: (s) => s.cherryPickAbort() },
    { name: "revertAbort", command: "revert", title: "Git Abort", run: (s) => s.revertAbort() },
    { name: "pull", command: "pull", title: "Git Update", run: (s) => s.pull("rebase") },
    { name: "pullWithOptions", command: "pull", title: "Git Update", run: (s) => s.pullWithOptions("origin", "main") },
    { name: "pullWithFlags", command: "pull", title: "Git Update", run: (s) => s.pullWithFlags("origin", "main", []) },
    { name: "updateTrackingBranch (current)", command: "merge", title: "Git Update", run: (s) => s.updateTrackingBranch("main"), answer: upstream },
    // D22 integration: resetBranchToRemote was removed with the unreachable push-branch handler (D22-C).
    { name: "runWithPreservedLocalChanges", command: "operation", title: "Git Drop", run: (s) => s.runWithPreservedLocalChanges("drop", async () => s.git(["operation"])) },
  ];
  for (const { name, command, title, run, answer } of freezing) {
    it(`${name}: frozen ("${title}") while it runs, unfrozen afterwards`, async () => {
      const { root, service, calls } = fakeService(answer);
      const changes: boolean[] = [];
      const subscription = onDidChangeFreeze((change) => changes.push(change.frozen));
      try {
        await run(service);
      } finally {
        subscription.dispose();
      }
      expect(reasonOf(calls, command)).toBe(FROZEN(title));
      expect(isFrozen([root])).toBe(false);
      // One freeze and its end, however many steps (and nested freezes) the operation has.
      expect(changes).toEqual([true, false]);
    });
  }

  const notFreezing: Array<{ name: string; command: string; run: (service: GitService) => Promise<unknown> }> = [
    { name: "cherryPick (GitApplyChangesProcess)", command: "cherry-pick", run: (s) => s.cherryPick("abc") },
    { name: "mergeBranch (GitMergeOperation)", command: "merge", run: (s) => s.mergeBranch("feature") },
    { name: "resetHead (GitResetOperation)", command: "reset", run: (s) => s.resetHead("HEAD~1", "mixed") },
    { name: "stageFiles", command: "add", run: (s) => s.stageFiles(["a.txt"]) },
    { name: "revertCommit", command: "revert", run: (s) => s.revertCommit("abc") },
  ];
  for (const { name, command, run } of notFreezing) {
    it(`${name}: not frozen (IntelliJ does not freeze it either)`, async () => {
      const { calls, service } = fakeService();
      await run(service);
      expect(calls.find((call) => call.args[0] === command)).toBeDefined();
      expect(reasonOf(calls, command)).toBeUndefined();
    });
  }

  it("a failing operation is unfrozen too (VcsFreezingProcess: unfreeze in finally)", async () => {
    const { root, service } = fakeService((args) => (args[0] === "rebase" ? new Error("CONFLICT") : ""));
    await expect(service.rebaseOnto("main")).rejects.toThrow("CONFLICT");
    expect(isFrozen([root])).toBe(false);
  });

  it("nested freezes (GitPreservingProcess around a rebase): the outermost names the operation, one unfreeze at its end", async () => {
    const { root, service, calls } = fakeService();
    const changes: boolean[] = [];
    const subscription = onDidChangeFreeze((change) => changes.push(change.frozen));
    await service.runWithPreservedLocalChanges("reword", async () => {
      await service.rebaseOnto("main");
      expect(isFrozen([root])).toBe(true);
    });
    subscription.dispose();
    expect(reasonOf(calls, "rebase")).toBe(FROZEN("Git Reword"));
    expect(changes).toEqual([true, false]);
  });
});

describe("D22-A I1: the Log's Stash and Checkout is one frozen operation (GitCheckoutOperation smart checkout)", () => {
  it("from stashing the changes to restoring them the local changes stay frozen", async () => {
    const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d22a-log-")));
    roots.push(ROOT);
    const seen: Array<{ step: string; reason?: string }> = [];
    let checkouts = 0;
    const service: any = {
      workspaceRoot: ROOT,
      getLog: vi.fn().mockResolvedValue({ commits: [], hasMore: false }),
      getBranches: vi.fn().mockResolvedValue({ branches: [{ name: "feature", remote: false }], tags: [], current: "main" }),
      stashList: vi.fn().mockResolvedValue([]),
      submoduleList: vi.fn().mockResolvedValue([]),
      worktreeList: vi.fn().mockResolvedValue([]),
      getCurrentBranchSync: vi.fn().mockResolvedValue({ branch: "main", ahead: 0, behind: 0, upstream: "origin/main" }),
      getOperationState: vi.fn().mockReturnValue({ type: "none" }),
      getRemoteUrls: vi.fn().mockResolvedValue([]),
      getRemotes: vi.fn().mockResolvedValue(["origin"]),
      getCurrentBranch: vi.fn().mockResolvedValue("main"),
      getLocalBranchNames: vi.fn(async () => ["feature"]),
      git: vi.fn(async () => ""),
      gitAllowNonZero: vi.fn(async () => ""),
      checkoutBranch: vi.fn(async () => {
        seen.push({ step: "checkout", reason: freezeReason([ROOT]) });
        if (checkouts++ === 0) throw new Error("error: Your local changes to the following files would be overwritten by checkout:\n\ta.txt\nPlease commit your changes or stash them before you switch branches.");
      }),
      // D22 integration: Stash and Checkout is GitPreservingProcess (runWithPreservedLocalChanges, D22-C #4):
      // saving, the checkout and restoring are its steps.
      runWithPreservedLocalChanges: vi.fn(async (_title: string, operation: () => Promise<unknown>) => {
        seen.push({ step: "stash", reason: freezeReason([ROOT]) });
        const result = await operation();
        seen.push({ step: "unstash", reason: freezeReason([ROOT]) });
        return { result, localChanges: "restored" };
      }),
    };
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    let onMessage: ((msg: any) => unknown) | undefined;
    const view: any = {
      onDidDispose: () => ({ dispose() {} }),
      webview: { options: {}, html: "", postMessage: vi.fn(), onDidReceiveMessage: (handler: any) => { onMessage = handler; return { dispose() {} }; }, asWebviewUri: (value: any) => value },
    };
    const provider: any = new GitLogPanelProvider({ fsPath: "/extension" } as any, service);
    provider.resolveWebviewView(view, {} as any, {} as any);
    await onMessage!({ type: "webview-ready" });
    ui.answer = "Stash and Checkout";
    await provider._handleMessage({ type: "checkout-branch", name: "feature" });
    expect(seen.map((entry) => entry.step)).toEqual(["checkout", "stash", "checkout", "unstash"]);
    // The first, failing checkout is GitCheckoutOperation's own (frozen by checkoutBranch itself in
    // the real service; faked here); from the stash on, the Log's smart checkout holds the freeze.
    expect(seen.slice(1).map((entry) => entry.reason)).toEqual(Array(3).fill(FROZEN("Git checkout")));
    expect(isFrozen([ROOT])).toBe(false);
  });
});

describe("D22-A I1: what was read while an operation froze the repository is not kept, even when it finished meanwhile", () => {
  it("a snapshot taken before a freeze that started and ended since is stale (freezeSnapshot / unchangedSince)", async () => {
    const { freezeSnapshot, runFreezing, unchangedSince } = await import("../git/freeze");
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d22a-snap-")));
    roots.push(root);
    const before = freezeSnapshot([root]);
    expect(unchangedSince(before)).toBe(true);
    let inside: ReturnType<typeof freezeSnapshot> | undefined;
    await runFreezing([root], "Git Update", async () => {
      expect(unchangedSince(before)).toBe(false);
      inside = freezeSnapshot([root]);
    });
    // Ended: still stale (the working tree may have been read in the middle of it).
    expect(unchangedSince(before)).toBe(false);
    expect(unchangedSince(inside!)).toBe(false);
    expect(unchangedSince(freezeSnapshot([root]))).toBe(true);
    // Another repository's freeze does not count.
    const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d22a-snap-other-")));
    roots.push(other);
    const mine = freezeSnapshot([root]);
    await runFreezing([other], "Git Update", async () => undefined);
    expect(unchangedSince(mine)).toBe(true);
  });

  it("the Commit view drops a status read in the middle of an Update that ended before the status came back", async () => {
    const { execFileSync } = await import("node:child_process");
    const { runFreezing } = await import("../git/freeze");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e" };
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" });
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d22a-stale-")));
    roots.push(dir);
    git(dir, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
    git(dir, "add", "-A"); git(dir, "commit", "-qm", "init");
    fs.writeFileSync(path.join(dir, "a.txt"), "a\nmine\n");
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const service = new GitService(dir);
    const provider: any = new CommitPanelProvider({ fsPath: "/extension" } as any, service);
    provider._postMessage = () => undefined;
    await provider._handleMessage({ type: "webview-ready" });
    await provider._handleMessage({ type: "changelist-create", name: "Other" });
    const other = provider._getChangelistManager().getAll().find((list: any) => list.name === "Other").id;
    await provider._handleMessage({ type: "move-to-changelist", filePath: "a.txt", changelistId: other });
    const original = service.getStatus.bind(service);
    let once = false;
    vi.spyOn(service, "getStatus").mockImplementation(async (...args: any[]) => {
      if (once) return original(...args);
      once = true;
      // The status is read while an Update has the change stashed; the Update ends before it is used.
      let status: any;
      await runFreezing([dir], "Git Update", async () => {
        git(dir, "stash", "-q");
        status = await original(...args);
        git(dir, "stash", "pop", "-q");
      });
      return status;
    });
    await provider._handleMessage({ type: "fetch-status" });
    for (let i = 0; i < 4; i++) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      await provider._gitOpChain;
    }
    expect(provider._getChangelistManager().getAll().find((list: any) => list.name === "Other").files).toEqual(["a.txt"]);
  });
});
