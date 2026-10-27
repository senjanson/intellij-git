import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openDocument, resetState, state, vscodeMock } from "./d22bVscode";

// D24, the Commit view (real Git):
// #3 A refresh resolves a file's ranges (reads its text, then waits for HEAD and its encoding). A move
//    of the file's lines meanwhile (a new line typed and moved to Other) is newer than what the
//    refresh worked out: the refresh is not recorded over it (it is worked out again from it) — or the
//    new line would be back in the default changelist at the next refresh, and committed with it.
// #4 A partial commit (from a temporary index) that made the commit, but could not bring the real
//    index to the new HEAD, is a commit that succeeded with a warning — not "Commit failed"; an index
//    locked by another Git process is found before anything is committed.
// #5 In changelists mode the commit checks look at the changes the commit takes (the included ones,
//    new unversioned files among them), not at the staging area.

vi.mock("vscode", async () => (await import("./d22bVscode")).vscodeMock);

let testRoot: string;
let repo: string;
const FILE = () => path.join(repo, "f.txt");
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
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
  testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-d24-view-")));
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

/** f.txt open in an editor: A (line 1) in Changes, G (line 7) in Other. */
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
  const owners = async (): Promise<Record<string, string>> => {
    const resolved = await provider._resolveFile(provider._getChangelistManager(), "f.txt", document.getText(), undefined, undefined, false);
    const names = new Map(lists().map((list) => [list.id, list.name]));
    return Object.fromEntries(resolved.ranges.map((range: any, index: number) => [range.current.trim(), names.get(resolved.lists[index]) ?? resolved.lists[index]]));
  };
  return { provider, service, posted, send, lists, other, changes, document, moveLines, owners };
}

/** The first read of HEAD's commit by `service` waits for `during` (a refresh's wait for HEAD). */
function pauseFirstHeadRead(service: any, during: () => Promise<void>): { done: () => Promise<void> } {
  const original = service.git.bind(service);
  let paused: Promise<void> | undefined;
  vi.spyOn(service, "git").mockImplementation(async (args: any, ...rest: any[]) => {
    if (!paused && args[0] === "rev-parse" && args.includes("HEAD^{commit}")) {
      paused = during();
      await paused;
    }
    return original(args, ...rest);
  });
  return { done: async () => { await paused; } };
}

describe("D24 #3 (I3): a refresh that waited is not recorded over a move made meanwhile", () => {
  it("a new line typed and moved to Other while a refresh read HEAD stays in Other", async () => {
    const view = await setUp();
    expect(await view.owners()).toEqual({ A: "Changes", G: "Other" });
    const manager = view.provider._getChangelistManager();
    pauseFirstHeadRead(view.service, async () => {
      // While the refresh waits: X typed on line 3 (not saved), then moved to Other (Move Lines).
      view.document.text = text(["A", "b", "X", "c", "d", "e", "f", "G", "h", "i"]);
      view.document.dirty = true;
      view.document.version++;
      await view.moveLines(2, view.other);
    });
    // The refresh (the view's: the open file's ranges resolved again).
    await view.provider._updatePartialChangelists(manager);
    vi.restoreAllMocks();
    // The next refresh: X is still Other's (the stale refresh's ranges, made without X, were not recorded).
    await view.send({ type: "fetch-status" });
    expect(await view.owners()).toEqual({ A: "Changes", X: "Other", G: "Other" });
  });

  it("only the text changed meanwhile (typing, no move): the refresh is worked out again with the new text", async () => {
    const view = await setUp();
    const manager = view.provider._getChangelistManager();
    pauseFirstHeadRead(view.service, async () => {
      view.document.text = text(["A", "b", "X", "c", "d", "e", "f", "G", "h", "i"]);
      view.document.dirty = true;
      view.document.version++;
    });
    await view.provider._updatePartialChangelists(manager);
    vi.restoreAllMocks();
    // What is recorded is made of the text with X (X: the active changelist; G stays Other).
    const recorded = manager.rangeAssignments("f.txt").map((range: any) => range.current.trim());
    expect(recorded).toContain("X");
    expect(await view.owners()).toEqual({ A: "Changes", X: "Changes", G: "Other" });
  });

  it("Move Lines whose dialog's ranges are brought to a new HEAD (a wait): a move of the file's lines meanwhile is not undone", async () => {
    const view = await setUp();
    // The dialog for A (line 1) is opened; then a commit from the terminal changes line 4 in HEAD
    // (and in the file): the dialog's ranges are of the earlier HEAD, read from Git on OK.
    await view.provider.moveLinesToAnotherChangelist({ document: view.document }, new Set([0]));
    const dialog = [...view.posted].reverse().find((message: any) => message.type === "show-move-lines-dialog");
    fs.writeFileSync(FILE(), text(["a", "b", "c", "D", "e", "f", "g", "h", "i"]));
    git("commit", "-qam", "D");
    fs.writeFileSync(FILE(), text(["A", "b", "c", "D", "e", "f", "G", "h", "i"]));
    const original = view.service.gitBuffer.bind(view.service);
    let fired = false;
    vi.spyOn(view.service, "gitBuffer").mockImplementation(async (args: any, ...rest: any[]) => {
      // The earlier HEAD version of the dialog's ranges (their base), not the current one.
      if (!fired && args[0] === "cat-file" && args.includes(dialog.ranges[0].base)) {
        fired = true;
        // While the earlier HEAD version is read: G is moved to Changes (another Move Lines).
        await view.moveLines(6, view.changes);
      }
      return original(args, ...rest);
    });
    await view.send({ type: "changelist-move-lines", filePath: "f.txt", ranges: dialog.ranges, changelistId: view.other });
    vi.restoreAllMocks();
    expect(fired).toBe(true);
    expect(await view.owners()).toEqual({ A: "Other", G: "Changes" });
  });
});

describe("D24 #4: a partial commit whose index could not be brought to HEAD afterwards", () => {
  it("HEAD has the commit: shown as committed (commit-success, message cleared) with a warning, not as failed", async () => {
    const view = await setUp();
    const original = view.service.git.bind(view.service);
    vi.spyOn(view.service, "git").mockImplementation(async (args: any, ...rest: any[]) => {
      // Another Git process takes the index right after the commit (D25: as soon as the commit
      // command returns — the update of the index then takes Git's index lock itself).
      if (args[0] === "commit") {
        const output = await original(args, ...rest);
        fs.writeFileSync(path.join(repo, ".git", "index.lock"), "");
        return output;
      }
      return original(args, ...rest);
    });
    const before = git("rev-parse", "HEAD").trim();
    await view.send({ type: "commit", message: "Changes only", changes: ["f.txt"], partial: { "f.txt": [view.changes] } });
    vi.restoreAllMocks();
    fs.rmSync(path.join(repo, ".git", "index.lock"), { force: true });
    expect(git("rev-parse", "HEAD").trim()).not.toBe(before);
    expect(git("show", "HEAD:f.txt")).toBe(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
    expect(view.posted.some((message) => message.type === "commit-success")).toBe(true);
    expect(view.posted.some((message) => message.type === "commit-error")).toBe(false);
    expect(state.errors.filter((message) => /Commit failed/.test(message))).toEqual([]);
    expect(state.warnings.some((message) => /the staging area was not updated/.test(message) && /git reset -q HEAD -- 'f\.txt'/.test(message))).toBe(true);
  });

  it("the index is locked by another Git process before the commit: nothing is committed", async () => {
    const view = await setUp();
    const before = git("rev-parse", "HEAD").trim();
    fs.writeFileSync(path.join(repo, ".git", "index.lock"), "");
    await view.send({ type: "commit", message: "Changes only", changes: ["f.txt"], partial: { "f.txt": [view.changes] } });
    fs.rmSync(path.join(repo, ".git", "index.lock"), { force: true });
    expect(git("rev-parse", "HEAD").trim()).toBe(before);
    expect(state.errors.some((message) => /Commit failed: Unable to create .*index\.lock': File exists/.test(message))).toBe(true);
  });

  it("GitService: the commit is made, IndexNotSyncedError says so; syncIndexWithHead (Update Staging Area) brings the entries to HEAD", async () => {
    const view = await setUp();
    const { IndexNotSyncedError } = await import("../git/GitService");
    const { verbatim } = await import("../git/contentFidelity");
    const original = view.service.git.bind(view.service);
    let blocked = true;
    vi.spyOn(view.service, "git").mockImplementation(async (args: any, ...rest: any[]) => {
      if (blocked && args[0] === "reset" && args[1] === "-q") throw new Error("fatal: Unable to create 'index.lock': File exists.");
      return original(args, ...rest);
    });
    git("add", "f.txt"); // the index has the whole file staged
    const before = git("rev-parse", "HEAD").trim();
    const partial = text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]);
    const error: any = await view.service.commit("m", false, false, { only: [], partial: { "f.txt": verbatim(Buffer.from(partial)) } })
      .then(() => undefined, (failure: unknown) => failure);
    blocked = false;
    vi.restoreAllMocks();
    expect(error).toBeInstanceOf(IndexNotSyncedError);
    expect(error.paths).toEqual(["f.txt"]);
    expect(git("rev-parse", "HEAD").trim()).not.toBe(before);
    expect(git("rev-parse", "HEAD").trim().startsWith(error.hash)).toBe(true);
    await view.service.syncIndexWithHead(error.paths, error.state);
    expect(git("show", ":f.txt")).toBe(partial);
  });
});

describe("D24 #5: the commit checks of changelists mode look at the changes the commit takes", () => {
  it("a new unversioned file with a name Windows reserves, included in the commit: the check stops it", async () => {
    const view = await setUp();
    fs.writeFileSync(path.join(repo, "aux.txt"), "x\n");
    const before = git("rev-parse", "HEAD").trim();
    await view.send({ type: "commit", message: "With aux", changes: ["aux.txt"] });
    expect(git("rev-parse", "HEAD").trim()).toBe(before);
    const failed = view.posted.find((message) => message.type === "commit-checks-failed");
    expect(failed?.problems?.map((problem: any) => problem.text).join("\n")).toMatch(/aux/);
  });

  it("an unstaged file over the size limit, included (nothing staged): the large-file check stops it", async () => {
    const view = await setUp();
    fs.writeFileSync(path.join(repo, "big.bin"), "x");
    git("add", "big.bin");
    git("commit", "-qm", "big");
    fs.writeFileSync(path.join(repo, "big.bin"), Buffer.alloc(51 * 1024 * 1024, 0x61));
    const before = git("rev-parse", "HEAD").trim();
    await view.send({ type: "commit", message: "Big", changes: ["big.bin"] });
    expect(git("rev-parse", "HEAD").trim()).toBe(before);
    const failed = view.posted.find((message) => message.type === "commit-checks-failed");
    expect(failed?.problems?.map((problem: any) => problem.text).join("\n")).toMatch(/large file/);
  });

  it("a staged file that is not included is not checked (the commit takes only the included ones)", async () => {
    const view = await setUp();
    fs.writeFileSync(path.join(repo, "aux.txt"), "x\n");
    git("add", "aux.txt");
    await view.send({ type: "commit", message: "f only", changes: ["f.txt"], partial: { "f.txt": [view.changes, view.other] } });
    expect(view.posted.some((message) => message.type === "commit-checks-failed")).toBe(false);
    expect(git("show", "--name-only", "--format=", "HEAD").trim()).toBe("f.txt");
  });

  it("staging-area mode (no included changes): the staged files are checked, as before", async () => {
    const view = await setUp();
    fs.writeFileSync(path.join(repo, "aux.txt"), "x\n");
    git("add", "aux.txt");
    const before = git("rev-parse", "HEAD").trim();
    await view.send({ type: "commit", message: "staged" });
    expect(git("rev-parse", "HEAD").trim()).toBe(before);
    expect(view.posted.some((message) => message.type === "commit-checks-failed")).toBe(true);
  });
});
