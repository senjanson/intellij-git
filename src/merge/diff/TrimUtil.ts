// com.intellij.diff.comparison.TrimUtil (TrimUtil.kt): only the parts reachable from the merge entry points.
import {
  isAlphabetic, isBmpCodePoint, isDecimalDigit, isHiraganaScript, isIdeographic, isJavaneseScript, isKatakanaScript,
  isThaiScript,
} from "./CharacterUtils";
import { ComparisonUtil, isSpaceEnterOrTab } from "./ComparisonUtil";
import { Hashable } from "./Diff";
import { MergeRange, Range } from "./Range";

type Equals = (index1: number, index2: number) => boolean;
type Ignored = (index: number) => boolean;

export function isPunctuationCode(b: number): boolean {
  if (b === 95) return false; // exclude '_'
  return b >= 33 && b <= 47 || // !"#$%&'()*+,-./
         b >= 58 && b <= 64 || // :;<=>?@
         b >= 91 && b <= 96 || // [\]^_`
         b >= 123 && b <= 126; // {|}~
}

export function isAlpha(c: number): boolean {
  if (isWhiteSpaceCodePoint(c)) return false;
  return !isPunctuationCode(c);
}

export function isWhiteSpaceCodePoint(c: number): boolean {
  return c < 128 && (c === 10 || c === 9 || c === 32);
}

export function isContinuousScript(c: number): boolean {
  if (c < 128) return false;
  if (isDecimalDigit(c)) return false;

  if (!isBmpCodePoint(c)) return true;

  if (isIdeographic(c)) return true;
  if (!isAlphabetic(c)) return true;

  return isHiraganaScript(c) ||
         isKatakanaScript(c) ||
         isThaiScript(c) ||
         isJavaneseScript(c);
}

const textIgnored = (text: string): Ignored => (index) => isSpaceEnterOrTab(text[index]);
const textEquals = (text1: string, text2: string): Equals => (index1, index2) => text1[index1] === text2[index2];

/** trim(text1, text2, range) */
export function trimRange(text1: string, text2: string, range: Range): Range {
  const ignored1 = textIgnored(text1);
  const ignored2 = textIgnored(text2);
  const start1 = trimStart(range.start1, range.end1, ignored1);
  const end1 = trimEnd(start1, range.end1, ignored1);
  const start2 = trimStart(range.start2, range.end2, ignored2);
  const end2 = trimEnd(start2, range.end2, ignored2);
  return new Range(start1, end1, start2, end2);
}

/** trim(text1, text2, text3, range) */
export function trimMergeRange(text1: string, text2: string, text3: string, range: MergeRange): MergeRange {
  const ignored1 = textIgnored(text1);
  const ignored2 = textIgnored(text2);
  const ignored3 = textIgnored(text3);
  const start1 = trimStart(range.start1, range.end1, ignored1);
  const end1 = trimEnd(start1, range.end1, ignored1);
  const start2 = trimStart(range.start2, range.end2, ignored2);
  const end2 = trimEnd(start2, range.end2, ignored2);
  const start3 = trimStart(range.start3, range.end3, ignored3);
  const end3 = trimEnd(start3, range.end3, ignored3);
  return new MergeRange(start1, end1, start2, end2, start3, end3);
}

/** expand(List, List, ...): elements compared by equals() */
export function expandList<T extends Hashable>(text1: readonly T[], text2: readonly T[],
                                               start1: number, start2: number, end1: number, end2: number): Range {
  return expand(start1, start2, end1, end2, (index1, index2) => text1[index1].equals(text2[index2]));
}

/** expandForward(List, List, ...) */
export function expandForwardList<T extends Hashable>(text1: readonly T[], text2: readonly T[],
                                                      start1: number, start2: number, end1: number, end2: number): number {
  return expandForward(start1, start2, end1, end2, (index1, index2) => text1[index1].equals(text2[index2]));
}

/** expandBackward(List, List, ...) */
export function expandBackwardList<T extends Hashable>(text1: readonly T[], text2: readonly T[],
                                                       start1: number, start2: number, end1: number, end2: number): number {
  return expandBackward(start1, start2, end1, end2, (index1, index2) => text1[index1].equals(text2[index2]));
}

/** expandWhitespaces(text1, text2, range) */
export function expandWhitespacesRange(text1: string, text2: string, range: Range): Range {
  return expandIgnored(range.start1, range.start2, range.end1, range.end2, textEquals(text1, text2), textIgnored(text1));
}

/** expandWhitespacesForward(text1, text2, ...) */
export function expandWhitespacesForward(text1: string, text2: string,
                                         start1: number, start2: number, end1: number, end2: number): number {
  return expandIgnoredForward(start1, start2, end1, end2, textEquals(text1, text2), textIgnored(text1));
}

/** expandWhitespacesBackward(text1, text2, ...) */
export function expandWhitespacesBackward(text1: string, text2: string,
                                          start1: number, start2: number, end1: number, end2: number): number {
  return expandIgnoredBackward(start1, start2, end1, end2, textEquals(text1, text2), textIgnored(text1));
}

/** expandWhitespaces(text1, text2, text3, range) */
export function expandWhitespacesMergeRange(text1: string, text2: string, text3: string, range: MergeRange): MergeRange {
  const equals12 = textEquals(text1, text2);
  const equals13 = textEquals(text1, text3);
  const ignored1 = textIgnored(text1);
  let { start1, start2, start3, end1, end2, end3 } = range;

  const count1 = expandIgnoredForward3(start1, start2, start3, end1, end2, end3, equals12, equals13, ignored1);
  start1 += count1;
  start2 += count1;
  start3 += count1;

  const count2 = expandIgnoredBackward3(start1, start2, start3, end1, end2, end3, equals12, equals13, ignored1);
  end1 -= count2;
  end2 -= count2;
  end3 -= count2;

  return new MergeRange(start1, end1, start2, end2, start3, end3);
}

/** expandWhitespacesForward(text1, text2, text3, ...) */
export function expandWhitespacesForward3(text1: string, text2: string, text3: string,
                                          start1: number, start2: number, start3: number,
                                          end1: number, end2: number, end3: number): number {
  return expandIgnoredForward3(start1, start2, start3, end1, end2, end3,
                               textEquals(text1, text2), textEquals(text1, text3), textIgnored(text1));
}

/** expandWhitespacesBackward(text1, text2, text3, ...) */
export function expandWhitespacesBackward3(text1: string, text2: string, text3: string,
                                           start1: number, start2: number, start3: number,
                                           end1: number, end2: number, end3: number): number {
  return expandIgnoredBackward3(start1, start2, start3, end1, end2, end3,
                                textEquals(text1, text2), textEquals(text1, text3), textIgnored(text1));
}

/** isEquals(text1, text2, range) */
export function isEqualsRange(text1: string, text2: string, range: Range): boolean {
  const sequence1 = text1.substring(range.start1, range.end1);
  const sequence2 = text2.substring(range.start2, range.end2);
  return ComparisonUtil.isEqualTexts(sequence1, sequence2, "DEFAULT");
}

/** isEqualsIgnoreWhitespaces(text1, text2, range) */
export function isEqualsIgnoreWhitespacesRange(text1: string, text2: string, range: Range): boolean {
  const sequence1 = text1.substring(range.start1, range.end1);
  const sequence2 = text2.substring(range.start2, range.end2);
  return ComparisonUtil.isEqualTexts(sequence1, sequence2, "IGNORE_WHITESPACES");
}

/** isEquals(text1, text2, text3, range) */
export function isEqualsMergeRange(text1: string, text2: string, text3: string, range: MergeRange): boolean {
  const sequence1 = text1.substring(range.start1, range.end1);
  const sequence2 = text2.substring(range.start2, range.end2);
  const sequence3 = text3.substring(range.start3, range.end3);
  return ComparisonUtil.isEqualTexts(sequence2, sequence1, "DEFAULT") &&
         ComparisonUtil.isEqualTexts(sequence2, sequence3, "DEFAULT");
}

/** isEqualsIgnoreWhitespaces(text1, text2, text3, range) */
export function isEqualsIgnoreWhitespacesMergeRange(text1: string, text2: string, text3: string, range: MergeRange): boolean {
  const sequence1 = text1.substring(range.start1, range.end1);
  const sequence2 = text2.substring(range.start2, range.end2);
  const sequence3 = text3.substring(range.start3, range.end3);
  return ComparisonUtil.isEqualTexts(sequence2, sequence1, "IGNORE_WHITESPACES") &&
         ComparisonUtil.isEqualTexts(sequence2, sequence3, "IGNORE_WHITESPACES");
}

//
// Trim
//

function trimStart(start: number, end: number, ignored: Ignored): number {
  while (start < end) {
    if (!ignored(start)) break;
    start++;
  }
  return start;
}

function trimEnd(start: number, end: number, ignored: Ignored): number {
  while (start < end) {
    if (!ignored(end - 1)) break;
    end--;
  }
  return end;
}

//
// Expand
//

function expand(start1: number, start2: number, end1: number, end2: number, equals: Equals): Range {
  const count1 = expandForward(start1, start2, end1, end2, equals);
  start1 += count1;
  start2 += count1;

  const count2 = expandBackward(start1, start2, end1, end2, equals);
  end1 -= count2;
  end2 -= count2;

  return new Range(start1, end1, start2, end2);
}

function expandForward(start1: number, start2: number, end1: number, end2: number, equals: Equals): number {
  const oldStart1 = start1;
  while (start1 < end1 && start2 < end2) {
    if (!equals(start1, start2)) break;
    start1++;
    start2++;
  }
  return start1 - oldStart1;
}

function expandBackward(start1: number, start2: number, end1: number, end2: number, equals: Equals): number {
  const oldEnd1 = end1;
  while (start1 < end1 && start2 < end2) {
    if (!equals(end1 - 1, end2 - 1)) break;
    end1--;
    end2--;
  }
  return oldEnd1 - end1;
}

//
// Expand Ignored
//

function expandIgnored(start1: number, start2: number, end1: number, end2: number, equals: Equals, ignored1: Ignored): Range {
  const count1 = expandIgnoredForward(start1, start2, end1, end2, equals, ignored1);
  start1 += count1;
  start2 += count1;

  const count2 = expandIgnoredBackward(start1, start2, end1, end2, equals, ignored1);
  end1 -= count2;
  end2 -= count2;

  return new Range(start1, end1, start2, end2);
}

function expandIgnoredForward(start1: number, start2: number, end1: number, end2: number,
                              equals: Equals, ignored1: Ignored): number {
  const oldStart1 = start1;
  while (start1 < end1 && start2 < end2) {
    if (!equals(start1, start2)) break;
    if (!ignored1(start1)) break;
    start1++;
    start2++;
  }
  return start1 - oldStart1;
}

function expandIgnoredBackward(start1: number, start2: number, end1: number, end2: number,
                               equals: Equals, ignored1: Ignored): number {
  const oldEnd1 = end1;
  while (start1 < end1 && start2 < end2) {
    if (!equals(end1 - 1, end2 - 1)) break;
    if (!ignored1(end1 - 1)) break;
    end1--;
    end2--;
  }
  return oldEnd1 - end1;
}

function expandIgnoredForward3(start1: number, start2: number, start3: number, end1: number, end2: number, end3: number,
                               equals12: Equals, equals13: Equals, ignored1: Ignored): number {
  const oldStart1 = start1;
  while (start1 < end1 && start2 < end2 && start3 < end3) {
    if (!equals12(start1, start2)) break;
    if (!equals13(start1, start3)) break;
    if (!ignored1(start1)) break;
    start1++;
    start2++;
    start3++;
  }
  return start1 - oldStart1;
}

function expandIgnoredBackward3(start1: number, start2: number, start3: number, end1: number, end2: number, end3: number,
                                equals12: Equals, equals13: Equals, ignored1: Ignored): number {
  const oldEnd1 = end1;
  while (start1 < end1 && start2 < end2 && start3 < end3) {
    if (!equals12(end1 - 1, end2 - 1)) break;
    if (!equals13(end1 - 1, end3 - 1)) break;
    if (!ignored1(end1 - 1)) break;
    end1--;
    end2--;
    end3--;
  }
  return oldEnd1 - end1;
}
