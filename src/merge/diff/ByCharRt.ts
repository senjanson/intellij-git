import { CancellationChecker } from "./DiffConfig";
import { ChangeBuilder, DiffIterableUtil, FairDiffIterable } from "./DiffIterable";
import { isPunctuationCode } from "./TrimUtil";

/** ByCharRt.CodePointsOffsets */
interface CodePointsOffsets {
  readonly codePoints: Int32Array;
  readonly offsets: Int32Array;
}

/** com.intellij.diff.comparison.ByCharRt (only the punctuation comparison used by ByWordRt is reachable). */
export const ByCharRt = {
  /** Compare punctuation chars only, all other characters are left unmatched. */
  comparePunctuation(text1: string, text2: string, indicator: CancellationChecker): FairDiffIterable {
    indicator.checkCanceled();

    const chars1 = getPunctuationChars(text1);
    const chars2 = getPunctuationChars(text2);

    const nonSpaceChanges = DiffIterableUtil.diffInts(chars1.codePoints, chars2.codePoints, indicator);
    return transferPunctuation(chars1, chars2, text1, text2, nonSpaceChanges);
  },
};

function transferPunctuation(chars1: CodePointsOffsets, chars2: CodePointsOffsets, text1: string, text2: string,
                             changes: FairDiffIterable): FairDiffIterable {
  const builder = new ChangeBuilder(text1.length, text2.length);

  for (const range of changes.iterateUnchanged()) {
    const count = range.end1 - range.start1;
    for (let i = 0; i < count; i++) {
      // Punctuation code points are always 1 char
      const offset1 = chars1.offsets[range.start1 + i];
      const offset2 = chars2.offsets[range.start2 + i];
      builder.markEqual(offset1, offset2);
    }
  }

  return DiffIterableUtil.fair(builder.finish());
}

function getPunctuationChars(text: string): CodePointsOffsets {
  const codePoints: number[] = [];
  const offsets: number[] = [];

  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (isPunctuationCode(c)) {
      codePoints.push(c);
      offsets.push(i);
    }
  }

  return { codePoints: Int32Array.from(codePoints), offsets: Int32Array.from(offsets) };
}
