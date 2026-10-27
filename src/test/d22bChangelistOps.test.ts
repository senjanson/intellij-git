import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openDocument, resetState, state, vscodeMock, type FakeDocument } from "./d22bVscode";

// D22-B part 2 [P1]: an operation on a changelist that holds only some lines of a file acts on
// those lines only, as IntelliJ's ChangeListChange does (PartialChangesUtil.processPartialChanges):
//   Rollback      RollbackWorker.revertPartialChanges → tracker.rollbackChanges(changelists); the
//                 whole file only when every changelist of its lines is selected;
//   Shelve        ShelveChangesManager: the patch of those lines, then their rollback;
//   Create Patch / Copy as Patch  IdeaTextPatchBuilder: those lines only;
//   Move to Another Changelist   moveChangesTo → the tracker's moveToChangelist of those lines.
// Real Git; f.txt has "A" (line 1) in Changes and "G" (line 7) in Other. The messages are the
// webview's: the changelists of the rows (or the node) the file was picked under.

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
  testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-d22b-ops-")));
  repo = path.join(testRoot, "repo");
  fs.mkdirSync(repo);
  git("init", "-q", "-b", "main");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
  vscodeMock.env.clipboard.writeText.mockClear();
});

afterEach(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

/** HEAD and the working file (bytes), the file open in an editor; G moved to Other. */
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
  const other = lists().find((list) => list.name === "Other")!.id;
  const changes = lists().find((list) => list.isDefault)!.id;
  await provider.moveLinesToAnotherChangelist({ document }, new Set([otherLine]));
  const dialog = [...posted].reverse().find((message) => message.type === "show-move-lines-dialog");
  await send({ type: "changelist-move-lines", filePath: "f.txt", ranges: dialog.ranges, changelistId: other });
  await send({ type: "fetch-status" });
  expect(lists().find((list) => list.id === other)!.partial ?? lists().find((list) => list.id === other)!.files).toContain("f.txt");
  /** What committing the changelist would take of f.txt (undefined: all of it, null: nothing). */
  const commitOf = async (id: string): Promise<string | undefined | null> => {
    const result = await provider._changesToCommit(service, ["f.txt"], { "f.txt": [id] });
    if (result.partial?.["f.txt"] !== undefined) return Buffer.from(result.partial["f.txt"]).toString("latin1");
    return result.only?.includes("f.txt") ? undefined : null;
  };
  return { provider, service, posted, send, lists, other, changes, document, commitOf };
}

type View = Awaited<ReturnType<typeof setUp>>;


describe("D22-B part 2: Rollback of a changelist holding some lines of a file (RollbackWorker.revertPartialChanges)", () => {
  it("Rollback under Other: Other's line gets HEAD's back, Changes' line stays", async () => {
    const view = await setUp();
    await view.send({ type: "rollback-changes", paths: ["f.txt"], deleteAdded: false, changelists: { "f.txt": [view.other] } });
    expect(state.errors).toEqual([]);
    expect(read()).toBe(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
    expect(await view.commitOf(view.changes)).toBeUndefined(); // what is left is all Changes'
  });

  it("Rollback under Changes: Changes' line goes, Other's line stays and stays in Other", async () => {
    const view = await setUp();
    await view.send({ type: "rollback-changes", paths: ["f.txt"], deleteAdded: false, changelists: { "f.txt": [view.changes] } });
    expect(read()).toBe(text(["a", "b", "c", "d", "e", "f", "G", "h", "i"]));
    await view.send({ type: "fetch-status" });
    expect(view.lists().find((list) => list.id === view.other)!.files).toContain("f.txt");
    expect(await view.commitOf(view.other)).toBeUndefined();
  });

  it("every changelist of the file's lines selected: the whole file is rolled back (its mode too, as git checkout does)", async () => {
    const view = await setUp();
    fs.chmodSync(FILE(), 0o755);
    await view.send({ type: "rollback-changes", paths: ["f.txt"], deleteAdded: false, changelists: { "f.txt": [view.changes, view.other] } });
    expect(read()).toBe(HEAD);
    expect(fs.statSync(FILE()).mode & 0o111, "the whole file is HEAD's again, its mode included").toBe(0);
  });

  it("a document with unsaved changes: Other's lines go back in the document (left unsaved); the file is not written", async () => {
    const view = await setUp();
    view.document.text = text(["A", "b", "c", "d", "e", "f", "G", "h", "i", "unsaved"]);
    view.document.dirty = true;
    await view.send({ type: "rollback-changes", paths: ["f.txt"], deleteAdded: false, changelists: { "f.txt": [view.other] } });
    expect(view.document.getText()).toBe(text(["A", "b", "c", "d", "e", "f", "g", "h", "i", "unsaved"]));
    expect(view.document.isDirty).toBe(true);
    expect(read()).toBe(LOCAL);
  });

  it("I4: a Latin-1 file with lines separated both ways keeps every byte outside Other's line", async () => {
    const head = Buffer.from("caf\xe9 0\r\na\nb\r\nc\nd\ne\nf\ng\nh\ncaf\xe9 9\r\n", "latin1");
    const local = Buffer.from("caf\xe9 0\r\nA \xe9\nb\r\nc\nd\ne\nf\nG \xe9\nh\ncaf\xe9 9\r\n", "latin1");
    const view = await setUp(head, local, "iso88591", 7);
    await view.send({ type: "rollback-changes", paths: ["f.txt"], deleteAdded: false, changelists: { "f.txt": [view.other] } });
    expect(state.errors).toEqual([]);
    expect(Buffer.from(fs.readFileSync(FILE())).toString("hex")).toBe(Buffer.from("caf\xe9 0\r\nA \xe9\nb\r\nc\nd\ne\nf\ng\nh\ncaf\xe9 9\r\n", "latin1").toString("hex"));
  });
});

describe("D22-B part 2: Shelve of a changelist holding some lines of a file (ShelveChangesManager, PartialChangesUtil)", () => {
  it("Shelve under Other: only Other's line is shelved and leaves the file; Unshelve brings it back next to Changes' line", async () => {
    const view = await setUp();
    await view.send({ type: "shelve-files", filePaths: ["f.txt"], name: "Other", changelists: { "f.txt": [view.other] } });
    expect(state.errors).toEqual([]);
    expect(read()).toBe(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
    const shelf = view.provider._getShelfManager();
    const [entry] = shelf.getEntries();
    const patch = String(entry.patches["f.txt"].content);
    expect(patch).toContain("-g\n+G\n");
    expect(patch).not.toContain("+A");
    await view.send({ type: "unshelve", id: entry.id });
    expect(read()).toBe(LOCAL);
  });

  it("Shelve under Changes: Changes' line is shelved, Other's line stays in the file", async () => {
    const view = await setUp();
    await view.send({ type: "shelve-files", filePaths: ["f.txt"], name: "Changes", changelists: { "f.txt": [view.changes] } });
    expect(read()).toBe(text(["a", "b", "c", "d", "e", "f", "G", "h", "i"]));
    const shelf = view.provider._getShelfManager();
    const [entry] = shelf.getEntries();
    expect(String(entry.patches["f.txt"].content)).toContain("-a\n+A\n");
    expect(String(entry.patches["f.txt"].content)).not.toContain("+G");
  });
});

describe("D22-B part 2: Create Patch / Copy as Patch of a changelist (IdeaTextPatchBuilder)", () => {
  it("Copy as Patch under Other: Other's line only; under Changes: Changes' line only", async () => {
    const view = await setUp();
    await view.send({ type: "create-patch", filePaths: ["f.txt"], mixed: true, output: "clipboard", changelists: { "f.txt": [view.other] } });
    const otherPatch = String(vscodeMock.env.clipboard.writeText.mock.calls.at(-1)?.[0]);
    expect(otherPatch).toContain("-g\n+G\n");
    expect(otherPatch).not.toContain("+A");
    await view.send({ type: "create-patch", filePaths: ["f.txt"], mixed: true, output: "clipboard", changelists: { "f.txt": [view.changes] } });
    const changesPatch = String(vscodeMock.env.clipboard.writeText.mock.calls.at(-1)?.[0]);
    expect(changesPatch).toContain("-a\n+A\n");
    expect(changesPatch).not.toContain("+G");
    expect(read(), "the working file is not touched").toBe(LOCAL);
  });

  it("Create Patch… (Patch File Settings OK) under Other writes a patch of Other's line that applies to HEAD", async () => {
    const view = await setUp();
    await view.send({ type: "create-patch", filePaths: ["f.txt"], mixed: true, output: "dialog", changelists: { "f.txt": [view.other] } });
    const settings = view.posted.find((message) => message.type === "local-patch-settings");
    expect(settings.changelists).toEqual({ "f.txt": [view.other] });
    const file = path.join(testRoot, "other.patch");
    await view.send({ type: "create-local-patch", filePaths: settings.filePaths, mixed: true, toClipboard: false, file, basePath: repo, reverse: false, encoding: "UTF-8", changelists: settings.changelists });
    const patch = fs.readFileSync(file, "latin1");
    expect(patch).toContain("-g\n+G\n");
    expect(patch).not.toContain("+A");
    // It is Git's patch of HEAD → HEAD with G: applied to a clean checkout it gives exactly that.
    git("stash", "-q");
    git("apply", file);
    expect(read()).toBe(text(["a", "b", "c", "d", "e", "f", "G", "h", "i"]));
  });
});

describe("D22-B part 2: Move to Another Changelist of a file picked under a changelist holding some of its lines", () => {
  it("f.txt under Other moved to Third: Other's line goes to Third, Changes' line stays in Changes", async () => {
    const view = await setUp();
    await view.send({ type: "changelist-create", name: "Third" });
    const third = view.lists().find((list) => list.name === "Third")!.id;
    await view.send({ type: "changelist-move-files", filePaths: ["f.txt"], changelistId: third, changelists: { "f.txt": [view.other] } });
    await view.send({ type: "fetch-status" });
    expect(await view.commitOf(third)).toBe(text(["a", "b", "c", "d", "e", "f", "G", "h", "i"]));
    expect(await view.commitOf(view.changes)).toBe(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
  });
});
