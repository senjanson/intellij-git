import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openDocument, resetState, state, vscodeMock } from "./d22bVscode";

// D25, the Commit view (real Git):
// #2 A resolve worked out again (its tracker state changed while it waited) reads the file's live
//    text again — never the text an earlier attempt read; a snapshot of the file (the file as saved,
//    for a commit) is used but not recorded over the tracker's state of the document's other text.
// #3 "Update Staging Area" clicked later than the commit updates the staging area only while it is
//    what the commit left: a file staged again since, or another HEAD, is not reset.

vi.mock("vscode", async () => (await import("./d22bVscode")).vscodeMock);

let testRoot: string;
let repo: string;
const FILE = () => path.join(repo, "f.txt");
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
  testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-d25-view-")));
  repo = path.join(testRoot, "repo");
  fs.mkdirSync(repo);
  git("init", "-q", "-b", "main");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
});

let restoreWarning = () => undefined as void;
afterEach(() => {
  restoreWarning();
  restoreWarning = () => undefined;
  vi.restoreAllMocks();
  fs.rmSync(testRoot, { recursive: true, force: true });
});

/** f.txt open in an editor: A (line 1) in Changes, G (line 7) in Other (the harness of d24CommitView). */
async function setUp() {
  fs.writeFileSync(FILE(), HEAD);
  git("add", "-A");
  git("commit", "-qm", "init");
  fs.writeFileSync(FILE(), LOCAL);
  const document = openDocument(FILE(), "utf8");
  const { GitService } = await import("../git/GitService");
  const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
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
    await send({ type: "changelist-move-lines", filePath: "f.txt", ranges: dialog.ranges, changelistId: target });
  };
  await moveLines(6, other);
  await send({ type: "fetch-status" });
  /** The changelist of each changed line, as the view shows them (the document's text, not recorded). */
  const owners = async (): Promise<Record<string, string>> => {
    const resolved = await provider._resolveFile(provider._getChangelistManager(), "f.txt", document.getText(), undefined, undefined, false);
    const names = new Map(lists().map((list) => [list.id, list.name]));
    return Object.fromEntries(resolved.ranges.map((range: any, index: number) => [range.current.trim(), names.get(resolved.lists[index]) ?? resolved.lists[index]]));
  };
  /** The lines the tracker state records (what the next refresh starts from). */
  const recorded = () => provider._getChangelistManager().rangeAssignments("f.txt").map((range: any) => range.current.trim());
  return { provider, service, posted, send, lists, other, changes, document, moveLines, owners, recorded };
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

describe("D25 #2: a resolve worked out again reads the live text again; a snapshot is not recorded", () => {
  it("Move Lines (editor): X typed and moved to Other while it read HEAD — X stays in Other", async () => {
    const view = await setUp();
    expect(await view.owners()).toEqual({ A: "Changes", G: "Other" });
    const hook = pauseFirstHeadRead(view.service, async () => {
      // While Move Lines (opened for A) reads HEAD: X typed on line 3 (not saved) and moved to Other.
      view.document.text = WITH_X;
      view.document.dirty = true;
      view.document.version++;
      await view.moveLines(2, view.other);
    });
    await view.provider.moveLinesToAnotherChangelist({ document: view.document }, new Set([0]));
    vi.restoreAllMocks();
    expect(hook.fired()).toBe(true);
    // Recorded: made of the text with X (the live text read again), X's record kept.
    expect(view.recorded()).toContain("X");
    await view.send({ type: "fetch-status" });
    expect(await view.owners()).toEqual({ A: "Changes", X: "Other", G: "Other" });
  });

  it("an editor's initial text (tab opened) resolved while Move Lines recorded a state: not recorded over that state", async () => {
    const view = await setUp();
    const manager = view.provider._getChangelistManager();
    manager.setRangeAssignments("f.txt", []);
    const opened = view.document.getText();
    const hook = pauseFirstHeadRead(view.service, async () => {
      view.document.text = WITH_X;
      view.document.dirty = true;
      view.document.version++;
      await view.moveLines(2, view.other);
    });
    await view.provider._resolveSafely(manager, "f.txt", { initial: opened });
    vi.restoreAllMocks();
    expect(hook.fired()).toBe(true);
    expect(view.recorded()).toContain("X");
    await view.send({ type: "fetch-status" });
    expect((await view.owners()).X).toBe("Other");
  });

  it("Move Lines (editor), nothing changed meanwhile (the control): the dialog is offered for the line", async () => {
    const view = await setUp();
    await view.provider.moveLinesToAnotherChangelist({ document: view.document }, new Set([0]));
    const dialog = [...view.posted].reverse().find((message) => message.type === "show-move-lines-dialog");
    expect(dialog?.ranges).toHaveLength(1);
    expect(await view.owners()).toEqual({ A: "Changes", G: "Other" });
  });

  it("a commit with the document not saved (its save failed): the file as saved is committed, the document's records stay", async () => {
    const view = await setUp();
    // X typed (not saved) and moved to Other; the save before the commit fails.
    view.document.text = WITH_X;
    view.document.dirty = true;
    view.document.version++;
    await view.moveLines(2, view.other);
    expect(await view.owners()).toEqual({ A: "Changes", X: "Other", G: "Other" });
    view.document.save = async () => false;
    const before = view.recorded();
    expect(before).toContain("X");
    await view.send({ type: "commit", message: "Changes only", changes: ["f.txt"], partial: { "f.txt": [view.changes] } });
    expect(git("show", "HEAD:f.txt")).toBe(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
    // The commit's resolve (of the file as saved, without X) did not replace the tracker's state:
    // X is Other's still.
    await view.send({ type: "fetch-status" });
    expect(await view.owners()).toEqual({ X: "Other", G: "Other" });
  });

  it("a commit with the document saved (the control): committed, the state follows the commit", async () => {
    const view = await setUp();
    await view.send({ type: "commit", message: "Changes only", changes: ["f.txt"], partial: { "f.txt": [view.changes] } });
    expect(git("show", "HEAD:f.txt")).toBe(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
    await view.send({ type: "fetch-status" });
    expect(await view.owners()).toEqual({ G: "Other" });
  });
});

describe("D25 #3: Update Staging Area clicked later than the commit", () => {
  /**
   * A partial commit whose staging area could not be updated (another Git process took the index
   * right after the commit): the warning stays open until `click()`; `done()` waits for its action.
   */
  async function committedWithWarning() {
    const view = await setUp();
    const original = view.service.git.bind(view.service);
    vi.spyOn(view.service, "git").mockImplementation(async (args: any, ...rest: any[]) => {
      if (args[0] === "commit") {
        const output = await original(args, ...rest);
        fs.writeFileSync(path.join(repo, ".git", "index.lock"), "");
        return output;
      }
      return original(args, ...rest);
    });
    let click: (title: string | undefined) => void = () => undefined;
    const shown: string[] = [];
    const window = vscodeMock.window;
    const realWarning = window.showWarningMessage;
    restoreWarning = () => { window.showWarningMessage = realWarning; };
    const syncs: Array<Promise<unknown>> = [];
    const realSync = view.service.syncIndexWithHead.bind(view.service);
    vi.spyOn(view.service, "syncIndexWithHead").mockImplementation((...args: any[]) => {
      const run = (realSync as any)(...args);
      syncs.push(run.catch(() => undefined));
      return run;
    });
    window.showWarningMessage = async (message: string, ...items: any[]) => {
      if (items.includes("Update Staging Area")) {
        shown.push(message);
        return new Promise((resolve) => { click = resolve; });
      }
      return realWarning(message, ...items);
    };
    await view.send({ type: "commit", message: "Changes only", changes: ["f.txt"], partial: { "f.txt": [view.changes] } });
    for (let i = 0; i < 50 && shown.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(shown).toHaveLength(1);
    // The other process is done; the warning is still open.
    fs.rmSync(path.join(repo, ".git", "index.lock"), { force: true });
    expect(git("show", ":f.txt")).toBe(HEAD);
    return {
      view,
      click: async () => {
        click("Update Staging Area");
        for (let i = 0; i < 100 && syncs.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
        await Promise.all(syncs);
        for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
      },
    };
  }

  it("the file staged again before the click: the new staged content stays, the user is told which file and the command", async () => {
    const { click } = await committedWithWarning();
    fs.writeFileSync(FILE(), text(["A", "b", "c", "d", "e", "f", "G", "h", "i", "staged again"]));
    git("add", "f.txt");
    const restaged = git("show", ":f.txt");
    await click();
    expect(git("show", ":f.txt")).toBe(restaged);
    expect(state.warnings.some((message) => /The staging area was not updated: the staged version of 'f\.txt' changed since the commit/.test(message)
      && /git reset -q HEAD -- 'f\.txt'/.test(message))).toBe(true);
  });

  it("HEAD changed before the click: nothing is reset", async () => {
    const { click } = await committedWithWarning();
    git("commit", "-q", "--allow-empty", "-m", "from the terminal");
    await click();
    expect(git("show", ":f.txt")).toBe(HEAD);
    expect(state.warnings.some((message) => /The staging area was not updated: HEAD is no longer [0-9a-f]{8}/.test(message))).toBe(true);
  });

  it("nothing changed before the click (the control): the staging area is updated to the commit", async () => {
    const { click } = await committedWithWarning();
    await click();
    expect(git("show", ":f.txt")).toBe(git("show", "HEAD:f.txt"));
    expect(state.warnings.filter((message) => /The staging area was not updated/.test(message))).toEqual([]);
    expect(state.errors.filter((message) => /The staging area was not updated/.test(message))).toEqual([]);
  });
});
