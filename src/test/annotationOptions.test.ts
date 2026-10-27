import { describe, expect, it } from "vitest";
import { adjustChangesToCurrent, createDetailsFor, isWholeLineChange } from "../providers/annotationLineDetails";
import { buildAnnotationModel, buildTooltipMarkdown, shiftAnnotations } from "../providers/blamePresentation";
import type { BlameInfo } from "../types";

function blame(overrides: Partial<BlameInfo>): BlameInfo {
  return {
    hash: "a".repeat(40),
    shortHash: "aaaaaaaa",
    authorName: "John Smith",
    authorEmail: "john@example.com",
    authorDate: "",
    authorTimestamp: new Date(2023, 11, 20, 12).getTime() / 1000,
    committerTimestamp: new Date(2024, 0, 3, 12).getTime() / 1000,
    summary: "subject",
    lineNumber: 1,
    isUncommitted: false,
    ...overrides,
  };
}

const NOW = new Date(2024, 0, 5, 10);
const newest = "b".repeat(40);
const oldest = "a".repeat(40);

describe("annotation View ▸ columns and Options ▸ (AnnotateActionGroup, GitToggleAnnotationOptionsActionProvider)", () => {
  const blames = [blame({ hash: newest, lineNumber: 1 }), blame({ lineNumber: 2 })];
  const base = { lineCount: 2, kind: "light" as const, revisions: [newest, "c".repeat(40), oldest], now: NOW, locale: "en-US" };

  it("shows Revision, Date, Author and Commit number in the gutter order when toggled on", () => {
    const model = buildAnnotationModel(blames, { ...base, columns: { revision: true, commitNumber: true } });
    expect(model.columns.map((column) => column.id)).toEqual(["revision", "date", "author", "commitNumber"]);
    // GitRevisionNumber.getShortRev (8 chars); HistoryIdColumn: oldest revision is 1, newest = count.
    expect(model.lines[0].cells).toEqual(["bbbbbbbb", "12/20/23", "Smith", "3"]);
    expect(model.lines[1].cells).toEqual(["aaaaaaaa", "12/20/23", "Smith", "1"]);
  });

  it("hides columns that are toggled off and has no Commit number for fewer than two revisions", () => {
    const model = buildAnnotationModel(blames, { ...base, columns: { date: false, commitNumber: true }, revisions: [newest] });
    expect(model.columns.map((column) => column.id)).toEqual(["author"]);
    expect(model.width).toBe("Smith".length + 1);
  });

  it("Show Commit Timestamp uses the committer time in the Date column and the tooltip", () => {
    const model = buildAnnotationModel(blames, { ...base, preferCommitDate: true });
    expect(model.lines[0].cells[0]).toBe("1/3/24");
    expect(buildTooltipMarkdown(blames[0], { commitLink: "x", preferCommitDate: true, locale: "en-US" })).toContain("1/3/24");
    expect(buildTooltipMarkdown(blames[0], { commitLink: "x", locale: "en-US" })).toContain("12/20/23");
  });

  it("colors the annotated revision as the last commit (E-18: FileAnnotation.getCurrentRevision)", () => {
    const local = buildAnnotationModel(blames, { ...base, kind: "dark" });
    expect(local.lines[0].color).toBe("#ced0d6");
    expect(local.lines[1].color).toBe("#8d9199");
    // Annotating a parent revision that did not touch the file: no line is the last commit.
    const previous = buildAnnotationModel(blames, { ...base, kind: "dark", currentRevision: "f".repeat(40) });
    expect(previous.lines.map((line) => line.color)).toEqual(["#8d9199", "#8d9199"]);
  });
});

describe("annotations while editing (E-20: UpToDateLineNumberProvider)", () => {
  const lines = (count: number) => Array.from({ length: count }, (_, index) => blame({ lineNumber: index + 1, hash: String(index).repeat(40) }));
  const state = (result: BlameInfo[]) => result.map((item) => `${item.lineNumber}:${item.hash[0]}${item.isUncommitted ? "*" : ""}`);

  it("keeps the line and pushes the rest down when Enter splits a line", () => {
    const result = shiftAnnotations(lines(3), [{ startLine: 0, startCharacter: 4, endLine: 0, endCharacter: 4, text: "\n" }]);
    expect(state(result)).toEqual(["1:0", "3:1", "4:2"]);
  });

  it("pushes the line down unchanged when Enter is pressed at its start", () => {
    const result = shiftAnnotations(lines(3), [{ startLine: 1, startCharacter: 0, endLine: 1, endCharacter: 0, text: "\n" }]);
    expect(state(result)).toEqual(["1:0", "3:1", "4:2"]);
  });

  it("blanks a typed-in line and drops deleted lines", () => {
    expect(state(shiftAnnotations(lines(3), [{ startLine: 1, startCharacter: 2, endLine: 1, endCharacter: 2, text: "x" }])))
      .toEqual(["1:0", "2:1*", "3:2"]);
    expect(state(shiftAnnotations(lines(4), [{ startLine: 1, startCharacter: 0, endLine: 3, endCharacter: 0, text: "" }])))
      .toEqual(["1:0", "2:3"]);
    expect(state(shiftAnnotations(lines(3), [{ startLine: 0, startCharacter: 3, endLine: 1, endCharacter: 2, text: "" }])))
      .toEqual(["1:0*", "2:2"]);
  });

  it("leaves the inserted lines blank in the model at the same width", () => {
    const shifted = shiftAnnotations(lines(2), [{ startLine: 0, startCharacter: 1, endLine: 0, endCharacter: 1, text: "\n\n" }]);
    const model = buildAnnotationModel(shifted, { lineCount: 4, kind: "light", now: NOW, locale: "en-US" });
    expect(model.lines.map((line) => !!line.blame)).toEqual([true, false, false, true]);
    expect(model.lines[1].text.length).toBe(model.width);
  });
});

describe("Show Diff On Hover (E-05: DefaultLineModificationDetailsProvider)", () => {
  it("reports a line added by the commit as one INSERTED change", () => {
    const details = createDetailsFor("a\nb\n", "a\nnew line\nb\n", 1)!;
    expect(details).toEqual({ lineContentAfter: "new line", changes: [{ start: 0, end: 8, type: "INSERTED" }] });
    expect(isWholeLineChange(details)).toBe(true);
    // The commit added the file.
    expect(createDetailsFor(undefined, "x\ny", 1)!.changes).toEqual([{ start: 0, end: 1, type: "INSERTED" }]);
  });

  it("reports the changed words of a modified line", () => {
    const details = createDetailsFor("let value = 1;\n", "let value = 42;\n", 0)!;
    expect(isWholeLineChange(details)).toBe(false);
    expect(details.changes).toEqual([{ start: 12, end: 14, type: "MODIFIED" }]);
  });

  it("reports nothing for a line the commit did not change", () => {
    expect(createDetailsFor("a\nb\n", "a\nb\nc\n", 0)).toBeUndefined();
  });

  it("maps the changes onto the edited line (adjustChangesToCurrent)", () => {
    const details = createDetailsFor("let value = 1;\n", "let value = 42;\n", 0)!;
    expect(adjustChangesToCurrent("  let value = 42;", details)).toEqual([{ start: 14, end: 16, type: "MODIFIED" }]);
  });
});
