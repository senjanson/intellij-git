/**
 * A plain-text document with IntelliJ Document line semantics, the output of
 * a merge (the Result pane). Listeners see every modification before and
 * after it is applied, like IntelliJ's DocumentListener.
 */

export interface DocumentEvent {
  /** Offset of the modification in the text before the change. */
  offset: number;
  oldFragment: string;
  newFragment: string;
}

export interface DocumentListener {
  beforeDocumentChange(event: DocumentEvent): void;
  documentChanged(event: DocumentEvent): void;
}

export class MergeDocument {
  private _text: string;
  private _lineStarts: number[] = [0];
  private readonly _listeners = new Set<DocumentListener>();

  constructor(text = "") {
    this._text = text;
    this._reindex();
  }

  get text(): string {
    return this._text;
  }

  get textLength(): number {
    return this._text.length;
  }

  addListener(listener: DocumentListener): () => void {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  /** IntelliJ Document.getLineCount: 0 for an empty text. */
  get lineCount(): number {
    return this._text.length === 0 ? 0 : this._lineStarts.length;
  }

  getLineNumber(offset: number): number {
    // The last line start not after offset.
    let low = 0;
    let high = this._lineStarts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (this._lineStarts[mid] <= offset) low = mid;
      else high = mid - 1;
    }
    return low;
  }

  getLineStartOffset(line: number): number {
    if (line === 0 && this._text.length === 0) return 0;
    return this._lineStarts[line];
  }

  getLineEndOffset(line: number): number {
    if (line + 1 < this._lineStarts.length) return this._lineStarts[line + 1] - 1;
    return this._text.length;
  }

  setText(text: string): void {
    this.replaceString(0, this._text.length, text);
  }

  insertString(offset: number, text: string): void {
    this._change(offset, offset, text);
  }

  deleteString(start: number, end: number): void {
    this._change(start, end, "");
  }

  /** DocumentImpl.replaceString: the common prefix and suffix stay untouched. */
  replaceString(start: number, end: number, text: string): void {
    let newStart = 0;
    let newEnd = text.length;
    while (newStart < newEnd && start < end && text.charCodeAt(newStart) === this._text.charCodeAt(start)) {
      start++;
      newStart++;
    }
    while (end > start && newEnd > newStart && text.charCodeAt(newEnd - 1) === this._text.charCodeAt(end - 1)) {
      newEnd--;
      end--;
    }
    this._change(start, end, text.slice(newStart, newEnd));
  }

  private _change(start: number, end: number, text: string): void {
    const event: DocumentEvent = { offset: start, oldFragment: this._text.slice(start, end), newFragment: text };
    if (event.oldFragment.length === 0 && text.length === 0) return;
    for (const listener of [...this._listeners]) listener.beforeDocumentChange(event);
    this._text = this._text.slice(0, start) + text + this._text.slice(end);
    this._reindex();
    for (const listener of [...this._listeners]) listener.documentChanged(event);
  }

  private _reindex(): void {
    const starts = [0];
    for (let i = 0; i < this._text.length; i++) {
      if (this._text.charCodeAt(i) === 10) starts.push(i + 1);
    }
    this._lineStarts = starts;
  }
}

// ── DiffUtil line helpers (com.intellij.diff.util.DiffUtil) ──

/** DiffUtil.getLineCount: an empty document still has one line. */
export function getLineCount(document: MergeDocument): number {
  return Math.max(document.lineCount, 1);
}

/** DiffUtil.getLinesRange without the trailing newline. */
export function getLinesRange(document: MergeDocument, line1: number, line2: number, includeNewline = false): [number, number] {
  const lineCount = getLineCount(document);
  if (line1 === line2) {
    const start = line1 < lineCount ? document.getLineStartOffset(line1) : document.textLength;
    return [start, start];
  }
  const start = document.getLineStartOffset(line1);
  let end = document.getLineEndOffset(line2 - 1);
  if (includeNewline && end < document.textLength) end++;
  return [start, end];
}

export function getLinesContent(document: MergeDocument, line1: number, line2: number): string {
  const [start, end] = getLinesRange(document, line1, line2);
  return document.text.slice(start, end);
}

export function getLines(document: MergeDocument, line1: number, line2: number): string[] {
  const lines: string[] = [];
  for (let line = line1; line < line2; line++) {
    lines.push(document.text.slice(document.getLineStartOffset(line), document.getLineEndOffset(line)));
  }
  return lines;
}

function deleteLines(document: MergeDocument, line1: number, line2: number): void {
  let [offset1, offset2] = getLinesRange(document, line1, line2);
  if (offset1 > 0) offset1--;
  else if (offset2 < document.textLength) offset2++;
  document.deleteString(offset1, offset2);
}

function insertLines(document: MergeDocument, line: number, text: string): void {
  if (line === getLineCount(document)) {
    document.insertString(document.textLength, "\n" + text);
  } else {
    document.insertString(document.getLineStartOffset(line), text + "\n");
  }
}

function replaceLines(document: MergeDocument, line1: number, line2: number, text: string): void {
  const [offset1, offset2] = getLinesRange(document, line1, line2);
  document.replaceString(offset1, offset2, text);
}

/** DiffUtil.applyModification(document, line1, line2, newLines). */
export function applyModification(document: MergeDocument, line1: number, line2: number, newLines: string[]): void {
  if (line1 === line2 && newLines.length === 0) return;
  if (line1 === line2) insertLines(document, line1, newLines.join("\n"));
  else if (newLines.length === 0) deleteLines(document, line1, line2);
  else replaceLines(document, line1, line2, newLines.join("\n"));
}

/** DiffUtil.getAffectedLineRange for an event, in lines of the text before it. */
export function getAffectedLineRange(document: MergeDocument, event: DocumentEvent): [number, number] {
  const line1 = document.getLineNumber(event.offset);
  const line2 = document.getLineNumber(event.offset + event.oldFragment.length) + 1;
  return [line1, line2];
}

function countNewLines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) count++;
  return count;
}

/** DiffUtil.countLinesShift. */
export function countLinesShift(event: DocumentEvent): number {
  return countNewLines(event.newFragment) - countNewLines(event.oldFragment);
}

export interface UpdatedLineRange {
  startLine: number;
  endLine: number;
  damaged: boolean;
}

/** DiffUtil.updateRangeOnModification (non-greedy). */
export function updateRangeOnModification(
  start: number,
  end: number,
  changeStart: number,
  changeEnd: number,
  shift: number,
): UpdatedLineRange {
  if (end <= changeStart) return { startLine: start, endLine: end, damaged: false };
  if (start >= changeEnd) return { startLine: start + shift, endLine: end + shift, damaged: false };
  if (start <= changeStart && end >= changeEnd) return { startLine: start, endLine: end + shift, damaged: false };
  const newChangeEnd = changeEnd + shift;
  if (start >= changeStart && end <= changeEnd) return { startLine: newChangeEnd, endLine: newChangeEnd, damaged: true };
  if (start < changeStart) return { startLine: start, endLine: changeStart, damaged: true };
  return { startLine: newChangeEnd, endLine: end + shift, damaged: true };
}
