import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { compareLineStatus, stageRange } from "../git/lineStatusRanges";

// D21 #3: the changelist of a changed range follows IntelliJ's PartialLocalLineStatusTracker
// (PartialDocumentTrackerHandler, PartialLocalLineStatusTracker.kt): an edit turns the ranges it
// touches into one range —
//  - none touched: the active changelist (the file's own one when its base revision is set up);
//  - all of one changelist: that changelist;
//  - of several changelists: the active one, and "Part of the changes were moved to active
//    changelist" (LineStatusTrackerManager.notifyInactiveRangesDamaged);
// a range that is only shifted keeps its changelist. Checked through the Commit view and real Git:
// the review case (g→G moved to Other, then h→H next to it), extension, shrinking, splitting,
// merging, and random edit sequences against a reference model of IntelliJ's per-edit tracker.
// Only APIs the S21 baseline has too.

const mocks = vi.hoisted(() => ({
  info: [] as string[],
  documents: [] as any[],
  /** The editor tabs (LineStatusTrackerManager tracks the documents of open editors). */
  tabs: [] as any[],
  TabInputText: class { constructor(readonly uri: unknown) {} },
}));
vi.mock("vscode", () => ({
  window: {
    showInformationMessage: vi.fn(async (message: string) => { mocks.info.push(message); return undefined; }),
    showErrorMessage: vi.fn(),
    showWarningMessage: vi.fn(async () => undefined),
    activeTextEditor: undefined,
    tabGroups: { get all() { return [{ tabs: mocks.tabs }]; }, onDidChangeTabs: () => ({ dispose() {} }) },
  },
  TabInputText: mocks.TabInputText,
  TabInputTextDiff: class { constructor(readonly original: unknown, readonly modified: unknown) {} },
  commands: { executeCommand: vi.fn(async () => undefined) },
  workspace: {
    getConfiguration: () => ({ get: (key: string, fallback?: unknown) => (key === "enableStagingArea" ? false : fallback) }),
    get textDocuments() { return mocks.documents; },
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

beforeEach(() => {
  testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit22-partial-")));
  repo = path.join(testRoot, "repo");
  mocks.info = [];
  mocks.documents = [];
  mocks.tabs = [];
});
afterEach(() => fs.rmSync(testRoot, { recursive: true, force: true }));

/** The file is open in an editor (IntelliJ tracks the documents of open editors): its text is the file's. */
function openDocument(): void {
  const uri = { scheme: "file", fsPath: path.join(repo, "f.txt"), toString: () => path.join(repo, "f.txt") };
  mocks.documents = [{ uri, getText: () => read(), isDirty: false }];
  mocks.tabs = [{ input: new mocks.TabInputText(uri) }];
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
  /** ⇧⌘M on the given lines, then the dialog's OK with `changelistId`. */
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
    // D22-B: the content is the bytes committed (HEAD's encoding); this file is UTF-8.
    if (result.partial?.["f.txt"] !== undefined) return Buffer.from(result.partial["f.txt"]).toString("utf8");
    return result.only?.includes("f.txt") ? undefined : null;
  };
  await send({ type: "webview-ready" });
  await send({ type: "changelist-create", name: "Other" });
  await send({ type: "changelist-create", name: "Third" });
  return { provider, service, posted, send, lists, idOf, refresh, moveLines, commitOf };
}

/** HEAD with the given changed ranges of `local` applied. */
function headWith(head: string, local: string, picked: (index: number) => boolean): string {
  let content = head;
  const ranges = compareLineStatus(head, local).filter((_, index) => picked(index));
  for (const range of ranges.sort((a, b) => b.vcsLine1 - a.vcsLine1)) content = stageRange(content, local, range);
  return content;
}


describe("audit22: Rollback / Shelve of a changelist that holds only some lines of a file", () => {
  const HEAD = text(["a", "b", "c", "d", "e", "f", "g", "h", "i"]);

  it("Rollback of the partial file under 'Other' (RollbackChangesDialog) rolls back Other's lines only (RollbackWorker.revertPartialChanges)", async () => {
    init(HEAD);
    openDocument();
    write(text(["A", "b", "c", "d", "e", "f", "G", "h", "i"]));
    const view = await createView();
    const other = view.idOf("Other");
    await view.moveLines([6], other); // G -> Other, A stays in Changes
    await view.refresh();
    expect(await view.commitOf("default")).toBe(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
    expect(await view.commitOf(other)).toBe(text(["a", "b", "c", "d", "e", "f", "G", "h", "i"]));
    // The dialog of the 'Other' node lists f.txt; OK sends its paths.
    // D22-B part 2: the webview sends the changelist of the node the file was picked under.
    await view.send({ type: "rollback-changes", paths: ["f.txt"], deleteAdded: false, changelists: { "f.txt": [other] } });
    // IntelliJ: PartialLocalLineStatusTracker.rollbackChanges(["Other"]) -> A (Changes) is kept.
    expect(read()).toBe(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
  });

  it("Shelve Changes of the 'Other' node shelves (and removes from disk) the lines of Changes too", async () => {
    init(HEAD);
    openDocument();
    write(text(["A", "b", "c", "d", "e", "f", "G", "h", "i"]));
    const view = await createView();
    const other = view.idOf("Other");
    await view.moveLines([6], other);
    await view.refresh();
    // D22-B part 2: the webview sends the changelist of the node the file was picked under.
    await view.send({ type: "shelve-files", filePaths: ["f.txt"], name: "Other", changelists: { "f.txt": [other] } });
    // IntelliJ ShelveChangesManager shelves Other's ranges only (PartialChangesUtil): A stays on disk.
    expect(read()).toBe(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
  });
});
