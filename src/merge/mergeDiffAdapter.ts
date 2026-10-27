/**
 * The merge model's view of the ported IntelliJ diff algorithms
 * (src/merge/diff): MergeDiffBuilder.rediff and DiffUtil.compareThreesideInner
 * with sides as indexes (0 = LEFT, 1 = BASE, 2 = RIGHT).
 */
import {
  compareThreesideInner,
  createLineOffsets,
  getLineLeftToRightThreeSideDiffType,
  getLineMergeType,
  mergeLines,
  tryResolveConflict,
  type ComparisonPolicy,
  type MergeConflictType,
  type MergeInnerDifferences,
  type ThreeSide as ThreeSideName,
} from "./diff";

export type { ComparisonPolicy, MergeInnerDifferences };

export type MergeChangeType = "INSERTED" | "DELETED" | "MODIFIED" | "CONFLICT";

const SIDE_NAMES: readonly ThreeSideName[] = ["LEFT", "BASE", "RIGHT"];

/** MergeConflictType with sides as indexes. */
export interface MergeConflictTypeInfo {
  readonly type: MergeChangeType;
  isChange(side: 0 | 1 | 2): boolean;
  canBeResolved(): boolean;
  readonly resolutionStrategy: "DEFAULT" | "TEXT" | "SEMANTIC" | null;
}

/** MergeLineFragment as [left, base, right] line ranges. */
export interface MergeFragment {
  readonly start: readonly [number, number, number];
  readonly end: readonly [number, number, number];
}

function conflictTypeInfo(type: MergeConflictType): MergeConflictTypeInfo {
  return {
    type: type.type,
    isChange: (side) => type.isChange(SIDE_NAMES[side]),
    canBeResolved: () => type.canBeResolved(),
    get resolutionStrategy() {
      return type.resolutionStrategy;
    },
  };
}

/**
 * MergeDiffBuilder.rediff: the chunks and their conflict types; `leftToRight`
 * types them as SimpleThreesideTextDiffProvider does in LEFT_TO_RIGHT mode.
 */
export function computeMergeFragments(
  texts: readonly [string, string, string],
  policy: ComparisonPolicy,
  leftToRight = false,
): Array<{ fragment: MergeFragment; conflictType: MergeConflictTypeInfo }> {
  const fragments = mergeLines(texts[0], texts[1], texts[2], policy);
  const offsets = [createLineOffsets(texts[0]), createLineOffsets(texts[1]), createLineOffsets(texts[2])] as const;
  return fragments.map((fragment) => ({
    fragment: {
      start: [fragment.startLine1, fragment.startLine2, fragment.startLine3],
      end: [fragment.endLine1, fragment.endLine2, fragment.endLine3],
    },
    conflictType: conflictTypeInfo(leftToRight
      ? getLineLeftToRightThreeSideDiffType(fragment, texts, offsets, policy)
      : getLineMergeType(fragment, texts, offsets, policy)),
  }));
}

/** ComparisonMergeUtil.tryResolveConflict. */
export function tryResolveConflictText(left: string, base: string, right: string): string | null {
  return tryResolveConflict(left, base, right);
}

/** DiffUtil.compareThreesideInner: word ranges of one chunk, per side. */
export function compareInner(
  chunks: readonly [string | null, string | null, string | null],
  policy: ComparisonPolicy,
): MergeInnerDifferences | null {
  try {
    return compareThreesideInner(chunks, policy);
  } catch {
    return null;
  }
}
