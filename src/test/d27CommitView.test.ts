import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileUri, openDocument, resetState, state, vscodeMock } from "./d22bVscode";

// D27 #1, the Commit view (real Git): what is resolved of a text that is not the file's actual text
// (a closed tab's text, a snapshot) is never recorded as the file's tracker state. The release of a
// closed editor's state only decides with its resolve (it records nothing); the release itself is
// the only write, made after every check. The old release of a tab closed, then opened again,
// edited (X moved to Other), saved and closed again — its document released — leaves X in Other.

vi.mock("vscode", async () => (await import("./d22bVscode")).vscodeMock);

let testRoot: string;
let repo: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
const text = (lines: string[]) => lines.map((line) => `${line}\n`).join("");
const HEAD = text(["a", "b", "c", "d", "e", "f", "g", "h", "i"]);
const LOCAL = text(["A", "b", "c", "d", "e", "f", "G", "h", "i"]);
const WITH_X = text(["A", "b", "X", "c", "d", "e", "f", "G", "h", "i"]);

beforeAll(() => {
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
  });
});

beforeEach(() => {
  resetState();
  testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-d27-view-")));
  repo = path.join(testRoot, "repo");
  fs.mkdirSync(repo);
  git("init", "-q", "-b", "main");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(testRoot, { recursive: true, force: true });
});

const FILE = "f.txt";
const tabOf = () => ({ input: new vscodeMock.TabInputText(fileUri(path.join(repo, FILE))) });

/** f.txt changed (A on line 1, G on line 7), open in an editor; G moved to Other and back: every line in Changes, with a tracker state. */
async function setUp() {
  fs.writeFileSync(path.join(repo, FILE), HEAD);
  git("add", "-A");
  git("commit", "-qm", "init");
  fs.writeFileSync(path.join(repo, FILE), LOCAL);
  let document = openDocument(path.join(repo, FILE), "utf8");
  state.tabs = [tabOf()];
  const { GitService } = await import("../git/GitService");
  const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
  const { freezeSnapshot } = await import("../git/freeze");
  const service = new GitService(repo);
  const provider: any = new CommitPanelProvider({ fsPath: "/extension" } as any, service);
  const posted: any[] = [];
  provider._postMessage = (message: any) => posted.push(message);
  const send = (message: any) => provider._handleMessage(message);
  const lists = (): Array<{ id: string; name: string; files: string[]; isDefault?: boolean }> =>
    [...posted].reverse().find((message) => message.type === "changelists-loaded").changelists;
  await send({ type: "webview-ready" });
  await send({ type: "changelist-create", name: "Other" });
  const other = lists().find((list) => list.name === "Other")!.id;
  const changes = lists().find((list) => list.isDefault)!.id;
  const moveLines = async (line: number, target: string) => {
    await provider.moveLinesToAnotherChangelist({ document }, new Set([line]));
    const dialog = [...posted].reverse().find((message) => message.type === "show-move-lines-dialog");
    await send({ type: "changelist-move-lines", filePath: FILE, ranges: dialog.ranges, changelistId: target });
  };
  await moveLines(6, other);
  await moveLines(6, changes);
  await send({ type: "fetch-status" });
  const manager = () => provider._getChangelistManager();
  /** The changelist of each changed line of `of` (not recorded). */
  const owners = async (of: string): Promise<Record<string, string>> => {
    const resolved = await provider._resolveFile(manager(), FILE, of, undefined, undefined, false);
    const names = new Map(lists().map((list) => [list.id, list.name]));
    return Object.fromEntries(resolved.ranges.map((range: any, index: number) => [range.current.trim(), names.get(resolved.lists[index]) ?? resolved.lists[index]]));
  };
  /** The lines the tracker state records. */
  const recorded = () => manager().rangeAssignments(FILE).map((range: any) => range.current.trim());
  /** The editor closes: VS Code's onDidChangeTabs (closed), with its text and tracker state then (_tabFiles). */
  const closeTab = () => {
    const closed = provider._tabFiles([tabOf()]);
    state.tabs = [];
    return provider._onEditorTabs([], closed, freezeSnapshot(provider._lockRoots()));
  };
  /** Opened again: the tab, and its document (a new one when the old one was released). */
  const reopen = () => {
    state.tabs = [tabOf()];
    if (!state.documents.includes(document)) document = openDocument(path.join(repo, FILE), "utf8");
    return document;
  };
  const doc = () => document;
  return { provider, service, send, other, changes, moveLines, owners, recorded, closeTab, reopen, doc, manager };
}

/** The first read of HEAD's commit by `service` waits for `during`. */
function pauseFirstHeadRead(service: any, during: () => Promise<void>) {
  const original = service.git.bind(service);
  let paused: Promise<void> | undefined;
  vi.spyOn(service, "git").mockImplementation(async (args: any, ...rest: any[]) => {
    if (!paused && args[0] === "rev-parse" && args.includes("HEAD^{commit}")) {
      paused = during();
      await paused;
    }
    return original(args, ...rest);
  });
  return { fired: () => !!paused };
}

describe("D27 #1: a closed tab's release records nothing, and never drops lines moved after it", () => {
  /** While the release of the closed tab reads HEAD: opened again, X typed and moved to Other, saved, closed again (its document released). */
  async function reopenedEditedSavedClosed(view: Awaited<ReturnType<typeof setUp>>, secondClose: { promise?: Promise<void> }) {
    return pauseFirstHeadRead(view.service, async () => {
      const document = view.reopen();
      document.text = WITH_X;
      document.dirty = true;
      document.version++;
      await view.moveLines(2, view.other);
      await document.save();
      // Closed again: its own release waits for the first one (the view's queue).
      secondClose.promise = view.closeTab();
      // VS Code released the document (no editor shows it).
      state.documents = state.documents.filter((candidate) => candidate !== document);
    });
  }

  it("the first release (the text without X) records nothing: X's record is kept", async () => {
    const view = await setUp();
    const second: { promise?: Promise<void> } = {};
    const hook = await reopenedEditedSavedClosed(view, second);
    await view.closeTab();
    expect(hook.fired()).toBe(true);
    // Right after the first release, before the second one.
    expect(view.recorded()).toContain("X");
    await second.promise;
    vi.restoreAllMocks();
  });

  it("both releases done, then a refresh and the file opened again: X is in Other (not back in Changes)", async () => {
    const view = await setUp();
    const second: { promise?: Promise<void> } = {};
    const hook = await reopenedEditedSavedClosed(view, second);
    await view.closeTab();
    await second.promise;
    vi.restoreAllMocks();
    expect(hook.fired()).toBe(true);
    expect(view.recorded()).toContain("X");
    expect(await view.owners(WITH_X)).toEqual({ A: "Changes", X: "Other", G: "Changes" });
    await view.send({ type: "fetch-status" });
    expect(await view.owners(WITH_X)).toEqual({ A: "Changes", X: "Other", G: "Changes" });
    view.reopen();
    await view.send({ type: "fetch-status" });
    expect(await view.owners(view.doc().getText())).toEqual({ A: "Changes", X: "Other", G: "Changes" });
  });

  it("the control: closed, its document released, not opened again — released", async () => {
    const view = await setUp();
    const closing = view.closeTab();
    state.documents = [];
    await closing;
    expect(view.recorded()).toEqual([]);
  });

  it("the control: closed while partial (X in Other) — kept, and the refresh keeps it", async () => {
    const view = await setUp();
    const document = view.doc();
    document.text = WITH_X;
    document.dirty = true;
    document.version++;
    await view.moveLines(2, view.other);
    await document.save();
    const closing = view.closeTab();
    state.documents = [];
    await closing;
    expect(view.recorded()).toContain("X");
    await view.send({ type: "fetch-status" });
    expect(await view.owners(WITH_X)).toEqual({ A: "Changes", X: "Other", G: "Changes" });
  });
});

describe("D27 #1 (the rule): a snapshot is recorded only while it is the file's actual text", () => {
  /** X typed, moved to Other and saved; the editor closed and its document released (X in Other, on disk). */
  async function xInOtherClosed() {
    const view = await setUp();
    const document = view.doc();
    document.text = WITH_X;
    document.dirty = true;
    document.version++;
    await view.moveLines(2, view.other);
    await document.save();
    state.tabs = [];
    state.documents = [];
    return view;
  }

  it("no document open, the file on disk has X: a resolve of an older snapshot (without X) records nothing", async () => {
    const view = await xInOtherClosed();
    const before = view.recorded();
    const writes = vi.spyOn(view.manager(), "setRangeAssignments");
    const resolved = await view.provider._resolveFile(view.manager(), FILE, LOCAL);
    expect(resolved.text).toBe(LOCAL);
    expect(writes).not.toHaveBeenCalled();
    expect(view.recorded()).toEqual(before);
    expect(view.recorded()).toContain("X");
  });

  it("the file changed on disk while HEAD was read: the snapshot taken before (the file's text then) records nothing", async () => {
    const view = await xInOtherClosed();
    const writes = vi.spyOn(view.manager(), "setRangeAssignments");
    const hook = pauseFirstHeadRead(view.service, async () => {
      fs.writeFileSync(path.join(repo, FILE), text(["A", "b", "X", "Y", "c", "d", "e", "f", "G", "h", "i"]));
    });
    await view.provider._resolveFile(view.manager(), FILE, WITH_X, new Map());
    expect(hook.fired()).toBe(true);
    expect(writes).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("the file changed on disk while HEAD was read: its live text read before records nothing either", async () => {
    const view = await xInOtherClosed();
    const writes = vi.spyOn(view.manager(), "setRangeAssignments");
    const hook = pauseFirstHeadRead(view.service, async () => {
      fs.writeFileSync(path.join(repo, FILE), LOCAL);
    });
    const resolved = await view.provider._resolveFile(view.manager(), FILE, undefined, new Map());
    expect(hook.fired()).toBe(true);
    expect(resolved.text).toBe(WITH_X);
    expect(writes).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("the control: the snapshot is the file's text on disk — recorded as usual (X stays in Other)", async () => {
    const view = await xInOtherClosed();
    const writes = vi.spyOn(view.manager(), "setRangeAssignments");
    const resolved = await view.provider._resolveFile(view.manager(), FILE, WITH_X);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(resolved.stillCurrent()).toBe(true);
    expect(view.recorded()).toContain("X");
    expect(await view.owners(WITH_X)).toEqual({ A: "Changes", X: "Other", G: "Changes" });
  });
});
