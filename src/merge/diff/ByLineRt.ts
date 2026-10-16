import { SmartLineChangeCorrector } from "./ChangeCorrector";
import { LineChunkOptimizer } from "./ChunkOptimizer";
import { ComparisonMergeUtil } from "./ComparisonMergeUtil";
import { ComparisonPolicy, ComparisonUtil, isSpaceEnterOrTab } from "./ComparisonUtil";
import { CancellationChecker, check } from "./DiffConfig";
import { DiffIterableUtil, ExpandChangeBuilder, FairDiffIterable } from "./DiffIterable";
import { MergeRange, Range } from "./Range";
import { expandList } from "./TrimUtil";

/** ByLineRt.Line: a line compared (and hashed) according to its policy. */
export class Line {
  private readonly hash: number;
  readonly nonSpaceChars: number;

  constructor(readonly content: string, readonly policy: ComparisonPolicy) {
    this.hash = ComparisonUtil.hashCode(content, policy);
    this.nonSpaceChars = countNonSpaceChars(content);
  }

  equals(other: unknown): boolean {
    if (this === other) return true;
    if (!(other instanceof Line)) return false;

    check(this.policy === other.policy);
    if (this.hash !== other.hash) return false;

    return ComparisonUtil.isEquals(this.content, other.content, this.policy);
  }

  hashCode(): number {
    return this.hash;
  }
}

function countNonSpaceChars(text: string): number {
  let nonSpace = 0;
  for (let offset = 0; offset < text.length; offset++) {
    if (!isSpaceEnterOrTab(text[offset])) nonSpace++;
  }
  return nonSpace;
}

/** com.intellij.diff.comparison.ByLineRt */
export const ByLineRt = {
  /** 2-way line comparison. */
  compare(lines1: readonly string[], lines2: readonly string[], policy: ComparisonPolicy,
          indicator: CancellationChecker): FairDiffIterable {
    indicator.checkCanceled();
    return doCompare2(getLines(lines1, policy), getLines(lines2, policy), policy, indicator);
  },

  /** 3-way line comparison ("diff" mode: ignored changes are dropped). */
  compare3(lines1: readonly string[], lines2: readonly string[], lines3: readonly string[], policy: ComparisonPolicy,
           indicator: CancellationChecker): MergeRange[] {
    indicator.checkCanceled();
    return doCompare3(getLines(lines1, policy), getLines(lines2, policy), getLines(lines3, policy), policy, indicator, false);
  },

  /** 3-way line comparison for merge (ignored changes are kept as separate blocks). */
  merge(lines1: readonly string[], lines2: readonly string[], lines3: readonly string[], policy: ComparisonPolicy,
        indicator: CancellationChecker): MergeRange[] {
    indicator.checkCanceled();
    return doCompare3(getLines(lines1, policy), getLines(lines2, policy), getLines(lines3, policy), policy, indicator, true);
  },
};

function doCompare2(lines1: Line[], lines2: Line[], policy: ComparisonPolicy, indicator: CancellationChecker): FairDiffIterable {
  indicator.checkCanceled();

  if (policy === "IGNORE_WHITESPACES") {
    let changes = compareSmart(lines1, lines2, indicator);
    changes = optimizeLineChunks(lines1, lines2, changes, indicator);
    return expandRanges(lines1, lines2, changes);
  }

  const iwLines1 = convertMode(lines1, "IGNORE_WHITESPACES");
  const iwLines2 = convertMode(lines2, "IGNORE_WHITESPACES");

  let iwChanges = compareSmart(iwLines1, iwLines2, indicator);
  iwChanges = optimizeLineChunks(lines1, lines2, iwChanges, indicator);
  return correctChangesSecondStep(lines1, lines2, iwChanges);
}

/**
 * @param keepIgnoredChanges if true, blocks of "ignored" changes will not be actually ignored
 * (but will not be included into "conflict" blocks)
 */
function doCompare3(lines1: Line[], lines2: Line[], lines3: Line[], policy: ComparisonPolicy,
                    indicator: CancellationChecker, keepIgnoredChanges: boolean): MergeRange[] {
  indicator.checkCanceled();

  const iwLines1 = convertMode(lines1, "IGNORE_WHITESPACES");
  const iwLines2 = convertMode(lines2, "IGNORE_WHITESPACES");
  const iwLines3 = convertMode(lines3, "IGNORE_WHITESPACES");

  let iwChanges1 = compareSmart(iwLines2, iwLines1, indicator);
  iwChanges1 = optimizeLineChunks(lines2, lines1, iwChanges1, indicator);
  const iterable1 = correctChangesSecondStep(lines2, lines1, iwChanges1);

  let iwChanges2 = compareSmart(iwLines2, iwLines3, indicator);
  iwChanges2 = optimizeLineChunks(lines2, lines3, iwChanges2, indicator);
  const iterable2 = correctChangesSecondStep(lines2, lines3, iwChanges2);

  if (keepIgnoredChanges && policy !== "DEFAULT") {
    return ComparisonMergeUtil.buildMerge(iterable1, iterable2,
                                          (index1, index2, index3) => equalsDefaultPolicy(lines1, lines2, lines3, index1, index2, index3),
                                          indicator);
  }
  return ComparisonMergeUtil.buildSimple(iterable1, iterable2, indicator);
}

function equalsDefaultPolicy(lines1: Line[], lines2: Line[], lines3: Line[],
                             index1: number, index2: number, index3: number): boolean {
  const content1 = lines1[index1].content;
  const content2 = lines2[index2].content;
  const content3 = lines3[index3].content;
  return ComparisonUtil.isEquals(content2, content1, "DEFAULT") &&
         ComparisonUtil.isEquals(content2, content3, "DEFAULT");
}

/*
 * We want to fix invalid matching here:
 *
 * .{        ..{
 * ..{   vs  ...{
 * ...{
 *
 * first step will return matching (0,2)-(0,2). And we should adjust it to (1,3)-(0,2)
 *
 * From the other hand, we don't want to reduce number of IW-matched lines.
 *
 * .{         ...{
 * ..{    vs  ..{
 * ...{       .{
 *
 * first step will return (0,3)-(0,3) and 'correcting' it to (0,1)-(2,3) is wrong (and it will break ByWord highlighting).
 *
 * Idea:
 * 1. lines are matched at first step and equal -> match them
 * 2. lines are not matched at first step -> do not match them
 * 3. lines are matched at first step and not equal ->
 *   a. find all IW-equal lines in the same unmatched block
 *   b. find a maximum matching between them, maximising amount of equal pairs in it
 *   c. match equal lines using result of the previous step
 */
function correctChangesSecondStep(lines1: Line[], lines2: Line[], changes: FairDiffIterable): FairDiffIterable {
  const builder = new ExpandChangeBuilder(lines1, lines2);
  let sample: string | null = null;
  let last1 = 0;
  let last2 = 0;

  const alignExactMatching = (subLines1: number[], subLines2: number[]): void => {
    const n = Math.max(subLines1.length, subLines2.length);
    const skipAligning = n > 10 || // we use brute-force algorithm (C_n_k). This will limit search space by ~250 cases.
                         subLines1.length === subLines2.length; // nothing to do

    if (skipAligning) {
      const count = Math.min(subLines1.length, subLines2.length);
      for (let i = 0; i < count; i++) {
        const index1 = subLines1[i];
        const index2 = subLines2[i];
        if (lines1[index1].equals(lines2[index2])) {
          builder.markEqual(index1, index2);
        }
      }
      return;
    }

    if (subLines1.length < subLines2.length) {
      const matching = getBestMatchingAlignment(subLines1, subLines2, lines1, lines2);
      for (let i = 0; i < subLines1.length; i++) {
        const index1 = subLines1[i];
        const index2 = subLines2[matching[i]];
        if (lines1[index1].equals(lines2[index2])) {
          builder.markEqual(index1, index2);
        }
      }
    } else {
      const matching = getBestMatchingAlignment(subLines2, subLines1, lines2, lines1);
      for (let i = 0; i < subLines2.length; i++) {
        const index1 = subLines1[matching[i]];
        const index2 = subLines2[i];
        if (lines1[index1].equals(lines2[index2])) {
          builder.markEqual(index1, index2);
        }
      }
    }
  };

  const flush = (line1: number, line2: number): void => {
    if (sample === null) return;

    const start1 = Math.max(last1, builder.index1);
    const start2 = Math.max(last2, builder.index2);

    const subLines1: number[] = [];
    const subLines2: number[] = [];
    for (let i = start1; i < line1; i++) {
      if (ComparisonUtil.isEquals(sample, lines1[i].content, "IGNORE_WHITESPACES")) {
        subLines1.push(i);
        last1 = i + 1;
      }
    }
    for (let i = start2; i < line2; i++) {
      if (ComparisonUtil.isEquals(sample, lines2[i].content, "IGNORE_WHITESPACES")) {
        subLines2.push(i);
        last2 = i + 1;
      }
    }

    check(subLines1.length > 0 && subLines2.length > 0);
    alignExactMatching(subLines1, subLines2);

    sample = null;
  };

  for (const range of changes.iterateUnchanged()) {
    const count = range.end1 - range.start1;
    for (let i = 0; i < count; i++) {
      const index1 = range.start1 + i;
      const index2 = range.start2 + i;
      const line1 = lines1[index1];
      const line2 = lines2[index2];

      if (!ComparisonUtil.isEquals(sample, line1.content, "IGNORE_WHITESPACES")) {
        if (line1.equals(line2)) {
          flush(index1, index2);
          builder.markEqual(index1, index2);
        } else {
          flush(index1, index2);
          sample = line1.content;
        }
      }
    }
  }
  flush(changes.length1, changes.length2);

  return DiffIterableUtil.fair(builder.finish());
}

function getBestMatchingAlignment(subLines1: number[], subLines2: number[], lines1: Line[], lines2: Line[]): Int32Array {
  check(subLines1.length < subLines2.length);
  const size = subLines1.length;

  const comb = new Int32Array(size);
  const best = new Int32Array(size);
  for (let i = 0; i < size; i++) {
    best[i] = i;
  }

  // find a combination with maximum weight (maximum number of equal lines)
  let bestWeight = 0;

  const processCombination = (): void => {
    let weight = 0;
    for (let i = 0; i < size; i++) {
      const index1 = subLines1[i];
      const index2 = subLines2[comb[i]];
      if (lines1[index1].equals(lines2[index2])) weight++;
    }

    if (weight > bestWeight) {
      bestWeight = weight;
      best.set(comb);
    }
  };

  const combinations = (start: number, n: number, k: number): void => {
    if (k === size) {
      processCombination();
      return;
    }

    for (let i = start; i <= n; i++) {
      comb[k] = i;
      combinations(i + 1, n, k + 1);
    }
  };

  combinations(0, subLines2.length - 1, 0);
  return best;
}

function optimizeLineChunks(lines1: Line[], lines2: Line[], iterable: FairDiffIterable,
                            indicator: CancellationChecker): FairDiffIterable {
  return new LineChunkOptimizer(lines1, lines2, iterable, indicator).build();
}

/*
 * Compare lines in two steps:
 *  - compare ignoring "unimportant" lines
 *  - correct changes (compare all lines gaps between matched chunks)
 */
function compareSmart(lines1: Line[], lines2: Line[], indicator: CancellationChecker): FairDiffIterable {
  const threshold = ComparisonUtil.getUnimportantLineCharCount();
  if (threshold === 0) return DiffIterableUtil.diff(lines1, lines2, indicator);

  const [bigLines1, indexes1] = getBigLines(lines1, threshold);
  const [bigLines2, indexes2] = getBigLines(lines2, threshold);

  const changes = DiffIterableUtil.diff(bigLines1, bigLines2, indicator);
  return new SmartLineChangeCorrector(indexes1, indexes2, lines1, lines2, changes, indicator).build();
}

function getBigLines(lines: Line[], threshold: number): [Line[], number[]] {
  const bigLines: Line[] = [];
  const indexes: number[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.nonSpaceChars > threshold) {
      bigLines.push(line);
      indexes.push(i);
    }
  }
  return [bigLines, indexes];
}

function expandRanges(lines1: Line[], lines2: Line[], iterable: FairDiffIterable): FairDiffIterable {
  const changes: Range[] = [];

  for (const ch of iterable.iterateChanges()) {
    const expanded = expandList(lines1, lines2, ch.start1, ch.start2, ch.end1, ch.end2);
    if (!expanded.isEmpty) changes.push(expanded);
  }

  return DiffIterableUtil.fair(DiffIterableUtil.create(changes, lines1.length, lines2.length));
}

function getLines(text: readonly string[], policy: ComparisonPolicy): Line[] {
  return text.map((line) => new Line(line, policy));
}

function convertMode(original: Line[], policy: ComparisonPolicy): Line[] {
  return original.map((line) => (line.policy !== policy ? new Line(line.content, policy) : line));
}
