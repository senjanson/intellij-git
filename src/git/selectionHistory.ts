import { compareLines, compareWords, DiffTooBigException, EMPTY_CANCELLATION_CHECKER } from "../merge/diff";
import { ByLineRt } from "../merge/diff/ByLineRt";

/**
 * VcsSelectionHistoryDialog's model ("History for Selection"): the selected
 * lines are tracked back through every revision of the file (Block), and the
 * revisions whose block differs from the next newer one are the "changed" ones.
 */

/** com.intellij.diff.Block: lines [start, end) of a revision's content. */
export interface SelectionBlock {
  lines: string[];
  start: number;
  end: number;
}

/** Block.EMPTY_BLOCK: the selection did not exist in that revision (and older ones). */
export const EMPTY_BLOCK: SelectionBlock = Object.freeze({ lines: [], start: 0, end: 0 }) as SelectionBlock;

/** Block.tokenize (LineTokenizer.tokenize(text, false, false)): lines without separators. */
export function tokenizeLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(/\r\n|\r|\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function blockLines(block: SelectionBlock): string[] {
  return block.lines.slice(block.start, block.end);
}

/** DiffUtil.updateRangeOnModification(start, end, changeStart, changeEnd, shift, greedy). */
function updateRange(start: number, end: number, changeStart: number, changeEnd: number, shift: number, greedy: boolean): [number, number] {
  if (end <= changeStart) return [start, end];
  if (start >= changeEnd) return [start + shift, end + shift];
  if (start <= changeStart && end >= changeEnd) return [start, end + shift];
  const newChangeEnd = changeEnd + shift;
  if (start >= changeStart && end <= changeEnd) return greedy ? [changeStart, newChangeEnd] : [newChangeEnd, newChangeEnd];
  if (start < changeStart) return greedy ? [start, newChangeEnd] : [start, changeStart];
  return greedy ? [changeStart, end + shift] : [newChangeEnd, end + shift];
}

/**
 * Block.createPreviousBlock: maps the block onto the previous revision's lines
 * through a by-line diff ignoring whitespaces; an empty range is not widened.
 */
export function createPreviousBlock(block: SelectionBlock, prevLines: string[]): SelectionBlock {
  try {
    const iterable = ByLineRt.compare(prevLines, block.lines, "IGNORE_WHITESPACES", EMPTY_CANCELLATION_CHECKER);
    const greedy = block.start !== block.end;
    let start = block.start;
    let end = block.end;
    let shift = 0;
    for (const range of iterable.iterateChanges()) {
      const changeStart = range.start2 + shift;
      const changeEnd = range.end2 + shift;
      const changeShift = (range.end1 - range.start1) - (range.end2 - range.start2);
      [start, end] = updateRange(start, end, changeStart, changeEnd, changeShift, greedy);
      shift += changeShift;
    }
    start = Math.max(0, Math.min(start, prevLines.length));
    end = Math.max(start, Math.min(end, prevLines.length));
    return { lines: prevLines, start, end };
  } catch (error) {
    if (error instanceof DiffTooBigException) return { lines: prevLines, start: 0, end: 0 };
    throw error;
  }
}

/** BlockLoader.createBlock: the block of an older revision, EMPTY_BLOCK once it is gone. */
export function previousBlock(block: SelectionBlock, prevContent: string): SelectionBlock {
  if (block === EMPTY_BLOCK) return EMPTY_BLOCK;
  const result = createPreviousBlock(block, tokenizeLines(prevContent));
  return result.start !== result.end ? result : EMPTY_BLOCK;
}

const sameLines = (a: string[], b: string[]) => a.length === b.length && a.every((line, index) => line === b[index]);

/**
 * VcsSelectionHistoryDialog.filteredRevisions ("Changes only"): indexes of the
 * revisions (0 = local) whose block differs from the next older one, and the
 * initial commit when the block existed in it.
 */
export function changedRevisionIndexes(blocks: Array<SelectionBlock | undefined>, revisionCount: number): number[] {
  const result: number[] = [];
  for (let i = 1; i < revisionCount; i++) {
    const block1 = blocks[i - 1];
    const block2 = blocks[i];
    if (!block1 || !block2) break;
    if (!sameLines(blockLines(block1), blockLines(block2))) result.push(i - 1);
    if (block2 === EMPTY_BLOCK) break;
  }
  const initial = revisionCount - 1;
  const initialBlock = blocks[initial];
  if (initial >= 0 && initialBlock && initialBlock !== EMPTY_BLOCK) result.push(initial);
  return result;
}

/** A changed region of the block diff with the changed words inside it (offsets in the lines' text). */
export interface BlockDiffFragment {
  startLine1: number;
  endLine1: number;
  startLine2: number;
  endLine2: number;
  inner?: Array<{ start1: number; end1: number; start2: number; end2: number }>;
}

/** The side-by-side diff of two blocks (SimpleDiffRequest with "Highlight words"). */
export function diffBlocks(left: string[], right: string[]): BlockDiffFragment[] {
  // An empty block (the selection did not exist yet) has no line, not one empty line.
  if (left.length === 0 || right.length === 0) {
    return left.length === right.length ? [] : [{ startLine1: 0, endLine1: left.length, startLine2: 0, endLine2: right.length }];
  }
  const text1 = left.join("\n");
  const text2 = right.join("\n");
  let fragments;
  try {
    fragments = compareLines(text1, text2);
  } catch (error) {
    if (error instanceof DiffTooBigException) return [{ startLine1: 0, endLine1: left.length, startLine2: 0, endLine2: right.length }];
    throw error;
  }
  return fragments.map((fragment) => {
    const result: BlockDiffFragment = {
      startLine1: fragment.startLine1,
      endLine1: fragment.endLine1,
      startLine2: fragment.startLine2,
      endLine2: fragment.endLine2,
    };
    if (fragment.startLine1 !== fragment.endLine1 && fragment.startLine2 !== fragment.endLine2) {
      const chunk1 = left.slice(fragment.startLine1, fragment.endLine1).join("\n");
      const chunk2 = right.slice(fragment.startLine2, fragment.endLine2).join("\n");
      try {
        result.inner = compareWords(chunk1, chunk2).map((word) => ({
          start1: word.startOffset1, end1: word.endOffset1, start2: word.startOffset2, end2: word.endOffset2,
        }));
      } catch {
        // Too big for a word diff: the lines stay highlighted as a whole.
      }
    }
    return result;
  });
}
