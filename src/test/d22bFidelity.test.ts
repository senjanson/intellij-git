import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { compareLineStatus } from "../git/lineStatusRanges";
import { encodeAs, fileUri, openDocument, resetState, state, type FakeDocument } from "./d22bVscode";

// D22-B [P1] + invariant I4 (content keeps its bytes): every path that writes a file's content into
// the index, a blob or the working tree keeps every byte the user did not select — encoding, byte
// order mark, line terminators, the end of the file — or refuses and says so.
// Real Git, byte for byte, for Latin-1, GBK, UTF-8 with and without BOM, CRLF, no final newline
// and UTF-16 LE, through the three chains:
//   1. a partial commit (changelists: one range in Changes, one in Other; Changes committed);
//   2. the editor's change markers: Stage of the marker's range, and the Staged ↔ Local diff's
//      "Stage" of the selected lines;
//   3. the Commit view's line staging: Stage Lines and the hunk's Stage.
// The report's case: an unchanged "café" of a Latin-1 file became 636166efbfbd0a in the commit.

vi.mock("vscode", async () => (await import("./d22bVscode")).vscodeMock);

let testRoot: string;
let repo: string;
const FILE = () => path.join(repo, "f.txt");
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
const gitBytes = (...args: string[]) => execFileSync("git", args, { cwd: repo });
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

beforeAll(() => {
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
  });
});

beforeEach(() => {
  resetState();
  testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-d22b-")));
  repo = path.join(testRoot, "repo");
  fs.mkdirSync(repo);
  git("init", "-q", "-b", "main");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
});

afterEach(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

interface Scenario {
  name: string;
  /** VS Code's name of the file's encoding (its document's). */
  encoding: string;
  eol: string;
  finalNewline: boolean;
  /** Non-ASCII text in lines nobody selects (line 0, 2 and 10) and in the changed lines. */
  special: string;
  /** The range committed / staged: A (line 1) or B (line 12, or the last line without newline). */
  select: "A" | "B";
  /** Git takes the file as binary: the Commit view has no lines to stage. */
  binaryForGit?: boolean;
}

const SCENARIOS: Scenario[] = [
  { name: "Latin-1 (ISO 8859-1)", encoding: "iso88591", eol: "\n", finalNewline: true, special: "café", select: "A" },
  { name: "GBK", encoding: "gbk", eol: "\n", finalNewline: true, special: "中文", select: "A" },
  { name: "UTF-8 with BOM", encoding: "utf8bom", eol: "\n", finalNewline: true, special: "naïve ✓", select: "A" },
  { name: "UTF-8 without BOM", encoding: "utf8", eol: "\n", finalNewline: true, special: "naïve ✓", select: "A" },
  { name: "CRLF", encoding: "utf8", eol: "\r\n", finalNewline: true, special: "crlf é", select: "A" },
  { name: "no final newline", encoding: "utf8", eol: "\n", finalNewline: false, special: "end é", select: "B" },
  { name: "UTF-16 LE", encoding: "utf16le", eol: "\n", finalNewline: true, special: "ü 中", select: "A", binaryForGit: true },
];

/** The file's lines: HEAD's, and the local ones (range A is line 1, range B line 12 or the last line). */
function linesOf(scenario: Scenario): { head: string[]; local: string[]; a: number; b: number } {
  const head = Array.from({ length: 14 }, (_, line) => (line === 0 || line === 2 || line === 10 ? `${scenario.special} ${line}` : String.fromCharCode(0x61 + line)));
  const b = scenario.finalNewline ? 12 : 13;
  const local = head.map((line, index) => (index === 1 ? `A ${scenario.special}` : index === b ? `${line.toUpperCase()} ${scenario.special}` : line));
  return { head, local, a: 1, b };
}

/** The bytes of one line (its terminator included) in the scenario's encoding, without a byte order mark. */
function lineBytes(scenario: Scenario, line: string, last: boolean): Buffer {
  const text = line + (last && !scenario.finalNewline ? "" : scenario.eol);
  const bytes = encodeAs(text, scenario.encoding);
  const mark = scenario.encoding === "utf8bom" ? 3 : scenario.encoding.startsWith("utf16") ? 2 : 0;
  return bytes.subarray(mark);
}

function markOf(scenario: Scenario): Buffer {
  return scenario.encoding === "utf8bom" ? Buffer.from([0xef, 0xbb, 0xbf]) : scenario.encoding === "utf16le" ? Buffer.from([0xff, 0xfe]) : Buffer.alloc(0);
}

/** The file of these lines, byte for byte: the mark, then each line's own bytes. */
function fileBytes(scenario: Scenario, lines: string[]): Buffer {
  return Buffer.concat([markOf(scenario), ...lines.map((line, index) => lineBytes(scenario, line, index === lines.length - 1))]);
}

/** HEAD with the selected range's line replaced by the local line: every other byte is HEAD's. */
function expectedBytes(scenario: Scenario): Buffer {
  const { head, local, a, b } = linesOf(scenario);
  const selected = scenario.select === "A" ? a : b;
  return fileBytes(scenario, head.map((line, index) => (index === selected ? local[index] : line)));
}

/** A repository whose HEAD has the scenario's file; the working file has both ranges changed; its editor is open. */
function setUp(scenario: Scenario): FakeDocument {
  const { head, local } = linesOf(scenario);
  fs.writeFileSync(FILE(), fileBytes(scenario, head));
  git("add", "-A");
  git("commit", "-qm", "init");
  fs.writeFileSync(FILE(), fileBytes(scenario, local));
  state.configuredEncoding = scenario.encoding === "utf8bom" ? "utf8" : scenario.encoding;
  return openDocument(FILE(), scenario.encoding);
}

async function createView() {
  const { GitService } = await import("../git/GitService");
  const { CommitPanelProvider } = await import("../providers/CommitPanelProvider");
  const service = new GitService(repo);
  const provider: any = new CommitPanelProvider({ fsPath: "/extension" } as any, service);
  const posted: any[] = [];
  provider._postMessage = (message: any) => posted.push(message);
  const send = (message: any) => provider._handleMessage(message);
  const lists = (): Array<{ id: string; name: string; files: string[]; partial?: string[] }> =>
    [...posted].reverse().find((message) => message.type === "changelists-loaded").changelists;
  await send({ type: "webview-ready" });
  return { provider, service, posted, send, lists };
}

/** ⇧⌘M on `line` with the editor's text, then OK in the dialog with Other. */
async function moveLineToOther(view: Awaited<ReturnType<typeof createView>>, document: FakeDocument, line: number): Promise<void> {
  await view.send({ type: "changelist-create", name: "Other" });
  const other = view.lists().find((list) => list.name === "Other")!.id;
  await view.provider.moveLinesToAnotherChangelist({ document }, new Set([line]));
  const dialog = [...view.posted].reverse().find((message) => message.type === "show-move-lines-dialog");
  expect(dialog, "the Move Lines dialog").toBeDefined();
  await view.send({ type: "changelist-move-lines", filePath: "f.txt", ranges: dialog.ranges, changelistId: other });
}

/** The change markers of the file (LineStatusMarkers, in staging-area mode) for the real repository. */
async function markers() {
  const { GitService } = await import("../git/GitService");
  const { LineStatusMarkers } = await import("../providers/LineStatusMarkers");
  const service = new GitService(repo);
  const instance: any = Object.create(LineStatusMarkers.prototype);
  Object.assign(instance, {
    _controls: new Map([[repo, {}]]),
    _tracked: new Map([[FILE(), Promise.resolve(true)]]),
    _enabled: true,
    _host: { manager: { getGitServiceByRoot: () => service }, onIndexChanged: () => undefined },
  });
  return { instance, service };
}

/** The Commit view's hunks of a diff, as its webview parses them (commit-panel parseHunks). */
function webviewHunks(diffText: string): Array<{ patch: string; lines: Array<{ type: "add" | "del" | "ctx"; num: number }> }> {
  const hunks: Array<{ patch: string; lines: Array<{ type: "add" | "del" | "ctx"; num: number }> }> = [];
  if (!diffText.trim()) return hunks;
  const lines = diffText.split("\n");
  const header: string[] = [];
  let i = 0;
  while (i < lines.length && !lines[i].startsWith("@@")) header.push(lines[i++]);
  while (i < lines.length) {
    const headerLine = lines[i];
    if (!headerLine.startsWith("@@")) { i++; continue; }
    const raw = [headerLine];
    const parsed: Array<{ type: "add" | "del" | "ctx"; num: number }> = [];
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(headerLine)!;
    let oldNum = Number(match[1]);
    let newNum = Number(match[2]);
    i++;
    while (i < lines.length && !lines[i].startsWith("@@")) {
      const line = lines[i];
      if (line === "" && i === lines.length - 1) { i++; break; }
      if (line.startsWith("diff --git")) break;
      raw.push(line);
      if (line.startsWith("+")) parsed.push({ type: "add", num: newNum++ });
      else if (line.startsWith("-")) parsed.push({ type: "del", num: oldNum++ });
      else if (!line.startsWith("\\")) { oldNum++; newNum++; parsed.push({ type: "ctx", num: oldNum - 1 }); }
      i++;
    }
    hunks.push({ patch: header.join("\n") + "\n" + raw.join("\n") + "\n", lines: parsed });
  }
  return hunks;
}

describe.each(SCENARIOS)("D22-B I4, $name: what was not selected keeps its bytes", (scenario) => {
  it("partial commit: Changes is committed, Other's range and every unchanged byte stay HEAD's", async () => {
    const document = setUp(scenario);
    const local = fs.readFileSync(FILE());
    const view = await createView();
    const { a, b } = linesOf(scenario);
    await moveLineToOther(view, document, scenario.select === "A" ? b : a);
    await view.send({ type: "commit", message: "part", amend: false, changes: ["f.txt"], partial: { "f.txt": ["default"] }, skipCommitChecks: true });
    expect(state.errors).toEqual([]);
    expect(git("log", "--format=%s", "-1")).toBe("part\n");
    expect(hex(gitBytes("cat-file", "blob", "HEAD:f.txt"))).toBe(hex(expectedBytes(scenario)));
    expect(hex(fs.readFileSync(FILE())), "the working file is not touched").toBe(hex(local));
  });

  it("change markers: Stage of the marker's range writes HEAD's bytes with that line only", async () => {
    const document = setUp(scenario);
    const { instance } = await markers();
    const target = await instance._target(fileUri(FILE()));
    const ranges = compareLineStatus(target.vcsText, document.getText());
    expect(ranges).toHaveLength(2);
    await instance._stage({ ...target, ranges, index: scenario.select === "A" ? 0 : 1 });
    expect(state.errors).toEqual([]);
    expect(hex(gitBytes("cat-file", "blob", ":f.txt"))).toBe(hex(expectedBytes(scenario)));
  });

  it("change markers: the Staged ↔ Local diff's Stage of the selected lines writes those lines only", async () => {
    const document = setUp(scenario);
    const { instance } = await markers();
    const { GitFileContentProvider } = await import("../providers/GitFileContentProvider");
    const { STAGE_DIFF_ACTIONS } = await import("../providers/LineStatusMarkers");
    const vscode: any = await import("vscode");
    const { a, b } = linesOf(scenario);
    const line = scenario.select === "A" ? a : b;
    state.activeTab = { input: new vscode.TabInputTextDiff(GitFileContentProvider.createUri("f.txt", "__index__", repo), document.uri) };
    state.activeEditor = { document, selections: [new vscode.Selection(new vscode.Position(line, 0), new vscode.Position(line, 1))] };
    await instance.runStageDiffAction(STAGE_DIFF_ACTIONS.find((action) => action.command === "intellijGit.diff.stageSelected"));
    expect(state.errors).toEqual([]);
    expect(hex(gitBytes("cat-file", "blob", ":f.txt"))).toBe(hex(expectedBytes(scenario)));
  });

  it("Commit view: Stage Lines of the range's lines writes them only (or refuses a file Git takes as binary)", async () => {
    setUp(scenario);
    const view = await createView();
    const diffText = await view.service.getWorkingDiff("f.txt", false);
    const hunks = webviewHunks(diffText);
    const before = hex(gitBytes("cat-file", "blob", ":f.txt"));
    const hunk = scenario.binaryForGit ? 0 : scenario.select === "A" ? 0 : hunks.length - 1;
    const lineRefs = (hunks[hunk]?.lines ?? []).filter((line) => line.type !== "ctx").map((line) => `${hunk}:${line.type}:${line.num}`);
    await view.send({ type: "stage-lines", filePath: "f.txt", lineRefs: scenario.binaryForGit ? ["0:add:2"] : lineRefs, expectedDiff: diffText, requestId: 7 });
    if (scenario.binaryForGit) {
      expect(state.errors.join("\n")).toMatch(/Git takes f\.txt as binary/);
      expect(hex(gitBytes("cat-file", "blob", ":f.txt")), "nothing staged").toBe(before);
      return;
    }
    expect(state.errors).toEqual([]);
    expect(hex(gitBytes("cat-file", "blob", ":f.txt"))).toBe(hex(expectedBytes(scenario)));
  });

  it("Commit view: Stage of the range's hunk writes Git's bytes of that hunk (the webview has it as UTF-8 text)", async () => {
    setUp(scenario);
    const view = await createView();
    const diffText = await view.service.getWorkingDiff("f.txt", false);
    const hunks = webviewHunks(diffText);
    const before = hex(gitBytes("cat-file", "blob", ":f.txt"));
    const patch = scenario.binaryForGit ? diffText : hunks[scenario.select === "A" ? 0 : hunks.length - 1].patch;
    if (!scenario.binaryForGit) expect(hunks).toHaveLength(2);
    await view.send({ type: "stage-hunk", path: "f.txt", patch, requestId: 8 });
    if (scenario.binaryForGit) {
      expect(state.errors.join("\n")).toMatch(/Git takes f\.txt as binary/);
      expect(hex(gitBytes("cat-file", "blob", ":f.txt")), "nothing staged").toBe(before);
      return;
    }
    expect(state.errors).toEqual([]);
    expect(hex(gitBytes("cat-file", "blob", ":f.txt"))).toBe(hex(expectedBytes(scenario)));
  });
});

describe("D22-B I4: what cannot be done without changing bytes is refused, and nothing is written", () => {
  const latin1 = SCENARIOS[0];

  it("the report's case: a Latin-1 file whose editor reads it as UTF-8 — the partial commit is refused, HEAD stays", async () => {
    const { head, local } = linesOf(latin1);
    fs.writeFileSync(FILE(), fileBytes(latin1, head));
    git("add", "-A");
    git("commit", "-qm", "init");
    fs.writeFileSync(FILE(), fileBytes(latin1, local));
    const headBefore = git("rev-parse", "HEAD");
    const document = openDocument(FILE(), "utf8"); // "café" shows as "caf�"
    const view = await createView();
    await moveLineToOther(view, document, 12);
    await view.send({ type: "commit", message: "part", amend: false, changes: ["f.txt"], partial: { "f.txt": ["default"] }, skipCommitChecks: true });
    expect(state.errors.join("\n")).toMatch(/Cannot commit only some changes of f\.txt: .*not valid UTF-8 text/);
    expect(git("rev-parse", "HEAD"), "no commit").toBe(headBefore);
    expect(hex(gitBytes("cat-file", "blob", "HEAD:f.txt"))).toContain("636166e9"); // café, as it was
  });

  it("the change markers' Stage of such a file is refused; the index keeps its bytes", async () => {
    const { head, local } = linesOf(latin1);
    fs.writeFileSync(FILE(), fileBytes(latin1, head));
    git("add", "-A");
    git("commit", "-qm", "init");
    fs.writeFileSync(FILE(), fileBytes(latin1, local));
    const document = openDocument(FILE(), "utf8");
    const before = hex(gitBytes("cat-file", "blob", ":f.txt"));
    const { instance } = await markers();
    const target = await instance._target(fileUri(FILE()));
    const ranges = compareLineStatus(target.vcsText, document.getText());
    await instance._stage({ ...target, ranges, index: 0 });
    expect(state.errors.join("\n")).toMatch(/Failed to Stage Files.*not valid UTF-8 text|not valid UTF-8 text/);
    expect(hex(gitBytes("cat-file", "blob", ":f.txt"))).toBe(before);
  });

  it("Rollback of a marker's range of such a file is refused: the document and the file stay", async () => {
    const { head, local } = linesOf(latin1);
    fs.writeFileSync(FILE(), fileBytes(latin1, head));
    git("add", "-A");
    git("commit", "-qm", "init");
    fs.writeFileSync(FILE(), fileBytes(latin1, local));
    const document = openDocument(FILE(), "utf8");
    const text = document.getText();
    const { instance } = await markers();
    const target = await instance._target(fileUri(FILE()));
    await instance._rollback({ ...target, ranges: compareLineStatus(target.vcsText, text), index: 0 });
    expect(state.errors.join("\n")).toMatch(/Nothing was rolled back: .*not valid UTF-8 text/);
    expect(document.getText()).toBe(text);
    expect(hex(fs.readFileSync(FILE()))).toBe(hex(fileBytes(latin1, local)));
  });

  it("GBK: a character GBK has no bytes for in the staged line is refused (VS Code would write \"?\")", async () => {
    const gbk = SCENARIOS[1];
    const document = setUp(gbk);
    document.text = document.text.replace(`A ${gbk.special}`, "A 😀");
    document.dirty = true;
    const before = hex(gitBytes("cat-file", "blob", ":f.txt"));
    const { instance } = await markers();
    const target = await instance._target(fileUri(FILE()));
    await instance._stage({ ...target, ranges: compareLineStatus(target.vcsText, document.getText()), index: 0 });
    expect(state.errors.join("\n")).toMatch(/cannot hold/);
    expect(hex(gitBytes("cat-file", "blob", ":f.txt"))).toBe(before);
  });

  it("Git's attributes would change bytes on the way (f.txt normalized to LF while HEAD has CRLF): partial commit and Stage are refused", async () => {
    const crlf = SCENARIOS[4];
    setUp(crlf);
    fs.writeFileSync(path.join(repo, ".gitattributes"), "f.txt text\n");
    git("add", ".gitattributes");
    git("commit", "-qm", "attributes");
    const document = openDocument(FILE(), "utf8");
    const headBefore = git("rev-parse", "HEAD");
    const view = await createView();
    await moveLineToOther(view, document, 12);
    await view.send({ type: "commit", message: "part", amend: false, changes: ["f.txt"], partial: { "f.txt": ["default"] }, skipCommitChecks: true });
    expect(state.errors.join("\n")).toMatch(/Git's attributes for f\.txt/);
    expect(git("rev-parse", "HEAD")).toBe(headBefore);
    state.errors = [];
    const indexBefore = hex(gitBytes("cat-file", "blob", ":f.txt"));
    const { instance } = await markers();
    const target = await instance._target(fileUri(FILE()));
    await instance._stage({ ...target, ranges: compareLineStatus(target.vcsText, document.getText()), index: 0 });
    expect(state.errors.join("\n")).toMatch(/Git's attributes for f\.txt/);
    expect(hex(gitBytes("cat-file", "blob", ":f.txt"))).toBe(indexBefore);
  });

  it("a lone carriage return (VS Code ends a line there, Git does not): the partial commit is refused", async () => {
    const utf8 = SCENARIOS[3];
    const { head, local } = linesOf(utf8);
    fs.writeFileSync(FILE(), fileBytes(utf8, head.map((line, index) => (index === 5 ? "f\rF" : line))));
    git("add", "-A");
    git("commit", "-qm", "init");
    fs.writeFileSync(FILE(), fileBytes(utf8, local.map((line, index) => (index === 5 ? "f\rF" : line))));
    const document = openDocument(FILE(), "utf8");
    const headBefore = git("rev-parse", "HEAD");
    const view = await createView();
    await moveLineToOther(view, document, 13);
    await view.send({ type: "commit", message: "part", amend: false, changes: ["f.txt"], partial: { "f.txt": ["default"] }, skipCommitChecks: true });
    expect(state.errors.join("\n")).toMatch(/carriage return/);
    expect(git("rev-parse", "HEAD")).toBe(headBefore);
  });

  it("Rollback in a document VS Code normalized (lines separated both ways on disk) is refused rather than saving them all the same", async () => {
    const utf8 = SCENARIOS[3];
    const head = ["a\r\n", "b\n", "c\r\n", "d\n"].join("");
    fs.writeFileSync(FILE(), head);
    git("add", "-A");
    git("commit", "-qm", "init");
    fs.writeFileSync(FILE(), ["a\r\n", "B\n", "c\r\n", "d\n"].join(""));
    const document = openDocument(FILE(), utf8.encoding); // its text has one separator
    const { instance } = await markers();
    const target = await instance._target(fileUri(FILE()));
    await instance._rollback({ ...target, ranges: compareLineStatus(target.vcsText, document.getText()), index: 0 });
    expect(state.errors.join("\n")).toMatch(/separated in more than one way/);
    expect(fs.readFileSync(FILE(), "latin1")).toBe(["a\r\n", "B\n", "c\r\n", "d\n"].join(""));
  });

  it("lines separated both ways keep their own terminators when a line is staged and when one is deleted", async () => {
    const head = ["a\r\n", "b\n", "c\r\n", "d\n", "e\r\n"].join("");
    fs.writeFileSync(FILE(), head);
    git("add", "-A");
    git("commit", "-qm", "init");
    // The editor's document: one separator (VS Code's text model), "b" deleted and "d" changed.
    fs.writeFileSync(FILE(), "a\r\nc\r\nD\r\ne\r\n");
    const document = openDocument(FILE(), "utf8");
    const { instance } = await markers();
    let target = await instance._target(fileUri(FILE()));
    await instance._stage({ ...target, ranges: compareLineStatus(target.vcsText, document.getText()), index: 0 }); // the deletion of "b"
    expect(gitBytes("cat-file", "blob", ":f.txt").toString("latin1")).toBe("a\r\nc\r\nd\ne\r\n");
    target = await instance._target(fileUri(FILE()));
    await instance._stage({ ...target, ranges: compareLineStatus(target.vcsText, document.getText()), index: 0 }); // d → D
    expect(state.errors).toEqual([]);
    expect(gitBytes("cat-file", "blob", ":f.txt").toString("latin1")).toBe("a\r\nc\r\nD\ne\r\n");
  });

  it("VS Code before 1.100 (no workspace.decode): a GBK file cannot be decoded, so its partial commit is refused", async () => {
    const gbk = SCENARIOS[1];
    state.noEncodingApi = true;
    const { head, local } = linesOf(gbk);
    fs.writeFileSync(FILE(), fileBytes(gbk, head));
    git("add", "-A");
    git("commit", "-qm", "init");
    fs.writeFileSync(FILE(), fileBytes(gbk, local));
    state.configuredEncoding = "gbk";
    const document = openDocument(FILE(), "gbk");
    const headBefore = git("rev-parse", "HEAD");
    const view = await createView();
    await moveLineToOther(view, document, 12);
    await view.send({ type: "commit", message: "part", amend: false, changes: ["f.txt"], partial: { "f.txt": ["default"] }, skipCommitChecks: true });
    expect(state.errors.join("\n")).toMatch(/Cannot commit only some changes of f\.txt/);
    expect(git("rev-parse", "HEAD")).toBe(headBefore);
  });

  it("the merge window's result is refused when a version separates its lines both ways (it would get one separator)", async () => {
    const { decodeMergeContents, encodeMergeResult } = await import("../merge/IterativeMergeSession");
    const contents = decodeMergeContents("f.txt", { base: Buffer.from("a\r\nb\n"), yours: Buffer.from("a\r\nB\n"), theirs: Buffer.from("A\r\nb\n") }, "DEFAULT" as any);
    expect(() => encodeMergeResult("A\nB\n", contents)).toThrow(/more than one way/);
    const uniform = decodeMergeContents("f.txt", { base: Buffer.from("a\r\nb\r\n"), yours: Buffer.from("a\r\nB\r\n"), theirs: Buffer.from("A\r\nb\r\n") }, "DEFAULT" as any);
    expect(encodeMergeResult("A\nB\n", uniform).toString("latin1")).toBe("A\r\nB\r\n");
  });

  it("an index or blob writer given bytes that were not checked (text, or bytes made from it) refuses at run time too", async () => {
    setUp(SCENARIOS[3]);
    const { GitService } = await import("../git/GitService");
    const service = new GitService(repo);
    const before = hex(gitBytes("cat-file", "blob", ":f.txt"));
    await expect(service.writeIndexContent("f.txt", "x\n" as any, "absent")).rejects.toThrow(/not checked to keep its bytes/);
    await expect(service.writeIndexContent("f.txt", Buffer.from("x\n") as any, "absent")).rejects.toThrow(/not checked to keep its bytes/);
    await expect(service.stageHunk(Buffer.from("diff --git a/f.txt b/f.txt\n") as any)).rejects.toThrow(/not checked to keep its bytes/);
    await expect(service.commit("m", false, false, { only: [], partial: { "f.txt": Buffer.from("x\n") as any } })).rejects.toThrow(/not checked to keep its bytes/);
    await expect(service.markConflictResolvedWithContent("f.txt", Buffer.from("x\n") as any)).rejects.toThrow(/not checked to keep its bytes/);
    expect(hex(gitBytes("cat-file", "blob", ":f.txt"))).toBe(before);
  });
});
