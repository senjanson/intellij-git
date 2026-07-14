import { beforeEach, describe, expect, it, vi } from "vitest";

const registerCommand = vi.fn((_command: string, _handler: unknown) => ({
  dispose() {},
}));
const showInputBox = vi.fn();
const showInformationMessage = vi.fn();
const showWarningMessage = vi.fn();
const showErrorMessage = vi.fn();
const withProgress = vi.fn();

vi.mock("vscode", () => ({
  workspace: {
    workspaceFolders: undefined,
  },
  window: {
    createTextEditorDecorationType: vi.fn(() => ({ dispose() {} })),
    showInputBox,
    showInformationMessage,
    showWarningMessage,
    showErrorMessage,
    withProgress,
  },
  commands: {
    registerCommand,
  },
  ThemeColor: class {
    constructor(readonly id: string) {}
  },
  DecorationRangeBehavior: {
    ClosedOpen: 1,
  },
  ProgressLocation: {
    Notification: 15,
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  withProgress.mockImplementation(
    async (_options: unknown, task: () => Promise<unknown>) => task(),
  );
});

describe("extension activation", () => {
  it("没有打开工作区时仍注册 Clone Repository 命令", async () => {
    const { activate } = await import("../extension");
    const subscriptions: Array<{ dispose(): void }> = [];

    activate({ subscriptions } as any);

    expect(registerCommand).toHaveBeenCalledTimes(1);
    expect(registerCommand).toHaveBeenCalledWith(
      "intellijGit.cloneRepository",
      expect.any(Function),
    );
    expect(subscriptions).toHaveLength(1);
  });
});

describe("runCommitAndPushCommand", () => {
  it("commit 成功但 push 失败时先刷新，并明确报告本地提交已成功", async () => {
    const { runCommitAndPushCommand } = await import("../extension");
    const service = {
      getCommitMessageTemplate: vi.fn().mockResolvedValue("template"),
      commit: vi.fn().mockResolvedValue("abcdef123456"),
      push: vi.fn().mockRejectedValue(new Error("remote rejected")),
    } as any;
    const refresh = vi.fn().mockResolvedValue(undefined);
    showInputBox.mockResolvedValueOnce("finished locally");

    await runCommitAndPushCommand(service, refresh);

    expect(service.commit).toHaveBeenCalledWith("finished locally");
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(service.push).toHaveBeenCalledTimes(1);
    expect(service.commit.mock.invocationCallOrder[0]).toBeLessThan(
      refresh.mock.invocationCallOrder[0],
    );
    expect(refresh.mock.invocationCallOrder[0]).toBeLessThan(
      service.push.mock.invocationCallOrder[0],
    );
    expect(showWarningMessage).toHaveBeenCalledWith(
      "Commit abcdef12 succeeded locally, but push failed: remote rejected",
    );
    expect(showErrorMessage).not.toHaveBeenCalled();
    expect(showInformationMessage).not.toHaveBeenCalledWith(
      "Commit and push complete",
    );
  });

  it("commit 失败时不会刷新或继续 push", async () => {
    const { runCommitAndPushCommand } = await import("../extension");
    const service = {
      getCommitMessageTemplate: vi.fn().mockResolvedValue(""),
      commit: vi.fn().mockRejectedValue(new Error("hook rejected")),
      push: vi.fn().mockResolvedValue(undefined),
    } as any;
    const refresh = vi.fn();
    showInputBox.mockResolvedValueOnce("invalid commit");

    await runCommitAndPushCommand(service, refresh);

    expect(showErrorMessage).toHaveBeenCalledWith(
      "Commit failed: hook rejected",
    );
    expect(refresh).not.toHaveBeenCalled();
    expect(service.push).not.toHaveBeenCalled();
  });
});
