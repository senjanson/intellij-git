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


// D21b-2b: HEAD | Staged | Local after the review of D21b-2 (fix/rev21b2).
// N1  The local version is the file decoded as VS Code decodes it (its document's encoding), not UTF-8.
// N2  A memory / disk conflict is asked as IntelliJ asks (MemoryDiskConflictResolver.askReloadFromDisk):
//     modal; Load File System Changes (OK), Keep Memory Changes (Cancel, Esc), Show Difference.
// N3  A deleted local file is "none" (as the watcher reload says), a file that cannot be read is an error.
// N4  A file with unmerged index entries has no staged content: the window says so, nothing is written.
// N5  The index version is identified by its blob id; written back in the file's encoding, never with
//     substitution characters.
// N6  Case sensitivity is probed inside the repository.
// N7  A tracked symbolic link and its target are two files (their own keys).
// N8  Cancel while the window waits for the repository: the wait leaves the queue, nothing stays shown.
// N9  Drafts: found by name prefix, not read on every write, kept for a limited time, written while typing pauses.
// N10 Typing in the editor while the window reads the file is a change the window has not seen.
// N11 The conflict says what the other side is (the file on disk, or the editor's unsaved text).
// Any change of the bytes is a change (IntelliJ compares the file's stamp / the blob's hash): only line
// separators or a byte order mark changed outside is a conflict too, never undone silently.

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
  storage = fs.mkdtempSync(path.join(os.tmpdir(), "d21b2b-drafts-"));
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


const vscodeModule = () => import("vscode") as Promise<any>;
/** The file open in an editor (VS Code decoded it), not modified. */
async function openInEditor() {
  const vscode = await vscodeModule();
  await vscode.workspace.openTextDocument(vscode.Uri.file(LOCAL_PATH));
}
/** An index whose writes are kept as bytes (as git hash-object stores them). */
function bytesIndex(bytes: Buffer): FakeIndex {
  const index: FakeIndex = {
    text: "",
    bytes,
    write: async (content) => {
      index.bytes = Buffer.from(typeof content === "string" ? Buffer.from(content, "utf8") : content);
    },
  };
  return index;
}
/** Opens a window with a stand-in service of the given options; returns the panel once its first message is known. */
async function openWith(index: FakeIndex, options: { head?: string | null; unmerged?: boolean }) {
  const panel = fakePanel();
  createWebviewPanel.mockReturnValueOnce(panel);
  const { showThreeVersionsDiff } = await import("../providers/MergeConflictsPanels");
  const vscode = await vscodeModule();
  await showThreeVersionsDiff(context() as any, fakeService(index, "/fake/repo", options), "f.txt", vscode.Uri.file(LOCAL_PATH) as any);
  await panel.receive({ type: "ready" });
  return panel;
}
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e", GIT_EDITOR: ":" };

describe("D21b-2b N1: the local version as VS Code decodes the file", () => {
  const cases = [
    { encoding: "gbk", text: "中文\n" },
    { encoding: "windows1252", text: "café\n" },
    { encoding: "utf16le", text: "héllo\n" },
    { encoding: "utf8bom", text: "bom\n" },
  ];
  for (const { encoding, text } of cases) {
    it(`${encoding}: open and not modified — both sides show the text, and edits are written in ${encoding}`, async () => {
      Object.assign(local, { encoding, disk: text, bytes: encodeAs(text, encoding) });
      await openInEditor();
      const index = bytesIndex(encodeAs(text, encoding));
      const w = await openWindow(index);
      expect(w.init.texts.slice(1)).toEqual([text, text]);
      await w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, staged: `${text}y\n`, local: `${text}x\n`, base: { 1: 0, 2: 0 } });
      await settle();
      expect(local).toMatchObject({ text: `${text}x\n`, dirty: false });
      expect(local.bytes).toEqual(encodeAs(`${text}x\n`, encoding));
      expect(index.bytes).toEqual(encodeAs(`${text}y\n`, encoding));
      expect(conflictPrompts()).toEqual([]);
      expect(showErrorMessage).not.toHaveBeenCalled();
    });
  }

  it("REV N1: a GBK file open in an editor — the Local pane is the document's text, not the bytes read as UTF-8", async () => {
    Object.assign(local, { encoding: "gbk", bytes: Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a]), disk: "中文\n" });
    await openInEditor();
    const w = await openWindow(bytesIndex(encodeAs("中文\n", "gbk")));
    expect(w.init.texts[2]).toBe("中文\n");
    await w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, local: `${w.init.texts[2]}x\n`, base: { 2: 0 } });
    await settle();
    expect(local.text).toBe("中文\nx\n");
    expect(local.bytes).toEqual(Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a, 0x78, 0x0a]));
  });

  it("without workspace.decode (VS Code before 1.100): the open document's text is the local version; a staged version that is not UTF-8 is not written over", async () => {
    const vscode = await vscodeModule();
    const { decode, encode } = vscode.workspace;
    delete vscode.workspace.decode;
    delete vscode.workspace.encode;
    try {
      Object.assign(local, { encoding: "gbk", bytes: encodeAs("中文\n", "gbk"), disk: "中文\n" });
      await openInEditor();
      const index = bytesIndex(encodeAs("中文\n", "gbk"));
      const w = await openWindow(index);
      expect(w.init.texts[2]).toBe("中文\n");
      await w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, local: "中文\nx\n", staged: `${w.init.texts[1]}y\n`, base: { 1: 0, 2: 0 } });
      await settle();
      expect(local.text).toBe("中文\nx\n");
      expect(index.bytes, "no substitution characters written into the index").toEqual(encodeAs("中文\n", "gbk"));
      expect(String(showErrorMessage.mock.calls[0]?.[0])).toMatch(/^Cannot save f\.txt: The staged version is not valid UTF-8 text/);
    } finally {
      vscode.workspace.decode = decode;
      vscode.workspace.encode = encode;
    }
  });

  it("a UTF-16 file is text, not binary", async () => {
    Object.assign(local, { encoding: "utf16le", bytes: encodeAs("a\n", "utf16le"), disk: "a\n" });
    const w = await openWindow(bytesIndex(encodeAs("a\n", "utf16le")));
    expect(w.init.texts.slice(1)).toEqual(["a\n", "a\n"]);
    expect(showInformationMessage).not.toHaveBeenCalled();
  });
});

describe("D21b-2b N2: the conflict dialog is IntelliJ's (modal)", () => {
  it("modal; OK = Load File System Changes (first, the default), Cancel = Keep Memory Changes (Esc), Show Difference", async () => {
    local.disk = "a\n";
    const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
    const w = await openWindow(index);
    index.text = "z\n";
    await w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, staged: "a\nmine\n", base: { 1: 0 } });
    await settle();
    const call = showWarningMessage.mock.calls.find((candidate) => candidate.some((item: any) => item?.title === "Keep Memory Changes"))!;
    expect(call[1]).toMatchObject({ modal: true });
    expect(call.slice(2)).toEqual([{ title: "Load File System Changes" }, { title: "Keep Memory Changes", isCloseAffordance: true }, { title: "Show Difference" }]);
    // Esc (no button): Keep Memory Changes.
    expect(index.text).toBe("a\nmine\n");
  });

  it("REV N2: Finish while the dialog is open waits for the answer; after Load File System Changes the window closes", async () => {
    local.disk = "a\n";
    const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
    const w = await openWindow(index);
    const dialog = deferredAnswers();
    index.text = "z\n";
    void w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, staged: "a\nmine\n", base: { 1: 0 } });
    await settle();
    const finish = w.panel.receive({ type: "viewer-finish", sessionId: w.init.sessionId, result: "CANCEL", snapshot: null });
    await settle();
    expect(w.panel.disposed).toBe(false);
    expect(dialog.shown).toBe(1);
    dialog.answer("Load File System Changes");
    await finish;
    expect(w.panel.disposed).toBe(true);
    expect(index.text).toBe("z\n");
    expect(drafts()).toEqual({});
  });

  it("REV N2b: the window closed while its dialog is open: the answer still counts (Keep Memory Changes writes)", async () => {
    local.disk = "a\n";
    const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
    const w = await openWindow(index);
    const dialog = deferredAnswers();
    index.text = "z\n";
    void w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, staged: "a\nmine\n", base: { 1: 0 } });
    await settle();
    w.panel.dispose();
    await settle();
    dialog.answer("Keep Memory Changes");
    await settle();
    expect(index.text).toBe("a\nmine\n");
    expect(drafts()).toEqual({});
  });
});

describe("D21b-2b N3: a deleted local file", () => {
  it("REV N3: deleted while an edit of the window is on its way: a conflict (the file deleted), not written over without the answer", async () => {
    for (const choice of ["Load File System Changes", "Keep Memory Changes"]) {
      Object.assign(local, { disk: "a\n", text: "", dirty: false, opened: false, deleted: false });
      textDocuments.length = 0;
      showWarningMessage.mockClear();
      await openInEditor();
      const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
      const w = await openWindow(index);
      local.deleted = true;
      answerConflict = async () => choice;
      await w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, local: "a\nmine\n", base: { 2: 0 } });
      await settle();
      expect(conflictPrompts()).toEqual([expect.stringMatching(/\nDisk: the file \(deleted\), changed outside the window\.$/)]);
      if (choice === "Load File System Changes") {
        expect(local.deleted).toBe(true);
        expect(w.panel.posted.find((message: any) => message.type === "viewer-compare-update" && message.force)).toMatchObject({ side: 2, text: "" });
      } else {
        expect(local).toMatchObject({ deleted: false, disk: "a\nmine\n" });
      }
      w.panel.dispose();
      await settle();
    }
  });

  it("REV N3b: deleted, and the window took the empty version: an edit made from it is written (the file again), without a conflict", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    local.disk = "a\n";
    await openInEditor();
    const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
    const w = await openWindow(index);
    local.deleted = true;
    watcherListeners.slice().forEach((listener) => listener());
    vi.advanceTimersByTime(300);
    await settle();
    const update = w.panel.posted.find((message: any) => message.type === "viewer-compare-update" && message.side === 2);
    expect(update?.text).toBe("");
    await w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, local: "new\n", base: { 2: update.revision } });
    await settle();
    expect(conflictPrompts()).toEqual([]);
    expect(local).toMatchObject({ deleted: false, disk: "new\n" });
  });

  it("a file that cannot be read (not \"not found\") is an error: nothing is written, the window keeps the edit", async () => {
    local.disk = "a\n";
    const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
    const w = await openWindow(index);
    const vscode = await vscodeModule();
    const readFile = vscode.workspace.fs.readFile;
    vscode.workspace.fs.readFile = async () => { throw Object.assign(new Error("EACCES: permission denied"), { code: "NoPermissions" }); };
    try {
      await w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, local: "a\nmine\n", base: { 2: 0 } });
      await settle();
    } finally {
      vscode.workspace.fs.readFile = readFile;
    }
    expect(local.disk).toBe("a\n");
    expect(w.panel.posted).toContainEqual({ type: "viewer-compare-save-failed", sessionId: w.init.sessionId, version: 1, sides: [2] });
    expect(String(showErrorMessage.mock.calls[0]?.[0])).toMatch(/EACCES/);
    expect(conflictPrompts()).toEqual([]);
  });
});

describe("D21b-2b N4: the window needs the HEAD, staged and local versions (GitStageCompareThreeVersionsAction.update)", () => {
  it("REV N7: a file with unresolved conflicts (no stage 0): the window says the staged content cannot be got; nothing is written", async () => {
    const { execFileSync } = await import("child_process");
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv });
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d21b2b-conflict-")));
    try {
      git(dir, "init", "-q", "-b", "main");
      fs.writeFileSync(path.join(dir, "f.txt"), "base\n");
      git(dir, "add", "-A"); git(dir, "commit", "-qm", "base");
      git(dir, "checkout", "-q", "-b", "other");
      fs.writeFileSync(path.join(dir, "f.txt"), "theirs\n");
      git(dir, "commit", "-qam", "theirs");
      git(dir, "checkout", "-q", "main");
      fs.writeFileSync(path.join(dir, "f.txt"), "ours\n");
      git(dir, "commit", "-qam", "ours");
      try { git(dir, "merge", "other"); } catch { /* conflict */ }
      const before = git(dir, "ls-files", "-u");
      const { GitService } = await import("../git/GitService");
      local.disk = fs.readFileSync(path.join(dir, "f.txt"), "utf8");
      const panel = fakePanel();
      createWebviewPanel.mockReturnValueOnce(panel);
      const { showThreeVersionsDiff } = await import("../providers/MergeConflictsPanels");
      const vscode = await vscodeModule();
      await showThreeVersionsDiff(context() as any, new GitService(dir), "f.txt", vscode.Uri.file(LOCAL_PATH) as any);
      await panel.receive({ type: "ready" });
      expect(panel.posted.map((message: any) => message.type)).toEqual(["viewer-error"]);
      expect(panel.posted[0]).toMatchObject({ message: "Cannot get staged content: 'f.txt'" });
      await panel.receive({ type: "viewer-cancel", sessionId: panel.posted[0].sessionId });
      expect(panel.disposed).toBe(true);
      expect(git(dir, "ls-files", "-u")).toBe(before);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the index becomes unmerged after the window opened (a merge stopped): its edit is not written — no silent resolution, no conflict question", async () => {
    local.disk = "a\n";
    const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
    const options: { unmerged?: boolean } = {};
    const panel = fakePanel();
    createWebviewPanel.mockReturnValueOnce(panel);
    const { showThreeVersionsDiff } = await import("../providers/MergeConflictsPanels");
    const vscode = await vscodeModule();
    const writes: string[] = [];
    const service = fakeService({ ...index, write: async (text) => void writes.push(text) }, "/fake/repo", options);
    await showThreeVersionsDiff(context() as any, service, "f.txt", vscode.Uri.file(LOCAL_PATH) as any);
    await panel.receive({ type: "ready" });
    const init = panel.posted.find((message: any) => message.type === "viewer-init").init;
    options.unmerged = true;
    answerConflict = async () => "Keep Memory Changes";
    await panel.receive({ type: "viewer-compare-edit", sessionId: init.sessionId, version: 1, staged: "a\nmine\n", base: { 1: 0 } });
    await settle();
    expect(writes).toEqual([]);
    expect(conflictPrompts()).toEqual([]);
    expect(panel.posted).toContainEqual({ type: "viewer-compare-save-failed", sessionId: init.sessionId, version: 1, sides: [1] });
    expect(String(showErrorMessage.mock.calls[0]?.[0])).toBe("Cannot save f.txt: Cannot get staged content: 'f.txt'");
  });

  it("a version missing: HEAD (an added file), the index entry, the local file — the window says which, as IntelliJ's diff does", async () => {
    local.disk = "a\n";
    expect((await openWith({ text: "a\n", write: async () => undefined }, { head: null })).posted).toEqual([expect.objectContaining({ type: "viewer-error", message: "Cannot get content from this revision" })]);
    expect((await openWith({ text: "a\n", write: async () => undefined }, { unmerged: true })).posted).toEqual([expect.objectContaining({ type: "viewer-error", message: "Cannot get staged content: 'f.txt'" })]);
    local.deleted = true;
    expect((await openWith({ text: "a\n", write: async () => undefined }, {})).posted).toEqual([expect.objectContaining({ type: "viewer-error", message: "Cannot get local file: 'f.txt'" })]);
  });
});

describe("D21b-2b N5: the index version by its blob, written back in the file's encoding", () => {
  function latin1Repo() {
    const { execFileSync } = require("child_process") as typeof import("child_process");
    const git = (cwd: string, args: string[], input?: Buffer) => execFileSync("git", args, { cwd, env: gitEnv, input });
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d21b2b-latin1-")));
    git(dir, ["init", "-q", "-b", "main"]);
    fs.writeFileSync(path.join(dir, "f.txt"), Buffer.from("caf\xe9\n", "latin1"));
    git(dir, ["add", "-A"]); git(dir, ["commit", "-qm", "base"]);
    return { dir, git };
  }
  async function openReal(dir: string) {
    const { GitService } = await import("../git/GitService");
    const panel = fakePanel();
    createWebviewPanel.mockReturnValueOnce(panel);
    const { showThreeVersionsDiff } = await import("../providers/MergeConflictsPanels");
    const vscode = await vscodeModule();
    await showThreeVersionsDiff(context() as any, new GitService(dir), "f.txt", vscode.Uri.file(LOCAL_PATH) as any);
    await panel.receive({ type: "ready" });
    return { panel, init: panel.posted.find((message: any) => message.type === "viewer-init").init };
  }
  const waitWrite = async (panel: any) => {
    for (let i = 0; i < 100 && !panel.posted.some((m: any) => m.type === "viewer-compare-saved" || m.type === "viewer-compare-save-failed"); i++) await new Promise((r) => setTimeout(r, 50));
  };

  it("REV N9: Latin-1 bytes changed in the index by another tool are a change (blob id): asked; the text shown with substitutions is not written", async () => {
    const { dir, git } = latin1Repo();
    try {
      Object.assign(local, { disk: "café\n", bytes: Buffer.from("caf\xe9\n", "latin1") });
      const { panel, init } = await openReal(dir);
      const blob = git(dir, ["hash-object", "-w", "--stdin"], Buffer.from("caf\xe8\n", "latin1")).toString().trim();
      git(dir, ["update-index", "--cacheinfo", `100644,${blob},f.txt`]);
      answerConflict = async () => "Keep Memory Changes";
      await panel.receive({ type: "viewer-compare-edit", sessionId: init.sessionId, version: 1, staged: `${init.texts[1]}more\n`, base: { 1: 0 } });
      await waitWrite(panel);
      expect(conflictPrompts()).toHaveLength(1);
      expect(git(dir, ["show", ":f.txt"]).toString("hex"), "no U+FFFD written").toBe(Buffer.from("caf\xe8\n", "latin1").toString("hex"));
      expect(String(showErrorMessage.mock.calls[0]?.[0])).toMatch(/not valid/);
      panel.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("files.encoding windows1252: the staged version is shown as text and the edit is written as Latin-1 bytes", async () => {
    const { dir, git } = latin1Repo();
    try {
      configuredEncoding = "windows1252";
      Object.assign(local, { disk: "café\n", bytes: Buffer.from("caf\xe9\n", "latin1"), encoding: "windows1252" });
      const { panel, init } = await openReal(dir);
      expect(init.texts[1]).toBe("café\n");
      await panel.receive({ type: "viewer-compare-edit", sessionId: init.sessionId, version: 1, staged: "café\nmore\n", base: { 1: 0 } });
      await waitWrite(panel);
      expect(git(dir, ["show", ":f.txt"]).toString("hex")).toBe(Buffer.from("caf\xe9\nmore\n", "latin1").toString("hex"));
      panel.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a text the file's encoding cannot hold is not written (no '?' or substitutions)", async () => {
    Object.assign(local, { encoding: "windows1252", disk: "café\n", bytes: encodeAs("café\n", "windows1252") });
    await openInEditor();
    const index = bytesIndex(encodeAs("café\n", "windows1252"));
    const w = await openWindow(index);
    await w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, staged: "café 中\n", base: { 1: 0 } });
    await settle();
    expect(index.bytes).toEqual(encodeAs("café\n", "windows1252"));
    expect(String(showErrorMessage.mock.calls[0]?.[0])).toMatch(/cannot be written in the encoding of f\.txt \(windows1252\)/);
  });
});

describe("D21b-2b N6: case sensitivity probed inside the repository", () => {
  it("a repository without letters in its folder name on a case-insensitive volume still folds case (probed by .git)", async () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d21b2b-case-")));
    try {
      const root = path.join(base, "2024");
      fs.mkdirSync(path.join(root, ".git"), { recursive: true });
      fs.writeFileSync(path.join(root, "A.txt"), "x");
      const insensitive = fs.existsSync(path.join(root, "a.TXT"));
      const { fileWriteKey } = await import("../git/fileWrites");
      expect(fileWriteKey(root, "A.txt") === fileWriteKey(root, "a.txt")).toBe(insensitive);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  // REV21b2 case.txt: a case-sensitive APFS volume (REV21B2_CS: its mount point, made with hdiutil).
  const mount = process.env.REV21B2_CS;
  describe.runIf(!!mount)("on a case-sensitive volume", () => {
    const repo = (root: string) => {
      fs.mkdirSync(path.join(root, ".git"), { recursive: true });
      fs.writeFileSync(path.join(root, "A.txt"), "upper\n");
      fs.writeFileSync(path.join(root, "a.txt"), "lower\n");
      return root;
    };
    for (const where of ["repo", "", "2024"]) {
      it(`repository ${where || "at the volume's root (the mount point)"}: A.txt and a.txt are two files, two keys`, async () => {
        const { fileWriteKey } = await import("../git/fileWrites");
        const root = repo(path.join(mount!, where));
        expect(fs.readdirSync(root).filter((name) => name.toLowerCase() === "a.txt").sort()).toEqual(["A.txt", "a.txt"]);
        expect(fileWriteKey(root, "A.txt")).not.toBe(fileWriteKey(root, "a.txt"));
      });
    }
  });
});

describe("D21b-2b N7: a tracked symbolic link is its own file", () => {
  it("REV N4: link.txt → target.txt: two keys; a draft of link.txt's Staged version is not listed or offered for target.txt", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d21b2b-link-")));
    try {
      fs.writeFileSync(path.join(root, "target.txt"), "t\n");
      fs.symlinkSync("target.txt", path.join(root, "link.txt"));
      fs.mkdirSync(path.join(root, "dir"));
      fs.writeFileSync(path.join(root, "dir", "f.txt"), "f\n");
      fs.symlinkSync("dir", path.join(root, "dirlink"));
      const { fileWriteKey } = await import("../git/fileWrites");
      const { saveDraft, readDrafts, offerDrafts } = await import("../providers/compareDrafts");
      expect(fileWriteKey(root, "link.txt")).not.toBe(fileWriteKey(root, "target.txt"));
      // A linked folder is still the folder: its files keep one key.
      expect(fileWriteKey(root, "dirlink/f.txt")).toBe(fileWriteKey(root, "dir/f.txt"));
      saveDraft(storage, root, "link.txt", 1, "target.txt\n", 7);
      showWarningMessage.mockClear();
      expect(offerDrafts(storage, root, "target.txt", { 1: "t\n", 2: "t\n" })).toBe(0);
      expect(showWarningMessage).not.toHaveBeenCalled();
      expect(readDrafts(storage, root, "target.txt")).toEqual([]);
      expect(readDrafts(storage, root, "link.txt").map((draft) => draft.text)).toEqual(["target.txt\n"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("D21b-2b N8: Cancel while the window waits for the repository", () => {
  it("REV N8: the wait is not shown as an operation waiting, and Cancel takes it out of the queue: the next operation goes when the holder ends", async () => {
    const { withRepositoryLock, setRepositoryLockWaitReporter } = await import("../git/repositoryLock");
    const waits: string[] = [];
    setRepositoryLockWaitReporter((wait) => void waits.push(`${wait.label} waits for ${wait.holder}`));
    try {
      local.disk = "a\n";
      const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
      let release!: () => void;
      const held = withRepositoryLock("/fake/repo", "Git Update", () => new Promise<void>((resolve) => (release = resolve)));
      const { panel, loaded } = await startWindow(index);
      await panel.receive({ type: "ready" });
      await settle();
      const order: string[] = [];
      const rollback = withRepositoryLock("/fake/repo", "Rollback", async () => void order.push("rollback"));
      const loading = panel.posted.find((message: any) => message.type === "viewer-loading");
      expect(loading?.detail).toContain("Git Update");
      await panel.receive({ type: "viewer-cancel", sessionId: loading.sessionId });
      await loaded;
      release();
      await held;
      await rollback;
      expect(order).toEqual(["rollback"]);
      expect(waits.filter((wait) => wait.startsWith("Reading"))).toEqual([]);
      expect(waits).toEqual(["Rollback waits for Git Update"]);
    } finally {
      setRepositoryLockWaitReporter(undefined);
    }
  });
});

describe("D21b-2b N9: drafts", () => {
  it("found by their names: drafts of other files are not read; a write of a file without drafts does not look for any", async () => {
    const { saveDraft, readDrafts } = await import("../providers/compareDrafts");
    for (let i = 0; i < 300; i++) saveDraft(storage, "/fake/other", `dir/file${i}.txt`, 1, `${"x".repeat(1000)}${i}`, i);
    const dir = path.join(storage, "three-versions-drafts");
    // Count the draft folder's reads (the builtin's ESM exports follow its patched CommonJS ones).
    const { createRequire, syncBuiltinESMExports } = await import("module");
    const nodeFs = createRequire(path.join(process.cwd(), "package.json"))("fs");
    const original = { readFileSync: nodeFs.readFileSync, readdirSync: nodeFs.readdirSync };
    const counter = (name: "readFileSync" | "readdirSync") => {
      const calls: unknown[][] = [];
      nodeFs[name] = (...args: unknown[]) => {
        calls.push(args);
        return (original[name] as (...a: unknown[]) => unknown).apply(nodeFs, args);
      };
      return { mock: { calls }, mockClear: () => void (calls.length = 0) };
    };
    const reads = counter("readFileSync");
    const lists = counter("readdirSync");
    syncBuiltinESMExports();
    const inDrafts = (spy: typeof reads) => spy.mock.calls.filter((call) => String(call[0]).startsWith(dir)).length;
    try {
      expect(readDrafts(storage, "/fake/repo", "f.txt")).toEqual([]);
      expect(inDrafts(lists), "the count sees the folder being listed").toBe(1);
      expect(inDrafts(reads), "drafts of other files read").toBe(0);
      reads.mockClear();
      lists.mockClear();
      // A window's writes of a file that has no drafts: the drafts folder is not looked at.
      local.disk = "a\n";
      const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
      const w = await openWindow(index);
      reads.mockClear();
      lists.mockClear();
      for (let version = 1; version <= 5; version++) {
        await w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version, staged: `a\n${version}\n`, base: { 1: 0 } });
        await settle();
      }
      expect(index.text).toBe("a\n5\n");
      expect([inDrafts(lists), inDrafts(reads)]).toEqual([0, 0]);
    } finally {
      Object.assign(nodeFs, original);
      syncBuiltinESMExports();
    }
  });

  it("removed after 30 days, beyond 200 (the oldest first), and what is left of broken ones", async () => {
    const { saveDraft, pruneDrafts, DRAFT_RETENTION_DAYS, MAX_DRAFTS } = await import("../providers/compareDrafts");
    expect([DRAFT_RETENTION_DAYS, MAX_DRAFTS]).toEqual([30, 200]);
    const dir = path.join(storage, "three-versions-drafts");
    const now = Date.now();
    const old = saveDraft(storage, "/fake/repo", "old.txt", 1, "old\n", 1);
    const meta = JSON.parse(fs.readFileSync(`${old}.json`, "utf8"));
    fs.writeFileSync(`${old}.json`, JSON.stringify({ ...meta, savedAt: new Date(now - 31 * 24 * 60 * 60_000).toISOString() }));
    const kept: string[] = [];
    for (let i = 0; i < 201; i++) {
      const file = saveDraft(storage, "/fake/repo", `f${i}.txt`, 1, `t${i}\n`, i);
      const m = JSON.parse(fs.readFileSync(`${file}.json`, "utf8"));
      fs.writeFileSync(`${file}.json`, JSON.stringify({ ...m, savedAt: new Date(now - (201 - i) * 1000).toISOString() }));
      kept.push(file);
    }
    const orphan = path.join(dir, "0000-staged-orphan.txt");
    fs.writeFileSync(orphan, "orphan");
    fs.utimesSync(orphan, new Date(now - 120_000), new Date(now - 120_000));
    const broken = path.join(dir, "0000-staged-broken.txt");
    fs.writeFileSync(broken, "broken");
    fs.writeFileSync(`${broken}.json`, "{");
    fs.utimesSync(`${broken}.json`, new Date(now - 120_000), new Date(now - 120_000));
    const fresh = path.join(dir, "0000-staged-fresh.txt");
    fs.writeFileSync(fresh, "being written");
    pruneDrafts(storage, now, true);
    const left = new Set(fs.readdirSync(dir));
    expect(left.has(path.basename(old))).toBe(false);
    expect(left.has(path.basename(kept[0])), "the oldest beyond 200").toBe(false);
    expect(kept.slice(1).every((file) => left.has(path.basename(file)) && left.has(`${path.basename(file)}.json`))).toBe(true);
    expect([left.has("0000-staged-orphan.txt"), left.has("0000-staged-broken.txt"), left.has("0000-staged-broken.txt.json")]).toEqual([false, false, false]);
    expect(left.has("0000-staged-fresh.txt"), "a draft another window may be writing now").toBe(true);
  });

  it("typing in a side that has a draft: the draft follows once the typing pauses (half a second), not at every key", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    local.disk = "a\n";
    let fail = false;
    const index: FakeIndex = { text: "a\n", write: async (text) => { if (fail) throw new Error("index.lock exists"); index.text = text; } };
    const w = await openWindow(index);
    index.text = "z\n";
    // A conflict keeps a draft; Keep Memory Changes, but the write then fails: the draft stays.
    answerConflict = async () => { fail = true; return "Keep Memory Changes"; };
    await w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, staged: "a\none\n", base: { 1: 0 } });
    await settle();
    expect(Object.values(drafts())).toEqual(["a\none\n"]);
    await w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 2, staged: "a\none\ntwo\n", base: { 1: 0 } });
    await settle();
    expect(Object.values(drafts())).toEqual(["a\none\n"]);
    vi.advanceTimersByTime(500);
    expect(Object.values(drafts())).toEqual(["a\none\ntwo\n"]);
  });
});

describe("D21b-2b N10 / N11: the editor's unsaved text", () => {
  it("REV N10: typing in the editor while the window's write reads the file: a conflict with the editor, not a silent replace", async () => {
    local.disk = "a\n";
    await openInEditor();
    const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
    const w = await openWindow(index);
    const vscode = await vscodeModule();
    const realRead = vscode.workspace.fs.readFile;
    vscode.workspace.fs.readFile = async (...args: unknown[]) => {
      const bytes = await realRead(...args);
      local.text = "a\ntyped in the editor\n";
      local.dirty = true;
      local.version++;
      return bytes;
    };
    answerConflict = async () => "Load File System Changes";
    try {
      await w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, local: "a\nfrom the window\n", base: { 2: 0 } });
      await settle();
    } finally {
      vscode.workspace.fs.readFile = realRead;
    }
    expect(local.text).toBe("a\ntyped in the editor\n");
    expect(conflictPrompts()).toEqual([expect.stringMatching(/^Changes have been made to 'f\.txt' in memory and in its editor \(not saved\)\./)]);
  });

  it("N11: Show Difference with an editor that has unsaved changes compares the editor's text (Editor content) with the window's (Memory content)", async () => {
    local.disk = "a\n";
    await openInEditor();
    const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
    const w = await openWindow(index);
    local.text = "a\neditor\n";
    local.dirty = true;
    local.version++;
    const answers = ["Show Difference", "Load File System Changes"];
    answerConflict = async () => answers.shift();
    await w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, local: "a\nwindow\n", base: { 2: 0 } });
    await settle();
    const diff = (executeCommand.mock.calls as any[][]).find((call) => call[0] === "vscode.diff")!;
    const { MergeCompareContentProvider } = await import("../providers/MergeConflictsPanels");
    const provider = new MergeCompareContentProvider();
    expect([diff[1].path, provider.provideTextDocumentContent(diff[1])]).toEqual(["/Editor content (not saved)/f.txt", "a\neditor\n"]);
    expect([diff[2].path, provider.provideTextDocumentContent(diff[2])]).toEqual(["/Memory content/f.txt", "a\nwindow\n"]);
  });
});

describe("D21b-2b: any change of the bytes is a change (IntelliJ: the file's stamp, the blob's hash)", () => {
  it("only the line separators changed outside (LF → CRLF): a conflict, not undone silently", async () => {
    local.disk = "a\nb\n";
    await openInEditor();
    const index: FakeIndex = { text: "a\nb\n", write: async (text) => void (index.text = text) };
    const w = await openWindow(index);
    Object.assign(local, { disk: "a\r\nb\r\n", text: "a\r\nb\r\n" });
    local.version++;
    answerConflict = async () => "Load File System Changes";
    await w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, local: "a\nb\nc\n", base: { 2: 0 } });
    await settle();
    expect(conflictPrompts()).toHaveLength(1);
    expect(local.disk).toBe("a\r\nb\r\n");
  });

  it("only a byte order mark added outside: a conflict, not removed silently", async () => {
    local.disk = "a\n";
    await openInEditor();
    const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
    const w = await openWindow(index);
    Object.assign(local, { bytes: encodeAs("a\n", "utf8bom"), encoding: "utf8bom" });
    answerConflict = async () => "Load File System Changes";
    await w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, local: "a\nb\n", base: { 2: 0 } });
    await settle();
    expect(conflictPrompts()).toHaveLength(1);
    expect(local.bytes).toEqual(encodeAs("a\n", "utf8bom"));
  });
});

describe("D23 #1 (I3): typing in the editor while the window checks the file's encoding, right before it writes", () => {
  it("the window's write is not made over the typing: a conflict with the editor's text, the typing stays", async () => {
    local.disk = "a\n";
    await openInEditor();
    const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
    const w = await openWindow(index);
    const vscode = await vscodeModule();
    const realRead = vscode.workspace.fs.readFile;
    // The write reads the file twice: its version (readLocal), then its bytes for the encoding check
    // (assertFileRoundTrips) — the last wait before the document is replaced. The user types during that one.
    let reads = 0;
    vscode.workspace.fs.readFile = async (...args: unknown[]) => {
      const bytes = await realRead(...args);
      if (++reads === 2) {
        local.text = "a\ntyped in the editor\n";
        local.dirty = true;
        local.version++;
      }
      return bytes;
    };
    answerConflict = async () => "Load File System Changes";
    try {
      await w.panel.receive({ type: "viewer-compare-edit", sessionId: w.init.sessionId, version: 1, local: "a\nfrom the window\n", base: { 2: 0 } });
      await settle();
    } finally {
      vscode.workspace.fs.readFile = realRead;
    }
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(local.text).toBe("a\ntyped in the editor\n");
    expect(local.disk, "nothing was saved").toBe("a\n");
    expect(conflictPrompts()).toEqual([expect.stringMatching(/^Changes have been made to 'f\.txt' in memory and in its editor \(not saved\)\./)]);
  });
});
