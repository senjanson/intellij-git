// Entry points of com.intellij.diff.comparison.ComparisonManagerImpl and DiffUtil.compareThreesideInner
// that the merge viewer (MergeDiffBuilder / MergeThreesideViewer) uses.
import { ByLineRt } from "./ByLineRt";
import { ByWordRt } from "./ByWordRt";
import { ComparisonPolicy, ComparisonUtil } from "./ComparisonUtil";
import { CancellationChecker, EMPTY_CANCELLATION_CHECKER } from "./DiffConfig";
import { DiffIterable } from "./DiffIterable";
import {
  createLineFragment as newLineFragment, DiffFragment, getEndLine, getStartLine, LineFragment, MergeLineFragment,
  mergeLineFragmentFromRange, MergeWordFragment,
} from "./fragments";
import { createLineOffsets, getLinesContent, LineOffsets } from "./LineOffsets";
import { MergeConflictType } from "./MergeConflictType";
import { selectThreeSide, THREE_SIDES, ThreeSide } from "./Range";

/** ComparisonManagerImpl.getLineContents: line texts without '\n'. */
function getLineContents(text: string, lineOffsets: LineOffsets = createLineOffsets(text),
                         start = 0, end = lineOffsets.lineCount): string[] {
  const lines: string[] = [];
  for (let line = start; line < end; line++) {
    lines.push(text.substring(lineOffsets.getLineStart(line), lineOffsets.getLineEnd(line)));
  }
  return lines;
}

/** ComparisonManagerImpl.compareLines(text1, text2, policy): 2-way line diff. */
export function compareLines(text1: string, text2: string, policy: ComparisonPolicy = "DEFAULT",
                             indicator: CancellationChecker = EMPTY_CANCELLATION_CHECKER): LineFragment[] {
  const lineOffsets1 = createLineOffsets(text1);
  const lineOffsets2 = createLineOffsets(text2);

  const lineTexts1 = getLineContents(text1, lineOffsets1);
  const lineTexts2 = getLineContents(text2, lineOffsets2);

  const iterable = ByLineRt.compare(lineTexts1, lineTexts2, policy, indicator);
  return convertIntoLineFragments(lineOffsets1, lineOffsets2, iterable);
}

/** ComparisonManagerImpl.compareLines(text1, text2, text3, policy): 3-way line diff (ignored changes dropped). */
export function compareLines3(left: string, base: string, right: string, policy: ComparisonPolicy = "DEFAULT",
                              indicator: CancellationChecker = EMPTY_CANCELLATION_CHECKER): MergeLineFragment[] {
  const ranges = ByLineRt.compare3(getLineContents(left), getLineContents(base), getLineContents(right), policy, indicator);
  return ranges.map(mergeLineFragmentFromRange);
}

/**
 * ComparisonManagerImpl.mergeLines(text1, text2, text3, policy): the line chunks of IntelliJ's merge tool.
 * Lines are split by '\n' only (callers should normalize CRLF, as IntelliJ documents do).
 */
export function mergeLines(left: string, base: string, right: string, policy: ComparisonPolicy = "DEFAULT",
                           indicator: CancellationChecker = EMPTY_CANCELLATION_CHECKER): MergeLineFragment[] {
  const ranges = ByLineRt.merge(getLineContents(left), getLineContents(base), getLineContents(right), policy, indicator);
  return ranges.map(mergeLineFragmentFromRange);
}

/** ComparisonManagerImpl.compareWords: 2-way by-word diff. */
export function compareWords(text1: string, text2: string, policy: ComparisonPolicy = "DEFAULT",
                             indicator: CancellationChecker = EMPTY_CANCELLATION_CHECKER): DiffFragment[] {
  return ByWordRt.compare(text1, text2, policy, indicator);
}

/** ByWordRt.compare(text1, text2, text3, policy): 3-way by-word merge fragments. */
export function mergeWords(left: string, base: string, right: string, policy: ComparisonPolicy = "DEFAULT",
                           indicator: CancellationChecker = EMPTY_CANCELLATION_CHECKER): MergeWordFragment[] {
  return ByWordRt.compare3(left, base, right, policy, indicator);
}

/** ComparisonManagerImpl.convertIntoLineFragments */
export function convertIntoLineFragments(lineOffsets1: LineOffsets, lineOffsets2: LineOffsets, changes: DiffIterable): LineFragment[] {
  return changes.iterateChanges().map((range) =>
    createLineFragmentForLines(range.start1, range.end1, range.start2, range.end2, lineOffsets1, lineOffsets2));
}

/** ComparisonManagerImpl.createLineFragment */
export function createLineFragmentForLines(startLine1: number, endLine1: number, startLine2: number, endLine2: number,
                                           lineOffsets1: LineOffsets, lineOffsets2: LineOffsets): LineFragment {
  const [start1, end1] = getOffsets(lineOffsets1, startLine1, endLine1);
  const [start2, end2] = getOffsets(lineOffsets2, startLine2, endLine2);
  return newLineFragment(startLine1, endLine1, startLine2, endLine2, start1, end1, start2, end2);
}

function getOffsets(lineOffsets: LineOffsets, startIndex: number, endIndex: number): [number, number] {
  if (startIndex === endIndex) {
    const offset = startIndex < lineOffsets.lineCount
      ? lineOffsets.getLineStart(startIndex)
      : lineOffsets.getLineEnd(lineOffsets.lineCount - 1, true);
    return [offset, offset];
  }
  return [lineOffsets.getLineStart(startIndex), lineOffsets.getLineEnd(endIndex - 1, true)];
}

/** com.intellij.openapi.util.TextRange: [startOffset, endOffset) */
export interface TextRange {
  readonly startOffset: number;
  readonly endOffset: number;
}

/**
 * com.intellij.diff.tools.util.text.MergeInnerDifferences: word-level ranges to highlight inside a merge chunk,
 * relative to the chunk text. NB: ranges might overlap and might be not in order. `null` - no inner highlighting.
 */
export interface MergeInnerDifferences {
  readonly left: readonly TextRange[] | null;
  readonly base: readonly TextRange[] | null;
  readonly right: readonly TextRange[] | null;
}

/** MergeInnerDifferences.get(side) */
export function getInnerDifferences(differences: MergeInnerDifferences, side: ThreeSide): readonly TextRange[] | null {
  return selectThreeSide(side, differences.left, differences.base, differences.right);
}

function isChunksEquals(chunk1: string | null, chunk2: string | null, policy: ComparisonPolicy): boolean {
  return ComparisonUtil.isEqualTexts(chunk1 ?? "", chunk2 ?? "", policy);
}

/**
 * DiffUtil.compareThreesideInner: word-level inner fragments of one merge chunk, used by MergeThreesideViewer for
 * highlighting. `chunks` are the LEFT, BASE, RIGHT chunk texts (see getMergeChangeInnerChunks), `null` for absent sides.
 */
export function compareThreesideInner(chunks: readonly [string | null, string | null, string | null],
                                      policy: ComparisonPolicy = "DEFAULT",
                                      indicator: CancellationChecker = EMPTY_CANCELLATION_CHECKER): MergeInnerDifferences | null {
  const [chunk0, chunk1, chunk2] = chunks;
  if (chunk0 === null && chunk1 === null && chunk2 === null) return null; // ---

  if (policy === "IGNORE_WHITESPACES") {
    if (isChunksEquals(chunk0, chunk1, policy) && isChunksEquals(chunk0, chunk2, policy)) {
      // whitespace-only changes, ex: empty lines added/removed
      return { left: [], base: [], right: [] };
    }
  }

  if (chunk0 === null && chunk1 === null ||
      chunk0 === null && chunk2 === null ||
      chunk1 === null && chunk2 === null) { // =--, -=-, --=
    return null;
  }

  if (chunk0 !== null && chunk1 !== null && chunk2 !== null) { // ===
    const fragments1 = ByWordRt.compare(chunk1, chunk0, policy, indicator);
    const fragments2 = ByWordRt.compare(chunk1, chunk2, policy, indicator);

    const left: TextRange[] = [];
    const base: TextRange[] = [];
    const right: TextRange[] = [];

    for (const wordFragment of fragments1) {
      base.push({ startOffset: wordFragment.startOffset1, endOffset: wordFragment.endOffset1 });
      left.push({ startOffset: wordFragment.startOffset2, endOffset: wordFragment.endOffset2 });
    }

    for (const wordFragment of fragments2) {
      base.push({ startOffset: wordFragment.startOffset1, endOffset: wordFragment.endOffset1 });
      right.push({ startOffset: wordFragment.startOffset2, endOffset: wordFragment.endOffset2 });
    }

    return { left, base, right };
  }

  // ==-, =-=, -==
  const side1: ThreeSide = chunk0 !== null ? "LEFT" : "BASE";
  const side2: ThreeSide = chunk2 !== null ? "RIGHT" : "BASE";
  const text1 = selectThreeSide(side1, chunk0, chunk1, chunk2)!;
  const text2 = selectThreeSide(side2, chunk0, chunk1, chunk2)!;

  const wordConflicts = ByWordRt.compare(text1, text2, policy, indicator);

  const ranges = (side: ThreeSide): TextRange[] | null => {
    if (side === side1) return wordConflicts.map((f) => ({ startOffset: f.startOffset1, endOffset: f.endOffset1 }));
    if (side === side2) return wordConflicts.map((f) => ({ startOffset: f.startOffset2, endOffset: f.endOffset2 }));
    return null;
  };

  return { left: ranges("LEFT"), base: ranges("BASE"), right: ranges("RIGHT") };
}

/**
 * MergeThreesideViewer.InnerChunkData.getChunks: chunk texts passed to compareThreesideInner for a change.
 * A side is `null` when it is not changed, already resolved, or empty.
 */
export function getMergeChangeInnerChunks(
  fragment: MergeLineFragment,
  conflictType: MergeConflictType,
  texts: readonly [string, string, string],
  lineOffsets: readonly [LineOffsets, LineOffsets, LineOffsets],
  isResolved: (side: ThreeSide) => boolean = () => false,
): [string | null, string | null, string | null] {
  const chunk = (side: ThreeSide, index: number): string | null => {
    if (!conflictType.isChange(side) || isResolved(side)) return null;

    const startLine = getStartLine(fragment, side);
    const endLine = getEndLine(fragment, side);
    if (startLine === endLine) return null;

    return getLinesContent(texts[index], lineOffsets[index], startLine, endLine);
  };
  return [chunk(THREE_SIDES[0], 0), chunk(THREE_SIDES[1], 1), chunk(THREE_SIDES[2], 2)];
}
