import { ByWordRt } from "./ByWordRt";
import { ComparisonPolicy, ComparisonUtil } from "./ComparisonUtil";
import { CancellationChecker, check, DiffTooBigException, EMPTY_CANCELLATION_CHECKER } from "./DiffConfig";
import { DiffFragment, getEndOffset, getStartOffset, mergeWordFragmentFromRange } from "./fragments";
import { MergeRangeUtil } from "./MergeRangeUtil";
import { MergeRange, Side, ThreeSide } from "./Range";

/** com.intellij.diff.comparison.MergeResolveUtil */
export const MergeResolveUtil = {
  tryResolve(leftText: string, baseText: string, rightText: string,
             indicator: CancellationChecker = EMPTY_CANCELLATION_CHECKER): string | null {
    try {
      const resolved = new SimpleHelper(leftText, baseText, rightText).execute("DEFAULT", indicator);
      if (resolved !== null) return resolved;

      return new SimpleHelper(leftText, baseText, rightText).execute("IGNORE_WHITESPACES", indicator);
    } catch (e) {
      if (e instanceof DiffTooBigException) return null;
      throw e;
    }
  },

  /*
   * Here we assume, that resolve results are explicitly verified by user and can be safely undone.
   * Thus we trade higher chances of incorrect resolve for higher chances of correct resolve.
   *
   * We're making an assertion, that "A-X-B" and "B-X-A" conflicts should produce equal results.
   * This leads us to conclusion, that insertion-insertion conflicts can't be possibly resolved (if inserted fragments are different),
   * because we don't know the right order of inserted chunks (and sorting them alphabetically or by length makes no sense).
   *
   * deleted-inserted conflicts can be resolved by applying both of them.
   * deleted-deleted conflicts can be resolved by merging deleted intervals.
   * modifications can be considered as "insertion + deletion" and resolved accordingly.
   */
  tryGreedyResolve(leftText: string, baseText: string, rightText: string,
                   indicator: CancellationChecker = EMPTY_CANCELLATION_CHECKER): string | null {
    try {
      const resolved = new GreedyHelper(leftText, baseText, rightText).execute("DEFAULT", indicator);
      if (resolved !== null) return resolved;

      return new GreedyHelper(leftText, baseText, rightText).execute("IGNORE_WHITESPACES", indicator);
    } catch (e) {
      if (e instanceof DiffTooBigException) return null;
      throw e;
    }
  },
};

/** MergeResolveUtil.SimpleHelper */
class SimpleHelper {
  private newContent = "";

  private last1 = 0;
  private last2 = 0;
  private last3 = 0;

  private readonly texts: readonly [string, string, string];

  constructor(private readonly leftText: string, private readonly baseText: string, private readonly rightText: string) {
    this.texts = [leftText, baseText, rightText];
  }

  execute(policy: ComparisonPolicy, indicator: CancellationChecker): string | null {
    const changes = ByWordRt.compare3(this.leftText, this.baseText, this.rightText, policy, indicator);

    for (const fragment of changes) {
      const baseRange = this.nextMergeRange(getStartOffset(fragment, "LEFT"),
                                            getStartOffset(fragment, "BASE"),
                                            getStartOffset(fragment, "RIGHT"));
      this.appendBase(baseRange);

      const conflictRange = this.nextMergeRange(getEndOffset(fragment, "LEFT"),
                                                getEndOffset(fragment, "BASE"),
                                                getEndOffset(fragment, "RIGHT"));
      if (!this.appendConflict(conflictRange, policy)) return null;
    }

    const trailingRange = this.nextMergeRange(this.leftText.length, this.baseText.length, this.rightText.length);
    this.appendBase(trailingRange);

    return this.newContent;
  }

  private nextMergeRange(end1: number, end2: number, end3: number): MergeRange {
    const range = new MergeRange(this.last1, end1, this.last2, end2, this.last3, end3);
    this.last1 = end1;
    this.last2 = end2;
    this.last3 = end3;
    return range;
  }

  private appendBase(range: MergeRange): void {
    if (range.isEmpty) return;

    const policy: ComparisonPolicy = "DEFAULT";

    if (this.isUnchangedRange(range, policy)) {
      this.append(range, "BASE");
    } else {
      const type = this.getConflictType(range, policy);
      if (type.isChange("LEFT")) {
        this.append(range, "LEFT");
      } else if (type.isChange("RIGHT")) {
        this.append(range, "RIGHT");
      } else {
        this.append(range, "BASE");
      }
    }
  }

  private appendConflict(range: MergeRange, policy: ComparisonPolicy): boolean {
    const type = this.getConflictType(range, policy);
    if (type.type === "CONFLICT") return false;

    if (type.isChange("LEFT")) {
      this.append(range, "LEFT");
    } else {
      this.append(range, "RIGHT");
    }

    return true;
  }

  private append(range: MergeRange, side: ThreeSide): void {
    switch (side) {
      case "LEFT":
        this.newContent += this.leftText.substring(range.start1, range.end1);
        break;
      case "BASE":
        this.newContent += this.baseText.substring(range.start2, range.end2);
        break;
      case "RIGHT":
        this.newContent += this.rightText.substring(range.start3, range.end3);
        break;
    }
  }

  private getConflictType(range: MergeRange, policy: ComparisonPolicy) {
    return MergeRangeUtil.getWordMergeType(mergeWordFragmentFromRange(range), this.texts, policy);
  }

  private isUnchangedRange(range: MergeRange, policy: ComparisonPolicy): boolean {
    const fragment = mergeWordFragmentFromRange(range);
    return MergeRangeUtil.compareWordMergeContents(fragment, this.texts, policy, "BASE", "LEFT") &&
           MergeRangeUtil.compareWordMergeContents(fragment, this.texts, policy, "BASE", "RIGHT");
  }
}

/** MergeResolveUtil.GreedyHelper */
class GreedyHelper {
  private newContent = "";

  private lastBaseOffset = 0;
  private index1 = 0;
  private index2 = 0;

  constructor(private readonly leftText: string, private readonly baseText: string, private readonly rightText: string) {}

  execute(policy: ComparisonPolicy, indicator: CancellationChecker): string | null {
    const fragments1 = ByWordRt.compare(this.baseText, this.leftText, policy, indicator);
    const fragments2 = ByWordRt.compare(this.baseText, this.rightText, policy, indicator);

    while (true) {
      const changeStart1 = fragments1[this.index1]?.startOffset1 ?? -1;
      const changeStart2 = fragments2[this.index2]?.startOffset1 ?? -1;

      if (changeStart1 === -1 && changeStart2 === -1) {
        // no more changes left
        this.appendBase(this.baseText.length);
        break;
      }

      // skip till the next block of changes
      if (changeStart1 !== -1 && changeStart2 !== -1) {
        this.appendBase(Math.min(changeStart1, changeStart2));
      } else if (changeStart1 !== -1) {
        this.appendBase(changeStart1);
      } else {
        this.appendBase(changeStart2);
      }

      // collect next block of changes, that intersect one another.
      let baseOffsetEnd = this.lastBaseOffset;
      let end1 = this.index1;
      let end2 = this.index2;

      while (true) {
        const next1 = fragments1[end1];
        const next2 = fragments2[end2];

        if (next1 !== undefined && next1.startOffset1 <= baseOffsetEnd) {
          baseOffsetEnd = Math.max(baseOffsetEnd, next1.endOffset1);
          end1++;
          continue;
        }
        if (next2 !== undefined && next2.startOffset1 <= baseOffsetEnd) {
          baseOffsetEnd = Math.max(baseOffsetEnd, next2.endOffset1);
          end2++;
          continue;
        }

        break;
      }
      check(this.index1 !== end1 || this.index2 !== end2);

      const inserted1 = this.getInsertedContent(fragments1, this.index1, end1, "LEFT");
      const inserted2 = this.getInsertedContent(fragments2, this.index2, end2, "RIGHT");
      this.index1 = end1;
      this.index2 = end2;

      // merge and apply deletions
      this.lastBaseOffset = baseOffsetEnd;

      // merge and apply non-conflicted insertions
      if (inserted1.length === 0 && inserted2.length === 0) continue;
      if (inserted2.length === 0) {
        this.newContent += inserted1;
        continue;
      }
      if (inserted1.length === 0) {
        this.newContent += inserted2;
        continue;
      }

      if (ComparisonUtil.isEqualTexts(inserted1, inserted2, policy)) {
        const inserted = inserted1.length <= inserted2.length ? inserted1 : inserted2;
        this.newContent += inserted;
        continue;
      }

      // we faced conflicting insertions - resolve failed
      return null;
    }

    return this.newContent;
  }

  private appendBase(endOffset: number): void {
    if (this.lastBaseOffset === endOffset) return;
    this.newContent += this.baseText.substring(this.lastBaseOffset, endOffset);
    this.lastBaseOffset = endOffset;
  }

  private getInsertedContent(fragments: DiffFragment[], start: number, end: number, side: Side): string {
    const text = side === "LEFT" ? this.leftText : this.rightText;
    let result = "";
    for (const fragment of fragments.slice(start, end)) {
      result += text.substring(fragment.startOffset2, fragment.endOffset2);
    }
    return result;
  }
}
