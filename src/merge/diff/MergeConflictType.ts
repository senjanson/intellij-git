import { ThreeSide } from "./Range";

/**
 * com.intellij.diff.util.MergeConflictResolutionStrategy
 * DEFAULT - only available when there is no conflict;
 * TEXT - the changes do not overlap at the word level (ComparisonMergeUtil.tryResolveConflict);
 * SEMANTIC - resolved by a language-specific resolver.
 */
export type MergeConflictResolutionStrategy = "DEFAULT" | "TEXT" | "SEMANTIC";

/** MergeConflictType.Type */
export type MergeConflictTypeKind = "INSERTED" | "DELETED" | "MODIFIED" | "CONFLICT";

/** com.intellij.diff.util.MergeConflictType */
export class MergeConflictType {
  constructor(
    readonly type: MergeConflictTypeKind,
    private readonly leftChange: boolean,
    private readonly rightChange: boolean,
    public resolutionStrategy: MergeConflictResolutionStrategy | null = "DEFAULT",
  ) {}

  canBeResolved(): boolean {
    return this.resolutionStrategy !== null;
  }

  /** isChange(Side) / isChange(ThreeSide): BASE is always considered changed. */
  isChange(side: ThreeSide): boolean {
    switch (side) {
      case "LEFT":
        return this.leftChange;
      case "BASE":
        return true;
      case "RIGHT":
        return this.rightChange;
    }
  }
}
