// Line status ranges of an editor (IntelliJ LineStatusTracker / GitStageLineStatusTracker) and the
// text operations behind their actions: Rollback, Stage, Unstage, Copy and Show Diff.
import { compareLines } from "../merge/diff";

/**
 * com.intellij.openapi.vcs.ex.Range: 0-based lines, end exclusive. `line*` are lines of the
 * editor document, `vcsLine*` lines of the base it is compared with (the index).
 */
export interface LineStatusRange {
  readonly line1: number;
  readonly line2: number;
  readonly vcsLine1: number;
  readonly vcsLine2: number;
}

/** A change of VS Code's quick diff (the scm/change/title argument): 1-based; an empty side has end 0. */
export interface QuickDiffChange {
  readonly originalStartLineNumber: number;
  readonly originalEndLineNumber: number;
  readonly modifiedStartLineNumber: number;
  readonly modifiedEndLineNumber: number;
}

/** For an empty side VS Code gives the line after which the other side's lines go. */
export function rangeFromQuickDiffChange(change: QuickDiffChange): LineStatusRange {
  const noVcsLines = change.originalEndLineNumber === 0;
  const noLines = change.modifiedEndLineNumber === 0;
  return {
    line1: noLines ? change.modifiedStartLineNumber : change.modifiedStartLineNumber - 1,
    line2: noLines ? change.modifiedStartLineNumber : change.modifiedEndLineNumber,
    vcsLine1: noVcsLines ? change.originalStartLineNumber : change.originalStartLineNumber - 1,
    vcsLine2: noVcsLines ? change.originalStartLineNumber : change.originalEndLineNumber,
  };
}

/** Lines of a text as an IntelliJ / VS Code document has them: "\r\n" or "\n" ends a line. */
export class TextLines {
  private readonly starts: number[] = [0];
  private readonly ends: number[] = [];

  constructor(readonly text: string) {
    for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
      this.ends.push(index > 0 && text[index - 1] === "\r" ? index - 1 : index);
      this.starts.push(index + 1);
    }
    this.ends.push(text.length);
  }

  get count(): number {
    return this.starts.length;
  }

  lineStart(line: number): number {
    return this.starts[line];
  }

  /** End of the line's text, before its terminator. */
  lineEnd(line: number): number {
    return this.ends[line];
  }

  line(line: number): string {
    return this.text.substring(this.starts[line], this.ends[line]);
  }

  lines(line1: number, line2: number): string[] {
    const result: string[] = [];
    for (let line = line1; line < line2; line++) result.push(this.line(line));
    return result;
  }

  /** The terminator new lines get: the text's own, else `fallback`. */
  eol(fallback = "\n"): string {
    if (this.count === 1) return fallback;
    return this.text[this.starts[1] - 2] === "\r" ? "\r\n" : "\n";
  }
}

/** An edit of `text`: replace [start, end) with `newText`. */
export interface TextModification {
  readonly start: number;
  readonly end: number;
  readonly newText: string;
}

/**
 * DiffUtil.applyModification: replace lines [line1, line2) of `text` with `newLines`
 * (insertLines / deleteLines / replaceLines), keeping the text's line terminators.
 */
export function lineModification(
  text: string,
  line1: number,
  line2: number,
  newLines: readonly string[],
  eol = new TextLines(text).eol(),
): TextModification | undefined {
  if (line1 === line2 && newLines.length === 0) return undefined;
  const lines = new TextLines(text);
  const content = newLines.join(eol);
  if (line1 === line2) {
    if (line1 === lines.count) return { start: text.length, end: text.length, newText: eol + content };
    const offset = lines.lineStart(line1);
    return { start: offset, end: offset, newText: content + eol };
  }
  let start = lines.lineStart(line1);
  let end = lines.lineEnd(line2 - 1);
  if (newLines.length === 0) {
    // The lines go with their own terminators, so the line before keeps its own (a text with mixed
    // separators keeps them); the last line of the text has none: the terminator before it goes.
    if (line2 < lines.count) end = lines.lineStart(line2);
    else if (start > 0) start = lines.lineEnd(line1 - 1);
    return { start, end, newText: "" };
  }
  return { start, end, newText: content };
}

export function applyLineModification(
  text: string,
  line1: number,
  line2: number,
  newLines: readonly string[],
  eol?: string,
): string {
  const modification = lineModification(text, line1, line2, newLines, eol);
  return modification
    ? text.slice(0, modification.start) + modification.newText + text.slice(modification.end)
    : text;
}

/** ComparisonManager.compareLines between the base and the document, as line status ranges. */
export function compareLineStatus(vcsText: string, text: string): LineStatusRange[] {
  const normalize = (value: string) => value.replace(/\r\n/g, "\n");
  return compareLines(normalize(vcsText), normalize(text)).map((fragment) => ({
    vcsLine1: fragment.startLine1,
    vcsLine2: fragment.endLine1,
    line1: fragment.startLine2,
    line2: fragment.endLine2,
  }));
}

/** DiffUtil.isSelectedByLine: an empty range is selected by its line. */
export function isSelectedByLine(selected: ReadonlySet<number>, line1: number, line2: number): boolean {
  if (line1 === line2) return selected.has(line1);
  for (let line = line1; line < line2; line++) {
    if (selected.has(line)) return true;
  }
  return false;
}

/**
 * ShowChangeMarkerAction.Next / Prev (LineStatusTrackerBlockOperations.getNextRange /
 * getPrevRange): the first range after the caret line (before it), skipping the range under
 * it; none past the last (first) one.
 */
export function nextChangeRange(ranges: readonly LineStatusRange[], line: number, previous = false): LineStatusRange | undefined {
  const selected = new Set([line]);
  const candidates = previous ? [...ranges].reverse() : ranges;
  return candidates.find((range) => (previous ? line > range.line1 : line < range.line2) && !isSelectedByLine(selected, range.line1, range.line2));
}

/** LineStatusMarkerRendererWithPopup.moveToRange: the caret goes to the last line of the range. */
export function changeMarkerCaretLine(range: LineStatusRange, lineCount: number): number {
  return Math.max(0, Math.min(range.line1 === range.line2 ? range.line2 : range.line2 - 1, lineCount - 1));
}

/** The rollback of `range`: its document lines get the base lines again (LineStatusTracker.rollbackChanges). */
export function rollbackModification(text: string, vcsText: string, range: LineStatusRange): TextModification | undefined {
  const vcs = new TextLines(vcsText);
  return lineModification(text, range.line1, range.line2, vcs.lines(range.vcsLine1, range.vcsLine2));
}

/** The base text after staging `range` from the document (GitStageLineStatusTracker.stageChanges). */
export function stageRange(vcsText: string, text: string, range: LineStatusRange, documentEol?: string): string {
  const vcs = new TextLines(vcsText);
  const document = new TextLines(text);
  return applyLineModification(
    vcsText, range.vcsLine1, range.vcsLine2, document.lines(range.line1, range.line2), vcs.eol(documentEol ?? document.eol()));
}

/**
 * SimpleDiffViewer.ReplaceSelectedChangesAction / AppendSelectedChangesAction on a two-side diff
 * of `leftText` and `rightText`: the changes touched by the `selected` lines of the `focused` side
 * (DiffUtil.isSelectedByLine) are applied whole to `target` — its lines are replaced by the
 * other side's (replaceChange) or get them appended (appendChange). Returns the target's text;
 * new lines get its terminator (`eol` when it has none).
 */
export function applySelectedChanges(
  leftText: string,
  rightText: string,
  selected: ReadonlySet<number>,
  focused: "left" | "right",
  target: "left" | "right",
  op: "replace" | "append",
  eol?: string,
): string {
  const ranges = selectedChanges(leftText, rightText, selected, focused);
  const left = new TextLines(leftText);
  const right = new TextLines(rightText);
  const targetEol = (target === "left" ? left : right).eol(eol);
  // Bottom-up, so the lines of the earlier changes stay where they are.
  return [...ranges].reverse().reduce((text, range) => {
    const [line1, line2] = target === "left" ? [range.vcsLine1, range.vcsLine2] : [range.line1, range.line2];
    const source = target === "left" ? right.lines(range.line1, range.line2) : left.lines(range.vcsLine1, range.vcsLine2);
    return op === "replace"
      ? applyLineModification(text, line1, line2, source, targetEol)
      : applyLineModification(text, line2, line2, source, targetEol);
  }, target === "left" ? leftText : rightText);
}

/** The changes of a two-side diff that the `selected` lines of the `focused` side touch (DiffUtil.isSelectedByLine). */
export function selectedChanges(leftText: string, rightText: string, selected: ReadonlySet<number>, focused: "left" | "right"): LineStatusRange[] {
  return compareLineStatus(leftText, rightText).filter((range) => (focused === "right"
    ? isSelectedByLine(selected, range.line1, range.line2)
    : isSelectedByLine(selected, range.vcsLine1, range.vcsLine2)));
}

/**
 * applySelectedChanges as line edits of the target: its lines [vcsLine1, vcsLine2) get the other
 * side's lines [line1, line2) (replace), or those lines go after its own (append).
 */
export function selectedChangeEdits(
  leftText: string,
  rightText: string,
  selected: ReadonlySet<number>,
  focused: "left" | "right",
  target: "left" | "right",
  op: "replace" | "append",
): LineStatusRange[] {
  return selectedChanges(leftText, rightText, selected, focused).map((range) => {
    const [line1, line2, other1, other2] = target === "left"
      ? [range.vcsLine1, range.vcsLine2, range.line1, range.line2]
      : [range.line1, range.line2, range.vcsLine1, range.vcsLine2];
    return op === "replace"
      ? { vcsLine1: line1, vcsLine2: line2, line1: other1, line2: other2 }
      : { vcsLine1: line2, vcsLine2: line2, line1: other1, line2: other2 };
  });
}

/** The one replacement turning `before` into `after` (common head and tail kept). */
export function minimalModification(before: string, after: string): TextModification | undefined {
  if (before === after) return undefined;
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  return { start, end: before.length - end, newText: after.slice(start, after.length - end) };
}

/** A staged block: lines [headLine1, headLine2) of HEAD became lines [line1, line2) of the index. */
export interface StagedBlock {
  readonly headLine1: number;
  readonly headLine2: number;
  readonly line1: number;
  readonly line2: number;
}

export function compareStaged(headText: string, indexText: string): StagedBlock[] {
  return compareLineStatus(headText, indexText).map((range) => ({
    headLine1: range.vcsLine1, headLine2: range.vcsLine2, line1: range.line1, line2: range.line2,
  }));
}

/**
 * GitStageLineStatusTracker.BlockMerger: staged and unstaged blocks that overlap or touch in index
 * lines form one range. The staged blocks of the range that contains `ranges[index]`.
 */
export function stagedBlocksOfRange(
  staged: readonly StagedBlock[],
  ranges: readonly LineStatusRange[],
  index: number,
): StagedBlock[] {
  type Item = { start: number; end: number; staged?: StagedBlock; target?: boolean };
  const items: Item[] = [
    ...staged.map((block): Item => ({ start: block.line1, end: block.line2, staged: block })),
    ...ranges.map((range, i): Item => ({ start: range.vcsLine1, end: range.vcsLine2, target: i === index })),
  ].sort((a, b) => a.start - b.start || Number(!a.staged) - Number(!b.staged));
  let group: Item[] = [];
  let groupEnd = -1;
  for (const item of items) {
    if (group.length > 0 && item.start > groupEnd) {
      if (group.some((member) => member.target)) break;
      group = [];
    }
    group.push(item);
    groupEnd = Math.max(groupEnd, item.end);
  }
  if (!group.some((member) => member.target)) return [];
  return group.flatMap((member) => (member.staged ? [member.staged] : []));
}

/** The index text after unstaging `blocks`: their lines get the HEAD lines again. */
export function unstageBlocks(headText: string, indexText: string, blocks: readonly StagedBlock[]): string {
  const head = new TextLines(headText);
  const eol = new TextLines(indexText).eol(head.eol());
  let result = indexText;
  for (const block of [...blocks].sort((a, b) => b.line1 - a.line1)) {
    result = applyLineModification(result, block.line1, block.line2, head.lines(block.headLine1, block.headLine2), eol);
  }
  return result;
}

/**
 * The lines of a range for the "Diff for Range" viewer (LineStatusMarkerPopupActions.showDiff):
 * one more unchanged line on each side when both texts have it.
 */
export function rangeFragments(vcsText: string, text: string, range: LineStatusRange): { vcs: string; current: string } {
  const vcs = new TextLines(vcsText);
  const document = new TextLines(text);
  const before = range.line1 !== 0 && range.vcsLine1 !== 0 ? 1 : 0;
  const after = range.line2 < document.count && range.vcsLine2 < vcs.count ? 1 : 0;
  return {
    vcs: vcs.lines(range.vcsLine1 - before, range.vcsLine2 + after).join("\n"),
    current: document.lines(range.line1 - before, range.line2 + after).join("\n"),
  };
}

/** LineStatusMarkerPopupActions.copyVcsContent; undefined for a range without base lines. */
export function vcsContent(vcsText: string, range: LineStatusRange): string | undefined {
  if (range.vcsLine1 === range.vcsLine2) return undefined;
  return new TextLines(vcsText).lines(range.vcsLine1, range.vcsLine2).join("\n") + "\n";
}

/** Git's view of a text: lines with their "\n"; only the last one may lack it. */
function gitLines(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    lines.push(text.substring(start, index + 1));
    start = index + 1;
  }
  if (start < text.length) lines.push(text.substring(start));
  return lines;
}

function quotePatchPath(name: string): string {
  if (!/["\\\x00-\x1f\x7f]/.test(name)) return name;
  const escaped = name.replace(/["\\\x00-\x1f\x7f]/g, (char) => {
    const named: Record<string, string> = { "\"": "\\\"", "\\": "\\\\", "\n": "\\n", "\t": "\\t", "\r": "\\r" };
    return named[char] ?? `\\${char.charCodeAt(0).toString(8).padStart(3, "0")}`;
  });
  return `"${escaped}"`;
}

/**
 * A patch that turns `oldText` into `newText` (one hunk around the changed lines), for
 * `git apply --cached`. Undefined when the texts are equal.
 */
export function buildFilePatch(filePath: string, oldText: string, newText: string): string | undefined {
  const oldLines = gitLines(oldText);
  const newLines = gitLines(newText);
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix && suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) suffix++;
  if (prefix === oldLines.length && prefix === newLines.length) return undefined;

  const context = 3;
  const before = Math.min(context, prefix);
  const after = Math.min(context, suffix);
  const start = prefix - before;
  const removed = oldLines.slice(prefix, oldLines.length - suffix);
  const added = newLines.slice(prefix, newLines.length - suffix);
  const oldCount = before + removed.length + after;
  const newCount = before + added.length + after;
  const position = (count: number) => (count === 0 ? start : start + 1);
  const out: string[] = [];
  const emit = (marker: string, line: string) => {
    out.push(marker + line);
    if (!line.endsWith("\n")) out.push("\n\\ No newline at end of file\n");
  };
  oldLines.slice(start, prefix).forEach((line) => emit(" ", line));
  removed.forEach((line) => emit("-", line));
  added.forEach((line) => emit("+", line));
  oldLines.slice(oldLines.length - suffix, oldLines.length - suffix + after).forEach((line) => emit(" ", line));
  const a = quotePatchPath(`a/${filePath}`);
  const b = quotePatchPath(`b/${filePath}`);
  return `diff --git ${a} ${b}\n--- ${a}\n+++ ${b}\n` +
    `@@ -${position(oldCount)},${oldCount} +${position(newCount)},${newCount} @@\n` + out.join("");
}
