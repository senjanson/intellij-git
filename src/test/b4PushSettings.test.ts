import { beforeEach, describe, expect, it, vi } from "vitest";

const config: Record<string, unknown> = {};
const configUpdate = vi.fn(async (key: string, value: unknown) => { config[key] = value; });
const showWarningMessage = vi.fn();
const showInformationMessage = vi.fn();
const showErrorMessage = vi.fn();

vi.mock("vscode", () => ({
  window: {
    showWarningMessage,
    showInformationMessage,
    showErrorMessage,
    withProgress: async (_options: unknown, task: () => unknown) => task(),
  },
  commands: { executeCommand: vi.fn() },
  workspace: {
    getConfiguration: () => ({
      get: (key: string, fallback: unknown) => (key in config ? config[key] : fallback),
      update: configUpdate,
    }),
    textDocuments: [],
  },
  ConfigurationTarget: { Global: 1 },
  ProgressLocation: { Notification: 15 },
  Uri: { joinPath: () => ({ fsPath: "/x" }) },
}));

function service(branch = "main", upstream: string | undefined = "origin/main") {
  return {
    workspaceRoot: "/repo",
    getBranches: vi.fn().mockResolvedValue({
      branches: [{ name: branch, remote: false, upstream: upstream || undefined, lastCommitHash: "abc" }],
      tags: [],
      current: branch,
    }),
    getRemotes: vi.fn().mockResolvedValue(["origin"]),
    getConfiguredPushRemote: vi.fn().mockResolvedValue(undefined),
    getCurrentBranch: vi.fn().mockResolvedValue(branch),
    getOperationState: vi.fn().mockReturnValue({ type: "none" }),
  } as any;
}

async function provider(git: any) {
  const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
  const instance = new GitLogPanelProvider({ fsPath: "/extension" } as any, git) as any;
  const handled: any[] = [];
  instance._handleMessage = vi.fn(async (msg: any) => { handled.push(msg); });
  return { instance, handled };
}

describe("Show Push dialog for Commit and Push (GitPushAfterCommitDialog.showOrPush)", () => {
  beforeEach(() => {
    for (const key of Object.keys(config)) delete config[key];
    vi.clearAllMocks();
  });

  it("shows the dialog by default, also for an unprotected branch", async () => {
    const feature = service("feature", "origin/feature");
    const { instance, handled } = await provider(feature);
    expect(await instance.pushWithoutDialog(feature)).toBe(false);
    expect(handled).toEqual([]);
  });

  it("pushes the current branch to its upstream when the dialog is turned off", async () => {
    config.previewPushOnCommitAndPush = false;
    const git = service();
    const { instance, handled } = await provider(git);
    expect(await instance.pushWithoutDialog(git)).toBe(true);
    expect(handled).toEqual([{
      type: "execute-push", remote: "origin", branch: "main", force: false,
      setUpstream: false, upstream: "origin/main", targetBranch: "main",
    }]);
  });

  it("\"only when committing to protected branches\": dialog for main, direct push for a feature branch", async () => {
    config.previewPushProtectedOnly = true;
    const main = service("main");
    const feature = service("feature", "");
    const { instance, handled } = await provider(main);
    expect(await instance.pushWithoutDialog(main)).toBe(false);
    expect(await instance.pushWithoutDialog(feature)).toBe(true);
    expect(handled).toEqual([expect.objectContaining({ branch: "feature", targetBranch: "feature", setUpstream: true })]);
  });

  it("still shows the dialog when there is nothing to push to (!canPush)", async () => {
    config.previewPushOnCommitAndPush = false;
    const git = service();
    git.getRemotes.mockResolvedValue([]);
    const { instance } = await provider(git);
    expect(await instance.pushWithoutDialog(git)).toBe(false);
  });
});

describe("Ask for confirmation to drop commits (GitVcsApplicationSettings.isShowDropCommitDialog)", () => {
  beforeEach(() => {
    for (const key of Object.keys(config)) delete config[key];
    vi.clearAllMocks();
  });

  it("asks by default and drops without asking when turned off", async () => {
    const git = service();
    const { instance } = await provider(git);
    showWarningMessage.mockResolvedValueOnce("OK");
    expect(await instance._confirmDrop(1)).toBe(true);
    expect(showWarningMessage).toHaveBeenCalledOnce();
    config.showDropCommitDialog = false;
    expect(await instance._confirmDrop(2)).toBe(true);
    expect(showWarningMessage).toHaveBeenCalledOnce();
  });

  it("remembers \"Don't ask again\" from the Log's dialog on OK only (DoNotAskOption.Adapter)", async () => {
    const git = service();
    const { instance } = await provider(git);
    const postMessage = vi.fn();
    instance._view = { webview: { postMessage }, visible: true };
    instance._webviewReady = true;
    const ask = async (ok: boolean, dontAskAgain: boolean) => {
      const pending = instance._confirmDrop(1);
      await vi.waitFor(() => expect(postMessage).toHaveBeenCalled());
      expect(postMessage.mock.calls.at(-1)?.[0].type).toBe("drop-confirm-dialog");
      postMessage.mockClear();
      await instance._handleMessageInner({ type: "drop-confirm-answer", ok, dontAskAgain });
      return pending;
    };
    expect(await ask(false, true)).toBe(false);
    expect(configUpdate).not.toHaveBeenCalled();
    expect(await ask(true, true)).toBe(true);
    expect(configUpdate).toHaveBeenCalledWith("showDropCommitDialog", false, expect.anything());
    expect(showWarningMessage).not.toHaveBeenCalled();
  });
});

describe("Auto-update if push of the current branch was rejected", () => {
  beforeEach(() => {
    for (const key of Object.keys(config)) delete config[key];
    vi.clearAllMocks();
  });

  async function rejectedPush(setup?: (instance: any) => void): Promise<{ git: any }> {
    const { GitLogPanelProvider } = await import("../providers/GitLogPanelProvider");
    const git = {
      ...service(),
      remoteBranchExists: vi.fn().mockResolvedValue(true),
      getAheadCommits: vi.fn().mockResolvedValue([]),
      pushBranch: vi.fn()
        .mockRejectedValueOnce(new Error("! [rejected] main -> main (fetch first)"))
        .mockResolvedValue(undefined),
      pullWithFlags: vi.fn().mockResolvedValue(undefined),
    };
    const instance = new GitLogPanelProvider({ fsPath: "/extension" } as any, git as any) as any;
    instance.refresh = vi.fn().mockResolvedValue(undefined);
    setup?.(instance);
    await instance._handleMessageInner({
      type: "execute-push", remote: "origin", branch: "main", force: false, setUpstream: false,
      upstream: "origin/main", targetBranch: "main",
    });
    return { git };
  }

  it("asks Merge or Rebase by default and remembers the choice as the update method", async () => {
    // GitRejectedPushUpdateDialog ("Push Rejected") in the Git tool window, answered with Rebase and
    // "Remember the update method…".
    const dialogs: any[] = [];
    const { git } = await rejectedPush((instance) => {
      instance.openGitDialog = vi.fn(async (dialog: any) => {
        dialogs.push(dialog);
        queueMicrotask(() => instance._updateOptionsAnswer({ method: "rebase", dontShowAgain: true }));
      });
    });
    expect(showWarningMessage).not.toHaveBeenCalled();
    expect(dialogs).toEqual([{
      kind: "push-rejected",
      description: 'Push of the current branch "main" was rejected. Remote changes need to be merged before pushing.',
      method: "merge",
    }]);
    expect(git.pullWithFlags).toHaveBeenCalledWith("origin", "main", ["--rebase"], { currentBranch: "main" });
    expect(configUpdate).toHaveBeenCalledWith("update.method", "rebase", 1);
    expect(configUpdate).toHaveBeenCalledWith("autoUpdateIfPushRejected", true, 1);
  });

  it("updates silently with the saved method when the setting is on", async () => {
    config.autoUpdateIfPushRejected = true;
    config["update.method"] = "rebase";
    const { git } = await rejectedPush();
    expect(showWarningMessage).not.toHaveBeenCalled();
    expect(git.pullWithFlags).toHaveBeenCalledWith("origin", "main", ["--rebase"], { currentBranch: "main" });
    expect(git.pushBranch).toHaveBeenCalledTimes(2);
  });
});
