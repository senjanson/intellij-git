import { beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const showWarningMessage = vi.fn();
const showErrorMessage = vi.fn();
const showInformationMessage = vi.fn();
const executeCommand = vi.fn();
const showQuickPick = vi.fn();
const quickPicks: any[] = [];

vi.mock("vscode", () => ({
  window: {
    showWarningMessage,
    showErrorMessage,
    showInformationMessage,
    showQuickPick,
    withProgress: vi.fn(async (_options: unknown, task: () => unknown) => task()),
    createStatusBarItem: vi.fn(() => ({ show: vi.fn(), hide: vi.fn(), dispose: vi.fn() })),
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
        onDidChangeValue: (handler: (value: string) => void) => { handlers.value = handler; },
        onDidHide: (handler: () => void) => { handlers.hide = handler; },
        onDidTriggerButton: (handler: (button: unknown) => void) => { handlers.button = handler; },
        onDidTriggerItemButton: (handler: (event: unknown) => void) => { handlers.itemButton = handler; },
        accept(item: any) {
          pick.selectedItems = [item];
          return handlers.accept?.();
        },
        type(value: string) {
          pick.value = value;
          return handlers.value?.(value);
        },
      };
      quickPicks.push(pick);
      return pick;
    }),
  },
  commands: { executeCommand },
  workspace: { getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback, update: vi.fn() }) },
  env: { clipboard: { writeText: vi.fn() } },
  ProgressLocation: { Notification: 15 },
  ConfigurationTarget: { Global: 1 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  QuickPickItemKind: { Separator: -1, Default: 0 },
  QuickInputButtons: { Back: { back: true } },
  ThemeIcon: class { constructor(readonly id: string) {} },
  Uri: {
    file: (fsPath: string) => ({ fsPath }),
    joinPath: (...parts: any[]) => ({ fsPath: parts.map((part) => (typeof part === "string" ? part : part.fsPath ?? "")).join("/") }),
  },
}));

vi.mock("../git/ShelfManager", () => ({ ShelfManager: class { getEntries() { return []; } } }));
vi.mock("../git/ChangelistManager", () => ({ ChangelistManager: class { getAll() { return []; } } }));

function memento() {
  const values = new Map<string, unknown>();
  return {
    values,
    get: (key: string, fallback?: unknown) => (values.has(key) ? values.get(key) : fallback),
    update: async (key: string, value: unknown) => { values.set(key, value); },
  } as any;
}

function popupService() {
  return {
    workspaceRoot: "/repo-b7",
    isGitRepo: vi.fn().mockResolvedValue(true),
    getBranches: vi.fn().mockResolvedValue({
      current: "main",
      branches: [
        { name: "main", current: true, upstream: "origin/main", ahead: 0, behind: 0 },
        { name: "feature/x", current: false, ahead: 0, behind: 0 },
        { name: "origin/main", current: false, remote: "origin", ahead: 0, behind: 0 },
        { name: "origin/release/1.0", current: false, remote: "origin", ahead: 0, behind: 0 },
      ],
      tags: [{ name: "v1.0", hash: "abc" }],
    }),
    gitAllowNonZero: vi.fn().mockResolvedValue(""),
    getRecentCheckoutBranches: vi.fn().mockResolvedValue([]),
    getRemotes: vi.fn().mockResolvedValue(["origin"]),
    worktreeList: vi.fn().mockResolvedValue([]),
    getOperationState: vi.fn().mockReturnValue({ type: "none" }),
  } as any;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
}

function tempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "b7-"));
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
  return dir;
}

describe("B7 Git Branches popup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    quickPicks.length = 0;
  });

  it("#5 Settings: Show Actions in Search Results, Group by Prefix, Show Recent Branches, Show Tags", async () => {
    const { BranchesPopup } = await import("../providers/BranchesPopup");
    const state = memento();
    const popup = new BranchesPopup({ getGitService: () => popupService(), runBranchAction: vi.fn() }, state);
    showQuickPick.mockImplementationOnce(async (items: any[]) => items.filter((item) => item.label === "Show Tags"));
    await (popup as any)._showSettings(false);
    const [items, options] = showQuickPick.mock.calls[0];
    expect(items.map((item: any) => item.label)).toEqual([
      "Show Actions in Search Results", "Group by Prefix", "Show Recent Branches", "Show Tags",
    ]);
    expect(options).toMatchObject({ title: "Settings", canPickMany: true });
    expect(state.values.get("intellijGit.branchesPopup.filterByAction")).toBe(false);
    expect(state.values.get("intellijGit.branchesPopup.groupByDirectory")).toBe(false);

    // Without "Show Actions in Search Results" a search lists only refs; without grouping, full names.
    await popup.show();
    const pick = quickPicks[0];
    await pick.accept(pick.items.find((item: any) => item.group === "Remote"));
    expect(pick.items.some((item: any) => item.ref?.name === "origin/release/1.0" && item.label === "$(git-branch) origin/release/1.0")).toBe(true);
    pick.type("x");
    expect(pick.items.some((item: any) => /Update Project|New Branch|Push…/.test(item.label))).toBe(false);
    expect(pick.items.some((item: any) => item.ref?.name === "feature/x")).toBe(true);
  });

  it("#5 groups remote branches under the remote, then their directories (folders after pinned refs)", async () => {
    const { BranchesPopup } = await import("../providers/BranchesPopup");
    await new BranchesPopup({ getGitService: () => popupService(), runBranchAction: vi.fn() }, memento()).show();
    const pick = quickPicks[0];
    await pick.accept(pick.items.find((item: any) => item.group === "Remote"));
    const labels = pick.items.map((item: any) => item.label);
    const remote = labels.slice(labels.indexOf("Remote") + 1);
    expect(remote.slice(0, 4)).toEqual([
      "$(chevron-down) $(folder) origin",
      " $(star-full) main",
      " $(chevron-down) $(folder) release",
      "  $(git-branch) 1.0",
    ]);
  });

  it("#35 Space toggles the favorite, → opens a branch's actions, Esc / ← return from them", async () => {
    const { BranchesPopup } = await import("../providers/BranchesPopup");
    const runBranchAction = vi.fn().mockResolvedValue(undefined);
    const popup = new BranchesPopup({ getGitService: () => popupService(), runBranchAction }, memento());
    await popup.show();
    expect(executeCommand).toHaveBeenCalledWith("setContext", "intellijGit.branchesPopup", "popup");
    const pick = quickPicks[0];
    pick.activeItems = [pick.items.find((item: any) => item.ref?.name === "feature/x")];
    popup.toggleFavoriteInPopup();
    await vi.waitFor(() => expect(runBranchAction).toHaveBeenCalledWith({ type: "toggle-branch-favorite", refType: "local", name: "feature/x" }, expect.anything()));
    pick.activeItems = [pick.items.find((item: any) => item.ref?.name === "feature/x")];
    popup.rightInPopup();
    await vi.waitFor(() => expect(quickPicks).toHaveLength(2));
    expect(quickPicks[1].title).toBe("Branch 'feature/x'");
    expect(executeCommand).toHaveBeenCalledWith("setContext", "intellijGit.branchesPopup", "submenu");
    popup.backInPopup();
    await vi.waitFor(() => expect(quickPicks).toHaveLength(3));
    expect(quickPicks[1].hide).toHaveBeenCalled();
    expect(quickPicks[2].title).toBe("Git Branches");
  });

  it("#25 the tag actions keep Merge in its own group; #22 no icons in the submenu", async () => {
    const { BranchesPopup } = await import("../providers/BranchesPopup");
    await new BranchesPopup({ getGitService: () => popupService(), runBranchAction: vi.fn() }, memento()).show();
    const pick = quickPicks[0];
    await pick.accept(pick.items.find((item: any) => item.group === "Tags"));
    await pick.accept(pick.items.find((item: any) => item.ref?.name === "v1.0"));
    const labels = quickPicks[1].items.map((item: any) => (item.kind === -1 ? "--" : item.label));
    expect(labels.slice(0, 5)).toEqual(["Checkout", "--", "Show Diff with Working Tree", "--", "Merge 'v1.0' into 'main'"]);
    expect(labels.some((label: string) => label.startsWith("$("))).toBe(false);
  });
});

describe("B7 provider", () => {
  beforeEach(() => vi.clearAllMocks());

  async function provider(service: any) {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const instance = new GitLogPanelProvider({ fsPath: "/extension" } as any, service) as any;
    const posted: any[] = [];
    instance._postMessage = (message: any) => posted.push(message);
    instance.refresh = vi.fn().mockResolvedValue(undefined);
    instance._refreshAfterMutation = vi.fn().mockResolvedValue(undefined);
    return { instance, posted };
  }

  it("#15 Rename opens GitNewBranchDialog (RENAME); renaming can unset the upstream", async () => {
    const dir = tempRepo();
    git(dir, "branch", "topic");
    git(dir, "config", "branch.topic.remote", ".");
    git(dir, "config", "branch.topic.merge", "refs/heads/main");
    const { GitService } = await import("../git/GitService");
    const { instance, posted } = await provider(new GitService(dir));
    await instance._handleMessage({ type: "rename-branch-dialog", name: "topic" });
    expect(posted).toContainEqual({ type: "show-git-dialog", dialog: { kind: "rename-branch", name: "topic", hasUpstream: true, roots: undefined } });
    await instance._handleMessage({ type: "rename-branch", oldName: "topic", newName: "renamed", unsetUpstream: true });
    expect(git(dir, "branch", "--list", "renamed")).toContain("renamed");
    expect(() => git(dir, "rev-parse", "--abbrev-ref", "renamed@{upstream}")).toThrow();
    expect(showInformationMessage).toHaveBeenCalledWith("Branch topic was renamed to renamed");
  });

  it("LA-23 New Tag on a commit is a question dialog in the webview", async () => {
    const { instance, posted } = await provider({ workspaceRoot: "/r", getOperationState: () => ({ type: "none" }) });
    await instance._handleMessage({ type: "new-tag-at-commit", hash: "0123456789abcdef" });
    expect(posted).toContainEqual({ type: "show-git-dialog", dialog: { kind: "new-tag-at-commit", hash: "0123456789abcdef" } });
  });

  it("B.15 New Worktree dialog, worktree-create with a new branch, Lock, Prune and the current flag", async () => {
    const dir = tempRepo();
    const { GitService } = await import("../git/GitService");
    const { instance, posted } = await provider(new GitService(dir));
    await instance._handleMessage({ type: "new-worktree-from-ref", ref: "main" });
    expect(posted).toContainEqual({
      type: "show-git-dialog",
      dialog: { kind: "new-worktree", ref: "main", parentPath: path.dirname(dir), projectBase: path.basename(dir) },
    });
    const location = path.join(path.dirname(dir), `${path.basename(dir)}-wt`);
    await instance._handleMessage({ type: "worktree-create", ref: "main", newBranch: "wt-branch", path: location });
    expect(git(location, "branch", "--show-current")).toBe("wt-branch");
    expect(executeCommand).toHaveBeenCalledWith("vscode.openFolder", { fsPath: location }, { forceNewWindow: true });

    await instance._handleMessage({ type: "worktree-lock", path: location, lock: true });
    let loaded = posted.filter((message) => message.type === "worktrees-loaded").pop();
    expect(loaded.worktrees.find((worktree: any) => worktree.locked)?.path).toBe(fs.realpathSync(location));
    expect(loaded.worktrees.find((worktree: any) => worktree.current)?.isMain).toBe(true);
    await instance._handleMessage({ type: "worktree-lock", path: location, lock: false });

    fs.rmSync(location, { recursive: true, force: true });
    showWarningMessage.mockResolvedValueOnce("Prune Worktrees");
    await instance._handleMessage({ type: "worktree-prune" });
    expect(showWarningMessage).toHaveBeenCalledWith("Prune Worktrees", { modal: true, detail: `Remove Git records for missing worktrees: \`${path.basename(location)}\`?` }, "Prune Worktrees");
    loaded = posted.filter((message) => message.type === "worktrees-loaded").pop();
    expect(loaded.worktrees).toHaveLength(1);
  });

  it("#34 Delete Remote Branch: the title first, then the question", async () => {
    const service = { workspaceRoot: "/r", getOperationState: () => ({ type: "none" }), git: vi.fn() };
    const { instance } = await provider(service);
    showWarningMessage.mockResolvedValueOnce(undefined);
    await instance._deleteRemoteBranches([{ remote: "origin", name: "release/1.0" }]);
    expect(showWarningMessage).toHaveBeenCalledWith("Delete Remote Branch", { modal: true, detail: "Delete remote branch origin/release/1.0?" }, "Delete");
    expect(service.git).not.toHaveBeenCalled();
  });

  it("#13 checkout of a remote branch and of a local one use GitCheckoutOperation's texts", async () => {
    const dir = tempRepo();
    git(dir, "branch", "other");
    git(dir, "remote", "add", "origin", dir);
    git(dir, "update-ref", "refs/remotes/origin/release", "HEAD");
    const { GitService } = await import("../git/GitService");
    const { instance } = await provider(new GitService(dir));
    await instance._handleMessage({ type: "checkout-branch", name: "other" });
    expect(showInformationMessage).toHaveBeenCalledWith("Checked out other");
    await instance._handleMessage({ type: "checkout-branch", name: "origin/release" });
    expect(showInformationMessage).toHaveBeenCalledWith("Checked out new branch release from origin/release");
  });

  it("#31 Run Git hooks: only with an executable pre-push hook", async () => {
    const dir = tempRepo();
    const { GitService } = await import("../git/GitService");
    const { prePushHookAvailable } = await import("../providers/GitLogPanelProvider");
    const service = new GitService(dir);
    expect(await prePushHookAvailable(service)).toBe(false);
    const hook = path.join(dir, ".git", "hooks", "pre-push");
    fs.writeFileSync(hook, "#!/bin/sh\nexit 0\n");
    expect(await prePushHookAvailable(service)).toBe(false);
    fs.chmodSync(hook, 0o755);
    expect(await prePushHookAvailable(service)).toBe(true);
  });

  it("#13 push notification names the pushed tags (with.single.tag / with.many.tags)", async () => {
    const remote = fs.mkdtempSync(path.join(os.tmpdir(), "b7-remote-"));
    git(remote, "init", "-q", "--bare");
    const dir = tempRepo();
    git(dir, "remote", "add", "origin", remote);
    git(dir, "push", "-q", "-u", "origin", "main");
    fs.writeFileSync(path.join(dir, "b.txt"), "b\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "second");
    git(dir, "tag", "-a", "v2.0", "-m", "v2.0");
    git(dir, "tag", "light");
    const { GitService } = await import("../git/GitService");
    const { pushAndDescribe, tagsToPush } = await import("../notifications");
    const service = new GitService(dir);
    expect(await tagsToPush(service, "origin", "--follow-tags", "main")).toEqual(["v2.0"]);
    expect((await tagsToPush(service, "origin", "--tags", "main")).sort()).toEqual(["light", "v2.0"]);
    expect(await pushAndDescribe(service, "origin", "main", false, false, "main", undefined, { tags: "--follow-tags" }))
      .toBe("Pushed 1 commit to origin/main, and tag v2.0 to origin");
    expect(await pushAndDescribe(service, "origin", "main", false, false, "main", undefined, { tags: "--tags" }))
      .toBe("Pushed tag light to origin");
  });

  it("#17 Clone: an empty or missing directory is accepted", async () => {
    const { CloneDialogPanel } = await import("../providers/CloneDialogPanel");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "b7-clone-"));
    expect(CloneDialogPanel.validateDirectory(dir)).toBeUndefined();
    expect(CloneDialogPanel.validateDirectory(path.join(dir, "missing"))).toBeUndefined();
    fs.writeFileSync(path.join(dir, "f"), "");
    expect(CloneDialogPanel.validateDirectory(dir)).toBe("The directory already exists and it is not empty");
    expect(CloneDialogPanel.validateDirectory("relative/path")).toBe("Invalid directory path");
  });
});

describe("B7 webview texts", () => {
  const source = fs.readFileSync(path.join(__dirname, "../webview/git-log/index.tsx"), "utf8");
  const css = fs.readFileSync(path.join(__dirname, "../webview/git-log/index.css"), "utf8");

  it("dialog labels and macOS button order follow IntelliJ", () => {
    // LA-22 / #28: new.branch.dialog.branch.name; #29 tag.name.label, reset.type, reset.commit.label
    for (const label of ["Branch Name:", "Tag Name:", "Current Branch:", "Reset Type:", "To Commit:", "Git Root:"]) {
      expect(source).toContain(`>${label}</`);
    }
    expect(source).not.toContain(">Branch name:</");
    // #10: Cancel before the primary button.
    expect(source).toMatch(/id="btn-cancel-push">Cancel<\/button>\s*<div class="push-split-button">/);
    expect(source).not.toMatch(/btn-apply-date-range">OK<\/button><button class="btn" id="btn-cancel-date-range"/);
    // #12 / #27 / #32
    expect(css).toMatch(/\.ij-cmd-label\[hidden\] \{\s*display: none;/);
    expect(css).toMatch(/\.op-btn \{\s*white-space: nowrap;/);
    expect(css).toMatch(/\.push-target \{\s*color: var\(--vscode-textLink-foreground[^}]*text-decoration: underline;/);
    // #33 / B3: Push Rejected, Edit all targets, Define remote per repository
    expect(source).toContain('title: "Push Rejected"');
    expect(source).toContain("Remember the update method and update silently in the future.");
    expect(source).toContain(">Edit all targets</button>");
    expect(source).toContain("data-define-remote=");
    // #16 Git Remotes, B.15 Worktrees tab
    expect(source).toContain(">Git Remotes</span>");
    expect(source).toContain("No linked worktrees");
    expect(source).toContain('okLabel: "Create and Open Worktree"');
  });

  it("the branches pane is a proportion splitter (vcs.branch.view.splitter.proportion, 0.3) that a narrow Log does not pin", () => {
    expect(source).toContain("refsSplitProportion: persistedUiState.refsSplitProportion || 0.3,");
    // The arrow keys start from the pane's actual width, which the CSS bounds may hold off the preferred proportion.
    expect(source).toMatch(/setupProportionSplitter\(\s*leftHandle,[\s\S]*?getRefsSplitBounds,\s*applyRefsSplit,\s*getActualRefsSplitProportion,/);
    expect(source).toMatch(/const apply = \(\) => \{[\s\S]*?syncRefsSplitAria\(\);[\s\S]*?_layoutResizeObserver\.observe\(branchPanel\);/);
    // A fixed width with !important would win over the drag (the Log narrower than 760px or 560px).
    expect(css).not.toMatch(/\.branch-panel \{[^}]*!important/);
    // The minimums are bounds of the width itself, so a resized Log or a restored proportion keeps them.
    expect(source).toContain("return `flex:0 0 auto;width:${width};min-width:${REFS_PANEL_MIN_WIDTH}px;max-width:${max}`;");
    expect(source).toContain("const max = `max(${REFS_PANEL_MIN_WIDTH}px, calc(100% - ${LOG_MIN_WIDTH + REFS_HANDLE_WIDTH}px))`;");
    expect(source).not.toContain("refsPanelWidth");
  });
});
