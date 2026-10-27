import { describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const contexts = vi.hoisted(() => new Map<string, unknown>());
const warning = vi.hoisted(() => ({ answer: "Yes" as string | undefined, calls: [] as any[][] }));

vi.mock("vscode", () => {
  class EventEmitter<T> {
    private listeners: Array<(value: T) => void> = [];
    event = (listener: (value: T) => void) => {
      this.listeners.push(listener);
      return { dispose: () => undefined };
    };
    fire(value: T) { for (const listener of this.listeners) listener(value); }
    dispose() {}
  }
  return {
    EventEmitter,
    Uri: { file: (fsPath: string) => ({ scheme: "file", fsPath, path: fsPath, toString: () => `file://${fsPath}` }) },
    ThemeColor: class { constructor(readonly id: string) {} },
    commands: { executeCommand: vi.fn(async (command: string, key: string, value: unknown) => { if (command === "setContext") contexts.set(key, value); }) },
    window: {
      registerFileDecorationProvider: vi.fn(() => ({ dispose() {} })),
      showWarningMessage: vi.fn(async (...args: any[]) => {
        warning.calls.push(args);
        return args.slice(2).find((item) => item.title === warning.answer);
      }),
      showTextDocument: vi.fn(),
      showQuickPick: vi.fn(),
    },
  };
});

import { GitService } from "../git/GitService";
import { addToGitExclude, addToGitignore, revertResolved } from "../editorCommands";
import { FileStatusDecorationProvider, FileStatusStore } from "../providers/FileStatusDecorations";
import { loadRepositoryExtras } from "../providers/VcsEditorIntegration";

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ijg-b8-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "a@b.c");
  git(dir, "config", "user.name", "A");
  git(dir, "config", "commit.gpgsign", "false");
  return dir;
}

function commitFile(dir: string, file: string, content: string, message: string): void {
  mkdirSync(join(dir, file, ".."), { recursive: true });
  writeFileSync(join(dir, file), content);
  git(dir, "add", "--", file);
  git(dir, "commit", "-q", "-m", message);
}

const target = (service: GitService, relativePath: string) =>
  ({ service, uri: { scheme: "file", fsPath: join(service.workspaceRoot, relativePath) } as any, relativePath });

describe("Options ▸ Detect Movements (GitAnnotationProvider: -M / -C)", () => {
  it("passes -M or -C to git blame", async () => {
    const service = new GitService("/repo");
    const run = vi.spyOn(service, "git").mockResolvedValue("");
    await service.getBlame("/repo/a.ts", { revision: "HEAD", detectMovements: "inner" });
    expect(run.mock.calls[0][0]).toContain("-M");
    await service.getBlame("/repo/a.ts", { revision: "HEAD", detectMovements: "outer", ignoreWhitespace: true });
    expect(run.mock.calls[1][0]).toEqual(expect.arrayContaining(["-w", "-C"]));
    expect(run.mock.calls[1][0]).not.toContain("-M");
    await service.getBlame("/repo/a.ts", { revision: "HEAD" });
    expect(run.mock.calls[2][0]).not.toEqual(expect.arrayContaining(["-C"]));
  });
});

describe("Git.Ignore.File (B.13)", () => {
  it("adds '/path' entries to .git/info/exclude and the nearest .gitignore, once", async () => {
    const dir = repo();
    commitFile(dir, "sub/.gitignore", "*.log\n", "ignore");
    writeFileSync(join(dir, "sub", "new.txt"), "x");
    mkdirSync(join(dir, "build"));
    writeFileSync(join(dir, "build", "out.bin"), "x");
    const service = new GitService(dir);

    expect(service.findGitignoreFiles("sub/new.txt")).toEqual([join(dir, "sub", ".gitignore")]);
    await addToGitignore([target(service, "sub/new.txt")]);
    expect(readFileSync(join(dir, "sub", ".gitignore"), "utf8")).toBe("*.log\n/new.txt\n");
    // No .gitignore above the folder: CreateNewIgnoreFileAction creates one in the repository root.
    await addToGitignore([target(service, "build")]);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("/build/\n");

    await addToGitExclude([target(service, "sub/new.txt"), target(service, "sub/new.txt")]);
    await addToGitExclude([target(service, "sub/new.txt")]);
    const exclude = readFileSync(join(dir, ".git", "info", "exclude"), "utf8");
    expect(exclude.split("\n").filter((line) => line === "/sub/new.txt")).toHaveLength(1);
    expect(git(dir, "status", "--porcelain", "--untracked-files=all")).not.toContain("new.txt");
  });
});

describe("Git.RevertResolved (B.13)", () => {
  it("lists resolved conflicts only while the merge is in progress and brings their conflict back", async () => {
    const dir = repo();
    commitFile(dir, "f.txt", "a\n", "init");
    git(dir, "checkout", "-q", "-b", "feature");
    commitFile(dir, "f.txt", "b\n", "feature");
    git(dir, "checkout", "-q", "main");
    commitFile(dir, "f.txt", "c\n", "main");
    try { git(dir, "merge", "feature"); } catch { /* conflict */ }
    writeFileSync(join(dir, "f.txt"), "resolved\n");
    git(dir, "add", "f.txt");
    const service = new GitService(dir);
    const store = new FileStatusStore();
    store.update(dir, [{ path: "f.txt", status: "modified" } as any], []);
    const manager = { getGitServiceByRoot: () => service } as any;
    await loadRepositoryExtras(manager, dir, store, false);
    expect(contexts.get("intellijGit.resolvedConflictResources")).toEqual([join(dir, "f.txt")]);

    warning.answer = "No";
    expect(await revertResolved([target(service, "f.txt")])).toBe(false);
    expect(readFileSync(join(dir, "f.txt"), "utf8")).toBe("resolved\n");
    // action.Git.RevertResolved.confirmation(.title)
    expect(warning.calls[0][0]).toBe("Revert Resolved Files");
    expect((warning.calls[0][1] as any).detail).toBe(`Do you want to revert resolved file: ${join(dir, "f.txt")}?`);
    expect(warning.calls[0].slice(2)).toEqual([{ title: "Yes" }, { title: "No", isCloseAffordance: true }]);
    warning.answer = "Yes";
    expect(await revertResolved([target(service, "f.txt")])).toBe(true);
    expect(readFileSync(join(dir, "f.txt"), "utf8")).toContain("<<<<<<<");
    expect(git(dir, "status", "--porcelain")).toContain("UU f.txt");

    // After the merge is committed the resolve-undo records stay in the index, but nothing is in progress.
    writeFileSync(join(dir, "f.txt"), "done\n");
    git(dir, "add", "f.txt");
    git(dir, "commit", "-q", "--no-edit");
    await loadRepositoryExtras(manager, dir, store, false);
    expect(contexts.get("intellijGit.resolvedConflictResources")).toEqual([]);
  });
});

describe("File status colors: Ignored (G-05 remainder)", () => {
  it("colors ignored files and everything below an ignored folder, in the deepest repository", async () => {
    const dir = repo();
    commitFile(dir, ".gitignore", "dist/\n*.log\n", "ignore");
    mkdirSync(join(dir, "dist", "deep"), { recursive: true });
    writeFileSync(join(dir, "dist", "deep", "a.js"), "x");
    writeFileSync(join(dir, "debug.log"), "x");
    const service = new GitService(dir);
    const store = new FileStatusStore();
    const provider = new FileStatusDecorationProvider(store);
    provider.setEnabled(true);
    const fired: unknown[] = [];
    provider.onDidChangeFileDecorations((value) => fired.push(value));
    store.update(dir, [], [{ path: "new.txt", status: "untracked" } as any]);
    await loadRepositoryExtras({ getGitServiceByRoot: () => service } as any, dir, store, true);
    // A folder that turned ignored recolors everything (undefined = all resources).
    expect(fired).toContain(undefined);
    const color = (file: string) => (provider.provideFileDecoration({ scheme: "file", fsPath: join(dir, file) } as any)?.color as any)?.id;
    expect(color("dist")).toBe("intellijGit.fileStatus.ignored");
    expect(color("dist/deep/a.js")).toBe("intellijGit.fileStatus.ignored");
    expect(color("debug.log")).toBe("intellijGit.fileStatus.ignored");
    expect(color("new.txt")).toBe("intellijGit.fileStatus.unknown");
    expect(color(".gitignore")).toBeUndefined();
    expect(provider.provideFileDecoration({ scheme: "file", fsPath: join(dir, "dist") } as any)?.tooltip).toBe("Ignored");
    // Unversioned files and their folders get Git ▸ Add to .gitignore; the root only .git/info/exclude.
    expect(contexts.get("intellijGit.unversionedResources")).toEqual([join(dir, "new.txt")]);
    expect(contexts.get("intellijGit.unversionedRoots")).toEqual([dir]);

    // A nested repository below an ignored folder of the outer one is not colored by it.
    const nested = join(dir, "dist", "deep");
    store.update(nested, [], []);
    expect(color("dist/deep/a.js")).toBeUndefined();
  });
});

describe("multiple repositories (gutter: markers per repository)", () => {
  it("gives a file of a nested repository to that repository's change markers, whatever the order", async () => {
    const { LineStatusMarkers } = await import("../providers/LineStatusMarkers");
    for (const roots of [["/w", "/w/nested"], ["/w/nested", "/w"]]) {
      const markers = Object.create(LineStatusMarkers.prototype);
      markers._controls = new Map(roots.map((root) => [root, {}]));
      expect(markers._rootOf("/w/nested/src/a.ts")).toBe("/w/nested");
      expect(markers._rootOf("/w/b.ts")).toBe("/w");
      expect(markers._rootOf("/elsewhere/c.ts")).toBeUndefined();
    }
  });
});

describe("Compare with Revision… of a folder", () => {
  it("lists the commits that changed the folder, newest first", async () => {
    const dir = repo();
    commitFile(dir, "src/a.txt", "1", "first");
    commitFile(dir, "other.txt", "1", "elsewhere");
    commitFile(dir, "src/b.txt", "1", "second\n\nbody");
    const revisions = await new GitService(dir).getFolderRevisions("src");
    expect(revisions.map((revision) => revision.message)).toEqual(["second\n\nbody", "first"]);
    expect(revisions[0]).toMatchObject({ authorName: "A", path: "src", hash: expect.stringMatching(/^[0-9a-f]{40}$/) });
    expect(await new GitService(dir).getFolderRevisions("")).toHaveLength(3);
  });
});
