import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const { saveHandlers, tabListeners, executeCommand, showErrorMessage, tabs } = vi.hoisted(() => ({
  saveHandlers: new Set<(document: any) => unknown>(),
  tabListeners: new Set<(event: any) => unknown>(),
  executeCommand: vi.fn(),
  showErrorMessage: vi.fn(),
  tabs: { active: undefined as any },
}));

vi.mock("vscode", () => {
  class Uri {
    constructor(readonly fsPath: string, readonly scheme = "file", readonly query = "") {}
    static file(fsPath: string) { return new Uri(fsPath); }
    static from(parts: any) { return new Uri(parts.path, parts.scheme, parts.query); }
    static joinPath(...parts: Array<{ fsPath?: string } | string>) {
      return new Uri(parts.map((part) => (typeof part === "string" ? part : part.fsPath ?? "")).join("/"));
    }
    toString() { return `${this.scheme}://${this.fsPath}`; }
  }
  return {
    Uri,
    window: {
      showErrorMessage, showInformationMessage: vi.fn(), showWarningMessage: vi.fn(),
      tabGroups: {
        get activeTabGroup() { return { activeTab: tabs.active }; },
        all: [],
        onDidChangeTabs: (listener: (event: any) => unknown) => {
          tabListeners.add(listener);
          return { dispose: () => tabListeners.delete(listener) };
        },
      },
    },
    commands: { executeCommand },
    workspace: {
      onDidSaveTextDocument: (handler: (document: any) => unknown) => {
        saveHandlers.add(handler);
        return { dispose: () => saveHandlers.delete(handler) };
      },
      getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }),
    },
  };
});

import * as vscode from "vscode";
import { CommitPanelProvider } from "../providers/CommitPanelProvider";
import { GitService } from "../git/GitService";

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8", env: { ...process.env, GIT_EDITOR: ":" } }).trim();
}

function commitFile(root: string, file: string, content: string, message: string): void {
  fs.writeFileSync(path.join(root, file), content, "utf-8");
  runGit(root, ["add", "--", file]);
  runGit(root, ["commit", "-q", "-m", message]);
}

function merge(root: string, branch: string): void {
  try {
    runGit(root, ["merge", "-q", branch]);
  } catch {
    // Expected conflict.
  }
}

async function save(root: string, content: string): Promise<void> {
  const filePath = path.join(root, "f.txt");
  fs.writeFileSync(filePath, content, "utf-8");
  const document = { uri: { fsPath: filePath }, getText: () => content };
  await Promise.all([...saveHandlers].map((handler) => handler(document)));
}

const unmerged = (root: string) => runGit(root, ["ls-files", "-u", "--", "f.txt"]);

describe("merge editor resolution", () => {
  let testRoot: string;
  let repoRoot: string;
  let provider: CommitPanelProvider;
  let acceptMerge: { successful: boolean } | undefined;

  function setUp(attributes?: string) {
    if (attributes) commitFile(repoRoot, ".gitattributes", attributes, "attributes");
    commitFile(repoRoot, "f.txt", "base\n", "base");
    for (const branch of ["theirs", "other"]) {
      runGit(repoRoot, ["checkout", "-q", "-b", branch, "main"]);
      commitFile(repoRoot, "f.txt", `${branch}\n`, branch);
    }
    runGit(repoRoot, ["checkout", "-q", "main"]);
    commitFile(repoRoot, "f.txt", "ours\n", "ours");
  }

  /** The merge editor tab for f.txt, as the merge editor reports it. */
  function activateMergeTab() {
    const result = vscode.Uri.file(path.join(repoRoot, "f.txt"));
    tabs.active = { input: { base: {}, input1: {}, input2: {}, result } };
    return result;
  }

  beforeEach(() => {
    saveHandlers.clear();
    tabListeners.clear();
    tabs.active = undefined;
    acceptMerge = { successful: true };
    vi.clearAllMocks();
    executeCommand.mockImplementation(async (command: string) =>
      command === "mergeEditor.acceptMerge" ? acceptMerge : undefined);
    testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-merge-watch-")));
    repoRoot = path.join(testRoot, "repo");
    fs.mkdirSync(repoRoot);
    runGit(repoRoot, ["init", "-q", "-b", "main"]);
    runGit(repoRoot, ["config", "user.name", "Test User"]);
    runGit(repoRoot, ["config", "user.email", "test@example.com"]);
    provider = new CommitPanelProvider({ fsPath: "/extension" } as any, new GitService(repoRoot));
  });

  afterEach(() => {
    fs.rmSync(testRoot, { recursive: true, force: true });
  });

  it("never marks the file resolved because the merge editor saved it", async () => {
    // The merge editor writes unhandled conflicts as the base text.
    setUp();
    merge(repoRoot, "theirs");
    await (provider as any)._openMergeEditor("f.txt");

    await save(repoRoot, "base\n");

    expect(unmerged(repoRoot)).not.toBe("");
    expect(saveHandlers.size).toBe(0);
  });

  it("stages the file when Apply completes the merge editor", async () => {
    setUp();
    merge(repoRoot, "theirs");
    await (provider as any)._openMergeEditor("f.txt");
    expect(executeCommand).toHaveBeenCalledWith("setContext", "intellijGit.mergeResults", expect.arrayContaining([
      path.join(repoRoot, "f.txt"),
    ]));
    activateMergeTab();
    fs.writeFileSync(path.join(repoRoot, "f.txt"), "resolved\n");

    await provider.applyMergeResult();

    expect(executeCommand).toHaveBeenCalledWith("mergeEditor.acceptMerge");
    expect(unmerged(repoRoot)).toBe("");
    expect(runGit(repoRoot, ["show", ":f.txt"])).toBe("resolved");
  });

  it("keeps the conflict when the merge editor is not completed", async () => {
    setUp();
    merge(repoRoot, "theirs");
    await (provider as any)._openMergeEditor("f.txt");
    activateMergeTab();
    acceptMerge = { successful: false };

    await provider.applyMergeResult();

    expect(unmerged(repoRoot)).not.toBe("");
  });

  it("does not stage a later conflict after the merge was aborted", async () => {
    setUp();
    merge(repoRoot, "theirs");
    await (provider as any)._openMergeEditor("f.txt");
    runGit(repoRoot, ["merge", "--abort"]);
    merge(repoRoot, "other");
    activateMergeTab();

    await provider.applyMergeResult();

    expect(unmerged(repoRoot)).not.toBe("");
  });

  it("ends the session when its merge editor closes", async () => {
    setUp();
    merge(repoRoot, "theirs");
    await (provider as any)._openMergeEditor("f.txt");
    const result = activateMergeTab();
    [...tabListeners].forEach((listener) => listener({ closed: [tabs.active], opened: [], changed: [] }));

    await provider.applyMergeResult(result);

    expect(executeCommand).not.toHaveBeenCalledWith("mergeEditor.acceptMerge");
    expect(tabListeners.size).toBe(0);
  });

  describe("without a merge editor", () => {
    beforeEach(() => {
      executeCommand.mockImplementation(async (command: string) => {
        if (command === "_open.mergeEditor") throw new Error("command not found");
        return undefined;
      });
    });

    it("does not treat custom-size conflict markers as resolved", async () => {
      setUp("f.txt conflict-marker-size=32\n");
      merge(repoRoot, "theirs");
      await (provider as any)._openMergeEditor("f.txt");
      expect(executeCommand).toHaveBeenCalledWith("vscode.open", expect.anything());

      await save(repoRoot, fs.readFileSync(path.join(repoRoot, "f.txt"), "utf-8"));
      expect(unmerged(repoRoot)).not.toBe("");

      await save(repoRoot, "resolved\n");
      expect(unmerged(repoRoot)).toBe("");
      expect(runGit(repoRoot, ["show", ":f.txt"])).toBe("resolved");
    });

    it("does not stage a later conflict after the merge was aborted", async () => {
      setUp();
      merge(repoRoot, "theirs");
      await (provider as any)._openMergeEditor("f.txt");
      runGit(repoRoot, ["merge", "--abort"]);
      merge(repoRoot, "other");

      await save(repoRoot, "resolved by hand\n");

      expect(unmerged(repoRoot)).not.toBe("");
      expect(saveHandlers.size).toBe(0);
    });

    it("stops watching when the Commit view is disposed", async () => {
      setUp();
      let disposeView: (() => void) | undefined;
      provider.resolveWebviewView({
        onDidDispose: (handler: () => void) => { disposeView = handler; },
        webview: {
          options: {},
          html: "",
          postMessage: vi.fn(),
          onDidReceiveMessage: () => ({ dispose() {} }),
          asWebviewUri: (value: unknown) => value,
          cspSource: "",
        },
      } as any, {} as any, {} as any);
      merge(repoRoot, "theirs");
      await (provider as any)._openMergeEditor("f.txt");
      expect(saveHandlers.size).toBe(1);

      disposeView?.();

      expect(saveHandlers.size).toBe(0);
    });
  });
});
