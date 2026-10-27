import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { compareLineStatus, stageRange } from "../git/lineStatusRanges";

// D21b #3, #4, #8: partial changelists through the Commit view and real Git, against IntelliJ:
//  #3 HEAD changes (a commit from the terminal, pull, amend) — LineStatusTrackerBase.setBaseRevisionContent
//     → DocumentTracker.rangesChanged(Side.LEFT) / BulkRangeChangeHandler → PartialDocumentTrackerHandler
//     .onRangesChanged: the ranges a HEAD change goes through decide what is there now (consensus,
//     several changelists → the active one + "Part of the changes were moved to active changelist",
//     none → a new change: the active changelist);
//  #4 a file no editor tab shows loses its tracker once its ranges are in one changelist
//     (LineStatusTrackerManager.checkIfTrackerCanBeReleased / editorReleased): it is then simply in
//     its changelist, whatever happens to it; opened again, its ranges are its changelist's;
//  #8 a commit saves the documents first (AbstractCommitWorkflowHandler: saveAllDocuments) and
//     commits what is on disk, the partial files too.
// Only APIs the R21snap baseline has too.

const mocks = vi.hoisted(() => ({
  info: [] as string[],
  documents: [] as any[],
  tabs: [] as any[],
  saveAll: undefined as undefined | (() => Promise<boolean>),
  tabListeners: [] as Array<(event: any) => void>,
  documentListeners: [] as Array<(event: any) => void>,
  TabInputText: class { constructor(readonly uri: unknown) {} },
}));
vi.mock("vscode", () => ({
  window: {
    showInformationMessage: vi.fn(async (message: string) => { mocks.info.push(message); return undefined; }),
    showErrorMessage: vi.fn(),
    showWarningMessage: vi.fn(async () => undefined),
    activeTextEditor: undefined,
    tabGroups: {
      get all() { return [{ tabs: mocks.tabs }]; },
      onDidChangeTabs: (listener: (event: any) => void) => {
        mocks.tabListeners.push(listener);
        return { dispose() {} };
      },
    },
  },
  TabInputText: mocks.TabInputText,
  TabInputTextDiff: class { constructor(readonly original: unknown, readonly modified: unknown) {} },
  commands: { executeCommand: vi.fn(async () => undefined) },
  workspace: {
    getConfiguration: () => ({ get: (key: string, fallback?: unknown) => (key === "enableStagingArea" ? false : fallback) }),
    get textDocuments() { return mocks.documents; },
    saveAll: (...args: unknown[]) => (mocks.saveAll ? mocks.saveAll() : Promise.resolve(true)),
    onDidChangeTextDocument: (listener: (event: any) => void) => {
      mocks.documentListeners.push(listener);
      return { dispose() {} };
    },
  },
  env: { clipboard: { writeText: vi.fn(), readText: vi.fn() } },
  Uri: {
    file: (fsPath: string) => ({ scheme: "file", fsPath, path: fsPath, toString: () => fsPath }),
    from: (parts: any) => ({ ...parts, toString: () => `${parts.scheme}:${parts.path}?${parts.query}` }),
    joinPath: (...parts: Array<{ fsPath?: string } | string>) => ({
      fsPath: parts.map((part) => (typeof part === "string" ? part : (part.fsPath ?? ""))).join("/"),
    }),
  },
  ViewColumn: { Beside: -2 },
  ProgressLocation: { Notification: 15, Window: 10 },
}));

const DAMAGED = "Part of the changes were moved to active changelist";

let testRoot: string;
let repo: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
const write = (content: string) => fs.writeFileSync(path.join(repo, "f.txt"), content);
const read = () => fs.readFileSync(path.join(repo, "f.txt"), "utf8");
const text = (lines: string[]) => lines.map((line) => `${line}\n`).join("");
const fileUri = () => ({ scheme: "file", fsPath: path.join(repo, "f.txt"), toString: () => path.join(repo, "f.txt") });

beforeAll(() => {
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
  });
});

function init(head: string): void {
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "commit.gpgsign", "false");
  write(head);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
}

/** A commit from the terminal of `content` as f.txt, the working file left as it is. */
function terminalCommit(content: string): void {
  const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: repo, input: content, encoding: "utf8" }).trim();
  git(repo, "update-index", "--cacheinfo", `100644,${blob},f.txt`);
  git(repo, "commit", "-qm", "terminal");
}

beforeEach(() => {
  testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-d21b-partial-")));
  repo = path.join(testRoot, "repo");
  mocks.info = [];
  mocks.documents = [];
  mocks.tabs = [];
  mocks.saveAll = undefined;
  mocks.tabListeners = [];
  mocks.documentListeners = [];
});
afterEach(() => fs.rmSync(testRoot, { recursive: true, force: true }));

/** The file's document is loaded (its text is the file's): VS Code keeps it after its tab closes. */
function loadDocument(getText: () => string = read): void {
  mocks.documents = [{ uri: fileUri(), getText, isDirty: false }];
}

/** An editor tab shows the file (VS Code's onDidChangeTabs: opened). */
function openTab(): void {
  loadDocument();
  const opened = [{ input: new mocks.TabInputText(fileUri()) }];
  mocks.tabs = opened;
  for (const listener of mocks.tabListeners) listener({ opened, changed: [], closed: [] });
}

/** A keystroke in the file's editor (onDidChangeTextDocument). */
function typed(): void {
  for (const listener of mocks.documentListeners) listener({ document: { uri: fileUri() }, contentChanges: [{}] });
}

/** What the view does after the 300 ms it waits once the typing stops, and the tab events. */
async function viewSettled(view: any): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 450));
  await view.provider._gitOpChain;
}

/** The tab is closed (the document stays loaded, as in VS Code). */
function closeTab(): void {
  const closed = mocks.tabs;
  mocks.tabs = [];
  for (const listener of mocks.tabListeners) listener({ opened: [], changed: [], closed });
}

async function createView() {
  const { GitService } = await import("../git/GitService");
  const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
  const service = new GitService(repo);
  const provider: any = new CommitPanelProvider({ fsPath: "/extension" } as any, service);
  const posted: any[] = [];
  provider._postMessage = (message: any) => posted.push(message);
  const send = (message: any) => provider._handleMessage(message);
  const lists = (): Array<{ id: string; name: string; files: string[]; partial?: string[]; isDefault?: boolean }> =>
    [...posted].reverse().find((message) => message.type === "changelists-loaded").changelists;
  const idOf = (name: string) => lists().find((list) => list.name === name)!.id;
  const refresh = () => send({ type: "fetch-status" });
  const moveLines = async (lines: number[], changelistId: string) => {
    const editor = { document: { uri: { scheme: "file", fsPath: path.join(repo, "f.txt") }, getText: () => read() } };
    await provider.moveLinesToAnotherChangelist(editor, new Set(lines));
    const dialog = [...posted].reverse().find((message) => message.type === "show-move-lines-dialog");
    expect(dialog, "the Move Lines dialog").toBeDefined();
    posted.splice(posted.indexOf(dialog), 1);
    await send({ type: "changelist-move-lines", filePath: "f.txt", ranges: dialog.ranges, changelistId });
  };
  /** What a commit of the changelist would take of f.txt: undefined all of it, null nothing, else the content. */
  const commitOf = async (id: string): Promise<string | undefined | null> => {
    if (!lists().some((list) => list.id === id && (list.files.includes("f.txt") || (list.partial ?? []).includes("f.txt")))) return null;
    const result = await provider._changesToCommit(service, ["f.txt"], { "f.txt": [id] });
    // D22-B: the content is the bytes committed (HEAD's encoding); these files are UTF-8.
    if (result.partial?.["f.txt"] !== undefined) return Buffer.from(result.partial["f.txt"]).toString("utf8");
    return result.only?.includes("f.txt") ? undefined : null;
  };
  await send({ type: "webview-ready" });
  await send({ type: "changelist-create", name: "Other" });
  await send({ type: "changelist-create", name: "Third" });
  return { provider, service, posted, send, lists, idOf, refresh, moveLines, commitOf };
}

const HEAD = text(["a", "b", "c", "d", "e", "f", "g", "h", "i"]);
const ownerOf = (view: any) => view.lists().find((list: any) => list.files.includes("f.txt"))?.name;
const partialIn = (view: any) => view.lists().filter((list: any) => (list.partial ?? []).includes("f.txt")).map((list: any) => list.name);

describe("D21b #3: HEAD changes go through the tracker as IntelliJ's setBaseRevisionContent", () => {
  it("C1: part of a range committed from the terminal: the rest of the range keeps its changelist", async () => {
    init(HEAD);
    openTab();
    write(text(["a", "b", "C", "D", "e", "f", "g", "h", "I"]));
    const view = await createView();
    await view.refresh();
    await view.send({ type: "move-to-changelist", filePath: "f.txt", changelistId: view.idOf("Other") });
    await view.refresh();
    terminalCommit(text(["a", "b", "C", "d", "e", "f", "g", "h", "i"])); // c → C only
    await view.refresh();
    expect({ owner: ownerOf(view), partial: partialIn(view) }).toEqual({ owner: "Other", partial: [] });
    expect(await view.commitOf(view.idOf("Other"))).toBeUndefined();
    expect(mocks.info).not.toContain(DAMAGED);
  });

  it("a HEAD change between ranges of two changelists joins them: the active changelist, and the user is told", async () => {
    init(HEAD);
    openTab();
    write(text(["a", "B", "c", "D", "e", "f", "g", "h", "i"]));
    const view = await createView();
    await view.moveLines([1], view.idOf("Other")); // B → Other, D stays in Changes
    expect(partialIn(view)).toEqual(["Other"]);
    terminalCommit(text(["a", "b", "c2", "d", "e", "f", "g", "h", "i"])); // the line between them changes in HEAD
    await view.refresh();
    // One range (B, c, D against b, c2, d): Changes; Other has nothing of the file.
    expect(await view.commitOf("default")).toBeUndefined();
    expect(await view.commitOf(view.idOf("Other"))).toBeNull();
    expect(mocks.info).toContain(DAMAGED);
  });

  it("a HEAD change touching no range makes a new range: it goes to the active changelist", async () => {
    init(HEAD);
    openTab();
    write(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
    const view = await createView();
    await view.refresh();
    await view.send({ type: "move-to-changelist", filePath: "f.txt", changelistId: view.idOf("Other") });
    await view.refresh();
    terminalCommit(text(["a", "b", "c", "d", "e", "F2", "g", "h", "i"])); // the working file keeps f
    await view.refresh();
    expect(await view.commitOf(view.idOf("Other"))).toBe(text(["A", "b", "c", "d", "e", "F2", "g", "h", "i"]));
    expect(await view.commitOf("default")).toBe(text(["a", "b", "c", "d", "e", "f", "g", "h", "i"]));
  });

  it("a HEAD change next to a range (touching it) keeps that range's changelist for what is there now", async () => {
    init(HEAD);
    openTab();
    write(text(["a", "b", "C", "d", "e", "f", "g", "h", "I"]));
    const view = await createView();
    await view.moveLines([2], view.idOf("Other")); // C → Other, I stays in Changes
    terminalCommit(text(["a", "b", "c", "D2", "e", "f", "g", "h", "i"])); // the HEAD line right after C changes
    await view.refresh();
    // C, d against c, D2: one range, made of Other's range and the HEAD change: Other.
    expect(await view.commitOf(view.idOf("Other"))).toBe(text(["a", "b", "C", "d", "e", "f", "g", "h", "i"]));
    expect(await view.commitOf("default")).toBe(text(["a", "b", "c", "D2", "e", "f", "g", "h", "I"]));
    expect(mocks.info).not.toContain(DAMAGED);
  });

  it("two HEAD changes in one commit: the later one's place in the new HEAD is after the lines the earlier one inserted", async () => {
    init(HEAD);
    openTab();
    write(text(["A", "b", "c", "d", "e", "f", "G", "h", "i"]));
    const view = await createView();
    await view.moveLines([6], view.idOf("Other")); // G → Other, A stays in Changes
    // Four lines inserted after b (touching no range) and h → H2 (next to G), in one commit.
    terminalCommit(text(["a", "b", "x1", "x2", "x3", "x4", "c", "d", "e", "f", "g", "H2", "i"]));
    await view.refresh();
    // G, h against g, H2: Other's range and the HEAD change next to it — Other.
    expect(await view.commitOf(view.idOf("Other"))).toBe(text(["a", "b", "x1", "x2", "x3", "x4", "c", "d", "e", "f", "G", "h", "i"]));
    expect(mocks.info).not.toContain(DAMAGED);
  });
});

describe("D21b #4: a file without an editor tab and without partial state is not tracked (checkIfTrackerCanBeReleased)", () => {
  it("C2: closed (its document still loaded), changed outside the editor: the new range is in the file's changelist", async () => {
    init(HEAD);
    openTab();
    write(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
    const view = await createView();
    const watching = view.provider.watchDocuments();
    try {
      await view.refresh();
      await view.send({ type: "move-to-changelist", filePath: "f.txt", changelistId: view.idOf("Other") });
      await view.refresh();
      closeTab(); // editorReleased: released with the text it has now
      await viewSettled(view);
      write(text(["A", "b", "c", "d", "e", "f", "g", "h", "I"])); // a tool, the terminal, an agent
      await view.refresh();
      expect({ owner: ownerOf(view), partial: partialIn(view) }).toEqual({ owner: "Other", partial: [] });
      expect(await view.commitOf(view.idOf("Other"))).toBeUndefined();
      // Opened again: the tracker starts with the file's changelist for every range.
      openTab();
      await viewSettled(view);
      await view.refresh();
      expect({ owner: ownerOf(view), partial: partialIn(view) }).toEqual({ owner: "Other", partial: [] });
    } finally {
      watching.dispose();
    }
  });

  it("N1 (review C7): a change typed, then the tab closed before the view's 300 ms: the change is a new range of the active changelist", async () => {
    init(HEAD);
    openTab();
    write(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
    const view = await createView();
    const watching = view.provider.watchDocuments();
    try {
      await view.refresh();
      await view.send({ type: "move-to-changelist", filePath: "f.txt", changelistId: view.idOf("Other") });
      await view.refresh(); // A: Other's (the file's)
      write(text(["A", "b", "c", "d", "e", "f", "g", "h", "I"]));
      typed();
      closeTab(); // ⌘W at once
      await viewSettled(view);
      await view.refresh();
      expect({ owner: ownerOf(view), partial: partialIn(view) }).toEqual({ owner: "Other", partial: ["Changes"] });
      expect(await view.commitOf("default")).toBe(text(["a", "b", "c", "d", "e", "f", "g", "h", "I"]));
    } finally {
      watching.dispose();
    }
  });

  it("N1: the text a file has when its tab closes is what is resolved — not what a tool writes right after, while the view is busy", async () => {
    init(HEAD);
    openTab();
    write(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
    const view = await createView();
    const watching = view.provider.watchDocuments();
    try {
      await view.refresh();
      await view.send({ type: "move-to-changelist", filePath: "f.txt", changelistId: view.idOf("Other") });
      await view.refresh(); // A: Other's, not partial
      // The view's queue is busy; the tab closes, then a tool writes the file before the view's turn.
      const busy = view.provider._enqueueGitOp(() => new Promise((resolve) => setTimeout(resolve, 300)));
      closeTab();
      write(text(["A", "b", "c", "d", "e", "f", "g", "h", "I"]));
      await busy;
      await viewSettled(view);
      await view.refresh();
      // Released when its editor closed (not partial then): the outside change is the file's, Other's.
      expect({ owner: ownerOf(view), partial: partialIn(view) }).toEqual({ owner: "Other", partial: [] });
    } finally {
      watching.dispose();
    }
  });

  it("N1: a closed file without partial state is resolved with its text before it is released (a refresh, no tab event)", async () => {
    init(HEAD);
    openTab();
    write(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
    const view = await createView();
    await view.refresh();
    await view.send({ type: "move-to-changelist", filePath: "f.txt", changelistId: view.idOf("Other") });
    await view.refresh();
    write(text(["A", "b", "c", "d", "e", "f", "g", "h", "I"])); // typed, not resolved yet
    mocks.tabs = []; // the tab went without an event reaching the view
    await view.refresh();
    expect({ owner: ownerOf(view), partial: partialIn(view) }).toEqual({ owner: "Other", partial: ["Changes"] });
  });

  it("N2 (review C8): a file of Other opened and edited before any refresh: the edit is a new range of the active changelist", async () => {
    init(HEAD);
    write(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
    const view = await createView();
    const watching = view.provider.watchDocuments();
    try {
      await view.refresh();
      await view.send({ type: "move-to-changelist", filePath: "f.txt", changelistId: view.idOf("Other") });
      await view.refresh(); // closed: no tracker state
      openTab(); // editorCreated: the tracker starts with the text it is opened with
      write(text(["A", "b", "c", "d", "e", "f", "g", "h", "I"])); // typed at once
      typed();
      await viewSettled(view);
      expect({ owner: ownerOf(view), partial: partialIn(view) }).toEqual({ owner: "Other", partial: ["Changes"] });
    } finally {
      watching.dispose();
    }
  });

  it("N3 (review E4): a HEAD blob that cannot be read once is not taken for an empty file, nor kept", async () => {
    init(HEAD);
    openTab();
    write(text(["a", "b", "c", "d", "e", "f", "g", "h", "I"]));
    const view = await createView();
    const other = view.idOf("Other");
    await view.moveLines([8], other); // I → Other: the file moves to Other
    fs.writeFileSync(path.join(repo, "x.txt"), "x\n");
    execFileSync("git", ["add", "x.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "x"], { cwd: repo }); // a new HEAD commit: f.txt's blob is read again
    write(text(["A", "b", "c", "d", "e", "f", "g", "h", "I"])); // a new change elsewhere
    const { GitService } = await import("../git/GitService");
    const prototype = GitService.prototype as any;
    const runGit = prototype._runGit;
    const runGitBuffer = prototype._runGitBuffer;
    let failed = false;
    // D22-B: the blob is read as bytes (gitBuffer) to be decoded with the file's encoding.
    const failOnce = (run: (...args: unknown[]) => Promise<unknown>) => function (this: unknown, args: string[], ...rest: unknown[]) {
      if (!failed && args[0] === "cat-file") {
        failed = true;
        return Promise.reject(new Error("fatal: transient"));
      }
      return run.call(this, args, ...rest);
    };
    prototype._runGit = failOnce(runGit);
    prototype._runGitBuffer = failOnce(runGitBuffer);
    try {
      await view.refresh();
    } finally {
      prototype._runGit = runGit;
      prototype._runGitBuffer = runGitBuffer;
    }
    expect(failed).toBe(true);
    await view.refresh(); // Git works again
    // A (new, active) and I (Other): committing Other takes I only.
    expect(await view.commitOf(other)).toBe(text(["a", "b", "c", "d", "e", "f", "g", "h", "I"]));
    expect(await view.commitOf("default")).toBe(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
  });

  it("closed with ranges in two changelists: the tracker stays, an outside change is taken as an edit", async () => {
    init(HEAD);
    openTab();
    write(text(["a", "B", "c", "D", "e", "f", "g", "h", "i"]));
    const view = await createView();
    await view.moveLines([1], view.idOf("Other"));
    closeTab();
    await view.refresh();
    expect(partialIn(view)).toEqual(["Other"]);
    write(text(["a", "B", "C", "D", "e", "f", "g", "h", "i"])); // joins B (Other) and D (Changes)
    await view.refresh();
    expect(await view.commitOf("default")).toBeUndefined();
    expect(mocks.info).toContain(DAMAGED);
    // Now in one changelist and closed: released at once (no tracker state is left).
    expect(view.provider._getChangelistManager().rangeAssignments("f.txt")).toEqual([]);
    // A further outside change, with Third active: the file's (Changes), not Third's.
    await view.send({ type: "set-default-changelist", id: view.idOf("Third") });
    write(text(["a", "B", "C", "D", "e", "f", "g", "h", "I"]));
    const result = await view.provider._changesToCommit(view.service, ["f.txt"], { "f.txt": ["default"] });
    expect({ only: result.only, partial: result.partial }).toEqual({ only: ["f.txt"], partial: undefined });
  });

  it("closing the tab releases a non-partial file at once, without a refresh of the view (editorReleased)", async () => {
    init(HEAD);
    openTab();
    write(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
    const view = await createView();
    const watching = view.provider.watchDocuments();
    try {
      await view.refresh();
      expect(view.provider._getChangelistManager().rangeAssignments("f.txt").length).toBeGreaterThan(0);
      closeTab();
      await new Promise((resolve) => setTimeout(resolve, 400));
      await view.provider._gitOpChain;
      expect(view.provider._getChangelistManager().rangeAssignments("f.txt")).toEqual([]);
    } finally {
      watching.dispose();
    }
  });
});

describe("D21b #8: a commit takes the saved files (saveAllDocuments, then the content on disk)", () => {
  it("C3: a partial file's unsaved editor text that could not be saved is not committed", async () => {
    init(HEAD);
    write(text(["A", "b", "c", "d", "e", "f", "g", "h", "I"]));
    let docText = read();
    loadDocument(() => docText);
    mocks.tabs = [{ input: new mocks.TabInputText(fileUri()) }];
    const view = await createView();
    await view.moveLines([8], view.idOf("Other"));
    expect(partialIn(view)).toEqual(["Other"]);
    docText = text(["AX", "b", "c", "d", "e", "f", "g", "h", "I"]); // typed, not saved
    mocks.saveAll = async () => false;
    const result = await view.provider._changesToCommit(view.service, ["f.txt"], { "f.txt": ["default"] });
    expect(Buffer.from(result.partial!["f.txt"]).toString("utf8")).toBe(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
  });

  it("the documents are saved before the commit: the saved text of the changelist is committed", async () => {
    init(HEAD);
    write(text(["A", "b", "c", "d", "e", "f", "g", "h", "I"]));
    let docText = read();
    loadDocument(() => docText);
    mocks.tabs = [{ input: new mocks.TabInputText(fileUri()) }];
    const view = await createView();
    await view.moveLines([8], view.idOf("Other"));
    docText = text(["AX", "b", "c", "d", "e", "f", "g", "h", "I"]);
    let saves = 0;
    mocks.saveAll = async () => {
      saves++;
      write(docText);
      return true;
    };
    await view.send({ type: "commit", message: "changes", amend: false, changes: ["f.txt"], partial: { "f.txt": ["default"] } });
    expect(saves).toBeGreaterThan(0);
    expect(git(repo, "show", "HEAD:f.txt")).toBe(text(["AX", "b", "c", "d", "e", "f", "g", "h", "i"]));
    expect(read()).toBe(text(["AX", "b", "c", "d", "e", "f", "g", "h", "I"]));
  });
});

/**
 * IntelliJ's tracker of the file for one event at a time, with the editor tab and HEAD:
 * - an edit of the document (or of the file while closed with a tracker: the document reloads)
 *   touches the blocks whose document lines meet or border it (RangeChangeHandler);
 * - a HEAD change (setBaseRevisionContent) touches the blocks whose HEAD lines meet or border its
 *   changes, transitively (BulkRangeChangeHandler); blocks it does not touch shift;
 * - what is made of touched blocks gets their changelist (consensus), the active one when none or
 *   several (several: notified);
 * - a closed file whose blocks are in one changelist loses its tracker (it is then that changelist's
 *   file), opened again it gets one with every block in the file's changelist.
 * A range of the new diff that touches several sources is one range here (a diff cannot keep two
 * neighbouring blocks apart): with different changelists it goes to the active one, notified.
 */
class Model {
  doc: string[];
  head: string[];
  open = true;
  tracked = false;
  owner = "default";
  blocks: Array<{ v1: number; v2: number; l1: number; l2: number; list: string }> = [];
  constructor(head: string[], public active: string) {
    this.head = [...head];
    this.doc = [...head];
  }
  private ranges() {
    return compareLineStatus(text(this.head), text(this.doc));
  }
  /** The tracker is created (an editor opens the file, or it is first refreshed open). */
  track(): void {
    if (this.tracked) return;
    this.tracked = true;
    this.blocks = this.ranges().map((range) => ({ v1: range.vcsLine1, v2: range.vcsLine2, l1: range.line1, l2: range.line2, list: this.owner }));
  }
  private decide(lists: string[]): { list: string; damaged: boolean } {
    const distinct = [...new Set(lists)];
    if (distinct.length === 0) return { list: this.active, damaged: false };
    if (distinct.length === 1) return { list: distinct[0], damaged: false };
    return { list: this.active, damaged: true };
  }
  /** Document lines [s, s + b) replaced by `lines`. */
  edit(s: number, b: number, lines: string[]): boolean {
    if (!this.tracked) {
      // An unchanged file that changes goes to the active changelist (the ChangeListManager's new change).
      if (this.ranges().length === 0) this.owner = this.active;
      this.doc.splice(s, b, ...lines);
      return false;
    }
    const touched = this.blocks.filter((block) => !(block.l2 < s) && !(block.l1 > s + b));
    const decided = this.decide(touched.map((block) => block.list));
    const kept = this.blocks.filter((block) => !touched.includes(block));
    this.doc.splice(s, b, ...lines);
    this.blocks = this.ranges().map((range) => {
      const same = kept.find((block) => block.v1 === range.vcsLine1 && block.v2 === range.vcsLine2);
      return { v1: range.vcsLine1, v2: range.vcsLine2, l1: range.line1, l2: range.line2, list: same ? same.list : decided.list };
    });
    this.settle();
    return decided.damaged;
  }
  /** HEAD becomes `head` (the document stays). */
  headChange(head: string[]): boolean {
    const changes = compareLineStatus(text(this.head), text(head));
    if (!this.tracked && this.ranges().length === 0) this.owner = this.active;
    this.head = [...head];
    if (!this.tracked) return false;
    // Groups of blocks and changes meeting or bordering each other (old HEAD lines), in order.
    type Item = { v1: number; v2: number; block?: Model["blocks"][number]; delta?: number };
    const items: Item[] = [
      ...this.blocks.map((block): Item => ({ v1: block.v1, v2: block.v2, block })),
      ...changes.map((change): Item => ({ v1: change.vcsLine1, v2: change.vcsLine2, delta: (change.line2 - change.line1) - (change.vcsLine2 - change.vcsLine1) })),
    ].sort((a, b) => a.v1 - b.v1 || (a.block ? -1 : 1));
    const regions: Array<{ n1: number; n2: number; lists: string[] }> = [];
    const shifted: Array<{ l1: number; l2: number; v1: number; v2: number; list: string }> = [];
    let shift = 0;
    let damaged = false;
    for (let at = 0; at < items.length;) {
      const group = [items[at]];
      let end = items[at].v2;
      at++;
      while (at < items.length && items[at].v1 <= end) {
        end = Math.max(end, items[at].v2);
        group.push(items[at]);
        at++;
      }
      const start = group[0].v1;
      const delta = group.reduce((sum, item) => sum + (item.delta ?? 0), 0);
      const blocks = group.filter((item) => item.block).map((item) => item.block!);
      if (group.some((item) => item.delta !== undefined)) {
        const lists = [...new Set(blocks.map((block) => block.list))];
        if (lists.length > 1) damaged = true;
        regions.push({ n1: start + shift, n2: end + shift + delta, lists });
      } else {
        for (const block of blocks) shifted.push({ ...block, v1: block.v1 + shift, v2: block.v2 + shift });
      }
      shift += delta;
    }
    this.blocks = this.ranges().map((range) => {
      const same = shifted.find((block) => block.l1 === range.line1 && block.l2 === range.line2 && block.v1 === range.vcsLine1 && block.v2 === range.vcsLine2);
      if (same) return { v1: range.vcsLine1, v2: range.vcsLine2, l1: range.line1, l2: range.line2, list: same.list };
      const meets = (a1: number, a2: number) => range.vcsLine1 <= a2 && a1 <= range.vcsLine2;
      const lists = [
        ...regions.filter((region) => meets(region.n1, region.n2)).flatMap((region) => (region.lists.length > 0 ? region.lists : [])),
        ...shifted.filter((block) => meets(block.v1, block.v2)).map((block) => block.list),
      ];
      const decided = this.decide(lists);
      if (decided.damaged) damaged = true;
      return { v1: range.vcsLine1, v2: range.vcsLine2, l1: range.line1, l2: range.line2, list: decided.list };
    });
    this.settle();
    return damaged;
  }
  /** ChangeListWorker: a tracked file whose blocks are all in one other changelist moves there. */
  private settle(): void {
    const lists = [...new Set(this.blocks.map((block) => block.list))];
    if (this.tracked && lists.length === 1) this.owner = lists[0];
  }
  close(): void {
    this.open = false;
  }
  reopen(): void {
    this.open = true;
    this.track();
  }
  /** After a refresh: an open file is tracked; a closed one without partial state is released. */
  refreshed(): void {
    if (this.open) this.track();
    this.settle();
    if (this.tracked && !this.open && new Set(this.blocks.map((block) => block.list)).size <= 1) {
      this.tracked = false;
      this.blocks = [];
    }
  }
  moveBlock(index: number, list: string): void {
    this.blocks[index].list = list;
    this.settle();
  }
  moveFile(list: string): void {
    this.owner = list;
    for (const block of this.blocks) block.list = list;
  }
  commitOf(list: string): string | undefined | null {
    const ranges = this.ranges();
    if (ranges.length === 0) return null;
    if (!this.tracked) return this.owner === list ? undefined : null;
    const mine = this.blocks.map((block) => block.list === list);
    if (mine.every(Boolean)) return undefined;
    if (!mine.some(Boolean)) return null;
    let content = text(this.head);
    const picked = ranges.filter((_, index) => mine[index]);
    for (const range of picked.sort((a, b) => b.vcsLine1 - a.vcsLine1)) content = stageRange(content, text(this.doc), range);
    return content;
  }
}

function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n: number) => Math.floor(next() * n) };
}

describe("D21b #3/#4: random sequences with HEAD changes, closed tabs and outside changes (reference model)", () => {
  it("after every event (one refresh each) every changelist commits the model's ranges; joining changelists is reported", async () => {
    const violations: string[] = [];
    const counts = { edits: 0, outside: 0, headCommits: 0, headOnly: 0, closes: 0, reopens: 0, released: 0, damaged: 0, moves: 0, checks: 0 };
    for (let seed = 1; seed <= 30; seed++) {
      fs.rmSync(repo, { recursive: true, force: true });
      const rnd = random(7000 + seed);
      const head = Array.from({ length: 14 }, (_, index) => `L${index}`);
      init(text(head));
      openTab();
      const view = await createView();
      const ids = ["default", view.idOf("Other"), view.idOf("Third")];
      const model = new Model(head, "default");
      let fresh = 0;
      const token = () => `N${seed}x${fresh++}`;
      for (let step = 0; step < 16; step++) {
        const context = `seed ${seed} step ${step}`;
        const roll = rnd.next();
        let damaged = false;
        const wasTracked = model.tracked;
        if (roll < 0.14 && model.open && model.blocks.length > 0) {
          const at = rnd.int(model.blocks.length);
          // Another changelist than the range's: the file becomes partial.
          const others = ids.filter((id) => id !== model.blocks[at].list);
          const target = others[rnd.int(others.length)];
          await view.moveLines([model.blocks[at].l1], target);
          model.moveBlock(at, target);
          counts.moves++;
        } else if (roll < 0.17 && model.doc.join() !== model.head.join()) {
          const target = ids[rnd.int(ids.length)];
          await view.send({ type: "move-to-changelist", filePath: "f.txt", changelistId: target });
          model.moveFile(target);
          counts.moves++;
        } else if (roll < 0.2) {
          const active = ids[rnd.int(ids.length)];
          await view.send({ type: "set-default-changelist", id: active });
          model.active = active;
          continue;
        } else if (roll < 0.34) {
          // A HEAD change: some of the ranges committed from the terminal, or a change of HEAD only.
          const ranges = compareLineStatus(text(model.head), text(model.doc));
          let next: string[];
          const kind = rnd.next();
          if (ranges.length > 1 && kind < 0.3) {
            // The HEAD lines between two ranges change (someone else's commit, pulled).
            const at = rnd.int(ranges.length - 1);
            next = [...model.head];
            const from = ranges[at].vcsLine2;
            const to = Math.max(from + 1, ranges[at + 1].vcsLine1);
            next.splice(from, to - from, ...Array.from({ length: to - from }, token));
            counts.headOnly++;
          } else if (ranges.length > 0 && kind < 0.7) {
            let content = text(model.head);
            const picked = ranges.filter(() => rnd.next() < 0.5);
            for (const range of picked.sort((a, b) => b.vcsLine1 - a.vcsLine1)) content = stageRange(content, text(model.doc), range);
            next = content.split("\n").slice(0, -1);
            counts.headCommits++;
          } else {
            next = [...model.head];
            const at = rnd.int(next.length + 1);
            if (at < next.length && rnd.next() < 0.6) next[at] = token();
            else next.splice(at, 0, token());
            counts.headOnly++;
          }
          if (next.join("\n") === model.head.join("\n")) continue;
          terminalCommit(text(next));
          damaged = model.headChange(next);
        } else if (roll < 0.42 && model.open) {
          closeTab();
          model.close();
          counts.closes++;
        } else if (roll < 0.5 && !model.open) {
          openTab();
          model.reopen();
          counts.reopens++;
        } else {
          // An edit: in the editor when open, from outside when closed.
          const blocks = model.blocks;
          let s: number;
          let b: number;
          let lines: string[];
          const kind = rnd.next();
          if (kind < 0.2 && blocks.length > 1) {
            // The lines between two ranges: joins them.
            const at = rnd.int(blocks.length - 1);
            s = blocks[at].l2;
            b = blocks[at + 1].l1 - s;
            lines = Array.from({ length: Math.max(1, b) }, token);
          } else if (kind < 0.5 && blocks.length > 0) {
            const block = blocks[rnd.int(blocks.length)];
            s = rnd.next() < 0.5 ? Math.max(0, block.l1 - 1) : Math.min(model.doc.length, block.l2);
            b = s < model.doc.length && rnd.next() < 0.7 ? 1 : 0;
            lines = Array.from({ length: b === 0 ? 1 : rnd.int(3) }, token);
          } else if (kind < 0.65 && blocks.length > 0) {
            const block = blocks[rnd.int(blocks.length)];
            s = block.l1;
            b = block.l2 - block.l1;
            lines = model.head.slice(block.v1, block.v2);
          } else {
            s = rnd.int(model.doc.length + 1);
            b = s < model.doc.length ? rnd.int(Math.min(2, model.doc.length - s) + 1) : 0;
            lines = Array.from({ length: rnd.int(3) }, token);
          }
          if (b === 0 && lines.length === 0) continue;
          damaged = model.edit(s, b, lines);
          write(text(model.doc));
          if (model.open) counts.edits++;
          else counts.outside++;
        }
        const before = mocks.info.filter((message) => message === DAMAGED).length;
        await view.refresh();
        model.refreshed();
        if (wasTracked && !model.tracked) counts.released++;
        if (damaged) counts.damaged++;
        const notified = mocks.info.filter((message) => message === DAMAGED).length > before;
        if (notified !== damaged) violations.push(`${context}: changelists joined: ${damaged}, notified: ${notified}`);
        if (read() !== text(model.doc)) throw new Error(`${context}: the file is not the model's`);
        for (const id of ids) {
          const expected = model.commitOf(id);
          const actual = await view.commitOf(id);
          counts.checks++;
          if (actual !== expected) {
            violations.push(`${context}: ${id} commits ${JSON.stringify(actual)}, the model ${JSON.stringify(expected)} ` +
              `(tracked ${model.tracked}, open ${model.open}, owner ${model.owner}, HEAD ${JSON.stringify(model.head.join(","))}, ` +
              `blocks ${JSON.stringify(model.blocks.map((block) => [block.v1, block.v2, block.list]))})`);
            break;
          }
        }
        if (violations.length > 0 && violations.at(-1)!.startsWith(`seed ${seed} `)) break;
      }
      mocks.info = [];
    }
    console.log("D21b reference model counts: " + JSON.stringify(counts));
    expect(violations).toEqual([]);
    expect(counts.headCommits).toBeGreaterThan(10);
    expect(counts.headOnly).toBeGreaterThan(10);
    expect(counts.closes).toBeGreaterThan(5);
    expect(counts.reopens).toBeGreaterThan(5);
    expect(counts.outside).toBeGreaterThan(5);
    expect(counts.released).toBeGreaterThan(3);
    expect(counts.damaged).toBeGreaterThan(1);
  }, 600_000);
});
