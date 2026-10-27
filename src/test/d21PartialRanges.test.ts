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
  testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-d21-partial-")));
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
    // D22-B: the content is the bytes committed (HEAD's encoding); these files are UTF-8.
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

describe("D21 #3: the documents of open files are tracked (a tracker per open document, LineStatusTrackerManager)", () => {
  const HEAD = text(["a", "b", "c", "d", "e", "f", "g", "h", "i"]);

  it("open file in Changes, Third made active, a new change elsewhere: it goes to Third", async () => {
    init(HEAD);
    openDocument();
    write(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
    const view = await createView();
    const third = view.idOf("Third");
    await view.send({ type: "set-default-changelist", id: third });
    write(text(["A", "b", "c", "d", "e", "f", "g", "h", "I"]));
    await view.refresh();
    expect(await view.commitOf(third)).toBe(text(["a", "b", "c", "d", "e", "f", "g", "h", "I"]));
    expect(await view.commitOf("default")).toBe(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
  });

  it("the whole file moved to Other (Move to Another Changelist): its ranges are Other's, a new change goes to the active changelist", async () => {
    init(HEAD);
    openDocument();
    write(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
    const view = await createView();
    await view.refresh();
    const other = view.idOf("Other");
    await view.send({ type: "move-to-changelist", filePath: "f.txt", changelistId: other });
    write(text(["A", "b", "c", "d", "e", "f", "g", "h", "I"]));
    await view.refresh();
    expect(await view.commitOf(other)).toBe(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
    expect(await view.commitOf("default")).toBe(text(["a", "b", "c", "d", "e", "f", "g", "h", "I"]));
  });
});

describe("D21 #3: a range keeps its changelist when an edit extends it (IntelliJ onRangesChanged)", () => {
  const HEAD = text(["a", "b", "c", "d", "e", "f", "g", "h", "i"]);

  it("review case: g→G moved to Other, then h→H next to it: the range (g, h → G, H) stays in Other; committing Changes leaves it", async () => {
    init(HEAD);
    openDocument();
    write(text(["NEW", "a", "b", "c", "d", "e", "f", "G", "h", "i"]));
    const view = await createView();
    const other = view.idOf("Other");
    await view.moveLines([7], other);
    write(text(["NEW", "a", "b", "c", "d", "e", "f", "G", "H", "i"]));
    await view.refresh();
    expect(view.lists().find((list) => list.name === "Other")!.partial).toEqual(["f.txt"]);
    expect(await view.commitOf("default")).toBe(text(["NEW", "a", "b", "c", "d", "e", "f", "g", "h", "i"]));
    expect(await view.commitOf(other)).toBe(text(["a", "b", "c", "d", "e", "f", "G", "H", "i"]));
    // Committing Changes commits NEW only; G, H stay, in Other.
    await view.send({ type: "commit", message: "changes", amend: false, changes: ["f.txt"], partial: { "f.txt": ["default"] } });
    expect(git(repo, "show", "HEAD:f.txt")).toBe(text(["NEW", "a", "b", "c", "d", "e", "f", "g", "h", "i"]));
    expect(view.lists().find((list) => list.name === "Other")!.files).toEqual(["f.txt"]);
    expect(mocks.info.filter((message) => message === DAMAGED)).toEqual([]);
  });

  it("shrinking (h reverted) and splitting (the middle line reverted) keep the changelist of every part", async () => {
    init(HEAD);
    openDocument();
    write(text(["a", "b", "c", "d", "e", "f", "G", "H", "I"]));
    const view = await createView();
    const other = view.idOf("Other");
    await view.moveLines([6], other);
    write(text(["A", "b", "c", "d", "e", "f", "G", "h", "I"])); // split G | I, and a new range A elsewhere
    await view.refresh();
    expect(await view.commitOf(other)).toBe(text(["a", "b", "c", "d", "e", "f", "G", "h", "I"]));
    expect(await view.commitOf("default")).toBe(text(["A", "b", "c", "d", "e", "f", "g", "h", "i"]));
    write(text(["A", "b", "c", "d", "e", "f", "G", "h", "i"])); // shrink: I reverted
    await view.refresh();
    expect(await view.commitOf(other)).toBe(text(["a", "b", "c", "d", "e", "f", "G", "h", "i"]));
  });

  it("an edit joining ranges of two changelists moves the joined range to the active changelist and says so", async () => {
    init(HEAD);
    openDocument();
    write(text(["a", "B", "c", "D", "e", "f", "g", "h", "i"]));
    const view = await createView();
    const other = view.idOf("Other");
    await view.moveLines([3], other); // D → Other, B stays in Changes
    expect(await view.commitOf(other)).toBe(text(["a", "b", "c", "D", "e", "f", "g", "h", "i"]));
    write(text(["a", "B", "C", "D", "e", "f", "g", "h", "i"]));
    await view.refresh();
    // One range B, C, D: Changes (the active changelist); Other has nothing of the file.
    expect(await view.commitOf("default")).toBeUndefined();
    expect(await view.commitOf(other)).toBeNull();
    expect(mocks.info).toContain(DAMAGED);
  });

  it("an edit joining ranges of one changelist keeps it; a new range elsewhere goes to the active changelist", async () => {
    init(HEAD);
    openDocument();
    write(text(["a", "B", "c", "D", "e", "f", "g", "h", "i"]));
    const view = await createView();
    const other = view.idOf("Other");
    await view.moveLines([1, 3], other);
    write(text(["a", "B", "C", "D", "e", "f", "g", "h", "i"]));
    await view.refresh();
    expect(view.lists().find((list) => list.name === "Other")!.files).toEqual(["f.txt"]);
    // The active changelist is Third now: a new range far away goes there.
    await view.send({ type: "set-default-changelist", id: view.idOf("Third") });
    write(text(["a", "B", "C", "D", "e", "f", "g", "h", "I"]));
    await view.refresh();
    expect(await view.commitOf(view.idOf("Third"))).toBe(text(["a", "b", "c", "d", "e", "f", "g", "h", "I"]));
    expect(await view.commitOf(other)).toBe(text(["a", "B", "C", "D", "e", "f", "g", "h", "i"]));
    expect(mocks.info.filter((message) => message === DAMAGED)).toEqual([]);
  });
});

/**
 * IntelliJ's tracker for one edit at a time (DocumentTracker.LineTracker.rangeChanged +
 * PartialDocumentTrackerHandler): blocks have document lines [l1, l2), HEAD lines [v1, v2) and a
 * changelist. An edit of document lines [s, s + b) touches the blocks with l2 >= s and l1 <= s + b
 * (RangeChangeHandler.sortRanges); they become one dirty block whose changelist is decided by
 * onRangesChanged, and its refresh (BlocksRefresher) gives every part the same changelist
 * (onRangeRefreshed). Untouched blocks shift (onRangeShifted). Lines are unique, so the refresh of
 * the dirty block and a diff of the whole file agree.
 */
class TrackerModel {
  doc: string[];
  blocks: Array<{ v1: number; v2: number; l1: number; l2: number; list: string }> = [];
  damaged = 0;
  constructor(readonly head: string[], public active: string) {
    this.doc = [...head];
  }
  edit(s: number, b: number, lines: string[]): boolean {
    const touched = this.blocks.filter((block) => !(block.l2 < s) && !(block.l1 > s + b));
    const lists = [...new Set(touched.map((block) => block.list))];
    let damaged = false;
    let list: string;
    if (lists.length === 0) list = this.active;
    else if (lists.length === 1) list = lists[0];
    else {
      list = this.active;
      damaged = true;
      this.damaged++;
    }
    const kept = this.blocks.filter((block) => !touched.includes(block));
    this.doc.splice(s, b, ...lines);
    this.blocks = compareLineStatus(text(this.head), text(this.doc)).map((range) => {
      const same = kept.find((block) => block.v1 === range.vcsLine1 && block.v2 === range.vcsLine2);
      return { v1: range.vcsLine1, v2: range.vcsLine2, l1: range.line1, l2: range.line2, list: same ? same.list : list };
    });
    return damaged;
  }
  /** The content committed for a changelist: HEAD with its blocks (undefined: all of them, null: none). */
  commitOf(list: string): string | undefined | null {
    const mine = this.blocks.map((block) => block.list === list);
    if (mine.every(Boolean) && mine.length > 0) return undefined;
    if (!mine.some(Boolean)) return null;
    return headWith(text(this.head), text(this.doc), (index) => mine[index]);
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

describe("D21 #3: random edit sequences against IntelliJ's per-edit tracker (reference model)", () => {
  it("after every edit (one refresh each), every range is in the reference model's changelist; joining two changelists is reported", async () => {
    const violations: string[] = [];
    const counts = { edits: 0, adjacent: 0, merges: 0, splits: 0, reverts: 0, damaged: 0, moves: 0, active: 0, checks: 0 };
    for (let seed = 1; seed <= 24; seed++) {
      fs.rmSync(repo, { recursive: true, force: true });
      const rnd = random(seed);
      const head = Array.from({ length: 14 }, (_, index) => `L${index}`);
      init(text(head));
      openDocument();
      const view = await createView();
      const ids = ["default", view.idOf("Other"), view.idOf("Third")];
      const model = new TrackerModel(head, "default");
      let fresh = 0;
      const token = () => `N${seed}x${fresh++}`;
      for (let step = 0; step < 14; step++) {
        const action = rnd.next();
        const context = `seed ${seed} step ${step}`;
        if (action < 0.12 && model.blocks.length > 0) {
          // Move Lines of one range to a changelist.
          const block = model.blocks[rnd.int(model.blocks.length)];
          const target = ids[rnd.int(ids.length)];
          await view.moveLines([block.l1], target);
          block.list = target;
          counts.moves++;
        } else if (action < 0.16 && model.blocks.length > 0) {
          // Move to Another Changelist of the whole file: every range goes there.
          const target = ids[rnd.int(ids.length)];
          await view.send({ type: "move-to-changelist", filePath: "f.txt", changelistId: target });
          for (const block of model.blocks) block.list = target;
          counts.moves++;
        } else if (action < 0.24) {
          const active = ids[rnd.int(ids.length)];
          await view.send({ type: "set-default-changelist", id: active });
          model.active = active;
          counts.active++;
          continue;
        } else {
          // One edit: next to a range, joining two, reverting part of one, or anywhere.
          const kind = rnd.next();
          let s: number;
          let b: number;
          let lines: string[];
          const blocks = model.blocks;
          if (kind < 0.25 && blocks.length > 0) {
            const block = blocks[rnd.int(blocks.length)];
            s = rnd.next() < 0.5 ? Math.max(0, block.l1 - 1) : Math.min(model.doc.length, block.l2);
            b = s < model.doc.length && rnd.next() < 0.7 ? 1 : 0;
            lines = Array.from({ length: b === 0 ? 1 : rnd.int(3) }, token);
            counts.adjacent++;
          } else if (kind < 0.4 && blocks.length > 1) {
            const at = rnd.int(blocks.length - 1);
            s = blocks[at].l2;
            b = blocks[at + 1].l1 - s;
            lines = Array.from({ length: Math.max(1, b) }, token);
            counts.merges++;
          } else if (kind < 0.65 && blocks.length > 0) {
            // Revert one line of a modified range (a split when it is in the middle), or all of it.
            const block = blocks[rnd.int(blocks.length)];
            if (block.l2 - block.l1 === block.v2 - block.v1 && block.l2 > block.l1 && rnd.next() < 0.85) {
              const offset = rnd.int(block.l2 - block.l1);
              s = block.l1 + offset;
              b = 1;
              lines = [head[block.v1 + offset]];
              counts.splits++;
            } else {
              s = block.l1;
              b = block.l2 - block.l1;
              lines = head.slice(block.v1, block.v2);
              counts.reverts++;
            }
          } else {
            s = rnd.int(model.doc.length + 1);
            b = s < model.doc.length ? rnd.int(Math.min(2, model.doc.length - s) + 1) : 0;
            lines = Array.from({ length: rnd.int(3) }, token);
          }
          if (b === 0 && lines.length === 0) continue;
          const damaged = model.edit(s, b, lines);
          if (damaged) counts.damaged++;
          counts.edits++;
          const before = mocks.info.filter((message) => message === DAMAGED).length;
          write(text(model.doc));
          await view.refresh();
          const notified = mocks.info.filter((message) => message === DAMAGED).length > before;
          if (notified !== damaged) violations.push(`${context}: joined ranges of two changelists: ${damaged}, notified: ${notified}`);
        }
        if (read() !== text(model.doc)) throw new Error(`${context}: the file is not the model's`);
        for (const id of ids) {
          const expected = model.commitOf(id);
          const actual = await view.commitOf(id);
          counts.checks++;
          if (actual !== expected) {
            violations.push(`${context}: ${id} commits ${JSON.stringify(actual)}, the tracker ${JSON.stringify(expected)} ` +
              `(ranges ${JSON.stringify(model.blocks.map((block) => [block.v1, block.v2, block.list]))})`);
            break;
          }
        }
        if (violations.length > 0 && violations.at(-1)!.startsWith(`seed ${seed} `)) break;
      }
      mocks.info = [];
    }
    expect(violations).toEqual([]);
    // The sequences did what they are for (counts of fixed seeds).
    console.log("D21 reference model counts: " + JSON.stringify(counts));
    expect(counts.adjacent).toBeGreaterThan(20);
    expect(counts.merges).toBeGreaterThan(5);
    expect(counts.splits).toBeGreaterThan(5);
    expect(counts.damaged).toBeGreaterThan(2);
    expect(counts.moves).toBeGreaterThan(10);
    expect(counts.active).toBeGreaterThan(5);
  }, 600_000);
});
