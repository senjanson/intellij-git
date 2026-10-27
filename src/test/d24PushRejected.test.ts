import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// D24 #2 (I3/I6): a rejected push of the current branch is updated (GitRejectedPushUpdateDialog →
// Merge / Rebase → pull) and pushed again. The branch checked out was checked before the dialog;
// while it was open the user checked out main: the pull merges origin/feature into whatever is
// checked out — it must be checked again in the repository's lock, right before the pull (with no
// unfinished operation, GitUpdateProcess.isUpdateNotReady), and the repository skipped otherwise.
// Real Git: an origin, the clone `a` (feature ahead locally, behind origin/feature), `b`.

const messages = { info: [] as string[], warnings: [] as string[], errors: [] as string[] };
vi.mock("vscode", () => ({
  window: {
    showWarningMessage: vi.fn(async (message: string) => { messages.warnings.push(message); return undefined; }),
    showInformationMessage: vi.fn(async (message: string) => { messages.info.push(message); return undefined; }),
    showErrorMessage: vi.fn(async (message: string) => { messages.errors.push(message); return undefined; }),
    setStatusBarMessage: vi.fn(),
    withProgress: async (_options: unknown, task: (progress: unknown) => unknown) => task({ report() {} }),
  },
  commands: { executeCommand: vi.fn() },
  workspace: {
    getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback, update: vi.fn() }),
    textDocuments: [],
  },
  ConfigurationTarget: { Global: 1 },
  ProgressLocation: { Notification: 15, Window: 10 },
  Uri: { joinPath: () => ({ fsPath: "/x" }), file: (fsPath: string) => ({ fsPath }) },
  EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} },
  ThemeIcon: class {},
}));

let base: string;
let origin: string;
let a: string;
let b: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const commit = (cwd: string, file: string, content: string, message: string) => {
  fs.writeFileSync(path.join(cwd, file), content);
  git(cwd, "add", file);
  git(cwd, "commit", "-qm", message);
};

beforeAll(() => {
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
  });
});

beforeEach(() => {
  messages.info.length = 0; messages.warnings.length = 0; messages.errors.length = 0;
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-d24-push-")));
  origin = path.join(base, "origin.git");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  const seed = path.join(base, "seed");
  git(base, "clone", "-q", origin, seed);
  git(seed, "config", "commit.gpgsign", "false");
  commit(seed, "f.txt", "f\n", "Initial");
  git(seed, "push", "-q", "origin", "main");
  git(seed, "checkout", "-q", "-b", "feature");
  commit(seed, "feature.txt", "feature\n", "Feature");
  git(seed, "push", "-q", "-u", "origin", "feature");
  a = path.join(base, "a");
  b = path.join(base, "b");
  git(base, "clone", "-q", origin, a);
  git(base, "clone", "-q", origin, b);
  for (const clone of [a, b]) {
    git(clone, "config", "commit.gpgsign", "false");
    git(clone, "config", "pull.rebase", "false");
  }
  git(a, "checkout", "-q", "feature");
  commit(a, "local.txt", "local\n", "Local feature change");
  // origin/feature moves on: a's push of feature is rejected.
  commit(seed, "remote.txt", "remote\n", "Remote feature change");
  git(seed, "push", "-q", "origin", "feature");
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

async function logProvider(project: boolean) {
  const { GitService } = await import("../git/GitService");
  const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
  const services = new Map([[a, new GitService(a)], [b, new GitService(b)]]);
  const provider: any = new GitLogPanelProvider({ fsPath: "/extension" } as any, services.get(a)!);
  provider.refresh = vi.fn(async () => undefined);
  provider._postMessage = () => undefined;
  if (project) provider._project = () => ({ base, roots: [a, b], service: (root: string) => services.get(root)!, executeOnAllRoots: () => false });
  return { provider, service: services.get(a)! };
}

const mainLog = () => git(a, "log", "--format=%s", "main");

describe("D24 #2: the branch checked out changes while the Push Rejected dialog is open", () => {
  it("several roots: main checked out meanwhile — the repository is skipped and said so; main is not merged into", async () => {
    const { provider } = await logProvider(true);
    const before = mainLog();
    provider.openGitDialog = vi.fn(async () => {
      git(a, "checkout", "-q", "main");
      queueMicrotask(() => provider._updateOptionsAnswer({ method: "merge", dontShowAgain: false }));
      return true;
    });
    await provider._handleMessage({
      type: "execute-project-push",
      pushes: [{ root: a, remote: "origin", branch: "feature", targetBranch: "feature", setUpstream: false }],
      force: false,
    });
    expect(provider.openGitDialog).toHaveBeenCalledTimes(1);
    expect(mainLog()).toBe(before);
    expect(git(a, "branch", "--show-current")).toBe("main");
    expect(messages.warnings.join("\n")).toMatch(/a: Push to origin\/feature was rejected; not updated: "feature" is no longer the current branch/);
  });

  it("several roots, nothing changed (the control): updated and pushed again", async () => {
    const { provider } = await logProvider(true);
    provider.openGitDialog = vi.fn(async () => {
      queueMicrotask(() => provider._updateOptionsAnswer({ method: "merge", dontShowAgain: false }));
      return true;
    });
    await provider._handleMessage({
      type: "execute-project-push",
      pushes: [{ root: a, remote: "origin", branch: "feature", targetBranch: "feature", setUpstream: false }],
      force: false,
    });
    expect(git(a, "rev-parse", "feature")).toBe(git(a, "rev-parse", "origin/feature"));
    expect(git(a, "log", "--format=%s", "origin/feature")).toMatch(/Remote feature change/);
    expect(messages.info.join("\n")).toMatch(/Push successful/);
  });

  it("one root: main checked out after the check but before the pull got the lock — main is not merged into", async () => {
    const { provider } = await logProvider(false);
    const { withRepositoryLock } = await import("../git/repositoryLock");
    const before = mainLog();
    let release!: () => void;
    let held: Promise<void> | undefined;
    provider.openGitDialog = vi.fn(async () => {
      // Another operation holds the repository; the update after the dialog waits for it, and that
      // operation checks out main.
      let taken!: () => void;
      const started = new Promise<void>((resolve) => (taken = resolve));
      held = withRepositoryLock(a, "Git checkout", async () => {
        taken();
        await new Promise<void>((resolve) => (release = resolve));
        git(a, "checkout", "-q", "main");
      });
      await started;
      queueMicrotask(() => provider._updateOptionsAnswer({ method: "merge", dontShowAgain: false }));
      setTimeout(() => release(), 400);
      return true;
    });
    await provider._handleMessage({
      type: "execute-push", remote: "origin", branch: "feature", force: false, setUpstream: false,
      upstream: "origin/feature", targetBranch: "feature",
    });
    await held;
    expect(provider.openGitDialog).toHaveBeenCalledTimes(1);
    expect(mainLog()).toBe(before);
    expect(messages.errors.join("\n")).toMatch(/Cannot update: "feature" is no longer the current branch/);
  });

  it("one root, a merge stopped on conflicts meanwhile: not updated (unfinished merge), nothing else changes", async () => {
    const { service } = await logProvider(false);
    const { UpdateNotReadyError } = await import("../git/GitService");
    git(a, "checkout", "-q", "-b", "side", "main");
    commit(a, "f.txt", "side\n", "Side");
    git(a, "checkout", "-q", "feature");
    commit(a, "f.txt", "feature\n", "Feature f");
    try { git(a, "merge", "side"); } catch { /* conflict */ }
    const head = git(a, "rev-parse", "HEAD");
    await expect(service.pullWithFlags("origin", "feature", [], { currentBranch: "feature" })).rejects.toBeInstanceOf(UpdateNotReadyError);
    await expect(service.pullWithFlags("origin", "feature", [], { currentBranch: "feature" })).rejects.toThrow(/You have unfinished merge/);
    expect(git(a, "rev-parse", "HEAD")).toBe(head);
  });

  it("the Pull dialog / Merge dialog / Rebase dialog named feature; main was checked out while it was open: nothing is done to main", async () => {
    const { provider } = await logProvider(false);
    git(a, "fetch", "-q", "origin");
    git(a, "checkout", "-q", "main");
    const before = mainLog();
    await provider._handleMessage({ type: "pull-with-options", remote: "origin", branch: "feature", options: [], into: "feature" });
    expect(mainLog()).toBe(before);
    await provider._handleMessage({ type: "merge-branch-with-strategy", name: "origin/feature", strategy: "default", into: "feature" });
    expect(mainLog()).toBe(before);
    await provider._handleMessage({ type: "rebase-with-options", upstream: "origin/feature", options: [], current: "feature" });
    expect(mainLog()).toBe(before);
    expect(git(a, "branch", "--show-current")).toBe("main");
    expect([...messages.errors, ...messages.warnings].join("\n")).toMatch(/"feature" is no longer the current branch/);
    // The control: named main while main is checked out — pulled.
    await provider._handleMessage({ type: "pull-with-options", remote: "origin", branch: "feature", options: [], into: "main" });
    expect(mainLog()).toMatch(/Remote feature change/);
  });
});
