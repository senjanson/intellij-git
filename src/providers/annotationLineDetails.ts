import { compareLines, compareWords } from "../merge/diff/ComparisonManager";
import type { DiffFragment, LineFragment } from "../merge/diff/fragments";
import { createLineOffsets, type LineOffsets } from "../merge/diff/LineOffsets";

/**
 * View ▸ Show Diff On Hover (InlineDiffFromAnnotation): what the commit of
 * an annotated line changed on that line. Ported from
 * DefaultLineModificationDetailsProvider, free of the VS Code API.
 */

export type InnerChangeType = "INSERTED" | "DELETED" | "MODIFIED";

/** AnnotatedLineModificationDetails.InnerChange: offsets within the line. */
export interface InnerChange {
  start: number;
  end: number;
  type: InnerChangeType;
}

export interface LineModificationDetails {
  lineContentAfter: string;
  changes: InnerChange[];
}

function getLine(text: string, offsets: LineOffsets, line: number): string {
  return text.substring(offsets.getLineStart(line), offsets.getLineEnd(line));
}

export function createNewLineDetails(lineContentAfter: string): LineModificationDetails {
  return { lineContentAfter, changes: [{ start: 0, end: lineContentAfter.length, type: "INSERTED" }] };
}

function createModifiedLineDetails(lineContentAfter: string): LineModificationDetails {
  return { lineContentAfter, changes: [{ start: 0, end: lineContentAfter.length, type: "MODIFIED" }] };
}

/** ComparisonManager.compareLinesInner: line fragments with by-word inner fragments. */
function compareLinesInner(before: string, after: string): LineFragment[] {
  return compareLines(before, after).map((fragment) => {
    if (fragment.startOffset1 === fragment.endOffset1 || fragment.startOffset2 === fragment.endOffset2) return fragment;
    const inner = compareWords(
      before.substring(fragment.startOffset1, fragment.endOffset1),
      after.substring(fragment.startOffset2, fragment.endOffset2),
    );
    const whole = inner.length === 1 && inner[0].startOffset1 === 0 && inner[0].startOffset2 === 0 &&
      inner[0].endOffset1 === fragment.endOffset1 - fragment.startOffset1 &&
      inner[0].endOffset2 === fragment.endOffset2 - fragment.startOffset2;
    return { ...fragment, innerFragments: whole ? null : inner };
  });
}

/**
 * DefaultLineModificationDetailsProvider.createDetailsFor(beforeContent,
 * afterContent, originalLineNumber): `before` is undefined when the commit
 * added the file. Undefined result: the line is not modified by the commit.
 */
export function createDetailsFor(
  before: string | undefined,
  after: string,
  originalLine: number,
): LineModificationDetails | undefined {
  const afterOffsets = createLineOffsets(after);
  if (originalLine < 0 || originalLine >= afterOffsets.lineCount) return undefined;
  const lineContentAfter = getLine(after, afterOffsets, originalLine);
  if (before === undefined) return createNewLineDetails(lineContentAfter);
  // Empty lines are always new, for simplicity.
  if (!lineContentAfter.trim()) return createNewLineDetails(lineContentAfter);

  const fragments = compareLinesInner(before, after);
  const fragment = fragments.find((item) => item.startLine2 <= originalLine && originalLine < item.endLine2);
  if (!fragment) return undefined;
  if (fragment.startLine1 === fragment.endLine1) return createNewLineDetails(lineContentAfter);
  if (!fragment.innerFragments) return createModifiedLineDetails(lineContentAfter);

  const lineStart = afterOffsets.getLineStart(originalLine);
  const lineEnd = afterOffsets.getLineEnd(originalLine);
  const windowStart = lineStart - fragment.startOffset2;
  const windowEnd = lineEnd - fragment.startOffset2;
  const lineLength = lineEnd - lineStart;
  const changes: InnerChange[] = [];
  for (const inner of fragment.innerFragments) {
    if (inner.endOffset2 < windowStart || inner.startOffset2 > windowEnd) continue;
    const start = Math.max(0, inner.startOffset2 - windowStart);
    const end = Math.min(lineLength, inner.endOffset2 - windowStart);
    const hasDeleted = inner.startOffset1 !== inner.endOffset1;
    const hasInserted = inner.startOffset2 !== inner.endOffset2;
    changes.push({ start, end, type: hasInserted ? (hasDeleted ? "MODIFIED" : "INSERTED") : "DELETED" });
  }
  return { lineContentAfter, changes };
}

/** LineNumberConvertor.convertApproximate over by-word fragments of text1 → text2. */
function convertApproximate(fragments: readonly DiffFragment[], offset: number): number {
  let shift = 0;
  for (const fragment of fragments) {
    if (offset < fragment.startOffset1) break;
    if (offset <= fragment.endOffset1) {
      return fragment.startOffset2 + Math.min(offset - fragment.startOffset1, fragment.endOffset2 - fragment.startOffset2);
    }
    shift = fragment.endOffset2 - fragment.endOffset1;
  }
  return offset + shift;
}

/**
 * InlineDiffFromAnnotation.adjustChangesToCurrent: the editor line can differ
 * from the committed one (whitespace ignored by blame, local edits).
 */
export function adjustChangesToCurrent(current: string, details: LineModificationDetails): InnerChange[] {
  if (details.lineContentAfter === current) return details.changes;
  const delta = compareWords(details.lineContentAfter, current);
  return details.changes.map((change) => ({
    start: convertApproximate(delta, change.start),
    end: convertApproximate(delta, change.end),
    type: change.type,
  }));
}

/**
 * InlineDiffFromAnnotation.addHighlighters: one change covering the whole
 * line paints the line in its type; otherwise the line is "ignored" MODIFIED
 * and the inner changes are painted on top.
 */
export function isWholeLineChange(details: LineModificationDetails): boolean {
  const only = details.changes.length === 1 ? details.changes[0] : undefined;
  return !!only && only.start === 0 && only.end === details.lineContentAfter.length;
}
