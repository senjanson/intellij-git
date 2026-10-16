import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConflictsDialogPanel, MergeCompareContentProvider, MergeViewerPanel, showMergeWindowForFile } from "../providers/MergeConflictsPanels";
import { fixedGitService } from "../git/GitServiceManager";

type Listener = (value: any) => void;

/** A webview panel: listeners can be removed, and a closed panel's webview no longer sends messages. */
class FakePanel {
  iconPath: unknown;
  disposed = false;
  readonly posted: any[] = [];
  private readonly messageListeners = new Set<Listener>();
  private readonly disposeListeners = new Set<() => void>();
  readonly webview = {
    html: "",
    cspSource: "csp",
    asWebviewUri: (uri: unknown) => uri,
    postMessage: async (message: unknown) => {
      if (!this.disposed) this.posted.push(message);
      return !this.disposed;
    },
    onDidReceiveMessage: (listener: Listener) => {
      this.messageListeners.add(listener);
      return { dispose: () => this.messageListeners.delete(listener) };
    },
  };

  constructor(readonly viewType: string, public title: string) {}

  onDidDispose(listener: () => void) {
    this.disposeListeners.add(listener);
    return { dispose: () => this.disposeListeners.delete(listener) };
  }

  reveal() {}

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const listener of [...this.disposeListeners]) listener();
  }

  async receive(message: unknown) {
    if (this.disposed) return;
    for (const listener of [...this.messageListeners]) await listener(message);
  }

  inits() {
    return this.posted.filter((message) => message.type === "viewer-init").map((message) => message.init);
  }

  lastInit() {
    return this.inits().at(-1);
  }
}

const panels: FakePanel[] = [];
const closeListeners: Listener[] = [];
const showErrorMessage = vi.fn();
const showWarningMessage = vi.fn();
const showInformationMessage = vi.fn();
const executeCommand = vi.fn();

vi.mock("vscode", () => ({
  ViewColumn: { Active: -1, Beside: -2 },
  ThemeIcon: class {
    constructor(readonly id: string) {}
  },
  Uri: {
    joinPath: (...parts: unknown[]) => ({ path: parts.join("/") }),
    from: (parts: { scheme: string; path: string; query: string }) => parts,
  },
  window: {
    createWebviewPanel: (viewType: string, title: string) => {
      const panel = new FakePanel(viewType, title);
      panels.push(panel);
      return panel;
    },
    showErrorMessage: (...args: unknown[]) => showErrorMessage(...args),
    showWarningMessage: (...args: unknown[]) => showWarningMessage(...args),
    showInformationMessage: (...args: unknown[]) => showInformationMessage(...args),
  },
  workspace: {
    onDidCloseTextDocument: (listener: Listener) => {
      closeListeners.push(listener);
      return { dispose: () => undefined };
    },
  },
  commands: { executeCommand: (...args: unknown[]) => executeCommand(...args) },
}));

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async (times = 6) => {
  for (let i = 0; i < times; i++) await flush();
};

function context() {
  const state = new Map<string, unknown>();
  const memento = { get: (key: string) => state.get(key), update: async (key: string, value: unknown) => void state.set(key, value) };
  return { extensionUri: { path: "/ext" }, globalState: memento, workspaceState: memento } as any;
}

function fakeService(root = "/repo") {
  const written = new Map<string, string | null>();
  const service = {
    workspaceRoot: root,
    getMergeConflictContext: vi.fn(async () => null),
    getConflictFiles: vi.fn(async () => [{ path: "f.txt" }]),
    getConflictSideStatuses: vi.fn(async () => []),
    loadMergeRevisions: vi.fn(async () => ({
      base: Buffer.from("1\n2\n3\n"),
      yours: Buffer.from("1\nY\n3\n"),
      theirs: Buffer.from("1\nT\n3\n"),
      conflictType: "DEFAULT",
      special: false,
      stamp: "merge",
    })),
    assertConflictUnchanged: vi.fn(async () => undefined),
    markConflictResolvedWithContent: vi.fn(async (filePath: string, content: Buffer | null) => {
      written.set(filePath, content === null ? null : content.toString());
    }),
    acceptYours: vi.fn(async () => undefined),
    acceptTheirs: vi.fn(async () => undefined),
  };
  return { service, written };
}

function viewerPanels() {
  return panels.filter((panel) => panel.viewType === "intellijGit.mergeRevisions");
}

function dialogPanels() {
  return panels.filter((panel) => panel.viewType === "intellijGit.conflicts");
}

async function openViewer(panel: FakePanel) {
  await panel.receive({ type: "ready" });
  await flush();
  return panel.lastInit();
}

function editedSnapshot(init: any, result: string) {
  return { ...init.snapshot, result, contentModified: true };
}

const answerContinue = async (_title: unknown, _options: unknown, _discard: unknown, continueMerge: unknown) => continueMerge;
const answerDiscard = async (_title: unknown, _options: unknown, discard: unknown) => discard;

function deferredWrites(service: ReturnType<typeof fakeService>["service"], written: Map<string, string | null>) {
  const pending: Array<{ succeed: () => void; fail: (error: Error) => void }> = [];
  service.markConflictResolvedWithContent.mockImplementation(
    (filePath: string, content: Buffer | null) =>
      new Promise<void>((resolve, reject) => {
        pending.push({
          succeed: () => {
            written.set(filePath, content === null ? null : content.toString());
            resolve();
          },
          fail: reject,
        });
      }),
  );
  return pending;
}

beforeEach(() => {
  panels.length = 0;
  showErrorMessage.mockReset();
  showWarningMessage.mockReset();
  showInformationMessage.mockReset();
  executeCommand.mockReset();
});

describe("Merge Revisions window: one at a time", () => {
  it("another file is not opened over the window shown: it is refused, and the shown one is untouched", async () => {
    const { service, written } = fakeService("/repo-one");
    const first = showMergeWindowForFile(context(), service as any, "f.txt");
    await settle();
    const viewer = viewerPanels()[0];
    const init = await openViewer(viewer);
    await viewer.receive({ type: "viewer-state", sessionId: init.sessionId, snapshot: editedSnapshot(init, "1\nmine\n3\n") });

    await showMergeWindowForFile(context(), service as any, "g.txt");
    expect(showInformationMessage).toHaveBeenCalledWith(expect.stringContaining("Merge Revisions for f.txt is open"));
    expect(showWarningMessage).not.toHaveBeenCalled();
    expect(viewerPanels()).toHaveLength(1);
    expect(viewer.inits()).toHaveLength(1);

    // Edits keep reaching the window, and its result is applied as usual.
    await viewer.receive({ type: "viewer-state", sessionId: init.sessionId, snapshot: editedSnapshot(init, "1\nmine, later\n3\n") });
    await viewer.receive({ type: "viewer-finish", sessionId: init.sessionId, result: "RESOLVED", snapshot: editedSnapshot(init, "1\nmine, later\n3\n") });
    await first;
    expect(written.get("f.txt")).toBe("1\nmine, later\n3\n");
  });

  it("a request made while another is still loading is refused (no two windows, no switch)", async () => {
    const { service } = fakeService("/repo-loading-two");
    let loaded!: () => void;
    service.getMergeConflictContext.mockImplementationOnce(() => new Promise((resolve) => (loaded = () => resolve(null))));
    const first = showMergeWindowForFile(context(), service as any, "f.txt");
    await settle();
    const second = await MergeViewerPanel.show(context(), {
      service: service as any,
      contents: { path: "g.txt", texts: ["a\n", "b\n", "c\n"], conflictType: "DEFAULT", deleted: [false, false], lineSeparator: "\n", bom: false, encoding: "utf8", raw: [null, null] },
      snapshot: null,
      iterative: false,
      onFinish: async () => undefined,
    });
    expect(second).toMatchObject({ result: "CANCEL", reason: "busy" });
    loaded();
    await settle();
    expect(viewerPanels()).toHaveLength(1);
    expect(viewerPanels()[0].title).toContain("f.txt");
    viewerPanels()[0].dispose();
    await first;
  });

  it("the next file opens right after a window is applied (the window is free before the requester hears of it)", async () => {
    const { service } = fakeService("/repo-next");
    const first = showMergeWindowForFile(context(), service as any, "f.txt");
    await settle();
    const viewer = viewerPanels()[0];
    const init = await openViewer(viewer);
    await viewer.receive({ type: "viewer-finish", sessionId: init.sessionId, result: "RESOLVED", snapshot: init.snapshot });
    await first;
    void showMergeWindowForFile(context(), service as any, "g.txt");
    await settle();
    expect(showInformationMessage).not.toHaveBeenCalled();
    expect(viewerPanels()).toHaveLength(2);
    expect(viewerPanels()[1].title).toContain("g.txt");
    viewerPanels()[1].dispose();
  });
});

describe("Merge Revisions window: results are kept until applied or discarded", () => {
  it("a failed save keeps the window open, and a retry applies the result", async () => {
    const { service, written } = fakeService();
    service.markConflictResolvedWithContent.mockRejectedValueOnce(new Error("disk full"));
    const done = showMergeWindowForFile(context(), service as any, "f.txt");
    await settle();
    const panel = viewerPanels()[0];
    const init = await openViewer(panel);
    const snapshot = editedSnapshot(init, "1\nmerged\n3\n");
    await panel.receive({ type: "viewer-finish", sessionId: init.sessionId, result: "RESOLVED", snapshot });
    expect(showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("disk full"));
    expect(panel.disposed).toBe(false);
    expect(panel.posted).toContainEqual({ type: "viewer-finish-failed", sessionId: init.sessionId });

    await panel.receive({ type: "viewer-finish", sessionId: init.sessionId, result: "RESOLVED", snapshot });
    await done;
    expect(panel.disposed).toBe(true);
    expect(written.get("f.txt")).toBe("1\nmerged\n3\n");
  });

  it("closing the tab with unsaved changes asks; Continue Merge shows the result in a new window, Discard ends it", async () => {
    const { service, written } = fakeService();
    const done = showMergeWindowForFile(context(), service as any, "f.txt");
    await settle();
    const init = await openViewer(viewerPanels()[0]);
    await viewerPanels()[0].receive({ type: "viewer-state", sessionId: init.sessionId, snapshot: editedSnapshot(init, "1\nkept\n3\n") });

    showWarningMessage.mockImplementationOnce(answerContinue);
    viewerPanels()[0].dispose();
    await settle();
    expect(showWarningMessage).toHaveBeenCalledWith(
      "Cancel Merge",
      expect.objectContaining({ modal: true }),
      { title: "Discard Changes and Cancel Merge" },
      { title: "Continue Merge", isCloseAffordance: true },
    );
    const reopened = viewerPanels()[1];
    const reinit = await openViewer(reopened);
    expect(reinit.snapshot.result).toBe("1\nkept\n3\n");

    showWarningMessage.mockImplementationOnce(answerDiscard);
    reopened.dispose();
    await done;
    expect(written.size).toBe(0);
    await settle();
    expect(viewerPanels()).toHaveLength(2);
  });

  it("a window closed before its webview loaded is not shown again", async () => {
    const { service } = fakeService("/repo-early-close");
    const done = showMergeWindowForFile(context(), service as any, "f.txt");
    await settle();
    viewerPanels()[0].dispose();
    await done;
    await settle();
    expect(viewerPanels()).toHaveLength(1);
  });

  it("a tab closed while saving comes back when the save fails, and not when it succeeds", async () => {
    const { service, written } = fakeService("/repo-close-saving");
    const pending = deferredWrites(service, written);
    const done = showMergeWindowForFile(context(), service as any, "f.txt");
    await settle();
    const viewer = viewerPanels()[0];
    const init = await openViewer(viewer);
    void viewer.receive({ type: "viewer-finish", sessionId: init.sessionId, result: "RESOLVED", snapshot: editedSnapshot(init, "1\nA\n3\n") });
    await settle();
    viewer.dispose();
    // Meanwhile another file is refused: the result being saved keeps the window.
    await showMergeWindowForFile(context(), service as any, "g.txt");
    expect(showInformationMessage).toHaveBeenCalledWith(expect.stringContaining("f.txt is still being saved"));
    pending.shift()!.fail(new Error("disk full"));
    await settle();
    const restored = viewerPanels()[1];
    expect(restored.title).toContain("f.txt");
    const reinit = await openViewer(restored);
    expect(reinit.snapshot.result).toBe("1\nA\n3\n");

    void restored.receive({ type: "viewer-finish", sessionId: reinit.sessionId, result: "RESOLVED", snapshot: reinit.snapshot });
    await settle();
    restored.dispose();
    pending.shift()!.succeed();
    await done;
    await settle();
    expect(written.get("f.txt")).toBe("1\nA\n3\n");
    expect(viewerPanels()).toHaveLength(2);
  });

  it("a tab closed right after a failed Accept still asks before discarding", async () => {
    const { service } = fakeService("/repo-accept-fail");
    service.markConflictResolvedWithContent.mockRejectedValueOnce(new Error("disk full"));
    const done = showMergeWindowForFile(context(), service as any, "f.txt");
    await settle();
    const viewer = viewerPanels()[0];
    const init = await openViewer(viewer);
    await viewer.receive({ type: "viewer-finish", sessionId: init.sessionId, result: "LEFT", snapshot: editedSnapshot(init, "1\nY\n3\n") });
    expect(viewer.disposed).toBe(false);
    showWarningMessage.mockImplementationOnce(answerDiscard);
    viewer.dispose();
    await done;
    expect(showWarningMessage).toHaveBeenCalledWith("Cancel Merge", expect.anything(), expect.anything(), expect.anything());
  });

  it("Compare Contents keeps only the two compared documents, released when closed", async () => {
    const provider = new MergeCompareContentProvider();
    const { service } = fakeService("/repo-compare");
    const done = showMergeWindowForFile(context(), service as any, "f.txt");
    await settle();
    const panel = viewerPanels()[0];
    await openViewer(panel);
    const before = MergeCompareContentProvider.size;
    await panel.receive({ type: "viewer-compare", mode: "LEFT_MIDDLE", result: "1\nR\n3\n" });
    expect(MergeCompareContentProvider.size).toBe(before + 2);
    const [, left, right] = executeCommand.mock.calls[0];
    expect(provider.provideTextDocumentContent(right)).toBe("1\nR\n3\n");
    closeListeners.forEach((listener) => {
      listener({ uri: left });
      listener({ uri: right });
    });
    expect(MergeCompareContentProvider.size).toBe(before);
    provider.dispose();
    panel.dispose();
    await done;
  });
});

describe("Conflicts dialog", () => {
  it("opening twice at once shows one dialog", async () => {
    const { service } = fakeService("/repo-twice");
    await Promise.all([ConflictsDialogPanel.show(context(), service as any), ConflictsDialogPanel.show(context(), service as any)]);
    expect(dialogPanels()).toHaveLength(1);
    panels[0].dispose();
    await flush();
    expect(ConflictsDialogPanel.isOpen(service as any)).toBe(false);
  });

  it("works on the repository it was opened for", async () => {
    const pinned = fakeService("/repo-a");
    const proxy = { workspaceRoot: "/repo-b", [fixedGitService]: pinned.service };
    await ConflictsDialogPanel.show(context(), proxy as any);
    expect(pinned.service.getConflictFiles).toHaveBeenCalled();
    expect(ConflictsDialogPanel.isOpen(pinned.service as any)).toBe(true);
    panels[0].dispose();
    await flush();
  });

  it("closing the dialog closes its merge window and finishes the window's latest result", async () => {
    const { service, written } = fakeService("/repo-close");
    await ConflictsDialogPanel.show(context(), service as any);
    const dialog = panels[0];
    await dialog.receive({ type: "ready" });
    void dialog.receive({ type: "open-merge", selected: ["f.txt"], order: ["f.txt"] });
    await settle();
    const viewer = viewerPanels()[0];
    const init = await openViewer(viewer);
    const resolved = { ...init.snapshot, result: "1\nY\nT\n3\n", contentModified: true, states: init.snapshot.states.map((state: any) => ({ ...state, endLine: state.endLine + 1, resolved1: true, resolved2: true })) };
    await viewer.receive({ type: "viewer-state", sessionId: init.sessionId, snapshot: resolved });

    dialog.dispose();
    await settle();
    expect(viewer.disposed).toBe(true);
    expect(written.get("f.txt")).toBe("1\nY\nT\n3\n");
  });

  it("the dialog's Review while a standalone window is open is refused, and the dialog stays usable", async () => {
    const standalone = fakeService("/repo-standalone");
    const first = showMergeWindowForFile(context(), standalone.service as any, "s.txt");
    await settle();
    const { service } = fakeService("/repo-review-busy");
    await ConflictsDialogPanel.show(context(), service as any);
    const dialog = dialogPanels()[0];
    await dialog.receive({ type: "ready" });
    await dialog.receive({ type: "open-merge", selected: ["f.txt"], order: ["f.txt"] });
    await settle();
    expect(showInformationMessage).toHaveBeenCalledWith(expect.stringContaining("Merge Revisions for s.txt is open"));
    expect(viewerPanels()).toHaveLength(1);
    const state = [...dialog.posted].reverse().find((message) => message.type === "conflicts-state").state;
    expect(state.busy).toBe(false);
    viewerPanels()[0].dispose();
    await first;
    dialog.dispose();
    await settle();
  });

  it("a Review that was refused, or a window closed before it loaded, leaves the file not reviewed", async () => {
    const { service } = fakeService("/repo-reviewed");
    // Only "yours" changed: the magic wand resolves it, and it still needs a review.
    service.loadMergeRevisions.mockImplementation(async () => ({
      base: Buffer.from("1\n2\n3\n"),
      yours: Buffer.from("1\nY\n3\n"),
      theirs: Buffer.from("1\n2\n3\n"),
      conflictType: "DEFAULT",
      special: false,
      stamp: "merge",
    }) as any);
    await ConflictsDialogPanel.show(context(), service as any);
    const dialog = dialogPanels()[0];
    await dialog.receive({ type: "ready" });
    await dialog.receive({ type: "resolve-automatically", order: ["f.txt"] });
    await settle();
    const file = () => [...dialog.posted].reverse().find((message) => message.type === "conflicts-state").state.files[0];
    expect(file()).toMatchObject({ path: "f.txt", resolved: true, reviewed: false });

    // Refused: a standalone window is open.
    const standalone = fakeService("/repo-reviewed-standalone");
    const other = showMergeWindowForFile(context(), standalone.service as any, "s.txt");
    await settle();
    await dialog.receive({ type: "open-merge", selected: ["f.txt"], order: ["f.txt"] });
    await settle();
    expect(showInformationMessage).toHaveBeenCalledWith(expect.stringContaining("s.txt is open"));
    expect(file()).toMatchObject({ resolved: true, reviewed: false });
    viewerPanels()[0].dispose();
    await other;

    // Opened, but its tab closed before the webview loaded: the file was not seen.
    void dialog.receive({ type: "open-merge", selected: ["f.txt"], order: ["f.txt"] });
    await settle();
    viewerPanels()[1].dispose();
    await settle();
    expect(file()).toMatchObject({ resolved: true, reviewed: false });

    // Shown and closed: now it is reviewed.
    void dialog.receive({ type: "open-merge", selected: ["f.txt"], order: ["f.txt"] });
    await settle();
    const viewer = viewerPanels()[2];
    const init = await openViewer(viewer);
    await viewer.receive({ type: "viewer-finish", sessionId: init.sessionId, result: "CANCEL", snapshot: init.snapshot });
    await settle();
    expect(file()).toMatchObject({ resolved: true, reviewed: true });
    dialog.dispose();
    await settle();
  });

  it("a Review whose file was still loading when another window took the merge window is refused without marking the file reviewed", async () => {
    const { service } = fakeService("/repo-review-race");
    let loaded!: () => void;
    const loading = new Promise<void>((resolve) => (loaded = resolve));
    const original = service.loadMergeRevisions.getMockImplementation()!;
    service.loadMergeRevisions.mockImplementation(async () => {
      await loading;
      return original();
    });
    await ConflictsDialogPanel.show(context(), service as any);
    const dialog = dialogPanels()[0];
    await dialog.receive({ type: "ready" });
    void dialog.receive({ type: "open-merge", selected: ["f.txt"], order: ["f.txt"] });
    await settle();
    const standalone = fakeService("/repo-review-race-standalone");
    const other = showMergeWindowForFile(context(), standalone.service as any, "s.txt");
    await settle();
    loaded();
    await settle();
    expect(showInformationMessage).toHaveBeenCalledWith(expect.stringContaining("s.txt is open"));
    expect(viewerPanels()).toHaveLength(1);
    const file = [...dialog.posted].reverse().find((message) => message.type === "conflicts-state").state.files[0];
    expect(file).toMatchObject({ path: "f.txt", reviewed: false });
    viewerPanels()[0].dispose();
    await other;
    dialog.dispose();
    await settle();
  });

  it("closing the dialog while its window loads shows no window", async () => {
    const { service } = fakeService("/repo-dialog-loading");
    let loaded!: () => void;
    service.getMergeConflictContext.mockImplementation(() => new Promise((resolve) => (loaded = () => resolve(null))));
    const onDidChange = vi.fn();
    await ConflictsDialogPanel.show(context(), service as any, { onDidChange });
    const dialog = dialogPanels()[0];
    await dialog.receive({ type: "ready" });
    void dialog.receive({ type: "open-merge", selected: ["f.txt"], order: ["f.txt"] });
    await settle();
    dialog.dispose();
    loaded();
    await settle();
    expect(viewerPanels()).toHaveLength(0);
    expect(onDidChange).toHaveBeenCalled();
    // Both windows can be opened again at once.
    service.getMergeConflictContext.mockImplementation(async () => null);
    await ConflictsDialogPanel.show(context(), service as any);
    expect(ConflictsDialogPanel.isOpen(service as any)).toBe(true);
    dialogPanels()[1].dispose();
    await settle();
  });

  it("closing the dialog while its window saves ends the window, whatever the save does", async () => {
    const { service, written } = fakeService("/repo-dialog-saving");
    const pending = deferredWrites(service, written);
    await ConflictsDialogPanel.show(context(), service as any);
    const dialog = dialogPanels()[0];
    await dialog.receive({ type: "ready" });
    void dialog.receive({ type: "open-merge", selected: ["f.txt"], order: ["f.txt"] });
    await settle();
    const viewer = viewerPanels()[0];
    const init = await openViewer(viewer);
    // Apply with the conflict unresolved writes the file right away.
    void viewer.receive({ type: "viewer-finish", sessionId: init.sessionId, result: "RESOLVED", snapshot: editedSnapshot(init, "1\nmine\n3\n") });
    await settle();
    dialog.dispose();
    await settle();
    expect(viewer.disposed).toBe(true);
    pending.shift()!.fail(new Error("disk full"));
    await settle();
    expect(viewerPanels()).toHaveLength(1);
    // The dialog came back with the file (its write failed), and opens a window again.
    const reopened = dialogPanels().find((panel) => !panel.disposed);
    expect(reopened).toBeDefined();
    reopened!.dispose();
    await settle();
  });

  it("a failed save when the dialog tab is closed is reported, and the dialog comes back with the result", async () => {
    const { service } = fakeService("/repo-fail");
    service.markConflictResolvedWithContent.mockRejectedValue(new Error("read-only"));
    await ConflictsDialogPanel.show(context(), service as any);
    const dialog = panels[0];
    await dialog.receive({ type: "ready" });
    await dialog.receive({ type: "accept", paths: ["f.txt"], side: "yours" });
    dialog.dispose();
    await settle();
    expect(showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("read-only"));
    const dialogs = dialogPanels();
    expect(dialogs).toHaveLength(2);
    expect(dialogs[1].disposed).toBe(false);
    service.markConflictResolvedWithContent.mockResolvedValue(undefined);
    await dialogs[1].receive({ type: "ready" });
    const state = [...dialogs[1].posted].reverse().find((message) => message.type === "conflicts-state").state;
    expect(state.files[0]).toMatchObject({ path: "f.txt", resolved: true });
    await dialogs[1].receive({ type: "accept-and-finish" });
    expect(service.markConflictResolvedWithContent).toHaveBeenLastCalledWith("f.txt", expect.any(Buffer), "merge");
  });

  it("closing the tab with partially resolved files asks first, and Continue Merge keeps them", async () => {
    const { service, written } = fakeService("/repo-partial");
    service.getConflictFiles.mockResolvedValue([{ path: "f.txt" }, { path: "g.txt" }] as any);
    service.loadMergeRevisions.mockImplementation(async () => ({
      base: Buffer.from("1\n2\n3\n4\n5\n"),
      yours: Buffer.from("Y\n2\n3\n4\nY\n"),
      theirs: Buffer.from("T\n2\n3\n4\nT\n"),
      conflictType: "DEFAULT",
      special: false,
      stamp: "merge",
    }) as any);
    await ConflictsDialogPanel.show(context(), service as any);
    const dialog = panels[0];
    await dialog.receive({ type: "ready" });
    void dialog.receive({ type: "open-merge", selected: ["f.txt"], order: ["f.txt", "g.txt"] });
    await settle();
    const viewer = viewerPanels()[0];
    const init = await openViewer(viewer);
    const states = init.snapshot.states.map((state: any, index: number) => (index === 0 ? { ...state, resolved1: true, resolved2: true } : state));
    await viewer.receive({ type: "viewer-state", sessionId: init.sessionId, snapshot: { ...init.snapshot, result: "Y\n2\n3\n4\n5\n", states, contentModified: true } });

    showWarningMessage.mockImplementationOnce(answerContinue);
    dialog.dispose();
    await settle();
    expect(showWarningMessage).toHaveBeenCalledWith("Discard Changes?", expect.objectContaining({ modal: true }), { title: "Discard Changes" }, expect.objectContaining({ title: "Continue Merge" }));
    expect(written.size).toBe(0);
    const reopened = dialogPanels()[1];
    await reopened.receive({ type: "ready" });
    const state = [...reopened.posted].reverse().find((message) => message.type === "conflicts-state").state;
    expect(state.files.find((file: any) => file.path === "f.txt")).toMatchObject({ resolvedChanges: 1, totalChanges: 2 });

    showWarningMessage.mockImplementationOnce(answerDiscard);
    reopened.dispose();
    await settle();
    expect(dialogPanels()).toHaveLength(2);
    expect(ConflictsDialogPanel.isOpen(service as any)).toBe(false);
  });

  it("an action still loading when the dialog closes does not wait for an answer forever", async () => {
    const { service } = fakeService("/repo-loading");
    let release!: () => void;
    const loaded = new Promise<void>((resolve) => (release = resolve));
    const original = service.loadMergeRevisions.getMockImplementation()!;
    service.loadMergeRevisions.mockImplementation(async () => {
      await loaded;
      return original();
    });
    const onDidChange = vi.fn();
    await ConflictsDialogPanel.show(context(), service as any, { onDidChange });
    const dialog = panels[0];
    await dialog.receive({ type: "ready" });
    void dialog.receive({ type: "open-merge", selected: ["f.txt"], order: ["f.txt"] });
    await flush();
    dialog.dispose();
    release();
    await settle();
    expect(viewerPanels()).toHaveLength(0);
    expect(onDidChange).toHaveBeenCalled();
  });

  it("opening the dialog again while the closed one is still saving brings back the closed one", async () => {
    const { service } = fakeService("/repo-reopen");
    let fail!: (error: Error) => void;
    service.markConflictResolvedWithContent.mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)));
    await ConflictsDialogPanel.show(context(), service as any);
    const dialog = panels[0];
    await dialog.receive({ type: "ready" });
    await dialog.receive({ type: "accept", paths: ["f.txt"], side: "yours" });
    dialog.dispose();
    await flush();
    const again = ConflictsDialogPanel.show(context(), service as any);
    fail(new Error("disk full"));
    await again;
    const dialogs = dialogPanels();
    expect(dialogs).toHaveLength(2);
    await dialogs[1].receive({ type: "ready" });
    const state = [...dialogs[1].posted].reverse().find((message) => message.type === "conflicts-state").state;
    expect(state.files[0]).toMatchObject({ path: "f.txt", resolved: true });
  });

  it("closing the dialog after only typing into its merge window asks before discarding", async () => {
    const { service, written } = fakeService("/repo-typed");
    await ConflictsDialogPanel.show(context(), service as any);
    const dialog = panels[0];
    await dialog.receive({ type: "ready" });
    void dialog.receive({ type: "open-merge", selected: ["f.txt"], order: ["f.txt"] });
    await settle();
    const viewer = viewerPanels()[0];
    const init = await openViewer(viewer);
    await viewer.receive({ type: "viewer-state", sessionId: init.sessionId, snapshot: editedSnapshot(init, "typed\n1\n2\n3\n") });
    showWarningMessage.mockImplementationOnce(answerContinue);
    dialog.dispose();
    await settle();
    expect(showWarningMessage).toHaveBeenCalledWith("Discard Changes?", expect.anything(), expect.anything(), expect.anything());
    expect(written.size).toBe(0);
    expect(dialogPanels()[1].disposed).toBe(false);
  });
});

/**
 * Random sequences of what the user, the webviews and the disk can do, with
 * the properties that must hold for every one of them (not just the
 * sequences someone thought of).
 */
describe("Merge windows: invariants over random sequences", () => {
  function random(seed: number) {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  interface StandaloneRequest {
    file: string;
    done: boolean;
    /** The last text typed into any of its windows. */
    lastEdit?: string;
    /** The user chose to throw the result away (Cancel, or "Discard Changes and Cancel Merge"). */
    discarded: boolean;
  }

  interface ViewerState {
    panel: FakePanel;
    owner: StandaloneRequest | "dialog";
    ready: boolean;
    text: string;
    /** A button was pressed: the webview takes no input until the extension answers. */
    frozen: boolean;
    failures: number;
  }

  async function run(seed: number): Promise<string[]> {
    const next = random(seed);
    const pick = <T>(items: T[]) => items[Math.floor(next() * items.length)];
    const log: string[] = [];
    const violations: string[] = [];
    const ctx = context();
    const root = `/repo-random-${seed}`;
    const standalone = fakeService(`${root}-standalone`);
    const pending: Array<{ file: string; succeed: () => void; fail: () => void }> = [];
    standalone.service.markConflictResolvedWithContent.mockImplementation(
      (filePath: string, content: Buffer | null) =>
        new Promise<void>((resolve, reject) => {
          pending.push({
            file: filePath,
            succeed: () => {
              standalone.written.set(filePath, content === null ? null : content.toString());
              resolve();
            },
            fail: () => reject(new Error("disk full")),
          });
        }),
    );
    const dialogService = fakeService(`${root}-dialog`).service;
    dialogService.getConflictFiles.mockResolvedValue([{ path: "d1.txt" }, { path: "d2.txt" }] as any);

    const requests: StandaloneRequest[] = [];
    const viewers: ViewerState[] = [];
    let closeAnswer: "discard" | "continue" = "discard";
    let closing: StandaloneRequest | undefined;
    showWarningMessage.mockImplementation(async (title: string, _options: unknown, discard: unknown, keep: unknown) => {
      if (title === "Cancel Merge") {
        if (closeAnswer === "discard" && closing) closing.discarded = true;
        return closeAnswer === "discard" ? discard : keep;
      }
      if (title === "Discard Changes?") return next() < 0.5 ? discard : keep;
      return undefined;
    });

    const known = new Set<FakePanel>();
    const track = () => {
      for (const panel of viewerPanels()) {
        if (known.has(panel)) continue;
        known.add(panel);
        const file = panel.title.replace("Merge Revisions for ", "");
        const owner = file.startsWith("d") ? "dialog" : requests.find((request) => request.file === file);
        if (!owner) violations.push(`a window for ${file} that nobody asked for`);
        else if (owner !== "dialog" && owner.done) violations.push(`a window came back for ${file} after its request ended`);
        viewers.push({ panel, owner: owner ?? "dialog", ready: false, text: "", frozen: false, failures: 0 });
      }
      for (const viewer of viewers) {
        const failures = viewer.panel.posted.filter((message) => message.type === "viewer-finish-failed").length;
        if (failures > viewer.failures) {
          viewer.failures = failures;
          viewer.frozen = false;
        }
        if (viewer.panel.inits().length > 1) violations.push(`a window was switched to another file (${viewer.panel.title})`);
      }
      const live = viewerPanels().filter((panel) => !panel.disposed);
      if (live.length > 1) violations.push(`${live.length} merge windows at once`);
    };
    const liveViewers = () => viewers.filter((viewer) => !viewer.panel.disposed);
    const dialogFile = (panel: FakePanel, file: string) => {
      const state = [...panel.posted].reverse().find((message) => message.type === "conflicts-state")?.state;
      const entry = state?.files.find((candidate: any) => candidate.path === file);
      return entry && { resolved: entry.resolved, reviewed: entry.reviewed, resolvedChanges: entry.resolvedChanges };
    };
    const dialog = () => dialogPanels().find((panel) => !panel.disposed && panel.webview.html.includes("ig-merge-conflicts"));
    const sendFinish = (viewer: ViewerState, result: "RESOLVED" | "CANCEL") => {
      const init = viewer.panel.lastInit();
      viewer.frozen = true;
      void viewer.panel.receive({ type: "viewer-finish", sessionId: init.sessionId, result, snapshot: { ...init.snapshot, result: viewer.text, contentModified: viewer.text !== init.snapshot.result || init.snapshot.contentModified } });
    };

    let counter = 0;
    const actions: Array<{ name: string; can: () => boolean; act: () => Promise<void> | void }> = [
      {
        name: "open a file",
        can: () => true,
        act: () => {
          const request: StandaloneRequest = { file: `s${++counter}.txt`, done: false, discarded: false };
          requests.push(request);
          log.push(`open ${request.file}`);
          void showMergeWindowForFile(ctx, standalone.service as any, request.file).then(() => (request.done = true));
        },
      },
      {
        name: "open the dialog",
        can: () => !dialog(),
        act: async () => {
          log.push("open dialog");
          await ConflictsDialogPanel.show(ctx, dialogService as any);
          await dialog()?.receive({ type: "ready" });
        },
      },
      {
        name: "review in the dialog",
        can: () => !!dialog(),
        act: async () => {
          const file = pick(["d1.txt", "d2.txt"]);
          log.push(`review ${file}`);
          const panel = dialog()!;
          const before = dialogFile(panel, file);
          const refusals = showInformationMessage.mock.calls.length;
          void panel.receive({ type: "open-merge", selected: [file], order: ["d1.txt", "d2.txt"] });
          await settle(4);
          // A refused Review shows nothing, so it changes nothing about the file.
          const after = dialogFile(panel, file);
          if (showInformationMessage.mock.calls.length > refusals && before && after && JSON.stringify(after) !== JSON.stringify(before)) {
            violations.push(`a refused Review changed ${file}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
          }
        },
      },
      {
        name: "a webview loads",
        can: () => liveViewers().some((viewer) => !viewer.ready),
        act: async () => {
          const viewer = pick(liveViewers().filter((candidate) => !candidate.ready));
          await viewer.panel.receive({ type: "ready" });
          await flush();
          const init = viewer.panel.lastInit();
          if (init) {
            viewer.ready = true;
            viewer.text = init.snapshot?.result ?? "";
          }
          log.push(`ready ${viewer.panel.title}`);
        },
      },
      {
        name: "type",
        can: () => liveViewers().some((viewer) => viewer.ready && !viewer.frozen),
        act: async () => {
          const viewer = pick(liveViewers().filter((candidate) => candidate.ready && !candidate.frozen));
          const init = viewer.panel.lastInit();
          viewer.text = `1\nedit ${++counter}\n3\n`;
          if (viewer.owner !== "dialog") viewer.owner.lastEdit = viewer.text;
          log.push(`type in ${viewer.panel.title}: ${JSON.stringify(viewer.text)}`);
          await viewer.panel.receive({ type: "viewer-state", sessionId: init.sessionId, snapshot: { ...init.snapshot, result: viewer.text, contentModified: true } });
        },
      },
      {
        name: "Apply",
        can: () => liveViewers().some((viewer) => viewer.ready && !viewer.frozen),
        act: () => {
          const viewer = pick(liveViewers().filter((candidate) => candidate.ready && !candidate.frozen));
          log.push(`apply ${viewer.panel.title}`);
          sendFinish(viewer, "RESOLVED");
        },
      },
      {
        name: "Cancel",
        can: () => liveViewers().some((viewer) => viewer.ready && !viewer.frozen),
        act: () => {
          const viewer = pick(liveViewers().filter((candidate) => candidate.ready && !candidate.frozen));
          // The webview asked "Cancel Merge" first when there were changes: this is the user's discard.
          if (viewer.owner !== "dialog") viewer.owner.discarded = true;
          log.push(`cancel ${viewer.panel.title}`);
          sendFinish(viewer, "CANCEL");
        },
      },
      {
        name: "close a tab",
        can: () => liveViewers().length > 0,
        act: () => {
          const viewer = pick(liveViewers());
          closeAnswer = next() < 0.5 ? "discard" : "continue";
          closing = viewer.owner === "dialog" ? undefined : viewer.owner;
          log.push(`close tab ${viewer.panel.title} (${closeAnswer})`);
          viewer.panel.dispose();
        },
      },
      {
        name: "a save finishes",
        can: () => pending.length > 0,
        act: () => {
          const write = pending.splice(Math.floor(next() * pending.length), 1)[0];
          const ok = next() < 0.6;
          log.push(`save of ${write.file} ${ok ? "succeeds" : "fails"}`);
          if (ok) write.succeed();
          else write.fail();
        },
      },
      {
        name: "close the dialog",
        can: () => !!dialog(),
        act: () => {
          log.push("close dialog");
          dialog()!.dispose();
        },
      },
    ];

    for (let step = 0; step < 30; step++) {
      const possible = actions.filter((action) => action.can());
      await pick(possible).act();
      await settle(4);
      track();
    }

    // Drain: every save succeeds, every window is cancelled (a discard), the dialog closes.
    closeAnswer = "discard";
    for (let round = 0; round < 40; round++) {
      while (pending.length > 0) pending.shift()!.succeed();
      for (const viewer of liveViewers()) {
        if (!viewer.ready) {
          await viewer.panel.receive({ type: "ready" });
          await flush();
          const init = viewer.panel.lastInit();
          if (init) {
            viewer.ready = true;
            viewer.text = init.snapshot?.result ?? "";
          }
        } else if (!viewer.frozen) {
          if (viewer.owner !== "dialog") viewer.owner.discarded = true;
          sendFinish(viewer, "CANCEL");
        }
      }
      dialog()?.dispose();
      await settle(4);
      track();
      if (pending.length === 0 && liveViewers().length === 0 && !dialog() && requests.every((request) => request.done)) break;
    }

    for (const request of requests) {
      if (!request.done) violations.push(`the request for ${request.file} never ended`);
      else if (request.lastEdit !== undefined && !request.discarded && standalone.written.get(request.file) !== request.lastEdit) {
        violations.push(`the edits of ${request.file} were lost: wrote ${JSON.stringify(standalone.written.get(request.file))}, typed ${JSON.stringify(request.lastEdit)}`);
      }
    }
    // Both windows can be used again at once.
    const probe = { file: `probe-${seed}.txt`, done: false, discarded: false };
    requests.push(probe);
    const probeDone = showMergeWindowForFile(ctx, standalone.service as any, probe.file).then(() => (probe.done = true));
    await settle(4);
    const probePanel = viewerPanels().find((panel) => panel.title.includes(probe.file));
    if (!probePanel) violations.push("the merge window could not be opened again");
    probePanel?.dispose();
    await probeDone;
    let dialogOpened = false;
    void ConflictsDialogPanel.show(ctx, dialogService as any).then(() => (dialogOpened = true));
    await settle(8);
    if (!dialogOpened) violations.push("the dialog could not be opened again");
    dialog()?.dispose();
    await settle(4);
    while (pending.length > 0) pending.shift()!.succeed();
    await settle(4);

    return violations.map((violation) => `seed ${seed}: ${violation}\n  ${log.join("\n  ")}`);
  }

  it("hold for 300 random sequences", async () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= 300 && failures.length === 0; seed++) {
      panels.length = 0;
      failures.push(...(await run(seed)));
    }
    expect(failures).toEqual([]);
  }, 120_000);
});
