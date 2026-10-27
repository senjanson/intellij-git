import { describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verbatim } from "../git/contentFidelity";

vi.mock("vscode", () => ({
  QuickPickItemKind: { Separator: -1, Default: 0 },
  Uri: { file: (fsPath: string) => ({ scheme: "file", fsPath, path: fsPath }), joinPath: () => ({}) },
  workspace: { getConfiguration: () => ({ get: () => undefined }) },
  window: {},
  commands: { executeCommand: vi.fn() },
}));

import {
  blockLines,
  changedRevisionIndexes,
  createPreviousBlock,
  diffBlocks,
  EMPTY_BLOCK,
  previousBlock,
  SelectionBlock,
  tokenizeLines,
} from "../git/selectionHistory";
import { reformatCommitMessage, wrapLine } from "../git/commitMessageReformat";
import { fileRanges, moveRanges, partialCommitContent, rangeLists, resolvePartialFile } from "../git/partialChangelists";
import { annotatedLineItems, buildAnnotatedLineOperations, isAnnotationItemChecked } from "../annotatedLineOperations";
import { ExternalLogPanel } from "../providers/ExternalLogPanel";
import { GitService } from "../git/GitService";
import { ChangelistManager } from "../git/ChangelistManager";

// The calc.ts revisions of the C11 fixture, newest first (the IntelliJ reference run).
const V1 = "// Calculator\nexport function add(a: number, b: number): number {\n  return a + b;\n}\n\nexport function sub(a: number, b: number): number {\n  return a - b;\n}\n";
const V2 = V1.replace("  return a - b;", "  // subtract\n  return a - b;");
const V4 = V2.replace("  return a + b;\n", "  const sum = a + b;\n  return sum;\n");
const V5 = V4.replace("// Calculator", "// Calculator v2").replace("// subtract", "// subtract numbers") +
  "\nexport function mul(a: number, b: number): number {\n  return a * b;\n}\n";
const LOCAL = V5.replace("  return a - b;", "  return a - b; // local");

describe("History for Selection (VcsSelectionHistoryDialog)", () => {
  it("tracks the selected block back through the revisions like IntelliJ", () => {
    // Lines 7-10 (0-based 6..9) selected: the sub function.
    const revisions = [LOCAL, V5, V4, V4, V2, V1];
    const blocks: SelectionBlock[] = [{ lines: tokenizeLines(LOCAL), start: 6, end: 10 }];
    for (let index = 1; index < revisions.length; index++) blocks.push(previousBlock(blocks[index - 1], revisions[index]));
    expect(blockLines(blocks[0])).toEqual(["export function sub(a: number, b: number): number {", "  // subtract numbers", "  return a - b; // local", "}"]);
    expect(blockLines(blocks[2])).toEqual(["export function sub(a: number, b: number): number {", "  // subtract", "  return a - b;", "}"]);
    expect(blocks[2].start).toBe(6);
    expect(blockLines(blocks[5])).toEqual(["export function sub(a: number, b: number): number {", "  return a - b;", "}"]);
    expect(blocks[5].start).toBe(5);
    // "Changes only": Local Changes, b28d2c73, 1af60d3e and the initial commit (the IntelliJ table).
    expect(changedRevisionIndexes(blocks, revisions.length)).toEqual([0, 1, 4, 5]);
  });

  it("keeps a block whose lines were all modified (greedy range update)", () => {
    const block: SelectionBlock = { lines: ["a", "X1", "X2", "c"], start: 1, end: 2 };
    expect(blockLines(createPreviousBlock(block, ["a", "Y", "c"]))).toEqual(["Y"]);
  });

  it("stops at the revision where the block did not exist", () => {
    const block: SelectionBlock = { lines: tokenizeLines(V5), start: 12, end: 15 };
    const previous = createPreviousBlock(block, tokenizeLines(V4));
    expect(previous.start).toBe(previous.end);
    expect(previousBlock(block, V4)).toBe(EMPTY_BLOCK);
    expect(previousBlock(EMPTY_BLOCK, V1)).toBe(EMPTY_BLOCK);
    expect(changedRevisionIndexes([block, EMPTY_BLOCK, EMPTY_BLOCK], 3)).toEqual([0]);
  });

  it("diffs an empty block (before the selection existed) as an insertion", () => {
    expect(diffBlocks([], ["alpha"])).toEqual([{ startLine1: 0, endLine1: 0, startLine2: 0, endLine2: 1 }]);
    expect(diffBlocks([], [])).toEqual([]);
  });

  it("diffs two blocks with the changed words of a modified line", () => {
    const fragments = diffBlocks(["// subtract", "return a - b;"], ["// subtract numbers", "return a - b;"]);
    expect(fragments).toHaveLength(1);
    expect(fragments[0]).toMatchObject({ startLine1: 0, endLine1: 1, startLine2: 0, endLine2: 1 });
    const inserted = fragments[0].inner!.find((word) => word.end2 > word.start2)!;
    expect("// subtract numbers".slice(inserted.start2, inserted.end2)).toContain("numbers");
  });
});

describe("Reformat Commit Message (ReformatCommitMessageAction)", () => {
  const on = { subjectBodySeparation: true, bodyLimit: true, bodyRightMargin: 72 };
  it("does nothing with the default (disabled) inspections", () => {
    const message = "Subject line\nThis body line is deliberately much longer than seventy-two characters so it must be wrapped by reformat.";
    expect(reformatCommitMessage(message, { subjectBodySeparation: false, bodyLimit: false, bodyRightMargin: 72 })).toBe(message);
  });

  it("adds the blank line and wraps the body like IntelliJ", () => {
    expect(reformatCommitMessage(
      "Subject line\nThis body line is deliberately much longer than seventy-two characters so it must be wrapped by reformat.\n- a short item", on,
    )).toBe("Subject line\n\nThis body line is deliberately much longer than seventy-two characters \nso it must be wrapped by reformat.\n- a short item");
    expect(reformatCommitMessage("Subject only", on)).toBe("Subject only");
    expect(reformatCommitMessage(
      "Subject\n    indented long body line that goes on and on and on past the margin of seventy two characters ok", on,
    )).toBe("Subject\n\n    indented long body line that goes on and on and on past the margin \n    of seventy two characters ok");
    expect(wrapLine("another very long line that goes on and on and on past the margin of seventy two chars yes", 72))
      .toEqual(["another very long line that goes on and on and on past the margin of ", "seventy two chars yes"]);
  });
});

describe("Annotated Line Operations (ShowAnnotateOperationsPopup)", () => {
  it("lists the IntelliJ actions in order, numbered, Show Affected Files first", () => {
    const entries = buildAnnotatedLineOperations({ committed: true, setting: () => undefined });
    const items = annotatedLineItems(entries);
    expect(items.map((item) => item.label.replace(/^\$\([a-z-]+\) /, ""))).toEqual([
      "1 Show Affected Files", "2 Show Diff", "3 View", "4 Copy Revision Number", "",
      "5 Annotate Revision", "6 Annotate Previous Revision", "",
      "7 Show in File History", "8 Options",
    ]);
    expect(items[2].description).toBe("›");
  });

  it("disables the revision actions on a line that is not committed", () => {
    const entries = buildAnnotatedLineOperations({ committed: false, setting: () => undefined });
    const disabled = entries.filter((entry) => "label" in entry && entry.disabled).map((entry) => ("label" in entry ? entry.label : ""));
    expect(disabled).toEqual(["Show Affected Files", "Show Diff", "Copy Revision Number", "Annotate Revision", "Show in File History"]);
  });

  it("checks the view and option toggles from the settings", () => {
    const settings: Record<string, unknown> = { "annotate.showAuthor": true, "annotate.colors": "order", "annotate.detectMovements": "inner" };
    const setting = (key: string) => settings[key];
    expect(isAnnotationItemChecked({ command: "a", title: "Author", key: "annotate.showAuthor", set: true, unset: false, checkedWhen: "" }, setting)).toBe(true);
    expect(isAnnotationItemChecked({ command: "a", title: "Order", key: "annotate.colors", set: "order", checkedWhen: "" }, setting)).toBe(true);
    expect(isAnnotationItemChecked({ command: "a", title: "Across", key: "annotate.detectMovements", set: "outer", unset: "inner", checkedWhen: "" }, setting)).toBe(false);
    expect(isAnnotationItemChecked({ command: "a", title: "Within", key: "annotate.detectMovements", set: "inner", unset: "none", checkedWhen: "" }, setting)).toBe(true);
  });
});

describe("Open External Git Repository Log (GitShowExternalLogAction)", () => {
  it("names the tab like calcTabName", () => {
    expect(ExternalLogPanel.tabName(["/x/ext"], [])).toBe("Log (ext)");
    expect(ExternalLogPanel.tabName(["/x/ext", "/y/other"], [])).toBe("Log (ext+)");
    expect(ExternalLogPanel.tabName(["/x/ext"], ["Log (ext)", "Log (ext)-1"])).toBe("Log (ext)-2");
  });

  it("keeps only the chosen folders that are Git roots", () => {
    const base = mkdtempSync(join(tmpdir(), "c11-ext-"));
    const repo = join(base, "repo");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    mkdirSync(join(base, "plain"));
    expect(ExternalLogPanel.gitRoots([repo, join(base, "plain"), join(base, "missing")])).toEqual([repo]);
  });
});

describe("Partial changelists (Move Lines to Another Changelist)", () => {
  const head = "a\nb\nc\nd\ne\nf\n";
  const local = "a\nB\nc\nd\nE\nf\ng\n";

  it("assigns moved ranges and resolves the file's changelists", () => {
    const ranges = fileRanges(head, local);
    expect(ranges.map((range) => [range.line1, range.line2])).toEqual([[1, 2], [4, 5], [6, 7]]);
    const assignments = moveRanges(ranges, "default", [], [ranges[1]], "other");
    expect(rangeLists(ranges, "default", assignments)).toEqual(["default", "other", "default"]);
    expect(resolvePartialFile(ranges, "default", assignments, new Set(["default", "other"])))
      .toEqual({ owner: "default", partialLists: ["other"], assignments });
    // Every range in one other changelist: the file moves there.
    const all = moveRanges(ranges, "default", [], ranges, "other");
    expect(resolvePartialFile(ranges, "default", all, new Set(["default", "other"]))).toEqual({ owner: "other", partialLists: [], assignments: [] });
    // Moving back to the file's own changelist drops the assignment.
    expect(moveRanges(ranges, "default", assignments, [ranges[1]], "default")).toEqual([]);
    // A removed changelist no longer holds lines.
    expect(resolvePartialFile(ranges, "default", assignments, new Set(["default"])).partialLists).toEqual([]);
  });

  it("commits the included changelists' lines only", () => {
    const ranges = fileRanges(head, local);
    const assignments = moveRanges(ranges, "default", [], [ranges[1]], "other");
    expect(partialCommitContent(head, local, "default", assignments, new Set(["default"]))).toBe("a\nB\nc\nd\ne\nf\ng\n");
    expect(partialCommitContent(head, local, "default", assignments, new Set(["other"]))).toBe("a\nb\nc\nd\nE\nf\n");
    expect(partialCommitContent(head, local, "default", assignments, new Set(["default", "other"]))).toBeUndefined();
    expect(partialCommitContent(head, local, "default", assignments, new Set(["third"]))).toBeNull();
  });

  it("tells apart two identical old→new changes of one file by their HEAD line", () => {
    // Lines 2 and 5 both change "x" to "X": same content, different ranges.
    const twin = "a\nx\nb\nc\nd\nx\ne\n";
    const twinLocal = "a\nX\nb\nc\nd\nX\ne\n";
    const ranges = fileRanges(twin, twinLocal);
    expect(ranges.map((range) => [range.vcs, range.current, range.occurrence])).toEqual([["x", "X", 0], ["x", "X", 1]]);
    const assignments = moveRanges(ranges, "default", [], [ranges[1]], "other");
    // D20: an assignment also records its order among the ranges with that content (the fallback identity).
    expect(assignments).toEqual([{ list: "other", vcs: "x", current: "X", vcsLine1: 5, occurrence: 1 }]);
    expect(rangeLists(ranges, "default", assignments)).toEqual(["default", "other"]);
    expect(resolvePartialFile(ranges, "default", assignments, new Set(["default", "other"])))
      .toEqual({ owner: "default", partialLists: ["other"], assignments });
    expect(partialCommitContent(twin, twinLocal, "default", assignments, new Set(["default"]))).toBe("a\nX\nb\nc\nd\nx\ne\n");
    expect(partialCommitContent(twin, twinLocal, "default", assignments, new Set(["other"]))).toBe("a\nx\nb\nc\nd\nX\ne\n");
    // Moving the second one back leaves the first one's (absent) assignment alone.
    const both = moveRanges(ranges, "default", [], ranges, "other");
    expect(moveRanges(ranges, "default", both, [ranges[1]], "default")).toEqual([{ list: "other", vcs: "x", current: "X", vcsLine1: 1, occurrence: 0 }]);
    // Data saved without a HEAD line: by its occurrence, and without that the first such range.
    expect(rangeLists(ranges, "default", [{ list: "other", vcs: "x", current: "X" }])).toEqual(["other", "default"]);
    expect(rangeLists(ranges, "default", [{ list: "other", vcs: "x", current: "X", occurrence: 1 }])).toEqual(["default", "other"]);
    // Resolving such data records the HEAD line of the range it matched.
    expect(resolvePartialFile(ranges, "default", [{ list: "other", vcs: "x", current: "X", occurrence: 1 }], new Set(["default", "other"])).assignments)
      .toEqual([{ list: "other", vcs: "x", current: "X", vcsLine1: 5, occurrence: 1 }]);
  });

  it("a range keeps its changelist when an identical change before it is reverted (moved first → reverted first)", () => {
    // Lines 2 and 6 both change "x" to "X". The first goes to Other; then that first change is undone.
    const twin = "a\nx\nb\nc\nd\nx\ne\n";
    const twinLocal = "a\nX\nb\nc\nd\nX\ne\n";
    const ranges = fileRanges(twin, twinLocal);
    const assignments = moveRanges(ranges, "default", [], [ranges[0]], "other");
    expect(rangeLists(ranges, "default", assignments)).toEqual(["other", "default"]);
    const reverted = "a\nx\nb\nc\nd\nX\ne\n";
    const after = fileRanges(twin, reverted);
    expect(after).toHaveLength(1);
    // The remaining (second) change was never moved: it stays in Default, and so does the whole file.
    expect(rangeLists(after, "default", assignments)).toEqual(["default"]);
    expect(resolvePartialFile(after, "default", assignments, new Set(["default", "other"])))
      .toEqual({ owner: "default", partialLists: [], assignments: [] });
    // Committing Default commits it; committing only Other commits nothing of this file.
    expect(partialCommitContent(twin, reverted, "default", assignments, new Set(["default"]))).toBeUndefined();
    expect(partialCommitContent(twin, reverted, "default", assignments, new Set(["other"]))).toBeNull();
  });

  it("a range keeps its changelist when lines are added above it in the working file", () => {
    const twin = "a\nx\nb\nc\nd\nx\ne\n";
    const ranges = fileRanges(twin, "a\nX\nb\nc\nd\nX\ne\n");
    const assignments = moveRanges(ranges, "default", [], [ranges[1]], "other");
    // Two new lines at the top move both ranges down in the working file; their HEAD lines stay.
    const after = fileRanges(twin, "new\nnew\na\nX\nb\nc\nd\nX\ne\n");
    expect(after.map((range) => range.current)).toEqual(["new\nnew", "X", "X"]);
    expect(rangeLists(after, "default", assignments)).toEqual(["default", "default", "other"]);
  });

  it("loads range assignments saved without an occurrence and keeps a saved occurrence", () => {
    const repo = mkdtempSync(join(tmpdir(), "c11-cl-occ-"));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const store = join(repo, ".git", "intellij-git");
    mkdirSync(store, { recursive: true });
    writeFileSync(join(store, "changelist-ranges.json"), JSON.stringify({
      "old.txt": [{ list: "other", vcs: "x", current: "X" }],
      "new.txt": [{ list: "other", vcs: "x", current: "X", occurrence: 1 }],
      "bad.txt": [{ list: "other", vcs: "x", current: "X", occurrence: -1 }],
    }));
    const manager = new ChangelistManager(repo);
    expect(manager.rangeAssignments("old.txt")).toEqual([{ list: "other", vcs: "x", current: "X" }]);
    expect(manager.rangeAssignments("new.txt")).toEqual([{ list: "other", vcs: "x", current: "X", occurrence: 1 }]);
    expect(manager.rangeAssignments("bad.txt")).toEqual([]);
  });

  it("keeps range assignments next to the changelists and drops them with the file", () => {
    const repo = mkdtempSync(join(tmpdir(), "c11-cl-"));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const manager = new ChangelistManager(repo);
    const other = manager.create("Other");
    manager.assignUntracked(["f.txt"]);
    manager.setRangeAssignments("f.txt", [{ list: other.id, vcs: "e", current: "E" }]);
    manager.setPartialMembership(new Map([[other.id, ["f.txt"]]]));
    expect(manager.getAll().find((list) => list.id === other.id)?.partial).toEqual(["f.txt"]);
    const reloaded = new ChangelistManager(repo);
    expect(reloaded.rangeAssignments("f.txt")).toEqual([{ list: other.id, vcs: "e", current: "E" }]);
    // The persisted changelists never carry the computed membership.
    const stored = JSON.parse(readFileSync(join(repo, ".git", "intellij-git", "changelists.json"), "utf8"));
    expect(stored.every((list: { partial?: unknown }) => list.partial === undefined)).toBe(true);
    reloaded.pruneFiles([]);
    expect(new ChangelistManager(repo).filesWithRanges()).toEqual([]);
    manager.setRangeAssignments("g.txt", [{ list: other.id, vcs: "", current: "x" }]);
    manager.moveFile("g.txt", other.id);
    expect(manager.rangeAssignments("g.txt")).toEqual([]);
  });

  it("commits partial content from a temporary index and leaves the rest of the file uncommitted", async () => {
    const repo = mkdtempSync(join(tmpdir(), "c11-partial-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "Tester");
    writeFileSync(join(repo, "f.txt"), head);
    writeFileSync(join(repo, "other.txt"), "1\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    writeFileSync(join(repo, "f.txt"), local);
    writeFileSync(join(repo, "other.txt"), "2\n");
    writeFileSync(join(repo, "staged.txt"), "staged\n");
    git("add", "staged.txt");
    const service = new GitService(repo);
    const ranges = fileRanges(head, local);
    const assignments = moveRanges(ranges, "default", [], [ranges[1]], "other");
    const content = partialCommitContent(head, local, "default", assignments, new Set(["default"]))!;
    await service.commit("partial", false, false, { only: ["other.txt"], partial: { "f.txt": verbatim(Buffer.from(content)) } });
    expect(git("show", "HEAD:f.txt")).toBe("a\nB\nc\nd\ne\nf\ng\n");
    expect(git("show", "HEAD:other.txt")).toBe("2\n");
    // Not committed: the other changelist's line, and the file staged outside the commit.
    expect(git("ls-tree", "--name-only", "HEAD")).not.toContain("staged.txt");
    expect(readFileSync(join(repo, "f.txt"), "utf8")).toBe(local);
    expect(git("diff", "HEAD", "--", "f.txt")).toContain("+E");
    expect(git("diff", "--cached", "--name-only")).toBe("staged.txt\n");
  });

  it("signs a partial commit with only the included lines (commitSigned reuses the partial commit)", async () => {
    const repo = mkdtempSync(join(tmpdir(), "c11-signed-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "Tester");
    // A stand-in for gpg: git only needs SIG_CREATED on the status fd and an armored signature.
    const gpg = join(repo, ".git", "fake-gpg.sh");
    writeFileSync(gpg, "#!/bin/sh\ncat >/dev/null\necho '[GNUPG:] SIG_CREATED D 1 8 00 0 FAKE' >&2\nprintf -- '-----BEGIN PGP SIGNATURE-----\\n\\nfake\\n-----END PGP SIGNATURE-----\\n'\n", { mode: 0o755 });
    git("config", "gpg.program", gpg);
    writeFileSync(join(repo, "f.txt"), head);
    git("add", ".");
    git("commit", "-q", "-m", "init");
    writeFileSync(join(repo, "f.txt"), local);
    const service = new GitService(repo);
    const ranges = fileRanges(head, local);
    const assignments = moveRanges(ranges, "default", [], [ranges[1]], "other");
    const content = partialCommitContent(head, local, "default", assignments, new Set(["default"]))!;
    await service.commitSigned("signed partial", false, false, { only: [], partial: { "f.txt": verbatim(Buffer.from(content)) } });
    expect(git("show", "HEAD:f.txt")).toBe("a\nB\nc\nd\ne\nf\ng\n");
    expect(git("cat-file", "commit", "HEAD")).toContain("gpgsig -----BEGIN PGP SIGNATURE-----");
    expect(readFileSync(join(repo, "f.txt"), "utf8")).toBe(local);
    expect(git("diff", "HEAD", "--", "f.txt")).toContain("+E");
  });

  it("signs a rename whose old path was created again: the deletion is committed, the new file stays unversioned", async () => {
    const repo = mkdtempSync(join(tmpdir(), "c11-signed-rename-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "Tester");
    const gpg = join(repo, ".git", "fake-gpg.sh");
    writeFileSync(gpg, "#!/bin/sh\ncat >/dev/null\necho '[GNUPG:] SIG_CREATED D 1 8 00 0 FAKE' >&2\nprintf -- '-----BEGIN PGP SIGNATURE-----\\n\\nfake\\n-----END PGP SIGNATURE-----\\n'\n", { mode: 0o755 });
    git("config", "gpg.program", gpg);
    writeFileSync(join(repo, "old.txt"), "old\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    git("mv", "old.txt", "new.txt");
    writeFileSync(join(repo, "old.txt"), "recreated\n");
    const service = new GitService(repo);
    await service.commitSigned("signed move", false, false, { only: ["new.txt"], remove: ["old.txt"] });
    expect(git("ls-tree", "--name-only", "HEAD")).toBe("new.txt\n");
    expect(git("cat-file", "commit", "HEAD")).toContain("gpgsig -----BEGIN PGP SIGNATURE-----");
    expect(readFileSync(join(repo, "old.txt"), "utf8")).toBe("recreated\n");
    expect(git("status", "--porcelain")).toBe("?? old.txt\n");
  });
});
