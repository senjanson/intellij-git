import { check } from "./DiffConfig";
import { binarySearch } from "./LCS";

/** com.intellij.diff.tools.util.text.LineOffsets */
export interface LineOffsets {
  getLineStart(line: number): number;
  /** Line end offset; `includeNewline` adds the '\n' for every line but the last one. */
  getLineEnd(line: number, includeNewline?: boolean): number;
  getLineNumber(offset: number): number;
  readonly lineCount: number;
  readonly textLength: number;
}

/**
 * com.intellij.diff.tools.util.text.LineOffsetsImpl.create (LineOffsetsUtil.create(CharSequence)).
 * Lines are split by '\n' only; "" has 1 line, "x\n" has 2 lines.
 */
export function createLineOffsets(text: string): LineOffsets {
  const ends: number[] = [];
  let index = 0;
  while (true) {
    const lineEnd = text.indexOf("\n", index);
    if (lineEnd !== -1) {
      ends.push(lineEnd);
      index = lineEnd + 1;
    } else {
      ends.push(text.length);
      break;
    }
  }
  return new LineOffsetsImpl(Int32Array.from(ends), text.length);
}

class LineOffsetsImpl implements LineOffsets {
  constructor(private readonly lineEnds: Int32Array, readonly textLength: number) {}

  getLineStart(line: number): number {
    this.checkLineIndex(line);
    if (line === 0) return 0;
    return this.lineEnds[line - 1] + 1;
  }

  getLineEnd(line: number, includeNewline = false): number {
    this.checkLineIndex(line);
    return this.lineEnds[line] + (includeNewline && line !== this.lineEnds.length - 1 ? 1 : 0);
  }

  getLineNumber(offset: number): number {
    if (offset < 0 || offset > this.textLength) {
      throw new RangeError(`Wrong offset: ${offset}. Available text length: ${this.textLength}`);
    }
    if (offset === 0) return 0;
    if (offset === this.textLength) return this.lineCount - 1;

    const bsResult = binarySearch(this.lineEnds, offset);
    return bsResult >= 0 ? bsResult : -bsResult - 1;
  }

  get lineCount(): number {
    return this.lineEnds.length;
  }

  private checkLineIndex(index: number): void {
    if (index < 0 || index >= this.lineCount) {
      throw new RangeError(`Wrong line: ${index}. Available lines count: ${this.lineCount}`);
    }
  }
}

/** com.intellij.diff.util.LinesRange */
export interface LinesRange {
  readonly startOffset: number;
  readonly endOffset: number;
}

/** DiffRangeUtil.getLinesRange */
export function getLinesRange(lineOffsets: LineOffsets, line1: number, line2: number, includeNewline: boolean): LinesRange {
  if (line1 === line2) {
    const lineStartOffset = line1 < lineOffsets.lineCount ? lineOffsets.getLineStart(line1) : lineOffsets.textLength;
    return { startOffset: lineStartOffset, endOffset: lineStartOffset };
  }
  const startOffset = lineOffsets.getLineStart(line1);
  let endOffset = lineOffsets.getLineEnd(line2 - 1);
  if (includeNewline && endOffset < lineOffsets.textLength) endOffset++;
  return { startOffset, endOffset };
}

/**
 * DiffRangeUtil.getLinesContent: text of lines [line1, line2).
 * Without `includeNewline` the trailing '\n' of the last line in the range is excluded.
 */
export function getLinesContent(text: string, lineOffsets: LineOffsets, line1: number, line2: number, includeNewline = false): string {
  check(text.length === lineOffsets.textLength);
  const linesRange = getLinesRange(lineOffsets, line1, line2, includeNewline);
  return text.substring(linesRange.startOffset, linesRange.endOffset);
}

/** DiffRangeUtil.getLines */
export function getLines(text: string, lineOffsets: LineOffsets, startLine = 0, endLine = lineOffsets.lineCount): string[] {
  if (startLine < 0 || startLine > endLine || endLine > lineOffsets.lineCount) {
    throw new RangeError(`Wrong line range: [${startLine}, ${endLine}); lineCount: '${lineOffsets.lineCount}'`);
  }
  const result: string[] = [];
  for (let i = startLine; i < endLine; i++) {
    result.push(text.substring(lineOffsets.getLineStart(i), lineOffsets.getLineEnd(i)));
  }
  return result;
}
