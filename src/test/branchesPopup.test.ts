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
    expect(labels.slice(0, 3)).toEqual(["$(call-incoming) Update Project…", "$(git-commit) Commit…", "$(call-outgoing) Push…"]);
    expect(labels).toContain("$(add) New Branch…");
    expect(labels).toContain("Checkout Tag or Revision…");
    const sections = quickPicks[0].items.filter((item: any) => item.kind === -1 && item.label).map((item: any) => item.label);
    expect(sections).toEqual(["Recent", "Local", "Remote", "Tags"]);
    // Recent branches are not repeated under Local; the current branch is listed first.
    const local = labels.slice(labels.indexOf("Local") + 1, labels.indexOf("Remote"));
    expect(local).toEqual(["$(git-branch) feature/a"]);
    const main = quickPicks[0].items.find((item: any) => item.ref?.name === "main");
    expect(main.label).toBe("$(tag) main");
    expect(main.description).toBe("$(call-incoming)1 $(call-outgoing)2 origin/main");

    await quickPicks[0].accept(quickPicks[0].items.find((item: any) => item.ref?.name === "feature/a"));
    const actions = quickPicks[1].items.filter((item: any) => item.kind !== -1).map((item: any) => item.label);
    expect(actions).toEqual([
      "Checkout",
      "$(add) New Branch from 'feature/a'…",
      "Checkout and Rebase onto 'main'",
      "$(diff) Compare with 'main'",
      "$(diff) Show Diff with Working Tree",
      "Rebase 'main' onto 'feature/a'",
      "Merge 'feature/a' into 'main'",
      "New Worktree from 'feature/a'…",
      "Push…",
      "Rename…",
      "Delete",
    ]);
    await quickPicks[1].accept(quickPicks[1].items.find((item: any) => item.label === "Merge 'feature/a' into 'main'"));
    // The action runs in the repository the popup was opened for.
    await vi.waitFor(() => expect(runBranchAction).toHaveBeenCalledWith({ type: "merge-branch", name: "feature/a" }, expect.anything()));
  });

  it("shows the current branch and its incoming/outgoing state in the status bar", async () => {
    const { BranchesPopup } = await import("../providers/BranchesPopup");
    const popup = new BranchesPopup({ getGitService: () => service(), runBranchAction: vi.fn() }, memento());
    await popup.refreshStatus();
    expect(statusItem.text).toBe("$(git-branch) main $(call-incoming) $(call-outgoing)");
    expect(statusItem.tooltip).toBe("Git Branch: main\n1 incoming and 2 outgoing commits");
    expect(statusItem.show).toHaveBeenCalled();
  });
});
