import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { verbatim } from "../git/contentFidelity";

// C12: HEAD | Staged | Local with interactive staging (GitStageThreeSideDiffAction,
// GitStageDiffUtil.compareThreeVersions): the staged and local sides are editable,
// Stage / Unstage / Revert arrows, edits written to the index and the file.

const createWebviewPanel = vi.fn();
const applyEdit = vi.fn();
const docs = new Map<string, { text: string; dirty: boolean; saved: number }>();
/** TextDocument.save / workspace.applyEdit report failure by returning false. */
const refuse = { save: false, applyEdit: false };

vi.mock("vscode", () => ({
  window: { showInformationMessage: vi.fn(), showErrorMessage: vi.fn(), createWebviewPanel },
  commands: { executeCommand: vi.fn() },
  workspace: {
    getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback }),
    textDocuments: [],
    createFileSystemWatcher: () => ({ onDidChange: () => ({ dispose() {} }), onDidCreate: () => ({ dispose() {} }), onDidDelete: () => ({ dispose() {} }), dispose() {} }),
    onDidChangeTextDocument: () => ({ dispose() {} }),
    fs: { readFile: async (uri: { fsPath: string }) => fs.readFileSync(uri.fsPath) },
    openTextDocument: async (uri: { fsPath: string }) => {
      if (!docs.has(uri.fsPath)) docs.set(uri.fsPath, { text: fs.readFileSync(uri.fsPath, "utf-8"), dirty: false, saved: 0 });
      const state = docs.get(uri.fsPath)!;
      return {
        getText: () => state.text,
        get isDirty() {
          return state.dirty;
        },
        positionAt: (offset: number) => offset,
        save: async () => {
          if (refuse.save) return false;
          fs.writeFileSync(uri.fsPath, state.text);
          state.dirty = false;
          state.saved++;
          return true;
        },
      };
    },
    applyEdit: async (edit: { edits: Array<{ uri: { fsPath: string }; text: string }> }) => {
      applyEdit(edit);
      if (refuse.applyEdit) return false;
      for (const { uri, text } of edit.edits) {
        const state = docs.get(uri.fsPath)!;
        state.text = text;
        state.dirty = true;
      }
      return true;
    },
  },
  WorkspaceEdit: class {
    edits: Array<{ uri: unknown; text: string }> = [];
    replace(uri: unknown, _range: unknown, text: string) {
      this.edits.push({ uri, text });
    }
  },
  Range: class {
    constructor(readonly start: unknown, readonly end: unknown) {}
  },
  EventEmitter: class {
    event = () => ({ dispose() {} });
    fire() {}
    dispose() {}
  },
  ThemeIcon: class {
    constructor(readonly id: string) {}
  },
  Uri: {
    file: (fsPath: string) => ({ scheme: "file", fsPath, query: "", toString: () => `file://${fsPath}` }),
    from: (parts: any) => ({ ...parts, toString: () => `${parts.scheme}:${parts.path}?${parts.query}` }),
    joinPath: (...parts: Array<{ fsPath?: string } | string>) => ({
      fsPath: parts.map((part) => (typeof part === "string" ? part : (part.fsPath ?? ""))).join("/"),
    }),
  },
  ViewColumn: { Active: -1, Beside: -2 },
  RelativePattern: class {
    constructor(readonly base: unknown, readonly pattern: string) {}
  },
}));

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" });
}

let testRoot: string;
beforeEach(() => {
  testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "c12-three-"));
  docs.clear();
  refuse.save = false;
  refuse.applyEdit = false;
  applyEdit.mockReset();
  createWebviewPanel.mockReset();
});
afterEach(() => fs.rmSync(testRoot, { recursive: true, force: true }));

function repoWith(head: string, staged: string, local: string): string {
  const repo = path.join(testRoot, "repo");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.name", "T"]);
  git(repo, ["config", "user.email", "t@e.com"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  fs.writeFileSync(path.join(repo, "f.txt"), head);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "init"]);
  fs.writeFileSync(path.join(repo, "f.txt"), staged);
  git(repo, ["add", "f.txt"]);
  fs.writeFileSync(path.join(repo, "f.txt"), local);
  return repo;
}

async function openWindow(repo: string) {
  const posted: any[] = [];
  let receive: (message: any) => Promise<void> = async () => undefined;
  const panel = {
    iconPath: undefined,
    dispose: vi.fn(),
    onDidDispose: () => ({ dispose() {} }),
    webview: {
      html: "",
      cspSource: "csp",
      asWebviewUri: (uri: unknown) => uri,
      postMessage: async (message: unknown) => posted.push(message),
      onDidReceiveMessage: (listener: (message: any) => Promise<void>) => {
        receive = listener;
        return { dispose() {} };
      },
    },
  };
  createWebviewPanel.mockReturnValue(panel);
  const { GitService } = await import("../git/GitService");
  const { showThreeVersionsDiff } = await import("../providers/MergeConflictsPanels");
  const vscode = await import("vscode");
  const context = { extensionUri: { fsPath: "/ext" }, globalState: { get: () => undefined, update: vi.fn() } };
  await showThreeVersionsDiff(context as any, new GitService(repo), "f.txt", vscode.Uri.file(path.join(repo, "f.txt")) as any);
  await receive({ type: "ready" });
  const init = posted.find((message) => message.type === "viewer-init").init;
  return { init, receive, posted, panel };
}

describe("compareThreeVersions: editable staged and local versions", () => {
  it("an edited staged version goes to the index; the working tree stays", async () => {
    const repo = repoWith("a\nb\n", "a\nB\n", "a\nB\nc\n");
    const { init, receive } = await openWindow(repo);
    await receive({ type: "viewer-compare-edit", sessionId: init.sessionId, staged: "a\nB\nc\n" });
    expect(git(repo, ["show", ":f.txt"])).toBe("a\nB\nc\n");
    expect(fs.readFileSync(path.join(repo, "f.txt"), "utf-8")).toBe("a\nB\nc\n");
    expect(git(repo, ["status", "--porcelain"])).toBe("M  f.txt\n");
  });

  it("an edited local version goes into the file's document and is saved", async () => {
    const repo = repoWith("a\n", "a\nstaged\n", "a\nstaged\nlocal\n");
    const { init, receive } = await openWindow(repo);
    await receive({ type: "viewer-compare-edit", sessionId: init.sessionId, local: "a\nstaged\n" });
    expect(applyEdit).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(path.join(repo, "f.txt"), "utf-8")).toBe("a\nstaged\n");
    expect(git(repo, ["show", ":f.txt"])).toBe("a\nstaged\n");
  });

  it("a local document with unsaved edits keeps them unsaved", async () => {
    const repo = repoWith("a\n", "a\n", "a\nlocal\n");
    const vscode = await import("vscode");
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(repo, "f.txt")) as any);
    docs.get(path.join(repo, "f.txt"))!.dirty = true;
    const { init, receive } = await openWindow(repo);
    await receive({ type: "viewer-compare-edit", sessionId: init.sessionId, local: "a\n" });
    expect(document.getText()).toBe("a\n");
    expect(docs.get(path.join(repo, "f.txt"))!.saved).toBe(0);
    expect(fs.readFileSync(path.join(repo, "f.txt"), "utf-8")).toBe("a\nlocal\n");
  });

  it("CRLF versions keep their line separators", async () => {
    const repo = repoWith("a\r\nb\r\n", "a\r\nB\r\n", "a\r\nB\r\n");
    const { init, receive } = await openWindow(repo);
    await receive({ type: "viewer-compare-edit", sessionId: init.sessionId, staged: "a\nb\n" });
    expect(git(repo, ["show", ":f.txt"])).toBe("a\r\nb\r\n");
  });

  it("LF 暂存版本与 CRLF 工作区：文档统一为 \\n，只差文字的行才算改动，暂存一处保持索引的 LF", async () => {
    const repo = repoWith("c1\nc2\nc3\n", "c1\nc2\nc3\n", "c1\r\nc2 x\r\nc3 y\r\n");
    const { init, receive } = await openWindow(repo);
    expect(init.texts).toEqual(["c1\nc2\nc3\n", "c1\nc2\nc3\n", "c1\nc2 x\nc3 y\n"]);
    await receive({ type: "viewer-compare-edit", sessionId: init.sessionId, staged: "c1\nc2 x\nc3\n" });
    expect(git(repo, ["show", ":f.txt"])).toBe("c1\nc2 x\nc3\n");
    expect(fs.readFileSync(path.join(repo, "f.txt"), "utf-8")).toBe("c1\r\nc2 x\r\nc3 y\r\n");
  });

  it("a failed write keeps the side modified: the window is told and the same text is written again", async () => {
    const repo = repoWith("a\n", "a\nstaged\n", "a\nstaged\n");
    const { init, receive, posted } = await openWindow(repo);
    // index.lock held by another Git process: writing the index fails.
    const lock = path.join(repo, ".git", "index.lock");
    fs.writeFileSync(lock, "");
    await receive({ type: "viewer-compare-edit", sessionId: init.sessionId, staged: "a\nnew\n" });
    expect(git(repo, ["show", ":f.txt"])).toBe("a\nstaged\n");
    expect(posted).toContainEqual({ type: "viewer-compare-save-failed", sessionId: init.sessionId, version: 0, sides: [1] });
    fs.rmSync(lock);
    await receive({ type: "viewer-compare-edit", sessionId: init.sessionId, staged: "a\nnew\n" });
    expect(git(repo, ["show", ":f.txt"])).toBe("a\nnew\n");
  });

  it("closing the window (Finish / Esc) waits for the edit still being written", async () => {
    const repo = repoWith("a\n", "a\nstaged\n", "a\nstaged\n");
    const { init, receive, panel } = await openWindow(repo);
    let indexAtClose = "";
    panel.dispose.mockImplementation(() => { indexAtClose = git(repo, ["show", ":f.txt"]); });
    // The webview posts the last edit and then the finish, without waiting in between.
    const edit = receive({ type: "viewer-compare-edit", sessionId: init.sessionId, staged: "a\nlast\n" });
    const finish = receive({ type: "viewer-finish", sessionId: init.sessionId, result: "CANCEL", snapshot: null });
    await Promise.all([edit, finish]);
    expect(panel.dispose).toHaveBeenCalledTimes(1);
    expect(indexAtClose).toBe("a\nlast\n");
  });

  it("a failed save keeps the window open: Finish fails, the side stays modified, the next Finish writes it and closes", async () => {
    const repo = repoWith("a\n", "a\nstaged\n", "a\nstaged\n");
    const { init, receive, posted, panel } = await openWindow(repo);
    const lock = path.join(repo, ".git", "index.lock");
    fs.writeFileSync(lock, "");
    const edit = receive({ type: "viewer-compare-edit", sessionId: init.sessionId, staged: "a\nmine\n" });
    const finish = receive({ type: "viewer-finish", sessionId: init.sessionId, result: "CANCEL", snapshot: null });
    await Promise.all([edit, finish]);
    expect(panel.dispose).not.toHaveBeenCalled();
    expect(posted).toContainEqual({ type: "viewer-compare-save-failed", sessionId: init.sessionId, version: 0, sides: [1] });
    expect(posted).toContainEqual({ type: "viewer-finish-failed", sessionId: init.sessionId });
    // Retry: the webview re-sends the side it marked modified again before finishing.
    fs.rmSync(lock);
    await receive({ type: "viewer-compare-edit", sessionId: init.sessionId, staged: "a\nmine\n" });
    await receive({ type: "viewer-finish", sessionId: init.sessionId, result: "CANCEL", snapshot: null });
    expect(git(repo, ["show", ":f.txt"])).toBe("a\nmine\n");
    expect(panel.dispose).toHaveBeenCalledTimes(1);
  });

  it("a local document that could not be edited or saved (false) counts as a failed write", async () => {
    for (const which of ["applyEdit", "save"] as const) {
      const repo = repoWith("a\n", "a\n", "a\nlocal\n");
      docs.clear();
      const { init, receive, posted, panel } = await openWindow(repo);
      refuse[which] = true;
      await receive({ type: "viewer-compare-edit", sessionId: init.sessionId, local: "a\nedited\n" });
      expect(posted).toContainEqual({ type: "viewer-compare-save-failed", sessionId: init.sessionId, version: 0, sides: [2] });
      await receive({ type: "viewer-finish", sessionId: init.sessionId, result: "CANCEL", snapshot: null });
      expect(panel.dispose).not.toHaveBeenCalled();
      // The document is not reopened: after a failed save it still holds the edit, unsaved.
      refuse[which] = false;
      await receive({ type: "viewer-compare-edit", sessionId: init.sessionId, local: "a\nedited\n" });
      await receive({ type: "viewer-finish", sessionId: init.sessionId, result: "CANCEL", snapshot: null });
      expect(fs.readFileSync(path.join(repo, "f.txt"), "utf-8")).toBe("a\nedited\n");
      expect(panel.dispose).toHaveBeenCalledTimes(1);
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("a stale window session does not write", async () => {
    const repo = repoWith("a\n", "b\n", "c\n");
    const { init, receive } = await openWindow(repo);
    await receive({ type: "viewer-compare-edit", sessionId: init.sessionId + 100, staged: "x\n" });
    expect(git(repo, ["show", ":f.txt"])).toBe("b\n");
  });

  it("the left lock only: HEAD is read-only, Staged and Local are editable", async () => {
    const { paneTitlesHtml } = await import("../webview/merge/titles");
    const html = paneTitlesHtml({ titles: ["abc12345", "Staged", "Local"], path: "f.txt" } as any, true, [true, false, false]);
    expect(html.match(/codicon-lock/g)).toHaveLength(1);
    expect(html).toMatch(/codicon-lock[^>]*><\/span>abc12345/);
  });
});

describe("GitService.writeIndexContent (GitIndexUtil.write + updateIndex)", () => {
  it("keeps the executable mode of the entry", async () => {
    const repo = repoWith("#!/bin/sh\n", "#!/bin/sh\n", "#!/bin/sh\n");
    git(repo, ["update-index", "--chmod=+x", "f.txt"]);
    const { GitService } = await import("../git/GitService");
    await new GitService(repo).writeIndexContent("f.txt", verbatim(Buffer.from("#!/bin/sh\necho hi\n")), String(git(repo, ["rev-parse", ":f.txt"])).trim());
    expect(git(repo, ["ls-files", "-s", "f.txt"])).toMatch(/^100755 /);
    expect(git(repo, ["show", ":f.txt"])).toBe("#!/bin/sh\necho hi\n");
  });
});

describe("Stage / Unstage / Revert arrows (SimpleDiffViewerHighlighters)", () => {
  it("texts of compareThreeVersions: Unstage (HEAD→Staged), Stage (Local→Staged), Revert (Staged→Local)", async () => {
    const { compareActionText } = await import("../webview/merge/compareSides");
    expect(compareActionText(0, 1)).toBe("Unstage");
    expect(compareActionText(2, 1)).toBe("Stage");
    expect(compareActionText(1, 2)).toBe("Revert");
  });

  it("applyModification replaces whole line ranges, also at the end of the text", async () => {
    const { applyModification } = await import("../webview/merge/compareSides");
    // Stage: local lines [1, 2) replace staged lines [1, 2)
    expect(applyModification("a\nb\nc\n", 1, 2, "a\nB\nc\n", 1, 2)).toBe("a\nB\nc\n");
    // an insertion at the end
    expect(applyModification("a\n", 1, 1, "a\nnew\n", 1, 2)).toBe("a\nnew\n");
    // a deletion
    expect(applyModification("a\nold\nc", 1, 2, "a\nc", 1, 1)).toBe("a\nc");
  });

  it("minimalChange keeps the common head and tail", async () => {
    const { minimalChange } = await import("../webview/merge/compareSides");
    expect(minimalChange("a\nb\nc\n", "a\nB\nc\n")).toEqual({ from: 2, to: 3, insert: "B" });
    expect(minimalChange("same", "same")).toEqual({ from: 4, to: 4, insert: "" });
  });

  it("each change gets the arrows of the sides it changes", async () => {
    const { MergeConflictModel } = await import("../merge/MergeModel");
    const model = new MergeConflictModel(["a\nb\nc\nd\n", "a\nB\nc\nd\n", "a\nB\nc\nD\n"]);
    model.leftToRight = true;
    model.rediff();
    const changes = model.getAllChanges();
    expect(changes.map((change) => [change.isChange(0), change.isChange(2)])).toEqual([[true, false], [false, true]]);
  });
});

describe("GitService.commitPaths with the Commit Changes dialog's options", () => {
  it("--author, --signoff, --amend and --no-verify", async () => {
    const repo = repoWith("a\n", "a\n", "a\nb\n");
    fs.mkdirSync(path.join(repo, ".git", "hooks"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const { GitService } = await import("../git/GitService");
    const service = new GitService(repo);
    await expect(service.commitPaths("fixup! init", ["f.txt"])).rejects.toThrow();
    await service.commitPaths("fixup! init", ["f.txt"], { author: "Bob <bob@example.com>", signOff: true, noVerify: true });
    expect(git(repo, ["log", "-1", "--format=%an <%ae>%n%B"])).toBe("Bob <bob@example.com>\nfixup! init\n\nSigned-off-by: T <t@e.com>\n\n");
    fs.writeFileSync(path.join(repo, "f.txt"), "a\nb\nc\n");
    await service.commitPaths("amended", ["f.txt"], { amend: true, noVerify: true });
    expect(git(repo, ["rev-list", "--count", "HEAD"]).trim()).toBe("2");
    expect(git(repo, ["log", "-1", "--format=%s"]).trim()).toBe("amended");
  });
});

describe("E-12: the sides' details of a merge conflict (GitDefaultMergeDialogCustomizer)", () => {
  it("merge: both sides are the ranges from the merge base", async () => {
    const repo = repoWith("base\n", "base\n", "base\n");
    git(repo, ["checkout", "-q", "-b", "feature"]);
    fs.writeFileSync(path.join(repo, "f.txt"), "feature\n");
    git(repo, ["commit", "-qam", "feature"]);
    git(repo, ["checkout", "-q", "main"]);
    fs.writeFileSync(path.join(repo, "f.txt"), "main\n");
    git(repo, ["commit", "-qam", "main"]);
    const base = git(repo, ["merge-base", "main", "feature"]).trim();
    const feature = git(repo, ["rev-parse", "feature"]).trim();
    try { git(repo, ["merge", "feature"]); } catch { /* conflict */ }
    const { GitService } = await import("../git/GitService");
    const context = await new GitService(repo).getMergeConflictContext();
    expect(context.yoursDetails).toEqual({ range: [base, "HEAD"] });
    expect(context.theirsDetails).toEqual({ range: [base, feature] });
  });
});
