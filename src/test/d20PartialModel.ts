import { fileRanges, FileRange } from "../git/partialChangelists";
import { stageRange } from "../git/lineStatusRanges";

/** mulberry32 */
export function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(items: readonly T[]) => items[Math.floor(next() * items.length)] };
}

export type Random = ReturnType<typeof random>;

const ANCHOR = /^A(\d+)$/;

/**
 * The random model of the D20 partial changelist tests (d20Partial.test, d20PartialGit.test): a
 * file of blocks, each starting with two unique anchor lines ("A<n>", "B<n>") and holding lines of
 * a two-letter alphabet, so that ranges with the same content are common. Each block holds at
 * most one changed range and the model knows its changelist. An operation whose result the diff
 * aligns across blocks (a tie between alignments) is undone, or reported by `shapeOk`: such a
 * range has no single identity to keep.
 */
export class PartialModel {
  head: string[] = [];
  local: string[] = [];
  /** The changelist of the range in each block (by block index). */
  lists = new Map<number, string>();
  private fresh = 0;

  constructor(readonly rnd: Random, blocks: number) {
    for (let index = 0; index < blocks; index++) {
      const body = Array.from({ length: rnd.int(4) }, () => rnd.pick(["x", "y"]));
      this.head.push(`A${index}`, `B${index}`, ...body);
      this.local.push(`A${index}`, `B${index}`, ...body);
    }
  }

  get headText(): string { return `${this.head.join("\n")}\n`; }
  get localText(): string { return `${this.local.join("\n")}\n`; }
  get blocks(): number { return this.head.filter((line) => ANCHOR.test(line)).length; }

  /** The lines of a block after its anchors. */
  private span(lines: string[], block: number): [number, number] {
    const start = lines.indexOf(`B${block}`) + 1;
    const next = lines.indexOf(`A${block + 1}`);
    return [start, next === -1 ? lines.length : next];
  }

  /** The block of a range: the last anchor before its first local line. */
  blockOf(range: FileRange): number {
    let block = -1;
    for (let index = 0; index < range.line1 && index < this.local.length; index++) {
      const anchor = ANCHOR.exec(this.local[index]);
      if (anchor) block = Number(anchor[1]);
    }
    return block;
  }

  ranges(): FileRange[] { return fileRanges(this.headText, this.localText); }
  rangeOf(block: number): FileRange | undefined { return this.ranges().find((range) => this.blockOf(range) === block); }

  /** Every range is in a block of its own, inside it (no anchor changed), and the model knows each of them. */
  shapeOk(): boolean {
    const ranges = this.ranges();
    const blocks = ranges.map((range) => this.blockOf(range));
    const anchorsKept = ranges.every((range) =>
      ![...this.head.slice(range.vcsLine1, range.vcsLine2), ...this.local.slice(range.line1, range.line2)].some((line) => /^[AB]\d+$/.test(line)));
    return anchorsKept && new Set(blocks).size === blocks.length &&
      JSON.stringify([...blocks].sort((a, b) => a - b)) === JSON.stringify([...this.lists.keys()].sort((a, b) => a - b));
  }

  /** Runs a change of the working file and keeps it only when the ranges keep their shape. */
  private tryLocal(change: () => void, after: () => void = () => undefined): boolean {
    const before = this.local.slice();
    const lists = new Map(this.lists);
    change();
    after();
    if (this.shapeOk()) return true;
    this.local = before;
    this.lists = lists;
    return false;
  }

  /** A new change in a block without one (its changelist: the file's owner). */
  addChange(owner: string): boolean {
    const free = Array.from({ length: this.blocks }, (_, index) => index).filter((block) => !this.lists.has(block));
    if (free.length === 0) return false;
    const block = this.rnd.pick(free);
    const [start, end] = this.span(this.local, block);
    const body = this.local.slice(start, end).filter((line) => !line.startsWith("U"));
    const pulled = this.local.slice(start, end).filter((line) => line.startsWith("U"));
    const at = this.rnd.int(body.length + 1);
    const removed = this.rnd.int(Math.min(2, body.length - at) + 1);
    const inserted = Array.from({ length: this.rnd.int(3) }, () => this.rnd.pick(["x", "y"]));
    const next = [...body.slice(0, at), ...inserted, ...body.slice(at + removed)];
    if (next.join("\n") === body.join("\n")) return false;
    return this.tryLocal(() => { this.local.splice(start, end - start, ...next, ...pulled); }, () => this.lists.set(block, owner));
  }

  /** Edits the lines of a block's range: new local lines, the same HEAD lines (still the same range). */
  editChange(block: number): boolean {
    const range = this.rangeOf(block);
    if (!range) return false;
    return this.tryLocal(() => {
      this.local.splice(range.line1, range.line2 - range.line1, ...Array.from({ length: 1 + this.rnd.int(2) }, () => `E${this.fresh++}`));
    }) && this.rangeOf(block)!.vcs === range.vcs;
  }

  /** Rollback of a block's range: the block's local lines become its HEAD lines. */
  revert(block: number): boolean {
    const [start, end] = this.span(this.head, block);
    const [localStart, localEnd] = this.span(this.local, block);
    return this.tryLocal(() => { this.local.splice(localStart, localEnd - localStart, ...this.head.slice(start, end)); }, () => this.lists.delete(block));
  }

  /** HEAD with the given blocks' ranges applied (a commit of them, from this plugin or the terminal). */
  withBlocks(blocks: number[]): string {
    let text = this.headText;
    for (const range of this.ranges().filter((candidate) => blocks.includes(this.blockOf(candidate))).sort((a, b) => b.vcsLine1 - a.vcsLine1)) {
      text = stageRange(text, this.localText, range);
    }
    return text;
  }

  /** The blocks' ranges are committed: HEAD becomes `text` (withBlocks). */
  committed(blocks: number[], text: string): void {
    this.head = text.replace(/\n$/, "").split("\n");
    for (const block of blocks) this.lists.delete(block);
  }

  /** Pull: upstream inserts (or removes) U lines at the end of a block, in HEAD and in the working file. */
  pull(): { head: string; local: string } {
    const block = this.rnd.int(this.blocks);
    const [, end] = this.span(this.head, block);
    const [, localEnd] = this.span(this.local, block);
    const pulledHead = this.head.slice(0, end).reverse().findIndex((line) => !line.startsWith("U"));
    if (pulledHead > 0 && this.rnd.next() < 0.5) {
      this.head.splice(end - pulledHead, pulledHead);
      this.local.splice(localEnd - pulledHead, pulledHead);
    } else {
      const lines = Array.from({ length: 1 + this.rnd.int(2) }, () => `U${this.fresh++}`);
      this.head.splice(end, 0, ...lines);
      this.local.splice(localEnd, 0, ...lines);
    }
    return { head: this.headText, local: this.localText };
  }

  /** The expected commit of the included changelists: HEAD with exactly their ranges (undefined: all, null: none). */
  expectedCommit(included: ReadonlySet<string>): string | undefined | null {
    const ranges = this.ranges();
    const chosen = ranges.filter((range) => included.has(this.lists.get(this.blockOf(range))!));
    if (chosen.length === ranges.length) return undefined;
    if (chosen.length === 0) return null;
    return this.withBlocks(chosen.map((range) => this.blockOf(range)));
  }
}
