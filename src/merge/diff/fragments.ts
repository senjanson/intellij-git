import { check } from "./DiffConfig";
import { MergeRange, selectThreeSide, ThreeSide } from "./Range";

/** com.intellij.diff.fragments.DiffFragment: modified part of the text. */
export interface DiffFragment {
  readonly startOffset1: number;
  readonly endOffset1: number;
  readonly startOffset2: number;
  readonly endOffset2: number;
}

/** com.intellij.diff.fragments.DiffFragmentImpl */
export function createDiffFragment(startOffset1: number, endOffset1: number, startOffset2: number, endOffset2: number): DiffFragment {
  check(startOffset1 !== endOffset1 || startOffset2 !== endOffset2,
        `DiffFragmentImpl should not be empty: [${startOffset1}, ${endOffset1}) - [${startOffset2}, ${endOffset2})`);
  check(startOffset1 <= endOffset1 && startOffset2 <= endOffset2,
        `DiffFragmentImpl is invalid: [${startOffset1}, ${endOffset1}) - [${startOffset2}, ${endOffset2})`);
  return { startOffset1, endOffset1, startOffset2, endOffset2 };
}

/**
 * com.intellij.diff.fragments.LineFragment
 * Offset ranges cover whole line, including '\n' at the end. But '\n' can be absent for the last line.
 */
export interface LineFragment extends DiffFragment {
  readonly startLine1: number;
  readonly endLine1: number;
  readonly startLine2: number;
  readonly endLine2: number;
  /** Inner changes relative to the fragment start; `null` means no inner similarities were found. */
  readonly innerFragments: readonly DiffFragment[] | null;
}

/** com.intellij.diff.fragments.LineFragmentImpl */
export function createLineFragment(
  startLine1: number, endLine1: number, startLine2: number, endLine2: number,
  startOffset1: number, endOffset1: number, startOffset2: number, endOffset2: number,
  innerFragments: readonly DiffFragment[] | null = null,
): LineFragment {
  check(startLine1 !== endLine1 || startLine2 !== endLine2, "LineFragmentImpl should not be empty");
  check(startLine1 <= endLine1 && startLine2 <= endLine2 && startOffset1 <= endOffset1 && startOffset2 <= endOffset2,
        "LineFragmentImpl is invalid");
  return {
    startLine1, endLine1, startLine2, endLine2,
    startOffset1, endOffset1, startOffset2, endOffset2,
    innerFragments: dropWholeChangedFragments(innerFragments, endOffset1 - startOffset1, endOffset2 - startOffset2),
  };
}

function dropWholeChangedFragments(fragments: readonly DiffFragment[] | null, length1: number, length2: number): readonly DiffFragment[] | null {
  if (fragments !== null && fragments.length === 1) {
    const diffFragment = fragments[0];
    if (diffFragment.startOffset1 === 0 && diffFragment.startOffset2 === 0 &&
        diffFragment.endOffset1 === length1 && diffFragment.endOffset2 === length2) {
      return null;
    }
  }
  return fragments;
}

/**
 * com.intellij.diff.fragments.MergeLineFragment (MergeLineFragmentImpl).
 * Side 1 = LEFT, 2 = BASE, 3 = RIGHT.
 */
export interface MergeLineFragment {
  readonly startLine1: number;
  readonly endLine1: number;
  readonly startLine2: number;
  readonly endLine2: number;
  readonly startLine3: number;
  readonly endLine3: number;
}

/** MergeLineFragment.getStartLine(side) */
export function getStartLine(fragment: MergeLineFragment, side: ThreeSide): number {
  return selectThreeSide(side, fragment.startLine1, fragment.startLine2, fragment.startLine3);
}

/** MergeLineFragment.getEndLine(side) */
export function getEndLine(fragment: MergeLineFragment, side: ThreeSide): number {
  return selectThreeSide(side, fragment.endLine1, fragment.endLine2, fragment.endLine3);
}

/** MergeLineFragmentImpl(MergeRange) */
export function mergeLineFragmentFromRange(range: MergeRange): MergeLineFragment {
  return {
    startLine1: range.start1, endLine1: range.end1,
    startLine2: range.start2, endLine2: range.end2,
    startLine3: range.start3, endLine3: range.end3,
  };
}

/** com.intellij.diff.fragments.MergeWordFragment (MergeWordFragmentImpl). Side 1 = LEFT, 2 = BASE, 3 = RIGHT. */
export interface MergeWordFragment {
  readonly startOffset1: number;
  readonly endOffset1: number;
  readonly startOffset2: number;
  readonly endOffset2: number;
  readonly startOffset3: number;
  readonly endOffset3: number;
}

/** MergeWordFragment.getStartOffset(side) */
export function getStartOffset(fragment: MergeWordFragment, side: ThreeSide): number {
  return selectThreeSide(side, fragment.startOffset1, fragment.startOffset2, fragment.startOffset3);
}

/** MergeWordFragment.getEndOffset(side) */
export function getEndOffset(fragment: MergeWordFragment, side: ThreeSide): number {
  return selectThreeSide(side, fragment.endOffset1, fragment.endOffset2, fragment.endOffset3);
}

/** MergeWordFragmentImpl(MergeRange) */
export function mergeWordFragmentFromRange(range: MergeRange): MergeWordFragment {
  return {
    startOffset1: range.start1, endOffset1: range.end1,
    startOffset2: range.start2, endOffset2: range.end2,
    startOffset3: range.start3, endOffset3: range.end3,
  };
}
