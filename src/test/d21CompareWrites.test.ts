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


// D21 #2: every write of a file's staged or local version by a HEAD | Staged | Local window goes
// through one first-in-first-out queue per repository + file. A window that is opened waits for
// the writes queued before it (an older window's retry after it was closed), so it reads what they
// left and its own edits are written after them: an older window's retry can never overwrite a
// newer window's edit. An edit that still cannot be written after its window closed is kept as a
// draft (globalStorage/three-versions-drafts) with an "Open Draft" notification, also when the file
// is opened again; a successful write of that text removes it.

const createWebviewPanel = vi.fn();
const showErrorMessage = vi.fn();
const showWarningMessage = vi.fn(async (..._args: unknown[]) => undefined as string | undefined);
const showInformationMessage = vi.fn(async (..._args: unknown[]) => undefined as string | undefined);
const showTextDocument = vi.fn(async () => undefined);
/** The local file: its document (text, dirty) and the disk. */
const local = { disk: "", text: "", dirty: false, opened: false };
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
  window: { showInformationMessage, showErrorMessage, showWarningMessage, createWebviewPanel, showTextDocument, withProgress: async (_o: unknown, task: (p: unknown) => unknown) => task({ report() {} }) },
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
      if (uri.fsPath !== "/fake/repo/f.txt") return { uri, getText: () => fs.readFileSync(uri.fsPath, "utf8") };
      if (!local.opened) {
        local.opened = true;
        local.text = local.disk;
        local.dirty = false;
        textDocuments.push(localDocument(uri.fsPath));
      }
      return textDocuments[0];
    },
    applyEdit: async (edit: { edits: Array<{ text: string }> }) => {
      local.text = edit.edits[0].text;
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
  ProgressLocation: { Notification: 15, Window: 10 },
  RelativePattern: class {
    constructor(readonly base: unknown, readonly pattern: string) {}
  },
}));

let storage: string;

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
  showWarningMessage.mockReset();
  showWarningMessage.mockImplementation(async () => undefined);
  showInformationMessage.mockReset();
  showTextDocument.mockReset();
  Object.assign(local, { disk: "", text: "", dirty: false, opened: false });
  saveImpl = async () => true;
  textDocuments.length = 0;
  documentListeners.length = 0;
  watcherListeners.length = 0;
  storage = fs.mkdtempSync(path.join(os.tmpdir(), "d21-drafts-"));
});
afterEach(() => fs.rmSync(storage, { recursive: true, force: true }));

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

/** The index: its text, and the outcome of each write (decided by the test when `controlled`). */
interface FakeIndex {
  text: string;
  write: (text: string) => Promise<void>;
}

const context = () => ({ extensionUri: { fsPath: "/ext" }, globalStorageUri: { fsPath: storage }, globalState: { get: () => undefined, update: vi.fn() } });

/** Opens a window (resolves once it can be edited); the texts it read are in init.texts. */
async function openWindow(index: FakeIndex) {
  const panel = fakePanel();
  createWebviewPanel.mockReturnValueOnce(panel);
  const { showThreeVersionsDiff } = await import("../providers/MergeConflictsPanels");
  const vscode = await import("vscode");
  const service: any = {
    workspaceRoot: "/fake/repo",
    getFileAtRevision: async () => "h\n",
    getFileFromIndex: async () => index.text,
    // D25: returns the blob it wrote (the version the window knows the entry has then).
    writeIndexContent: async (_path: string, content: string | Uint8Array) => { await index.write(writtenContent(content)); return createHash("sha1").update(Buffer.from(content)).digest("hex"); },
    ...gitOver(index, "h\n"),
  };
  await showThreeVersionsDiff(context() as any, service, "f.txt", vscode.Uri.file("/fake/repo/f.txt") as any);
  await panel.receive({ type: "ready" });
  const init = panel.posted.find((message: any) => message.type === "viewer-init").init;
  return { panel, init };
}

const settle = async () => {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve));
};

function drafts(): Record<string, string> {
  const dir = path.join(storage, "three-versions-drafts");
  if (!fs.existsSync(dir)) return {};
  return Object.fromEntries(fs.readdirSync(dir).filter((name) => !name.endsWith(".json")).map((name) => [name, fs.readFileSync(path.join(dir, name), "utf8")]));
}

describe("D21 #2: an older window's retry never overwrites a newer window's edit", () => {
  it("failed write → close → reopen at once → edit and save in the new window → the old retry finishes: the new edit stays", async () => {
    local.disk = "a\n";
    const writes: Array<{ text: string; finish: (ok: boolean) => void }> = [];
    const index: FakeIndex = {
      text: "a\n",
      write: (text) => new Promise<void>((resolve, reject) => writes.push({ text, finish: (ok) => (ok ? ((index.text = text), resolve()) : reject(new Error("index.lock exists"))) })),
    };
    const old = await openWindow(index);
    void old.panel.receive({ type: "viewer-compare-edit", sessionId: old.init.sessionId, version: 1, staged: "a\nold\n" });
    await settle();
    writes.shift()!.finish(false); // index.lock: the edit is kept for a retry
    await settle();
    old.panel.dispose(); // the retry on close starts and waits
    await settle();
    expect(writes.map((write) => write.text)).toEqual(["a\nold\n"]);
    // Reopened at once: it must not read (and must not write) before the old retry is done.
    let opened: Awaited<ReturnType<typeof openWindow>> | undefined;
    const opening = openWindow(index).then((window) => (opened = window));
    await settle();
    if (opened) {
      // S21: the new window read "a\n" and its edit is written while the old retry still waits.
      void opened.panel.receive({ type: "viewer-compare-edit", sessionId: opened.init.sessionId, version: 1, staged: "a\nnew\n" });
      await settle();
      writes.find((write) => write.text === "a\nnew\n")?.finish(true);
      await settle();
    }
    writes.find((write) => write.text === "a\nold\n")!.finish(true); // the old retry succeeds last
    await settle();
    await opening;
    if (!writes.some((write) => write.text === "a\nnew\n")) {
      // The new window read what the retry left, then the user edits.
      expect(opened!.init.texts[1]).toBe("a\nold\n");
      void opened!.panel.receive({ type: "viewer-compare-edit", sessionId: opened!.init.sessionId, version: 1, staged: "a\nnew\n" });
      await settle();
      writes.find((write) => write.text === "a\nnew\n")!.finish(true);
      await settle();
    }
    expect(index.text).toBe("a\nnew\n");
  });

  it("two windows of one file at once: the second opened waits for the first's write in progress, and reads its result", async () => {
    local.disk = "a\n";
    const writes: Array<{ text: string; finish: (ok: boolean) => void }> = [];
    const index: FakeIndex = {
      text: "a\n",
      write: (text) => new Promise<void>((resolve, reject) => writes.push({ text, finish: (ok) => (ok ? ((index.text = text), resolve()) : reject(new Error("index.lock exists"))) })),
    };
    const first = await openWindow(index);
    void first.panel.receive({ type: "viewer-compare-edit", sessionId: first.init.sessionId, version: 1, staged: "a\nfirst\n" });
    await settle();
    expect(writes.map((write) => write.text)).toEqual(["a\nfirst\n"]);
    // A second edit of the first window, queued behind the write in progress.
    void first.panel.receive({ type: "viewer-compare-edit", sessionId: first.init.sessionId, version: 2, staged: "a\nfirst again\n" });
    await settle();
    let second: Awaited<ReturnType<typeof openWindow>> | undefined;
    const opening = openWindow(index).then((window) => (second = window));
    await settle();
    expect(second, "the second window waits for the write in progress").toBeUndefined();
    writes.shift()!.finish(true);
    await settle();
    expect(second, "and for the one queued behind it").toBeUndefined();
    expect(writes.map((write) => write.text)).toEqual(["a\nfirst again\n"]);
    writes.shift()!.finish(true);
    await opening;
    expect(second!.init.texts[1]).toBe("a\nfirst again\n");
  });

  it("opened again right after closing (no pause): the draft of the closed window's failed write is offered", async () => {
    local.disk = "a\n";
    const index: FakeIndex = { text: "a\n", write: async () => { throw new Error("index.lock exists"); } };
    const first = await openWindow(index);
    await first.panel.receive({ type: "viewer-compare-edit", sessionId: first.init.sessionId, version: 1, staged: "a\nclosed\n" });
    showWarningMessage.mockClear();
    first.panel.dispose();
    await openWindow(index);
    const offers = showWarningMessage.mock.calls.filter((call) => call.includes("Open Draft")).map((call) => String(call[0]));
    expect(offers.some((message) => /has a draft of its Staged version/.test(message)), JSON.stringify(offers)).toBe(true);
    expect(Object.values(drafts())).toEqual(["a\nclosed\n"]);
  });

  it("a write that keeps failing after the window closed is kept as a draft, offered when the file is opened again, removed once written", async () => {
    local.disk = "a\n";
    let fail = true;
    const index: FakeIndex = { text: "a\n", write: async (text) => { if (fail) throw new Error("index.lock exists"); index.text = text; } };
    const first = await openWindow(index);
    await first.panel.receive({ type: "viewer-compare-edit", sessionId: first.init.sessionId, version: 1, staged: "a\nkeep me\n" });
    first.panel.dispose();
    await settle();
    expect(index.text).toBe("a\n");
    expect(Object.values(drafts())).toEqual(["a\nkeep me\n"]);
    const notice = [...showWarningMessage.mock.calls, ...showErrorMessage.mock.calls].find((call) => call.includes("Open Draft"));
    expect(notice, "a notification with Open Draft").toBeDefined();
    // Opened again: the draft is offered.
    showWarningMessage.mockClear();
    const second = await openWindow(index);
    expect(showWarningMessage.mock.calls.some((call) => call.includes("Open Draft"))).toBe(true);
    // Written now (the lock is gone): the draft is removed.
    fail = false;
    await second.panel.receive({ type: "viewer-compare-edit", sessionId: second.init.sessionId, version: 1, staged: "a\nkeep me\n" });
    await settle();
    expect(index.text).toBe("a\nkeep me\n");
    expect(drafts()).toEqual({});
  });

  it("the local side: a save that fails after the window closed is kept as a draft too", async () => {
    local.disk = "a\n";
    const index: FakeIndex = { text: "a\n", write: async (text) => void (index.text = text) };
    saveImpl = async () => false;
    const first = await openWindow(index);
    await first.panel.receive({ type: "viewer-compare-edit", sessionId: first.init.sessionId, version: 1, local: "a\nlocal edit\n" });
    first.panel.dispose();
    await settle();
    expect(local.disk).toBe("a\n");
    expect(Object.values(drafts())).toEqual(["a\nlocal edit\n"]);
  });
});

/**
 * Random interleavings over two or three windows of one file: typing in the open window, writes
 * finishing (or failing: index.lock) in any order the queue allows, closing, reopening at once.
 * Invariant: at the end the index holds the last edit typed; or, when that edit's window was
 * closed and its write failed, a draft holds it and the index holds an edit typed before it (never
 * one typed earlier than an edit that was written).
 */
describe("D21 #2: random interleavings of windows of one file", () => {
  function random(seed: number) {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  it("300 sequences: the index ends with the last edit (or its draft), never an older one written after a newer", async () => {
    const stats = { reopenedWhileRetrying: 0, oldRetryAfterNewEdit: 0, drafts: 0, finalLast: 0 };
    const violations: string[] = [];
    await import("../providers/MergeConflictsPanels");
    const only = process.env.D21_SEED ? Number(process.env.D21_SEED) : undefined;
    let tracing = false;
    const trace = (...args: unknown[]) => { if (tracing) console.log(...args); };
    for (let seed = 1; seed <= 300; seed++) {
      tracing = seed === only;
      const next = random(seed);
      const chance = (p: number) => next() < p;
      Object.assign(local, { disk: "a\n", text: "", dirty: false, opened: false });
      textDocuments.length = 0;
      fs.rmSync(path.join(storage, "three-versions-drafts"), { recursive: true, force: true });
      const pending: Array<{ text: string; finish: (ok: boolean) => void }> = [];
      /** The typing order of each edit written successfully, in the order the writes happened. */
      const written: number[] = [];
      const index: FakeIndex = {
        text: "a\n",
        write: (text) => new Promise<void>((resolve, reject) => pending.push({
          text,
          finish: (ok) => {
            if (!ok) return reject(new Error("index.lock exists"));
            index.text = text;
            written.push(edits.findIndex((edit) => edit.text === text));
            resolve();
          },
        })),
      };
      /** Edits in the order typed (every text is unique). */
      const edits: Array<{ text: string; window: number }> = [];
      let windows = 0;
      let current: { panel: any; init: any; id: number; version: number } | undefined;
      let opening: Promise<void> | undefined;
      const open = () => {
        const id = ++windows;
        if (pending.length > 0) stats.reopenedWhileRetrying++;
        trace("open", id, "pending", pending.map((w) => w.text.trim()));
        opening = openWindow(index).then(({ panel, init }) => {
          trace("opened", id, init.texts[1].trim());
          current = { panel, init, id, version: 0 };
          opening = undefined;
        }, (error) => trace("open failed", error));
      };
      open();
      for (let step = 0; step < 14; step++) {
        await settle();
        const action = next();
        if (current && action < 0.35) {
          const text = `a\nw${current.id}e${step}\n`;
          edits.push({ text, window: current.id });
          if (pending.length > 0) stats.oldRetryAfterNewEdit++;
          trace("edit", text.trim(), "pending", pending.map((w) => w.text.trim()));
          void current.panel.receive({ type: "viewer-compare-edit", sessionId: current.init.sessionId, version: ++current.version, staged: text });
        } else if (pending.length > 0 && action < 0.75) {
          // Any queued write may finish next — the queue decides which may run at all.
          const write = pending.splice(Math.floor(next() * pending.length), 1)[0];
          const ok = !chance(0.3);
          trace("finish", write.text.trim(), ok);
          write.finish(ok);
        } else if (current && action < 0.88) {
          trace("close", current.id);
          current.panel.dispose();
          current = undefined;
          if (chance(0.8)) open(); // reopened at once, while the old window's retry may still wait
        } else if (!current && !opening) open();
      }
      // The end: every write still queued succeeds, except that an edit of a closed window may fail
      // for good. Drained once no write has been asked for during 10 rounds.
      const drain = async (succeed: () => boolean) => {
        for (let round = 0, idle = 0; round < 500 && idle < 10; round++) {
          await settle();
          const write = pending.shift();
          if (!write) {
            idle++;
            continue;
          }
          idle = 0;
          const ok = succeed();
          trace("end finish", write.text.trim(), ok, "current", current?.id);
          write.finish(ok);
        }
      };
      await drain(() => current !== undefined || chance(0.6));
      await opening;
      if (current) {
        // Finish writes what is left.
        const finishing = current.panel.receive({ type: "viewer-finish", sessionId: current.init.sessionId, result: "CANCEL", snapshot: null });
        await drain(() => true);
        await finishing;
      }
      await drain(() => true);
      expect(pending, `seed ${seed}: drained`).toEqual([]);
      trace("end: current", current?.id, "index", index.text.trim());
      const last = edits.at(-1);
      if (!last) continue;
      // Written in typing order: a write of an older edit after a newer one is what lost typing.
      for (let i = 1; i < written.length; i++) {
        if (written[i] < written[i - 1]) violations.push(`seed ${seed}: edit #${written[i]} written after edit #${written[i - 1]}`);
      }
      const draftTexts = Object.values(drafts());
      if (index.text === last.text) stats.finalLast++;
      else if (draftTexts.includes(last.text)) stats.drafts++;
      else violations.push(`seed ${seed}: index ${JSON.stringify(index.text)}, last edit ${JSON.stringify(last.text)}, drafts ${JSON.stringify(draftTexts)}`);
      // The index holds the newest edit that was written.
      const newest = written.length > 0 ? Math.max(...written) : -1;
      if (index.text !== (newest >= 0 ? edits[newest].text : "a\n")) violations.push(`seed ${seed}: index ${JSON.stringify(index.text)} is not the newest written edit`);
    }
    expect(violations).toEqual([]);
    expect(stats.reopenedWhileRetrying).toBeGreaterThan(20);
    expect(stats.drafts).toBeGreaterThan(3);
    expect(stats.finalLast).toBeGreaterThan(100);
  }, 120_000);
});
