import type { InlineChunk } from "./ByWordRt";
import type { Line } from "./ByLineRt";
import { CancellationChecker } from "./DiffConfig";
import { ComparisonUtil, isSpaceEnterOrTab } from "./ComparisonUtil";
import { Hashable } from "./Diff";
import { DiffIterableUtil, FairDiffIterable } from "./DiffIterable";
import { otherSide, Range, selectSide, Side, sideFromLeft } from "./Range";
import { expandBackwardList, expandForwardList } from "./TrimUtil";

/** com.intellij.diff.comparison.ChunkOptimizer */
abstract class ChunkOptimizer<T extends Hashable> {
  private readonly ranges: Range[] = [];

  constructor(
    protected readonly data1: readonly T[],
    protected readonly data2: readonly T[],
    private readonly iterable: FairDiffIterable,
    protected readonly indicator: CancellationChecker,
  ) {}

  build(): FairDiffIterable {
    for (const range of this.iterable.iterateUnchanged()) {
      this.ranges.push(range);
      this.processLastRanges();
    }

    return DiffIterableUtil.fair(DiffIterableUtil.createUnchanged(this.ranges, this.data1.length, this.data2.length));
  }

  private processLastRanges(): void {
    const ranges = this.ranges;
    if (ranges.length < 2) return; // nothing to do

    const range1 = ranges[ranges.length - 2];
    const range2 = ranges[ranges.length - 1];
    if (range1.end1 !== range2.start1 && range1.end2 !== range2.start2) {
      // if changes do not touch and we still can perform one of these optimisations,
      // it means that given DiffIterable is not LCS (because we can build a smaller one). This should not happen.
      return;
    }

    const count1 = range1.end1 - range1.start1;
    const count2 = range2.end1 - range2.start1;

    const equalForward = expandForwardList(this.data1, this.data2, range1.end1, range1.end2,
                                           range1.end1 + count2, range1.end2 + count2);
    const equalBackward = expandBackwardList(this.data1, this.data2, range2.start1 - count1, range2.start2 - count1,
                                             range2.start1, range2.start2);

    // nothing to do
    if (equalForward === 0 && equalBackward === 0) return;

    // merge chunks left [A]B[B] -> [AB]B
    if (equalForward === count2) {
      ranges.pop();
      ranges.pop();
      ranges.push(new Range(range1.start1, range1.end1 + count2, range1.start2, range1.end2 + count2));
      this.processLastRanges();
      return;
    }

    // merge chunks right [A]A[B] -> A[AB]
    if (equalBackward === count1) {
      ranges.pop();
      ranges.pop();
      ranges.push(new Range(range2.start1 - count1, range2.end1, range2.start2 - count1, range2.end2));
      this.processLastRanges();
      return;
    }

    const touchSide = sideFromLeft(range1.end1 === range2.start1);

    const shift = this.getShift(touchSide, equalForward, equalBackward, range1, range2);
    if (shift !== 0) {
      ranges.pop();
      ranges.pop();
      ranges.push(new Range(range1.start1, range1.end1 + shift, range1.start2, range1.end2 + shift));
      ranges.push(new Range(range2.start1 + shift, range2.end1, range2.start2 + shift, range2.end2));
    }
  }

  // 0 - do nothing; >0 - shift forward; <0 - shift backward
  protected abstract getShift(touchSide: Side, equalForward: number, equalBackward: number, range1: Range, range2: Range): number;
}

/*
 * ChunkOptimizer.WordChunkOptimizer
 * 1. Minimise amount of chunks
 *      good: "AX[AB]" - "[AB]"
 *      bad: "[A]XA[B]" - "[A][B]"
 *
 * 2. Minimise amount of modified 'sentences', where sentence is a sequence of words, that are not separated by whitespace
 *      good: "[AX] [AZ]" - "[AX] AY [AZ]"
 *      bad: "[AX A][Z]" - "[AX A]Y A[Z]"
 *      ex: "1.0.123 1.0.155" vs "1.0.123 1.0.134 1.0.155"
 */
export class WordChunkOptimizer extends ChunkOptimizer<InlineChunk> {
  constructor(
    words1: readonly InlineChunk[],
    words2: readonly InlineChunk[],
    private readonly text1: string,
    private readonly text2: string,
    changes: FairDiffIterable,
    indicator: CancellationChecker,
  ) {
    super(words1, words2, changes, indicator);
  }

  protected getShift(touchSide: Side, equalForward: number, equalBackward: number, _range1: Range, range2: Range): number {
    const touchWords = selectSide(touchSide, this.data1, this.data2);
    const touchText = selectSide(touchSide, this.text1, this.text2);
    const touchStart = selectSide(touchSide, range2.start1, range2.start2);

    // check if chunks are already separated by whitespaces
    if (isSeparatedWithWhitespace(touchText, touchWords[touchStart - 1], touchWords[touchStart])) return 0;

    // shift chunks left [X]A Y[A ZA] -> [XA] YA [ZA]
    //                   [X][A ZA] -> [XA] [ZA]
    const leftShift = findSequenceEdgeShift(touchText, touchWords, touchStart, equalForward, true);
    if (leftShift > 0) return leftShift;

    // shift chunks right [AX A]Y A[Z] -> [AX] AY [AZ]
    //                    [AX A][Z] -> [AX] [AZ]
    const rightShift = findSequenceEdgeShift(touchText, touchWords, touchStart - 1, equalBackward, false);
    if (rightShift > 0) return -rightShift;

    // nothing to do
    return 0;
  }
}

function findSequenceEdgeShift(text: string, words: readonly InlineChunk[], offset: number, count: number,
                               leftToRight: boolean): number {
  for (let i = 0; i < count; i++) {
    let word1: InlineChunk;
    let word2: InlineChunk;
    if (leftToRight) {
      word1 = words[offset + i];
      word2 = words[offset + i + 1];
    } else {
      word1 = words[offset - i - 1];
      word2 = words[offset - i];
    }
    if (isSeparatedWithWhitespace(text, word1, word2)) return i + 1;
  }
  return -1;
}

function isSeparatedWithWhitespace(text: string, word1: InlineChunk, word2: InlineChunk): boolean {
  if (word1.isNewline || word2.isNewline) return true;

  const offset1 = word1.offset2;
  const offset2 = word2.offset1;

  for (let i = offset1; i < offset2; i++) {
    if (isSpaceEnterOrTab(text[i])) return true;
  }
  return false;
}

/*
 * ChunkOptimizer.LineChunkOptimizer
 * 1. Minimise amount of chunks
 *      good: "AX[AB]" - "[AB]"
 *      bad: "[A]XA[B]" - "[A][B]"
 *
 * 2. Prefer insertions/deletions, that are bounded by empty(or 'unimportant') line
 *      good: "ABooYZ [ABuuYZ ]ABzzYZ" - "ABooYZ []ABzzYZ"
 *      bad: "ABooYZ AB[uuYZ AB]zzYZ" - "ABooYZ AB[]zzYZ"
 */
export class LineChunkOptimizer extends ChunkOptimizer<Line> {
  protected getShift(touchSide: Side, equalForward: number, equalBackward: number, range1: Range, range2: Range): number {
    let shift: number | null;
    const threshold = ComparisonUtil.getUnimportantLineCharCount();

    shift = this.getUnchangedBoundaryShift(touchSide, equalForward, equalBackward, range1, range2, 0);
    if (shift !== null) return shift;

    shift = this.getChangedBoundaryShift(touchSide, equalForward, equalBackward, range1, range2, 0);
    if (shift !== null) return shift;

    shift = this.getUnchangedBoundaryShift(touchSide, equalForward, equalBackward, range1, range2, threshold);
    if (shift !== null) return shift;

    shift = this.getChangedBoundaryShift(touchSide, equalForward, equalBackward, range1, range2, threshold);
    if (shift !== null) return shift;

    return 0;
  }

  /** search for an empty line boundary in unchanged lines: insertion/deletion should go right before/after an empty line */
  private getUnchangedBoundaryShift(touchSide: Side, equalForward: number, equalBackward: number,
                                    _range1: Range, range2: Range, threshold: number): number | null {
    const touchLines = selectSide(touchSide, this.data1, this.data2);
    const touchStart = selectSide(touchSide, range2.start1, range2.start2);

    const shiftForward = findNextUnimportantLine(touchLines, touchStart, equalForward + 1, threshold);
    const shiftBackward = findPrevUnimportantLine(touchLines, touchStart - 1, equalBackward + 1, threshold);

    return getLineShift(shiftForward, shiftBackward);
  }

  /** search for an empty line boundary in changed lines: insertion/deletion should start/end with an empty line */
  private getChangedBoundaryShift(touchSide: Side, equalForward: number, equalBackward: number,
                                  range1: Range, range2: Range, threshold: number): number | null {
    const nonTouchSide = otherSide(touchSide);
    const nonTouchLines = selectSide(nonTouchSide, this.data1, this.data2);
    const changeStart = selectSide(nonTouchSide, range1.end1, range1.end2);
    const changeEnd = selectSide(nonTouchSide, range2.start1, range2.start2);

    const shiftForward = findNextUnimportantLine(nonTouchLines, changeStart, equalForward + 1, threshold);
    const shiftBackward = findPrevUnimportantLine(nonTouchLines, changeEnd - 1, equalBackward + 1, threshold);

    return getLineShift(shiftForward, shiftBackward);
  }
}

function findNextUnimportantLine(lines: readonly Line[], offset: number, count: number, threshold: number): number {
  for (let i = 0; i < count; i++) {
    if (lines[offset + i].nonSpaceChars <= threshold) return i;
  }
  return -1;
}

function findPrevUnimportantLine(lines: readonly Line[], offset: number, count: number, threshold: number): number {
  for (let i = 0; i < count; i++) {
    if (lines[offset - i].nonSpaceChars <= threshold) return i;
  }
  return -1;
}

function getLineShift(shiftForward: number, shiftBackward: number): number | null {
  if (shiftForward === -1 && shiftBackward === -1) return null;
  if (shiftForward === 0 || shiftBackward === 0) return 0;

  return shiftForward !== -1 ? shiftForward : -shiftBackward;
}
