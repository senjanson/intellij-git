/** com.intellij.util.diff.DiffConfig */
export const DiffConfig = {
  USE_PATIENCE_ALG: false,
  USE_GREEDY_MERGE_MAGIC_RESOLVE: false,
  DELTA_THRESHOLD_SIZE: 20000,
  /** Do not try to compare lines by-word after that many prior failures. */
  MAX_BAD_LINES: 3,
  UNIMPORTANT_LINE_CHAR_COUNT: 3,
} as const;

/** com.intellij.util.diff.FilesTooBigForDiffException */
export class FilesTooBigForDiffException extends Error {
  constructor() {
    super("Unable to calculate diff. File is too big and there are too many changes.");
    this.name = "FilesTooBigForDiffException";
  }
}

/** com.intellij.diff.comparison.DiffTooBigException (a ProcessCanceledException in IntelliJ). */
export class DiffTooBigException extends Error {
  constructor() {
    super("Diff is too big");
    this.name = "DiffTooBigException";
  }
}

/** com.intellij.diff.comparison.CancellationChecker */
export interface CancellationChecker {
  checkCanceled(): void;
}

/** CancellationChecker.EMPTY */
export const EMPTY_CANCELLATION_CHECKER: CancellationChecker = {
  checkCanceled() {},
};

/** Kotlin `check()`: throws IllegalStateException on a broken invariant. */
export function check(condition: boolean, message = "Check failed"): asserts condition {
  if (!condition) throw new Error(message);
}

/** java.lang.String#hashCode over [from, to). */
export function stringHashCode(text: string, from = 0, to = text.length): number {
  let h = 0;
  for (let i = from; i < to; i++) {
    h = (Math.imul(h, 31) + text.charCodeAt(i)) | 0;
  }
  return h;
}
