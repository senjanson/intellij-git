import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createHash } from "crypto";

/** D22-B: writeIndexContent takes the checked bytes; the fake keeps text when they are plain UTF-8 (as the window passed before). */
const writtenContent = (content: string | Uint8Array): any => {
  if (typeof content === "string") return content;
  const bytes = Buffer.from(content);
  return bytes[0] !== 0xef && Buffer.from(bytes.toString("utf8"), "utf8").equals(bytes) ? bytes.toString("utf8") : content;
};


// D20 #4 / #5: HEAD | Staged | Local (GitStageDiffUtil.compareThreeVersions) saves what is typed
// into the staged and local versions. IntelliJ edits the index and local documents themselves:
// nothing typed is overwritten by an older version read from disk (GitIndexFileSystemRefresher
// skips unsaved documents), and Finish closes only once both are saved.

const createWebviewPanel = vi.fn();
const showErrorMessage = vi.fn();
/**
 * D21b-2: an edit whose version was changed since the window read it is not written over that
 * change (a memory / disk conflict); the user is asked in a modal dialog (MemoryDiskConflictResolver).
 * Here the user keeps the window's text ("Keep Memory Changes", also Esc), which then is written
 * over it — what D20 did without asking.
 */
let conflictAnswer: string | undefined = "Keep Memory Changes";
const showWarningMessage = vi.fn(async (_message: string, ...rest: any[]) => {
  const items = rest.filter((item) => item && typeof item === "object" && "title" in item);
  if (!items.some((item) => item.title === "Keep Memory Changes")) return undefined;
  return items.find((item) => item.title === conflictAnswer) ?? items.find((item) => item.isCloseAffordance);
});
/** The local file: its document (text, dirty) and the disk. */
const local = { disk: "", text: "", dirty: false, opened: false };
/** How the next document operations answer: true / false, or a promise the test resolves. */
let applyEditImpl: (text: string) => Promise<boolean> = async () => true;
let saveImpl: () => Promise<boolean> = async () => true;
const textDocuments: any[] = [];
const documentListeners: Array<(event: any) => void> = [];
const watcherListeners: Array<() => void> = [];

function localDocument(fsPath: string) {
  return {
    uri: { scheme: "file", fsPath, toString: () => `file://${fsPath}` },
    getText: () => local.text,
    get isDirty() {
      return local.dirty;
    },
    positionAt: (offset: number) => offset,
    save: async () => {
      const ok = await saveImpl();
      if (!ok) return false;
      local.disk = local.text;
      local.dirty = false;
      watcherListeners.forEach((listener) => listener());
      return true;
    },
  };
}

vi.mock("vscode", () => ({
  window: { showInformationMessage: vi.fn(), showErrorMessage, showWarningMessage, createWebviewPanel },
  commands: { executeCommand: vi.fn() },
  workspace: {
    getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback }),
    textDocuments,
    createFileSystemWatcher: () => {
      const on = (listener: () => void) => {
        watcherListeners.push(listener);
        return { dispose: () => watcherListeners.splice(watcherListeners.indexOf(listener), 1) };
      };
      return { onDidChange: on, onDidCreate: on, onDidDelete: on, dispose() {} };
    },
    onDidChangeTextDocument: (listener: (event: any) => void) => {
      documentListeners.push(listener);
      return { dispose: () => documentListeners.splice(documentListeners.indexOf(listener), 1) };
    },
    fs: { readFile: async () => Buffer.from(local.disk) },
    openTextDocument: async (uri: { fsPath: string }) => {
      if (!local.opened) {
        local.opened = true;
        local.text = local.disk;
        local.dirty = false;
        textDocuments.push(localDocument(uri.fsPath));
      }
      return textDocuments[0];
    },
    applyEdit: async (edit: { edits: Array<{ text: string }> }) => {
      const text = edit.edits[0].text;
      if (!(await applyEditImpl(text))) return false;
      local.text = text;
      local.dirty = true;
      documentListeners.forEach((listener) => listener({ document: textDocuments[0], contentChanges: [{}] }));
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


/**
 * D21b-2b: the window reads the index and HEAD as Git stores them (ls-files -s / ls-tree for the
 * entry, cat-file for the bytes); this stand-in answers those over the test's texts.
 */
function gitOver(index: { text: string }, head: string) {
  const blobs = new Map<string, string>();
  const oid = (text: string) => {
    const id = createHash("sha1").update(text).digest("hex");
    blobs.set(id, text);
    return id;
  };
  return {
    git: async (args: string[]) => {
      if (args[0] === "ls-files") return `100644 ${oid(index.text)} 0\tf.txt\n`;
      if (args[0] === "ls-tree") return `100644 blob ${oid(head)}\tf.txt\n`;
      return "abcdef1234567890\n";
    },
    gitBuffer: async (args: string[]) => Buffer.from(blobs.get(args[args.length - 1]) ?? ""),
  };
}

beforeEach(() => {
  createWebviewPanel.mockReset();
  showErrorMessage.mockReset();
  showWarningMessage.mockClear();
  conflictAnswer = "Keep Memory Changes";
  Object.assign(local, { disk: "", text: "", dirty: false, opened: false });
  applyEditImpl = async () => true;
  saveImpl = async () => true;
  textDocuments.length = 0;
  documentListeners.length = 0;
  watcherListeners.length = 0;
});
afterEach(() => vi.useRealTimers());

interface FakePanel {
  posted: any[];
  disposed: boolean;
  receive(message: any): Promise<void>;
  dispose(): void;
}

function fakePanel(): FakePanel {
  let listener: (message: any) => Promise<void> = async () => undefined;
  const disposeListeners: Array<() => void> = [];
  const panel: any = {
    posted: [] as any[],
    disposed: false,
    iconPath: undefined,
    onDidDispose: (callback: () => void) => {
      disposeListeners.push(callback);
      return { dispose() {} };
    },
    dispose: () => {
      if (panel.disposed) return;
      panel.disposed = true;
      disposeListeners.forEach((callback) => callback());
    },
    webview: {
      html: "",
      cspSource: "csp",
      asWebviewUri: (uri: unknown) => uri,
      postMessage: async (message: unknown) => {
        if (panel.disposed) throw new Error("Webview is disposed");
        panel.posted.push(message);
        return true;
      },
      onDidReceiveMessage: (callback: (message: any) => Promise<void>) => {
        listener = callback;
        return { dispose() {} };
      },
    },
    receive: (message: any) => listener(message),
  };
  return panel;
}

/** An index the test controls: its text, and how the next write answers. */
interface FakeIndex {
  text: string;
  write: (text: string) => Promise<void>;
}

async function openWindow(index: FakeIndex, head = "h\n") {
  const panel = fakePanel();
  createWebviewPanel.mockReturnValue(panel);
  const { showThreeVersionsDiff } = await import("../providers/MergeConflictsPanels");
  const vscode = await import("vscode");
  const service: any = {
    workspaceRoot: "/fake/repo",
    getFileAtRevision: async () => head,
    getFileFromIndex: async () => index.text,
    // D25: returns the blob it wrote (the version the window knows the entry has then).
    writeIndexContent: async (_path: string, content: string | Uint8Array) => { await index.write(writtenContent(content)); return createHash("sha1").update(Buffer.from(content)).digest("hex"); },
    ...gitOver(index, head),
  };
  const context = { extensionUri: { fsPath: "/ext" }, globalState: { get: () => undefined, update: vi.fn() } };
  await showThreeVersionsDiff(context as any, service, "f.txt", vscode.Uri.file("/fake/repo/f.txt") as any);
  await panel.receive({ type: "ready" });
  const init = panel.posted.find((message) => message.type === "viewer-init").init;
  return { panel, init };
}

const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve));
};

describe("D20 #5: the window's save duty is cleared only by a successful save", () => {
  it("a failed save, then an edit that could not be applied: the next edit is still saved, and Finish closes only then", async () => {
    local.disk = "a\n";
    const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
    const { panel, init } = await openWindow(index);
    // 1. Applied to the document, but its save fails: the document holds the window's unsaved edit.
    saveImpl = async () => false;
    await panel.receive({ type: "viewer-compare-edit", sessionId: init.sessionId, version: 1, local: "a\none\n" });
    expect(local.text).toBe("a\none\n");
    expect(local.disk).toBe("a\n");
    // 2. The next edit cannot be applied (applyEdit false): that must not forget step 1's unsaved edit.
    applyEditImpl = async () => false;
    await panel.receive({ type: "viewer-compare-edit", sessionId: init.sessionId, version: 2, local: "a\ntwo\n" });
    await panel.receive({ type: "viewer-finish", sessionId: init.sessionId, result: "CANCEL", snapshot: null });
    expect(panel.disposed).toBe(false);
    // 3. Everything works again: the latest edit is applied AND saved, then Finish closes.
    applyEditImpl = async () => true;
    saveImpl = async () => true;
    await panel.receive({ type: "viewer-compare-edit", sessionId: init.sessionId, version: 3, local: "a\nthree\n" });
    await panel.receive({ type: "viewer-finish", sessionId: init.sessionId, result: "CANCEL", snapshot: null });
    expect(local.disk).toBe("a\nthree\n");
    expect(local.dirty).toBe(false);
    expect(panel.disposed).toBe(true);
  });

  it("a failed save, then the editor drops the window's unsaved text (back to the file): the next edit is written, not a conflict", async () => {
    conflictAnswer = undefined;
    local.disk = "a\n";
    const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
    const { panel, init } = await openWindow(index);
    saveImpl = async () => false;
    await panel.receive({ type: "viewer-compare-edit", sessionId: init.sessionId, version: 1, local: "a\none\n" });
    expect(local.text).toBe("a\none\n");
    // The document goes back to the file (VS Code reverts it, e.g. when the file stops being read-only):
    // what is there is the version the window's text was made from, nobody else's change.
    local.text = local.disk;
    local.dirty = false;
    saveImpl = async () => true;
    await panel.receive({ type: "viewer-compare-edit", sessionId: init.sessionId, version: 2, local: "a\none\nthree\n" });
    await panel.receive({ type: "viewer-finish", sessionId: init.sessionId, result: "CANCEL", snapshot: null });
    expect(showWarningMessage.mock.calls.filter(([message]) => /Changes have been made/.test(String(message)))).toEqual([]);
    expect(local.disk).toBe("a\none\nthree\n");
    expect(panel.disposed).toBe(true);
  });

  it("each saved version is confirmed to the window; a failed one is not", async () => {
    local.disk = "a\n";
    let fail = true;
    const index: FakeIndex = { text: "a\n", write: async (text) => { if (fail) throw new Error("index.lock exists"); index.text = text; } };
    const { panel, init } = await openWindow(index);
    await panel.receive({ type: "viewer-compare-edit", sessionId: init.sessionId, version: 1, staged: "a\nS\n", local: "a\nL\n" });
    expect(panel.posted.filter((message) => message.type === "viewer-compare-saved")).toEqual([
      { type: "viewer-compare-saved", sessionId: init.sessionId, version: 1, sides: [2] },
    ]);
    expect(panel.posted).toContainEqual({ type: "viewer-compare-save-failed", sessionId: init.sessionId, version: 1, sides: [1] });
    fail = false;
    await panel.receive({ type: "viewer-compare-edit", sessionId: init.sessionId, version: 2, staged: "a\nS\n" });
    expect(panel.posted).toContainEqual({ type: "viewer-compare-saved", sessionId: init.sessionId, version: 2, sides: [1] });
    expect(index.text).toBe("a\nS\n");
  });

  it("Finish tries an edit that failed before once more, without the window sending it again", async () => {
    local.disk = "a\n";
    let fail = true;
    const index: FakeIndex = { text: "a\n", write: async (text) => { if (fail) throw new Error("index.lock exists"); index.text = text; } };
    const { panel, init } = await openWindow(index);
    await panel.receive({ type: "viewer-compare-edit", sessionId: init.sessionId, version: 1, staged: "a\nS\n" });
    await panel.receive({ type: "viewer-finish", sessionId: init.sessionId, result: "CANCEL", snapshot: null });
    expect(panel.disposed).toBe(false);
    fail = false;
    await panel.receive({ type: "viewer-finish", sessionId: init.sessionId, result: "CANCEL", snapshot: null });
    expect(index.text).toBe("a\nS\n");
    expect(panel.disposed).toBe(true);
    // One error per attempt: the failed edit was not written again by anything but the two Finishes.
    expect(showErrorMessage).toHaveBeenCalledTimes(2);
  });
});

describe("D20 #4: what was typed is never replaced by an older version, nor lost when the tab closes", () => {
  it("the window's own write coming back through the watchers is not an outside change (a failed save included)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    local.disk = "a\n";
    const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
    const { panel, init } = await openWindow(index);
    saveImpl = async () => false;
    await panel.receive({ type: "viewer-compare-edit", sessionId: init.sessionId, version: 1, staged: "a\nS\n", local: "a\nL\n" });
    watcherListeners.forEach((listener) => listener());
    vi.advanceTimersByTime(300);
    await settle();
    expect(panel.posted.filter((message) => message.type === "viewer-compare-update")).toEqual([]);
  });

  it("an outside change does not reach a side whose edit is not saved yet; the edit is not written over it unless the user keeps it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    for (const answer of ["Load File System Changes", "Keep Memory Changes"]) {
      conflictAnswer = answer;
      Object.assign(local, { disk: "a\n", text: "", dirty: false, opened: false });
      textDocuments.length = 0;
      let fail = true;
      const index: FakeIndex = { text: "a\n", write: async (text) => { if (fail) throw new Error("index.lock exists"); index.text = text; } };
      const { panel, init } = await openWindow(index);
      await panel.receive({ type: "viewer-compare-edit", sessionId: init.sessionId, version: 1, staged: "a\nmine\n" });
      index.text = "a\nstaged elsewhere\n";
      watcherListeners.forEach((listener) => listener());
      vi.advanceTimersByTime(300);
      await settle();
      expect(panel.posted.filter((message) => message.type === "viewer-compare-update")).toEqual([]);
      fail = false;
      showWarningMessage.mockClear();
      await panel.receive({ type: "viewer-compare-edit", sessionId: init.sessionId, version: 2, staged: "a\nmine\n" });
      await settle();
      // D21b-2 (GitIndexFileSystemRefresher.getApplyChangesHandler): the version changed since → asked (modal), not written before.
      expect(showWarningMessage.mock.calls.map((call) => [String(call[0]), call[1]?.modal])).toEqual([["Changes have been made to 'Staged: f.txt' in memory and on disk.", true]]);
      expect(index.text, String(answer)).toBe(answer === "Keep Memory Changes" ? "a\nmine\n" : "a\nstaged elsewhere\n");
      panel.dispose();
      await settle();
    }
  });

  it("closing the tab writes what the window sent, also an edit whose write had failed", async () => {
    local.disk = "a\n";
    let fail = true;
    const index: FakeIndex = { text: "a\n", write: async (text) => { if (fail) throw new Error("index.lock exists"); index.text = text; } };
    const { panel, init } = await openWindow(index);
    await panel.receive({ type: "viewer-compare-edit", sessionId: init.sessionId, version: 1, staged: "a\nmine\n" });
    expect(index.text).toBe("a\n");
    fail = false;
    panel.dispose();
    await settle();
    expect(index.text).toBe("a\nmine\n");
  });

  it("the window's save state: a side is modified until the version with its last edit is confirmed", async () => {
    const { CompareSaveState } = await import("../webview/merge/compareSave");
    const state = new CompareSaveState();
    state.edited(1);
    const first = state.take(() => "one")!;
    expect(first).toEqual({ version: 1, staged: "one", base: { 1: 0 } });
    // S20 cleared the side when sending: an older version arriving now replaced what was typed.
    expect(state.acceptsUpdate(1)).toBe(false);
    state.edited(1);
    const second = state.take(() => "two")!;
    state.confirmed(first.version, [1]);
    expect(state.acceptsUpdate(1)).toBe(false);
    state.confirmed(second.version, [1]);
    expect(state.acceptsUpdate(1)).toBe(true);
    // A failed save is sent again with the next send, even without a new edit.
    state.edited(2);
    const third = state.take(() => "three")!;
    state.failed(third.version, [2]);
    expect(state.take(() => "three again")).toEqual({ version: third.version + 1, local: "three again", base: { 2: 0 } });
    expect(state.acceptsUpdate(2)).toBe(false);
  });

  it("the window's save state: the failure of a version a newer send superseded sends nothing again", async () => {
    const { CompareSaveState } = await import("../webview/merge/compareSave");
    const state = new CompareSaveState();
    state.edited(1);
    const first = state.take(() => "one")!;
    state.edited(1);
    const second = state.take(() => "two")!;
    state.failed(first.version, [1]);
    state.confirmed(second.version, [1]);
    // The side is saved as "two": nothing is to be sent (a resend could fail and leave the extension
    // holding an edit the window thinks is saved — found by a 20000-sequence run).
    expect(state.take(() => "two")).toBeUndefined();
    expect(state.acceptsUpdate(1)).toBe(true);
  });
});

/**
 * Random interleavings of typing, sending (the ~50 ms timer, Finish, the tab hiding or closing),
 * message delivery in both directions, document / index operations finishing (or failing), outside
 * changes and the watchers' reloads. The webview side is the real CompareSaveState with the glue
 * of mergeViewer (typing → edited, timer/Finish/pagehide → take + post, messages → confirmed /
 * failed / acceptsUpdate); the extension side is the real showThreeVersionsDiff.
 */
describe("HEAD | Staged | Local saving: invariants over random sequences", () => {
  function random(seed: number) {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  type Side = 1 | 2;
  type Mode = "no-outside-changes" | "outside-changes";
  /** How often the sequences reached the states that matter (the test is not vacuous). */
  const stats = { failedOps: 0, finishRefused: 0, closedByFinish: 0, closedByTab: 0, outsideShown: 0, keptOutWhileUnsaved: 0 };

  async function run(seed: number, mode: Mode): Promise<string[]> {
    const { CompareSaveState } = await import("../webview/merge/compareSave");
    const next = random(seed);
    const chance = (p: number) => next() < p;
    const log: string[] = [];
    const violations: string[] = [];
    let failures = chance(0.7);
    const failRate = 0.35;

    // Document / index operations finish when the sequence says so.
    const ops: Array<{ name: string; finish: (ok: boolean) => void }> = [];
    const controlled = (name: string) => new Promise<boolean>((resolve) => ops.push({ name, finish: resolve }));
    local.disk = "local 0\n";
    const index: FakeIndex = {
      text: "staged 0\n",
      write: async (text) => {
        if (!(await controlled(`writeIndex ${JSON.stringify(text)}`))) throw new Error("index.lock exists");
        index.text = text;
        persisted[1].add(text);
        watcherListeners.forEach((listener) => listener());
      },
    };
    applyEditImpl = (text) => controlled(`applyEdit ${JSON.stringify(text)}`);
    saveImpl = async () => {
      const ok = await controlled("save");
      if (ok) persisted[2].add(local.text);
      return ok;
    };
    /** Texts each side had on disk at some time: what may be replaced in the window without losing input. */
    const persisted: Record<Side, Set<string>> = { 1: new Set(["staged 0\n"]), 2: new Set(["local 0\n"]) };

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { panel, init } = await openWindow(index);
    const toExtension: any[] = [];
    let delivered = 0;
    const webview = {
      state: new CompareSaveState(),
      text: { 1: init.texts[1], 2: init.texts[2] } as Record<Side, string>,
      timer: false,
      finished: false,
      closed: false,
      deferred: new Map<Side, { text: string; revision: number }>(),
    };
    const lastTyped: Record<Side, string | undefined> = { 1: undefined, 2: undefined };
    let typed = 0;
    const flush = () => {
      webview.timer = false;
      if (webview.closed) return;
      const edit = webview.state.take((side) => webview.text[side]);
      if (edit) toExtension.push({ type: "viewer-compare-edit", sessionId: init.sessionId, ...edit });
    };
    const applyUpdate = (side: Side, text: string, revision: number) => {
      if (!webview.state.acceptsUpdate(side)) {
        // Read before what was typed since was saved: it would replace the typing.
        stats.keptOutWhileUnsaved++;
        return;
      }
      // mergeViewer.updateCompareSide: the side's next edits are made from this version.
      webview.state.updated(side, revision);
      if (webview.text[side] === text) return;
      stats.outsideShown++;
      // The text replaced must be on disk already (or have been): otherwise what was typed is gone.
      if (!persisted[side].has(webview.text[side])) violations.push(`side ${side}: typed ${JSON.stringify(webview.text[side])} replaced by ${JSON.stringify(text)} before it was saved`);
      webview.text[side] = text;
    };
    const toWebview = () => panel.posted.slice(delivered);
    const deliverToWebview = () => {
      if (webview.closed) {
        delivered = panel.posted.length;
        return;
      }
      const message = panel.posted[delivered++];
      log.push(`→ webview ${message.type} ${JSON.stringify({ ...message, type: undefined, init: undefined, sessionId: undefined })}`);
      if (message.type === "viewer-compare-update") {
        if (mode === "no-outside-changes") violations.push(`an update with nothing changed outside: ${JSON.stringify(message)}`);
        if (webview.finished) webview.deferred.set(message.side, { text: message.text, revision: message.revision });
        else applyUpdate(message.side, message.text, message.revision);
      } else if (message.type === "viewer-compare-saved") webview.state.confirmed(message.version, message.sides);
      else if (message.type === "viewer-compare-save-failed") webview.state.failed(message.version, message.sides);
      else if (message.type === "viewer-finish-failed") {
        stats.finishRefused++;
        webview.finished = false;
        for (const [side, { text, revision }] of webview.deferred) applyUpdate(side, text, revision);
        webview.deferred.clear();
      }
    };
    const deliverToExtension = async () => {
      const message = toExtension.shift();
      log.push(`→ extension ${message.type} ${JSON.stringify({ ...message, type: undefined, sessionId: undefined })}`);
      void panel.receive(message);
      await settle();
    };
    /**
     * What a side must hold once the window closed: the last text typed into it. With outside
     * changes, a side the window had saved everything of when Finish was pressed may hold an outside
     * version that came later (the window never showed it); a side with input still to save must
     * hold that input — or an outside version written after that input was saved (the later write wins).
     */
    const expected = (side: Side, now: string) =>
      mode === "no-outside-changes" ? (lastTyped[side] ?? now)
        : !dirtyAtFinish[side] || overwrittenAfterSave[side].get(webview.text[side]) === now ? now
        : webview.text[side];
    /** Outside versions written over a text of the window after that text was saved: text → the latest such version. */
    const overwrittenAfterSave: Record<Side, Map<string, string>> = { 1: new Map(), 2: new Map() };
    const dirtyAtFinish: Record<Side, boolean> = { 1: false, 2: false };
    const checkClosedByFinish = () => {
      for (const side of [1, 2] as Side[]) {
        const now = side === 1 ? index.text : local.disk;
        if (now !== expected(side, now)) violations.push(`Finish closed the window with side ${side} = ${JSON.stringify(now)}, last edit ${JSON.stringify(expected(side, now))}`);
      }
      if (local.dirty) violations.push("Finish closed the window with the local document unsaved");
    };
    const finish = async () => {
      if (webview.finished || webview.closed) return;
      flush();
      for (const side of [1, 2] as Side[]) dirtyAtFinish[side] = webview.state.dirty(side);
      webview.finished = true;
      toExtension.push({ type: "viewer-finish", sessionId: init.sessionId, result: "CANCEL", snapshot: null });
    };

    const steps = 25 + Math.floor(next() * 35);
    for (let step = 0; step < steps && !panel.disposed; step++) {
      const roll = next();
      if (roll < 0.22) {
        if (webview.finished || webview.closed) continue;
        const side: Side = chance(0.5) ? 1 : 2;
        webview.text[side] = `${side === 1 ? "staged" : "local"} typed ${++typed}\n`;
        lastTyped[side] = webview.text[side];
        webview.state.edited(side);
        webview.timer = true;
        log.push(`type ${side} ${JSON.stringify(webview.text[side])}`);
      } else if (roll < 0.32) {
        if (webview.timer) {
          log.push("50 ms timer");
          flush();
        }
      } else if (roll < 0.47) {
        if (toExtension.length > 0) await deliverToExtension();
      } else if (roll < 0.62) {
        if (toWebview().length > 0) deliverToWebview();
      } else if (roll < 0.77) {
        const op = ops.shift();
        if (op) {
          const ok = !(failures && chance(failRate));
          if (!ok) stats.failedOps++;
          log.push(`${op.name} ${ok ? "ok" : "FAILS"}`);
          op.finish(ok);
          await settle();
        }
      } else if (roll < 0.83) {
        if (mode === "outside-changes" && !webview.finished) {
          const side: Side = chance(0.5) ? 1 : 2;
          const text = `${side === 1 ? "staged" : "local"} outside ${++typed}\n`;
          if (side === 1) index.text = text;
          else if (!local.dirty) {
            // A clean document follows its file (an unsaved one would conflict instead).
            local.disk = local.text = text;
            if (local.opened) documentListeners.forEach((listener) => listener({ document: textDocuments[0], contentChanges: [{}] }));
          } else continue;
          if (persisted[side].has(webview.text[side])) overwrittenAfterSave[side].set(webview.text[side], text);
          persisted[side].add(text);
          log.push(`outside change ${side} ${JSON.stringify(text)}`);
          watcherListeners.forEach((listener) => listener());
        }
      } else if (roll < 0.9) {
        log.push("reload timer");
        vi.advanceTimersByTime(300);
        await settle();
      } else if (roll < 0.96) {
        log.push("Finish (Esc)");
        await finish();
      } else if (mode === "no-outside-changes" && !webview.closed) {
        // The tab's close button: the webview sends what it has (pagehide / blur) and goes away.
        log.push("close tab");
        flush();
        webview.closed = true;
      }
      if (webview.closed && toExtension.length === 0 && !panel.disposed) {
        panel.dispose();
        stats.closedByTab++;
        log.push("panel disposed");
      }
      if (panel.disposed && !webview.closed) {
        stats.closedByFinish++;
        checkClosedByFinish();
      }
    }

    // The end: no more failures nor outside changes; everything is delivered, and Finish until it closes.
    failures = false;
    const quiesce = async () => {
      for (let i = 0; i < 200; i++) {
        if (webview.timer) flush();
        if (toExtension.length > 0) await deliverToExtension();
        else if (toWebview().length > 0 && !panel.disposed) deliverToWebview();
        else if (ops.length > 0) {
          ops.shift()!.finish(true);
          await settle();
        } else if (webview.closed && !panel.disposed) panel.dispose();
        else {
          vi.advanceTimersByTime(300);
          await settle();
          if ((panel.disposed || toWebview().length === 0) && ops.length === 0 && toExtension.length === 0) return;
        }
      }
      violations.push("never settled");
    };
    await quiesce();
    for (let attempt = 0; attempt < 3 && !panel.disposed; attempt++) {
      log.push("final Finish");
      await finish();
      await quiesce();
      if (panel.disposed) checkClosedByFinish();
    }
    if (!panel.disposed) violations.push("Finish never closed the window once saving worked");
    await quiesce();
    for (const side of [1, 2] as Side[]) {
      const now = side === 1 ? index.text : local.disk;
      if (now !== expected(side, now)) violations.push(`in the end side ${side} = ${JSON.stringify(now)}, expected ${JSON.stringify(expected(side, now))}`);
    }
    if (local.dirty) violations.push("in the end the local document is unsaved");
    vi.useRealTimers();
    return violations.length > 0 ? [`seed ${seed} (${mode}): ${violations.join("; ")}\n  ${log.join("\n  ")}`] : [];
  }

  /** D20_SEQUENCES=<n> runs more of them (a long run before a release). */
  const sequences = Number(process.env.D20_SEQUENCES) || 1000;
  for (const mode of ["no-outside-changes", "outside-changes"] as Mode[]) {
    it(`hold for ${sequences} random sequences (${mode})`, async () => {
      const failures: string[] = [];
      for (let seed = 1; seed <= sequences && failures.length === 0; seed++) {
        // Each sequence starts from fresh documents.
        Object.assign(local, { disk: "", text: "", dirty: false, opened: false });
        textDocuments.length = 0;
        documentListeners.length = 0;
        watcherListeners.length = 0;
        failures.push(...(await run(seed, mode)));
      }
      expect(failures).toEqual([]);
    }, 600_000);
  }

  it("the sequences reached every state that matters", () => {
    if (process.env.D20_STATS) console.log(JSON.stringify(stats));
    for (const [state, count] of Object.entries(stats)) expect(count, state).toBeGreaterThan(10);
  });
});
