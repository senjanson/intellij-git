import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// D27 #2, the Log's Undo Commit: GitService.uncommit refuses a commit that is not HEAD any more when
// its check (holding the repository's lock) comes (CommitNotLastError). The Log tells it as IntelliJ
// does — "Cannot Undo Commit" (git.undo.action.cant.undo.commit.failure) with "The selected commit is
// not the last in the current branch" (git.undo.action.description) — and the commit's message does
// not go to the commit message field.

const ui = vi.hoisted(() => ({ warnings: [] as string[], errors: [] as string[], details: [] as string[], answer: undefined as string | undefined }));
vi.mock("vscode", () => ({
  window: {
    showErrorMessage: vi.fn(async (message: string, options?: { detail?: string }) => { ui.errors.push(message); if (options?.detail) ui.details.push(options.detail); return undefined; }),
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
  ui.details = [];
});

async function logWith(head: string, uncommit: () => Promise<void>) {
  const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d27-undo-log-")));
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
    safeRev: vi.fn(async (rev: string) => rev),
    uncommit: vi.fn(uncommit),
  };
  const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
  let onMessage: ((msg: any) => unknown) | undefined;
  const view: any = {
    onDidDispose: () => ({ dispose() {} }),
    webview: { options: {}, html: "", postMessage: vi.fn(), onDidReceiveMessage: (handler: any) => { onMessage = handler; return { dispose() {} }; }, asWebviewUri: (value: any) => value },
  };
  const provider: any = new GitLogPanelProvider({ fsPath: "/extension" } as any, service);
  const messages: string[] = [];
  provider.setCommitMessageSetter((message: string) => messages.push(message));
  provider.resolveWebviewView(view, {} as any, {} as any);
  await onMessage!({ type: "webview-ready" });
  return { provider, service, messages };
}

describe("D27 #2: the Log's Undo Commit refused by GitService.uncommit (HEAD moved before its check)", () => {
  it("\"Cannot Undo Commit\": the commit is not the last; the message field is left as it was", async () => {
    const { CommitNotLastError } = await import("../git/GitService");
    const chosen = "c".repeat(40);
    const { provider, service, messages } = await logWith(chosen, async () => { throw new CommitNotLastError("d".repeat(40)); });
    await provider._handleMessage({ type: "uncommit", hash: chosen });
    expect(service.uncommit).toHaveBeenCalledWith(chosen);
    expect(ui.errors).toEqual(["Cannot Undo Commit"]);
    expect(ui.details).toEqual(["The selected commit is not the last in the current branch"]);
    expect(messages).toEqual([]);
  });

  it("the control: undone — the undone commit's message goes to the commit message field", async () => {
    const chosen = "c".repeat(40);
    const { provider, service, messages } = await logWith(chosen, async () => undefined);
    await provider._handleMessage({ type: "uncommit", hash: chosen });
    expect(service.uncommit).toHaveBeenCalledWith(chosen);
    expect(ui.errors).toEqual([]);
    expect(messages).toEqual(["message"]);
  });
});
