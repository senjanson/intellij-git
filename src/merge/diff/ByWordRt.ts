import { ByCharRt } from "./ByCharRt";
import { charCount, codePointAt } from "./CharacterUtils";
import { WordChunkOptimizer } from "./ChunkOptimizer";
import { ComparisonMergeUtil } from "./ComparisonMergeUtil";
import { ComparisonPolicy, ComparisonUtil, trimEndText, trimStartText } from "./ComparisonUtil";
import { CancellationChecker, check } from "./DiffConfig";
import { Hashable } from "./Diff";
import { ChangeBuilder, DiffIterable, DiffIterableUtil, FairDiffIterable } from "./DiffIterable";
import { createDiffFragment, DiffFragment, MergeWordFragment, mergeWordFragmentFromRange } from "./fragments";
import { MergeRange, Range } from "./Range";
import {
  expandWhitespacesBackward, expandWhitespacesBackward3, expandWhitespacesForward, expandWhitespacesForward3,
  expandWhitespacesMergeRange, expandWhitespacesRange, isAlpha, isContinuousScript, isEqualsIgnoreWhitespacesMergeRange,
  isEqualsIgnoreWhitespacesRange, isEqualsMergeRange, isEqualsRange, trimMergeRange, trimRange,
} from "./TrimUtil";

/** ByWordRt.InlineChunk: a word (WordChunk) or a '\n' (NewlineChunk). */
export interface InlineChunk extends Hashable {
  readonly offset1: number;
  readonly offset2: number;
  readonly isNewline: boolean;
}

/** ByWordRt.WordChunk */
class WordChunk implements InlineChunk {
  readonly isNewline = false;

  constructor(private readonly text: string, readonly offset1: number, readonly offset2: number, private readonly hash: number) {}

  get content(): string {
    return this.text.substring(this.offset1, this.offset2);
  }

  equals(other: unknown): boolean {
    if (this === other) return true;
    if (!(other instanceof WordChunk)) return false;
    if (this.hash !== other.hash) return false;
    return ComparisonUtil.isEquals(this.content, other.content, "DEFAULT");
  }

  hashCode(): number {
    return this.hash;
  }
}

/** ByWordRt.NewlineChunk */
class NewlineChunk implements InlineChunk {
  readonly isNewline = true;

  constructor(readonly offset1: number) {}

  get offset2(): number {
    return this.offset1 + 1;
  }

  equals(other: unknown): boolean {
    return other instanceof NewlineChunk;
  }

  hashCode(): number {
    return 0x4e4c; // any constant: all newline chunks are equal (Kotlin uses the class hash)
  }
}

/** com.intellij.diff.comparison.ByWordRt */
export const ByWordRt = {
  /** 2-way by-word comparison. */
  compare(text1: string, text2: string, policy: ComparisonPolicy, indicator: CancellationChecker): DiffFragment[] {
    indicator.checkCanceled();

    const words1 = ByWordRt.getInlineChunks(text1);
    const words2 = ByWordRt.getInlineChunks(text2);

    return compareWords(text1, words1, text2, words2, policy, indicator);
  },

  /** 3-way by-word comparison (text1 = left, text2 = base, text3 = right). */
  compare3(text1: string, text2: string, text3: string, policy: ComparisonPolicy,
           indicator: CancellationChecker): MergeWordFragment[] {
    indicator.checkCanceled();

    const words1 = ByWordRt.getInlineChunks(text1);
    const words2 = ByWordRt.getInlineChunks(text2);
    const words3 = ByWordRt.getInlineChunks(text3);

    let wordChanges1 = DiffIterableUtil.diff(words2, words1, indicator);
    wordChanges1 = optimizeWordChunks(text2, text1, words2, words1, wordChanges1, indicator);
    const iterable1 = matchAdjustmentDelimiters(text2, text1, words2, words1, wordChanges1, indicator);

    let wordChanges2 = DiffIterableUtil.diff(words2, words3, indicator);
    wordChanges2 = optimizeWordChunks(text2, text3, words2, words3, wordChanges2, indicator);
    const iterable2 = matchAdjustmentDelimiters(text2, text3, words2, words3, wordChanges2, indicator);

    const wordConflicts = ComparisonMergeUtil.buildSimple(iterable1, iterable2, indicator);
    const result = matchAdjustmentWhitespaces3(text1, text2, text3, wordConflicts, policy, indicator);

    return result.map(mergeWordFragmentFromRange);
  },

  convertIntoDiffFragments(changes: DiffIterable): DiffFragment[] {
    return changes.iterateChanges().map((ch) => createDiffFragment(ch.start1, ch.end1, ch.start2, ch.end2));
  },

  getInlineChunks(text: string): InlineChunk[] {
    const chunks: InlineChunk[] = [];

    const len = text.length;
    let offset = 0;

    let wordStart = -1;
    let wordHash = 0;

    while (offset < len) {
      const ch = codePointAt(text, offset);
      const count = charCount(ch);

      const alpha = isAlpha(ch);
      const isWordPart = alpha && !isContinuousScript(ch);

      if (isWordPart) {
        if (wordStart === -1) {
          wordStart = offset;
          wordHash = 0;
        }
        wordHash = (Math.imul(wordHash, 31) + ch) | 0;
      } else {
        if (wordStart !== -1) {
          chunks.push(new WordChunk(text, wordStart, offset, wordHash));
          wordStart = -1;
        }

        if (alpha) { // continuous script
          chunks.push(new WordChunk(text, offset, offset + count, ch));
        } else if (ch === 10) {
          chunks.push(new NewlineChunk(offset));
        }
      }

      offset += count;
    }

    if (wordStart !== -1) {
      chunks.push(new WordChunk(text, wordStart, len, wordHash));
    }

    return chunks;
  },
};

function compareWords(text1: string, words1: InlineChunk[], text2: string, words2: InlineChunk[], policy: ComparisonPolicy,
                      indicator: CancellationChecker): DiffFragment[] {
  let wordChanges = DiffIterableUtil.diff(words1, words2, indicator);
  wordChanges = optimizeWordChunks(text1, text2, words1, words2, wordChanges, indicator);

  const delimitersIterable = matchAdjustmentDelimiters(text1, text2, words1, words2, wordChanges, indicator);
  const iterable = matchAdjustmentWhitespaces(text1, text2, delimitersIterable, policy, indicator);

  return ByWordRt.convertIntoDiffFragments(iterable);
}

function optimizeWordChunks(text1: string, text2: string, words1: InlineChunk[], words2: InlineChunk[],
                            iterable: FairDiffIterable, indicator: CancellationChecker): FairDiffIterable {
  return new WordChunkOptimizer(words1, words2, text1, text2, iterable, indicator).build();
}

function matchAdjustmentDelimiters(text1: string, text2: string, words1: InlineChunk[], words2: InlineChunk[],
                                   changes: FairDiffIterable, indicator: CancellationChecker,
                                   startShift1 = 0, startShift2 = 0): FairDiffIterable {
  return new AdjustmentPunctuationMatcher(text1, text2, words1, words2, startShift1, startShift2, changes, indicator).build();
}

function matchAdjustmentWhitespaces(text1: string, text2: string, iterable: FairDiffIterable, policy: ComparisonPolicy,
                                    _indicator: CancellationChecker): DiffIterable {
  switch (policy) {
    case "DEFAULT":
      return defaultCorrector(iterable, text1, text2);
    case "TRIM_WHITESPACES":
      return trimSpacesCorrector(defaultCorrector(iterable, text1, text2), text1, text2);
    case "IGNORE_WHITESPACES":
      return ignoreSpacesCorrector(iterable, text1, text2);
  }
}

function matchAdjustmentWhitespaces3(text1: string, text2: string, text3: string, conflicts: MergeRange[],
                                     policy: ComparisonPolicy, _indicator: CancellationChecker): MergeRange[] {
  switch (policy) {
    case "DEFAULT":
      return mergeDefaultCorrector(conflicts, text1, text2, text3);
    case "TRIM_WHITESPACES":
      return mergeTrimSpacesCorrector(mergeDefaultCorrector(conflicts, text1, text2, text3), text1, text2, text3);
    case "IGNORE_WHITESPACES":
      return mergeIgnoreSpacesCorrector(conflicts, text1, text2, text3);
  }
}

/*
 * Compare one char sequence with two others (as if they were a single sequence)
 *
 * Return two DiffIterable: (0, len1) - (0, len21) and (0, len1) - (0, len22)
 */
function comparePunctuation2Side(text1: string, text21: string, text22: string,
                                 indicator: CancellationChecker): [FairDiffIterable, FairDiffIterable] {
  const text2 = text21 + text22; // MergingCharSequence
  const changes = ByCharRt.comparePunctuation(text1, text2, indicator);

  const [ranges1, ranges2] = splitIterable2Side(changes, text21.length);

  const iterable1 = DiffIterableUtil.fair(DiffIterableUtil.createUnchanged(ranges1, text1.length, text21.length));
  const iterable2 = DiffIterableUtil.fair(DiffIterableUtil.createUnchanged(ranges2, text1.length, text22.length));
  return [iterable1, iterable2];
}

function splitIterable2Side(changes: FairDiffIterable, offset: number): [Range[], Range[]] {
  const ranges1: Range[] = [];
  const ranges2: Range[] = [];
  for (const ch of changes.iterateUnchanged()) {
    if (ch.end2 <= offset) {
      ranges1.push(new Range(ch.start1, ch.end1, ch.start2, ch.end2));
    } else if (ch.start2 >= offset) {
      ranges2.push(new Range(ch.start1, ch.end1, ch.start2 - offset, ch.end2 - offset));
    } else {
      const len2 = offset - ch.start2;
      ranges1.push(new Range(ch.start1, ch.start1 + len2, ch.start2, offset));
      ranges2.push(new Range(ch.start1 + len2, ch.end1, 0, ch.end2 - offset));
    }
  }
  return [ranges1, ranges2];
}

function isLeadingTrailingSpace(text: string, start: number): boolean {
  return isLeadingSpace(text, start) || isTrailingSpace(text, start);
}

function isSpaceCode(c: number): boolean {
  return c === 10 || c === 9 || c === 32;
}

function isLeadingSpace(text: string, start: number): boolean {
  if (start < 0) return false;
  if (start === text.length) return false;
  if (!isSpaceCode(text.charCodeAt(start))) return false;

  start--;
  while (start >= 0) {
    const c = text.charCodeAt(start);
    if (c === 10) return true;
    if (!isSpaceCode(c)) return false;
    start--;
  }
  return true;
}

function isTrailingSpace(text: string, end: number): boolean {
  if (end < 0) return false;
  if (end === text.length) return false;
  if (!isSpaceCode(text.charCodeAt(end))) return false;

  while (end < text.length) {
    const c = text.charCodeAt(end);
    if (c === 10) return true;
    if (!isSpaceCode(c)) return false;
    end++;
  }
  return true;
}

//
// Punctuation matching
//

/*
 * ByWordRt.AdjustmentPunctuationMatcher
 * sample: "[ X { A ! B } Y ]" "( X ... Y )" will lead to comparison of 3 groups of separators
 *      "["  vs "(",
 *      "{" + "}" vs "..."
 *      "]"  vs ")"
 */
class AdjustmentPunctuationMatcher {
  private readonly len1: number;
  private readonly len2: number;
  private readonly builder: ChangeBuilder;

  private lastStart1 = 0;
  private lastStart2 = 0;
  private lastEnd1 = 0;
  private lastEnd2 = 0;

  constructor(
    private readonly text1: string,
    private readonly text2: string,
    private readonly words1: InlineChunk[],
    private readonly words2: InlineChunk[],
    private readonly startShift1: number,
    private readonly startShift2: number,
    private readonly changes: FairDiffIterable,
    private readonly indicator: CancellationChecker,
  ) {
    this.len1 = text1.length;
    this.len2 = text2.length;
    this.builder = new ChangeBuilder(this.len1, this.len2);
  }

  build(): FairDiffIterable {
    this.execute();
    return DiffIterableUtil.fair(this.builder.finish());
  }

  private execute(): void {
    this.clearLastRange();

    this.matchForwardIndex(-1, -1);

    for (const ch of this.changes.iterateUnchanged()) {
      const count = ch.end1 - ch.start1;
      for (let i = 0; i < count; i++) {
        const index1 = ch.start1 + i;
        const index2 = ch.start2 + i;

        const start1 = this.getStartOffset1(index1);
        const start2 = this.getStartOffset2(index2);
        const end1 = this.getEndOffset1(index1);
        const end2 = this.getEndOffset2(index2);

        this.matchBackwardIndex(index1, index2);

        this.builder.markEqual(start1, start2, end1, end2);

        this.matchForwardIndex(index1, index2);
      }
    }

    this.matchBackwardIndex(this.words1.length, this.words2.length);
  }

  private clearLastRange(): void {
    this.lastStart1 = -1;
    this.lastStart2 = -1;
    this.lastEnd1 = -1;
    this.lastEnd2 = -1;
  }

  private matchBackwardIndex(index1: number, index2: number): void {
    const start1 = index1 === 0 ? 0 : this.getEndOffset1(index1 - 1);
    const start2 = index2 === 0 ? 0 : this.getEndOffset2(index2 - 1);
    const end1 = index1 === this.words1.length ? this.len1 : this.getStartOffset1(index1);
    const end2 = index2 === this.words2.length ? this.len2 : this.getStartOffset2(index2);

    this.matchBackward(start1, start2, end1, end2);
    this.clearLastRange();
  }

  private matchForwardIndex(index1: number, index2: number): void {
    const start1 = index1 === -1 ? 0 : this.getEndOffset1(index1);
    const start2 = index2 === -1 ? 0 : this.getEndOffset2(index2);
    const end1 = index1 + 1 === this.words1.length ? this.len1 : this.getStartOffset1(index1 + 1);
    const end2 = index2 + 1 === this.words2.length ? this.len2 : this.getStartOffset2(index2 + 1);

    this.matchForward(start1, start2, end1, end2);
  }

  private matchForward(start1: number, start2: number, end1: number, end2: number): void {
    check(this.lastStart1 === -1 && this.lastStart2 === -1 && this.lastEnd1 === -1 && this.lastEnd2 === -1);

    this.lastStart1 = start1;
    this.lastStart2 = start2;
    this.lastEnd1 = end1;
    this.lastEnd2 = end2;
  }

  private matchBackward(start1: number, start2: number, end1: number, end2: number): void {
    check(this.lastStart1 !== -1 && this.lastStart2 !== -1 && this.lastEnd1 !== -1 && this.lastEnd2 !== -1);

    if (this.lastStart1 === start1 && this.lastStart2 === start2) { // pair of adjustment matched words, match gap between ("A B" - "A B")
      check(this.lastEnd1 === end1 && this.lastEnd2 === end2);

      this.matchRange(start1, start2, end1, end2);
      return;
    }
    if (this.lastStart1 < start1 && this.lastStart2 < start2) { // pair of matched words, with few unmatched ones between ("A X B" - "A Y B")
      check(this.lastEnd1 <= start1 && this.lastEnd2 <= start2);

      this.matchRange(this.lastStart1, this.lastStart2, this.lastEnd1, this.lastEnd2);
      this.matchRange(start1, start2, end1, end2);
      return;
    }

    // one side adjustment, and other has non-matched words between ("A B" - "A Y B")
    this.matchComplexRange(this.lastStart1, this.lastStart2, this.lastEnd1, this.lastEnd2, start1, start2, end1, end2);
  }

  private matchRange(start1: number, start2: number, end1: number, end2: number): void {
    if (start1 === end1 && start2 === end2) return;

    const sequence1 = this.text1.substring(start1, end1);
    const sequence2 = this.text2.substring(start2, end2);

    const changes = ByCharRt.comparePunctuation(sequence1, sequence2, this.indicator);

    for (const ch of changes.iterateUnchanged()) {
      this.builder.markEqual(start1 + ch.start1, start2 + ch.start2, start1 + ch.end1, start2 + ch.end2);
    }
  }

  private matchComplexRange(start11: number, start12: number, end11: number, end12: number,
                            start21: number, start22: number, end21: number, end22: number): void {
    if (start11 === start21 && end11 === end21) {
      this.matchComplexRangeLeft(start11, end11, start12, end12, start22, end22);
    } else if (start12 === start22 && end12 === end22) {
      this.matchComplexRangeRight(start12, end12, start11, end11, start21, end21);
    } else {
      throw new Error("IllegalStateException");
    }
  }

  private matchComplexRangeLeft(start1: number, end1: number, start12: number, end12: number, start22: number, end22: number): void {
    const sequence1 = this.text1.substring(start1, end1);
    const sequence21 = this.text2.substring(start12, end12);
    const sequence22 = this.text2.substring(start22, end22);

    const [first, second] = comparePunctuation2Side(sequence1, sequence21, sequence22, this.indicator);

    for (const ch of first.iterateUnchanged()) {
      this.builder.markEqual(start1 + ch.start1, start12 + ch.start2, start1 + ch.end1, start12 + ch.end2);
    }
    for (const ch of second.iterateUnchanged()) {
      this.builder.markEqual(start1 + ch.start1, start22 + ch.start2, start1 + ch.end1, start22 + ch.end2);
    }
  }

  private matchComplexRangeRight(start2: number, end2: number, start11: number, end11: number, start21: number, end21: number): void {
    const sequence11 = this.text1.substring(start11, end11);
    const sequence12 = this.text1.substring(start21, end21);
    const sequence2 = this.text2.substring(start2, end2);

    const [first, second] = comparePunctuation2Side(sequence2, sequence11, sequence12, this.indicator);

    // Mirrored ch.*1 and ch.*2 as we use "compare2Side" that works with 2 right sides, while we have 2 left here
    for (const ch of first.iterateUnchanged()) {
      this.builder.markEqual(start11 + ch.start2, start2 + ch.start1, start11 + ch.end2, start2 + ch.end1);
    }
    for (const ch of second.iterateUnchanged()) {
      this.builder.markEqual(start21 + ch.start2, start2 + ch.start1, start21 + ch.end2, start2 + ch.end1);
    }
  }

  private getStartOffset1(index: number): number {
    return this.words1[index].offset1 - this.startShift1;
  }

  private getStartOffset2(index: number): number {
    return this.words2[index].offset1 - this.startShift2;
  }

  private getEndOffset1(index: number): number {
    return this.words1[index].offset2 - this.startShift1;
  }

  private getEndOffset2(index: number): number {
    return this.words2[index].offset2 - this.startShift2;
  }
}

//
// Whitespaces matching
//

/** ByWordRt.DefaultCorrector */
function defaultCorrector(iterable: DiffIterable, text1: string, text2: string): DiffIterable {
  const changes: Range[] = [];
  for (const range of iterable.iterateChanges()) {
    const endCut = expandWhitespacesBackward(text1, text2, range.start1, range.start2, range.end1, range.end2);
    const startCut = expandWhitespacesForward(text1, text2, range.start1, range.start2, range.end1 - endCut, range.end2 - endCut);

    const expand = new Range(range.start1 + startCut, range.end1 - endCut, range.start2 + startCut, range.end2 - endCut);

    if (!expand.isEmpty) {
      changes.push(expand);
    }
  }
  return DiffIterableUtil.create(changes, text1.length, text2.length);
}

/** ByWordRt.MergeDefaultCorrector */
function mergeDefaultCorrector(iterable: MergeRange[], text1: string, text2: string, text3: string): MergeRange[] {
  const changes: MergeRange[] = [];
  for (const range of iterable) {
    const endCut = expandWhitespacesBackward3(text1, text2, text3,
                                              range.start1, range.start2, range.start3,
                                              range.end1, range.end2, range.end3);
    const startCut = expandWhitespacesForward3(text1, text2, text3,
                                               range.start1, range.start2, range.start3,
                                               range.end1 - endCut, range.end2 - endCut, range.end3 - endCut);

    const expand = new MergeRange(range.start1 + startCut, range.end1 - endCut,
                                  range.start2 + startCut, range.end2 - endCut,
                                  range.start3 + startCut, range.end3 - endCut);

    if (!expand.isEmpty) {
      changes.push(expand);
    }
  }
  return changes;
}

/** ByWordRt.IgnoreSpacesCorrector: match spaces if we can, ignore them if we can't. */
function ignoreSpacesCorrector(iterable: DiffIterable, text1: string, text2: string): DiffIterable {
  const changes: Range[] = [];
  for (const range of iterable.iterateChanges()) {
    const expanded = expandWhitespacesRange(text1, text2, range);
    const trimmed = trimRange(text1, text2, expanded);

    if (!trimmed.isEmpty && !isEqualsIgnoreWhitespacesRange(text1, text2, trimmed)) {
      changes.push(trimmed);
    }
  }
  return DiffIterableUtil.create(changes, text1.length, text2.length);
}

/** ByWordRt.MergeIgnoreSpacesCorrector */
function mergeIgnoreSpacesCorrector(iterable: MergeRange[], text1: string, text2: string, text3: string): MergeRange[] {
  const changes: MergeRange[] = [];
  for (const range of iterable) {
    const expanded = expandWhitespacesMergeRange(text1, text2, text3, range);
    const trimmed = trimMergeRange(text1, text2, text3, expanded);

    if (!trimmed.isEmpty && !isEqualsIgnoreWhitespacesMergeRange(text1, text2, text3, trimmed)) {
      changes.push(trimmed);
    }
  }
  return changes;
}

/** ByWordRt.TrimSpacesCorrector */
function trimSpacesCorrector(iterable: DiffIterable, text1: string, text2: string): DiffIterable {
  const changes: Range[] = [];
  for (const range of iterable.iterateChanges()) {
    let start1 = range.start1;
    let start2 = range.start2;
    let end1 = range.end1;
    let end2 = range.end2;

    if (isLeadingTrailingSpace(text1, start1)) {
      start1 = trimStartText(text1, start1, end1);
    }
    if (isLeadingTrailingSpace(text1, end1 - 1)) {
      end1 = trimEndText(text1, start1, end1);
    }
    if (isLeadingTrailingSpace(text2, start2)) {
      start2 = trimStartText(text2, start2, end2);
    }
    if (isLeadingTrailingSpace(text2, end2 - 1)) {
      end2 = trimEndText(text2, start2, end2);
    }

    const trimmed = new Range(start1, end1, start2, end2);

    if (!trimmed.isEmpty && !isEqualsRange(text1, text2, trimmed)) {
      changes.push(trimmed);
    }
  }
  return DiffIterableUtil.create(changes, text1.length, text2.length);
}

/** ByWordRt.MergeTrimSpacesCorrector */
function mergeTrimSpacesCorrector(iterable: MergeRange[], text1: string, text2: string, text3: string): MergeRange[] {
  const changes: MergeRange[] = [];
  for (const range of iterable) {
    let start1 = range.start1;
    let start2 = range.start2;
    let start3 = range.start3;
    let end1 = range.end1;
    let end2 = range.end2;
    let end3 = range.end3;

    if (isLeadingTrailingSpace(text1, start1)) {
      start1 = trimStartText(text1, start1, end1);
    }
    if (isLeadingTrailingSpace(text1, end1 - 1)) {
      end1 = trimEndText(text1, start1, end1);
    }
    if (isLeadingTrailingSpace(text2, start2)) {
      start2 = trimStartText(text2, start2, end2);
    }
    if (isLeadingTrailingSpace(text2, end2 - 1)) {
      end2 = trimEndText(text2, start2, end2);
    }
    if (isLeadingTrailingSpace(text3, start3)) {
      start3 = trimStartText(text3, start3, end3);
    }
    if (isLeadingTrailingSpace(text3, end3 - 1)) {
      end3 = trimEndText(text3, start3, end3);
    }

    const trimmed = new MergeRange(start1, end1, start2, end2, start3, end3);

    if (!trimmed.isEmpty && !isEqualsMergeRange(text1, text2, text3, trimmed)) {
      changes.push(trimmed);
    }
  }
  return changes;
}
