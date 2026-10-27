import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileUri, openDocument, resetState, state, vscodeMock } from "./d22bVscode";

// D26, the Commit view (real Git):
// #1 The tracker state of a file whose editor closed is released (checkIfTrackerCanBeReleased) only
//    when, after the last wait, no editor shows the file again and its document shows the text the
//    release was worked out from — a closed tab's text is not the state of an editor opened since.
// #3 Files at the root named "constructor", "toString", "__proto__": their lines' changelists, a
//    partial commit of them and the staging area after it, like any other file's.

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
  testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-d26-view-")));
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

const tabOf = (file: string) => ({ input: new vscodeMock.TabInputText(fileUri(path.join(repo, file))) });

/** `files` changed (A on line 1, G on line 7) and open in editors; G of each moved to Other. */
async function setUp(files = ["f.txt"]) {
  for (const file of files) fs.writeFileSync(path.join(repo, file), HEAD);
  git("add", "-A");
  git("commit", "-qm", "init");
  const documents = new Map<string, ReturnType<typeof openDocument>>();
  for (const file of files) {
    fs.writeFileSync(path.join(repo, file), LOCAL);
    documents.set(file, openDocument(path.join(repo, file), "utf8"));
  }
  state.tabs = files.map(tabOf);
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
  const moveLines = async (line: number, target: string, file = files[0]) => {
    await provider.moveLinesToAnotherChangelist({ document: documents.get(file) }, new Set([line]));
    const dialog = [...posted].reverse().find((message) => message.type === "show-move-lines-dialog");
    await send({ type: "changelist-move-lines", filePath: file, ranges: dialog.ranges, changelistId: target });
  };
  for (const file of files) await moveLines(6, other, file);
  await send({ type: "fetch-status" });
  /** The changelist of each changed line, as the view shows them (the document's text, not recorded). */
  const owners = async (file = files[0]): Promise<Record<string, string>> => {
    const resolved = await provider._resolveFile(provider._getChangelistManager(), file, documents.get(file)!.getText(), undefined, undefined, false);
    const names = new Map(lists().map((list) => [list.id, list.name]));
    return Object.fromEntries(resolved.ranges.map((range: any, index: number) => [range.current.trim(), names.get(resolved.lists[index]) ?? resolved.lists[index]]));
  };
  /** The lines the tracker state records (what the next refresh starts from). */
  const recorded = (file = files[0]) => provider._getChangelistManager().rangeAssignments(file).map((range: any) => range.current.trim());
  /** The editor of `file` closes: VS Code's onDidChangeTabs (closed), with the text it had. */
  const closeTab = (file = files[0]) => {
    state.tabs = state.tabs.filter((tab: any) => tab.input.uri.fsPath !== path.join(repo, file));
    const guard = freezeSnapshot(provider._lockRoots());
    return provider._onEditorTabs([], [{ viewPath: file, text: documents.get(file)!.getText(), fsPath: path.join(repo, file) }], guard);
  };
  return { provider, service, posted, send, lists, other, changes, document: documents.get(files[0])!, documents, moveLines, owners, recorded, closeTab };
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

describe("D26 #1: a closed editor's state is released only while no editor shows the file and its text is the one resolved", () => {
  /** f.txt with every line in Changes (not partial) and a tracker state: what a closed tab releases. */
  async function notPartial() {
    const view = await setUp();
    await view.moveLines(6, view.changes);
    expect(await view.owners()).toEqual({ A: "Changes", G: "Changes" });
    expect(view.recorded().length).toBeGreaterThan(0);
    return view;
  }

  it("closed; while its release reads HEAD the file is opened again, X typed and moved to Other: not released, X stays in Other", async () => {
    const view = await notPartial();
    const hook = pauseFirstHeadRead(view.service, async () => {
      state.tabs = [tabOf("f.txt")];
      view.document.text = WITH_X;
      view.document.dirty = true;
      view.document.version++;
      await view.moveLines(2, view.other);
    });
    await view.closeTab();
    vi.restoreAllMocks();
    expect(hook.fired()).toBe(true);
    expect(view.recorded()).toContain("X");
    await view.send({ type: "fetch-status" });
    expect(await view.owners()).toEqual({ A: "Changes", X: "Other", G: "Changes" });
  });

  it("closed; opened again, X moved to Other and closed again while the first release read HEAD: the first release (of the text without X) does not drop X's record", async () => {
    const view = await notPartial();
    const hook = pauseFirstHeadRead(view.service, async () => {
      state.tabs = [tabOf("f.txt")];
      view.document.text = WITH_X;
      view.document.dirty = true;
      view.document.version++;
      await view.moveLines(2, view.other);
      // Closed again: no editor shows the file when the first release goes on (its document stays loaded).
      state.tabs = [];
    });
    await view.closeTab();
    vi.restoreAllMocks();
    expect(hook.fired()).toBe(true);
    expect(view.recorded()).toContain("X");
    state.tabs = [tabOf("f.txt")];
    await view.send({ type: "fetch-status" });
    expect((await view.owners()).X).toBe("Other");
  });

  it("closed and opened again (nothing typed) while its release read HEAD: not released — the open editor keeps its state", async () => {
    const view = await notPartial();
    const before = view.recorded();
    const hook = pauseFirstHeadRead(view.service, async () => {
      state.tabs = [tabOf("f.txt")];
    });
    await view.closeTab();
    vi.restoreAllMocks();
    expect(hook.fired()).toBe(true);
    expect(view.recorded()).toEqual(before);
  });

  it("closed, not opened again (the control): released", async () => {
    const view = await notPartial();
    await view.closeTab();
    expect(view.recorded()).toEqual([]);
  });

  it("closed while partial (the control): kept", async () => {
    const view = await setUp();
    await view.closeTab();
    expect(view.recorded().length).toBeGreaterThan(0);
    expect(await view.owners()).toEqual({ A: "Changes", G: "Other" });
  });
});

describe("D26 #3: files named constructor / toString / __proto__ in changelists mode", () => {
  const NAMES = ["constructor", "toString", "__proto__"];

  it("lines moved to Other, then a commit of Changes: each commits its Changes lines only, the staging area follows, Other keeps G", async () => {
    const view = await setUp(NAMES);
    for (const name of NAMES) expect(await view.owners(name)).toEqual({ A: "Changes", G: "Other" });
    // The webview's message (JSON: "__proto__" an own key, as the view sends it).
    const partial = JSON.parse(JSON.stringify(Object.fromEntries(NAMES.map((name) => [name, [view.changes]]))));
    expect(Object.keys(partial)).toEqual(NAMES);
    await view.send({ type: "commit", message: "Changes only", changes: NAMES, partial });
    expect(state.errors).toEqual([]);
    const committed = text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]);
    for (const name of NAMES) {
      expect(git("show", `HEAD:${name}`)).toBe(committed);
      expect(git("show", `:${name}`)).toBe(committed);
      expect(fs.readFileSync(path.join(repo, name), "utf8")).toBe(LOCAL);
    }
    await view.send({ type: "fetch-status" });
    for (const name of NAMES) expect(await view.owners(name)).toEqual({ G: "Other" });
  });

  it("a file named constructor not in the message's changelists is not taken for one that is (own entries only)", async () => {
    const view = await setUp(NAMES);
    // Only toString's changelists are given: constructor and __proto__ commit their own changelist's lines (Changes).
    const partial = JSON.parse(JSON.stringify({ toString: [view.other] }));
    await view.send({ type: "commit", message: "mixed", changes: NAMES, partial });
    expect(state.errors).toEqual([]);
    expect(git("show", "HEAD:toString")).toBe(text(["a", "b", "c", "d", "e", "f", "G", "h", "i"]));
    expect(git("show", "HEAD:constructor")).toBe(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
    expect(git("show", "HEAD:__proto__")).toBe(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
  });

  it("the tracker states of the three are kept by name (a store with no prototype)", async () => {
    const view = await setUp(NAMES);
    const manager = view.provider._getChangelistManager();
    expect([...manager.filesWithRanges()].sort()).toEqual([...NAMES].sort());
    expect(manager.rangeAssignments("hasOwnProperty")).toEqual([]);
    expect(manager.rangeAssignments("valueOf")).toEqual([]);
  });
});
