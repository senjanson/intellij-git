import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PartialModel, random } from "./d20PartialModel";

// D20 #2 through the Commit view and real Git: the changelists of a file's ranges survive HEAD
// changes (a partial commit from the view, `git commit -p` from the terminal, amend, pull).
// Only APIs that the S20 baseline has too, so that the baseline fails on behaviour.

const executeCommand = vi.fn(async () => undefined);
vi.mock("vscode", () => ({
  window: { showInformationMessage: vi.fn(), showErrorMessage: vi.fn(), showWarningMessage: vi.fn(async () => undefined) },
  commands: { executeCommand },
  workspace: { getConfiguration: () => ({ get: (key: string, fallback?: unknown) => (key === "enableStagingArea" ? false : fallback) }) },
  env: { clipboard: { writeText: vi.fn(), readText: vi.fn() } },
  Uri: {
    file: (fsPath: string) => ({ scheme: "file", fsPath, path: fsPath, toString: () => fsPath }),
    from: (parts: any) => ({ ...parts, toString: () => `${parts.scheme}:${parts.path}?${parts.query}` }),
    joinPath: (...parts: Array<{ fsPath?: string } | string>) => ({
      fsPath: parts.map((part) => (typeof part === "string" ? part : (part.fsPath ?? ""))).join("/"),
    }),
  },
  ViewColumn: { Beside: -2 },
}));

let testRoot: string;
let repo: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
const write = (content: string) => fs.writeFileSync(path.join(repo, "f.txt"), content);
const read = () => fs.readFileSync(path.join(repo, "f.txt"), "utf8");

beforeAll(() => {
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
  });
});

function init(dir: string, head: string): void {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(dir, "f.txt"), head);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
}

beforeEach(() => {
  testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-d20-partial-")));
  repo = path.join(testRoot, "repo");
});

afterEach(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

async function createProvider() {
  const { GitService } = await import("../git/GitService");
  const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
  const service = new GitService(repo);
  const provider: any = new CommitPanelProvider({ fsPath: "/extension" } as any, service);
  const posted: any[] = [];
  provider._postMessage = (message: any) => posted.push(message);
  const send = (message: any) => provider._handleMessage(message);
  const manager = () => provider._getChangelistManager();
  const lists = (): Array<{ id: string; name: string; files: string[]; partial?: string[] }> =>
    [...posted].reverse().find((message) => message.type === "changelists-loaded").changelists;
  const idOf = (name: string) => lists().find((list) => list.name === name)!.id;
  /** ⇧⌘M on the given lines, then the dialog's OK with `changelistId` (the webview sends back the ranges it got). */
  const moveLines = async (lines: number[], changelistId: string) => {
    const editor = { document: { uri: { scheme: "file", fsPath: path.join(repo, "f.txt") }, getText: () => read() } };
    await provider.moveLinesToAnotherChangelist(editor, new Set(lines));
    const dialog = [...posted].reverse().find((message) => message.type === "show-move-lines-dialog");
    posted.length = 0;
    await send({ type: "changelist-move-lines", filePath: "f.txt", ranges: dialog.ranges, changelistId });
  };
  /**
   * What a commit of these changelists would commit of f.txt: undefined all of it, null nothing,
   * else the content. The view includes the file when it shows in one of them (as its changelist
   * or partially, from the last refresh).
   */
  const commitOf = async (ids: string[]): Promise<string | undefined | null> => {
    if (!lists().some((list) => ids.includes(list.id) && (list.files.includes("f.txt") || (list.partial ?? []).includes("f.txt")))) return null;
    const result = await provider._changesToCommit(service, ["f.txt"], { "f.txt": ids });
    // D22-B: the content is the bytes committed (HEAD's encoding); these files are UTF-8.
    if (result.partial?.["f.txt"] !== undefined) return Buffer.from(result.partial["f.txt"]).toString("utf8");
    return result.only?.includes("f.txt") ? undefined : null;
  };
  await send({ type: "webview-ready" });
  return { provider, service, posted, send, manager, lists, idOf, moveLines, commitOf };
}

/** `git commit -p` (or --amend) from the terminal: the index gets `content` for f.txt, the working file stays. */
function terminalCommit(content: string, amend = false): void {
  const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: repo, input: content, encoding: "utf8" }).trim();
  git(repo, "update-index", "--cacheinfo", `100644,${blob},f.txt`);
  git(repo, "commit", "-q", "--allow-empty", ...(amend ? ["--amend", "--no-edit"] : ["-m", "terminal"]));
}

describe("D20 partial changelists through the Commit view (real Git)", () => {
  const HEAD = "a\nb\nc\nd\ne\nf\ng\nh\n";
  const LOCAL = "NEW\na\nb\nc\nd\ne\nf\nG\nh\n";

  async function reviewSetup() {
    init(repo, HEAD);
    write(LOCAL);
    const view = await createProvider();
    await view.send({ type: "changelist-create", name: "Other" });
    const other = view.idOf("Other");
    // The range at the end ("g" → "G", line 7) goes to Other; "NEW" stays in Changes.
    await view.moveLines([7], other);
    expect(view.lists().find((list) => list.name === "Other")!.partial).toEqual(["f.txt"]);
    return { ...view, other };
  }

  it("review case: committing Changes' new first line leaves the range at the end in Other", async () => {
    const view = await reviewSetup();
    await view.send({ type: "commit", message: "default part", amend: false, changes: ["f.txt"], partial: { "f.txt": ["default"] } });
    expect(git(repo, "show", "HEAD:f.txt")).toBe("NEW\na\nb\nc\nd\ne\nf\ng\nh\n");
    // The refresh after the commit: the remaining range is Other's, the file is Other's only.
    const lists = view.lists();
    expect(lists.find((list) => list.name === "Other")!.files).toEqual(["f.txt"]);
    expect(lists.find((list) => list.name === "Changes")!.files).toEqual([]);
    expect(await view.commitOf(["default"])).toBeNull();
    expect(await view.commitOf([view.other])).toBeUndefined();
  });

  it("a commit from the terminal of the new first line: the range at the end stays in Other", async () => {
    const view = await reviewSetup();
    terminalCommit("NEW\n" + HEAD);
    await view.send({ type: "fetch-status" });
    expect(view.lists().find((list) => list.name === "Other")!.files).toEqual(["f.txt"]);
    expect(await view.commitOf(["default"])).toBeNull();
  });

  it("a commit of Changes right after a terminal commit (no refresh in between) commits Changes' lines only", async () => {
    init(repo, HEAD);
    write("NEW\na\nB\nc\nd\ne\nf\nG\nh\n");
    const view = await createProvider();
    await view.send({ type: "changelist-create", name: "Other" });
    const other = view.idOf("Other");
    await view.moveLines([7], other);
    // The new first line is committed from the terminal: HEAD gains a line before both ranges.
    terminalCommit("NEW\n" + HEAD);
    await view.send({ type: "commit", message: "changes", amend: false, changes: ["f.txt"], partial: { "f.txt": ["default"] } });
    expect(git(repo, "show", "HEAD:f.txt")).toBe("NEW\na\nB\nc\nd\ne\nf\ng\nh\n");
    expect(read()).toBe("NEW\na\nB\nc\nd\ne\nf\nG\nh\n");
    expect(view.lists().find((list) => list.name === "Other")!.files).toEqual(["f.txt"]);
  });

  it("amend from the terminal and pull keep the range's changelist", async () => {
    // A remote with an upstream clone that adds lines at the top.
    const origin = path.join(testRoot, "origin.git");
    git(testRoot, "init", "-q", "--bare", "-b", "main", origin);
    init(repo, HEAD);
    git(repo, "remote", "add", "origin", origin);
    git(repo, "push", "-q", "-u", "origin", "main");
    const upstream = path.join(testRoot, "upstream");
    git(testRoot, "clone", "-q", origin, upstream);
    fs.writeFileSync(path.join(upstream, "f.txt"), "top 1\ntop 2\n" + HEAD);
    git(upstream, "commit", "-qam", "upstream");
    git(upstream, "push", "-q");
    write("a\nB\nc\nd\ne\nf\nG\nh\n");
    const view = await createProvider();
    await view.send({ type: "changelist-create", name: "Other" });
    const other = view.idOf("Other");
    await view.moveLines([6], other);
    // Update Project with stash: stash, pull, unstash.
    git(repo, "stash", "-q");
    git(repo, "pull", "-q", "--ff-only");
    git(repo, "stash", "pop", "-q");
    expect(read()).toBe("top 1\ntop 2\na\nB\nc\nd\ne\nf\nG\nh\n");
    await view.send({ type: "fetch-status" });
    expect(await view.commitOf([other])).toBe("top 1\ntop 2\na\nb\nc\nd\ne\nf\nG\nh\n");
    expect(await view.commitOf(["default"])).toBe("top 1\ntop 2\na\nB\nc\nd\ne\nf\ng\nh\n");
    // Amend the pulled commit from the terminal with one more line on top (the old HEAD blob is unreachable).
    terminalCommit("top 0\ntop 1\ntop 2\n" + HEAD, true);
    write("top 0\n" + read());
    await view.send({ type: "fetch-status" });
    expect(await view.commitOf([other])).toBe("top 0\ntop 1\ntop 2\na\nb\nc\nd\ne\nf\nG\nh\n");
    expect(view.lists().find((list) => list.name === "Other")!.partial).toEqual(["f.txt"]);
  });

  it("Move Lines whose dialog opened before a commit from the terminal moves the range the dialog showed", async () => {
    init(repo, HEAD);
    write(LOCAL);
    const view = await createProvider();
    await view.send({ type: "changelist-create", name: "Other" });
    const other = view.idOf("Other");
    // ⇧⌘M on line 7 ("G"): the dialog gets the range of this HEAD.
    const editor = { document: { uri: { scheme: "file", fsPath: path.join(repo, "f.txt") }, getText: () => read() } };
    await view.provider.moveLinesToAnotherChangelist(editor, new Set([7]));
    const dialog = [...view.posted].reverse().find((message) => message.type === "show-move-lines-dialog");
    // Before its OK, the new first line is committed from the terminal: HEAD's lines move down by one.
    terminalCommit("NEW\n" + HEAD);
    await view.send({ type: "changelist-move-lines", filePath: "f.txt", ranges: dialog.ranges, changelistId: other });
    expect(view.lists().find((list) => list.name === "Other")!.files).toEqual(["f.txt"]);
    expect(await view.commitOf([other])).toBeUndefined();
  });

  it("an edit inside the range keeps it in its changelist", async () => {
    const view = await reviewSetup();
    write(LOCAL.replace("G\n", "G edited\nmore\n"));
    await view.send({ type: "fetch-status" });
    expect(view.lists().find((list) => list.name === "Other")!.partial).toEqual(["f.txt"]);
    expect(await view.commitOf([view.other])).toBe("a\nb\nc\nd\ne\nf\nG edited\nmore\nh\n");
    expect(await view.commitOf(["default"])).toBe("NEW\na\nb\nc\nd\ne\nf\ng\nh\n");
  });

  it("upgrades data saved without a HEAD version, and falls back to the content when the recorded HEAD version is gone", async () => {
    init(repo, "x\na\nx\nb\nx\n");
    write("X\na\nX\nb\nX\n");
    const store = path.join(repo, ".git", "intellij-git");
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(path.join(store, "changelists.json"), JSON.stringify([
      { id: "default", name: "Changes", isDefault: true, files: ["f.txt"] },
      { id: "other", name: "Other", isDefault: false, files: [] },
      { id: "third", name: "Third", isDefault: false, files: [] },
    ]));
    const blobId = git(repo, "rev-parse", "HEAD:f.txt").trim();
    // D19 data (HEAD line, no version), D18 data (occurrence only), and a key of a pruned HEAD version.
    fs.writeFileSync(path.join(store, "changelist-ranges.json"), JSON.stringify({
      "f.txt": [
        { list: "other", vcs: "x", current: "X", vcsLine1: 2 },
        { list: "third", vcs: "x", current: "X", vcsLine1: 77, occurrence: 2, base: "0123456789abcdef0123456789abcdef01234567" },
      ],
    }));
    const view = await createProvider();
    expect(await view.commitOf(["other"])).toBe("x\na\nX\nb\nx\n");
    expect(await view.commitOf(["third"])).toBe("x\na\nx\nb\nX\n");
    expect(await view.commitOf(["default"])).toBe("X\na\nx\nb\nx\n");
    // Recorded for the current HEAD version now (D21: as the file's tracker state, which also
    // records the range of the file's own changelist, "@file").
    const saved = JSON.parse(fs.readFileSync(path.join(store, "changelist-ranges.json"), "utf8"))["f.txt"]
      .filter((range: any) => range.list !== "@file");
    expect(saved.map((range: any) => [range.list, range.vcsLine1, range.base])).toEqual([["other", 2, blobId], ["third", 4, blobId]]);
    // A D18 entry (occurrence only) still names the n-th same range.
    fs.writeFileSync(path.join(store, "changelist-ranges.json"), JSON.stringify({ "f.txt": [{ list: "other", vcs: "x", current: "X", occurrence: 1 }] }));
    const reloaded = await createProvider();
    expect(await reloaded.commitOf(["other"])).toBe("x\na\nX\nb\nx\n");
  });
});

describe("D20 partial changelists through the Commit view: random sequences (real Git)", () => {
  /**
   * The random model of d20Partial.test with real Git and the Commit view: Move Lines (⇧⌘M and
   * the dialog's OK), commits of changelists from the view, terminal commits and amends, pull
   * (HEAD and the working file gain U lines), edits, rollbacks and new changes, with refreshes in
   * between or not. After each step: what a commit of each changelist would commit of the file
   * (`_changesToCommit`) is exactly that changelist's ranges, and the view shows the file in the
   * changelists that have ranges of it.
   */
  it("keeps the changelists of the remaining ranges (15 seeds × 12 steps)", async () => {
    let checks = 0;
    for (let seed = 1; seed <= 15; seed++) {
      fs.rmSync(repo, { recursive: true, force: true });
      const rnd = random(1000 + seed);
      const model = new PartialModel(rnd, 4 + rnd.int(4));
      init(repo, model.headText);
      for (let made = 0; made < 5; made++) model.addChange("default");
      write(model.localText);
      const view = await createProvider();
      await view.send({ type: "changelist-create", name: "Other" });
      await view.send({ type: "changelist-create", name: "Third" });
      const ids: Record<string, string> = { default: "default", other: view.idOf("Other"), third: view.idOf("Third") };
      const names = Object.keys(ids);
      const log: string[] = [];
      /**
       * D21: the file has a tracker state while its ranges are in several changelists: a new change
       * then goes to the active changelist (PartialLocalLineStatusTracker onRangesChanged with no
       * range touched), not to the file's own. D21b: the file is in no editor, so the tracker is
       * released as soon as a refresh finds its ranges in one changelist
       * (LineStatusTrackerManager.checkIfTrackerCanBeReleased): from then on a new change is the file's.
       */
      let tracked = false;
      const partial = () => new Set(model.ranges().map((range) => model.lists.get(model.blockOf(range)))).size > 1;
      const refreshed = () => {
        if (!partial()) tracked = false;
      };
      const check = async () => {
        await view.send({ type: "fetch-status" });
        refreshed();
        for (const name of names) {
          const content = await view.commitOf([ids[name]]);
          // An unchanged file is in no changelist: nothing of it is committed.
          const expected = model.ranges().length === 0 ? null : model.expectedCommit(new Set([name]));
          expect({ list: name, content }).toEqual({ list: name, content: expected });
          checks++;
        }
        const shown = view.lists();
        for (const name of names) {
          const list = shown.find((candidate) => candidate.id === ids[name])!;
          const hasRanges = [...model.lists.values()].includes(name);
          expect({ list: name, shown: list.files.includes("f.txt") || (list.partial ?? []).includes("f.txt") })
            .toEqual({ list: name, shown: hasRanges });
        }
      };
      try {
        for (let step = 0; step < 12; step++) {
          const blocks = [...model.lists.keys()];
          const op = rnd.int(8);
          log.push(`step ${step} op ${op} HEAD=${JSON.stringify(model.headText)} local=${JSON.stringify(model.localText)} lists=${JSON.stringify([...model.lists])}`);
          if (op <= 1 && blocks.length > 0) {
            const picked = blocks.filter(() => rnd.next() < 0.5);
            if (picked.length === 0) continue;
            const target = rnd.pick(names);
            const lines = model.ranges().filter((range) => picked.includes(model.blockOf(range)))
              .map((range) => range.line1);
            await view.moveLines(lines, ids[target]);
            for (const block of picked) model.lists.set(block, target);
            // The move refreshes the view: a file whose ranges all went to one changelist is released.
            tracked = partial();
          } else if (op === 2) {
            const included = names.filter(() => rnd.next() < 0.5);
            if (included.length === 0) included.push("default");
            // The view includes the file when an included changelist has some of its ranges.
            const expected = model.expectedCommit(new Set(included));
            if (expected === null || model.ranges().length === 0) continue;
            view.posted.length = 0;
            await view.send({ type: "commit", message: `commit ${included}`, amend: false, changes: ["f.txt"], partial: { "f.txt": included.map((name) => ids[name]) } });
            expect(view.posted.filter((message) => message.type === "commit-error")).toEqual([]);
            expect(git(repo, "show", "HEAD:f.txt")).toBe(expected ?? model.localText);
            model.committed(blocks.filter((block) => included.includes(model.lists.get(block)!)), expected ?? model.localText);
            refreshed(); // the commit refreshes the view
          } else if (op === 3 || op === 4) {
            const chosen = blocks.filter(() => rnd.next() < 0.4);
            const text = model.withBlocks(chosen);
            terminalCommit(text, op === 4);
            model.committed(chosen, text);
          } else if (op === 5) {
            const { head, local } = model.pull();
            terminalCommit(head);
            write(local);
          } else if (op === 6 && blocks.length > 0) {
            if (rnd.next() < 0.5) model.editChange(rnd.pick(blocks));
            else model.revert(rnd.pick(blocks));
            write(model.localText);
          } else {
            // A new change belongs to the file's changelist (the active one when it has none) — or,
            // when the file has a tracker state, to the active changelist (D21, IntelliJ).
            await view.send({ type: "fetch-status" });
            refreshed();
            const owner = tracked ? "default" : view.lists().find((list) => list.files.includes("f.txt"))?.id ?? "default";
            model.addChange(names.find((name) => ids[name] === owner)!);
            write(model.localText);
          }
          if (!model.shapeOk()) break;
          // A refresh only now and then: several HEAD changes may pass between two.
          if (rnd.next() < 0.5) await check();
        }
        if (model.shapeOk()) await check();
      } catch (error) {
        throw new Error(`seed ${seed}: ${(error as Error).message}\n${log.slice(-6).join("\n")}\nstatus: ${JSON.stringify(git(repo, "status", "--porcelain"))}`);
      }
    }
    // Not vacuous: about 100 refreshes of 3 changelists each (the count is deterministic: fixed seeds).
    expect(checks).toBeGreaterThan(200);
  }, 240_000);
});
