import { beforeEach, describe, expect, it, vi } from "vitest";

const quickPicks: any[] = [];
const statusItem = { show: vi.fn(), hide: vi.fn(), dispose: vi.fn(), text: "", tooltip: "" };

vi.mock("vscode", () => ({
  window: {
    createStatusBarItem: vi.fn(() => statusItem),
    createQuickPick: vi.fn(() => {
      const handlers: Record<string, (value?: any) => unknown> = {};
      const pick: any = {
        items: [],
        selectedItems: [],
        activeItems: [],
        buttons: [],
        show: vi.fn(),
        hide: vi.fn(() => handlers.hide?.()),
        dispose: vi.fn(),
        onDidAccept: (handler: () => void) => { handlers.accept = handler; },
        onDidChangeValue: (handler: (value: string) => void) => { handlers.value = handler; pick.__value = handler; },
        onDidHide: (handler: () => void) => { handlers.hide = handler; },
        onDidTriggerButton: (handler: (button: unknown) => void) => { handlers.button = handler; },
        onDidTriggerItemButton: (handler: (event: unknown) => void) => { handlers.itemButton = handler; },
        accept(item: any) {
          pick.selectedItems = [item];
          return handlers.accept?.();
        },
      };
      quickPicks.push(pick);
      return pick;
    }),
    showQuickPick: vi.fn(),
    showErrorMessage: vi.fn(),
  },
  commands: { executeCommand: vi.fn() },
  StatusBarAlignment: { Left: 1, Right: 2 },
  QuickPickItemKind: { Separator: -1, Default: 0 },
  QuickInputButtons: { Back: { back: true } },
  ThemeIcon: class { constructor(readonly id: string) {} },
}));

function memento() {
  const values = new Map<string, unknown>();
  return {
    get: (key: string, fallback?: unknown) => (values.has(key) ? values.get(key) : fallback),
    update: async (key: string, value: unknown) => { values.set(key, value); },
  } as any;
}

function service() {
  return {
    workspaceRoot: "/repo-popup",
    isGitRepo: vi.fn().mockResolvedValue(true),
    getBranches: vi.fn().mockResolvedValue({
      current: "main",
      branches: [
        { name: "main", current: true, upstream: "origin/main", ahead: 2, behind: 1 },
        { name: "feature/a", current: false, ahead: 0, behind: 0 },
        { name: "feature/b", current: false, ahead: 0, behind: 0 },
        { name: "origin/main", current: false, remote: "origin", ahead: 0, behind: 0 },
      ],
      tags: [{ name: "v1.0", hash: "abc" }],
    }),
    gitAllowNonZero: vi.fn().mockResolvedValue(""),
    getRecentCheckoutBranches: vi.fn().mockResolvedValue(["feature/b", "main"]),
    getRemotes: vi.fn().mockResolvedValue(["origin"]),
    worktreeList: vi.fn().mockResolvedValue([]),
    getOperationState: vi.fn().mockReturnValue({ type: "none" }),
  } as any;
}

describe("Git Branches popup (GitDefaultBranchesPopupStep)", () => {
  beforeEach(() => {
    quickPicks.length = 0;
    vi.clearAllMocks();
  });

  it("lists top-level actions, then Recent, Local, Remote and Tags; a branch opens its Git.Branch actions", async () => {
    const { BranchesPopup } = await import("../providers/BranchesPopup");
    const runBranchAction = vi.fn().mockResolvedValue(undefined);
    const popup = new BranchesPopup({ getGitService: () => service(), runBranchAction }, memento());

    await popup.show();
    const labels = quickPicks[0].items.map((item: any) => item.label);
    expect(labels.slice(0, 3)).toEqual(["$(arrow-down) Update Project…", "$(git-commit) Commit…", "$(arrow-up) Push…"]);
    expect(labels).toContain("$(add) New Branch…");
    expect(labels).toContain("Checkout Tag or Revision…");
    // GitBranchesPopupBase.traverseNodesAndExpand: the current branch is expanded under Recent
    // (createTreePathFor prefers it), so Local, Remote and Tags start collapsed (c14-ij-branches);
    // accepting a group expands it in place.
    const sections = quickPicks[0].items.filter((item: any) => item.kind === -1 && item.label).map((item: any) => item.label);
    expect(sections).toEqual(["Recent"]);
    expect(quickPicks[0].items.filter((item: any) => item.group).map((item: any) => item.label))
      .toEqual(["$(chevron-right) Local", "$(chevron-right) Remote", "$(chevron-right) Tags"]);
    await quickPicks[0].accept(quickPicks[0].items.find((item: any) => item.group === "Local"));
    const labels0 = quickPicks[0].items.map((item: any) => item.label);
    // Group by Directory (on by default): the recent tree keeps the checkout order; Local lists every
    // local branch (also the recent ones) with the current one first, then folders, then the rest.
    expect(labels0.slice(labels0.indexOf("Recent") + 1, labels0.indexOf("Local")))
      .toEqual(["$(chevron-down) $(folder) feature", "\u2003$(git-branch) b", "$(check) main"]);
    const local = labels0.slice(labels0.indexOf("Local") + 1, labels0.indexOf("$(chevron-right) Remote") - 1);
    expect(local).toEqual(["$(check) main", "$(chevron-down) $(folder) feature", "\u2003$(git-branch) a", "\u2003$(git-branch) b"]);
    // Accepting a folder collapses it in place.
    const folder = quickPicks[0].items.find((item: any) => item.folder === "Local:feature");
    await quickPicks[0].accept(folder);
    expect(quickPicks[0].hide).not.toHaveBeenCalled();
    expect(quickPicks[0].items.some((item: any) => item.ref?.name === "feature/a")).toBe(false);
    expect(quickPicks[0].activeItems[0].label).toBe("$(chevron-right) $(folder) feature");
    await quickPicks[0].accept(quickPicks[0].items.find((item: any) => item.group === "Remote"));
    expect(quickPicks[0].items.find((item: any) => item.folder === "Remote:origin").label).toBe("$(chevron-down) $(folder) origin");
    // A search lists the matches of every group by full name; Local leaves out the recent ones.
    quickPicks[0].value = "v1";
    quickPicks[0].__value("v1");
    expect(quickPicks[0].items.filter((item: any) => item.kind === -1 && item.label).map((item: any) => item.label))
      .toEqual(["Recent", "Local", "Remote", "Tags"]);
    expect(quickPicks[0].items.filter((item: any) => item.ref?.kind === "local").map((item: any) => item.label))
      .toEqual(["$(git-branch) feature/b", "$(check) main", "$(git-branch) feature/a"]);
    const main = quickPicks[0].items.find((item: any) => item.ref?.name === "main");
    expect(main.label).toBe("$(check) main");
    expect(main.description).toBe("$(arrow-down)1 $(arrow-up)2 origin/main");

    await quickPicks[0].accept(quickPicks[0].items.find((item: any) => item.ref?.name === "feature/a"));
    const actions = quickPicks[1].items.filter((item: any) => item.kind !== -1).map((item: any) => item.label);
    expect(actions).toEqual([
      "Checkout",
      "New Branch from 'feature/a'…",
      "Checkout and Rebase onto 'main'",
      "Checkout and Update",
      "Compare with 'main'",
      "Show Diff with Working Tree",
      "Rebase 'main' onto 'feature/a'",
      "Merge 'feature/a' into 'main'",
      "New Worktree from 'feature/a'…",
      "Update",
      "Push…",
      "Rename…",
      "Delete",
    ]);
    // GitUpdateSelectedBranchAction / GitCheckoutWithUpdateAction: disabled without a tracked branch.
    const update = quickPicks[1].items.find((item: any) => item.label === "Update");
    expect(update).toMatchObject({ disabled: true, description: "Tracked branch is not configured for 'feature/a'" });
    expect(quickPicks[1].items.find((item: any) => item.label === "Push…").description).toBeUndefined();
    expect(quickPicks[1].items.find((item: any) => item.label === "Rename…").description).toBe("F2");
    await quickPicks[1].accept(quickPicks[1].items.find((item: any) => item.label === "Merge 'feature/a' into 'main'"));
    // The action runs in the repository the popup was opened for.
    await vi.waitFor(() => expect(runBranchAction).toHaveBeenCalledWith({ type: "merge-branch", name: "feature/a" }, expect.anything()));
  });

  it("shows the current branch and its incoming/outgoing state in the status bar", async () => {
    const { BranchesPopup } = await import("../providers/BranchesPopup");
    const popup = new BranchesPopup({ getGitService: () => service(), runBranchAction: vi.fn() }, memento());
    await popup.refreshStatus();
    expect(statusItem.text).toBe("$(git-branch) main $(arrow-small-down) $(arrow-small-up)");
    expect(statusItem.tooltip).toBe("Git Branch: main\n1 incoming and 2 outgoing commits");
    expect(statusItem.show).toHaveBeenCalled();
  });
});

describe("Git branch widget states (GitBranchUtil.getDisplayableBranchText)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("rebase wins over the detached HEAD it runs on; merge keeps the arrows", async () => {
    const { BranchesPopup } = await import("../providers/BranchesPopup");
    const rebasing = service();
    rebasing.getBranches.mockResolvedValue({ current: "HEAD", branches: [], tags: [] });
    rebasing.getOperationState.mockReturnValue({ type: "rebase" });
    await new BranchesPopup({ getGitService: () => rebasing, runBranchAction: vi.fn() }, memento()).refreshStatus();
    expect(statusItem.tooltip).toBe("Git: Rebase in progress");
    expect(statusItem.text).toMatch(/^\$\(warning\) Rebasing /);

    const merging = service();
    merging.getOperationState.mockReturnValue({ type: "merge" });
    await new BranchesPopup({ getGitService: () => merging, runBranchAction: vi.fn(), repositoryCount: () => 2 }, memento()).refreshStatus();
    expect(statusItem.text).toBe("$(warning) Merging main $(arrow-small-down) $(arrow-small-up)");
    expect(statusItem.tooltip).toBe("Git Branch: main\nRoot: repo-popup\n1 incoming and 2 outgoing commits");
  });

  it("detached HEAD shows the tag it is on, else 8 characters of the hash", async () => {
    const { BranchesPopup } = await import("../providers/BranchesPopup");
    const detached = service();
    detached.getBranches.mockResolvedValue({ current: "HEAD", branches: [], tags: [] });
    detached.gitAllowNonZero.mockImplementation(async (args: string[]) =>
      args[0] === "tag" ? "" : "0123456789abcdef0123456789abcdef01234567\n");
    const popup = new BranchesPopup({ getGitService: () => detached, runBranchAction: vi.fn() }, memento());
    await popup.refreshStatus();
    expect(statusItem.text).toBe("$(warning) 01234567");
    expect(statusItem.tooltip).toBe("Git: Detached HEAD doesn't point to any branch");
    detached.gitAllowNonZero.mockImplementation(async (args: string[]) => (args[0] === "tag" ? "v1.0\n" : ""));
    await popup.refreshStatus();
    expect(statusItem.text).toBe("$(tag) v1.0");
  });

  it("outside a repository shows Version Control, which creates one", async () => {
    const { BranchesPopup } = await import("../providers/BranchesPopup");
    const none = service();
    none.isGitRepo.mockResolvedValue(false);
    await new BranchesPopup({ getGitService: () => none, runBranchAction: vi.fn() }, memento()).refreshStatus();
    expect(statusItem.text).toBe("Version Control");
    expect(statusItem.tooltip).toBe("Configure a version control for the project");
    expect((statusItem as any).command).toBe("intellijGit.initRepository");
    expect(statusItem.show).toHaveBeenCalled();
  });
});
