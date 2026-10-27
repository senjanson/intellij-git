import { ComparisonMergeUtil } from "./ComparisonMergeUtil";
import { ComparisonPolicy, ComparisonUtil } from "./ComparisonUtil";
import { check } from "./DiffConfig";
import { getEndLine, getEndOffset, getStartLine, getStartOffset, MergeLineFragment, MergeWordFragment } from "./fragments";
import { getLinesContent, LineOffsets } from "./LineOffsets";
import { MergeConflictType } from "./MergeConflictType";
import { selectThreeSide, ThreeSide } from "./Range";

type Triple<T> = readonly [T, T, T];

function select<T>(side: ThreeSide, values: Triple<T>): T {
  return selectThreeSide(side, values[0], values[1], values[2]);
}

/** com.intellij.diff.util.MergeRangeUtil */
export const MergeRangeUtil = {
  getMergeType(
    emptiness: (side: ThreeSide) => boolean,
    equality: (side1: ThreeSide, side2: ThreeSide) => boolean,
    trueEquality: ((side1: ThreeSide, side2: ThreeSide) => boolean) | null,
    conflictResolver: () => boolean,
  ): MergeConflictType {
    const isLeftEmpty = emptiness("LEFT");
    const isBaseEmpty = emptiness("BASE");
    const isRightEmpty = emptiness("RIGHT");
    check(!isLeftEmpty || !isBaseEmpty || !isRightEmpty);

    if (isBaseEmpty) {
      if (isLeftEmpty) { // --=
        return new MergeConflictType("INSERTED", false, true);
      } else if (isRightEmpty) { // =--
        return new MergeConflictType("INSERTED", true, false);
      } else { // =-=
        const equalModifications = equality("LEFT", "RIGHT");
        if (equalModifications) {
          return new MergeConflictType("INSERTED", true, true);
        }
        return new MergeConflictType("CONFLICT", true, true, null);
      }
    }

    if (isLeftEmpty && isRightEmpty) { // -=-
      return new MergeConflictType("DELETED", true, true);
    }

    // -==, ==-, ===
    const unchangedLeft = equality("BASE", "LEFT");
    const unchangedRight = equality("BASE", "RIGHT");

    if (unchangedLeft && unchangedRight) {
      check(trueEquality !== null);
      const trueUnchangedLeft = trueEquality("BASE", "LEFT");
      const trueUnchangedRight = trueEquality("BASE", "RIGHT");
      check(!trueUnchangedLeft || !trueUnchangedRight);
      return new MergeConflictType("MODIFIED", !trueUnchangedLeft, !trueUnchangedRight);
    }

    if (unchangedLeft) return new MergeConflictType(isRightEmpty ? "DELETED" : "MODIFIED", false, true);
    if (unchangedRight) return new MergeConflictType(isLeftEmpty ? "DELETED" : "MODIFIED", true, false);

    const equalModifications = equality("LEFT", "RIGHT");
    if (equalModifications) {
      return new MergeConflictType("MODIFIED", true, true);
    }
    const canBeResolved = !isLeftEmpty && !isRightEmpty && conflictResolver();
    return new MergeConflictType("CONFLICT", true, true, canBeResolved ? "TEXT" : null);
  },

  /**
   * Conflict type of a line merge fragment, as computed by IntelliJ's merge viewer (MergeDiffBuilder.rediff).
   * `sequences` and `lineOffsets` are in LEFT, BASE, RIGHT order.
   */
  getLineMergeType(fragment: MergeLineFragment, sequences: Triple<string>, lineOffsets: Triple<LineOffsets>,
                   policy: ComparisonPolicy): MergeConflictType {
    return MergeRangeUtil.getMergeType(
      (side) => isLineMergeIntervalEmpty(fragment, side),
      (side1, side2) => compareLineMergeContents(fragment, sequences, lineOffsets, policy, side1, side2),
      (side1, side2) => compareLineMergeContents(fragment, sequences, lineOffsets, "DEFAULT", side1, side2),
      () => canResolveLineConflict(fragment, sequences, lineOffsets),
    );
  },

  /**
   * getLineLeftToRightThreeSideDiffType (ThreeSideDiffColors.LEFT_TO_RIGHT): a
   * three-side diff of successive versions, where nothing is a conflict.
   */
  getLineLeftToRightThreeSideDiffType(fragment: MergeLineFragment, sequences: Triple<string>, lineOffsets: Triple<LineOffsets>,
                                      policy: ComparisonPolicy): MergeConflictType {
    const emptiness = (side: ThreeSide) => isLineMergeIntervalEmpty(fragment, side);
    const isLeftEmpty = emptiness("LEFT");
    const isBaseEmpty = emptiness("BASE");
    const isRightEmpty = emptiness("RIGHT");
    check(!isLeftEmpty || !isBaseEmpty || !isRightEmpty);
    if (isBaseEmpty) {
      if (isLeftEmpty) return new MergeConflictType("INSERTED", false, true); // --=
      if (isRightEmpty) return new MergeConflictType("DELETED", true, false); // =--
      return new MergeConflictType("MODIFIED", true, true); // =-=
    }
    if (isLeftEmpty && isRightEmpty) return new MergeConflictType("MODIFIED", true, true); // -=-
    // -==, ==-, ===
    const unchangedLeft = compareLineMergeContents(fragment, sequences, lineOffsets, policy, "BASE", "LEFT");
    const unchangedRight = compareLineMergeContents(fragment, sequences, lineOffsets, policy, "BASE", "RIGHT");
    check(!unchangedLeft || !unchangedRight);
    if (unchangedLeft) return new MergeConflictType(isRightEmpty ? "DELETED" : "MODIFIED", false, true);
    if (unchangedRight) return new MergeConflictType(isLeftEmpty ? "INSERTED" : "MODIFIED", true, false);
    return new MergeConflictType("MODIFIED", true, true);
  },

  /** getLineThreeWayDiffType: same as getLineMergeType, without the DEFAULT-policy re-check of ignored changes. */
  getLineThreeWayDiffType(fragment: MergeLineFragment, sequences: Triple<string>, lineOffsets: Triple<LineOffsets>,
                          policy: ComparisonPolicy): MergeConflictType {
    return MergeRangeUtil.getMergeType(
      (side) => isLineMergeIntervalEmpty(fragment, side),
      (side1, side2) => compareLineMergeContents(fragment, sequences, lineOffsets, policy, side1, side2),
      null,
      () => canResolveLineConflict(fragment, sequences, lineOffsets),
    );
  },

  getWordMergeType(fragment: MergeWordFragment, texts: Triple<string>, policy: ComparisonPolicy): MergeConflictType {
    return MergeRangeUtil.getMergeType(
      (side) => getStartOffset(fragment, side) === getEndOffset(fragment, side),
      (side1, side2) => MergeRangeUtil.compareWordMergeContents(fragment, texts, policy, side1, side2),
      null,
      () => false,
    );
  },

  compareWordMergeContents(fragment: MergeWordFragment, texts: Triple<string>, policy: ComparisonPolicy,
                           side1: ThreeSide, side2: ThreeSide): boolean {
    const content1 = select(side1, texts).substring(getStartOffset(fragment, side1), getEndOffset(fragment, side1));
    const content2 = select(side2, texts).substring(getStartOffset(fragment, side2), getEndOffset(fragment, side2));
    return ComparisonUtil.isEqualTexts(content1, content2, policy);
  },
};

function canResolveLineConflict(fragment: MergeLineFragment, sequences: Triple<string>, lineOffsets: Triple<LineOffsets>): boolean {
  const content = (side: ThreeSide): string =>
    getLinesContent(select(side, sequences), select(side, lineOffsets), getStartLine(fragment, side), getEndLine(fragment, side));
  return ComparisonMergeUtil.tryResolveConflict(content("LEFT"), content("BASE"), content("RIGHT")) !== null;
}

function compareLineMergeContents(fragment: MergeLineFragment, sequences: Triple<string>, lineOffsets: Triple<LineOffsets>,
                                  policy: ComparisonPolicy, side1: ThreeSide, side2: ThreeSide): boolean {
  const start1 = getStartLine(fragment, side1);
  const end1 = getEndLine(fragment, side1);
  const start2 = getStartLine(fragment, side2);
  const end2 = getEndLine(fragment, side2);

  if (end2 - start2 !== end1 - start1) return false;

  const sequence1 = select(side1, sequences);
  const sequence2 = select(side2, sequences);
  const offsets1 = select(side1, lineOffsets);
  const offsets2 = select(side2, lineOffsets);

  for (let i = 0; i < end1 - start1; i++) {
    const line1 = start1 + i;
    const line2 = start2 + i;

    const content1 = getLinesContent(sequence1, offsets1, line1, line1 + 1);
    const content2 = getLinesContent(sequence2, offsets2, line2, line2 + 1);
    if (!ComparisonUtil.isEqualTexts(content1, content2, policy)) return false;
  }

  return true;
}

function isLineMergeIntervalEmpty(fragment: MergeLineFragment, side: ThreeSide): boolean {
  return getStartLine(fragment, side) === getEndLine(fragment, side);
}
