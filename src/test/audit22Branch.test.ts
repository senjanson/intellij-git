import { beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// Audit 22: branch checkout paths of the Log / Branches popup ("checkout-branch").

// D22-C: the window API returns thenables (notifyConflicts chains .then on showWarningMessage).
const showWarningMessage = vi.fn(async (..._args: any[]): Promise<any> => undefined);
const showErrorMessage = vi.fn(async (..._args: any[]): Promise<any> => undefined);
const showInformationMessage = vi.fn(async (..._args: any[]): Promise<any> => undefined);

vi.mock("vscode", () => ({
  window: {
    showWarningMessage,
    showErrorMessage,
    showInformationMessage,
    showQuickPick: vi.fn(),
    withProgress: vi.fn(async (_options: unknown, task: () => unknown) => task()),
    createStatusBarItem: vi.fn(() => ({ show: vi.fn(), hide: vi.fn(), dispose: vi.fn() })),
  },
  commands: { executeCommand: vi.fn() },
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

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: ENV }).trim();
}
function tryGit(cwd: string, ...args: string[]): string | undefined {
  try { return git(cwd, ...args); } catch { return undefined; }
}

function tempRepo(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit22-branch-")));
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
  return dir;
}

async function provider(service: any) {
  const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
  const instance = new GitLogPanelProvider({ fsPath: "/extension" } as any, service) as any;
  instance._postMessage = () => true;
  instance.refresh = vi.fn().mockResolvedValue(undefined);
  instance._refreshAfterMutation = vi.fn().mockResolvedValue(undefined);
  return instance;
}

/** main + dirty a.txt; local `feature` with an unpushed commit; origin/feature with another a.txt. */
function overwriteScenario(): { dir: string; localOnly: string } {
  const dir = tempRepo();
  Object.assign(process.env, { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" });
  git(dir, "remote", "add", "origin", dir);
  git(dir, "checkout", "-q", "-b", "tmp");
  fs.writeFileSync(path.join(dir, "a.txt"), "remote\n");
  git(dir, "commit", "-qam", "remote");
  git(dir, "update-ref", "refs/remotes/origin/feature", "HEAD");
  git(dir, "checkout", "-q", "main");
  git(dir, "branch", "-q", "-D", "tmp");
  git(dir, "checkout", "-q", "-b", "feature");
  fs.writeFileSync(path.join(dir, "local.txt"), "my unpushed work\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "unpushed local work");
  const localOnly = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "main");
  fs.writeFileSync(path.join(dir, "a.txt"), "dirty\n");
  return { dir, localOnly };
}

describe("audit22: checkout-branch", () => {
  beforeEach(() => vi.clearAllMocks());

  it("Overwrite with Remote + local changes, then Cancel: the local branch (and its unpushed commit) is gone, nothing was checked out", async () => {
    const { dir, localOnly } = overwriteScenario();
    const { GitService } = await import("../git/GitService");
    const instance = await provider(new GitService(dir));
    showWarningMessage
      .mockResolvedValueOnce("Overwrite with Remote") // "A local branch 'feature' already exists"
      .mockResolvedValueOnce(undefined); // "You have local changes that would be overwritten by checkout"
    await instance._handleMessage({ type: "checkout-branch", name: "origin/feature" });
    console.log("warnings:", JSON.stringify(showWarningMessage.mock.calls.map((call) => call[0])));
    console.log("HEAD:", git(dir, "symbolic-ref", "--short", "HEAD"));
    console.log("feature:", tryGit(dir, "rev-parse", "--verify", "-q", "refs/heads/feature") ?? "<deleted>");
    console.log("refs containing the unpushed commit:", JSON.stringify(git(dir, "for-each-ref", "--contains", localOnly, "--format=%(refname)")));
    // IntelliJ (`git checkout -B feature origin/feature --`, GitCheckoutOperation withReset) is atomic:
    // a checkout refused because of local changes leaves `feature` where it was.
    expect(tryGit(dir, "rev-parse", "--verify", "-q", "refs/heads/feature")).toBe(localOnly);
  });

  // D22-C: the audit's expectation (a.txt "dirty", `feature` unchanged) only holds when the smart
  // checkout fails; IntelliJ's smart checkout (stash, `checkout -B`, unstash) succeeds here: the
  // user chose to overwrite `feature` with the remote branch, and the unstash of a.txt, changed on
  // both sides, conflicts. So: the checkout happened, the changes come back (with the conflict,
  // reported by the Conflicts notification) and their stash entry is kept, as `git stash pop` does.
  it("Overwrite with Remote + local changes, then Stash and Checkout: checked out, changes back with the conflict, stash kept (not lost)", async () => {
    const { dir } = overwriteScenario();
    const remote = git(dir, "rev-parse", "refs/remotes/origin/feature");
    const { GitService } = await import("../git/GitService");
    const instance = await provider(new GitService(dir));
    showWarningMessage
      .mockResolvedValueOnce("Overwrite with Remote")
      .mockResolvedValueOnce("Stash and Checkout");
    await instance._handleMessage({ type: "checkout-branch", name: "origin/feature" });
    console.log("errors:", JSON.stringify(showErrorMessage.mock.calls.map((call) => call[0])));
    console.log("HEAD:", git(dir, "symbolic-ref", "--short", "HEAD"), "a.txt:", JSON.stringify(fs.readFileSync(path.join(dir, "a.txt"), "utf8")));
    console.log("stash list:", JSON.stringify(git(dir, "stash", "list")));
    expect(showErrorMessage).not.toHaveBeenCalled();
    expect(git(dir, "symbolic-ref", "--short", "HEAD")).toBe("feature");
    expect(git(dir, "rev-parse", "refs/heads/feature")).toBe(remote);
    expect(fs.readFileSync(path.join(dir, "a.txt"), "utf8")).toContain("dirty");
    expect(git(dir, "stash", "list")).toContain("Uncommitted changes before Checkout");
    expect(showWarningMessage.mock.calls.map((call) => call[0])).toContain(
      "Conflicts were not resolved during unstash. Unstash is not complete, you have unresolved merges in your working tree.",
    );
  });

  it("checkout of a branch that no longer exists but names a directory: `git checkout docs` silently reverts docs/", async () => {
    const dir = tempRepo();
    fs.mkdirSync(path.join(dir, "docs"));
    fs.writeFileSync(path.join(dir, "docs", "guide.md"), "orig\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "docs");
    // The branch the popup/Log still lists was deleted meanwhile (terminal, another window, another worktree).
    git(dir, "branch", "docs");
    git(dir, "branch", "-D", "docs");
    fs.writeFileSync(path.join(dir, "docs", "guide.md"), "orig\nhours of unsaved-to-git work\n");
    const { GitService } = await import("../git/GitService");
    const instance = await provider(new GitService(dir));
    await instance._handleMessage({ type: "checkout-branch", name: "docs" });
    console.log("info:", JSON.stringify(showInformationMessage.mock.calls.map((call) => call[0])));
    console.log("errors:", JSON.stringify(showErrorMessage.mock.calls.map((call) => call[0])));
    console.log("docs/guide.md now:", JSON.stringify(fs.readFileSync(path.join(dir, "docs", "guide.md"), "utf8")));
    // IntelliJ runs `git checkout docs --` (GitImpl.checkout endOptions): "invalid reference", nothing changes.
    expect(fs.readFileSync(path.join(dir, "docs", "guide.md"), "utf8")).toBe("orig\nhours of unsaved-to-git work\n");
  });

  it("Checkout and Rebase onto the current commit in detached HEAD: reports success, the branch is not rebased", async () => {
    const dir = tempRepo();
    git(dir, "checkout", "-q", "-b", "feature");
    fs.writeFileSync(path.join(dir, "f.txt"), "f\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "feature work");
    git(dir, "checkout", "-q", "main");
    fs.writeFileSync(path.join(dir, "m.txt"), "m\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "main work");
    const detachedAt = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "-q", "--detach", "HEAD");
    const featureBefore = git(dir, "rev-parse", "feature");
    const { GitService } = await import("../git/GitService");
    const instance = await provider(new GitService(dir));
    await instance._handleMessage({ type: "checkout-and-rebase", name: "feature" });
    console.log("info:", JSON.stringify(showInformationMessage.mock.calls.map((call) => call[0])));
    console.log("errors:", JSON.stringify(showErrorMessage.mock.calls.map((call) => call[0])));
    console.log("feature before/after:", featureBefore.slice(0, 8), git(dir, "rev-parse", "feature").slice(0, 8), "contains detached commit:", !!tryGit(dir, "merge-base", "--is-ancestor", detachedAt, "feature") || tryGit(dir, "merge-base", "--is-ancestor", detachedAt, "feature") === "");
    // IntelliJ GitBrancherImpl.rebaseOnCurrent: `git rebase HEAD feature` (HEAD resolved before switching).
    expect(tryGit(dir, "merge-base", "--is-ancestor", detachedAt, "feature")).toBe("");
  });

  // D22-C: the audit's scenario changes a.txt on both sides, so even a correct unstash conflicts
  // and keeps its entry (`git stash pop`); the changes here are on different lines of a.txt.
  it("Stash and Checkout, the checkout switches but a post-checkout hook exits 1: checked out, changes restored, stash empty", async () => {
    const dir = tempRepo();
    fs.writeFileSync(path.join(dir, "a.txt"), "1\n2\n3\n4\n5\n");
    git(dir, "commit", "-qam", "lines");
    git(dir, "checkout", "-q", "-b", "other");
    fs.writeFileSync(path.join(dir, "a.txt"), "other\n2\n3\n4\n5\n");
    git(dir, "commit", "-qam", "other");
    git(dir, "checkout", "-q", "main");
    fs.writeFileSync(path.join(dir, "a.txt"), "1\n2\n3\n4\ndirty\n");
    const hook = path.join(dir, ".git", "hooks", "post-checkout");
    fs.writeFileSync(hook, "#!/bin/sh\necho 'git-lfs: smudge failed' >&2\nexit 1\n");
    fs.chmodSync(hook, 0o755);
    const { GitService } = await import("../git/GitService");
    const instance = await provider(new GitService(dir));
    showWarningMessage.mockResolvedValueOnce("Stash and Checkout");
    await instance._handleMessage({ type: "checkout-branch", name: "other" });
    console.log("errors:", JSON.stringify(showErrorMessage.mock.calls.map((call) => call[0])));
    console.log("HEAD:", git(dir, "symbolic-ref", "--short", "HEAD"), "a.txt:", JSON.stringify(fs.readFileSync(path.join(dir, "a.txt"), "utf8")), "stash:", JSON.stringify(git(dir, "stash", "list")));
    // IntelliJ smart checkout (GitPreservingProcess.execute) loads the saved changes whatever the operation did.
    expect(git(dir, "stash", "list")).toBe("");
    expect(git(dir, "symbolic-ref", "--short", "HEAD")).toBe("other");
    expect(fs.readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("other\n2\n3\n4\ndirty\n");
    // HEAD moved: the checkout succeeded; the hook's failure is a warning, not "Checkout failed".
    expect(showErrorMessage).not.toHaveBeenCalled();
    expect(showWarningMessage.mock.calls.map((call) => String(call[0])).some((text) => /post-checkout hook failed: .*smudge failed/s.test(text))).toBe(true);
  });

  it("Execute Branch Operations on All Roots: checkout refused in the first root still checks out the others (roots diverge)", async () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit22-roots-")));
    const make = (name: string) => {
      const dir = path.join(base, name);
      fs.mkdirSync(dir);
      git(dir, "init", "-q", "-b", "main");
      fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
      git(dir, "add", ".");
      git(dir, "commit", "-qm", "init");
      git(dir, "checkout", "-q", "-b", "feature");
      fs.writeFileSync(path.join(dir, "a.txt"), "feature\n");
      git(dir, "commit", "-qam", "feature");
      git(dir, "checkout", "-q", "main");
      return dir;
    };
    const a = make("a");
    const b = make("b");
    fs.writeFileSync(path.join(a, "a.txt"), "dirty\n"); // a cannot switch without its changes
    const { GitService } = await import("../git/GitService");
    const services = new Map([[a, new GitService(a)], [b, new GitService(b)]]);
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const instance = new GitLogPanelProvider({ fsPath: "/extension" } as any, services.get(a)!, () => services.get(a)!) as any;
    instance._postMessage = () => true;
    instance.refresh = vi.fn().mockResolvedValue(undefined);
    instance._refreshAfterMutation = vi.fn().mockResolvedValue(undefined);
    instance.setProject(() => ({ base, roots: [a, b], service: (root: string) => services.get(root)! }));
    showWarningMessage.mockResolvedValueOnce(undefined); // a: "You have local changes …" -> Cancel
    await instance.runBranchActionInRoots({ type: "checkout-branch", name: "feature" }, [services.get(a)!, services.get(b)!]);
    const branchOf = (dir: string) => git(dir, "symbolic-ref", "--short", "HEAD");
    console.log("a:", branchOf(a), "b:", branchOf(b));
    // IntelliJ GitCheckoutOperation: the first fatal error ends the operation (while !fatalErrorHappened),
    // and repositories already switched are offered a rollback.
    expect(branchOf(b)).toBe(branchOf(a));
  });
});
