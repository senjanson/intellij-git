import { BitSet } from "./BitSet";
import { DiffConfig, FilesTooBigForDiffException } from "./DiffConfig";
import { binarySearch, LCSBuilder, MyersLCS, PatienceIntLCS } from "./LCS";

/** Elements compared by `equals()` + `hashCode()` (the JVM contract the Kotlin code relies on). */
export interface Hashable {
  hashCode(): number;
  equals(other: unknown): boolean;
}

/** com.intellij.diff.util.Enumerator: maps equal objects to the same positive int. */
export class Enumerator<T extends Hashable> {
  private readonly numbers = new Map<number, Array<{ obj: T; number: number }>>();
  private nextNumber = 1;

  enumerate(objects: readonly T[], startShift = 0, endCut = 0): Int32Array {
    const result = new Int32Array(objects.length - startShift - endCut);
    for (let i = 0; i < result.length; i++) {
      result[i] = this.enumerateOne(objects[startShift + i]);
    }
    return result;
  }

  private enumerateOne(obj: T): number {
    if (obj == null) return 0;

    const hash = obj.hashCode();
    let bucket = this.numbers.get(hash);
    if (bucket === undefined) {
      bucket = [];
      this.numbers.set(hash, bucket);
    }
    for (const entry of bucket) {
      if (entry.obj.equals(obj)) return entry.number;
    }
    const number = this.nextNumber++;
    bucket.push({ obj, number });
    return number;
  }
}

/**
 * com.intellij.util.diff.Diff.Change: an entry of an edit script.
 * LINE0 and LINE1 are the first affected lines in the two files (origin 0).
 */
export class Change {
  constructor(
    /** Line number of 1st deleted line. */
    readonly line0: number,
    /** Line number of 1st inserted line. */
    readonly line1: number,
    /** # lines of file 0 changed here. */
    readonly deleted: number,
    /** # lines of file 1 changed here. */
    readonly inserted: number,
    public link: Change | null,
  ) {}

  toList(): Change[] {
    const result: Change[] = [];
    let current: Change | null = this;
    while (current !== null) {
      result.push(current);
      current = current.link;
    }
    return result;
  }
}

/** Diff.ChangeBuilder */
class ChangeBuilder implements LCSBuilder {
  private index1 = 0;
  private index2 = 0;
  firstChange: Change | null = null;
  private lastChange: Change | null = null;

  constructor(startShift: number) {
    this.skip(startShift, startShift);
  }

  addChange(first: number, second: number): void {
    const change = new Change(this.index1, this.index2, first, second, null);
    if (this.lastChange !== null) {
      this.lastChange.link = change;
    } else {
      this.firstChange = change;
    }
    this.lastChange = change;
    this.skip(first, second);
  }

  private skip(first: number, second: number): void {
    this.index1 += first;
    this.index2 += second;
  }

  addEqual(length: number): void {
    this.skip(length, length);
  }
}

/** com.intellij.util.diff.Reindexer: discards unique elements that have no chance to be matched. */
class Reindexer {
  private readonly oldIndices: Array<Int32Array | null> = [null, null];
  private readonly originalLengths = [-1, -1];
  private readonly discardedLengths = [-1, -1];

  discardUnique(ints1: Int32Array, ints2: Int32Array): [Int32Array, Int32Array] {
    const discarded1 = this.discard(ints2, ints1, 0);
    return [discarded1, this.discard(discarded1, ints2, 1)];
  }

  private discard(needed: Int32Array, toDiscard: Int32Array, arrayIndex: number): Int32Array {
    this.originalLengths[arrayIndex] = toDiscard.length;
    const sorted1 = Int32Array.from(needed).sort();
    const discarded: number[] = [];
    const oldIndices: number[] = [];
    for (let i = 0; i < toDiscard.length; i++) {
      const index = toDiscard[i];
      if (binarySearch(sorted1, index) >= 0) {
        discarded.push(index);
        oldIndices.push(i);
      }
    }
    this.oldIndices[arrayIndex] = Int32Array.from(oldIndices);
    this.discardedLengths[arrayIndex] = discarded.length;
    return Int32Array.from(discarded);
  }

  reindex(discardedChanges: [BitSet, BitSet], builder: LCSBuilder): void {
    let changes1: BitSet;
    let changes2: BitSet;
    const originalLengths = this.originalLengths;
    const discardedLengths = this.discardedLengths;

    if (discardedLengths[0] === originalLengths[0] && discardedLengths[1] === originalLengths[1]) {
      changes1 = discardedChanges[0];
      changes2 = discardedChanges[1];
    } else {
      const oldIndices0 = this.oldIndices[0]!;
      const oldIndices1 = this.oldIndices[1]!;
      changes1 = new BitSet(originalLengths[0]);
      changes2 = new BitSet(originalLengths[1]);
      let x = 0;
      let y = 0;
      while (x < discardedLengths[0] || y < discardedLengths[1]) {
        if ((x < discardedLengths[0] && y < discardedLengths[1]) && !discardedChanges[0].get(x) && !discardedChanges[1].get(y)) {
          x = Reindexer.increment(oldIndices0, x, changes1, originalLengths[0]);
          y = Reindexer.increment(oldIndices1, y, changes2, originalLengths[1]);
        } else if (discardedChanges[0].get(x)) {
          changes1.set(oldIndices0[x], true);
          x = Reindexer.increment(oldIndices0, x, changes1, originalLengths[0]);
        } else if (discardedChanges[1].get(y)) {
          changes2.set(oldIndices1[y], true);
          y = Reindexer.increment(oldIndices1, y, changes2, originalLengths[1]);
        }
      }
      if (discardedLengths[0] === 0) {
        changes1.setRange(0, originalLengths[0]);
      } else {
        changes1.setRange(0, oldIndices0[0]);
      }
      if (discardedLengths[1] === 0) {
        changes2.setRange(0, originalLengths[1]);
      } else {
        changes2.setRange(0, oldIndices1[0]);
      }
    }

    let x = 0;
    let y = 0;
    while (x < originalLengths[0] && y < originalLengths[1]) {
      const startX = x;
      while (x < originalLengths[0] && y < originalLengths[1] && !changes1.get(x) && !changes2.get(y)) {
        x++;
        y++;
      }
      if (x > startX) builder.addEqual(x - startX);
      let dx = 0;
      let dy = 0;
      while (x < originalLengths[0] && changes1.get(x)) {
        dx++;
        x++;
      }
      while (y < originalLengths[1] && changes2.get(y)) {
        dy++;
        y++;
      }
      if (dx !== 0 || dy !== 0) builder.addChange(dx, dy);
    }
    if (x !== originalLengths[0] || y !== originalLengths[1]) {
      builder.addChange(originalLengths[0] - x, originalLengths[1] - y);
    }
  }

  private static increment(indexes: Int32Array, i: number, set: BitSet, length: number): number {
    if (i + 1 < indexes.length) {
      set.setRange(indexes[i] + 1, indexes[i + 1]);
    } else {
      set.setRange(indexes[i] + 1, length);
    }
    return i + 1;
  }
}

/** com.intellij.util.diff.Diff */
export const Diff = {
  /** Diff.buildChanges(Array<T>, Array<T>) — elements compared by equals()/hashCode(). */
  buildChangesObjects<T extends Hashable>(objects1: readonly T[], objects2: readonly T[]): Change | null {
    const startShift = getStartShift(objects1.length, objects2.length, (i, j) => objects1[i].equals(objects2[j]));
    const endCut = getEndCut(objects1.length, objects2.length, startShift, (i, j) => objects1[i].equals(objects2[j]));

    const fast = doBuildChangesFast(objects1.length, objects2.length, startShift, endCut);
    if (fast !== undefined) return fast;

    const enumerator = new Enumerator<T>();
    const ints1 = enumerator.enumerate(objects1, startShift, endCut);
    const ints2 = enumerator.enumerate(objects2, startShift, endCut);
    return doBuildChanges(ints1, ints2, new ChangeBuilder(startShift));
  },

  /** Diff.buildChanges(IntArray, IntArray) */
  buildChangesInts(array1: Int32Array, array2: Int32Array): Change | null {
    const startShift = getStartShift(array1.length, array2.length, (i, j) => array1[i] === array2[j]);
    const endCut = getEndCut(array1.length, array2.length, startShift, (i, j) => array1[i] === array2[j]);

    const fast = doBuildChangesFast(array1.length, array2.length, startShift, endCut);
    if (fast !== undefined) return fast;

    const copyArray = startShift !== 0 || endCut !== 0;
    const ints1 = copyArray ? array1.slice(startShift, array1.length - endCut) : array1;
    const ints2 = copyArray ? array2.slice(startShift, array2.length - endCut) : array2;
    return doBuildChanges(ints1, ints2, new ChangeBuilder(startShift));
  },
};

/** Returns `undefined` when the fast path does not apply (Kotlin's `Ref<Change>?` == null). */
function doBuildChangesFast(length1: number, length2: number, startShift: number, endCut: number): Change | null | undefined {
  const trimmedLength1 = length1 - startShift - endCut;
  const trimmedLength2 = length2 - startShift - endCut;
  if (trimmedLength1 !== 0 && trimmedLength2 !== 0) return undefined;
  if (trimmedLength1 !== 0 || trimmedLength2 !== 0) {
    return new Change(startShift, startShift, trimmedLength1, trimmedLength2, null);
  }
  return null;
}

/** @throws FilesTooBigForDiffException */
function doBuildChanges(ints1: Int32Array, ints2: Int32Array, builder: ChangeBuilder): Change | null {
  const reindexer = new Reindexer(); // discard unique elements, that have no chance to be matched
  const discarded = reindexer.discardUnique(ints1, ints2);

  if (discarded[0].length === 0 && discarded[1].length === 0) {
    // assert trimmedLength > 0
    builder.addChange(ints1.length, ints2.length);
    return builder.firstChange;
  }

  let changes: [BitSet, BitSet];
  if (DiffConfig.USE_PATIENCE_ALG) {
    const patienceIntLCS = new PatienceIntLCS(discarded[0], discarded[1]);
    patienceIntLCS.execute();
    changes = patienceIntLCS.changes;
  } else {
    try {
      const intLCS = new MyersLCS(discarded[0], discarded[1]);
      intLCS.executeWithThreshold();
      changes = intLCS.changes;
    } catch (e) {
      if (!(e instanceof FilesTooBigForDiffException)) throw e;
      const patienceIntLCS = new PatienceIntLCS(discarded[0], discarded[1]);
      patienceIntLCS.execute(true);
      changes = patienceIntLCS.changes;
    }
  }

  reindexer.reindex(changes, builder);
  return builder.firstChange;
}

function getStartShift(size1: number, size2: number, equals: (i: number, j: number) => boolean): number {
  const size = Math.min(size1, size2);
  let idx = 0;
  for (let i = 0; i < size; i++) {
    if (!equals(i, i)) break;
    ++idx;
  }
  return idx;
}

function getEndCut(size1: number, size2: number, startShift: number, equals: (i: number, j: number) => boolean): number {
  const size = Math.min(size1, size2) - startShift;
  let idx = 0;
  for (let i = 0; i < size; i++) {
    if (!equals(size1 - i - 1, size2 - i - 1)) break;
    ++idx;
  }
  return idx;
}
