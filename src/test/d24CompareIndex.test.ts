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


// D24 #1 (harness of d21b2bCompare.test.ts): HEAD | Staged | Local, the Staged pane written to the index.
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

// D24 #1 (I3): the Staged pane's write reads the index entry, then waits (the text encoded in the
// file's encoding, checked to decode back) before it writes. Another Git tool changing the staged
// content during those waits is a version the window has not seen: the write is checked against
// the entry it was made from in the repository's lock (writeIndexContent's expected blob) — a
// conflict (MemoryDiskConflictResolver), never written over it.
describe("D24 #1: the staged content changed by another Git tool while the window encodes its edit", () => {
  function repo() {
    const { execFileSync } = require("child_process") as typeof import("child_process");
    const git = (cwd: string, args: string[], input?: Buffer) => execFileSync("git", args, { cwd, env: gitEnv, input });
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d24-index-")));
    git(dir, ["init", "-q", "-b", "main"]);
    fs.writeFileSync(path.join(dir, "f.txt"), "a\n");
    git(dir, ["add", "-A"]); git(dir, ["commit", "-qm", "base"]);
    return { dir, git };
  }
  async function openReal(dir: string) {
    const { GitService } = await import("../git/GitService");
    const panel = fakePanel();
    createWebviewPanel.mockReturnValueOnce(panel);
    const { showThreeVersionsDiff } = await import("../providers/MergeConflictsPanels");
    const vscode = await vscodeModule();
    const service = new GitService(dir);
    await showThreeVersionsDiff(context() as any, service, "f.txt", vscode.Uri.file(LOCAL_PATH) as any);
    await panel.receive({ type: "ready" });
    return { panel, service, init: panel.posted.find((message: any) => message.type === "viewer-init").init };
  }
  const waitWrite = async (panel: any) => {
    for (let i = 0; i < 100 && !panel.posted.some((m: any) => m.type === "viewer-compare-saved" || m.type === "viewer-compare-save-failed"); i++) await new Promise((r) => setTimeout(r, 50));
  };
  /** While the window encodes `edit` (the wait before its write), `during` runs once. */
  async function duringEncode(edit: string, during: () => void) {
    const vscode = await vscodeModule();
    const realEncode = vscode.workspace.encode;
    let fired = false;
    vscode.workspace.encode = async (text: string, options: any) => {
      const bytes = await realEncode(text, options);
      if (!fired && text === edit) {
        fired = true;
        during();
      }
      return bytes;
    };
    return { restore: () => { vscode.workspace.encode = realEncode; }, fired: () => fired };
  }

  it("Load File System Changes: the other tool's staged content stays; the window's edit is not written", async () => {
    const { dir, git } = repo();
    try {
      local.disk = "a\n";
      const { panel, init } = await openReal(dir);
      const hook = await duringEncode("a\nmine\n", () => {
        const blob = git(dir, ["hash-object", "-w", "--stdin"], Buffer.from("external\n")).toString().trim();
        git(dir, ["update-index", "--cacheinfo", `100644,${blob},f.txt`]);
      });
      answerConflict = async () => "Load File System Changes";
      try {
        await panel.receive({ type: "viewer-compare-edit", sessionId: init.sessionId, version: 1, staged: "a\nmine\n", base: { 1: 0 } });
        for (let i = 0; i < 40 && conflictPrompts().length === 0 && !panel.posted.some((m: any) => m.type === "viewer-compare-saved"); i++) await new Promise((r) => setTimeout(r, 50));
        await settle();
      } finally {
        hook.restore();
      }
      expect(hook.fired()).toBe(true);
      expect(git(dir, ["show", ":f.txt"]).toString()).toBe("external\n");
      expect(conflictPrompts()).toEqual([expect.stringMatching(/^Changes have been made to 'Staged: f\.txt' in memory and on disk\./)]);
      panel.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Keep Memory Changes: written then, over the version the user saw in the question", async () => {
    const { dir, git } = repo();
    try {
      local.disk = "a\n";
      const { panel, init } = await openReal(dir);
      const hook = await duringEncode("a\nmine\n", () => {
        const blob = git(dir, ["hash-object", "-w", "--stdin"], Buffer.from("external\n")).toString().trim();
        git(dir, ["update-index", "--cacheinfo", `100644,${blob},f.txt`]);
      });
      answerConflict = async () => "Keep Memory Changes";
      try {
        await panel.receive({ type: "viewer-compare-edit", sessionId: init.sessionId, version: 1, staged: "a\nmine\n", base: { 1: 0 } });
        for (let i = 0; i < 100 && git(dir, ["show", ":f.txt"]).toString() !== "a\nmine\n"; i++) await new Promise((r) => setTimeout(r, 50));
      } finally {
        hook.restore();
      }
      expect(conflictPrompts()).toHaveLength(1);
      expect(git(dir, ["show", ":f.txt"]).toString()).toBe("a\nmine\n");
      panel.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("nothing changed meanwhile (the control): written, no question", async () => {
    const { dir, git } = repo();
    try {
      local.disk = "a\n";
      const { panel, init } = await openReal(dir);
      await panel.receive({ type: "viewer-compare-edit", sessionId: init.sessionId, version: 1, staged: "a\nmine\n", base: { 1: 0 } });
      await waitWrite(panel);
      expect(git(dir, ["show", ":f.txt"]).toString()).toBe("a\nmine\n");
      expect(conflictPrompts()).toEqual([]);
      panel.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("D24 #1: GitService.writeIndexContent always checks the entry it was made from", () => {
  it("an entry changed since: IndexChangedError, nothing written; the expected entry: written", async () => {
    const { execFileSync } = require("child_process") as typeof import("child_process");
    const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, env: gitEnv }).toString();
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d24-write-index-")));
    try {
      git(dir, ["init", "-q", "-b", "main"]);
      fs.writeFileSync(path.join(dir, "f.txt"), "a\n");
      git(dir, ["add", "-A"]);
      const { GitService, IndexChangedError } = await import("../git/GitService");
      const { verbatim } = await import("../git/contentFidelity");
      const service = new GitService(dir);
      const stale = createHash("sha1").update("blob 2\0b\n").digest("hex");
      await expect(service.writeIndexContent("f.txt", verbatim(Buffer.from("c\n")), stale)).rejects.toBeInstanceOf(IndexChangedError);
      expect(git(dir, ["show", ":f.txt"])).toBe("a\n");
      await service.writeIndexContent("f.txt", verbatim(Buffer.from("c\n")), git(dir, ["rev-parse", ":f.txt"]).trim());
      expect(git(dir, ["show", ":f.txt"])).toBe("c\n");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// D25 #1: the Staged pane's write is checked and written in Git's own index lock, and the version
// the window knows afterwards is the blob it wrote — not the index read again.
// (A) another Git tool between the check and the write: refused by Git (index.lock), never written over.
// (B) another Git tool right after the write: a version the window has not seen — the window's next
//     edit asks (MemoryDiskConflictResolver), never writes over it.
describe("D25 #1: the Staged pane and another Git tool around the window's write", () => {
  function repo() {
    const { execFileSync } = require("child_process") as typeof import("child_process");
    const git = (cwd: string, args: string[], input?: Buffer) => execFileSync("git", args, { cwd, env: gitEnv, input });
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "d25-index-")));
    git(dir, ["init", "-q", "-b", "main"]);
    fs.writeFileSync(path.join(dir, "f.txt"), "a\n");
    git(dir, ["add", "-A"]); git(dir, ["commit", "-qm", "base"]);
    /** Another Git tool stages `text`: its outcome (refused by Git when the index is locked). */
    const stage = (text: string): { ok: boolean; error?: string } => {
      try {
        const blob = git(dir, ["hash-object", "-w", "--stdin"], Buffer.from(text)).toString().trim();
        execFileSync("git", ["update-index", "--cacheinfo", `100644,${blob},f.txt`], { cwd: dir, env: gitEnv, stdio: ["pipe", "pipe", "pipe"] });
        return { ok: true };
      } catch (error: any) {
        return { ok: false, error: String(error?.stderr ?? error) };
      }
    };
    return { dir, git, stage };
  }
  async function openReal(dir: string) {
    const { GitService } = await import("../git/GitService");
    const panel = fakePanel();
    createWebviewPanel.mockReturnValueOnce(panel);
    const { showThreeVersionsDiff } = await import("../providers/MergeConflictsPanels");
    const vscode = await vscodeModule();
    const service = new GitService(dir);
    await showThreeVersionsDiff(context() as any, service, "f.txt", vscode.Uri.file(LOCAL_PATH) as any);
    await panel.receive({ type: "ready" });
    return { panel, service: service as any, init: panel.posted.find((message: any) => message.type === "viewer-init").init };
  }
  const writes = (panel: any) => panel.posted.filter((m: any) => m.type === "viewer-compare-saved" || m.type === "viewer-compare-save-failed").length;
  const waitWrites = async (panel: any, count: number) => {
    for (let i = 0; i < 100 && writes(panel) < count && conflictPrompts().length === 0; i++) await new Promise((r) => setTimeout(r, 50));
    await settle();
  };

  it("(A) staged by another Git tool between the write's check and its write: Git refuses that tool; nothing is lost silently", async () => {
    const { dir, git, stage } = repo();
    try {
      local.disk = "a\n";
      const { panel, service, init } = await openReal(dir);
      const original = service.git.bind(service);
      let armed = false;
      let outcome: { ok: boolean; error?: string } | undefined;
      vi.spyOn(service, "git").mockImplementation(async (args: any, ...rest: any[]) => {
        const output = await original(args, ...rest);
        // writeIndexContent: the blob is written, then the entry checked (ls-files), then written.
        if (args[0] === "hash-object") armed = true;
        else if (armed && !outcome && args[0] === "ls-files") outcome = stage("external\n");
        return output;
      });
      answerConflict = async () => "Load File System Changes";
      await panel.receive({ type: "viewer-compare-edit", sessionId: init.sessionId, version: 1, staged: "a\nmine\n", base: { 1: 0 } });
      await waitWrites(panel, 1);
      vi.restoreAllMocks();
      expect(outcome).toBeDefined();
      // Never both: the other tool's staging accepted, and then written over without a word.
      if (outcome!.ok) expect(git(dir, ["show", ":f.txt"]).toString() === "external\n" || conflictPrompts().length > 0).toBe(true);
      expect(outcome!.ok).toBe(false);
      expect(outcome!.error).toMatch(/index\.lock': File exists/);
      expect(git(dir, ["show", ":f.txt"]).toString()).toBe("a\nmine\n");
      panel.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("(B) staged by another Git tool right after the window's write: the next edit asks, never writes over it", async () => {
    const { dir, git, stage } = repo();
    try {
      local.disk = "a\n";
      const { panel, service, init } = await openReal(dir);
      const original = service.writeIndexContent.bind(service);
      let outcome: { ok: boolean; error?: string } | undefined;
      vi.spyOn(service, "writeIndexContent").mockImplementation(async (...args: any[]) => {
        const written = await (original as any)(...args);
        // Right after the write (before the window would read the index again).
        if (!outcome) outcome = stage("external\n");
        return written;
      });
      answerConflict = async () => "Load File System Changes";
      await panel.receive({ type: "viewer-compare-edit", sessionId: init.sessionId, version: 1, staged: "a\nmine\n", base: { 1: 0 } });
      await waitWrites(panel, 1);
      expect(outcome?.ok).toBe(true);
      expect(conflictPrompts()).toEqual([]);
      await panel.receive({ type: "viewer-compare-edit", sessionId: init.sessionId, version: 2, staged: "a\nmine\nmore\n", base: { 1: 0 } });
      await waitWrites(panel, 2);
      vi.restoreAllMocks();
      expect(conflictPrompts()).toEqual([expect.stringMatching(/^Changes have been made to 'Staged: f\.txt' in memory and on disk\./)]);
      expect(git(dir, ["show", ":f.txt"]).toString()).toBe("external\n");
      panel.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("(B) control: nothing changed after the write — the next edit is written without a question", async () => {
    const { dir, git } = repo();
    try {
      local.disk = "a\n";
      const { panel, init } = await openReal(dir);
      await panel.receive({ type: "viewer-compare-edit", sessionId: init.sessionId, version: 1, staged: "a\nmine\n", base: { 1: 0 } });
      await waitWrites(panel, 1);
      await panel.receive({ type: "viewer-compare-edit", sessionId: init.sessionId, version: 2, staged: "a\nmine\nmore\n", base: { 1: 0 } });
      await waitWrites(panel, 2);
      expect(conflictPrompts()).toEqual([]);
      expect(git(dir, ["show", ":f.txt"]).toString()).toBe("a\nmine\nmore\n");
      panel.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
