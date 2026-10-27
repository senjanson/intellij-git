// TypeScript port of IntelliJ's diff/merge comparison (intellij/platform/util/diff): three-way line merge,
// conflict classification, "magic wand" conflict resolve and word-level merge inner highlighting.
export type { ComparisonPolicy } from "./ComparisonUtil";
export { ComparisonUtil } from "./ComparisonUtil";
export type { CancellationChecker } from "./DiffConfig";
export { DiffConfig, DiffTooBigException, EMPTY_CANCELLATION_CHECKER } from "./DiffConfig";
export type { Side, ThreeSide } from "./Range";
export { MergeRange, Range, THREE_SIDES } from "./Range";
export type { DiffFragment, LineFragment, MergeLineFragment, MergeWordFragment } from "./fragments";
export { getEndLine, getEndOffset, getStartLine, getStartOffset } from "./fragments";
export type { LineOffsets, LinesRange } from "./LineOffsets";
export { createLineOffsets, getLines, getLinesContent, getLinesRange } from "./LineOffsets";
export type { MergeConflictResolutionStrategy, MergeConflictTypeKind } from "./MergeConflictType";
export { MergeConflictType } from "./MergeConflictType";
export { MergeRangeUtil } from "./MergeRangeUtil";
export { ComparisonMergeUtil } from "./ComparisonMergeUtil";
export { MergeResolveUtil } from "./MergeResolveUtil";
export type { MergeInnerDifferences, TextRange } from "./ComparisonManager";
export {
  compareLines, compareLines3, compareThreesideInner, compareWords, getInnerDifferences, getMergeChangeInnerChunks,
  mergeLines, mergeWords,
} from "./ComparisonManager";

import { ComparisonMergeUtil } from "./ComparisonMergeUtil";
import { ComparisonPolicy } from "./ComparisonUtil";
import { MergeLineFragment } from "./fragments";
import { LineOffsets } from "./LineOffsets";
import { MergeConflictType } from "./MergeConflictType";
import { MergeRangeUtil } from "./MergeRangeUtil";

/** MergeRangeUtil.getLineMergeType: conflict type of a mergeLines() chunk (sides in LEFT, BASE, RIGHT order). */
export function getLineMergeType(
  fragment: MergeLineFragment,
  sequences: readonly [string, string, string],
  lineOffsets: readonly [LineOffsets, LineOffsets, LineOffsets],
  policy: ComparisonPolicy = "DEFAULT",
): MergeConflictType {
  return MergeRangeUtil.getLineMergeType(fragment, sequences, lineOffsets, policy);
}

/** MergeRangeUtil.getLineLeftToRightThreeSideDiffType: the type of a chunk in a three-side diff (no conflicts). */
export function getLineLeftToRightThreeSideDiffType(
  fragment: MergeLineFragment,
  sequences: readonly [string, string, string],
  lineOffsets: readonly [LineOffsets, LineOffsets, LineOffsets],
  policy: ComparisonPolicy = "DEFAULT",
): MergeConflictType {
  return MergeRangeUtil.getLineLeftToRightThreeSideDiffType(fragment, sequences, lineOffsets, policy);
}

/** ComparisonMergeUtil.tryResolveConflict: "magic wand" resolve of conflicting chunk texts, `null` if impossible. */
export function tryResolveConflict(left: string, base: string, right: string): string | null {
  return ComparisonMergeUtil.tryResolveConflict(left, base, right);
}
