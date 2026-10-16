import { CancellationChecker, check, DiffConfig } from "./DiffConfig";
import { FairDiffIterable } from "./DiffIterable";
import { MergeResolveUtil } from "./MergeResolveUtil";
import { MergeRange, Range, Side, sideFromLeft } from "./Range";

/** ComparisonMergeUtil.SideEquality */
export type SideEquality = (leftIndex: number, baseIndex: number, rightIndex: number) => boolean;

/** com.intellij.diff.comparison.ComparisonMergeUtil */
export const ComparisonMergeUtil = {
  buildSimple(fragments1: FairDiffIterable, fragments2: FairDiffIterable, _indicator: CancellationChecker): MergeRange[] {
    check(fragments1.length1 === fragments2.length1);
    return new FairMergeBuilder(new ChangeBuilder()).execute(fragments1, fragments2);
  },

  buildMerge(fragments1: FairDiffIterable, fragments2: FairDiffIterable, trueEquality: SideEquality,
             _indicator: CancellationChecker): MergeRange[] {
    check(fragments1.length1 === fragments2.length1);
    return new FairMergeBuilder(new IgnoringChangeBuilder(trueEquality)).execute(fragments1, fragments2);
  },

  /** "Magic wand" text resolve of a conflict; honors DiffConfig.USE_GREEDY_MERGE_MAGIC_RESOLVE. */
  tryResolveConflict(leftText: string, baseText: string, rightText: string): string | null {
    if (DiffConfig.USE_GREEDY_MERGE_MAGIC_RESOLVE) {
      return MergeResolveUtil.tryGreedyResolve(leftText, baseText, rightText);
    }
    return MergeResolveUtil.tryResolve(leftText, baseText, rightText);
  },
};

/** ComparisonMergeUtil.FairMergeBuilder */
class FairMergeBuilder {
  constructor(private readonly changesBuilder: ChangeBuilder) {}

  execute(fragments1: FairDiffIterable, fragments2: FairDiffIterable): MergeRange[] {
    const unchanged1 = fragments1.iterateUnchanged();
    const unchanged2 = fragments2.iterateUnchanged();
    let index1 = 0;
    let index2 = 0;

    while (index1 < unchanged1.length && index2 < unchanged2.length) {
      const side = this.add(unchanged1[index1], unchanged2[index2]);
      if (side === "LEFT") index1++;
      else index2++;
    }

    return this.changesBuilder.finish(fragments1.length2, fragments1.length1, fragments2.length2);
  }

  private add(range1: Range, range2: Range): Side {
    const start1 = range1.start1;
    const end1 = range1.end1;

    const start2 = range2.start1;
    const end2 = range2.end1;

    if (end1 <= start2) return "LEFT";
    if (end2 <= start1) return "RIGHT";

    const startBase = Math.max(start1, start2);
    const endBase = Math.min(end1, end2);
    const count = endBase - startBase;

    const startShift1 = startBase - start1;
    const startShift2 = startBase - start2;

    const startLeft = range1.start2 + startShift1;
    const endLeft = startLeft + count;
    const startRight = range2.start2 + startShift2;
    const endRight = startRight + count;

    this.changesBuilder.markEqual(startLeft, startBase, startRight, endLeft, endBase, endRight);

    return sideFromLeft(end1 <= end2);
  }
}

/** ComparisonMergeUtil.ChangeBuilder */
class ChangeBuilder {
  protected readonly changes: MergeRange[] = [];

  private index1 = 0;
  private index2 = 0;
  private index3 = 0;

  protected addChange(start1: number, start2: number, start3: number, end1: number, end2: number, end3: number): void {
    if (start1 === end1 && start2 === end2 && start3 === end3) return;
    this.changes.push(new MergeRange(start1, end1, start2, end2, start3, end3));
  }

  markEqual(start1: number, start2: number, start3: number, end1: number, end2: number, end3: number): void {
    check(this.index1 <= start1);
    check(this.index2 <= start2);
    check(this.index3 <= start3);
    check(start1 <= end1);
    check(start2 <= end2);
    check(start3 <= end3);

    this.processChange(this.index1, this.index2, this.index3, start1, start2, start3);

    this.index1 = end1;
    this.index2 = end2;
    this.index3 = end3;
  }

  finish(length1: number, length2: number, length3: number): MergeRange[] {
    check(this.index1 <= length1);
    check(this.index2 <= length2);
    check(this.index3 <= length3);

    this.processChange(this.index1, this.index2, this.index3, length1, length2, length3);

    return this.changes;
  }

  protected processChange(start1: number, start2: number, start3: number, end1: number, end2: number, end3: number): void {
    this.addChange(start1, start2, start3, end1, end2, end3);
  }
}

/** ComparisonMergeUtil.IgnoringChangeBuilder: splits "unchanged" blocks that differ under the DEFAULT policy. */
class IgnoringChangeBuilder extends ChangeBuilder {
  constructor(private readonly trueEquality: SideEquality) {
    super();
  }

  protected override processChange(start1: number, start2: number, start3: number,
                                   end1: number, end2: number, end3: number): void {
    const lastChange = this.changes.length === 0 ? null : this.changes[this.changes.length - 1];
    const unchangedStart1 = lastChange?.end1 ?? 0;
    const unchangedStart2 = lastChange?.end2 ?? 0;
    const unchangedStart3 = lastChange?.end3 ?? 0;
    this.addIgnoredChanges(unchangedStart1, unchangedStart2, unchangedStart3, start1, start2, start3);

    this.addChange(start1, start2, start3, end1, end2, end3);
  }

  private addIgnoredChanges(start1: number, start2: number, start3: number, end1: number, end2: number, end3: number): void {
    const count = end2 - start2;
    check(end1 - start1 === count);
    check(end3 - start3 === count);

    let firstIgnoredCount = -1;
    for (let i = 0; i < count; i++) {
      const isIgnored = !this.trueEquality(start1 + i, start2 + i, start3 + i);
      const previousAreIgnored = firstIgnoredCount !== -1;

      if (isIgnored && !previousAreIgnored) {
        firstIgnoredCount = i;
      }
      if (!isIgnored && previousAreIgnored) {
        this.addChange(start1 + firstIgnoredCount, start2 + firstIgnoredCount, start3 + firstIgnoredCount,
                       start1 + i, start2 + i, start3 + i);
        firstIgnoredCount = -1;
      }
    }

    if (firstIgnoredCount !== -1) {
      this.addChange(start1 + firstIgnoredCount, start2 + firstIgnoredCount, start3 + firstIgnoredCount,
                     start1 + count, start2 + count, start3 + count);
    }
  }
}
