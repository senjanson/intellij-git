import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { compareLineStatus } from "../git/lineStatusRanges";
import { applyPatchToText, reverseUnifiedDiff } from "../git/ShelfManager";

// D22-A I3: Stage and Unstage of the editor's change markers write the index under the repository's
// lock (fileWrites), so they may wait (an Update, a stash pop, a Commit view operation) while the
// document and the index change. IntelliJ stages the block the action was invoked on in the tracker
// as it is (GitStageLineStatusTracker.stageChanges / unstageChanges on the current blocks, found as
// LineStatusTrackerBase.findBlock finds them): here the range is found again once the lock is held,
// and nothing is done when it is gone — never a patch made from the index of before. Same harness as
// D21b #1 (the Rollback). Only APIs the S22 baseline has too.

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
const head = { text: "" };
const blobId = (value: string) => require("crypto").createHash("sha1").update(value).digest("hex");
const service = {
  workspaceRoot: ROOT,
  getFileFromIndex: async () => index.text,
  getFileAtRevision: async () => head.text,
  staged: [] as string[],
  // D22 integration (with D22-B): the markers read the index and HEAD as blobs (their id and bytes)
  // and write the whole index entry (writeIndexContent with the blob id they read, byte for byte).
  getBlob: async (spec: string) => {
    const value = spec.startsWith("HEAD:") ? head.text : index.text;
    return { oid: blobId(value), bytes: Buffer.from(value) };
  },
  writeIndexContent: async (_path: string, bytes: Uint8Array, expected: string) => {
    if (expected !== blobId(index.text)) throw new Error("The staged version changed meanwhile");
    service.staged.push(`write:${Buffer.from(bytes).toString()}`);
    index.text = Buffer.from(bytes).toString();
  },
  // The index takes the patch (git apply --cached): its context must match the index now.
  stageHunk: async (patch: string) => {
    service.staged.push(patch);
    index.text = applyPatchToText(index.text, patch);
  },
  // git apply --cached --reverse
  unstageHunk: async (patch: string) => {
    service.staged.push(`unstage:${patch}`);
    index.text = applyPatchToText(index.text, reverseUnifiedDiff(patch));
  },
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


async function click(action: "_stage" | "_unstage", nth: number) {
  const instance = await markers();
  const document = fakeDocument();
  const ranges = compareLineStatus(index.text, state.doc.text);
  return instance[action]({ service, document, relative: "f.txt", vcsText: index.text, ranges, index: nth, originalUri: {} });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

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
  service.staged = [];
});

describe("D22-A I3: a Stage that waited for the repository stages the change as it is then", () => {
  it("a line typed above while Stage waits for Git Update: the clicked change (moved down) is staged", async () => {
    head.text = index.text = text(["a", "b", "c"]);
    state.doc.text = text(["a", "B", "c"]);
    const lock = await holdRepository();
    const stage = click("_stage", 0);
    await settle();
    state.doc.text = "X\n" + state.doc.text;
    lock.release();
    await lock.held;
    await stage;
    expect(index.text).toBe(text(["a", "B", "c"]));
    expect(state.warnings).toEqual([]);
  });

  it("the index was changed meanwhile (an Update restored another staged version): nothing is staged, the user is told", async () => {
    head.text = index.text = text(["a", "b", "c"]);
    state.doc.text = text(["a", "B", "c"]);
    const lock = await holdRepository();
    const stage = click("_stage", 0);
    await settle();
    index.text = text(["a", "b2", "c"]);
    lock.release();
    await lock.held;
    await stage;
    expect(service.staged).toEqual([]);
    expect(index.text).toBe(text(["a", "b2", "c"]));
    expect(state.warnings).toHaveLength(1);
  });

  it("the clicked change itself was edited meanwhile: nothing is staged", async () => {
    head.text = index.text = text(["a", "b", "c"]);
    state.doc.text = text(["a", "B", "c"]);
    const lock = await holdRepository();
    const stage = click("_stage", 0);
    await settle();
    state.doc.text = text(["a", "BB", "c"]);
    lock.release();
    await lock.held;
    await stage;
    expect(service.staged).toEqual([]);
    expect(state.warnings).toHaveLength(1);
  });
});

describe("D22-A I3: an Unstage that waited for the repository unstages the change as it is then", () => {
  it("the index was changed meanwhile: nothing is unstaged from the index of before", async () => {
    head.text = text(["a", "b", "c"]);
    index.text = text(["a", "S", "c"]);
    // The marker of the line changed again after staging it (S → SL): its Unstage puts b back.
    state.doc.text = text(["a", "SL", "c"]);
    const lock = await holdRepository();
    const unstage = click("_unstage", 0);
    await settle();
    index.text = text(["a", "T", "c"]);
    lock.release();
    await lock.held;
    await unstage;
    expect(service.staged).toEqual([]);
    expect(index.text).toBe(text(["a", "T", "c"]));
  });

  it("unchanged meanwhile: unstaged", async () => {
    head.text = text(["a", "b", "c"]);
    index.text = text(["a", "S", "c"]);
    state.doc.text = text(["a", "SL", "c"]);
    const lock = await holdRepository();
    const unstage = click("_unstage", 0);
    await settle();
    lock.release();
    await lock.held;
    await unstage;
    expect(index.text).toBe(text(["a", "b", "c"]));
  });
});
