import { beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// D22-C: checkout / branch operations as GitCheckoutOperation & co. do them (real git).
//  #1 Overwrite with Remote is one `git checkout -B <name> --track <remote> --`; the retries
//     (Stash and Checkout, Discard Changes and Checkout) never delete the branch.
//  #4 / I7 Stash and Checkout runs inside GitPreservingProcess: the changes come back whatever the
//     checkout did, or the notification says where they are; HEAD tells whether it happened.
//  #6 / I6 several roots: the first fatal error ends the operation, the roots done are offered a rollback.
//  #7 Checkout and Rebase onto a detached HEAD.

// The window API returns thenables (the extension chains .then on some of them).
const showWarningMessage = vi.fn(async (..._args: any[]): Promise<any> => undefined);
const showErrorMessage = vi.fn(async (..._args: any[]): Promise<any> => undefined);
const showInformationMessage = vi.fn(async (..._args: any[]): Promise<any> => undefined);

vi.mock("vscode", () => ({
  window: {
    showWarningMessage,
    showErrorMessage,
    showInformationMessage,
    showQuickPick: vi.fn(),
    showInputBox: vi.fn(),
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
Object.assign(process.env, { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" });
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: ENV }).trim();
}
function tryGit(cwd: string, ...args: string[]): string | undefined {
  try { return git(cwd, ...args); } catch { return undefined; }
}
const read = (dir: string, file: string) => (fs.existsSync(path.join(dir, file)) ? fs.readFileSync(path.join(dir, file), "utf8") : null);
const write = (dir: string, file: string, text: string) => fs.writeFileSync(path.join(dir, file), text);
const headOf = (dir: string) => tryGit(dir, "symbolic-ref", "--short", "-q", "HEAD") ?? git(dir, "rev-parse", "HEAD");
const LINES = "1\n2\n3\n4\n5\n";

function tempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/** main with a.txt of five lines and b.txt. */
function repo(dir = tempDir("d22-branch-")): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  write(dir, "a.txt", LINES);
  write(dir, "b.txt", "b\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
  return dir;
}

/** `other` changes the first line of a.txt. */
function withOther(dir: string): string {
  git(dir, "checkout", "-q", "-b", "other");
  write(dir, "a.txt", LINES.replace("1\n", "other\n"));
  git(dir, "commit", "-qam", "other");
  git(dir, "checkout", "-q", "main");
  return git(dir, "rev-parse", "other");
}

/** origin/feature changes line 1 of a.txt; the local feature has an unpushed commit. */
function overwriteScenario(): { dir: string; remote: string; localOnly: string } {
  const dir = repo();
  git(dir, "remote", "add", "origin", dir);
  git(dir, "checkout", "-q", "-b", "tmp");
  write(dir, "a.txt", LINES.replace("1\n", "remote\n"));
  git(dir, "commit", "-qam", "remote");
  git(dir, "update-ref", "refs/remotes/origin/feature", "HEAD");
  const remote = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "main");
  git(dir, "branch", "-q", "-D", "tmp");
  git(dir, "checkout", "-q", "-b", "feature");
  write(dir, "local.txt", "my unpushed work\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "unpushed local work");
  const localOnly = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "main");
  return { dir, remote, localOnly };
}

async function provider(service: any) {
  const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
  const instance = new GitLogPanelProvider({ fsPath: "/extension" } as any, service) as any;
  instance._postMessage = () => true;
  instance.refresh = vi.fn().mockResolvedValue(undefined);
  instance._refreshAfterMutation = vi.fn().mockResolvedValue(undefined);
  return instance;
}

async function projectOf(dirs: string[]) {
  const { GitService } = await import("../git/GitService");
  const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
  const services = new Map(dirs.map((dir) => [dir, new GitService(dir)]));
  const first = services.get(dirs[0])!;
  const instance = new GitLogPanelProvider({ fsPath: "/extension" } as any, first, () => first) as any;
  instance._postMessage = () => true;
  instance.refresh = vi.fn().mockResolvedValue(undefined);
  instance._refreshAfterMutation = vi.fn().mockResolvedValue(undefined);
  instance.setProject(() => ({ base: path.dirname(dirs[0]), roots: dirs, service: (root: string) => services.get(root)! }));
  return { instance, run: (msg: any) => instance.runBranchActionInRoots(msg, dirs.map((dir) => services.get(dir)!)) };
}

const warnings = () => showWarningMessage.mock.calls.map((call) => String(call[0]));
const errors = () => showErrorMessage.mock.calls.map((call) => String(call[0]));
const infos = () => showInformationMessage.mock.calls.map((call) => String(call[0]));

describe("D22-C #1: Overwrite with Remote (`git checkout -B <name> --track <remote> --`)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("without local changes: the branch is moved to the remote one, checked out, tracking it", async () => {
    const { dir, remote } = overwriteScenario();
    const { GitService } = await import("../git/GitService");
    const instance = await provider(new GitService(dir));
    showWarningMessage.mockResolvedValueOnce("Overwrite with Remote");
    await instance._handleMessage({ type: "checkout-branch", name: "origin/feature" });
    expect(errors()).toEqual([]);
    expect(headOf(dir)).toBe("feature");
    expect(git(dir, "rev-parse", "feature")).toBe(remote);
    expect(git(dir, "config", "branch.feature.merge")).toBe("refs/heads/feature");
    expect(git(dir, "config", "branch.feature.remote")).toBe("origin");
    expect(infos()).toContain("Checked out new branch feature from origin/feature");
  });

  it("refused for untracked files: nothing changes, the branch keeps its unpushed commit", async () => {
    const { dir, localOnly } = overwriteScenario();
    git(dir, "checkout", "-q", "origin/feature");
    write(dir, "remote-only.txt", "x\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "adds remote-only");
    git(dir, "update-ref", "refs/remotes/origin/feature", "HEAD");
    git(dir, "checkout", "-q", "main");
    write(dir, "remote-only.txt", "untracked, in the way\n");
    const { GitService } = await import("../git/GitService");
    const instance = await provider(new GitService(dir));
    showWarningMessage.mockResolvedValueOnce("Overwrite with Remote");
    await instance._handleMessage({ type: "checkout-branch", name: "origin/feature" });
    expect(errors().some((text) => /untracked working tree files would be overwritten/.test(text))).toBe(true);
    expect(headOf(dir)).toBe("main");
    expect(git(dir, "rev-parse", "feature")).toBe(localOnly);
    expect(read(dir, "remote-only.txt")).toBe("untracked, in the way\n");
  });

  it("with local changes, Discard Changes and Checkout: only the files Git listed lose their changes; no branch deleted on the way", async () => {
    const { dir, remote } = overwriteScenario();
    write(dir, "a.txt", LINES.replace("5\n", "dirty\n")); // conflicts with origin/feature (a.txt differs)
    write(dir, "b.txt", "b, my unrelated change\n"); // does not prevent the checkout
    const { GitService } = await import("../git/GitService");
    const service = new GitService(dir);
    const deleteBranch = vi.spyOn(service, "deleteBranch");
    const instance = await provider(service);
    showWarningMessage.mockResolvedValueOnce("Overwrite with Remote").mockResolvedValueOnce("Discard Changes and Checkout");
    await instance._handleMessage({ type: "checkout-branch", name: "origin/feature" });
    expect(errors()).toEqual([]);
    expect(deleteBranch).not.toHaveBeenCalled();
    expect(headOf(dir)).toBe("feature");
    expect(git(dir, "rev-parse", "feature")).toBe(remote);
    expect(read(dir, "a.txt")).toBe(LINES.replace("1\n", "remote\n"));
    expect(read(dir, "b.txt")).toBe("b, my unrelated change\n");
    // The dialog listed the files the checkout would overwrite.
    expect(showWarningMessage.mock.calls[1][1]).toEqual(expect.objectContaining({ detail: "a.txt" }));
  });

  it("with local changes, Stash and Checkout: checked out, the changes merged back, the stash entry gone", async () => {
    const { dir, remote } = overwriteScenario();
    write(dir, "a.txt", LINES.replace("5\n", "dirty\n"));
    const { GitService } = await import("../git/GitService");
    const service = new GitService(dir);
    const deleteBranch = vi.spyOn(service, "deleteBranch");
    const instance = await provider(service);
    showWarningMessage.mockResolvedValueOnce("Overwrite with Remote").mockResolvedValueOnce("Stash and Checkout");
    await instance._handleMessage({ type: "checkout-branch", name: "origin/feature" });
    expect(errors()).toEqual([]);
    expect(deleteBranch).not.toHaveBeenCalled();
    expect(git(dir, "rev-parse", "feature")).toBe(remote);
    expect(read(dir, "a.txt")).toBe("remote\n2\n3\n4\ndirty\n");
    expect(git(dir, "stash", "list")).toBe("");
  });
});

describe("D22-C #4 / I7: Stash and Checkout restores the changes whatever the checkout did", () => {
  beforeEach(() => vi.clearAllMocks());

  it("the checkout fails after the stash (untracked file in the way): changes restored, HEAD unchanged, the failure told", async () => {
    const dir = repo();
    git(dir, "checkout", "-q", "-b", "other");
    write(dir, "a.txt", LINES.replace("1\n", "other\n"));
    write(dir, "new.txt", "other's\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "other");
    git(dir, "checkout", "-q", "main");
    write(dir, "a.txt", LINES.replace("5\n", "dirty\n"));
    const { GitService } = await import("../git/GitService");
    const service = new GitService(dir);
    // The untracked file appears once the first attempt was refused for a.txt.
    const checkout = service.checkoutBranch.bind(service);
    let attempts = 0;
    vi.spyOn(service, "checkoutBranch").mockImplementation(async (name, options) => {
      if (++attempts === 2) write(dir, "new.txt", "mine, untracked\n");
      return checkout(name, options);
    });
    const instance = await provider(service);
    showWarningMessage.mockResolvedValueOnce("Stash and Checkout");
    await instance._handleMessage({ type: "checkout-branch", name: "other" });
    expect(headOf(dir)).toBe("main");
    expect(read(dir, "a.txt")).toBe(LINES.replace("5\n", "dirty\n"));
    expect(read(dir, "new.txt")).toBe("mine, untracked\n");
    expect(git(dir, "stash", "list")).toBe("");
    expect(errors().some((text) => /^Checkout failed: .*untracked working tree files would be overwritten/s.test(text))).toBe(true);
  });

  it("someone else stashes during the checkout: our entry is restored (by its commit), theirs stays", async () => {
    const dir = repo();
    const other = withOther(dir);
    // Someone else's entry: a change of b.txt only.
    const theirs = (() => {
      write(dir, "b.txt", "theirs\n");
      const hash = git(dir, "stash", "create", "theirs");
      git(dir, "checkout", "--", "b.txt");
      return hash;
    })();
    write(dir, "a.txt", LINES.replace("5\n", "dirty\n"));
    const hook = path.join(dir, ".git", "hooks", "post-checkout");
    fs.writeFileSync(hook, `#!/bin/sh\ngit stash store -m theirs ${theirs}\n`);
    fs.chmodSync(hook, 0o755);
    const { GitService } = await import("../git/GitService");
    const instance = await provider(new GitService(dir));
    showWarningMessage.mockResolvedValueOnce("Stash and Checkout");
    await instance._handleMessage({ type: "checkout-branch", name: "other" });
    expect(errors()).toEqual([]);
    expect(git(dir, "rev-parse", "HEAD")).toBe(other);
    expect(read(dir, "a.txt")).toBe("other\n2\n3\n4\ndirty\n");
    expect(read(dir, "b.txt")).toBe("b\n"); // theirs was not applied
    expect(git(dir, "stash", "list", "--format=%H")).toBe(theirs);
  });

  it("a failing post-checkout hook without local changes: checked out, a warning, no 'Checkout failed'", async () => {
    const dir = repo();
    withOther(dir);
    const hook = path.join(dir, ".git", "hooks", "post-checkout");
    fs.writeFileSync(hook, "#!/bin/sh\necho 'hook says no' >&2\nexit 3\n");
    fs.chmodSync(hook, 0o755);
    const { GitService } = await import("../git/GitService");
    const instance = await provider(new GitService(dir));
    await instance._handleMessage({ type: "checkout-branch", name: "other" });
    expect(headOf(dir)).toBe("other");
    expect(errors()).toEqual([]);
    expect(infos()).toContain("Checked out other");
    expect(warnings().some((text) => /post-checkout hook failed: .*hook says no/s.test(text))).toBe(true);
  });

  it("Checkout Revision (detached) goes through the same smart checkout", async () => {
    const dir = repo();
    const other = withOther(dir);
    write(dir, "a.txt", LINES.replace("5\n", "dirty\n"));
    const { GitService } = await import("../git/GitService");
    const instance = await provider(new GitService(dir));
    showWarningMessage.mockResolvedValueOnce("Stash and Checkout");
    await instance._handleMessage({ type: "checkout-revision", reference: other.slice(0, 10) });
    expect(errors()).toEqual([]);
    expect(git(dir, "rev-parse", "HEAD")).toBe(other);
    expect(tryGit(dir, "symbolic-ref", "-q", "HEAD")).toBeUndefined();
    expect(read(dir, "a.txt")).toBe("other\n2\n3\n4\ndirty\n");
    expect(git(dir, "stash", "list")).toBe("");
  });
});

describe("D22-C #6 / I6: a branch operation of several roots stops at the first fatal error and offers a rollback", () => {
  beforeEach(() => vi.clearAllMocks());

  function roots(count: number): string[] {
    const base = tempDir("d22-roots-");
    return Array.from({ length: count }, (_, index) => {
      const dir = repo(path.join(base, `r${index}`));
      withOther(dir);
      return dir;
    });
  }

  it("checkout: the second root refuses (local changes, Cancel); Rollback checks the first one out back", async () => {
    const [a, b, c] = roots(3);
    write(b, "a.txt", LINES.replace("1\n", "dirty\n"));
    const { run } = await projectOf([a, b, c]);
    showWarningMessage.mockResolvedValueOnce(undefined); // b: local changes → Cancel
    showErrorMessage.mockResolvedValueOnce("Rollback");
    await run({ type: "checkout-branch", name: "other" });
    // GitBranchOperation: "However, checkout has succeeded for the following repository: r0 …"
    const dialog = showErrorMessage.mock.calls.find((call) => call[0] === "Could not checkout other");
    expect(dialog?.[1]).toEqual(expect.objectContaining({ modal: true, detail: expect.stringContaining("However, checkout has succeeded for the following repository:\nr0\nYou may rollback (checkout back to main) not to let branches diverge.") }));
    expect(dialog?.slice(2)).toEqual(["Rollback", "Don't Rollback"]);
    expect([headOf(a), headOf(b), headOf(c)]).toEqual(["main", "main", "main"]);
    expect(infos()).not.toContain("Checked out other");
  });

  it("checkout: Don't Rollback leaves the first root on the branch; the rest is not touched", async () => {
    const [a, b, c] = roots(3);
    write(b, "a.txt", LINES.replace("1\n", "dirty\n"));
    const { run } = await projectOf([a, b, c]);
    showWarningMessage.mockResolvedValueOnce(undefined);
    showErrorMessage.mockResolvedValueOnce("Don't Rollback");
    await run({ type: "checkout-branch", name: "other" });
    expect([headOf(a), headOf(b), headOf(c)]).toEqual(["other", "main", "main"]);
  });

  it("checkout of a remote branch: Rollback also deletes the branch it created", async () => {
    const [a, b] = roots(2);
    for (const dir of [a, b]) {
      git(dir, "remote", "add", "origin", dir);
      git(dir, "update-ref", "refs/remotes/origin/topic", "other");
    }
    write(b, "a.txt", LINES.replace("1\n", "dirty\n"));
    const { run } = await projectOf([a, b]);
    showWarningMessage.mockResolvedValueOnce(undefined);
    showErrorMessage.mockResolvedValueOnce("Rollback");
    await run({ type: "checkout-branch", name: "origin/topic" });
    expect(headOf(a)).toBe("main");
    expect(tryGit(a, "rev-parse", "--verify", "-q", "refs/heads/topic")).toBeUndefined();
  });

  it("checkout: the first root refuses: nothing else runs, no rollback question (audit #6)", async () => {
    const [a, b] = roots(2);
    write(a, "a.txt", LINES.replace("1\n", "dirty\n"));
    const { run } = await projectOf([a, b]);
    showWarningMessage.mockResolvedValueOnce(undefined);
    await run({ type: "checkout-branch", name: "other" });
    expect([headOf(a), headOf(b)]).toEqual(["main", "main"]);
    expect(showErrorMessage).not.toHaveBeenCalled();
  });

  it("checkout of a branch only some roots have: the others are skipped (refShouldBeValid = false), no rollback", async () => {
    const [a, b, c] = roots(3);
    git(a, "branch", "only-ac");
    git(c, "branch", "only-ac");
    const { run } = await projectOf([a, b, c]);
    await run({ type: "checkout-branch", name: "only-ac" });
    expect([headOf(a), headOf(b), headOf(c)]).toEqual(["only-ac", "main", "only-ac"]);
    expect(showErrorMessage).not.toHaveBeenCalled();
    expect(infos()).toContain("Checked out only-ac in r0, r2. Revision not found in r1");
  });

  it("delete branch: the second root fails; Rollback recreates it in the first one at its tip", async () => {
    const [a, b] = roots(2);
    const tip = git(a, "rev-parse", "other");
    git(b, "checkout", "-q", "other"); // the current branch cannot be deleted
    const { run } = await projectOf([a, b]);
    showErrorMessage.mockResolvedValueOnce("Rollback");
    await run({ type: "delete-branch", name: "other", force: false });
    const dialog = showErrorMessage.mock.calls.find((call) => call[0] === "Branch other wasn't deleted");
    expect(dialog?.[1]?.detail).toContain("However, branch deletion has succeeded for the following repository:\nr0\nYou may rollback (recreate other in these roots) not to let branches diverge.");
    expect(git(a, "rev-parse", "refs/heads/other")).toBe(tip);
    expect(infos().some((text) => text.startsWith("Deleted Branch"))).toBe(false);
  });

  it("merge: the second root fails; Rollback resets the first one to the commit before merging, keeping its local changes", async () => {
    const [a, b] = roots(2);
    const before = git(a, "rev-parse", "HEAD");
    write(a, "b.txt", "b, local\n");
    write(b, "a.txt", LINES.replace("1\n", "dirty\n")); // the merge would overwrite it
    const { run } = await projectOf([a, b]);
    showErrorMessage.mockResolvedValueOnce("Rollback");
    await run({ type: "merge-branch", name: "other" });
    const dialog = showErrorMessage.mock.calls.find((call) => call[0] === "Could Not Merge other");
    expect(dialog?.[1]?.detail).toContain("You may rollback (reset to the commit before merging) not to let branches diverge.");
    expect(git(a, "rev-parse", "HEAD")).toBe(before);
    expect(read(a, "b.txt")).toBe("b, local\n");
    expect(read(b, "a.txt")).toBe(LINES.replace("1\n", "dirty\n"));
  });
});

describe("D22-C I6: other operations of several roots", () => {
  beforeEach(() => vi.clearAllMocks());

  function roots(count: number): string[] {
    const base = tempDir("d22-roots2-");
    return Array.from({ length: count }, (_, index) => {
      const dir = repo(path.join(base, `r${index}`));
      withOther(dir);
      return dir;
    });
  }

  it("delete tag: the second root fails; Rollback recreates the tag (with its tag object) in the first", async () => {
    const [a, b] = roots(2);
    git(a, "tag", "-a", "-m", "release", "v1");
    const tagObject = git(a, "rev-parse", "refs/tags/v1");
    const { run } = await projectOf([a, b]); // b has no v1: deleting it fails
    showErrorMessage.mockResolvedValueOnce("Rollback");
    await run({ type: "delete-tag", name: "v1" });
    const dialog = showErrorMessage.mock.calls.find((call) => call[0] === "Tag v1 wasn't deleted");
    expect(dialog?.[1]?.detail).toContain("However, tag deletion has succeeded for the following repository:\nr0\nYou may rollback (recreate v1 in these roots) not to let tags diverge.");
    expect(git(a, "rev-parse", "refs/tags/v1")).toBe(tagObject);
  });

  it("rename: the second root fails; Rollback renames the first one back", async () => {
    const [a, b] = roots(2);
    git(b, "branch", "renamed"); // the new name is taken in b
    const { instance } = await projectOf([a, b]);
    showErrorMessage.mockResolvedValueOnce("Rollback");
    await instance._handleMessage({ type: "rename-branch", oldName: "other", newName: "renamed", roots: [a, b] }, undefined);
    const dialog = showErrorMessage.mock.calls.find((call) => call[0] === "Could not rename other to renamed");
    expect(dialog?.[1]?.detail).toContain("However, rename has succeeded for the following repository:\nr0\nYou may rollback (rename branch back to other) not to let branches diverge.");
    expect(tryGit(a, "rev-parse", "--verify", "-q", "refs/heads/other")).toBeDefined();
    expect(tryGit(a, "rev-parse", "--verify", "-q", "refs/heads/renamed")).toBeUndefined();
    expect(infos()).toContain("Rollback successful: Renamed back to other");
  });

  it("new branch dialog with Checkout: the second root fails; Rollback checks the first one out back and deletes the branch", async () => {
    const [a, b] = roots(2);
    git(b, "branch", "topic"); // `checkout -b topic` fails there
    const { instance } = await projectOf([a, b]);
    showErrorMessage.mockResolvedValueOnce("Rollback");
    await instance._handleMessage({ type: "create-branch-with-options", name: "topic", from: "other", checkout: true, overwrite: false, track: false, roots: [a, b] }, undefined);
    const dialog = showErrorMessage.mock.calls.find((call) => call[0] === "Could not checkout topic");
    expect(dialog?.[1]?.detail).toContain("You may rollback (checkout back to main, and delete topic) not to let branches diverge.");
    expect(headOf(a)).toBe("main");
    expect(tryGit(a, "rev-parse", "--verify", "-q", "refs/heads/topic")).toBeUndefined();
  });
});

describe("D22-C #7: Checkout and Rebase onto the current commit", () => {
  beforeEach(() => vi.clearAllMocks());

  it("on a branch: the target is checked out and rebased onto it", async () => {
    const dir = repo();
    git(dir, "checkout", "-q", "-b", "feature");
    write(dir, "f.txt", "f\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "feature work");
    git(dir, "checkout", "-q", "main");
    write(dir, "m.txt", "m\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "main work");
    const main = git(dir, "rev-parse", "main");
    const { GitService } = await import("../git/GitService");
    const instance = await provider(new GitService(dir));
    await instance._handleMessage({ type: "checkout-and-rebase", name: "feature" });
    expect(headOf(dir)).toBe("feature");
    expect(git(dir, "rev-parse", "feature~1")).toBe(main);
    expect(infos()).toContain("Rebase successful: Checked out feature and rebased it on main");
  });
});

describe("D22-C #8: squash only the commit created for the operation", () => {
  it("Amend Specific Commit + Run Rebase: the amend! commit folds into its target; the user's fixup! commits stay", async () => {
    const dir = repo();
    write(dir, "t.txt", "t\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "target");
    const target = git(dir, "rev-parse", "HEAD");
    write(dir, "t.txt", "t reviewed\n");
    git(dir, "commit", "-qam", "fixup! target");
    write(dir, "c.txt", "c\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "later");
    const { GitService } = await import("../git/GitService");
    const service = new GitService(dir);
    write(dir, "amended.txt", "x\n");
    git(dir, "add", ".");
    await service.createAmendFixup(target, "target, amended");
    const amend = git(dir, "rev-parse", "HEAD");
    await service.squashIntoCommit(target, amend, { useFixupMessage: true });
    expect(git(dir, "log", "--format=%s", "--reverse").split("\n")).toEqual(["init", "target, amended", "fixup! target", "later"]);
    expect(git(dir, "show", "--name-only", "--format=", "HEAD~2").split("\n").sort()).toEqual(["amended.txt", "t.txt"]);
  });

  it("Drop Selected Changes of an older commit keeps the user's squash! and amend! commits; of HEAD it amends HEAD", async () => {
    const dir = repo();
    write(dir, "x.txt", "x\n");
    write(dir, "y.txt", "y\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "feature");
    const target = git(dir, "rev-parse", "HEAD");
    write(dir, "x.txt", "x2\n");
    git(dir, "commit", "-qam", "squash! feature");
    write(dir, "z.txt", "z\n");
    write(dir, "w.txt", "w\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "amend! feature", "-m", "feature, reworded");
    const { GitService } = await import("../git/GitService");
    const service = new GitService(dir);
    await service.dropSelectedChanges(target, ["y.txt"]);
    expect(git(dir, "log", "--format=%s", "--reverse").split("\n")).toEqual(["init", "feature", "squash! feature", "amend! feature"]);
    expect(git(dir, "show", "--name-only", "--format=", "HEAD~2")).toBe("x.txt");
    // HEAD: amended in place (GitDropSelectedChangesOperation.dropViaAmend).
    await service.dropSelectedChanges(git(dir, "rev-parse", "HEAD"), ["w.txt"]);
    expect(git(dir, "log", "--format=%s", "--reverse").split("\n")).toEqual(["init", "feature", "squash! feature", "amend! feature"]);
    expect(git(dir, "show", "--name-only", "--format=", "HEAD")).toBe("z.txt");
  });
});
