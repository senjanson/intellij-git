import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// D22-A I3: Undo Commit is enabled on the last commit of the branch only (GitUncommitAction.update:
// isHeadCommit, git.undo.action.description) and resets to that commit's parent. The request waits for
// its turn (the Log's queue and the repository's lock): when another commit was made meanwhile, the
// chosen commit is not HEAD any more and nothing is undone — never the newer commit. Only APIs the
// S22 baseline has (the request carries the commit; S22 ignores it).

const ui = vi.hoisted(() => ({ warnings: [] as string[], errors: [] as string[], answer: undefined as string | undefined }));
vi.mock("vscode", () => ({
  window: {
    showErrorMessage: vi.fn(async (message: string) => { ui.errors.push(message); return undefined; }),
    showInformationMessage: vi.fn(async () => undefined),
    showWarningMessage: vi.fn(async (message: string) => { ui.warnings.push(message); return ui.answer; }),
    showQuickPick: vi.fn(async () => undefined),
    showInputBox: vi.fn(async () => undefined),
    withProgress: vi.fn(async (_options: unknown, task: (progress: unknown) => unknown) => task({ report() {} })),
    showTextDocument: vi.fn(),
    activeTextEditor: undefined,
    tabGroups: { all: [], onDidChangeTabs: () => ({ dispose() {} }) },
  },
  commands: { executeCommand: vi.fn(async () => undefined) },
  workspace: {
    getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback, update: vi.fn(async () => undefined) }),
    textDocuments: [],
    saveAll: async () => true,
  },
  env: { clipboard: { writeText: vi.fn(), readText: vi.fn() } },
  ConfigurationTarget: { Global: 1 },
  ProgressLocation: { Notification: 15, Window: 10 },
  ViewColumn: { Beside: -2 },
  Uri: {
    file: (fsPath: string) => ({ scheme: "file", fsPath, path: fsPath, toString: () => fsPath }),
    joinPath: (...parts: Array<{ fsPath?: string } | string>) => ({
      fsPath: parts.map((part) => (typeof part === "string" ? part : (part.fsPath ?? ""))).join("/"),
    }),
  },
}));


let roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  roots = [];
  ui.warnings = [];
  ui.errors = [];
});

async function logWith(head: string) {
  const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d22a-uncommit-")));
  roots.push(ROOT);
  const service: any = {
    workspaceRoot: ROOT,
    getLog: vi.fn().mockResolvedValue({ commits: [], hasMore: false }),
    getBranches: vi.fn().mockResolvedValue({ branches: [], tags: [], current: "main" }),
    stashList: vi.fn().mockResolvedValue([]),
    submoduleList: vi.fn().mockResolvedValue([]),
    worktreeList: vi.fn().mockResolvedValue([]),
    getCurrentBranchSync: vi.fn().mockResolvedValue({ branch: "main", ahead: 0, behind: 0, upstream: "origin/main" }),
    getOperationState: vi.fn().mockReturnValue({ type: "none" }),
    getRemoteUrls: vi.fn().mockResolvedValue([]),
    getRemotes: vi.fn().mockResolvedValue(["origin"]),
    getCurrentBranch: vi.fn().mockResolvedValue("main"),
    checkHeadLinearHistory: vi.fn().mockResolvedValue(undefined),
    findProtectedRemoteBranchContaining: vi.fn().mockResolvedValue(undefined),
    getCommitDetail: vi.fn().mockResolvedValue({ commits: [{ hash: head, subject: "s", body: "" }] }),
    git: vi.fn(async (args: string[]) => (args[0] === "rev-parse" ? `${head}\n` : args[0] === "log" || args[0] === "show" ? "message\n" : "")),
    gitAllowNonZero: vi.fn(async () => ""),
    uncommit: vi.fn(async () => undefined),
  };
  const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
  let onMessage: ((msg: any) => unknown) | undefined;
  const view: any = {
    onDidDispose: () => ({ dispose() {} }),
    webview: { options: {}, html: "", postMessage: vi.fn(), onDidReceiveMessage: (handler: any) => { onMessage = handler; return { dispose() {} }; }, asWebviewUri: (value: any) => value },
  };
  const provider: any = new GitLogPanelProvider({ fsPath: "/extension" } as any, service);
  provider.resolveWebviewView(view, {} as any, {} as any);
  await onMessage!({ type: "webview-ready" });
  return { provider, service };
}

describe("D22-A I3: Undo Commit undoes the commit it was chosen on", () => {
  it("HEAD moved since (a newer commit): nothing is undone, the user is told why", async () => {
    const chosen = "a".repeat(40);
    const { provider, service } = await logWith("b".repeat(40));
    await provider._handleMessage({ type: "uncommit", hash: chosen });
    expect(service.uncommit).not.toHaveBeenCalled();
    expect(ui.errors).toContain("Cannot Undo Commit");
  });

  it("still HEAD: undone", async () => {
    const chosen = "c".repeat(40);
    const { provider, service } = await logWith(chosen);
    await provider._handleMessage({ type: "uncommit", hash: chosen });
    expect(service.uncommit).toHaveBeenCalledTimes(1);
  });
});
