import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// A project of several Git roots: one Git Log, Push dialog, branches popup and
// Update Project for all of them (VcsLogManager, VcsPushDialog,
// GitBranchesTreeMultiRepoModel, GitUpdateProcess).
const mocks = vi.hoisted(() => ({
  info: [] as string[],
  errors: [] as string[],
  warnings: [] as string[],
  infoAnswer: undefined as string | undefined,
  quickPicks: [] as any[],
  inputAnswer: undefined as string | undefined,
}));
vi.mock("vscode", () => ({
  window: {
    showInformationMessage: async (message: string) => { mocks.info.push(message); return mocks.infoAnswer; },
    showErrorMessage: async (message: string) => { mocks.errors.push(message); return undefined; },
    showWarningMessage: async (message: string) => { mocks.warnings.push(message); return undefined; },
    showInputBox: async () => mocks.inputAnswer,
    withProgress: async (_options: unknown, task: () => unknown) => task(),
    createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
    createQuickPick: () => {
      const pick: any = {
        items: [], selectedItems: [], buttons: [],
        show() {}, hide() {}, dispose() {},
        onDidAccept() {}, onDidChangeValue() {}, onDidHide() {}, onDidTriggerButton() {}, onDidTriggerItemButton() {},
      };
      mocks.quickPicks.push(pick);
      return pick;
    },
  },
  workspace: { getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }) },
  commands: { executeCommand: async () => undefined },
  ProgressLocation: { Notification: 15 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  QuickPickItemKind: { Separator: -1, Default: 0 },
  QuickInputButtons: { Back: { back: true } },
  ThemeIcon: class { constructor(readonly id: string) {} },
  Uri: { joinPath: (...parts: any[]) => ({ fsPath: parts.map((part) => (typeof part === "string" ? part : part.fsPath ?? "")).join("/") }) },
}));

import { GitService } from "../git/GitService";
import { commonCurrentBranch, getRootSync, joinRootLogs, setRootSync, type ProjectRoots } from "../git/projectRoots";
import { skippedRootsText, updateProject } from "../updateProject";
import type { CommitInfo } from "../types";

let base: string;
let ws: string;
let a: string;
let b: string;
let services: Map<string, GitService>;

beforeAll(() => {
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

let tick = 0;
function commit(dir: string, file: string, content: string, message: string): void {
  fs.writeFileSync(path.join(dir, file), content);
  git(dir, "add", "-A");
  const date = `2026-10-0${1 + Math.floor(tick / 50)}T10:${String(tick++ % 50).padStart(2, "0")}:00Z`;
  execFileSync("git", ["commit", "-qm", message], {
    cwd: dir, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
}

/** A repository with a bare origin; main pushed, then one unpushed commit when `ahead`. */
function repo(name: string, ahead: boolean): string {
  const dir = path.join(ws, name);
  const remote = path.join(base, "remotes", `${name}.git`);
  git(base, "init", "-q", "--bare", "-b", "main", remote);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "remote", "add", "origin", remote);
  commit(dir, `${name}.txt`, `${name}\n`, `Initial commit of ${name}`);
  git(dir, "branch", "shared");
  git(dir, "branch", `${name}-only`);
  git(dir, "push", "-q", "-u", "origin", "main");
  if (ahead) commit(dir, `${name}.txt`, `${name}\nmore\n`, `Unpushed change in ${name}`);
  return dir;
}

function project(sync = false): ProjectRoots {
  return {
    base: ws,
    roots: [a, b],
    service: (root) => services.get(root)!,
    executeOnAllRoots: () => sync,
  };
}

function memento(values: Record<string, unknown> = {}) {
  return {
    get: (key: string, fallback?: unknown) => (key in values ? values[key] : fallback),
    update: async (key: string, value: unknown) => { values[key] = value; },
    values,
  } as any;
}

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "multi-root-b3-")));
  ws = path.join(base, "ws");
  fs.mkdirSync(path.join(base, "remotes"), { recursive: true });
  fs.mkdirSync(ws);
  tick = 0;
  a = repo("a", true);
  b = repo("b", false);
  services = new Map([[a, new GitService(a)], [b, new GitService(b)]]);
  mocks.info = [];
  mocks.errors = [];
  mocks.warnings = [];
  mocks.infoAnswer = undefined;
  mocks.quickPicks = [];
  mocks.inputAnswer = undefined;
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

async function logProvider(sync = false) {
  const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
  const active = services.get(a)!;
  const provider = new GitLogPanelProvider({ fsPath: "/extension" } as any, active, () => active) as any;
  provider.setProject(() => project(sync));
  // The log of several roots takes the project as its identity.
  provider._syncWorkspaceRootState(false);
  const posted: any[] = [];
  provider._view = { visible: true, webview: { postMessage: (msg: any) => { posted.push(msg); return Promise.resolve(true); } } };
  provider._webviewReady = true;
  const last = (type: string) => [...posted].reverse().find((msg) => msg.type === type);
  return { provider, posted, last };
}

describe("several roots", () => {
  it("VcsLogMultiRepoJoiner joins the roots' logs by commit time, keeping each root's order", () => {
    const c = (hash: string, commitTimestamp: number) => ({ hash, commitTimestamp }) as CommitInfo;
    const joined = joinRootLogs([
      { root: "/a", commits: [c("a3", 30), c("a1", 10)] },
      { root: "/b", commits: [c("b4", 40), c("b2", 20), c("b0", 0)] },
    ]);
    expect(joined.map((commit) => `${commit.root}:${commit.hash}`)).toEqual(["/b:b4", "/a:a3", "/b:b2", "/a:a1", "/b:b0"]);
    expect(commonCurrentBranch(["main", "main"])).toBe("main");
    expect(commonCurrentBranch(["main", "dev"])).toBeUndefined();
    expect(commonCurrentBranch(["HEAD", "HEAD"])).toBeUndefined();
    expect(skippedRootsText([{ name: "b", reason: "no tracked branch" }])).toBe("b was skipped (no tracked branch)");
    expect(skippedRootsText([{ name: "b", reason: "x" }, { name: "c", reason: "x" }])).toBe("Skipped 2 repositories: b, c (x)");
  });

  it("the Git Log shows the commits of every root with their root, filters by root and branch, and runs a commit's actions in its root", async () => {
    const { provider, last } = await logProvider();
    await provider._handleMessage({ type: "fetch-log", filter: {} });
    const log = last("git-log-loaded");
    expect(log.commits.map((commit: CommitInfo) => `${path.basename(commit.root!)}:${commit.subject}`)).toEqual([
      "b:Initial commit of b", "a:Unpushed change in a", "a:Initial commit of a",
    ]);
    // VcsLogRootFilter: only `b`.
    await provider._handleMessage({ type: "fetch-log", filter: { roots: [b] } });
    expect(last("git-log-loaded").commits.map((commit: CommitInfo) => commit.subject)).toEqual(["Initial commit of b"]);
    // A branch only `a` has leaves `b` out instead of failing.
    await provider._handleMessage({ type: "fetch-log", filter: { branch: ["a-only"] } });
    expect(last("git-log-loaded").commits.map((commit: CommitInfo) => commit.subject)).toEqual(["Initial commit of a"]);

    // The details of `b`'s commit come from `b` although `a` is the active repository.
    await provider._handleMessage({ type: "fetch-log", filter: {} });
    const bCommit = last("git-log-loaded").commits.find((commit: CommitInfo) => commit.root === b);
    await provider._handleMessage({ type: "fetch-commit-detail", hash: bCommit.hash, requestId: 7 });
    expect(last("commit-detail-loaded")).toMatchObject({ requestId: 7, commit: { hash: bCommit.hash } });
    expect(last("commit-detail-loaded").files.map((file: { path: string }) => file.path)).toEqual(["b.txt"]);

    await provider.refresh();
    expect(last("log-roots").roots).toEqual([{ path: a, name: "a", color: 0 }, { path: b, name: "b", color: 1 }]);
  });

  it("a hash that is a commit of two roots acts in the row's repository (repositoryRoot), else it is refused", async () => {
    // `b` becomes a clone of `a`: the same commits (hashes) in two roots.
    fs.rmSync(b, { recursive: true, force: true });
    git(base, "clone", "-q", a, b);
    services.set(b, new GitService(b));
    const { provider, last } = await logProvider();
    await provider._handleMessage({ type: "fetch-log", filter: {} });
    const initial = last("git-log-loaded").commits.filter((commit: CommitInfo) => commit.subject === "Initial commit of a");
    expect(initial.map((commit: CommitInfo) => commit.root).sort()).toEqual([a, b]);
    expect(initial[0].hash).toBe(initial[1].hash);
    const headA = git(a, "rev-parse", "HEAD");
    // The row of `b`: only `b` moves.
    await provider._handleMessage({ type: "reset-to-commit", hash: initial[0].hash, mode: "mixed", repositoryRoot: b });
    expect(git(b, "rev-parse", "HEAD")).toBe(initial[0].hash);
    expect(git(a, "rev-parse", "HEAD")).toBe(headA);
    // D20: without the row's repository (an older webview) the repository is not known: refused,
    // neither the current one nor the last root loaded is guessed.
    git(b, "reset", "-q", headA);
    await provider._handleMessage({ type: "fetch-log", filter: {} });
    await provider._handleMessage({ type: "reset-to-commit", hash: initial[0].hash, mode: "mixed" });
    expect(git(a, "rev-parse", "HEAD")).toBe(headA);
    expect(git(b, "rev-parse", "HEAD")).toBe(headA);
    expect(mocks.errors.at(-1)).toMatch(/is in several repositories \(a, b\)/);
  });

  it("D20: a branch named like a hash in both clones is not taken for a commit of several roots", async () => {
    fs.rmSync(b, { recursive: true, force: true });
    git(base, "clone", "-q", a, b);
    services.set(b, new GitService(b));
    for (const root of [a, b]) git(root, "branch", "c0ffee12");
    const { provider, posted, last } = await logProvider();
    await provider._handleMessage({ type: "fetch-log", filter: {} });
    posted.length = 0;
    // Only commits count (an object lookup): the branch of both clones is not "a commit of a and b".
    await provider._handleMessage({ type: "fetch-branches-containing", hash: "c0ffee12" });
    expect(last("branches-containing-loaded").hash).toBe("c0ffee12");
    expect(last("branches-containing-loaded").branches).toContain("c0ffee12");
    // A commit of both clones without the row's repository is still refused (no branches are answered).
    const shared = git(a, "rev-parse", "HEAD~1");
    await provider._handleMessage({ type: "fetch-branches-containing", hash: shared.slice(0, 10) });
    expect(last("branches-containing-loaded")).toMatchObject({ hash: shared.slice(0, 10), branches: [] });
    await provider._handleMessage({ type: "fetch-branches-containing", hash: shared.slice(0, 10), repositoryRoot: b });
    expect(last("branches-containing-loaded").branches.length).toBeGreaterThan(0);
  });

  it("the Push dialog lists every repository; the current one, the committed ones or (all roots) those with commits are checked", async () => {
    const { provider, last } = await logProvider();
    await provider.openPushDialog(services.get(a)!);
    let preview = last("project-push-preview-loaded");
    expect(preview.repositories.map((repo: any) => [repo.name, repo.branch, repo.remote, repo.remoteBranch, repo.commits.length, repo.checked]))
      .toEqual([["a", "main", "origin", "main", 1, true], ["b", "main", "origin", "main", 0, false]]);
    // Commit and Push…: the committed repositories.
    await provider.openPushDialog(services.get(a)!, undefined, [services.get(a)!, services.get(b)!]);
    expect(last("project-push-preview-loaded").repositories.map((repo: any) => repo.checked)).toEqual([true, true]);

    const synced = await logProvider(true);
    await synced.provider.openPushDialog(services.get(b)!);
    preview = synced.last("project-push-preview-loaded");
    // PushController.shouldSelectNodeAfterLoad: with sync, a repository without commits is unchecked.
    expect(preview.repositories.map((repo: any) => repo.checked)).toEqual([true, false]);

    commit(b, "b.txt", "b\nmore\n", "Unpushed change in b");
    await provider._handleMessage({
      type: "execute-project-push",
      pushes: [a, b].map((root) => ({ root, remote: "origin", branch: "main", targetBranch: "main", setUpstream: false })),
      force: false,
    });
    expect(git(a, "status", "-sb")).toBe("## main...origin/main");
    expect(git(b, "status", "-sb")).toBe("## main...origin/main");
    expect(mocks.info).toContain("Push successful: a: Pushed 1 commit to origin/main\nb: Pushed 1 commit to origin/main");
  });

  it("多根 Rebase：在第一个停下的根结束，Continue 后再 rebase 其余的根（GitRebaseProcess.doRebase）", async () => {
    for (const dir of [a, b]) {
      git(dir, "checkout", "-q", "-b", "side");
      commit(dir, "c.txt", "side\n", "Side");
      git(dir, "checkout", "-q", "main");
      commit(dir, "c.txt", "main\n", "Main");
    }
    const { provider } = await logProvider(true);
    await provider.runBranchActionInRoots({ type: "rebase-onto", name: "side" }, [services.get(a)!, services.get(b)!]);
    expect(await services.get(a)!.isRebaseInProgress()).toBe(true);
    expect(await services.get(b)!.isRebaseInProgress()).toBe(false);
    expect(git(b, "log", "-1", "--format=%s")).toBe("Main");
    fs.writeFileSync(path.join(a, "c.txt"), "resolved\n");
    git(a, "add", "c.txt");
    execFileSync("git", ["rebase", "--continue"], { cwd: a, env: { ...process.env, GIT_EDITOR: "true" } });
    const { reportSequencerResult } = await import("../providers/sequencerNotifications");
    await reportSequencerResult(services.get(a)!, "Rebase");
    await vi.waitFor(async () => expect(await services.get(b)!.isRebaseInProgress()).toBe(true));
  });

  it("branch operations on all roots create and rename a branch in every root with one dialog", async () => {
    const { provider, last } = await logProvider(true);
    await provider.runBranchActionInRoots({ type: "create-branch-dialog" }, [services.get(a)!, services.get(b)!]);
    expect(last("show-git-dialog").dialog).toEqual({ kind: "new-branch", from: undefined, roots: [a, b] });
    await provider._handleMessage({
      type: "create-branch-with-options", name: "together", checkout: true, overwrite: false, track: false, roots: [a, b],
    });
    expect(git(a, "branch", "--show-current")).toBe("together");
    expect(git(b, "branch", "--show-current")).toBe("together");
    expect(mocks.info).toEqual(["Checked out new branch together from HEAD"]);
    // GitRenameBranchAction: one GitNewBranchDialog (RENAME) for the roots.
    await provider.runBranchActionInRoots({ type: "rename-branch-dialog", name: "shared" }, [services.get(a)!, services.get(b)!]);
    expect(last("show-git-dialog").dialog).toEqual({ kind: "rename-branch", name: "shared", hasUpstream: false, roots: [a, b] });
    await provider._handleMessage({ type: "rename-branch", oldName: "shared", newName: "renamed", roots: [a, b] });
    for (const root of [a, b]) expect(git(root, "branch", "--list", "renamed")).toContain("renamed");
    expect(mocks.info).toContain("Branch shared was renamed to renamed");
  });

  it("the branches popup lists the repositories and their common branches, and warns when the branches diverged", async () => {
    const { BranchesPopup } = await import("../providers/BranchesPopup");
    const state = memento();
    const host = {
      getGitService: () => services.get(a)!,
      runBranchAction: vi.fn(),
      runBranchActionInRoots: vi.fn(),
      project: () => project(state.values["intellijGit.rootSync"] !== "DONT_SYNC"),
    };
    await new BranchesPopup(host, state).show();
    // DvcsBranchSyncPolicyUpdateNotifier: one branch everywhere, no submodules: sync on, and said so.
    expect(getRootSync(state)).toBe("SYNC");
    expect(mocks.info).toContain("Branch Operations Are Executed on All Roots");
    let labels = mocks.quickPicks[0].items.map((item: any) => item.label);
    expect(labels).toContain("$(repo) a");
    expect(labels).toContain("$(repo) b");
    expect(labels).toContain("Common Local Branches");
    expect(labels).not.toContain("New Worktree…");
    expect(labels.some((label: string) => label.includes("a-only"))).toBe(false);
    expect(labels).toContain("$(check) main");
    expect(labels[0]).not.toContain("diverged");

    // A common branch's action runs in every root.
    const pick = mocks.quickPicks[0];
    const shared = pick.items.find((item: any) => item.label === "$(git-branch) shared");
    expect(shared).toBeDefined();

    git(b, "checkout", "-q", "shared");
    await new BranchesPopup(host, state).show();
    labels = mocks.quickPicks[1].items.map((item: any) => item.label);
    expect(labels[0]).toBe("$(warning) Branches have diverged");

    // Without sync: the active repository's branches, with the repositories listed.
    await setRootSync(state, "DONT_SYNC");
    await new BranchesPopup(host, state).show();
    labels = mocks.quickPicks[2].items.map((item: any) => item.label);
    expect(labels).toContain("$(repo) b");
    expect(labels).toContain("Local");
    expect(labels).not.toContain("Common Local Branches");
  });

  it("Update Project rebases every root, stashing and restoring local changes, and skips a root without a tracked branch", async () => {
    const other = path.join(base, "other-a");
    git(base, "clone", "-q", path.join(base, "remotes", "a.git"), other);
    commit(other, "remote.txt", "remote\n", "Remote change in a");
    git(other, "push", "-q", "origin", "main");
    fs.writeFileSync(path.join(a, "a.txt"), "a\nmore\nlocal\n");
    git(b, "branch", "--unset-upstream");
    const shelve = vi.fn();
    // C12: GitUpdateInfoAsLog opens the "Update Info" tab of the updated ranges after the update.
    const showUpdateInfo = vi.fn();
    const result = await updateProject({
      roots: [{ service: services.get(a)!, name: "a" }, { service: services.get(b)!, name: "b" }],
      method: "rebase",
      saveChangesPolicy: "stash",
      sync: false,
      shelve,
      viewCommits: vi.fn(),
      showUpdateInfo,
    });
    expect(result).toBe("success");
    expect(git(a, "log", "--format=%s").split("\n")).toEqual(["Unpushed change in a", "Remote change in a", "Initial commit of a"]);
    // GitPreservingProcess: the local change is back and the stash is gone.
    expect(fs.readFileSync(path.join(a, "a.txt"), "utf8")).toBe("a\nmore\nlocal\n");
    expect(git(a, "stash", "list")).toBe("");
    expect(shelve).not.toHaveBeenCalled();
    expect(mocks.errors).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mocks.info).toContain("1 file updated in 1 commit: b was skipped (no tracked branch)");
    expect(showUpdateInfo).toHaveBeenCalledTimes(1);
    expect(showUpdateInfo.mock.calls[0][0].map((range: any) => range.service.workspaceRoot)).toEqual([a]);

    // "Execute Branch Operations on All Roots": a root without a tracked branch stops the update.
    const before = git(a, "rev-parse", "HEAD");
    expect(await updateProject({
      roots: [{ service: services.get(a)!, name: "a" }, { service: services.get(b)!, name: "b" }],
      method: "merge", saveChangesPolicy: "shelve", sync: true, shelve,
    })).toBe("not-ready");
    expect(mocks.errors.pop()).toContain("main in b has no tracked branch");
    expect(git(a, "rev-parse", "HEAD")).toBe(before);
  });

  it("Update Project restores the stash it saved by hash, even when another stash was pushed on top meanwhile", async () => {
    const other = path.join(base, "other-a");
    git(base, "clone", "-q", path.join(base, "remotes", "a.git"), other);
    commit(other, "remote.txt", "remote\n", "Remote change in a");
    git(other, "push", "-q", "origin", "main");
    fs.writeFileSync(path.join(a, "a.txt"), "a\nmore\nlocal\n");
    const service = services.get(a)!;
    const original = service.git.bind(service);
    // Something else stashes during the update (after the save, before the restore).
    vi.spyOn(service, "git").mockImplementation(async (args: string[], ...rest: any[]) => {
      if (args[0] === "rebase") {
        fs.writeFileSync(path.join(a, "other.txt"), "someone else\n");
        git(a, "stash", "push", "-q", "-u", "-m", "unrelated");
      }
      return original(args, ...rest);
    });
    const result = await updateProject({
      roots: [{ service, name: "a" }], method: "rebase", saveChangesPolicy: "stash", sync: false, shelve: vi.fn(),
    });
    expect(result).toBe("success");
    // The update's own stash came back; the unrelated one is still stashed and not applied.
    expect(fs.readFileSync(path.join(a, "a.txt"), "utf8")).toBe("a\nmore\nlocal\n");
    expect(fs.existsSync(path.join(a, "other.txt"))).toBe(false);
    expect(git(a, "stash", "list", "--format=%s")).toBe("On main: unrelated");
    expect(mocks.warnings).toEqual([]);
  });

  it("popSavedStash restores and drops its own stash when another stash is pushed between the lookup and the drop", async () => {
    const { popSavedStash } = await import("../updateProject");
    // An unrelated stash entry, kept aside to be stored in the middle of the restore.
    fs.writeFileSync(path.join(a, "other.txt"), "someone else\n");
    git(a, "stash", "push", "-q", "-u", "-m", "unrelated");
    const unrelated = git(a, "rev-parse", "refs/stash");
    git(a, "stash", "drop", "-q");
    fs.writeFileSync(path.join(a, "a.txt"), "a\nmore\nlocal\n");
    git(a, "stash", "push", "-q", "-m", "mine");
    const mine = git(a, "rev-parse", "refs/stash");
    const service = services.get(a)!;
    const original = service.git.bind(service);
    let raced = false;
    vi.spyOn(service, "git").mockImplementation(async (args: string[], ...rest: any[]) => {
      // stash@{n} was looked up; now someone else stashes before it is popped/dropped.
      if (!raced && args[0] === "stash" && (args[1] === "pop" || args[1] === "drop")) {
        raced = true;
        git(a, "stash", "store", "-m", "On main: unrelated", unrelated);
      }
      return original(args, ...rest);
    });
    await popSavedStash(service, mine);
    expect(raced).toBe(true);
    expect(fs.readFileSync(path.join(a, "a.txt"), "utf8")).toBe("a\nmore\nlocal\n");
    expect(fs.existsSync(path.join(a, "other.txt"))).toBe(false);
    expect(git(a, "stash", "list", "--format=%H %s")).toBe(`${unrelated} On main: unrelated`);
    expect(mocks.warnings).toEqual([]);
  });

  it("popSavedStash refuses a stash that is gone instead of popping stash@{0}", async () => {
    const { popSavedStash } = await import("../updateProject");
    fs.writeFileSync(path.join(a, "a.txt"), "first\n");
    git(a, "stash", "push", "-q", "-m", "first");
    const gone = git(a, "rev-parse", "refs/stash");
    git(a, "stash", "drop", "-q");
    fs.writeFileSync(path.join(a, "a.txt"), "second\n");
    git(a, "stash", "push", "-q", "-m", "second");
    await expect(popSavedStash(services.get(a)!, gone)).rejects.toThrow(/not found/);
    expect(git(a, "stash", "list", "--format=%s")).toBe("On main: second");
  });

  it("Update Project merges with a shelved local change and restores it", async () => {
    const other = path.join(base, "other-a");
    git(base, "clone", "-q", path.join(base, "remotes", "a.git"), other);
    commit(other, "remote.txt", "remote\n", "Remote change in a");
    git(other, "push", "-q", "origin", "main");
    // A staged change: GitMergeUpdater.isSaveNeeded.
    fs.writeFileSync(path.join(a, "a.txt"), "a\nmore\nlocal\n");
    git(a, "add", "a.txt");
    const shelved: string[][] = [];
    const { ShelfManager } = await import("../git/ShelfManager");
    const result = await updateProject({
      roots: [{ service: services.get(a)!, name: "a" }],
      method: "merge",
      saveChangesPolicy: "shelve",
      sync: false,
      shelve: async (service, files, name) => {
        shelved.push(files);
        expect(name).toMatch(/^Uncommitted changes before Update at /);
        const shelf = new ShelfManager(service, service.workspaceRoot);
        const entry = await shelf.shelveFiles(files, name);
        return { restore: () => shelf.unshelve(entry.id) };
      },
    });
    expect(result).toBe("success");
    expect(shelved).toEqual([["a.txt"]]);
    expect(fs.existsSync(path.join(a, "remote.txt"))).toBe(true);
    expect(fs.readFileSync(path.join(a, "a.txt"), "utf8")).toBe("a\nmore\nlocal\n");
  });
});
