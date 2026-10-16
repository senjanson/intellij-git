import type { Line } from "./ByLineRt";
import { CancellationChecker } from "./DiffConfig";
import { ChangeBuilder, DiffIterableUtil, FairDiffIterable } from "./DiffIterable";
import { expandList } from "./TrimUtil";

/**
 * com.intellij.diff.comparison.ChangeCorrector: base class for two-step diff algorithms.
 * Given matching between some sub-sequences of base sequences - build matching on whole base sequences.
 */
abstract class ChangeCorrector {
  protected readonly builder: ChangeBuilder;

  constructor(
    private readonly length1: number,
    private readonly length2: number,
    private readonly changes: FairDiffIterable,
    protected readonly indicator: CancellationChecker,
  ) {
    this.builder = new ChangeBuilder(length1, length2);
  }

  build(): FairDiffIterable {
    this.execute();
    return DiffIterableUtil.fair(this.builder.finish());
  }

  protected execute(): void {
    let last1 = 0;
    let last2 = 0;

    for (const ch of this.changes.iterateUnchanged()) {
      const count = ch.end1 - ch.start1;
      for (let i = 0; i < count; i++) {
        const [start1, end1] = this.getOriginalRange1(ch.start1 + i);
        const [start2, end2] = this.getOriginalRange2(ch.start2 + i);

        this.matchGap(last1, start1, last2, start2);
        this.builder.markEqual(start1, start2, end1, end2);

        last1 = end1;
        last2 = end2;
      }
    }
    this.matchGap(last1, this.length1, last2, this.length2);
  }

  // match elements in range [start1 - end1) -> [start2 - end2)
  protected abstract matchGap(start1: number, end1: number, start2: number, end2: number): void;

  protected abstract getOriginalRange1(index: number): [number, number];

  protected abstract getOriginalRange2(index: number): [number, number];
}

/** ChangeCorrector.SmartLineChangeCorrector */
export class SmartLineChangeCorrector extends ChangeCorrector {
  constructor(
    private readonly indexes1: readonly number[],
    private readonly indexes2: readonly number[],
    private readonly lines1: readonly Line[],
    private readonly lines2: readonly Line[],
    changes: FairDiffIterable,
    indicator: CancellationChecker,
  ) {
    super(lines1.length, lines2.length, changes, indicator);
  }

  protected matchGap(start1: number, end1: number, start2: number, end2: number): void {
    const expand = expandList(this.lines1, this.lines2, start1, start2, end1, end2);

    const inner1 = this.lines1.slice(expand.start1, expand.end1);
    const inner2 = this.lines2.slice(expand.start2, expand.end2);
    const innerChanges = DiffIterableUtil.diff(inner1, inner2, this.indicator);

    this.builder.markEqual(start1, start2, expand.start1, expand.start2);

    for (const chunk of innerChanges.iterateUnchanged()) {
      this.builder.markEqualCount(expand.start1 + chunk.start1, expand.start2 + chunk.start2, chunk.end1 - chunk.start1);
    }

    this.builder.markEqual(expand.end1, expand.end2, end1, end2);
  }

  protected getOriginalRange1(index: number): [number, number] {
    const offset = this.indexes1[index];
    return [offset, offset + 1];
  }

  protected getOriginalRange2(index: number): [number, number] {
    const offset = this.indexes2[index];
    return [offset, offset + 1];
  }
}
