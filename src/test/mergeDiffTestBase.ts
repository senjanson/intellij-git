// Port of IntelliJ's diff test DSL: DiffTestCase.kt, ComparisonMergeUtilTestBase.kt and ComparisonUtilTestBase.kt
// (intellij/platform/diff-impl/tests/testSrc/com/intellij/diff/).
import { afterEach, beforeEach, expect } from "vitest";
import { ByWordRt } from "@/merge/diff/ByWordRt";
import { compareLines, compareLines3, compareWords, mergeLines } from "@/merge/diff/ComparisonManager";
import { ComparisonPolicy } from "@/merge/diff/ComparisonUtil";
import { EMPTY_CANCELLATION_CHECKER } from "@/merge/diff/DiffConfig";
import { DiffIterableUtil } from "@/merge/diff/DiffIterable";
import {
  DiffFragment, getEndLine, getEndOffset, getStartLine, getStartOffset, LineFragment, MergeLineFragment, MergeWordFragment,
} from "@/merge/diff/fragments";
import { createLineOffsets, LineOffsets } from "@/merge/diff/LineOffsets";
import { THREE_SIDES, ThreeSide } from "@/merge/diff/Range";

//
// DiffTestCase
//

/** DiffTestCase.setUp/tearDown: verify every DiffIterable while the tests run. */
export function useDiffIterableVerification(): void {
  beforeEach(() => DiffIterableUtil.setVerifyEnabled(true));
  afterEach(() => DiffIterableUtil.setVerifyEnabled(false));
}

export const chSmile = "\uD83D\uDE02";
export const chGun = "\uD83D\uDD2B";
export const chMan = "\uD83E\uDDD2";
export const chFace = "\uD83E\uDD2B";

/** java.util.BitSet stand-in: the sorted set bits. */
type Bits = number[];

class BitSetBuilder {
  private readonly bits = new Set<number>();

  set(from: number, to = from + 1): void {
    for (let i = from; i < to; i++) this.bits.add(i);
  }

  toArray(): Bits {
    return [...this.bits].sort((a, b) => a - b);
  }
}

/** IntelliJ Document stand-in backed by LineOffsets (DocumentImpl line semantics for '\n'-separated text). */
export class TestDocument {
  readonly lineOffsets: LineOffsets;

  constructor(readonly text: string) {
    this.lineOffsets = createLineOffsets(text);
  }

  get textLength(): number {
    return this.text.length;
  }

  /** DiffUtil.getLineCount(document) */
  get lineCount(): number {
    return Math.max(this.lineOffsets.lineCount, 1);
  }

  getLineStartOffset(line: number): number {
    return this.lineOffsets.getLineStart(line);
  }

  getLineEndOffset(line: number): number {
    return this.lineOffsets.getLineEnd(line);
  }
}

/** DiffTestCase.parseSource: '_' stands for '\n'. */
export function parseSource(string: string): string {
  return string.replace(/_/g, "\n");
}

/** DiffTestCase.parseMatching: every non-' ' char marks a changed offset ('.' is ignored). */
export function parseMatching(matching: string, text: TestDocument): Bits {
  const pattern = [...matching].filter((c) => c !== ".").join("");
  expect(pattern.length).toBe(text.textLength);

  const set = new BitSetBuilder();
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] !== " ") set.set(i);
  }
  return set.toArray();
}

/** DiffTestCase.parseLineMatching: a line is changed if it has a char other than ' ' and '_' (incl. its '*' separator). */
export function parseLineMatching(matching: string, text: string): Bits {
  expect(matching.length).toBe(text.length);

  const lines1 = matching.split(/[_*]/);
  const lines2 = text.split("\n");
  expect(lines1.length).toBe(lines2.length);
  for (let i = 0; i < lines1.length; i++) {
    expect(lines1[i].length, `line ${i}`).toBe(lines2[i].length);
  }

  const set = new BitSetBuilder();

  let index = 0;
  let lineNumber = 0;
  while (index < matching.length) {
    let end = indexOfAny(matching, ["_", "*"], index) + 1;
    if (end === 0) end = matching.length;

    const line = matching.substring(index, end);
    if ([...line].some((c) => c !== " " && c !== "_")) {
      expect(line.includes(" ")).toBe(false);
      set.set(lineNumber);
    }
    lineNumber++;
    index = end;
  }

  return set.toArray();
}

function indexOfAny(text: string, chars: string[], from: number): number {
  let result = -1;
  for (const c of chars) {
    const index = text.indexOf(c, from);
    if (index !== -1 && (result === -1 || index < result)) result = index;
  }
  return result;
}

/** DiffTestCase.assertSetsEquals */
function assertSetsEquals(expected: Bits, actual: Bits, message: string): void {
  const length = actual.length === 0 ? 0 : actual[actual.length - 1] + 1;
  let picture = "";
  for (let i = 0; i <= length; i++) picture += actual.includes(i) ? "-" : " ";
  expect(actual, `${message}: "${picture}"`).toEqual(expected);
}

//
// ComparisonMergeUtilTestBase
//

/** ComparisonMergeUtilTestBase.Change: (start1, end1) - (start2, end2) - (start3, end3) */
export type MergeChange = [[number, number], [number, number], [number, number]];

type MergeTestType = "LINE_DIFF" | "LINE_MERGE";

type Trio<T> = [T, T, T];

/** ComparisonMergeUtilTestBase.MergeTestBuilder */
export class MergeTestBuilder {
  private isExecuted = false;
  private texts: Trio<TestDocument> | null = null;
  private changesList: MergeChange[] | null = null;
  private matching: Trio<Bits> | null = null;

  constructor(private readonly type: MergeTestType) {}

  assertExecuted(): void {
    expect(this.isExecuted).toBe(true);
  }

  test(policy: ComparisonPolicy = "DEFAULT"): void {
    this.isExecuted = true;

    expect(this.changesList !== null || this.matching !== null).toBe(true);

    switch (this.type) {
      case "LINE_DIFF":
        this.doLineTest(compareLines3, policy);
        break;
      case "LINE_MERGE":
        this.doLineTest(mergeLines, policy);
        break;
    }
  }

  /** Kotlin `(left - base - right)`; `.matching()` on the result sets the expected matching. */
  t(left: string, base: string, right: string): { matching(): void } {
    const matchTexts: Trio<string> = [left, base, right];
    if (this.texts === null) {
      this.texts = matchTexts.map((it) => new TestDocument(parseSource(it))) as Trio<TestDocument>;
    }
    return {
      matching: () => {
        expect(this.matching).toBeNull();
        this.matching = matchTexts.map((it, index) => parseLineMatching(it, this.texts![index].text)) as Trio<Bits>;
      },
    };
  }

  changes(...expected: MergeChange[]): void {
    expect(this.changesList).toBeNull();
    this.changesList = expected;
  }

  mod(line1: number, line2: number, line3: number, count1: number, count2: number, count3: number): MergeChange {
    return [[line1, line1 + count1], [line2, line2 + count2], [line3, line3 + count3]];
  }

  private doLineTest(
    compute: (left: string, base: string, right: string, policy: ComparisonPolicy) => MergeLineFragment[],
    policy: ComparisonPolicy,
  ): void {
    const texts = this.texts!;
    const fragments = compute(texts[0].text, texts[1].text, texts[2].text, policy);
    const actual = fragments.map((it): MergeChange =>
      [[getStartLine(it, "LEFT"), getEndLine(it, "LEFT")],
       [getStartLine(it, "BASE"), getEndLine(it, "BASE")],
       [getStartLine(it, "RIGHT"), getEndLine(it, "RIGHT")]]);

    if (this.matching !== null) checkMergeDiffMatching(actual, this.matching);
    if (this.changesList !== null) expect(actual).toEqual(this.changesList);
  }
}

function checkMergeDiffMatching(changes: MergeChange[], matchings: Trio<Bits>): void {
  const sets: Trio<BitSetBuilder> = [new BitSetBuilder(), new BitSetBuilder(), new BitSetBuilder()];
  for (const change of changes) {
    sets.forEach((set, index) => set.set(change[index][0], change[index][1]));
  }
  assertSetsEquals(matchings[0], sets[0].toArray(), "Left");
  assertSetsEquals(matchings[1], sets[1].toArray(), "Base");
  assertSetsEquals(matchings[2], sets[2].toArray(), "Right");
}

function doMergeTest(type: MergeTestType, f: (builder: MergeTestBuilder) => void): void {
  const builder = new MergeTestBuilder(type);
  f(builder);
  builder.assertExecuted();
}

export function linesDiff(f: (builder: MergeTestBuilder) => void): void {
  doMergeTest("LINE_DIFF", f);
}

export function linesMerge(f: (builder: MergeTestBuilder) => void): void {
  doMergeTest("LINE_MERGE", f);
}

//
// ComparisonUtilTestBase
//

/** Couple<IntPair> / Trio<IntPair> of expected changes. */
export type Couple = [[number, number], [number, number]];
type Pairs = Array<[number, number]>;

type TestType = "LINE" | "LINE_INNER" | "WORD";

interface Data<T> {
  before: T | null;
  base: T | null;
  after: T | null;
}

class PolicyData<T> {
  default: T | null = null;
  trim: T | null = null;
  ignore: T | null = null;

  get(policy: ComparisonPolicy): T | null {
    switch (policy) {
      case "IGNORE_WHITESPACES":
        return this.ignore ?? this.trim ?? this.default;
      case "TRIM_WHITESPACES":
        return this.trim ?? this.default;
      case "DEFAULT":
        return this.default;
    }
  }
}

/** ComparisonUtilTestBase.TestBuilder */
export class TestBuilder {
  private isExecuted = false;

  private readonly text: Data<TestDocument> = { before: null, base: null, after: null };
  private readonly changes = new PolicyData<Pairs[]>();
  private readonly matchings = new PolicyData<Data<Bits>>();

  constructor(private readonly type: TestType) {}

  assertExecuted(): void {
    expect(this.isExecuted).toBe(true);
  }

  private run(policy: ComparisonPolicy): void {
    this.isExecuted = true;

    const text = this.text;
    const changes = this.changes.get(policy);
    const matchings = this.matchings.get(policy);
    expect(changes !== null || matchings !== null, `Policy: ${policy}`).toBe(true);

    if (text.base === null) {
      const before = text.before!;
      const after = text.after!;
      switch (this.type) {
        case "LINE":
          doLineTest(before, after, matchings, changes, policy);
          break;
        case "LINE_INNER":
          // IntelliJ runs doLineInnerTest + doWordTest here. doLineInnerTest needs compareLinesInner
          // (ByWordRt.compareAndSplit / LineFragmentSplitter), which is not ported; only the by-word half runs.
          doWordTest(before, after, matchings, changes, policy);
          break;
        case "WORD":
          doWordTest(before, after, matchings, changes, policy);
          break;
      }
    } else {
      expect(this.type).toBe("WORD");
      doWordTest3(text.before!, text.base, text.after!, matchings, changes, policy);
    }
  }

  testAll(): void {
    this.testDefault();
    this.testTrim();
    this.testIgnore();
  }

  testDefault(): void {
    this.run("DEFAULT");
  }

  testTrim(): void {
    this.run("TRIM_WHITESPACES");
  }

  testIgnore(): void {
    this.run("IGNORE_WHITESPACES");
  }

  /** Kotlin `(before - after)` or `(before - base - after)`; the result sets matchings via default()/trim()/ignore(). */
  t(before: string, afterOrBase: string, after?: string): MatchingHelper {
    const base = after === undefined ? null : afterOrBase;
    const realAfter = after === undefined ? afterOrBase : after;
    const builder = this.text;
    if (builder.before === null && builder.after === null || base !== null && builder.base === null) {
      builder.before = new TestDocument(parseSource(before));
      builder.after = new TestDocument(parseSource(realAfter));
      if (base !== null) builder.base = new TestDocument(parseSource(base));
    }

    const parse = (): Data<Bits> => {
      if (this.type === "LINE") {
        return {
          before: parseLineMatching(before, this.text.before!.text),
          base: base !== null ? parseLineMatching(base, this.text.base!.text) : null,
          after: parseLineMatching(realAfter, this.text.after!.text),
        };
      }
      return {
        before: parseMatching(before, this.text.before!),
        base: base !== null ? parseMatching(base, this.text.base!) : null,
        after: parseMatching(realAfter, this.text.after!),
      };
    };

    return {
      plainSource: () => {
        builder.before = new TestDocument(before);
        builder.after = new TestDocument(realAfter);
        if (base !== null) builder.base = new TestDocument(base);
      },
      default: () => {
        expect(this.matchings.default).toBeNull();
        this.matchings.default = parse();
      },
      trim: () => {
        expect(this.matchings.trim).toBeNull();
        this.matchings.trim = parse();
      },
      ignore: () => {
        expect(this.matchings.ignore).toBeNull();
        this.matchings.ignore = parse();
      },
    };
  }

  default(...expected: Couple[]): void {
    expect(this.changes.default).toBeNull();
    this.changes.default = expected;
  }

  trim(...expected: Couple[]): void {
    expect(this.changes.trim).toBeNull();
    this.changes.trim = expected;
  }

  ignore(...expected: Couple[]): void {
    expect(this.changes.ignore).toBeNull();
    this.changes.ignore = expected;
  }
}

export interface MatchingHelper {
  plainSource(): void;
  default(): void;
  trim(): void;
  ignore(): void;
}

function doLineTest(before: TestDocument, after: TestDocument, matchings: Data<Bits> | null, expected: Pairs[] | null,
                    policy: ComparisonPolicy): void {
  const fragments = compareLines(before.text, after.text, policy);
  checkConsistency(fragments, before, after);
  if (matchings !== null) checkLineMatching(fragments, matchings);
  if (expected !== null) checkLineChanges(fragments, expected);
}

function doWordTest(before: TestDocument, after: TestDocument, matchings: Data<Bits> | null, expected: Pairs[] | null,
                    policy: ComparisonPolicy): void {
  const fragments = compareWords(before.text, after.text, policy);
  checkConsistency(fragments, before, after);
  if (matchings !== null) checkDiffMatching(fragments, matchings);
  if (expected !== null) checkDiffChanges(fragments, expected);
}

function doWordTest3(before: TestDocument, base: TestDocument, after: TestDocument, matchings: Data<Bits> | null,
                     expected: Pairs[] | null, policy: ComparisonPolicy): void {
  const fragments = ByWordRt.compare3(before.text, base.text, after.text, policy, EMPTY_CANCELLATION_CHECKER);
  checkMergeConsistency(fragments);
  if (matchings !== null) checkMergeMatching(fragments, matchings);
  if (expected !== null) checkMergeChanges(fragments, expected);
}

function isLineFragment(fragment: DiffFragment): fragment is LineFragment {
  return "startLine1" in fragment;
}

function checkConsistency(fragments: readonly DiffFragment[], before: TestDocument, after: TestDocument): void {
  for (const fragment of fragments) {
    expect(fragment.startOffset1 <= fragment.endOffset1).toBe(true);
    expect(fragment.startOffset2 <= fragment.endOffset2).toBe(true);

    if (isLineFragment(fragment)) {
      expect(fragment.startLine1 <= fragment.endLine1).toBe(true);
      expect(fragment.startLine2 <= fragment.endLine2).toBe(true);

      expect(fragment.startLine1 !== fragment.endLine1 || fragment.startLine2 !== fragment.endLine2).toBe(true);

      expect(fragment.startLine1 >= 0).toBe(true);
      expect(fragment.startLine2 >= 0).toBe(true);
      expect(fragment.endLine1 <= before.lineCount).toBe(true);
      expect(fragment.endLine2 <= after.lineCount).toBe(true);

      checkLineOffsets(before, fragment.startLine1, fragment.endLine1, fragment.startOffset1, fragment.endOffset1);
      checkLineOffsets(after, fragment.startLine2, fragment.endLine2, fragment.startOffset2, fragment.endOffset2);

      if (fragment.innerFragments !== null) checkConsistency(fragment.innerFragments, before, after);
    } else {
      expect(fragment.startOffset1 !== fragment.endOffset1 || fragment.startOffset2 !== fragment.endOffset2).toBe(true);
    }
  }
}

function checkMergeConsistency(fragments: readonly MergeWordFragment[]): void {
  for (const fragment of fragments) {
    for (const side of THREE_SIDES) {
      expect(getStartOffset(fragment, side) <= getEndOffset(fragment, side)).toBe(true);
    }
    expect(THREE_SIDES.some((side: ThreeSide) => getStartOffset(fragment, side) !== getEndOffset(fragment, side))).toBe(true);
  }
}

function checkLineOffsets(document: TestDocument, startLine: number, endLine: number, startOffset: number, endOffset: number): void {
  if (startLine !== endLine) {
    expect(startOffset).toBe(document.getLineStartOffset(startLine));
    let offset = document.getLineEndOffset(endLine - 1);
    if (offset < document.textLength) offset++;
    expect(endOffset).toBe(offset);
  } else {
    const offset = startLine === document.lineCount ? document.textLength : document.getLineStartOffset(startLine);
    expect(startOffset).toBe(offset);
    expect(endOffset).toBe(offset);
  }
}

function checkLineChanges(fragments: readonly LineFragment[], expected: Pairs[]): void {
  const changes = fragments.map((it) => [[it.startLine1, it.endLine1], [it.startLine2, it.endLine2]]);
  expect(changes).toEqual(expected);
}

function checkDiffChanges(fragments: readonly DiffFragment[], expected: Pairs[]): void {
  const changes = fragments.map((it) => [[it.startOffset1, it.endOffset1], [it.startOffset2, it.endOffset2]]);
  expect(changes).toEqual(expected);
}

function checkMergeChanges(fragments: readonly MergeWordFragment[], expected: Pairs[]): void {
  const changes = fragments.map((it) => THREE_SIDES.map((side) => [getStartOffset(it, side), getEndOffset(it, side)]));
  expect(changes).toEqual(expected);
}

function checkLineMatching(fragments: readonly LineFragment[], matchings: Data<Bits>): void {
  const set1 = new BitSetBuilder();
  const set2 = new BitSetBuilder();
  for (const fragment of fragments) {
    set1.set(fragment.startLine1, fragment.endLine1);
    set2.set(fragment.startLine2, fragment.endLine2);
  }
  assertSetsEquals(matchings.before!, set1.toArray(), "Before");
  assertSetsEquals(matchings.after!, set2.toArray(), "After");
}

function checkDiffMatching(fragments: readonly DiffFragment[], matchings: Data<Bits>): void {
  const set1 = new BitSetBuilder();
  const set2 = new BitSetBuilder();
  for (const fragment of fragments) {
    set1.set(fragment.startOffset1, fragment.endOffset1);
    set2.set(fragment.startOffset2, fragment.endOffset2);
  }
  assertSetsEquals(matchings.before!, set1.toArray(), "Before");
  assertSetsEquals(matchings.after!, set2.toArray(), "After");
}

function checkMergeMatching(fragments: readonly MergeWordFragment[], matchings: Data<Bits>): void {
  const sets = [new BitSetBuilder(), new BitSetBuilder(), new BitSetBuilder()];
  for (const fragment of fragments) {
    THREE_SIDES.forEach((side, index) => sets[index].set(getStartOffset(fragment, side), getEndOffset(fragment, side)));
  }
  assertSetsEquals(matchings.before!, sets[0].toArray(), "Left");
  assertSetsEquals(matchings.base!, sets[1].toArray(), "Base");
  assertSetsEquals(matchings.after!, sets[2].toArray(), "Right");
}

function doTest(type: TestType, f: (builder: TestBuilder) => void): void {
  const builder = new TestBuilder(type);
  f(builder);
  builder.assertExecuted();
}

export function lines(f: (builder: TestBuilder) => void): void {
  doTest("LINE", f);
}

/** lines_inner { ... } (see the LINE_INNER case in TestBuilder.run) */
export function linesInner(f: (builder: TestBuilder) => void): void {
  doTest("LINE_INNER", f);
}

export function words(f: (builder: TestBuilder) => void): void {
  doTest("WORD", f);
}

export function mod(line1: number, line2: number, count1: number, count2: number): Couple {
  expect(count1).not.toBe(0);
  expect(count2).not.toBe(0);
  return [[line1, line1 + count1], [line2, line2 + count2]];
}

export function del(line1: number, line2: number, count1: number): Couple {
  expect(count1).not.toBe(0);
  return [[line1, line1 + count1], [line2, line2]];
}

export function ins(line1: number, line2: number, count2: number): Couple {
  expect(count2).not.toBe(0);
  return [[line1, line1], [line2, line2 + count2]];
}
