import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openDocument, resetState, state, vscodeMock } from "./d22bVscode";

// D23: the Commit view's operations on a file with lines in several changelists, after the waits
// they make (the file, HEAD, an encoding) — I3, "after the last wait before a write, the state the
// write depends on is checked again":
// #3 Move to Another Changelist (MoveChangesToAnotherListAction / drag and drop) of a file picked under
//    one of its changelists resolves the file's ranges: not while an operation freezes the local
//    changes (an Update's stash leaves the file clean — resolving it would drop the lines'
//    changelists), nor when it starts during the reads; a read that fails moves nothing (never the
//    whole file instead).
// #4 The move acts on the tracker's ranges, which are the open document's (unsaved edits included);
//    a patch / shelf of the file as saved does not record its ranges over the document's.
// #5 The Move Lines dialog's ranges, made of an earlier HEAD version, are brought to the current one
//    with the old version read in the file's encoding; lines that are gone are said, not silently not moved.
// #1 (partial Rollback) the edit's offsets are those of the text read before the waits: typing
//    meanwhile makes it worked out again.
// Real Git; f.txt has "A" (line 1) in Changes and "G" (line 7) in Other.

vi.mock("vscode", async () => (await import("./d22bVscode")).vscodeMock);

let testRoot: string;
let repo: string;
const FILE = () => path.join(repo, "f.txt");
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
const read = () => fs.readFileSync(FILE(), "latin1");
const text = (lines: string[]) => lines.map((line) => `${line}\n`).join("");
const HEAD = text(["a", "b", "c", "d", "e", "f", "g", "h", "i"]);
const LOCAL = text(["A", "b", "c", "d", "e", "f", "G", "h", "i"]);

beforeAll(() => {
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
  });
});

beforeEach(() => {
  resetState();
  testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-d23-moves-")));
  repo = path.join(testRoot, "repo");
  fs.mkdirSync(repo);
  git("init", "-q", "-b", "main");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
  vscodeMock.env.clipboard.writeText.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(testRoot, { recursive: true, force: true });
});

/** HEAD and the working file (bytes), the file open in an editor; the change at `otherLine` moved to Other. */
async function setUp(head: string | Buffer = HEAD, local: string | Buffer = LOCAL, encoding = "utf8", otherLine = 6) {
  fs.writeFileSync(FILE(), head);
  git("add", "-A");
  git("commit", "-qm", "init");
  fs.writeFileSync(FILE(), local);
  state.configuredEncoding = encoding;
  const document = openDocument(FILE(), encoding);
  const { GitService } = await import("../git/GitService");
  const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
  const service = new GitService(repo);
  const provider: any = new CommitPanelProvider({ fsPath: "/extension" } as any, service);
  const posted: any[] = [];
  provider._postMessage = (message: any) => posted.push(message);
  const send = (message: any) => provider._handleMessage(message);
  const lists = (): Array<{ id: string; name: string; files: string[]; partial?: string[]; isDefault?: boolean }> =>
    [...posted].reverse().find((message) => message.type === "changelists-loaded").changelists;
  await send({ type: "webview-ready" });
  await send({ type: "changelist-create", name: "Other" });
  await send({ type: "changelist-create", name: "Third" });
  const other = lists().find((list) => list.name === "Other")!.id;
  const third = lists().find((list) => list.name === "Third")!.id;
  const changes = lists().find((list) => list.isDefault)!.id;
  const moveLines = async (line: number, target: string, change?: () => void) => {
    await provider.moveLinesToAnotherChangelist({ document }, new Set([line]));
    const dialog = [...posted].reverse().find((message) => message.type === "show-move-lines-dialog");
    change?.(); // while the dialog is open
    await send({ type: "changelist-move-lines", filePath: "f.txt", ranges: dialog.ranges, changelistId: target });
  };
  await moveLines(otherLine, other);
  await send({ type: "fetch-status" });
  /** The changelist of each changed line of the document now (the tracker's state, resolved with the editor's text). */
  const owners = async (): Promise<Record<string, string>> => {
    const resolved = await provider._resolveFile(provider._getChangelistManager(), "f.txt", document.getText(), undefined, undefined, false);
    const names = new Map(lists().map((list) => [list.id, list.name]));
    return Object.fromEntries(resolved.ranges.map((range: any, index: number) => [range.current.trim(), names.get(resolved.lists[index]) ?? resolved.lists[index]]));
  };
  return { provider, service, posted, send, lists, other, third, changes, document, moveLines, owners };
}

describe("D23 #3: Move to Another Changelist while an operation freezes the local changes", () => {
  it("frozen (an Update's stash left the file clean): nothing is resolved nor moved; the user is told; the lines keep their changelists", async () => {
    const view = await setUp();
    expect(await view.owners()).toEqual({ A: "Changes", G: "Other" });
    const { runFreezing } = await import("../git/freeze");
    await runFreezing([repo], "Git Update", async () => {
      fs.writeFileSync(FILE(), HEAD); // stashed: the document follows the clean file
      await view.send({ type: "changelist-move-files", filePaths: ["f.txt"], changelistId: view.third, changelists: { "f.txt": [view.other] } });
      fs.writeFileSync(FILE(), LOCAL); // restored
    });
    expect(state.warnings.some((message) => /Local changes are not available until Git Update is finished/.test(message))).toBe(true);
    expect(await view.owners()).toEqual({ A: "Changes", G: "Other" });
  });

  it("the freeze starts while the move reads HEAD: nothing read then is recorded nor moved", async () => {
    const view = await setUp();
    const { runFreezing } = await import("../git/freeze");
    const original = view.service.git.bind(view.service);
    let release!: () => void;
    let frozen: Promise<void> | undefined;
    vi.spyOn(view.service, "git").mockImplementation(async (args: string[], ...rest: any[]) => {
      if (!frozen && args[0] === "rev-parse" && args.includes("HEAD^{commit}")) {
        let started!: () => void;
        const begun = new Promise<void>((resolve) => (started = resolve));
        frozen = runFreezing([repo], "Git Update", async () => {
          fs.writeFileSync(FILE(), HEAD);
          started();
          await new Promise<void>((resolve) => (release = resolve));
          fs.writeFileSync(FILE(), LOCAL);
        });
        await begun;
      }
      return original(args, ...rest);
    });
    await view.send({ type: "changelist-move-files", filePaths: ["f.txt"], changelistId: view.third, changelists: { "f.txt": [view.other] } });
    release();
    await frozen;
    vi.restoreAllMocks();
    expect(await view.owners()).toEqual({ A: "Changes", G: "Other" });
  });

  it("the file's ranges cannot be read (Git failed): the error is shown and nothing of the file is moved — not the whole file", async () => {
    const view = await setUp();
    const original = view.service.git.bind(view.service);
    vi.spyOn(view.service, "git").mockImplementation(async (args: string[], ...rest: any[]) => {
      if (args[0] === "rev-parse" && args.includes("HEAD^{commit}")) throw Object.assign(new Error("fatal: unable to read HEAD"), { code: 128 });
      return original(args, ...rest);
    });
    await view.send({ type: "changelist-move-files", filePaths: ["f.txt"], changelistId: view.third, changelists: { "f.txt": [view.other] } });
    vi.restoreAllMocks();
    expect(state.errors.some((message) => /f\.txt was not moved/.test(message))).toBe(true);
    expect(await view.owners()).toEqual({ A: "Changes", G: "Other" });
  });

  it("not frozen: Other's line goes to Third (the control)", async () => {
    const view = await setUp();
    await view.send({ type: "changelist-move-files", filePaths: ["f.txt"], changelistId: view.third, changelists: { "f.txt": [view.other] } });
    expect(await view.owners()).toEqual({ A: "Changes", G: "Third" });
  });
});

describe("D23 #4: a move acts on the document's ranges; a patch of the saved file does not replace them", () => {
  /** Disk: only Changes' A; the editor: also G (unsaved), in Other. */
  async function unsavedOther() {
    const view = await setUp();
    fs.writeFileSync(FILE(), text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
    view.document.getText(); // the document follows the file…
    view.document.text = LOCAL; // …then G is typed again, not saved
    view.document.dirty = true;
    await view.send({ type: "fetch-status" });
    expect(await view.owners()).toEqual({ A: "Changes", G: "Other" });
    return view;
  }

  it("Other moved to Third: the unsaved G goes to Third, A stays in Changes", async () => {
    const view = await unsavedOther();
    await view.send({ type: "changelist-move-files", filePaths: ["f.txt"], changelistId: view.third, changelists: { "f.txt": [view.other] } });
    expect(await view.owners()).toEqual({ A: "Changes", G: "Third" });
  });

  it("Copy as Patch under Changes (of the saved file, which has no G): G stays in Other", async () => {
    const view = await unsavedOther();
    await view.send({ type: "create-patch", filePaths: ["f.txt"], mixed: true, output: "clipboard", changelists: { "f.txt": [view.changes] } });
    await view.send({ type: "fetch-status" });
    expect(await view.owners()).toEqual({ A: "Changes", G: "Other" });
  });
});

describe("D23 #5: the Move Lines dialog's ranges of an earlier HEAD, in a Latin-1 file", () => {
  const latin = (lines: string[]) => Buffer.from(text(lines), "latin1");
  const HEAD1 = latin(["a", "b", "c", "d", "e", "f", "caf\xe9 7", "h", "i"]);
  const LOCAL1 = latin(["A", "b", "c", "d", "e", "f", "CAF\xc9 7", "h", "i"]);

  it("HEAD changes another line of the file while the dialog is open: the café line is still moved", async () => {
    const view = await setUp(HEAD1, LOCAL1, "iso88591", 0); // A in Other first
    expect(await view.owners()).toEqual({ A: "Other", "CAF\xc9 7": "Changes" });
    await view.moveLines(6, view.third, () => {
      // A commit from the terminal changes line 4 in HEAD (and in the file).
      fs.writeFileSync(FILE(), latin(["a", "b", "c", "D", "e", "f", "caf\xe9 7", "h", "i"]));
      git("commit", "-qam", "D");
      fs.writeFileSync(FILE(), latin(["A", "b", "c", "D", "e", "f", "CAF\xc9 7", "h", "i"]));
    });
    expect(state.warnings).toEqual([]);
    expect(await view.owners()).toEqual({ A: "Other", "CAF\xc9 7": "Third" });
  });

  it("the dialog's line was changed back meanwhile (and HEAD moved): nothing to move, and the user is told", async () => {
    const view = await setUp(HEAD1, LOCAL1, "iso88591", 0);
    await view.moveLines(6, view.third, () => {
      fs.writeFileSync(FILE(), latin(["a", "b", "c", "D", "e", "f", "caf\xe9 7", "h", "i"]));
      git("commit", "-qam", "D");
      fs.writeFileSync(FILE(), latin(["A", "b", "c", "D", "e", "f", "caf\xe9 7", "h", "i"]));
    });
    expect(state.warnings).toEqual(["Nothing was moved: the changed lines were changed meanwhile."]);
    expect(await view.owners()).toEqual({ A: "Other" });
  });
});

describe("D23 #1: a partial Rollback re-reads the document after its waits", () => {
  it("typed above while the Rollback read the file and HEAD: Other's line is rolled back where it is now, the typing stays", async () => {
    const view = await setUp();
    view.document.text = text(["A", "b", "c", "d", "e", "f", "G", "h", "i", "unsaved"]);
    view.document.dirty = true;
    const original = view.service.git.bind(view.service);
    let typed = false;
    vi.spyOn(view.service, "git").mockImplementation(async (args: string[], ...rest: any[]) => {
      const output = await original(args, ...rest);
      if (!typed && args[0] === "rev-parse" && args.includes("HEAD^{commit}")) {
        typed = true;
        view.document.text = "typed\n" + view.document.text;
        view.document.version++;
      }
      return output;
    });
    await view.send({ type: "rollback-changes", paths: ["f.txt"], deleteAdded: false, changelists: { "f.txt": [view.other] } });
    vi.restoreAllMocks();
    expect(typed).toBe(true);
    expect(state.errors).toEqual([]);
    expect(view.document.getText()).toBe(text(["typed", "A", "b", "c", "d", "e", "f", "g", "h", "i", "unsaved"]));
    expect(read(), "the file is not written").toBe(LOCAL);
  });

  it("a clean document modified while the Rollback encoded the file: the file is not written under it", async () => {
    const view = await setUp();
    const original = view.service.git.bind(view.service);
    let typed = false;
    vi.spyOn(view.service, "git").mockImplementation(async (args: string[], ...rest: any[]) => {
      const output = await original(args, ...rest);
      if (!typed && args[0] === "rev-parse" && args.includes("HEAD^{commit}")) {
        typed = true;
        view.document.getText();
        view.document.text = "typed\n" + view.document.text;
        view.document.dirty = true;
        view.document.version++;
      }
      return output;
    });
    await view.send({ type: "rollback-changes", paths: ["f.txt"], deleteAdded: false, changelists: { "f.txt": [view.other] } });
    vi.restoreAllMocks();
    expect(typed).toBe(true);
    // Worked out again from the document (now modified): it is edited and left unsaved; the file keeps its bytes.
    expect(view.document.getText()).toBe(text(["typed", "A", "b", "c", "d", "e", "f", "g", "h", "i"]));
    expect(read()).toBe(LOCAL);
  });
});
