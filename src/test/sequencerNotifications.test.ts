import { afterEach, describe, expect, it, vi } from "vitest";

const showWarningMessage = vi.hoisted(() => vi.fn());
vi.mock("vscode", () => ({
  window: { showWarningMessage, showInformationMessage: vi.fn(), showErrorMessage: vi.fn() },
  commands: { executeCommand: vi.fn() },
}));

import {
  notifyConflicts,
  reportSequencerResult,
  setConflictsDialogOpener,
  setConflictsDialogWaiter,
} from "../providers/sequencerNotifications";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function service(conflicts: () => number) {
  return {
    getOperationState: () => ({ type: "merge" }),
    getConflictFiles: vi.fn(async () => Array.from({ length: conflicts() }, (_, i) => ({ path: `f${i}` }))),
  } as any;
}

describe("merge conflicts notification (GitConflictResolver.merge)", () => {
  afterEach(() => {
    setConflictsDialogOpener(undefined);
    setConflictsDialogWaiter(undefined);
    showWarningMessage.mockReset();
  });

  it("opens the dialog first and notifies '{branch} Merged with Conflicts' only after it closes with conflicts left", async () => {
    let close!: () => void;
    const opener = vi.fn();
    setConflictsDialogOpener(opener);
    setConflictsDialogWaiter(() => new Promise<void>((resolve) => (close = resolve)));
    showWarningMessage.mockResolvedValue(undefined);
    const repo = service(() => 1);

    expect(await notifyConflicts(repo, "Merge", "feature")).toBe("feature Merged with Conflicts");
    await flush();
    expect(opener).toHaveBeenCalledWith(repo, "Merge");
    expect(showWarningMessage).not.toHaveBeenCalled();

    close();
    await flush();
    expect(showWarningMessage).toHaveBeenCalledWith("feature Merged with Conflicts", "Resolve…");
  });

  it("no notification when the dialog resolved everything; Resolve… reopens it and then says Pending Unresolved conflicts", async () => {
    const opener = vi.fn();
    setConflictsDialogOpener(opener);
    setConflictsDialogWaiter(async () => undefined);
    let left = 0;
    const repo = service(() => left);
    await notifyConflicts(repo, "Merge", "feature");
    await flush();
    expect(showWarningMessage).not.toHaveBeenCalled();

    left = 2;
    showWarningMessage.mockResolvedValueOnce("Resolve…").mockResolvedValueOnce(undefined);
    await notifyConflicts(repo, "Merge", "feature");
    await flush();
    await flush();
    expect(showWarningMessage.mock.calls).toEqual([
      ["feature Merged with Conflicts", "Resolve…"],
      ["Pending Unresolved conflicts", "Resolve…"],
    ]);
    expect(opener).toHaveBeenCalledTimes(3);
  });

  it("reportSequencerResult passes the merged branch name", async () => {
    setConflictsDialogOpener(vi.fn());
    setConflictsDialogWaiter(async () => undefined);
    showWarningMessage.mockResolvedValue(undefined);
    const message = await reportSequencerResult(service(() => 1), "Merge", new Error("CONFLICT"), "bugfix-123");
    expect(message).toBe("bugfix-123 Merged with Conflicts");
  });
});
