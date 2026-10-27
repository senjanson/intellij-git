import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// D24 #7: the external log (Open External Git Repository Log…, an editor tab of the log) follows its
// repositories: HEAD and the index in the repository's Git directory, refs and packed-refs in the
// common one (GitRepositoryFiles). A linked worktree's `.git` is a file naming its Git directory
// (<common>/worktrees/<name>): `<root>/.git/HEAD` does not exist there, and a commit made in it
// did not refresh the log. Real Git worktrees; the watchers recorded by a stand-in VS Code.

const watchers: Array<{ base: string; pattern: string }> = [];
vi.mock("vscode", () => ({
  window: {
    createWebviewPanel: () => ({
      webview: { html: "", onDidReceiveMessage: () => ({ dispose() {} }), asWebviewUri: (uri: unknown) => uri, cspSource: "" },
      visible: true,
      title: "Log",
      onDidDispose: () => ({ dispose() {} }),
      onDidChangeViewState: () => ({ dispose() {} }),
      reveal() {},
      iconPath: undefined,
    }),
  },
  workspace: {
    createFileSystemWatcher: (pattern: { base: { fsPath: string }; pattern: string }) => {
      watchers.push({ base: pattern.base.fsPath, pattern: pattern.pattern });
      const none = () => ({ dispose() {} });
      return { onDidChange: none, onDidCreate: none, onDidDelete: none, dispose() {} };
    },
  },
  RelativePattern: class {
    constructor(readonly base: unknown, readonly pattern: string) {}
  },
  Uri: { file: (fsPath: string) => ({ fsPath }), joinPath: () => ({ fsPath: "/x" }) },
  ViewColumn: { Active: -1 },
  ThemeIcon: class {},
  CancellationTokenSource: class { token = {}; },
}));
vi.mock("../providers/GitLogPanelProvider", () => ({
  GitLogPanelProvider: class {
    static viewType = "intellijGit.gitLog";
    externalLog = false;
    resolveWebviewView() {}
    setProject() {}
    refresh = async () => undefined;
  },
}));

let base: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

beforeAll(() => {
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
  });
});
beforeEach(() => {
  watchers.length = 0;
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-d24-watch-")));
});
afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

/** A VS Code glob (braces, `**`, `*`) as a regular expression of the path below its base. */
function globRegExp(pattern: string): RegExp {
  const braces = /\{([^{}]*)\}/.exec(pattern);
  if (braces) {
    const alternatives = braces[1].split(",").map((part) => globRegExp(pattern.slice(0, braces.index) + part + pattern.slice(braces.index + braces[0].length)).source.slice(1, -1));
    return new RegExp(`^(?:${alternatives.join("|")})$`);
  }
  const source = pattern.split("**").map((part) => part.split("*").map((text) => text.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")).join(".*");
  return new RegExp(`^${source}$`);
}

/** The files a watcher of the log reports a change of. */
const watched = (file: string) => watchers.some(({ base: root, pattern }) => {
  const relative = path.relative(root, file);
  return !relative.startsWith("..") && !path.isAbsolute(relative) && globRegExp(pattern).test(relative.split(path.sep).join("/"));
});

/** The files Git changed (their mtime moved) while `action` ran, below `directories`. */
function changedBy(directories: string[], action: () => void): string[] {
  const list = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? list(full) : [full];
  });
  const stamp = () => new Map(directories.flatMap(list).map((file) => [file, fs.statSync(file).mtimeMs + ":" + fs.statSync(file).size]));
  const before = stamp();
  // mtime has a granularity: wait a little so that a rewrite shows.
  execFileSync("sleep", ["0.05"]);
  action();
  const after = stamp();
  return [...after].filter(([file, mark]) => before.get(file) !== mark).map(([file]) => file);
}

describe("D24 #7: the external log watches the Git directory and the common directory", () => {
  function repoWithWorktree() {
    const main = path.join(base, "main");
    fs.mkdirSync(main);
    git(main, "init", "-q", "-b", "main");
    git(main, "config", "commit.gpgsign", "false");
    fs.writeFileSync(path.join(main, "f.txt"), "f\n");
    git(main, "add", "-A");
    git(main, "commit", "-qm", "Initial");
    const linked = path.join(base, "linked");
    git(main, "worktree", "add", "-q", "-b", "side", linked);
    return { main, linked, common: path.join(main, ".git"), gitDir: path.join(main, ".git", "worktrees", "linked") };
  }

  it("a linked worktree: a commit and a staged change made in it are seen (its index, its branch's ref)", async () => {
    const { linked, common, gitDir } = repoWithWorktree();
    const { ExternalLogPanel } = await import("../providers/ExternalLogPanel");
    ExternalLogPanel.show({ fsPath: "/extension" } as any, [linked]);
    const staged = changedBy([gitDir, common], () => {
      fs.writeFileSync(path.join(linked, "f.txt"), "changed\n");
      git(linked, "add", "f.txt");
    });
    expect(staged.some((file) => file === path.join(gitDir, "index"))).toBe(true);
    expect(staged.filter(watched)).not.toEqual([]);
    const committed = changedBy([gitDir, common], () => git(linked, "commit", "-qm", "In the worktree"));
    expect(committed).toContain(path.join(common, "refs", "heads", "side"));
    expect(committed.filter(watched)).toEqual(expect.arrayContaining([path.join(common, "refs", "heads", "side"), path.join(gitDir, "index")]));
    // A checkout there changes its own HEAD.
    git(linked, "branch", "other");
    const checkout = changedBy([gitDir, common], () => git(linked, "checkout", "-q", "other"));
    expect(checkout.filter(watched)).toContain(path.join(gitDir, "HEAD"));
  });

  it("an ordinary repository: HEAD, the index and the refs of its .git directory, as before", async () => {
    const { main, common } = repoWithWorktree();
    const { ExternalLogPanel } = await import("../providers/ExternalLogPanel");
    ExternalLogPanel.show({ fsPath: "/extension" } as any, [main]);
    fs.writeFileSync(path.join(main, "f.txt"), "main change\n");
    const committed = changedBy([common], () => git(main, "commit", "-qam", "In main"));
    expect(committed.filter(watched)).toEqual(expect.arrayContaining([path.join(common, "refs", "heads", "main"), path.join(common, "index")]));
    expect(watched(path.join(common, "HEAD"))).toBe(true);
    expect(watched(path.join(common, "packed-refs"))).toBe(true);
    // Not the whole Git directory (objects, logs): only what the log shows.
    expect(watched(path.join(common, "objects", "ab", "cdef"))).toBe(false);
  });
});
