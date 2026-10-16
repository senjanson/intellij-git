import { DiffConfig, stringHashCode } from "./DiffConfig";

/** com.intellij.diff.comparison.ComparisonPolicy */
export type ComparisonPolicy = "DEFAULT" | "TRIM_WHITESPACES" | "IGNORE_WHITESPACES";

/** Strings.isWhiteSpace / isSpaceEnterOrTab: only '\n', '\t' and ' ' count as whitespace. */
export function isSpaceEnterOrTab(c: string): boolean {
  return c === "\n" || c === "\t" || c === " ";
}

function isSpaceEnterOrTabCode(c: number): boolean {
  return c === 10 || c === 9 || c === 32;
}

/** StringsKmp.stringHashCodeIgnoreWhitespaces */
function stringHashCodeIgnoreWhitespaces(text: string): number {
  let h = 0;
  for (let off = 0; off < text.length; off++) {
    const c = text.charCodeAt(off);
    if (!isSpaceEnterOrTabCode(c)) {
      h = (Math.imul(h, 31) + c) | 0;
    }
  }
  return h;
}

/** StringsKmp.equalsIgnoreWhitespaces */
function equalsIgnoreWhitespaces(s1: string, s2: string): boolean {
  const len1 = s1.length;
  const len2 = s2.length;

  let index1 = 0;
  let index2 = 0;
  while (index1 < len1 && index2 < len2) {
    if (s1.charCodeAt(index1) === s2.charCodeAt(index2)) {
      index1++;
      index2++;
      continue;
    }

    let skipped = false;
    while (index1 !== len1 && isSpaceEnterOrTabCode(s1.charCodeAt(index1))) {
      skipped = true;
      index1++;
    }
    while (index2 !== len2 && isSpaceEnterOrTabCode(s2.charCodeAt(index2))) {
      skipped = true;
      index2++;
    }

    if (!skipped) return false;
  }

  while (index1 !== len1) {
    if (!isSpaceEnterOrTabCode(s1.charCodeAt(index1))) return false;
    index1++;
  }
  while (index2 !== len2) {
    if (!isSpaceEnterOrTabCode(s2.charCodeAt(index2))) return false;
    index2++;
  }

  return true;
}

/** StringsKmp.trimWhitespace */
function trimWhitespace(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isSpaceEnterOrTabCode(text.charCodeAt(start))) start++;
  while (start < end && isSpaceEnterOrTabCode(text.charCodeAt(end - 1))) end--;
  return text.substring(start, end);
}

/** StringsKmp.equalsTrimWhitespaces */
function equalsTrimWhitespacesSimple(s1: string, s2: string): boolean {
  return trimWhitespace(s1) === trimWhitespace(s2);
}

/** TrimUtil.trimStart(text, start, end) */
export function trimStartText(text: string, start: number, end: number): number {
  while (start < end) {
    if (!isSpaceEnterOrTabCode(text.charCodeAt(start))) break;
    start++;
  }
  return start;
}

/** TrimUtil.trimEnd(text, start, end) */
export function trimEndText(text: string, start: number, end: number): number {
  while (start < end) {
    if (!isSpaceEnterOrTabCode(text.charCodeAt(end - 1))) break;
    end--;
  }
  return end;
}

/** com.intellij.diff.comparison.ComparisonUtil */
export const ComparisonUtil = {
  isEquals(text1: string | null, text2: string | null, policy: ComparisonPolicy): boolean {
    if (text1 === text2) return true;
    if (text1 === null || text2 === null) return false;

    switch (policy) {
      case "DEFAULT":
        return text1 === text2;
      case "TRIM_WHITESPACES":
        return equalsTrimWhitespacesSimple(text1, text2);
      case "IGNORE_WHITESPACES":
        return equalsIgnoreWhitespaces(text1, text2);
    }
  },

  hashCode(text: string, policy: ComparisonPolicy): number {
    switch (policy) {
      case "DEFAULT":
        return stringHashCode(text);
      case "TRIM_WHITESPACES": {
        const offset1 = trimStartText(text, 0, text.length);
        const offset2 = trimEndText(text, offset1, text.length);
        return stringHashCode(text, offset1, offset2);
      }
      case "IGNORE_WHITESPACES":
        return stringHashCodeIgnoreWhitespaces(text);
    }
  },

  isEqualTexts(text1: string, text2: string, policy: ComparisonPolicy): boolean {
    switch (policy) {
      case "DEFAULT":
        return text1 === text2;
      case "TRIM_WHITESPACES":
        return ComparisonUtil.equalsTrimWhitespaces(text1, text2);
      case "IGNORE_WHITESPACES":
        return equalsIgnoreWhitespaces(text1, text2);
    }
  },

  /**
   * Different from Strings.equalsTrimWhitespaces: leading/trailing whitespaces of *inner* lines are ignored as well.
   * Ex: "\nXY\n" and "\n XY \n" are equal, "\nXY\n" and "\nX Y\n" are different.
   */
  equalsTrimWhitespaces(s1: string, s2: string): boolean {
    let index1 = 0;
    let index2 = 0;

    while (true) {
      let lastLine1 = false;
      let lastLine2 = false;

      let end1 = s1.indexOf("\n", index1) + 1;
      let end2 = s2.indexOf("\n", index2) + 1;
      if (end1 === 0) {
        end1 = s1.length;
        lastLine1 = true;
      }
      if (end2 === 0) {
        end2 = s2.length;
        lastLine2 = true;
      }
      if (lastLine1 !== lastLine2) return false;

      const line1 = s1.substring(index1, end1);
      const line2 = s2.substring(index2, end2);
      if (!equalsTrimWhitespacesSimple(line1, line2)) return false;

      index1 = end1;
      index2 = end2;
      if (lastLine1) return true;
    }
  },

  getUnimportantLineCharCount(): number {
    return DiffConfig.UNIMPORTANT_LINE_CHAR_COUNT;
  },
};
