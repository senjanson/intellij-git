import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const mocks = vi.hoisted(() => ({
  showWarningMessage: vi.fn(),
  showErrorMessage: vi.fn(),
  showInformationMessage: vi.fn(),
  executeCommand: vi.fn(),
  quickPicks: [] as any[],
}));

vi.mock("vscode", () => ({
  window: {
    showWarningMessage: mocks.showWarningMessage,
    showErrorMessage: mocks.showErrorMessage,
    showInformationMessage: mocks.showInformationMessage,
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
        onDidTriggerButton: () => undefined,
        onDidTriggerItemButton: () => undefined,
        accept(item: any) {
          pick.selectedItems = [item];
          return handlers.accept?.();
        },
      };
      mocks.quickPicks.push(pick);
      return pick;
    }),
  },
  commands: { executeCommand: mocks.executeCommand },
  workspace: { getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }) },
  EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} },
  Uri: { file: (fsPath: string) => ({ fsPath, path: fsPath }) },
  ProgressLocation: { Notification: 15 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  QuickPickItemKind: { Separator: -1, Default: 0 },
  QuickInputButtons: { Back: { back: true } },
  ThemeIcon: class { constructor(readonly id: string) {} },
}));

vi.mock("../git/ShelfManager", () => ({ ShelfManager: class { getEntries() { return []; } } }));
vi.mock("../git/ChangelistManager", () => ({ ChangelistManager: class { getAll() { return []; } } }));

import { GitService } from "../git/GitService";

const tempRoots: string[] = [];
function repo(): { root: string; git: (...args: string[]) => string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ijg-b1-"));
  tempRoots.push(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "T");
  git("config", "user.email", "t@example.com");
  git("config", "commit.gpgsign", "false");
  return { root, git };
}

afterAll(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.quickPicks.length = 0;
});

describe("D1 Rollback of a file staged without content (GitRollbackEnvironment NEW → rm --cached)", () => {
  it("keeps the content and makes the file unversioned; other files still roll back to the index", async () => {
    const { root, git } = repo();
    fs.writeFileSync(path.join(root, "tracked.txt"), "one\n");
    git("add", "tracked.txt");
    git("commit", "-qm", "base");
    fs.writeFileSync(path.join(root, "tracked.txt"), "two\n");
    fs.writeFileSync(path.join(root, "new-file.txt"), "keep me\n");
    const service = new GitService(root);
    await service.stageWithoutContent(["new-file.txt"]);
    expect(git("status", "--porcelain")).toContain(" A new-file.txt");

    await service.revertUnstagedFiles(["new-file.txt", "tracked.txt"]);

    expect(fs.readFileSync(path.join(root, "new-file.txt"), "utf8")).toBe("keep me\n");
    expect(fs.readFileSync(path.join(root, "tracked.txt"), "utf8")).toBe("one\n");
    expect(git("status", "--porcelain", "--untracked-files=all")).toBe("?? new-file.txt\n");
  });

  it("an added file with unstaged changes still rolls back to its staged content", async () => {
    const { root, git } = repo();
    fs.writeFileSync(path.join(root, "a.txt"), "staged\n");
    git("add", "a.txt");
    fs.writeFileSync(path.join(root, "a.txt"), "local\n");
    await new GitService(root).revertUnstagedFiles(["a.txt"]);
    expect(fs.readFileSync(path.join(root, "a.txt"), "utf8")).toBe("staged\n");
    expect(git("status", "--porcelain")).toBe("A  a.txt\n");
  });
});

describe("R-03 a fresh repository is on its unborn branch (Repository.isFresh)", () => {
  it("getBranches / getCurrentBranch / getCurrentBranchSync name the unborn branch", async () => {
    const { root } = repo();
    const service = new GitService(root);
    expect(await service.isFresh()).toBe(true);
    const { current, branches } = await service.getBranches();
    expect(current).toBe("main");
    expect(branches).toEqual([{ name: "main", current: true, ahead: 0, behind: 0, lastCommitHash: "" }]);
    expect(await service.getCurrentBranch()).toBe("main");
    expect((await service.getCurrentBranchSync()).branch).toBe("main");
  });

  it("a detached HEAD is still HEAD", async () => {
    const { root, git } = repo();
    git("commit", "-q", "--allow-empty", "-m", "one");
    git("checkout", "-q", "--detach");
    const service = new GitService(root);
    expect(await service.isFresh()).toBe(false);
    expect(await service.getCurrentBranch()).toBe("HEAD");
    expect((await service.getBranches()).current).toBe("HEAD");
  });
});

describe("blame --porcelain (GitAnnotationProvider)", () => {
  it("fills every line from the headers printed once per commit", async () => {
    const { root, git } = repo();
    fs.writeFileSync(path.join(root, "f.txt"), "a\nb\nc\n");
    git("add", "f.txt");
    git("commit", "-qm", "first");
    fs.writeFileSync(path.join(root, "f.txt"), "a\nB\nc\nd\n");
    git("commit", "-qam", "second");
    const service = new GitService(root);
    const blames = await service.getBlame("f.txt");
    expect(blames.map((line) => [line.lineNumber, line.summary, line.authorName, line.filename])).toEqual([
      [1, "first", "T", "f.txt"],
      [2, "second", "T", "f.txt"],
      [3, "first", "T", "f.txt"],
      [4, "second", "T", "f.txt"],
    ]);
    expect(blames[1].previousHash).toBe(blames[0].hash);
    expect(blames[0].previousHash).toBeUndefined();
  });
});

function popupService(branches: any[], current: string) {
  return {
    workspaceRoot: "/repo",
    isGitRepo: vi.fn().mockResolvedValue(true),
    getBranches: vi.fn().mockResolvedValue({ current, branches, tags: [{ name: "v1.0", hash: "abc" }] }),
    gitAllowNonZero: vi.fn().mockResolvedValue("abc1234\n"),
    getRecentCheckoutBranches: vi.fn().mockResolvedValue([]),
    getRemotes: vi.fn().mockResolvedValue(["origin"]),
    worktreeList: vi.fn().mockResolvedValue([]),
    getOperationState: vi.fn().mockReturnValue({ type: "none" }),
  } as any;
}

const memento = () => ({ get: (_key: string, fallback: unknown) => fallback, update: async () => undefined }) as any;

describe("Git Branches popup in a fresh repository / detached HEAD", () => {
  it("R-10 fresh: New Branch… and Checkout Tag or Revision… are disabled, Local > main is shown expanded", async () => {
    const { BranchesPopup } = await import("../providers/BranchesPopup");
    const runBranchAction = vi.fn();
    const service = popupService([{ name: "main", current: true, ahead: 0, behind: 0, lastCommitHash: "" }], "main");
    await new BranchesPopup({ getGitService: () => service, runBranchAction }, memento()).show();
    const pick = mocks.quickPicks[0];
    const newBranch = pick.items.find((item: any) => item.label === "$(add) New Branch…");
    const checkout = pick.items.find((item: any) => item.label === "Checkout Tag or Revision…");
    expect(newBranch).toMatchObject({ disabled: true, description: "Creating new branch is not possible before the first commit." });
    expect(checkout).toMatchObject({ disabled: true, description: "Checkout is not possible before the first commit." });
    await pick.accept(newBranch);
    expect(pick.hide).not.toHaveBeenCalled();
    expect(runBranchAction).not.toHaveBeenCalled();
    const labels = pick.items.map((item: any) => item.label);
    expect(labels.slice(labels.indexOf("Local") + 1, labels.indexOf("Local") + 2)).toEqual(["$(check) main"]);

    // GitSingleRefAction: every action of the branch is disabled before the first commit.
    await pick.accept(pick.items.find((item: any) => item.ref?.name === "main"));
    const actions = mocks.quickPicks[1];
    expect(actions.placeholder).toBe("Action is not possible before the first commit.");
    expect(actions.items.filter((item: any) => item.kind !== -1).every((item: any) => item.disabled)).toBe(true);
  });

  it("R-14 detached: no group holds the current branch, so Local, Remote and Tags start collapsed", async () => {
    const { BranchesPopup } = await import("../providers/BranchesPopup");
    const service = popupService([
      { name: "main", current: false, ahead: 0, behind: 0, lastCommitHash: "abc" },
      { name: "origin/main", current: false, remote: "origin", ahead: 0, behind: 0 },
    ], "HEAD");
    await new BranchesPopup({ getGitService: () => service, runBranchAction: vi.fn() }, memento()).show();
    const pick = mocks.quickPicks[0];
    expect(pick.items.filter((item: any) => item.group).map((item: any) => item.group)).toEqual(["Local", "Remote", "Tags"]);
    expect(pick.items.some((item: any) => item.ref)).toBe(false);
    expect(pick.items.find((item: any) => item.label === "$(add) New Branch…").disabled).toBeUndefined();
  });

  it("a branch that is current keeps Local expanded", async () => {
    const { BranchesPopup } = await import("../providers/BranchesPopup");
    const service = popupService([{ name: "main", current: true, ahead: 0, behind: 0, lastCommitHash: "abc" }], "main");
    await new BranchesPopup({ getGitService: () => service, runBranchAction: vi.fn() }, memento()).show();
    const pick = mocks.quickPicks[0];
    expect(pick.items.filter((item: any) => item.group).map((item: any) => item.group)).toEqual(["Tags"]);
    expect(pick.items.some((item: any) => item.ref?.name === "main")).toBe(true);
  });
});

function logService(overrides: Record<string, unknown> = {}) {
  return {
    workspaceRoot: "/work/repo",
    getOperationState: vi.fn().mockReturnValue({ type: "none" }),
    getBranches: vi.fn().mockResolvedValue({ branches: [], tags: [], current: "main" }),
    getRemotes: vi.fn().mockResolvedValue(["origin"]),
    getConfiguredPushRemote: vi.fn().mockResolvedValue(undefined),
    getAheadCommits: vi.fn().mockResolvedValue([]),
    git: vi.fn().mockResolvedValue("6357ccc1aaaabbbbccccddddeeeeffff00001111\n"),
    ...overrides,
  } as any;
}

async function logProvider(service: any) {
  const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
  const provider = new GitLogPanelProvider({ fsPath: "/extension" } as any, service) as any;
  const posted: any[] = [];
  provider._postMessage = (message: any) => posted.push(message);
  return { provider, posted };
}

describe("Push dialog for a fresh repository and a detached HEAD", () => {
  it("R-04 fresh: the dialog opens with 'Empty repository' instead of an error", async () => {
    const service = logService({
      getBranches: vi.fn().mockResolvedValue({ current: "main", tags: [], branches: [{ name: "main", current: true, ahead: 0, behind: 0, lastCommitHash: "" }] }),
    });
    const { provider, posted } = await logProvider(service);
    await provider.openPushDialog(service);
    expect(mocks.showErrorMessage).not.toHaveBeenCalled();
    expect(posted).toContainEqual(expect.objectContaining({ type: "push-preview-loaded", branch: "main", emptyRepository: true, commits: [] }));
  });

  it("R-06 detached: pushes the 8-character hash to a new 'detached' branch, numbered from 2 when taken (UniqueNameGenerator)", async () => {
    const hash = "6357ccc1aaaabbbbccccddddeeeeffff00001111";
    const service = logService({
      getBranches: vi.fn().mockResolvedValue({
        current: "HEAD", tags: [],
        branches: [{ name: "origin/detached", current: false, remote: "origin", ahead: 0, behind: 0 }],
      }),
    });
    const { provider, posted } = await logProvider(service);
    await provider.openPushDialog(service);
    expect(mocks.showErrorMessage).not.toHaveBeenCalled();
    expect(service.git).toHaveBeenCalledWith(["rev-parse", "HEAD"]);
    expect(service.getAheadCommits).toHaveBeenCalledWith("origin", "6357ccc1", "detached2", hash);
    expect(posted).toContainEqual(expect.objectContaining({
      type: "push-preview-loaded", remote: "origin", branch: "6357ccc1", remoteBranch: "detached2", upToHash: hash, detached: true,
    }));
  });
});

function sequencerService(state: string, conflicts = 0) {
  return {
    getOperationState: () => ({ type: state }),
    getConflictFiles: vi.fn(async () => Array.from({ length: conflicts }, (_, i) => ({ path: `f${i}` }))),
    getStatus: vi.fn(),
    stageFiles: vi.fn().mockResolvedValue(undefined),
    rebaseContinue: vi.fn().mockResolvedValue(undefined),
  } as any;
}

const nothingToMerge = new Error("You must edit all merge conflicts and then\nmark them as resolved using git add");

describe("rebase stops (GitRebaseProcess)", () => {
  it("R-08 a rebase that stops without conflicts is 'Rebase stopped for editing' with Continue / Abort", async () => {
    const { reportSequencerResult } = await import("../providers/sequencerNotifications");
    mocks.showInformationMessage.mockResolvedValue("Continue");
    expect(await reportSequencerResult(sequencerService("rebase"), "Rebase")).toBe("Rebase stopped for editing");
    expect(mocks.showInformationMessage).toHaveBeenCalledWith("Rebase stopped for editing", "Continue", "Abort");
    await vi.waitFor(() => expect(mocks.executeCommand).toHaveBeenCalledWith("intellijGit.rebaseContinue"));
    mocks.showInformationMessage.mockReset();
    expect(await reportSequencerResult(sequencerService("none"), "Rebase")).toBe("Rebase successful");
  });

  it("R-07 unstaged changes in tracked files: 'Continue rebase failed' with Stage and Retry / Show Files / Abort", async () => {
    const { reportSequencerResult } = await import("../providers/sequencerNotifications");
    const service = sequencerService("rebase");
    service.getStatus.mockResolvedValue({ staged: [], unstaged: [{ path: "a.txt", status: "modified" }, { path: "gone.txt", status: "deleted" }] });
    mocks.showErrorMessage.mockResolvedValueOnce("Stage and Retry");
    const message = await reportSequencerResult(service, "Rebase", nothingToMerge);
    expect(message).toBe("Continue rebase failed: There are unstaged changes in tracked files preventing rebase from continuing");
    expect(mocks.showErrorMessage).toHaveBeenCalledWith(message, "Stage and Retry", "Show Files", "Abort");
    // Not partially staged: nothing is staged until the user asks.
    expect(service.rebaseContinue).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(mocks.executeCommand).toHaveBeenCalledWith("intellijGit.rebaseContinue"));
    expect(service.stageFiles).toHaveBeenCalledWith(["a.txt", "gone.txt"]);

    mocks.showErrorMessage.mockResolvedValueOnce("Show Files");
    await reportSequencerResult(service, "Rebase", nothingToMerge);
    await vi.waitFor(() => expect(mocks.showInformationMessage).toHaveBeenCalledWith("Tracked Files with Unstaged Changes", { modal: true, detail: "a.txt\ngone.txt" }));
  });

  it("R-07 partially staged files are staged and the rebase retried once (tryStagePartiallyStaged)", async () => {
    const { reportSequencerResult } = await import("../providers/sequencerNotifications");
    const service = sequencerService("rebase");
    service.getStatus.mockResolvedValue({ staged: [{ path: "a.txt", status: "modified" }], unstaged: [{ path: "a.txt", status: "modified" }] });
    service.rebaseContinue.mockRejectedValueOnce(nothingToMerge);
    mocks.showErrorMessage.mockResolvedValue(undefined);
    const message = await reportSequencerResult(service, "Rebase", nothingToMerge);
    expect(service.stageFiles).toHaveBeenCalledTimes(1);
    expect(service.rebaseContinue).toHaveBeenCalledTimes(1);
    // The retry failed the same way: now the notification, without another retry.
    expect(message).toMatch(/^Continue rebase failed/);
  });
});

describe("environment: Git executable (GitExecutableProblemHandlers)", () => {
  it("reports a missing Git, a Git that cannot run and a version older than GitVersion.MIN", async () => {
    const { checkGitExecutable } = await import("../gitExecutable");
    const enoent = async () => { throw Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" }); };
    // GitNotInstalledException: Default handler adds the hint, the Mac handler shows Cannot Run Git.
    expect(await checkGitExecutable(enoent, "git", "linux")).toBe("Git is not installed. Install Git and add it to the PATH.");
    expect(await checkGitExecutable(enoent, "git", "darwin")).toBe("Cannot Run Git. Git is not installed");
    expect(await checkGitExecutable(async () => { throw Object.assign(new Error("x"), { code: 69, stderr: "You have not agreed to the Xcode license agreements. Run 'sudo xcodebuild -license'" }); }))
      .toMatch(/^Accept XCode\/iOS License to Run Git/);
    expect(await checkGitExecutable(async () => "git version 2.9.5\n")).toMatch(/^Unsupported Git Version 2\.9\.5\. At least 2\.(17\.0|19\.2) is required$/);
    expect(await checkGitExecutable(async () => "git version 2.39.5 (Apple Git-154)\n")).toBeUndefined();
    expect(mocks.showErrorMessage).toHaveBeenCalledTimes(4);
    expect(mocks.showErrorMessage).toHaveBeenCalledWith("Git is not installed. Install Git and add it to the PATH.", "Configure…");
    expect(mocks.showErrorMessage).toHaveBeenCalledWith("Cannot Run Git. Git is not installed");
  });

  it("a configured path that is wrong reports the reason (getPrettyErrorMessage)", async () => {
    const { gitExecutableProblem } = await import("../gitExecutable");
    // NoSuchFileException: git.executable.error.file.not.found
    expect(gitExecutableProblem({ code: "ENOENT" }, "/opt/nogit/bin/git", "darwin"))
      .toEqual({ title: "Git is not installed", description: "No such file: /opt/nogit/bin/git", configure: false });
    // git.executable.unknown.error.message (text of the shared IntelliJ for the same path).
    expect(gitExecutableProblem({ code: "EACCES" }, "/usr/local", "darwin", "/work/repo").description)
      .toBe('Failed to start Git process: Cannot run program "/usr/local" (in directory "/work/repo"): Exec failed, error: 13 (Permission denied)');
    expect(gitExecutableProblem({ code: 1, stderr: "ls: illegal option -- -\n" }, "/bin/ls", "linux"))
      .toEqual({ title: "Git is not installed", description: "ls: illegal option -- -", configure: true });
    expect(gitExecutableProblem({ versionOutput: "-c core.quotepath=false -c log.showSignature=false version\n" }, "/bin/echo", "darwin").description)
      .toBe("Unsupported format of git --version output: -c core.quotepath=false -c log.showSignature=false version");
  });
});

describe("R-09 FileStatusStore: unannotatable files for the Annotate enablement", () => {
  it("lists unversioned and added files", async () => {
    const { FileStatusStore } = await import("../providers/FileStatusDecorations");
    const store = new FileStatusStore();
    store.update("/r", [{ path: "added.txt", status: "added", staged: true }], [
      { path: "new.txt", status: "untracked", staged: false },
      { path: "mod.txt", status: "modified", staged: false },
    ]);
    expect(mocks.executeCommand).toHaveBeenCalledWith("setContext", "intellijGit.unannotatableResources", ["/r/added.txt", "/r/new.txt"]);
  });
});
