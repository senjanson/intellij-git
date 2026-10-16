// com.intellij.diff.comparison.iterables: DiffIterable + DiffIterableUtil.
// Iterators are materialized into arrays; the ranges produced are the same as IntelliJ's lazy iterators.
import { Change, Diff, Hashable } from "./Diff";
import { CancellationChecker, check, DiffTooBigException, FilesTooBigForDiffException } from "./DiffConfig";
import { Range } from "./Range";
import { expandList } from "./TrimUtil";

/**
 * Computed differences between two sequences. Ranges are not empty and do not overlap,
 * but are NOT guaranteed to be squashed.
 */
export interface DiffIterable {
  readonly length1: number;
  readonly length2: number;
  iterateChanges(): Range[];
  iterateUnchanged(): Range[];
}

/**
 * Marker: elements are compared one-by-one, so unchanged ranges have equal lengths on both sides.
 * (A structural alias in TS; produced only via DiffIterableUtil.fair.)
 */
export type FairDiffIterable = DiffIterable;

/** ChangeDiffIterableBase over an explicit list of changed ranges. */
class ChangeDiffIterable implements DiffIterable {
  constructor(private readonly changes: readonly Range[], readonly length1: number, readonly length2: number) {}

  iterateChanges(): Range[] {
    return this.changes.slice();
  }

  /** ChangeDiffIterableBase.UnchangedIterator */
  iterateUnchanged(): Range[] {
    const result: Range[] = [];
    const changes = this.changes;
    let index = 0;
    let lastIndex1 = 0;
    let lastIndex2 = 0;

    if (index < changes.length) {
      const first = changes[0];
      if (first.start1 === 0 && first.start2 === 0) {
        lastIndex1 = first.end1;
        lastIndex2 = first.end2;
        index++;
      }
    }

    while (index < changes.length || lastIndex1 !== this.length1 || lastIndex2 !== this.length2) {
      if (index < changes.length) {
        const change = changes[index];
        check(change.start1 >= lastIndex1 || change.start2 >= lastIndex2);
        result.push(new Range(lastIndex1, change.start1, lastIndex2, change.start2));
        lastIndex1 = change.end1;
        lastIndex2 = change.end2;
        index++;
      } else {
        check(this.length1 - lastIndex1 !== 0 || this.length2 - lastIndex2 !== 0);
        result.push(new Range(lastIndex1, this.length1, lastIndex2, this.length2));
        lastIndex1 = this.length1;
        lastIndex2 = this.length2;
      }
    }
    return result;
  }
}

/** InvertedDiffIterableWrapper */
class InvertedDiffIterable implements DiffIterable {
  constructor(private readonly iterable: DiffIterable) {}

  get length1(): number {
    return this.iterable.length1;
  }

  get length2(): number {
    return this.iterable.length2;
  }

  iterateChanges(): Range[] {
    return this.iterable.iterateUnchanged();
  }

  iterateUnchanged(): Range[] {
    return this.iterable.iterateChanges();
  }
}

let shouldVerifyIterable = false;

/** com.intellij.diff.comparison.iterables.DiffIterableUtil */
export const DiffIterableUtil = {
  /** Compare two int arrays. @throws DiffTooBigException */
  diffInts(data1: Int32Array, data2: Int32Array, indicator: CancellationChecker): FairDiffIterable {
    indicator.checkCanceled();
    let change: Change | null;
    try {
      change = Diff.buildChangesInts(data1, data2);
    } catch (e) {
      if (e instanceof FilesTooBigForDiffException) throw new DiffTooBigException();
      throw e;
    }
    return DiffIterableUtil.fair(DiffIterableUtil.createFromChange(change, data1.length, data2.length));
  },

  /** Compare two lists, basing on equals() and hashCode() of its elements. @throws DiffTooBigException */
  diff<T extends Hashable>(objects1: readonly T[], objects2: readonly T[], indicator: CancellationChecker): FairDiffIterable {
    indicator.checkCanceled();
    let change: Change | null;
    try {
      change = Diff.buildChangesObjects(objects1, objects2);
    } catch (e) {
      if (e instanceof FilesTooBigForDiffException) throw new DiffTooBigException();
      throw e;
    }
    return DiffIterableUtil.fair(DiffIterableUtil.createFromChange(change, objects1.length, objects2.length));
  },

  /** create(Diff.Change?, length1, length2) */
  createFromChange(change: Change | null, length1: number, length2: number): DiffIterable {
    const ranges: Range[] = [];
    for (let c = change; c !== null; c = c.link) {
      ranges.push(new Range(c.line0, c.line0 + c.deleted, c.line1, c.line1 + c.inserted));
    }
    const iterable = new ChangeDiffIterable(ranges, length1, length2);
    verify(iterable);
    return iterable;
  },

  /** create(List<Range>, length1, length2) */
  create(ranges: readonly Range[], length1: number, length2: number): DiffIterable {
    const iterable = new ChangeDiffIterable(ranges.slice(), length1, length2);
    verify(iterable);
    return iterable;
  },

  createUnchanged(ranges: readonly Range[], length1: number, length2: number): DiffIterable {
    const invert = DiffIterableUtil.invert(DiffIterableUtil.create(ranges, length1, length2));
    verify(invert);
    return invert;
  },

  invert(iterable: DiffIterable): DiffIterable {
    const wrapper = new InvertedDiffIterable(iterable);
    verify(wrapper);
    return wrapper;
  },

  fair(iterable: DiffIterable): FairDiffIterable {
    verifyFair(iterable);
    return iterable;
  },

  /** Iterate both changed and unchanged ranges one-by-one: [range, isEqual]. */
  iterateAll(iterable: DiffIterable): Array<[Range, boolean]> {
    const result: Array<[Range, boolean]> = [];
    const changes = iterable.iterateChanges();
    let index = 0;

    const peekNextUnchanged = (start1: number, start2: number): Range | null => {
      const nextChange = index < changes.length ? changes[index] : null;
      const range = nextChange !== null
        ? new Range(start1, nextChange.start1, start2, nextChange.start2)
        : new Range(start1, iterable.length1, start2, iterable.length2);
      return range.isEmpty ? null : range;
    };

    let nextUnchanged = peekNextUnchanged(0, 0);
    while (index < changes.length || nextUnchanged !== null) {
      if (nextUnchanged !== null) {
        result.push([nextUnchanged, true]);
        nextUnchanged = null;
        continue;
      }
      const range = changes[index++];
      nextUnchanged = peekNextUnchanged(range.end1, range.end2);
      result.push([range, false]);
    }
    return result;
  },

  /** Test-only switch, as DiffIterableUtil.setVerifyEnabled. */
  setVerifyEnabled(value: boolean): void {
    shouldVerifyIterable = value;
  },
};

function verify(iterable: DiffIterable): void {
  if (!shouldVerifyIterable) return;

  verifyRanges(iterable.iterateChanges());
  verifyRanges(iterable.iterateUnchanged());
  verifyFullCover(iterable);
}

function verifyFair(iterable: DiffIterable): void {
  if (!shouldVerifyIterable) return;

  verify(iterable);
  for (const range of iterable.iterateUnchanged()) {
    check(range.end1 - range.start1 === range.end2 - range.start2);
  }
}

function verifyRanges(ranges: readonly Range[]): void {
  for (const range of ranges) {
    check(range.start1 <= range.end1);
    check(range.start2 <= range.end2);
    check(range.start1 !== range.end1 || range.start2 !== range.end2);
  }
}

function verifyFullCover(iterable: DiffIterable): void {
  let last1 = 0;
  let last2 = 0;
  let lastEquals: boolean | null = null;

  for (const [range, equal] of DiffIterableUtil.iterateAll(iterable)) {
    check(last1 === range.start1);
    check(last2 === range.start2);
    check(lastEquals !== equal);

    last1 = range.end1;
    last2 = range.end2;
    lastEquals = equal;
  }

  check(last1 === iterable.length1);
  check(last2 === iterable.length2);
}

/** DiffIterableUtil.ChangeBuilderBase + ChangeBuilder */
export class ChangeBuilder {
  private _index1 = 0;
  private _index2 = 0;
  private readonly changes: Range[] = [];

  constructor(readonly length1: number, readonly length2: number) {}

  get index1(): number {
    return this._index1;
  }

  get index2(): number {
    return this._index2;
  }

  /** markEqual(index1, index2) / markEqual(index1, index2, end1, end2) */
  markEqual(index1: number, index2: number, end1 = index1 + 1, end2 = index2 + 1): void {
    if (index1 === end1 && index2 === end2) return;

    check(this._index1 <= index1);
    check(this._index2 <= index2);
    check(index1 <= end1);
    check(index2 <= end2);

    if (this._index1 !== index1 || this._index2 !== index2) {
      this.addChange(this._index1, this._index2, index1, index2);
    }
    this._index1 = end1;
    this._index2 = end2;
  }

  /** markEqual(index1, index2, count) */
  markEqualCount(index1: number, index2: number, count: number): void {
    this.markEqual(index1, index2, index1 + count, index2 + count);
  }

  protected doFinish(): void {
    check(this._index1 <= this.length1);
    check(this._index2 <= this.length2);

    if (this.length1 !== this._index1 || this.length2 !== this._index2) {
      this.addChange(this._index1, this._index2, this.length1, this.length2);
      this._index1 = this.length1;
      this._index2 = this.length2;
    }
  }

  protected addChange(start1: number, start2: number, end1: number, end2: number): void {
    this.changes.push(new Range(start1, end1, start2, end2));
  }

  finish(): DiffIterable {
    this.doFinish();
    return DiffIterableUtil.create(this.changes, this.length1, this.length2);
  }
}

/** DiffIterableUtil.ExpandChangeBuilder: trims equal elements on the edges of every change. */
export class ExpandChangeBuilder<T extends Hashable> extends ChangeBuilder {
  constructor(private readonly objects1: readonly T[], private readonly objects2: readonly T[]) {
    super(objects1.length, objects2.length);
  }

  protected override addChange(start1: number, start2: number, end1: number, end2: number): void {
    const range = expandList(this.objects1, this.objects2, start1, start2, end1, end2);
    if (!range.isEmpty) super.addChange(range.start1, range.start2, range.end1, range.end2);
  }
}
