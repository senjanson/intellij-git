import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { compareLineStatus } from "../git/lineStatusRanges";

// D21b #1 (review B3): a Rollback of the editor's change markers is one of the file's writes, under
// the repository's lock, so it may wait (for an Update, a stash pop) while the document and the
// index change. IntelliJ rolls back the block the action was invoked on, found again by its lines
// (LineStatusTrackerBase.rollbackChanges → findBlock), and nothing when it is not there any more.
// Here the edit is worked out once the lock is held, from the document and the index as they are
// then: the range is found again by its index lines and the lines of both versions; when it is
// gone nothing is rolled back and the user is told. Same for Rollback Lines (the selection's
// ranges) and the Staged ↔ Local diff's Revert / Append to the Right (the texts it was made from).

const state = vi.hoisted(() => ({
  doc: { text: "", dirty: true, saved: 0 },
  warnings: [] as string[],
  activeTab: undefined as unknown,
  activeEditor: undefined as unknown,
  documents: [] as unknown[],
}));

vi.mock("vscode", () => {
  class TabInputTextDiff {
    constructor(readonly original: unknown, readonly modified: unknown) {}
  }
  class Position {
    constructor(readonly line: number, readonly character: number) {}
  }
  const uri = (parts: { scheme: string; path: string; query?: string; fsPath?: string }) => ({
    ...parts,
    query: parts.query ?? "",
    fsPath: parts.fsPath ?? parts.path,
    toString: () => `${parts.scheme}:${parts.path}${parts.query ? `?${parts.query}` : ""}`,
  });
  return {
    window: {
      showErrorMessage: vi.fn(),
      showInformationMessage: vi.fn(),
      showWarningMessage: vi.fn(async (message: string) => {
        state.warnings.push(message);
        return undefined;
      }),
      setStatusBarMessage: vi.fn(),
      get activeTextEditor() {
        return state.activeEditor;
      },
      tabGroups: {
        get activeTabGroup() {
          return { activeTab: state.activeTab };
        },
      },
    },
    commands: { registerCommand: () => ({ dispose() {} }), executeCommand: vi.fn() },
    workspace: {
      getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback }),
      get textDocuments() {
        return state.documents;
      },
      openTextDocument: async () => state.documents[0],
      applyEdit: async (edit: { edits: Array<{ range: { start: number; end: number }; text: string }> }) => {
        // The edits of one WorkspaceEdit refer to the document before it.
        for (const change of [...edit.edits].sort((a, b) => b.range.start - a.range.start)) {
          state.doc.text = state.doc.text.slice(0, change.range.start) + change.text + state.doc.text.slice(change.range.end);
        }
        state.doc.dirty = true;
        return true;
      },
    },
    WorkspaceEdit: class {
      edits: Array<{ range: unknown; text: string }> = [];
      replace(_uri: unknown, range: unknown, text: string) {
        this.edits.push({ range, text });
      }
    },
    Range: class {
      constructor(readonly start: number, readonly end: number) {}
    },
    Position,
    TabInputTextDiff,
    EndOfLine: { LF: 1, CRLF: 2 },
    EventEmitter: class {
      event = () => ({ dispose() {} });
      fire() {}
      dispose() {}
    },
    ThemeIcon: class {},
    ProgressLocation: { Notification: 15, Window: 10 },
    Uri: {
      file: (fsPath: string) => uri({ scheme: "file", path: fsPath, fsPath }),
      from: (parts: { scheme: string; path: string; query?: string }) => uri(parts),
    },
  };
});

const ROOT = "/fake/repo";
const FILE = `${ROOT}/f.txt`;
const text = (lines: string[]) => lines.map((line) => `${line}\n`).join("");

/** The editor's document of f.txt: its text is `state.doc.text`. */
function fakeDocument() {
  const document = {
    uri: { scheme: "file", fsPath: FILE, path: FILE, query: "", toString: () => `file:${FILE}` },
    getText: () => state.doc.text,
    get isDirty() {
      return state.doc.dirty;
    },
    eol: 1,
    positionAt: (offset: number) => offset,
    offsetAt: (position: { line: number }) => {
      const lines = state.doc.text.split("\n");
      return lines.slice(0, position.line).reduce((sum, line) => sum + line.length + 1, 0);
    },
    save: async () => {
      state.doc.dirty = false;
      state.doc.saved++;
      return true;
    },
  };
  state.documents = [document];
  return document;
}

/** The index of f.txt, as the fake GitService reads it. */
const index = { text: "" };
// D22-B: the index version is read as a blob (its id and bytes) and decoded with the file's encoding.
const service = {
  workspaceRoot: ROOT,
  getFileFromIndex: async () => index.text,
  getBlob: async () => ({ oid: require("crypto").createHash("sha1").update(index.text).digest("hex"), bytes: Buffer.from(index.text) }),
};

async function markers() {
  const { LineStatusMarkers } = await import("../providers/LineStatusMarkers");
  const instance = Object.create(LineStatusMarkers.prototype);
  Object.assign(instance, {
    _controls: new Map([[ROOT, {}]]),
    _tracked: new Map([[FILE, Promise.resolve(true)]]),
    _enabled: true,
    _host: { manager: { getGitServiceByRoot: () => service }, onIndexChanged: () => undefined },
  });
  return instance;
}

/** The repository is held by another operation until `release()`. */
async function holdRepository(label = "Git Update") {
  const { withRepositoryLock } = await import("../git/repositoryLock");
  let release!: () => void;
  const held = withRepositoryLock(ROOT, label, () => new Promise<void>((resolve) => (release = resolve)));
  return { held, release: () => release() };
}

/** The marker popup's Rollback on the n-th change (RollbackLineStatusAction). */
async function clickRollback(nth: number) {
  const instance = await markers();
  const document = fakeDocument();
  const ranges = compareLineStatus(index.text, state.doc.text);
  return instance._rollback({ service, document, relative: "f.txt", vcsText: index.text, ranges, index: nth, originalUri: {} });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

// Loaded before the tests: a click must have read the texts before the test types "meanwhile".
beforeAll(async () => {
  await import("../providers/LineStatusMarkers");
  await import("../providers/GitFileContentProvider");
  await import("../git/repositoryLock");
});

beforeEach(() => {
  state.doc = { text: "", dirty: true, saved: 0 };
  state.warnings = [];
  state.activeTab = undefined;
  state.activeEditor = undefined;
  state.documents = [];
});

describe("D21b #1: a Rollback that waited for the repository acts on the change as it is then", () => {
  it("B3: the user types a line above while Rollback waits for Git Update: the clicked change (moved down) is rolled back", async () => {
    index.text = text(["a", "b", "c"]);
    state.doc.text = text(["a", "B", "c"]);
    const lock = await holdRepository();
    const rollback = clickRollback(0);
    await settle();
    state.doc.text = "X\n" + state.doc.text; // typed while it waits
    lock.release();
    await lock.held;
    await rollback;
    expect(state.doc.text).toBe(text(["X", "a", "b", "c"]));
    expect(state.warnings).toEqual([]);
  });

  it("the clicked change itself was edited meanwhile: nothing is rolled back, and the user is told", async () => {
    index.text = text(["a", "b", "c"]);
    state.doc.text = text(["a", "B", "c"]);
    const lock = await holdRepository();
    const rollback = clickRollback(0);
    await settle();
    state.doc.text = text(["a", "BB", "c"]);
    lock.release();
    await lock.held;
    await rollback;
    expect(state.doc.text).toBe(text(["a", "BB", "c"]));
    expect(state.warnings).toHaveLength(1);
  });

  it("the index lines of the change were changed meanwhile (an Update staged another version): nothing is rolled back", async () => {
    index.text = text(["a", "b", "c"]);
    state.doc.text = text(["a", "B", "c"]);
    const lock = await holdRepository();
    const rollback = clickRollback(0);
    await settle();
    index.text = text(["a", "b2", "c"]);
    lock.release();
    await lock.held;
    await rollback;
    // Not the old index line "b": the document keeps its text.
    expect(state.doc.text).toBe(text(["a", "B", "c"]));
    expect(state.warnings).toHaveLength(1);
  });

  it("another change, not the clicked one, changes meanwhile: the clicked one is still rolled back", async () => {
    index.text = text(["a", "b", "c", "d", "e"]);
    state.doc.text = text(["a", "B", "c", "D", "e"]);
    const lock = await holdRepository();
    const rollback = clickRollback(1); // D
    await settle();
    state.doc.text = text(["a", "BB", "c", "D", "e"]);
    lock.release();
    await lock.held;
    await rollback;
    expect(state.doc.text).toBe(text(["a", "BB", "c", "d", "e"]));
  });

  it("two equal changes (same lines in both versions): the one clicked is rolled back, not the first like it", async () => {
    index.text = text(["a", "s", "b", "s", "c"]);
    state.doc.text = text(["a", "S", "b", "S", "c"]);
    const lock = await holdRepository();
    const rollback = clickRollback(1);
    await settle();
    lock.release();
    await lock.held;
    await rollback;
    expect(state.doc.text).toBe(text(["a", "S", "b", "s", "c"]));
  });

  it("Rollback Lines (the selection's changes): a line typed between the two changes while it waits", async () => {
    index.text = text(["a", "b", "c", "d", "e", "f"]);
    state.doc.text = text(["a", "B", "c", "d", "E", "f"]);
    const instance = await markers();
    const document = fakeDocument();
    const editor = {
      document,
      selections: [{ isEmpty: false, start: { line: 0 }, end: { line: 4 }, active: { line: 4 } }],
    };
    const lock = await holdRepository();
    const rollback = instance.rollbackSelectedLines(editor);
    await settle();
    state.doc.text = text(["a", "B", "c", "new", "d", "E", "f"]);
    lock.release();
    await lock.held;
    await rollback;
    expect(state.doc.text).toBe(text(["a", "b", "c", "new", "d", "e", "f"]));
  });

  it("Rollback Lines: a line typed next to one of the changes joins it (it is another change now): nothing is rolled back", async () => {
    index.text = text(["a", "b", "c", "d", "e"]);
    state.doc.text = text(["a", "B", "c", "D", "e"]);
    const instance = await markers();
    const document = fakeDocument();
    const editor = {
      document,
      selections: [{ isEmpty: false, start: { line: 0 }, end: { line: 4 }, active: { line: 4 } }],
    };
    const lock = await holdRepository();
    const rollback = instance.rollbackSelectedLines(editor);
    await settle();
    state.doc.text = text(["a", "B", "c", "new", "D", "e"]);
    lock.release();
    await lock.held;
    await rollback;
    expect(state.doc.text).toBe(text(["a", "B", "c", "new", "D", "e"]));
    expect(state.warnings).toHaveLength(1);
  });

  it("Staged ↔ Local, Revert of the selected change while the document changes: nothing is applied to the other text", async () => {
    const { GitFileContentProvider } = await import("../providers/GitFileContentProvider");
    const vscode = await import("vscode");
    const { STAGE_DIFF_ACTIONS } = await import("../providers/LineStatusMarkers");
    index.text = text(["x", "a", "y"]);
    state.doc.text = text(["x", "A", "y"]);
    const instance = await markers();
    const document = fakeDocument();
    const original = GitFileContentProvider.createUri("f.txt", "__index__", ROOT);
    state.activeTab = { input: new (vscode as any).TabInputTextDiff(original, document.uri) };
    // The caret on the staged side (left), on the changed line.
    state.activeEditor = {
      document: { uri: original, getText: () => index.text, offsetAt: () => 0 },
      selections: [{ isEmpty: true, active: { line: 1 }, start: { line: 1 }, end: { line: 1 } }],
    };
    const revert = STAGE_DIFF_ACTIONS.find((action) => action.command === "intellijGit.diff.revertSelected")!;
    const lock = await holdRepository();
    const running = instance.runStageDiffAction(revert);
    await settle();
    state.doc.text = text(["x", "A", "y", "typed"]);
    lock.release();
    await lock.held;
    await running;
    expect(state.doc.text).toBe(text(["x", "A", "y", "typed"]));
    expect(state.warnings).toHaveLength(1);
  });

  it("Staged ↔ Local, Revert without anything changing meanwhile: the change gets the staged lines", async () => {
    const { GitFileContentProvider } = await import("../providers/GitFileContentProvider");
    const vscode = await import("vscode");
    const { STAGE_DIFF_ACTIONS } = await import("../providers/LineStatusMarkers");
    index.text = text(["x", "a", "y"]);
    state.doc.text = text(["x", "A", "y"]);
    const instance = await markers();
    const document = fakeDocument();
    const original = GitFileContentProvider.createUri("f.txt", "__index__", ROOT);
    state.activeTab = { input: new (vscode as any).TabInputTextDiff(original, document.uri) };
    state.activeEditor = {
      document: { uri: original, getText: () => index.text, offsetAt: () => 0 },
      selections: [{ isEmpty: true, active: { line: 1 }, start: { line: 1 }, end: { line: 1 } }],
    };
    const revert = STAGE_DIFF_ACTIONS.find((action) => action.command === "intellijGit.diff.revertSelected")!;
    await instance.runStageDiffAction(revert);
    expect(state.doc.text).toBe(text(["x", "a", "y"]));
  });
});

/**
 * The reference: IntelliJ's findBlock — the range with the same index lines (place and text) and
 * the same document lines, rolled back in the texts of the moment it runs; nothing without one.
 */
function expectedRollback(vcs: string[], doc: string[], picked: { v1: number; v2: number; vcs: string; cur: string }): string[] {
  const range = compareLineStatus(text(vcs), text(doc)).find((candidate) =>
    candidate.vcsLine1 === picked.v1 && candidate.vcsLine2 === picked.v2 &&
    vcs.slice(candidate.vcsLine1, candidate.vcsLine2).join("\n") === picked.vcs &&
    doc.slice(candidate.line1, candidate.line2).join("\n") === picked.cur);
  if (!range) return doc;
  return [...doc.slice(0, range.line1), ...vcs.slice(range.vcsLine1, range.vcsLine2), ...doc.slice(range.line2)];
}

function random(seed: number) {
  let value = seed >>> 0;
  const next = () => {
    value = (value + 0x6d2b79f5) >>> 0;
    let t = value;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n: number) => Math.floor(next() * n) };
}

describe("D21b #1: random edits while a Rollback waits (reference: findBlock in the texts of then)", () => {
  it("the document is the reference's after every rollback (60 seeds)", async () => {
    const counts = { rolledBack: 0, refused: 0, movedDown: 0 };
    for (let seed = 1; seed <= 60; seed++) {
      const rnd = random(seed);
      let token = 0;
      const fresh = () => `n${seed}x${token++}`;
      const vcs = Array.from({ length: 8 }, (_, i) => `l${i}`);
      const doc = [...vcs];
      // A few changes: modified, inserted or deleted lines.
      for (let k = 0; k < 3; k++) {
        const at = rnd.int(doc.length);
        const kind = rnd.int(3);
        if (kind === 0) doc[at] = fresh();
        else if (kind === 1) doc.splice(at, 0, fresh());
        else if (doc.length > 2) doc.splice(at, 1);
      }
      index.text = text(vcs);
      state.doc.text = text(doc);
      state.warnings = [];
      const ranges = compareLineStatus(index.text, state.doc.text);
      if (ranges.length === 0) continue;
      const nth = rnd.int(ranges.length);
      const range = ranges[nth];
      const picked = { v1: range.vcsLine1, v2: range.vcsLine2, vcs: vcs.slice(range.vcsLine1, range.vcsLine2).join("\n"), cur: doc.slice(range.line1, range.line2).join("\n") };
      const lock = await holdRepository();
      const rollback = clickRollback(nth);
      await new Promise((resolve) => setTimeout(resolve, 1));
      // Meanwhile: typing above / inside / below, or the index changes, or nothing.
      const nowDoc = state.doc.text.split("\n").slice(0, -1);
      const nowVcs = [...vcs];
      const what = rnd.int(5);
      if (what === 0) {
        nowDoc.splice(rnd.int(range.line1 + 1), 0, fresh());
        counts.movedDown++;
      } else if (what === 1 && range.line2 > range.line1) {
        nowDoc[range.line1 + rnd.int(range.line2 - range.line1)] = fresh();
      } else if (what === 2) {
        nowDoc.splice(range.line2 + rnd.int(nowDoc.length - range.line2 + 1), 0, fresh());
      } else if (what === 3) {
        nowVcs[rnd.int(nowVcs.length)] = fresh();
      }
      state.doc.text = text(nowDoc);
      index.text = text(nowVcs);
      lock.release();
      await lock.held;
      await rollback;
      const expected = expectedRollback(nowVcs, nowDoc, picked);
      expect({ seed, doc: state.doc.text }).toEqual({ seed, doc: text(expected) });
      if (expected === nowDoc) {
        expect({ seed, told: state.warnings.length }).toEqual({ seed, told: 1 });
        counts.refused++;
      } else {
        counts.rolledBack++;
      }
    }
    // Both outcomes occur (fixed seeds).
    expect(counts.rolledBack).toBeGreaterThan(15);
    expect(counts.refused).toBeGreaterThan(5);
    expect(counts.movedDown).toBeGreaterThan(5);
  });
});

describe("D23 #1 (I3): a Rollback of a saved document checks the file's bytes, then edits — the user may type during that check", () => {
  it("typed above during the check: the clicked change is rolled back where it is now; the document, modified now, is not saved", async () => {
    index.text = text(["a", "b", "c"]);
    state.doc = { text: text(["a", "B", "c"]), dirty: false, saved: 0 };
    const vscode: any = await import("vscode");
    let typed = false;
    let checking = false;
    // assertSavingKeepsBytes reads the file, then encodes the document's text to compare: the last
    // waits before the edit. The user types while the text is encoded (the check itself passes).
    vscode.workspace.fs = {
      readFile: async () => {
        checking = true;
        return Buffer.from(state.doc.text);
      },
    };
    vscode.workspace.decode = async (bytes: Uint8Array) => Buffer.from(bytes).toString("utf8");
    vscode.workspace.encode = async (value: string) => {
      const bytes = Buffer.from(value);
      if (checking && !typed) {
        typed = true;
        state.doc.text = "X\n" + state.doc.text;
        state.doc.dirty = true;
      }
      return bytes;
    };
    try {
      await clickRollback(0);
    } finally {
      delete vscode.workspace.fs;
      delete vscode.workspace.decode;
      delete vscode.workspace.encode;
    }
    expect(typed).toBe(true);
    expect(state.doc.text).toBe(text(["X", "a", "b", "c"]));
    expect(state.doc.saved, "the typing is not saved by the Rollback").toBe(0);
    expect(state.warnings).toEqual([]);
  });

  it("nothing typed during the check: rolled back and saved again (the control)", async () => {
    index.text = text(["a", "b", "c"]);
    state.doc = { text: text(["a", "B", "c"]), dirty: false, saved: 0 };
    const vscode: any = await import("vscode");
    vscode.workspace.fs = { readFile: async () => Buffer.from(state.doc.text) };
    try {
      await clickRollback(0);
    } finally {
      delete vscode.workspace.fs;
    }
    expect(state.doc.text).toBe(text(["a", "b", "c"]));
    expect(state.doc.saved).toBe(1);
  });
});
