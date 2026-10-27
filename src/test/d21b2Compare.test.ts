import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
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


// D21b-2: HEAD | Staged | Local (GitStageDiffUtil.compareThreeVersions) and the file's other writers.
// #2  A write of a side goes ahead only while the version still is what the window's text was made
//     from (GitIndexFileSystemRefresher.getApplyChangesHandler: "Detected memory-disk conflict" →
//     not written; MemoryDiskConflictResolver asks Show Difference / Keep Memory Changes / Load File
//     System Changes). Not written: kept in the window and in a draft, and the user told which
//     window and which side. The same check for every write: an open window's, two windows at once,
//     a closed window's retry, after outside writes (Commit view, editor, terminal).
// #6  The versions are read after the writes already queued on the repository (repository lock).
// #9  The window opens at once and shows what it waits for (LoadingDiffRequest), with Cancel.
// #11 Drafts never replace one another (time + window in the name); all are listed; a draft is
//     removed only once its text is written or the user discards it.
// #13 One file, one key: case (case-insensitive volume) and symbolic links.

const createWebviewPanel = vi.fn();
const showErrorMessage = vi.fn();
const showInformationMessage = vi.fn();
/**
 * The user's answers. The conflict dialog (modal, MemoryDiskConflictResolver) is answered by
 * `answerConflict` with a button's title; undefined is Esc / closing it, which VS Code answers with
 * the close affordance (Keep Memory Changes). Other notifications by `answerOffer`.
 */
let answerConflict: (message: string, detail: string) => Promise<string | undefined> = async () => undefined;
let answerOffer: (message: string) => Promise<string | undefined> = async () => undefined;
const showWarningMessage = vi.fn(async (message: string, ...rest: any[]) => {
  const items = rest.filter((item) => item && typeof item === "object" && "title" in item);
  if (!items.some((item) => item.title === "Keep Memory Changes")) return answerOffer(message);
  const title = await answerConflict(message, String(rest[0]?.detail ?? ""));
  return items.find((item) => item.title === title) ?? items.find((item) => item.isCloseAffordance);
});
let pickAnswer: (items: any[]) => any = () => undefined;
const showQuickPick = vi.fn(async (items: any[]) => pickAnswer(items));
const showTextDocument = vi.fn(async () => undefined);
const executeCommand = vi.fn(async () => undefined);
/**
 * The local file: its document (text, dirty, encoding, version) and the disk (`bytes` when they are
 * not the UTF-8 of `disk`; `deleted`).
 */
const local: { disk: string; text: string; dirty: boolean; opened: boolean; bytes?: Buffer; deleted?: boolean; encoding: string; version: number } = { disk: "", text: "", dirty: false, opened: false, encoding: "utf8", version: 1 };
/** VS Code's encodings as the tests need them (workspace.decode / encode, VS Code 1.100+). */
const GBK: Record<string, number[]> = { "中": [0xd6, 0xd0], "文": [0xce, 0xc4] };
function encodeAs(text: string, encoding: string): Buffer {
  switch (encoding) {
    case "utf8": return Buffer.from(text, "utf8");
    case "utf8bom": return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, "utf8")]);
    case "utf16le": return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
    case "windows1252":
      if ([...text].some((ch) => ch.charCodeAt(0) > 255)) throw new Error("not in windows1252");
      return Buffer.from(text, "latin1");
    case "gbk":
      return Buffer.concat([...text].map((ch) => {
        if (GBK[ch]) return Buffer.from(GBK[ch]);
        if (ch.charCodeAt(0) < 128) return Buffer.from(ch);
        throw new Error("not in gbk");
      }));
  }
  throw new Error(`unknown encoding ${encoding}`);
}
const LABELS: Record<string, string> = { utf8: "utf-8", utf8bom: "utf-8", utf16le: "utf-16le", windows1252: "windows-1252", gbk: "gbk" };
function bomOf(bytes: Uint8Array): string | undefined {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf8bom";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf16le";
  return undefined;
}
/** The encoding configured for the file (files.encoding), used by decode / encode with { uri }. */
let configuredEncoding = "utf8";
const decodeMock = async (bytes: Uint8Array, options: { encoding?: string; uri?: unknown }) => {
  const encoding = options.encoding ?? bomOf(bytes) ?? configuredEncoding;
  if (!encoding.startsWith("utf16") && Buffer.from(bytes).includes(0)) throw new Error("binary");
  return new TextDecoder(LABELS[encoding] ?? "utf-8").decode(bytes);
};
const encodeMock = async (text: string, options: { encoding?: string; uri?: unknown }) => encodeAs(text, options.encoding ?? configuredEncoding);
let applyEditImpl: (text: string) => Promise<boolean> = async () => true;
let saveImpl: () => Promise<boolean> = async () => true;
/** Every change of the local document's text: [before, after] (the window's applyEdit, the editor). */
let onLocalEdit: (before: string, after: string) => void = () => undefined;
const textDocuments: any[] = [];
const documentListeners: Array<(event: any) => void> = [];
const watcherListeners: Array<() => void> = [];
const LOCAL_PATH = "/fake/repo/f.txt";
/** The local document changed (an open document only: VS Code reports changes of documents it has). */
const fireDocument = () => {
  if (textDocuments[0]) documentListeners.slice().forEach((listener) => listener({ document: textDocuments[0], contentChanges: [{}] }));
};

function localDocument(fsPath: string) {
  return {
    uri: { scheme: "file", fsPath, toString: () => `file://${fsPath}` },
    getText: () => local.text,
    get isDirty() {
      return local.dirty;
    },
    get encoding() {
      return local.encoding;
    },
    get version() {
      return local.version;
    },
    positionAt: (offset: number) => offset,
    save: async () => {
      const ok = await saveImpl();
      if (!ok) return false;
      local.disk = local.text;
      local.bytes = local.encoding === "utf8" ? undefined : encodeAs(local.text, local.encoding);
      local.deleted = false;
      local.dirty = false;
      watcherListeners.slice().forEach((listener) => listener());
      return true;
    },
  };
}

vi.mock("vscode", () => ({
  window: {
    showInformationMessage,
    showErrorMessage,
    showWarningMessage,
    showQuickPick,
    createWebviewPanel,
    showTextDocument,
    withProgress: async (_o: unknown, task: (p: unknown) => unknown) => task({ report() {} }),
  },
  commands: { executeCommand },
  workspace: {
    getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback }),
    textDocuments,
    createFileSystemWatcher: () => {
      const on = (listener: () => void) => {
        watcherListeners.push(listener);
        return { dispose: () => watcherListeners.includes(listener) && watcherListeners.splice(watcherListeners.indexOf(listener), 1) };
      };
      return { onDidChange: on, onDidCreate: on, onDidDelete: on, dispose() {} };
    },
    onDidChangeTextDocument: (listener: (event: any) => void) => {
      documentListeners.push(listener);
      return { dispose: () => documentListeners.includes(listener) && documentListeners.splice(documentListeners.indexOf(listener), 1) };
    },
    onDidCloseTextDocument: () => ({ dispose() {} }),
    fs: {
      readFile: async () => {
        if (local.deleted) throw Object.assign(new Error("file:///fake/repo/f.txt"), { name: "EntryNotFound (FileSystemError)", code: "FileNotFound" });
        return local.bytes ?? Buffer.from(local.disk);
      },
      stat: async () => ({ mtime: 0 }),
    },
    decode: decodeMock,
    encode: encodeMock,
    openTextDocument: async (uri: { fsPath: string }) => {
      if (uri.fsPath !== LOCAL_PATH) return { uri, getText: () => fs.readFileSync(uri.fsPath, "utf8") };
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
      onLocalEdit(local.text, text);
      local.text = text;
      local.dirty = true;
      local.version++;
      documentListeners.slice().forEach((listener) => listener({ document: textDocuments[0], contentChanges: [{}] }));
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
  ProgressLocation: { Notification: 15, Window: 10 },
  RelativePattern: class {
    constructor(readonly base: unknown, readonly pattern: string) {}
  },
}));

let storage: string;
beforeEach(() => {
  createWebviewPanel.mockReset();
  showErrorMessage.mockReset();
  showInformationMessage.mockReset();
  showWarningMessage.mockClear();
  showQuickPick.mockClear();
  executeCommand.mockClear();
  answerConflict = async () => undefined;
  configuredEncoding = "utf8";
  answerOffer = async () => undefined;
  pickAnswer = () => undefined;
  Object.assign(local, { disk: "", text: "", dirty: false, opened: false, bytes: undefined, deleted: false, encoding: "utf8", version: 1 });
  applyEditImpl = async () => true;
  saveImpl = async () => true;
  onLocalEdit = () => undefined;
  textDocuments.length = 0;
  documentListeners.length = 0;
  watcherListeners.length = 0;
  storage = fs.mkdtempSync(path.join(os.tmpdir(), "d21b2-drafts-"));
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(storage, { recursive: true, force: true });
});

function fakePanel() {
  let listener: (message: any) => Promise<void> = async () => undefined;
  const disposeListeners: Array<() => void> = [];
  const panel: any = {
    posted: [] as any[],
    disposed: false,
    onDidDispose: (callback: () => void) => {
      disposeListeners.push(callback);
      return { dispose() {} };
    },
    dispose: () => {
      if (panel.disposed) return;
      panel.disposed = true;
      disposeListeners.forEach((callback) => callback());
    },
    reveal() {},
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

/** The index: its text (or its bytes when they are not that text's UTF-8), and how each write goes (decided by `write`). */
interface FakeIndex {
  text: string;
  bytes?: Buffer;
  write: (content: any) => Promise<void>;
}

const context = () => ({ extensionUri: { fsPath: "/ext" }, globalStorageUri: { fsPath: storage }, globalState: { get: () => undefined, update: vi.fn() } });

/**
 * A GitService stand-in: the window reads the index and HEAD as Git stores them (ls-files -s /
 * ls-tree for the entry, cat-file for the bytes); `head` undefined: the file is not in HEAD;
 * `unmerged`: the index has conflict stages.
 */
function fakeService(index: FakeIndex, root = "/fake/repo", options: { head?: string | null; unmerged?: boolean } = {}): any {
  const head = options.head === undefined ? "h\n" : options.head;
  const blobs = new Map<string, Buffer>();
  const oid = (bytes: Buffer) => {
    const id = createHash("sha1").update(bytes).digest("hex");
    blobs.set(id, bytes);
    return id;
  };
  return {
    workspaceRoot: root,
    getFileAtRevision: async () => head ?? "",
    getFileFromIndex: async () => index.text,
    // D25: returns the blob it wrote (the version the window knows the entry has then).
    writeIndexContent: async (_path: string, content: string | Uint8Array) => { await index.write(writtenContent(content)); return oid(Buffer.from(content)); },
    git: async (args: string[]) => {
      if (args[0] === "ls-files") {
        if (options.unmerged) return ["1", "2", "3"].map((stage) => `100644 ${oid(Buffer.from(`stage ${stage}\n`))} ${stage}\tf.txt`).join("\n") + "\n";
        return `100644 ${oid(index.bytes ?? Buffer.from(index.text))} 0\tf.txt\n`;
      }
      if (args[0] === "ls-tree") return head === null ? "" : `100644 blob ${oid(Buffer.from(head))}\tf.txt\n`;
      return "abcdef1234567890\n";
    },
    gitBuffer: async (args: string[]) => blobs.get(args[args.length - 1]) ?? Buffer.alloc(0),
  };
}

/** Starts opening a window: the panel is created at once; `loaded` settles when its versions are read. */
async function startWindow(index: FakeIndex, filePath = "f.txt") {
  const panel = fakePanel();
  createWebviewPanel.mockReturnValueOnce(panel);
  const { showThreeVersionsDiff } = await import("../providers/MergeConflictsPanels");
  const vscode = await import("vscode");
  const loaded = showThreeVersionsDiff(context() as any, fakeService(index), filePath, vscode.Uri.file(LOCAL_PATH) as any);
  return { panel, loaded };
}

/** Opens a window (resolves once it can be edited); the texts it read are in init.texts. */
async function openWindow(index: FakeIndex, filePath = "f.txt") {
  const { panel, loaded } = await startWindow(index, filePath);
  await loaded;
  await panel.receive({ type: "ready" });
  const init = panel.posted.find((message: any) => message.type === "viewer-init").init;
  return { panel, init };
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};

function drafts(): Record<string, string> {
  const dir = path.join(storage, "three-versions-drafts");
  if (!fs.existsSync(dir)) return {};
  return Object.fromEntries(fs.readdirSync(dir).filter((name) => !name.endsWith(".json")).map((name) => [name, fs.readFileSync(path.join(dir, name), "utf8")]));
}

/** The conflict dialogs shown: "message\ndetail" each. */
const conflictPrompts = () => showWarningMessage.mock.calls
  .filter((call) => call.some((item: any) => item?.title === "Keep Memory Changes"))
  .map((call) => `${String(call[0])}\n${String((call[1] as any)?.detail ?? "")}`);

/** A conflict dialog answered by the test (`answer(title)`, undefined: Esc), shown when `shown` is true. */
function deferredAnswers() {
  const state: { shown: number; answer: (title: string | undefined) => void } = { shown: 0, answer: () => undefined };
  answerConflict = () => new Promise((resolve) => {
    state.shown++;
    state.answer = resolve;
  });
  return state;
}

describe("D21b-2 #2: a write goes ahead only while the version is what the window's text was made from", () => {
  it("B1: window A's write failed and A stays open; B opens, edits, saves; A closed: A's text is not written over B's without the user's answer, naming window and side", async () => {
    for (const choice of ["Load File System Changes", "Keep Memory Changes"]) {
      showWarningMessage.mockClear();
      Object.assign(local, { disk: "a\n", opened: false });
      textDocuments.length = 0;
      let fail = true;
      const index: FakeIndex = { text: "a\n", write: async (text) => { if (fail) throw new Error("index.lock exists"); index.text = text; } };
      const a = await openWindow(index);
      await a.panel.receive({ type: "viewer-compare-edit", sessionId: a.init.sessionId, version: 1, staged: "a\nold\n", base: { 1: 0 } });
      await settle();
      expect(index.text).toBe("a\n");
      fail = false;
      const b = await openWindow(index);
      expect(b.init.texts[1]).toBe("a\n");
      await b.panel.receive({ type: "viewer-compare-edit", sessionId: b.init.sessionId, version: 1, staged: "a\nnew\n", base: { 1: 0 } });
      await settle();
      expect(index.text).toBe("a\nnew\n");
      const dialog = deferredAnswers();
      a.panel.dispose(); // the old window's retry on close
      await settle();
      expect(index.text, "not written before the answer").toBe("a\nnew\n");
      expect(dialog.shown).toBe(1);
      expect(conflictPrompts()).toEqual([expect.stringMatching(new RegExp(`^Changes have been made to 'Staged: f\\.txt' in memory and on disk\\.\\nMemory: what was typed in the Staged pane of HEAD \\| Staged \\| Local window #${a.init.sessionId} \\(opened .*\\), now closed\\.\\nDisk: the index, changed by HEAD \\| Staged \\| Local window #${b.init.sessionId} `))]);
      expect(Object.values(drafts()), "kept in a draft while asked").toEqual(["a\nold\n"]);
      dialog.answer(choice);
      await settle();
      expect(index.text).toBe(choice === "Keep Memory Changes" ? "a\nold\n" : "a\nnew\n");
      expect(drafts(), "written, or discarded by Load File System Changes").toEqual({});
      b.panel.dispose();
      await settle();
    }
  });

  it("two windows open at once, both saving: the older text is not written over the newer one; Keep Memory Changes writes it, Load File System Changes shows the other", async () => {
    for (const choice of ["Keep Memory Changes", "Load File System Changes"]) {
      showWarningMessage.mockClear();
      local.disk = "a\n";
      const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
      const a = await openWindow(index);
      const b = await openWindow(index);
      await b.panel.receive({ type: "viewer-compare-edit", sessionId: b.init.sessionId, version: 1, staged: "a\nfrom B\n", base: { 1: 0 } });
      await settle();
      expect(index.text).toBe("a\nfrom B\n");
      const dialog = deferredAnswers();
      // A's text was made from "a\n" (A never took B's version): not written over it.
      void a.panel.receive({ type: "viewer-compare-edit", sessionId: a.init.sessionId, version: 1, staged: "a\nfrom A\n", base: { 1: 0 } });
      await settle();
      expect(index.text).toBe("a\nfrom B\n");
      expect(conflictPrompts()).toEqual([
        expect.stringMatching(new RegExp(`^Changes have been made to 'Staged: f\\.txt' in memory and on disk\\.\\nMemory: what was typed in the Staged pane of HEAD \\| Staged \\| Local window #${a.init.sessionId} \\(opened .*\\)\\.\\nDisk: the index, changed by HEAD \\| Staged \\| Local window #${b.init.sessionId} `)),
      ]);
      expect(showWarningMessage.mock.calls[0][1]).toMatchObject({ modal: true });
      // UIBundle: OK = Load File System Changes (the default), Cancel = Keep Memory Changes, then Show Difference.
      expect(showWarningMessage.mock.calls[0].slice(2)).toEqual([{ title: "Load File System Changes" }, { title: "Keep Memory Changes", isCloseAffordance: true }, { title: "Show Difference" }]);
      expect(Object.values(drafts())).toEqual(["a\nfrom A\n"]);
      dialog.answer(choice);
      await settle();
      if (choice === "Keep Memory Changes") {
        expect(index.text).toBe("a\nfrom A\n");
        expect(a.panel.posted).toContainEqual({ type: "viewer-compare-saved", sessionId: a.init.sessionId, version: 1, sides: [1] });
      } else {
        expect(index.text).toBe("a\nfrom B\n");
        const update = a.panel.posted.find((message: any) => message.type === "viewer-compare-update" && message.force);
        expect(update).toMatchObject({ side: 1, text: "a\nfrom B\n", force: true });
        // An edit made before the window took it is dropped; one made from it is written.
        await a.panel.receive({ type: "viewer-compare-edit", sessionId: a.init.sessionId, version: 2, staged: "a\nfrom A again\n", base: { 1: 0 } });
        await settle();
        expect(index.text).toBe("a\nfrom B\n");
        await a.panel.receive({ type: "viewer-compare-edit", sessionId: a.init.sessionId, version: 3, staged: "a\nfrom B\nand A\n", base: { 1: update.revision } });
        await settle();
        expect(index.text).toBe("a\nfrom B\nand A\n");
      }
      expect(drafts(), "the draft goes once its text is written or the user discarded it").toEqual({});
      a.panel.dispose();
      b.panel.dispose();
      await settle();
      expect(drafts()).toEqual({});
    }
  });

  it("Show Difference shows the version now (File system content) and the window's text (Memory content), then asks again", async () => {
    local.disk = "a\n";
    const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
    const w = await openWindow(index);
    index.text = "z\n";
    const answers = ["Show Difference", "Load File System Changes"];
    answerConflict = async () => answers.shift();
    await w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, staged: "a\nmine\n", base: { 1: 0 } });
    await settle();
    expect(conflictPrompts()).toHaveLength(2);
    const diff = (executeCommand.mock.calls as any[][]).find((call) => call[0] === "vscode.diff")!;
    expect(diff[3]).toBe("File Cache Conflict Staged: f.txt");
    const { MergeCompareContentProvider } = await import("../providers/MergeConflictsPanels");
    const provider = new MergeCompareContentProvider();
    expect([diff[1].path, provider.provideTextDocumentContent(diff[1])]).toEqual(["/File system content/f.txt", "z\n"]);
    expect([diff[2].path, provider.provideTextDocumentContent(diff[2])]).toEqual(["/Memory content/f.txt", "a\nmine\n"]);
    expect(index.text).toBe("z\n");
  });

  it("an outside write the window was told about but had not taken (it was typing): its edit is a conflict; once taken, edits are written", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    local.disk = "a\n";
    const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
    const w = await openWindow(index);
    index.text = "a\nstaged in the terminal\n";
    watcherListeners.slice().forEach((listener) => listener());
    vi.advanceTimersByTime(300);
    await settle();
    const update = w.panel.posted.find((message: any) => message.type === "viewer-compare-update");
    expect(update).toMatchObject({ side: 1, text: "a\nstaged in the terminal\n" });
    // The webview was typing (not saved yet): it kept its text, made from revision 0.
    answerConflict = async () => "Load File System Changes";
    await w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, staged: "a\ntyped\n", base: { 1: 0 } });
    await settle();
    expect(index.text).toBe("a\nstaged in the terminal\n");
    expect(conflictPrompts()).toHaveLength(1);
    const forced = w.panel.posted.filter((message: any) => message.type === "viewer-compare-update" && message.force);
    expect(forced).toHaveLength(1);
    await w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 2, staged: "a\nstaged in the terminal\nmine\n", base: { 1: forced[0].revision } });
    await settle();
    expect(index.text).toBe("a\nstaged in the terminal\nmine\n");
    await w.panel.receive({ type: "viewer-finish", sessionId: w.init.sessionId, result: "CANCEL", snapshot: null });
    expect(w.panel.disposed).toBe(true);
  });

  it("an outside version the window took: its edits are made from it and written without a conflict", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    local.disk = "a\n";
    const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
    const w = await openWindow(index);
    index.text = "b\n";
    watcherListeners.slice().forEach((listener) => listener());
    vi.advanceTimersByTime(300);
    await settle();
    const update = w.panel.posted.find((message: any) => message.type === "viewer-compare-update");
    await w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, staged: "b\nc\n", base: { 1: update.revision } });
    await settle();
    expect(index.text).toBe("b\nc\n");
    expect(conflictPrompts()).toEqual([]);
  });

  it("the Commit view writes the index while the window's write waits: the window's write does not undo it", async () => {
    local.disk = "a\n";
    const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
    const w = await openWindow(index);
    const { withRepositoryLock } = await import("../git/repositoryLock");
    let release!: () => void;
    const update = withRepositoryLock("/fake/repo", "Git Update", () => new Promise<void>((resolve) => (release = resolve)));
    const rollback = withRepositoryLock("/fake/repo", "Rollback", async () => void (index.text = "rolled back\n"));
    const dialog = deferredAnswers();
    void w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, staged: "a\nmine\n", base: { 1: 0 } });
    await settle();
    release();
    await update;
    await rollback;
    await settle();
    expect(index.text).toBe("rolled back\n");
    expect(conflictPrompts()).toEqual([expect.stringMatching(new RegExp(`window #${w.init.sessionId} .*\\nDisk: the index, changed outside the window\\.$`))]);
    expect(Object.values(drafts())).toEqual(["a\nmine\n"]);
    dialog.answer("Load File System Changes");
    await settle();
    expect(index.text).toBe("rolled back\n");
    expect(drafts()).toEqual({});
  });

  it("the local side: typing in the editor after the window read the file is not overwritten by the window's edit; the dialog says it is the editor's", async () => {
    local.disk = "a\n";
    const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
    const vscode = await import("vscode");
    await vscode.workspace.openTextDocument(vscode.Uri.file(LOCAL_PATH) as any); // open in an editor
    const w = await openWindow(index);
    local.text = "a\ntyped in the editor\n";
    local.dirty = true;
    local.version++;
    const dialog = deferredAnswers();
    void w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, local: "a\nfrom the window\n", base: { 2: 0 } });
    await settle();
    expect(local.text).toBe("a\ntyped in the editor\n");
    expect(conflictPrompts()).toEqual([expect.stringMatching(/^Changes have been made to 'f\.txt' in memory and in its editor \(not saved\)\.\nMemory: what was typed in the Local pane of HEAD \| Staged \| Local window #\d+ \(opened .*\)\.\nEditor: f\.txt has changes that are not saved\.$/)]);
    expect(Object.values(drafts())).toEqual(["a\nfrom the window\n"]);
    dialog.answer("Load File System Changes");
    await settle();
    expect(w.panel.posted.find((message: any) => message.type === "viewer-compare-update" && message.force)).toMatchObject({ side: 2, text: "a\ntyped in the editor\n" });
    expect(local.text).toBe("a\ntyped in the editor\n");
  });

  it("an edit that the version already holds is not a conflict", async () => {
    local.disk = "a\n";
    const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
    const w = await openWindow(index);
    index.text = "a\nsame\n";
    await w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, staged: "a\nsame\n", base: { 1: 0 } });
    await settle();
    expect(w.panel.posted).toContainEqual({ type: "viewer-compare-saved", sessionId: w.init.sessionId, version: 1, sides: [1] });
    expect(conflictPrompts()).toEqual([]);
  });

  it("Esc in the dialog keeps the window's text (Cancel = Keep Memory Changes); Finish waits for the answer and then closes", async () => {
    local.disk = "a\n";
    const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
    const w = await openWindow(index);
    index.text = "z\n";
    const dialog = deferredAnswers();
    void w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, staged: "a\nmine\n", base: { 1: 0 } });
    await settle();
    const finish = w.panel.receive({ type: "viewer-finish", sessionId: w.init.sessionId, result: "CANCEL", snapshot: null });
    await settle();
    expect(dialog.shown).toBe(1);
    expect(w.panel.disposed, "the dialog is open: Finish waits for it").toBe(false);
    expect(w.panel.posted.some((message: any) => message.type === "viewer-finish-failed")).toBe(false);
    dialog.answer(undefined);
    await finish;
    expect(index.text).toBe("a\nmine\n");
    expect(w.panel.disposed).toBe(true);
    expect(drafts()).toEqual({});
  });

  it("a closed window's late retry after the editor's Stage changed the index: asked (the window named as closed); Load File System Changes keeps the Stage", async () => {
    local.disk = "a\n";
    const writes: Array<{ text: string; finish: (ok: boolean) => void }> = [];
    const index: FakeIndex = {
      text: "a\n",
      write: (text) => new Promise<void>((resolve, reject) => writes.push({ text, finish: (ok) => (ok ? ((index.text = text), resolve()) : reject(new Error("index.lock exists"))) })),
    };
    const w = await openWindow(index);
    void w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, staged: "a\nold\n", base: { 1: 0 } });
    await settle();
    writes.shift()!.finish(false);
    await settle();
    // The editor's Stage is asked for (queued on the repository) and then the window is closed.
    const { writeFile } = await import("../git/fileWrites");
    const { withRepositoryLock } = await import("../git/repositoryLock");
    let release!: () => void;
    const holder = withRepositoryLock("/fake/repo", "Git rebase", () => new Promise<void>((resolve) => (release = resolve)));
    const stage = writeFile("/fake/repo", "f.txt", "Staging Files", async () => void (index.text = "a\nstaged hunk\n"));
    const dialog = deferredAnswers();
    w.panel.dispose();
    await settle();
    release();
    await holder;
    await stage;
    await settle();
    expect(writes).toEqual([]);
    expect(conflictPrompts()).toEqual([expect.stringMatching(/, now closed\.\nDisk: the index, changed outside the window\.$/)]);
    expect(Object.values(drafts())).toEqual(["a\nold\n"]);
    dialog.answer("Load File System Changes");
    await settle();
    expect(index.text).toBe("a\nstaged hunk\n");
    expect(drafts()).toEqual({});
  });
});

describe("D21b-2 #6: the versions are read after the writes already queued on the repository", () => {
  it("B5: the Commit view's Rollback queued behind an Update: the window reads what it leaves, and its edit keeps it", async () => {
    local.disk = "a\nB\n";
    const index: FakeIndex = { text: "a\nB\n", write: async (text) => void (index.text = text) };
    const { withRepositoryLock } = await import("../git/repositoryLock");
    let release!: () => void;
    const update = withRepositoryLock("/fake/repo", "Git Update", () => new Promise<void>((resolve) => (release = resolve)));
    const rollback = withRepositoryLock("/fake/repo", "Rollback", async () => {
      index.text = "a\nb\n";
      local.disk = "a\nb\n";
    });
    const { panel, loaded } = await startWindow(index);
    expect(createWebviewPanel).toHaveBeenCalledTimes(1); // open at once
    await settle();
    release();
    await update;
    await rollback;
    await loaded;
    await panel.receive({ type: "ready" });
    const init = panel.posted.find((message: any) => message.type === "viewer-init").init;
    expect(init.texts.slice(1)).toEqual(["a\nb\n", "a\nb\n"]);
    await panel.receive({ type: "viewer-compare-edit", sessionId: init.sessionId, version: 1, staged: "a\nb\nnew\n", base: { 1: 0 } });
    await settle();
    expect(index.text).toBe("a\nb\nnew\n");
  });

  it("an open, unmodified document that has not followed its file yet (just after the Rollback): the file is read, and the window's edit keeps it", async () => {
    local.disk = "a\nlocal\n";
    const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
    const vscode = await import("vscode");
    await vscode.workspace.openTextDocument(vscode.Uri.file(LOCAL_PATH) as any); // open, not modified
    local.disk = "a\n"; // `git checkout -- f.txt`: the document still shows "a\nlocal\n" for a moment
    const w = await openWindow(index);
    expect(w.init.texts[2]).toBe("a\n");
    await w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, local: "a\nmine\n", base: { 2: 0 } });
    await settle();
    expect(local.disk).toBe("a\nmine\n");
    expect(conflictPrompts()).toEqual([]);
  });

  it("the merge window (Resolve Conflicts) reads the conflict after the writes queued on the repository", async () => {
    const { withRepositoryLock } = await import("../git/repositoryLock");
    let release!: () => void;
    const held = withRepositoryLock("/fake/merge", "Rollback", () => new Promise<void>((resolve) => (release = resolve)));
    const reads: string[] = [];
    let state = "before";
    const service: any = {
      workspaceRoot: "/fake/merge",
      loadMergeRevisions: async () => {
        reads.push(state);
        return { base: Buffer.from("b\n"), yours: Buffer.from("y\n"), theirs: Buffer.from("t\n"), conflictType: "DEFAULT", special: false, stamp: state };
      },
      getMergeConflictContext: async () => null,
    };
    const panel = fakePanel();
    createWebviewPanel.mockReturnValueOnce(panel);
    const { showMergeWindowForFile } = await import("../providers/MergeConflictsPanels");
    const opening = showMergeWindowForFile(context() as any, service, "m.txt");
    await settle();
    expect(reads).toEqual([]);
    state = "after";
    release();
    await held;
    await settle();
    expect(reads).toEqual(["after"]);
    panel.dispose();
    await opening;
  });
});

describe("D21b-2 #9: the window opens at once and waits with Cancel", () => {
  async function failedClosedWindowQueued(index: FakeIndex) {
    const a = await openWindow(index);
    await a.panel.receive({ type: "viewer-compare-edit", sessionId: a.init.sessionId, version: 1, staged: "a\nold\n", base: { 1: 0 } });
    await settle();
    const { withRepositoryLock } = await import("../git/repositoryLock");
    let release!: () => void;
    const held = withRepositoryLock("/fake/repo", "Git rebase", () => new Promise<void>((resolve) => (release = resolve)));
    a.panel.dispose(); // its retry waits for the rebase
    await settle();
    return { release: () => release(), held };
  }

  it("B2: while an older write waits for a long operation, the window opened again shows the wait at once; Cancel closes it and the older write still goes", async () => {
    local.disk = "a\n";
    let fail = true;
    const index: FakeIndex = { text: "a\n", write: async (text) => { if (fail) throw new Error("index.lock exists"); index.text = text; } };
    const queued = await failedClosedWindowQueued(index);
    fail = false;
    const { panel, loaded } = await startWindow(index);
    let done = false;
    void loaded.then(() => (done = true));
    await settle();
    expect(createWebviewPanel).toHaveBeenCalledTimes(2);
    await panel.receive({ type: "ready" });
    const loading = panel.posted.find((message: any) => message.type === "viewer-loading");
    expect(loading).toMatchObject({ message: "Loading...", detail: "Waiting for f.txt to be saved… Local changes are not available until Git rebase is finished." });
    expect(done).toBe(false);
    await panel.receive({ type: "viewer-cancel", sessionId: loading.sessionId });
    await settle();
    expect(panel.disposed).toBe(true);
    expect(done).toBe(true);
    queued.release();
    await queued.held;
    await settle();
    expect(index.text).toBe("a\nold\n");
    expect(panel.posted.some((message: any) => message.type === "viewer-init")).toBe(false);
  });

  it("not cancelled: once the wait ends the window shows what the older write left", async () => {
    local.disk = "a\n";
    let fail = true;
    const index: FakeIndex = { text: "a\n", write: async (text) => { if (fail) throw new Error("index.lock exists"); index.text = text; } };
    const queued = await failedClosedWindowQueued(index);
    fail = false;
    const { panel, loaded } = await startWindow(index);
    await panel.receive({ type: "ready" });
    expect(panel.posted.map((message: any) => message.type)).toEqual(["viewer-loading"]);
    queued.release();
    await queued.held;
    await loaded;
    await settle();
    const init = panel.posted.find((message: any) => message.type === "viewer-init")?.init;
    expect(init.texts[1]).toBe("a\nold\n");
  });

  it("an operation holding the repository: the window says which, and reads after it", async () => {
    local.disk = "a\n";
    const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
    const { withRepositoryLock } = await import("../git/repositoryLock");
    let release!: () => void;
    const held = withRepositoryLock("/fake/repo", "Git Update", () => new Promise<void>((resolve) => (release = resolve)));
    const { panel, loaded } = await startWindow(index);
    await panel.receive({ type: "ready" });
    expect(panel.posted).toContainEqual(expect.objectContaining({ type: "viewer-loading", detail: "Waiting for the operation in progress to finish… Local changes are not available until Git Update is finished." }));
    index.text = "updated\n";
    release();
    await held;
    await loaded;
    expect(panel.posted.find((message: any) => message.type === "viewer-init").init.texts[1]).toBe("updated\n");
  });
});

describe("D21b-2 #11: drafts never replace one another", () => {
  it("B4: a second failed window keeps its own draft; both are listed; each goes only once its text is written", async () => {
    local.disk = "a\n";
    let fail = true;
    const index: FakeIndex = { text: "a\n", write: async (text) => { if (fail) throw new Error("index.lock exists"); index.text = text; } };
    const first = await openWindow(index);
    await first.panel.receive({ type: "viewer-compare-edit", sessionId: first.init.sessionId, version: 1, staged: "a\nfirst draft\n", base: { 1: 0 } });
    first.panel.dispose();
    await settle();
    const second = await openWindow(index);
    await second.panel.receive({ type: "viewer-compare-edit", sessionId: second.init.sessionId, version: 1, staged: "a\nsecond\n", base: { 1: 0 } });
    showWarningMessage.mockClear();
    second.panel.dispose();
    await settle();
    expect(Object.values(drafts()).sort()).toEqual(["a\nfirst draft\n", "a\nsecond\n"]);
    // Named after the file, side, time and window.
    const names = Object.keys(drafts());
    for (const window of [first.init.sessionId, second.init.sessionId]) {
      expect(names.some((name) => new RegExp(`-staged-\\d{8}-\\d{6}-\\d{3}-w${window}-[0-9a-f]{6}-f\\.txt$`).test(name)), names.join()).toBe(true);
    }
    // The notification lists every draft of the file.
    const notice = showWarningMessage.mock.calls.map((call) => String(call[0])).find((message) => message.startsWith("Cannot save"))!;
    expect(notice).toMatch(new RegExp(`Drafts of f\\.txt: Staged version \\(window #${first.init.sessionId}, .*\\); Staged version \\(window #${second.init.sessionId}, .*\\)\\.$`));
    // Opened again: both offered.
    showWarningMessage.mockClear();
    fail = false;
    const third = await openWindow(index);
    expect(showWarningMessage.mock.calls.map((call) => String(call[0]))).toEqual([expect.stringMatching(/^f\.txt has 2 drafts that could not be saved: Staged version \(window #\d+, .*\); Staged version \(window #\d+, .*\)\.$/)]);
    // Writing the second's text removes only that draft.
    await third.panel.receive({ type: "viewer-compare-edit", sessionId: third.init.sessionId, version: 1, staged: "a\nsecond\n", base: { 1: 0 } });
    await settle();
    expect(Object.values(drafts())).toEqual(["a\nfirst draft\n"]);
  });

  it("a local save that failed and a closed window: the draft stays although the document holds the text unsaved", async () => {
    local.disk = "a\n";
    const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
    saveImpl = async () => false;
    const w = await openWindow(index);
    await w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, local: "a\nmine\n", base: { 2: 0 } });
    w.panel.dispose();
    await settle();
    expect(local).toMatchObject({ text: "a\nmine\n", dirty: true, disk: "a\n" });
    expect(Object.values(drafts())).toEqual(["a\nmine\n"]);
    showWarningMessage.mockClear();
    await openWindow(index); // the file still holds "a\n": the draft is not written yet
    expect(Object.values(drafts())).toEqual(["a\nmine\n"]);
    expect(showWarningMessage.mock.calls.some((call) => /has a draft of its Local version/.test(String(call[0])))).toBe(true);
  });

  it("Discard Draft with several drafts: the user picks which; only that one goes", async () => {
    local.disk = "a\n";
    const index: FakeIndex = { text: "a\n", write: async () => { throw new Error("index.lock exists"); } };
    for (const text of ["a\none\n", "a\ntwo\n"]) {
      const w = await openWindow(index);
      await w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, staged: text, base: { 1: 0 } });
      w.panel.dispose();
      await settle();
    }
    answerOffer = async () => "Discard Draft";
    pickAnswer = (items) => items.find((item: any) => item.draft.text === "a\ntwo\n");
    await openWindow(index);
    await settle();
    expect(showQuickPick).toHaveBeenCalledTimes(1);
    expect(Object.values(drafts())).toEqual(["a\none\n"]);
  });
});

describe("D21b-2 #13: one file, one key", () => {
  it("B6: another case of an existing file, of a missing one, and a path through a symbolic link", async () => {
    const { fileWriteKey } = await import("../git/fileWrites");
    const { repositoryLockKey } = await import("../git/repositoryLock");
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d21b2-keys-")));
    try {
      fs.mkdirSync(path.join(root, "Src"));
      fs.writeFileSync(path.join(root, "Src", "a.ts"), "x");
      const insensitive = fs.existsSync(path.join(root, "src", "A.ts"));
      expect(repositoryLockKey(root.toUpperCase()) === repositoryLockKey(root)).toBe(insensitive);
      if (insensitive) {
        expect(fileWriteKey(root, "Src/a.ts")).toBe(fileWriteKey(root, "src/A.ts"));
        expect(fileWriteKey(root, "Src/missing.ts")).toBe(fileWriteKey(root, "src/MISSING.ts"));
        // Created later: the same key as while it was missing.
        const before = fileWriteKey(root, "Src/New.ts");
        fs.writeFileSync(path.join(root, "Src", "new.ts"), "x");
        expect(fileWriteKey(root, "src/new.ts")).toBe(before);
      } else {
        expect(fileWriteKey(root, "Src/a.ts")).not.toBe(fileWriteKey(root, "src/A.ts"));
      }
      fs.symlinkSync(path.join(root, "Src"), path.join(root, "link"));
      expect(fileWriteKey(root, "link/a.ts")).toBe(fileWriteKey(root, "Src/a.ts"));
      expect(fileWriteKey(root, "Src\\a.ts")).toBe(fileWriteKey(root, "Src/a.ts"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("a window opened on the file in another case waits for the closed window's retry", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d21b2-case-")));
    try {
      fs.writeFileSync(path.join(root, "File.txt"), "a\n");
      if (!fs.existsSync(path.join(root, "file.TXT"))) return; // a case-sensitive volume: nothing to check
      const { trackFileWrite, hasFileWrites, whenFileWritesDone } = await import("../git/fileWrites");
      let finish!: () => void;
      void trackFileWrite(root, "File.txt", new Promise<void>((resolve) => (finish = resolve)));
      expect(hasFileWrites(root, "file.TXT")).toBe(true);
      let done = false;
      const waiting = whenFileWritesDone(root, "FILE.txt").then(() => (done = true));
      await settle();
      expect(done).toBe(false);
      finish();
      await waiting;
      expect(done).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

/**
 * Random interleavings over two windows of one file and its other writers: typing in either side of
 * an open window (the webview is modelled with the real CompareSaveState and mergeViewer's update
 * rules), sending, message delivery, index writes and document saves that succeed or fail (index.lock),
 * closing (the webview sends what it has first), opening again (also while writes wait), Finish,
 * outside index writes (the terminal), Commit view writes (queued on the repository's lock), typing
 * in the editor, the watchers' reloads, and the user's answers to conflicts (Show Difference, Keep
 * Memory Changes, Load File System Changes, Esc — which is Keep Memory Changes).
 * Texts only grow by whole lines, so "made from" is visible: a text made from C starts with C.
 * Invariants:
 * - no write of a window replaces a version its text was not made from (it would lose that
 *   version's changes) — except the version the user chose to overwrite (Keep Memory Changes);
 * - an older text of a window is never written after a newer one (follows from the first);
 * - what a window still holds unsaved when it is closed ends up written or in a draft.
 */
describe("D21b-2: random interleavings of windows and other writers", () => {
  function random(seed: number) {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  type Side = 1 | 2;

  it("400 sequences: no write replaces a version it was not made from; nothing typed is lost", async () => {
    const { CompareSaveState } = await import("../webview/merge/compareSave");
    await import("../providers/MergeConflictsPanels");
    const stats = {
      conflicts: 0, kept: 0, loaded: 0, escaped: 0, shown: 0, keptOverUnsaved: 0, closedDirty: 0, draftsChecked: 0, commitView: 0, terminal: 0, editor: 0,
      failedOps: 0, twoOpen: 0, openedWhileWriting: 0, keptOverwrites: 0, localWrites: 0, indexWrites: 0, updatesTaken: 0,
    };
    const violations: string[] = [];
    const sequences = Number(process.env.D21B2_SEQUENCES) || 400;
    const only = process.env.D21B2_SEED ? Number(process.env.D21B2_SEED) : undefined;
    for (let seed = only ?? 1; seed <= (only ?? sequences) && violations.length === 0; seed++) {
      const next = random(seed);
      const chance = (p: number) => next() < p;
      const log: string[] = [];
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      Object.assign(local, { disk: "l\n", text: "", dirty: false, opened: false, bytes: undefined, deleted: false, encoding: "utf8", version: 1 });
      textDocuments.length = 0;
      documentListeners.length = 0;
      watcherListeners.length = 0;
      fs.rmSync(path.join(storage, "three-versions-drafts"), { recursive: true, force: true });
      let failures = chance(0.6);
      let counter = 0;
      /** Operations (index writes, document edits / saves) the sequence finishes. */
      const ops: Array<{ name: string; finish: (ok: boolean) => void }> = [];
      const controlled = (name: string) => new Promise<boolean>((resolve) => ops.push({ name, finish: resolve }));
      /** (window, side, version text) the user chose to write over. */
      const allowed = new Set<string>();
      /**
       * Window + side the user chose Load File System Changes for, until the window takes the version
       * (the forced update): what the side held is discarded by that choice.
       */
      const discarded = new Set<string>();
      /** Texts written to the index / saved to the file by a window. */
      const written: Record<Side, Set<string>> = { 1: new Set(), 2: new Set() };
      const pendingOp = (prefix: string) => ops.some((op) => op.name.startsWith(prefix));
      /** Which window is writing now (the op is created inside its write). */
      const windows: Win[] = [];
      const index: FakeIndex = {
        text: "s\n",
        write: async (text) => {
          const before = index.text;
          if (!(await controlled(`writeIndex ${JSON.stringify(text)}`))) throw new Error("index.lock exists");
          // The check and the write run under the repository's lock: nothing changed it in between.
          if (index.text !== before) violations.push(`seed ${seed}: the index changed while a window's write held the lock`);
          check(1, index.text, text);
          index.text = text;
          written[1].add(text);
          stats.indexWrites++;
          watcherListeners.slice().forEach((listener) => listener());
        },
      };
      applyEditImpl = (text) => controlled(`applyEdit ${JSON.stringify(text)}`);
      saveImpl = async () => {
        const ok = await controlled("save");
        if (ok) written[2].add(local.text);
        return ok;
      };
      onLocalEdit = (before, after) => {
        check(2, before, after);
        stats.localWrites++;
      };
      /** A window's write of `after` over `before`: `after` must be made from `before` (or be allowed). */
      const check = (side: Side, before: string, after: string) => {
        if (after === before || after.startsWith(before)) return;
        const key = `${side}\0${before}`;
        if ([...allowed].some((entry) => entry.endsWith(`\0${key}`))) {
          stats.keptOverwrites++;
          return;
        }
        violations.push(`seed ${seed}: side ${side} ${JSON.stringify(before)} replaced by ${JSON.stringify(after)}\n  ${log.join("\n  ")}`);
      };

      interface Win {
        id: number;
        panel: any;
        init?: any;
        loaded: Promise<void>;
        state: InstanceType<typeof CompareSaveState>;
        text: Record<Side, string>;
        delivered: number;
        toExtension: any[];
        finished: boolean;
        closed: boolean;
        deferred: Map<Side, { text: string; revision: number; force: boolean }>;
        /** Its opening has ended (shown, or closed while loading). */
        settled: boolean;
      }
      /** Conflict prompts not answered yet. */
      const prompts: Array<{ window: number; side: Side; found: string; answer: (choice: string | undefined) => void }> = [];
      // The conflict dialog is modal: the window's writes wait for the answer (its queue is blocked).
      answerConflict = (message, detail) => new Promise((resolve) => {
        const window = Number(/window #(\d+)/.exec(detail)![1]);
        const side: Side = message.includes("'Staged: f.txt'") ? 1 : 2;
        prompts.push({ window, side, found: side === 1 ? index.text : local.text, answer: resolve });
        stats.conflicts++;
        log.push(`prompt window #${window} side ${side}`);
      });
      answerOffer = async () => undefined;

      const open = () => {
        if (ops.length > 0) stats.openedWhileWriting++;
        const panel = fakePanel();
        createWebviewPanel.mockReturnValueOnce(panel);
        const win: Win = {
          id: 0, panel, loaded: Promise.resolve(), state: new CompareSaveState(), text: { 1: "", 2: "" }, delivered: 0, toExtension: [],
          finished: false, closed: false, deferred: new Map(), settled: false,
        };
        win.loaded = (async () => {
          const { showThreeVersionsDiff } = await import("../providers/MergeConflictsPanels");
          const vscode = await import("vscode");
          await showThreeVersionsDiff(context() as any, fakeService(index), "f.txt", vscode.Uri.file(LOCAL_PATH) as any);
          await panel.receive({ type: "ready" });
          const init = panel.posted.find((message: any) => message.type === "viewer-init")?.init;
          if (!init) return;
          win.init = init;
          win.id = init.sessionId;
          win.text = { 1: init.texts[1], 2: init.texts[2] };
          win.delivered = panel.posted.length;
          log.push(`opened #${win.id} staged ${JSON.stringify(init.texts[1])} local ${JSON.stringify(init.texts[2])}`);
        })().finally(() => (win.settled = true));
        windows.push(win);
        log.push("open");
      };
      const live = () => windows.filter((win) => win.init && !win.closed && !win.panel.disposed);
      const flush = (win: Win) => {
        const edit = win.state.take((side) => win.text[side]);
        if (edit) win.toExtension.push({ type: "viewer-compare-edit", sessionId: win.init.sessionId, ...edit });
      };
      const applyUpdate = (win: Win, side: Side, text: string, revision: number, force: boolean) => {
        if (force) discarded.delete(`${win.id}\0${side}`);
        if (force) win.state.reset(side, revision);
        else if (win.state.acceptsUpdate(side)) win.state.updated(side, revision);
        else return;
        if (!force) stats.updatesTaken++;
        win.text[side] = text;
      };
      const deliverToWebview = (win: Win) => {
        const message = win.panel.posted[win.delivered++];
        if (!message || win.closed) return;
        log.push(`→ #${win.id} ${message.type} ${JSON.stringify({ ...message, type: undefined, sessionId: undefined, init: undefined })}`);
        if (message.type === "viewer-compare-update") {
          if (win.finished) win.deferred.set(message.side, { text: message.text, revision: message.revision, force: !!message.force || !!win.deferred.get(message.side)?.force });
          else applyUpdate(win, message.side, message.text, message.revision, !!message.force);
        } else if (message.type === "viewer-compare-saved") win.state.confirmed(message.version, message.sides);
        else if (message.type === "viewer-compare-save-failed") win.state.failed(message.version, message.sides);
        else if (message.type === "viewer-finish-failed") {
          win.finished = false;
          for (const [side, update] of win.deferred) applyUpdate(win, side, update.text, update.revision, update.force);
          win.deferred.clear();
        }
      };
      const deliverToExtension = async (win: Win) => {
        const message = win.toExtension.shift();
        log.push(`#${win.id} → ${message.type} ${JSON.stringify({ ...message, type: undefined, sessionId: undefined })}`);
        void win.panel.receive(message);
        await settle();
      };
      /** What each closed window held unsaved: it must be written by then or be a draft. */
      const closedDirty: Array<{ window: number; side: Side; text: string }> = [];
      const close = async (win: Win) => {
        // pagehide / blur: the webview sends what it has; the messages arrive before the panel goes.
        flush(win);
        while (win.toExtension.length > 0) await deliverToExtension(win);
        for (const side of [1, 2] as Side[]) {
          if (win.state.dirty(side)) closedDirty.push({ window: win.id, side, text: win.text[side] });
        }
        win.closed = true;
        log.push(`close #${win.id}`);
        win.panel.dispose();
        await settle();
      };

      open();
      const steps = 30 + Math.floor(next() * 30);
      for (let step = 0; step < steps; step++) {
        await settle();
        const open2 = live();
        if (open2.length === 2) stats.twoOpen++;
        const win = open2.length > 0 ? open2[Math.floor(next() * open2.length)] : undefined;
        const roll = next();
        if (win && roll < 0.18) {
          if (win.finished) continue;
          const side: Side = chance(0.6) ? 1 : 2;
          win.text[side] += `w${win.id}e${++counter}\n`;
          win.state.edited(side);
          log.push(`#${win.id} types side ${side}: ${JSON.stringify(win.text[side])}`);
          if (chance(0.6)) flush(win);
        } else if (win && roll < 0.26) {
          flush(win);
        } else if (win && roll < 0.36) {
          if (win.toExtension.length > 0) await deliverToExtension(win);
        } else if (win && roll < 0.46) {
          if (win.panel.posted.length > win.delivered) deliverToWebview(win);
        } else if (roll < 0.58) {
          const op = ops.shift();
          if (op) {
            const ok = !(failures && chance(0.3));
            if (!ok) stats.failedOps++;
            log.push(`${op.name} ${ok ? "ok" : "FAILS"}`);
            op.finish(ok);
            await settle();
          }
        } else if (roll < 0.63) {
          // The terminal: git add / git checkout of the file, or another tool writing it. Not in the
          // middle of a window's write (its check and its write are one step under the lock; a
          // terminal is not under it, but the gap between them is a Git process's, not a test step's).
          if (chance(0.5)) {
            if (pendingOp("writeIndex")) continue;
            index.text = chance(0.5) ? `${index.text}t${++counter}\n` : `T${++counter}\n`;
            log.push(`terminal index ${JSON.stringify(index.text)}`);
          } else if (!local.dirty && !pendingOp("applyEdit")) {
            local.disk = local.text = chance(0.5) ? `${local.disk}t${++counter}\n` : `T${++counter}\n`;
            local.version++;
            fireDocument();
            log.push(`terminal file ${JSON.stringify(local.disk)}`);
          } else continue;
          stats.terminal++;
          watcherListeners.slice().forEach((listener) => listener());
        } else if (roll < 0.67) {
          // The Commit view (Rollback / Stage): queued on the repository's lock.
          const { withRepositoryLock } = await import("../git/repositoryLock");
          const value = `C${++counter}\n`;
          const side: Side = chance(0.5) ? 1 : 2;
          log.push(`commit view asks to write side ${side} ${JSON.stringify(value)}`);
          void withRepositoryLock("/fake/repo", "Rollback", async () => {
            if (side === 1) index.text = value;
            else if (!local.dirty) {
              local.disk = local.text = value;
              local.version++;
            }
            else return;
            log.push(`commit view wrote side ${side}`);
            stats.commitView++;
            fireDocument();
            watcherListeners.slice().forEach((listener) => listener());
          });
        } else if (roll < 0.7) {
          // Typing in the editor (the local document, unsaved).
          if (!local.opened || pendingOp("applyEdit")) continue;
          local.text += `E${++counter}\n`;
          local.version++;
          local.dirty = true;
          stats.editor++;
          log.push(`editor types ${JSON.stringify(local.text)}`);
          fireDocument();
        } else if (roll < 0.76) {
          vi.advanceTimersByTime(300);
          log.push("reload timers");
          await settle();
        } else if (roll < 0.84) {
          const prompt = prompts.shift();
          if (prompt) {
            const r = next();
            const choice = r < 0.35 ? "Keep Memory Changes" : r < 0.6 ? "Load File System Changes" : r < 0.75 ? "Show Difference" : undefined;
            if (choice === "Keep Memory Changes") {
              allowed.add(`${prompt.window}\0${prompt.side}\0${prompt.found}`);
              stats.kept++;
            } else if (choice === "Load File System Changes") {
              discarded.add(`${prompt.window}\0${prompt.side}`);
              stats.loaded++;
            }
            else if (choice === "Show Difference") stats.shown++;
            else {
              // Esc / closing the dialog: Cancel = Keep Memory Changes.
              allowed.add(`${prompt.window}\0${prompt.side}\0${prompt.found}`);
              stats.escaped++;
            }
            log.push(`answer #${prompt.window} side ${prompt.side}: ${choice}`);
            prompt.answer(choice);
            await settle();
          }
        } else if (win && roll < 0.9) {
          if (win.finished) continue;
          flush(win);
          win.finished = true;
          win.toExtension.push({ type: "viewer-finish", sessionId: win.init.sessionId, result: "CANCEL", snapshot: null });
          log.push(`#${win.id} Finish`);
        } else if (win && roll < 0.96) {
          await close(win);
          if (chance(0.5)) open();
        } else if (windows.filter((candidate) => !candidate.closed && !candidate.panel.disposed).length < 2) {
          open();
        }
      }

      // The end: no more failures nor outside writes. Everything is delivered; conflicts are answered
      // (Keep Memory Changes, so the windows' texts are written); every window is finished until it closes.
      failures = false;
      const drain = async () => {
        for (let round = 0; round < 400; round++) {
          await settle();
          const busy = live().find((win) => win.toExtension.length > 0);
          const posted = live().find((win) => win.panel.posted.length > win.delivered);
          if (busy) await deliverToExtension(busy);
          else if (posted) deliverToWebview(posted);
          else if (ops.length > 0) {
            const op = ops.shift()!;
            log.push(`end ${op.name} ok`);
            op.finish(true);
          } else if (prompts.length > 0) {
            const prompt = prompts.shift()!;
            allowed.add(`${prompt.window}\0${prompt.side}\0${prompt.found}`);
            stats.kept++;
            log.push(`end answer #${prompt.window} side ${prompt.side}: Keep Memory Changes`);
            prompt.answer("Keep Memory Changes");
          } else {
            vi.advanceTimersByTime(300);
            await settle();
            if (ops.length === 0 && prompts.length === 0 && windows.every((win) => win.settled) && !live().some((win) => win.toExtension.length > 0 || win.panel.posted.length > win.delivered)) return true;
          }
        }
        return false;
      };
      if (!(await drain())) violations.push(`seed ${seed}: never settled (${windows.filter((win) => !win.settled).length} windows still opening)\n  ${log.join("\n  ")}`);
      for (let attempt = 0; attempt < 6; attempt++) {
        const open3 = live();
        if (open3.length === 0) break;
        for (const win of open3) {
          if (!win.finished) {
            flush(win);
            win.finished = true;
            win.toExtension.push({ type: "viewer-finish", sessionId: win.init.sessionId, result: "CANCEL", snapshot: null });
            log.push(`end #${win.id} Finish`);
          }
        }
        if (!(await drain())) violations.push(`seed ${seed}: never settled at the end\n  ${log.join("\n  ")}`);
      }
      if (live().length > 0) violations.push(`seed ${seed}: Finish never closed ${live().map((win) => `#${win.id}`).join(", ")} once saving worked\n  ${log.join("\n  ")}`);
      // What a closed window still held is written by now or kept as a draft.
      const draftTexts = Object.values(drafts());
      for (const dirty of closedDirty) {
        // Discarded by the user: Load File System Changes answered for that window and side (also
        // after the window was closed) and not yet taken by it.
        if (discarded.has(`${dirty.window}\0${dirty.side}`)) continue;
        stats.closedDirty++;
        const now = dirty.side === 1 ? index.text : local.text;
        // Written (also as part of a text made from it: the editor typed more before the save), and
        // maybe replaced later by someone else — or kept as a draft.
        // The local side may also stay in the document, unsaved: the window applies its text to a
        // document the editor had modified and leaves it unsaved (D20: the editor's unsaved edits are
        // not saved behind its back); the editor holds it.
        const inDocument = dirty.side === 2 && local.dirty && local.text.startsWith(dirty.text);
        // Or the user chose to write over it: a Keep Memory Changes in a dialog that named the
        // version holding it (invariant 1's exception).
        const keptOver = [...allowed].some((entry) => entry.split("\0")[1] === String(dirty.side) && entry.split("\0").slice(2).join("\0").startsWith(dirty.text));
        if (keptOver) stats.keptOverUnsaved++;
        if ([...written[dirty.side]].some((text) => text.startsWith(dirty.text)) || draftTexts.includes(dirty.text) || inDocument || keptOver) {
          stats.draftsChecked += draftTexts.includes(dirty.text) ? 1 : 0;
          continue;
        }
        violations.push(`seed ${seed}: window #${dirty.window} closed with side ${dirty.side} ${JSON.stringify(dirty.text)} unsaved: not written, no draft (now ${JSON.stringify(now)}, drafts ${JSON.stringify(draftTexts)})\n  ${log.join("\n  ")}`);
      }
      vi.useRealTimers();
      for (const win of windows) if (!win.panel.disposed) win.panel.dispose();
      await settle();
    }
    if (process.env.D21B2_STATS) console.log(JSON.stringify(stats));
    expect(violations.slice(0, 1)).toEqual([]);
    if (only === undefined) {
      for (const [name, count] of Object.entries(stats)) expect(count, name).toBeGreaterThan(5);
    }
  }, 600_000);
});
