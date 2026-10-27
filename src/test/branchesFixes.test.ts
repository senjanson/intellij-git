import { beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";

const showWarningMessage = vi.fn();
const showErrorMessage = vi.fn();
const showInformationMessage = vi.fn();
const quickPicks: any[] = [];

vi.mock("vscode", () => ({
  window: {
    showWarningMessage,
    showErrorMessage,
    showInformationMessage,
    withProgress: vi.fn(async (_options: unknown, task: () => unknown) => task()),
    createStatusBarItem: vi.fn(() => ({ show: vi.fn(), hide: vi.fn(), dispose: vi.fn() })),
    createQuickPick: vi.fn(() => {
      const handlers: Record<string, (value?: any) => unknown> = {};
      const pick: any = {
        items: [],
        selectedItems: [],
        buttons: [],
        show: vi.fn(),
        hide: vi.fn(() => handlers.hide?.()),
        dispose: vi.fn(),
        onDidAccept: (handler: () => void) => { handlers.accept = handler; },
        onDidChangeValue: (handler: (value: string) => void) => { handlers.value = handler; },
        onDidHide: (handler: () => void) => { handlers.hide = handler; },
        onDidTriggerButton: () => undefined,
        onDidTriggerItemButton: () => undefined,
        accept(item: any) {
          pick.selectedItems = [item];
          return handlers.accept?.();
        },
      };
      quickPicks.push(pick);
      return pick;
    }),
  },
  commands: { executeCommand: vi.fn() },
  workspace: { getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }) },
  ProgressLocation: { Notification: 15 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  QuickPickItemKind: { Separator: -1, Default: 0 },
  QuickInputButtons: { Back: { back: true } },
  ThemeIcon: class { constructor(readonly id: string) {} },
  Uri: { joinPath: (...parts: any[]) => ({ fsPath: parts.map((part) => (typeof part === "string" ? part : part.fsPath ?? "")).join("/") }) },
}));

vi.mock("../git/ShelfManager", () => ({ ShelfManager: class { getEntries() { return []; } } }));
vi.mock("../git/ChangelistManager", () => ({ ChangelistManager: class { getAll() { return []; } } }));

function gitService(overrides: Record<string, unknown> = {}) {
  return {
    workspaceRoot: "/work/repo",
    getOperationState: vi.fn().mockReturnValue({ type: "none" }),
    getLog: vi.fn().mockResolvedValue({ commits: [], hasMore: false }),
    getBranches: vi.fn().mockResolvedValue({ branches: [], tags: [], current: "main" }),
    stashList: vi.fn().mockResolvedValue([]),
    submoduleList: vi.fn().mockResolvedValue([]),
    worktreeList: vi.fn().mockResolvedValue([]),
    getCurrentBranchSync: vi.fn().mockResolvedValue({ branch: "main", ahead: 0, behind: 0 }),
    getRemotes: vi.fn().mockResolvedValue(["origin"]),
    getConfiguredPushRemote: vi.fn().mockResolvedValue(undefined),
    getAheadCommits: vi.fn().mockResolvedValue([]),
    addRemote: vi.fn().mockResolvedValue(undefined),
    git: vi.fn().mockResolvedValue(""),
    mergeAbort: vi.fn().mockResolvedValue(undefined),
    rebaseAbort: vi.fn().mockResolvedValue(undefined),
    cherryPickAbort: vi.fn().mockResolvedValue(undefined),
    revertAbort: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as any;
}

async function logProvider(service: any) {
  const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
  const provider = new GitLogPanelProvider({ fsPath: "/extension" } as any, service);
  const posted: any[] = [];
  (provider as any)._postMessage = (message: any) => posted.push(message);
  return { provider: provider as any, posted };
}

describe("branches fixes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    quickPicks.length = 0;
  });

  it("#4 asks before every abort with IntelliJ's texts (GitAbortOperationAction / GitAbortRebaseProcess)", async () => {
    const { abortConfirmation } = await import("../abortConfirm");
    expect(abortConfirmation("merge", "/work/repo")).toEqual({ title: "Abort Merge", message: "Abort merge?" });
    expect(abortConfirmation("rebase", "/work/repo")).toEqual({ title: "Abort Rebase", message: "Abort rebase in repo?" });
    expect(abortConfirmation("cherry-pick", "/work/repo")).toEqual({ title: "Abort Cherry-pick", message: "Abort cherry-pick?" });
    expect(abortConfirmation("revert", "/work/repo")).toEqual({ title: "Abort Revert", message: "Abort revert?" });

    const service = gitService();
    const { provider } = await logProvider(service);
    for (const [type, method] of [["merge-abort", "mergeAbort"], ["rebase-abort", "rebaseAbort"], ["cherry-pick-abort", "cherryPickAbort"], ["revert-abort", "revertAbort"]]) {
      showWarningMessage.mockResolvedValueOnce(undefined);
      await provider._handleMessage({ type });
      expect(service[method]).not.toHaveBeenCalled();
    }
    expect(showWarningMessage).toHaveBeenCalledWith("Abort Rebase", { modal: true, detail: "Abort rebase in repo?" }, "Abort");
    showWarningMessage.mockResolvedValueOnce("Abort");
    await provider._handleMessage({ type: "merge-abort" });
    expect(service.mergeAbort).toHaveBeenCalledTimes(1);
  });

  it("#4 the Commit panel banner's Abort asks too and releases the banner when cancelled", async () => {
    const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
    const service = gitService();
    const provider = new CommitPanelProvider({ fsPath: "/extension" } as any, service) as any;
    const posted: any[] = [];
    provider._postMessage = (message: any) => posted.push(message);
    showWarningMessage.mockResolvedValueOnce(undefined);
    await provider._handleMessage({ type: "rebase-abort", requestId: 7 });
    expect(service.rebaseAbort).not.toHaveBeenCalled();
    expect(posted).toContainEqual({ type: "commit-operation-finished", requestId: 7 });
  });

  it("#2 a repository without remotes previews 'Define remote' with nothing to push", async () => {
    const service = gitService({ getRemotes: vi.fn().mockResolvedValue([]) });
    const { provider, posted } = await logProvider(service);
    await provider._handleMessage({ type: "fetch-push-preview", branch: "main" });
    expect(posted).toContainEqual(expect.objectContaining({ type: "push-preview-loaded", branch: "main", noRemote: true, commits: [] }));
    expect(service.getAheadCommits).not.toHaveBeenCalled();

    service.getRemotes.mockResolvedValue(["origin"]);
    posted.length = 0;
    await provider._handleMessage({ type: "push-define-remote", name: "origin", url: "/tmp/origin.git", branch: "main" });
    expect(service.addRemote).toHaveBeenCalledWith("origin", "/tmp/origin.git");
    expect(posted).toContainEqual(expect.objectContaining({ type: "push-preview-loaded", remote: "origin", branch: "main" }));
    expect(posted.find((message) => message.type === "push-preview-loaded").noRemote).toBeUndefined();
  });

  it("#3 a protected remote branch is never deleted (GitDeleteRefAction / isRemoteBranchProtected)", async () => {
    const service = gitService();
    const { provider } = await logProvider(service);
    await provider._handleMessage({ type: "delete-remote-branch", remote: "origin", name: "main" });
    expect(showWarningMessage).not.toHaveBeenCalled();
    expect(service.git).not.toHaveBeenCalledWith(["push", "origin", "--delete", "main"]);
    expect(showErrorMessage).toHaveBeenCalledWith("Cannot delete protected origin/main");
  });

  it("#3 the branches popup shows Delete of a protected remote branch disabled", async () => {
    const { BranchesPopup } = await import("../providers/BranchesPopup");
    const service = {
      ...gitService(),
      getBranches: vi.fn().mockResolvedValue({
        current: "main",
        branches: [
          { name: "main", current: true, upstream: "origin/main", ahead: 0, behind: 0 },
          { name: "origin/main", current: false, remote: "origin", ahead: 0, behind: 0 },
          { name: "origin/release/1.0", current: false, remote: "origin", ahead: 0, behind: 0 },
        ],
        tags: [],
      }),
      gitAllowNonZero: vi.fn().mockResolvedValue(""),
      getRecentCheckoutBranches: vi.fn().mockResolvedValue([]),
    };
    const runBranchAction = vi.fn();
    const memento = { get: (_key: string, fallback: unknown) => fallback, update: async () => undefined } as any;
    const popup = new BranchesPopup({ getGitService: () => service, runBranchAction }, memento);
    await popup.show();
    // Remote starts collapsed (GitBranchesPopupBase.traverseNodesAndExpand).
    await quickPicks[0].accept(quickPicks[0].items.find((item: any) => item.group === "Remote"));
    await quickPicks[0].accept(quickPicks[0].items.find((item: any) => item.ref?.name === "origin/main"));
    const del = quickPicks[1].items.find((item: any) => item.label === "Delete");
    expect(del).toMatchObject({ disabled: true, description: "(protected)" });
    quickPicks[1].hide.mockClear();
    await quickPicks[1].accept(del);
    expect(quickPicks[1].hide).not.toHaveBeenCalled();
    expect(runBranchAction).not.toHaveBeenCalled();

    await popup.show();
    const last = quickPicks[quickPicks.length - 1];
    await last.accept(last.items.find((item: any) => item.group === "Remote"));
    await last.accept(last.items.find((item: any) => item.ref?.name === "origin/release/1.0"));
    const open = quickPicks[quickPicks.length - 1].items.find((item: any) => item.label === "Delete");
    expect(open.disabled).toBeUndefined();
  });

  it("#1 menus opened from a dialog (Push ▾, remote link) are above the modal overlay", () => {
    const css = fs.readFileSync(path.join(__dirname, "../webview/git-log/index.css"), "utf8");
    const zIndex = (selector: string) => Number(new RegExp(`\\n${selector.replace(".", "\\.")} \\{[^}]*?z-index: (\\d+)`).exec(css)?.[1]);
    expect(zIndex(".context-menu")).toBeGreaterThan(zIndex(".modal-overlay"));
  });
});
