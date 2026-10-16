import { BitSet } from "./BitSet";
import { check, DiffConfig, FilesTooBigForDiffException } from "./DiffConfig";

/** com.intellij.util.diff.LCSBuilder */
export interface LCSBuilder {
  addEqual(length: number): void;
  addChange(first: number, second: number): void;
}

/** IntArray.binarySearch from Reindexer.kt (kotlin stdlib semantics). */
export function binarySearch(array: ArrayLike<number>, element: number, fromIndex = 0, toIndex = array.length): number {
  if (fromIndex > toIndex) throw new Error(`fromIndex (${fromIndex}) is greater than toIndex (${toIndex}).`);
  if (fromIndex < 0) throw new RangeError(`fromIndex (${fromIndex}) is less than zero.`);
  if (toIndex > array.length) throw new RangeError(`toIndex (${toIndex}) is greater than size (${array.length}).`);

  let l = fromIndex;
  let r = toIndex - 1;
  while (l <= r) {
    const m = (l + r) >>> 1;
    const midElement = array[m];
    if (midElement < element) {
      l = m + 1;
    } else if (midElement > element) {
      r = m - 1;
    } else {
      return m;
    }
  }
  return -(l + 1);
}

/**
 * com.intellij.util.diff.MyersLCS
 * E.W. Myers / An O(ND) Difference Algorithm and Its Variations / 1986. O(ND) runtime, O(N) memory.
 */
export class MyersLCS {
  private readonly vForward: Int32Array;
  private readonly vBackward: Int32Array;

  constructor(
    private readonly first: Int32Array,
    private readonly second: Int32Array,
    private readonly start1 = 0,
    private readonly count1 = first.length,
    private readonly start2 = 0,
    private readonly count2 = second.length,
    private readonly changes1 = new BitSet(first.length),
    private readonly changes2 = new BitSet(second.length),
  ) {
    changes1.setRange(start1, start1 + count1);
    changes2.setRange(start2, start2 + count2);

    const totalSequenceLength = count1 + count2;
    this.vForward = new Int32Array(totalSequenceLength + 1);
    this.vBackward = new Int32Array(totalSequenceLength + 1);
  }

  /** Runs O(ND) Myers algorithm where D is bound by A + B * sqrt(N). */
  executeLinear(): void {
    const threshold = 20000 + 10 * Math.floor(Math.sqrt(this.count1 + this.count2));
    this.executeImpl(threshold, false);
  }

  execute(): void {
    this.executeImpl(this.count1 + this.count2, false);
  }

  /** @throws FilesTooBigForDiffException */
  executeWithThreshold(): void {
    const threshold = Math.max(20000 + 10 * Math.floor(Math.sqrt(this.count1 + this.count2)), DiffConfig.DELTA_THRESHOLD_SIZE);
    this.executeImpl(threshold, true);
  }

  private executeImpl(threshold: number, throwException: boolean): void {
    if (this.count1 === 0 || this.count2 === 0) return;
    this.executeRange(0, this.count1, 0, this.count2, Math.min(threshold, this.count1 + this.count2), throwException);
  }

  // LCS( old[oldStart, oldEnd), new[newStart, newEnd) )
  private executeRange(oldStart: number, oldEnd: number, newStart: number, newEnd: number, differenceEstimate: number,
                       throwException: boolean): void {
    check(oldStart <= oldEnd && newStart <= newEnd);
    if (!(oldStart < oldEnd && newStart < newEnd)) return;

    const vForward = this.vForward;
    const vBackward = this.vBackward;
    const oldLength = oldEnd - oldStart;
    const newLength = newEnd - newStart;
    vForward[newLength + 1] = 0;
    vBackward[newLength + 1] = 0;
    const halfD = Math.floor((differenceEstimate + 1) / 2);
    let xx = -1;
    let kk = -1;
    let td = -1;

    loop: for (let d = 0; d <= halfD; d++) {
      const L = newLength + Math.max(-d, -newLength + ((d ^ newLength) & 1));
      const R = newLength + Math.min(d, oldLength - ((d ^ oldLength) & 1));

      for (let k = L; k <= R; k += 2) {
        let x = k === L || (k !== R && vForward[k - 1] < vForward[k + 1]) ? vForward[k + 1] : vForward[k - 1] + 1;
        const y = x - k + newLength;
        x += this.commonSubsequenceLengthForward(oldStart + x, newStart + y,
                                                 Math.min(oldEnd - oldStart - x, newEnd - newStart - y));
        vForward[k] = x;
      }

      if ((oldLength - newLength) % 2 !== 0) {
        for (let k = L; k <= R; k += 2) {
          if (oldLength - (d - 1) <= k && k <= oldLength + (d - 1)) {
            if (vForward[k] + vBackward[newLength + oldLength - k] >= oldLength) {
              xx = vForward[k];
              kk = k;
              td = 2 * d - 1;
              break loop;
            }
          }
        }
      }

      for (let k = L; k <= R; k += 2) {
        let x = k === L || (k !== R && vBackward[k - 1] < vBackward[k + 1]) ? vBackward[k + 1] : vBackward[k - 1] + 1;
        const y = x - k + newLength;
        x += this.commonSubsequenceLengthBackward(oldEnd - 1 - x, newEnd - 1 - y,
                                                  Math.min(oldEnd - oldStart - x, newEnd - newStart - y));
        vBackward[k] = x;
      }

      if ((oldLength - newLength) % 2 === 0) {
        for (let k = L; k <= R; k += 2) {
          if (oldLength - d <= k && k <= oldLength + d) {
            if (vForward[oldLength + newLength - k] + vBackward[k] >= oldLength) {
              xx = oldLength - vBackward[k];
              kk = oldLength + newLength - k;
              td = 2 * d;
              break loop;
            }
          }
        }
      }
    }

    if (td > 1) {
      const yy = xx - kk + newLength;
      const oldDiff = Math.floor((td + 1) / 2);
      if (0 < xx && 0 < yy) this.executeRange(oldStart, oldStart + xx, newStart, newStart + yy, oldDiff, throwException);
      if (oldStart + xx < oldEnd && newStart + yy < newEnd) {
        this.executeRange(oldStart + xx, oldEnd, newStart + yy, newEnd, td - oldDiff, throwException);
      }
    } else if (td >= 0) {
      let x = oldStart;
      let y = newStart;
      while (x < oldEnd && y < newEnd) {
        const commonLength = this.commonSubsequenceLengthForward(x, y, Math.min(oldEnd - x, newEnd - y));
        if (commonLength > 0) {
          this.addUnchanged(x, y, commonLength);
          x += commonLength;
          y += commonLength;
        } else if (oldEnd - oldStart > newEnd - newStart) {
          ++x;
        } else {
          ++y;
        }
      }
    } else {
      // The difference is more than the given estimate
      if (throwException) throw new FilesTooBigForDiffException();
    }
  }

  private addUnchanged(start1: number, start2: number, count: number): void {
    this.changes1.setRange(this.start1 + start1, this.start1 + start1 + count, false);
    this.changes2.setRange(this.start2 + start2, this.start2 + start2 + count, false);
  }

  private commonSubsequenceLengthForward(oldIndex: number, newIndex: number, maxLength: number): number {
    let x = oldIndex;
    let y = newIndex;
    maxLength = Math.min(maxLength, Math.min(this.count1 - oldIndex, this.count2 - newIndex));
    while (x - oldIndex < maxLength && this.first[this.start1 + x] === this.second[this.start2 + y]) {
      ++x;
      ++y;
    }
    return x - oldIndex;
  }

  private commonSubsequenceLengthBackward(oldIndex: number, newIndex: number, maxLength: number): number {
    let x = oldIndex;
    let y = newIndex;
    maxLength = Math.min(maxLength, Math.min(oldIndex, newIndex) + 1);
    while (oldIndex - x < maxLength && this.first[this.start1 + x] === this.second[this.start2 + y]) {
      --x;
      --y;
    }
    return oldIndex - x;
  }

  get changes(): [BitSet, BitSet] {
    return [this.changes1, this.changes2];
  }
}

/** com.intellij.util.diff.UniqueLCS */
export class UniqueLCS {
  constructor(
    private readonly first: Int32Array,
    private readonly second: Int32Array,
    private readonly start1 = 0,
    private readonly count1 = first.length,
    private readonly start2 = 0,
    private readonly count2 = second.length,
  ) {}

  execute(): [Int32Array, Int32Array] | null {
    // map: key -> (offset1 + 1)
    // match: offset1 -> (offset2 + 1)
    const map = new Map<number, number>();
    const match = new Int32Array(this.count1);

    for (let i = 0; i < this.count1; i++) {
      const index = this.start1 + i;
      const value = map.get(this.first[index]) ?? 0;

      if (value === -1) continue;
      if (value === 0) {
        map.set(this.first[index], i + 1);
      } else {
        map.set(this.first[index], -1);
      }
    }

    let count = 0;
    for (let i = 0; i < this.count2; i++) {
      const index = this.start2 + i;
      const value = map.get(this.second[index]) ?? 0;

      if (value === 0 || value === -1) continue;
      if (match[value - 1] === 0) {
        match[value - 1] = i + 1;
        count++;
      } else {
        match[value - 1] = 0;
        map.set(this.second[index], -1);
        count--;
      }
    }

    if (count === 0) return null;

    // Largest increasing subsequence on unique elements
    const sequence = new Int32Array(count);
    const lastElement = new Int32Array(count);
    const predecessor = new Int32Array(this.count1);

    let length = 0;
    for (let i = 0; i < this.count1; i++) {
      if (match[i] === 0) continue;

      const j = UniqueLCS.binarySearch(sequence, match[i], length);
      if (j === length || match[i] < sequence[j]) {
        sequence[j] = match[i];
        lastElement[j] = i;
        predecessor[i] = j > 0 ? lastElement[j - 1] : -1;
        if (j === length) {
          length++;
        }
      }
    }

    const ret: [Int32Array, Int32Array] = [new Int32Array(length), new Int32Array(length)];

    let i = length - 1;
    let curr = lastElement[length - 1];
    while (curr !== -1) {
      ret[0][i] = curr;
      ret[1][i] = match[curr] - 1;
      i--;
      curr = predecessor[curr];
    }

    return ret;
  }

  // find max i: a[i] < val; return i + 1; assert a[i] != val
  private static binarySearch(sequence: Int32Array, value: number, length: number): number {
    const i = binarySearch(sequence, value, 0, length);
    check(i < 0);
    return -i - 1;
  }
}

/** com.intellij.util.diff.PatienceIntLCS */
export class PatienceIntLCS {
  constructor(
    private readonly first: Int32Array,
    private readonly second: Int32Array,
    private readonly start1 = 0,
    private readonly count1 = first.length,
    private readonly start2 = 0,
    private readonly count2 = second.length,
    private readonly changes1 = new BitSet(first.length),
    private readonly changes2 = new BitSet(second.length),
  ) {}

  /** @throws FilesTooBigForDiffException */
  execute(failOnSmallReduction = false): void {
    const thresholdCheckCounter = failOnSmallReduction ? 2 : -1;
    this.executeRange(this.start1, this.count1, this.start2, this.count2, thresholdCheckCounter);
  }

  private executeRange(start1: number, count1: number, start2: number, count2: number, thresholdCheckCounter: number): void {
    if (count1 === 0 && count2 === 0) return;

    if (count1 === 0 || count2 === 0) {
      this.addChange(start1, count1, start2, count2);
      return;
    }

    const startOffset = this.matchForward(start1, count1, start2, count2);
    start1 += startOffset;
    start2 += startOffset;
    count1 -= startOffset;
    count2 -= startOffset;

    const endOffset = this.matchBackward(start1, count1, start2, count2);
    count1 -= endOffset;
    count2 -= endOffset;

    if (count1 === 0 || count2 === 0) {
      this.addChange(start1, count1, start2, count2);
      return;
    }

    if (thresholdCheckCounter === 0) this.checkReduction(count1, count2);
    thresholdCheckCounter = Math.max(-1, thresholdCheckCounter - 1);

    const uniqueLCS = new UniqueLCS(this.first, this.second, start1, count1, start2, count2);
    const matching = uniqueLCS.execute();

    if (matching === null) {
      if (thresholdCheckCounter >= 0) this.checkReduction(count1, count2);
      const intLCS = new MyersLCS(this.first, this.second, start1, count1, start2, count2, this.changes1, this.changes2);
      intLCS.executeLinear();
      return;
    }

    let s1: number;
    let s2: number;
    let c1: number;
    let c2: number;
    const matched = matching[0].length;
    check(matched > 0);

    c1 = matching[0][0];
    c2 = matching[1][0];

    this.executeRange(start1, c1, start2, c2, thresholdCheckCounter);

    for (let i = 1; i < matching[0].length; i++) {
      s1 = matching[0][i - 1] + 1;
      s2 = matching[1][i - 1] + 1;

      c1 = matching[0][i] - s1;
      c2 = matching[1][i] - s2;

      if (c1 > 0 || c2 > 0) {
        this.executeRange(start1 + s1, c1, start2 + s2, c2, thresholdCheckCounter);
      }
    }

    if (matching[0][matched - 1] === count1 - 1) {
      s1 = count1 - 1;
      c1 = 0;
    } else {
      s1 = matching[0][matched - 1] + 1;
      c1 = count1 - s1;
    }
    if (matching[1][matched - 1] === count2 - 1) {
      s2 = count2 - 1;
      c2 = 0;
    } else {
      s2 = matching[1][matched - 1] + 1;
      c2 = count2 - s2;
    }

    this.executeRange(start1 + s1, c1, start2 + s2, c2, thresholdCheckCounter);
  }

  private matchForward(start1: number, count1: number, start2: number, count2: number): number {
    const size = Math.min(count1, count2);
    let idx = 0;
    for (let i = 0; i < size; i++) {
      if (this.first[start1 + i] !== this.second[start2 + i]) break;
      ++idx;
    }
    return idx;
  }

  private matchBackward(start1: number, count1: number, start2: number, count2: number): number {
    const size = Math.min(count1, count2);
    let idx = 0;
    for (let i = 1; i <= size; i++) {
      if (this.first[start1 + count1 - i] !== this.second[start2 + count2 - i]) break;
      ++idx;
    }
    return idx;
  }

  private addChange(start1: number, count1: number, start2: number, count2: number): void {
    this.changes1.setRange(start1, start1 + count1);
    this.changes2.setRange(start2, start2 + count2);
  }

  get changes(): [BitSet, BitSet] {
    return [this.changes1, this.changes2];
  }

  private checkReduction(count1: number, count2: number): void {
    if (count1 * 2 < this.count1) return;
    if (count2 * 2 < this.count2) return;
    throw new FilesTooBigForDiffException();
  }
}
