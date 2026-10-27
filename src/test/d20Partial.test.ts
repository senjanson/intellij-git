import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  ChangelistRangeAssignment,
  fileRanges,
  FileRange,
  matchRangeKeys,
  migrateRangeKeys,
  moveRanges,
  NO_HEAD_BASE,
  partialCommitContent,
  rangeLists,
  resolvePartialFile,
} from "../git/partialChangelists";
import { PartialModel, random } from "./d20PartialModel";

// D20 #2: partial changelists across HEAD changes. A range is "vcsLine1 + HEAD lines" of one HEAD
// version (`base`); when HEAD changes, the remaining ranges are brought to the new version.

const blob = (text: string) => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");
const version = (text: string) => ({ base: blob(text), text });
const known = new Set(["default", "other", "third"]);

/** Refresh as CommitPanelProvider._updatePartialChangelists does: migrate, resolve, record for the HEAD version. */
function refresh(head: string, local: string, owner: string, saved: ChangelistRangeAssignment[], blobs: Map<string, string>) {
  const current = version(head);
  const ranges = fileRanges(head, local);
  return resolvePartialFile(ranges, owner, migrateRangeKeys(saved, current, blobs), known, current.base);
}

describe("D20 partial changelists: identity and HEAD migration", () => {
  it("review case: Other's range at the end keeps Other after Default's new line before it is committed", () => {
    const head = "a\nb\nc\nd\ne\nf\ng\nh\n";
    const local = "NEW\na\nb\nc\nd\ne\nf\nG\nh\n";
    const blobs = new Map([[blob(head), head]]);
    const ranges = fileRanges(head, local);
    let saved = moveRanges(ranges, "default", [], [ranges[1]], "other", blob(head));
    expect(saved).toEqual([{ list: "other", vcs: "g", current: "G", vcsLine1: 6, occurrence: 0, base: blob(head) }]);
    // Commit Default: only its line goes in.
    const committed = partialCommitContent(head, local, "default", saved, new Set(["default"]));
    expect(committed).toBe("NEW\na\nb\nc\nd\ne\nf\ng\nh\n");
    blobs.set(blob(committed!), committed!);
    // The remaining range is Other's: the file now belongs to Other only.
    const resolved = refresh(committed!, local, "default", saved, blobs);
    expect(resolved).toEqual({ owner: "other", partialLists: [], assignments: [] });
    // Without the HEAD version (D19 data), the range would be looked for at its old HEAD line 6.
    const { base: _b, ...d19 } = saved[0];
    expect(rangeLists(fileRanges(committed!, local), "default", [d19])).toEqual(["default"]);
    saved = [];
  });

  it("keeps a range's changelist while its local lines are edited (the tracker's range follows the document)", () => {
    const head = "a\nx\nb\nc\nx\nd\n";
    const ranges = fileRanges(head, "a\nX\nb\nc\nX\nd\n");
    const saved = moveRanges(ranges, "default", [], [ranges[1]], "other", blob(head));
    const edited = fileRanges(head, "a\nX\nb\nc\nX edited\nmore\nd\n");
    expect(edited.map((range) => [range.vcsLine1, range.vcs, range.current])).toEqual([[1, "x", "X"], [4, "x", "X edited\nmore"]]);
    expect(rangeLists(edited, "default", saved)).toEqual(["default", "other"]);
    expect(resolvePartialFile(edited, "default", saved, known, blob(head)).assignments)
      .toEqual([{ list: "other", vcs: "x", current: "X edited\nmore", vcsLine1: 4, occurrence: 0, base: blob(head) }]);
  });

  it("moves ranges with lines inserted or removed before them in HEAD; drops ranges whose HEAD lines changed", () => {
    const old = "a\nb\nc\nd\ne\n";
    const keys = [
      { list: "other", vcs: "d", current: "D", vcsLine1: 3, occurrence: 0, base: blob(old) },
      { list: "other", vcs: "b", current: "B", vcsLine1: 1, occurrence: 0, base: blob(old) },
      { list: "third", vcs: "", current: "new", vcsLine1: 5, occurrence: 0, base: blob(old) },
    ];
    const blobs = new Map([[blob(old), old]]);
    // Two lines inserted at the top, "b" changed: d moves by 2, b is gone, the insertion at the end moves by 2.
    const next = "0\n1\na\nB2\nc\nd\ne\n";
    expect(migrateRangeKeys(keys, version(next), blobs)).toEqual([
      { list: "other", vcs: "d", current: "D", vcsLine1: 5, occurrence: 0, base: blob(next) },
      { list: "third", vcs: "", current: "new", vcsLine1: 7, occurrence: 0, base: blob(next) },
    ]);
    // A line removed above: back by one.
    const removed = "b\nc\nd\ne\n";
    expect(migrateRangeKeys([keys[0]], version(removed), blobs)).toEqual([{ ...keys[0], vcsLine1: 2, base: blob(removed) }]);
    // Keys of this version, and keys without a version, stay as they are.
    expect(migrateRangeKeys([keys[0]], version(old), blobs)).toEqual([keys[0]]);
    const legacy = { list: "other", vcs: "d", current: "D", vcsLine1: 3 };
    expect(migrateRangeKeys([legacy], version(next), blobs)).toEqual([legacy]);
  });

  it("lines inserted right at a range's first HEAD line move it down (the boundary of the old → new changes)", () => {
    const old = "a\nx\nb\n";
    const key = { list: "other", vcs: "x", current: "X", vcsLine1: 1, occurrence: 0, base: blob(old) };
    const blobs = new Map([[blob(old), old]]);
    // "U" inserted before old line 1 ("x"): the range is now at line 2 — mapped, not left to the fallback.
    const next = "a\nU\nx\nb\n";
    expect(migrateRangeKeys([key], version(next), blobs)).toEqual([{ ...key, vcsLine1: 2, base: blob(next) }]);
    // And just after its last HEAD line: it stays where it is.
    const after = "a\nx\nU\nb\n";
    expect(migrateRangeKeys([key], version(after), blobs)).toEqual([{ ...key, base: blob(after) }]);
  });

  it("falls back to the content and the order among same-content ranges when the old HEAD cannot be read or does not fit", () => {
    const old = "a\nx\nb\nx\nc\n";
    const key = { list: "other", vcs: "x", current: "X", vcsLine1: 3, occurrence: 1, base: blob(old) };
    const next = "top\na\nx\nb\nx\nc\n";
    // Unreadable old HEAD (pruned after an amend): content + occurrence.
    const fallback = migrateRangeKeys([key], version(next), new Map([[blob(old), undefined]]));
    expect(fallback).toEqual([{ list: "other", vcs: "x", current: "X", occurrence: 1 }]);
    const ranges = fileRanges(next, "top\na\nX\nb\nX\nc\n");
    expect(rangeLists(ranges, "default", fallback)).toEqual(["default", "other"]);
    // Resolving records the range it found for the new version.
    expect(resolvePartialFile(ranges, "default", fallback, known, blob(next)).assignments)
      .toEqual([{ list: "other", vcs: "x", current: "X", vcsLine1: 4, occurrence: 1, base: blob(next) }]);
    // The mapped place holds other HEAD lines (a diff that does not fit the record): the fallback too.
    const lying = { ...key, vcs: "y" };
    expect(migrateRangeKeys([lying], version(next), new Map([[blob(old), old]]))).toEqual([{ list: "other", vcs: "y", current: "X", occurrence: 1 }]);
    // Other lines inserted at the very point of an inserted range: it is before or after them —
    // both places are candidates, and the ranges decide.
    const insertion = { list: "other", vcs: "", current: "N", vcsLine1: 2, occurrence: 0, base: blob(old) };
    const pulled = "a\nx\nU\nb\nx\nc\n";
    const both = migrateRangeKeys([insertion], version(pulled), new Map([[blob(old), old]]));
    expect(both).toEqual([{ ...insertion, base: blob(pulled), candidates: [{ vcsLine1: 3, vcs: "" }] }]);
    expect(rangeLists(fileRanges(pulled, "a\nx\nU\nN\nb\nx\nc\n"), "default", both)).toEqual(["other"]);
    expect(rangeLists(fileRanges(pulled, "a\nx\nN\nU\nb\nx\nc\n"), "default", both)).toEqual(["other"]);
    // Exactly its lines inserted there: it was committed.
    expect(migrateRangeKeys([insertion], version("a\nx\nN\nb\nx\nc\n"), new Map([[blob(old), old]]))).toEqual([]);
    // An empty HEAD line ("" is also no line at all) must be unchanged either way.
    const blank = "a\n\nb\n";
    const emptyLine = { list: "other", vcs: "", current: "E", vcsLine1: 1, occurrence: 0, base: blob(blank) };
    expect(migrateRangeKeys([emptyLine], version("z\na\n\nb\n"), new Map([[blob(blank), blank]])))
      .toEqual([{ ...emptyLine, vcsLine1: 2, base: blob("z\na\n\nb\n") }]);
    // The empty line changed: as lines inserted before it, the range is still there.
    expect(migrateRangeKeys([emptyLine], version("a\nchanged\nb\n"), new Map([[blob(blank), blank]])))
      .toEqual([{ ...emptyLine, base: blob("a\nchanged\nb\n") }]);
  });

  it("a file that was not in HEAD (NO_HEAD_BASE: no HEAD lines), then the file in HEAD", () => {
    const keys = [{ list: "other", vcs: "", current: "a\nb", vcsLine1: 0, occurrence: 0, base: NO_HEAD_BASE }];
    // Still not in HEAD: unchanged.
    expect(migrateRangeKeys(keys, { base: NO_HEAD_BASE, text: "" }, new Map())).toEqual(keys);
    // In HEAD now with other lines: inserted at the very point of the range → before or after them.
    expect(migrateRangeKeys(keys, version("q\n"), new Map())).toEqual([{ ...keys[0], base: blob("q\n"), candidates: [{ vcsLine1: 1, vcs: "" }] }]);
    // In HEAD now with exactly its lines: committed.
    expect(migrateRangeKeys(keys, version("a\nb\n"), new Map())).toEqual([]);
  });

  it("one range per key and one key per range", () => {
    const head = "x\na\nx\nb\nx\n";
    const ranges = fileRanges(head, "X\na\nX\nb\nX\n");
    const base = blob(head);
    const keys = [
      { list: "other", vcs: "x", current: "X", vcsLine1: 2, base },
      { list: "third", vcs: "x", current: "X", vcsLine1: 2, base },
      { list: "third", vcs: "x", current: "X", occurrence: 0 },
      { list: "other", vcs: "x", current: "X", occurrence: 0 },
    ];
    expect(matchRangeKeys(ranges, keys).map((key) => key?.list)).toEqual(["third", "other", undefined]);
  });

  it("D19 case: the first of two identical changes is moved, then reverted: the second stays in Default", () => {
    const head = "a\nx\nb\nc\nd\nx\ne\n";
    const ranges = fileRanges(head, "a\nX\nb\nc\nd\nX\ne\n");
    const saved = moveRanges(ranges, "default", [], [ranges[0]], "other", blob(head));
    const reverted = "a\nx\nb\nc\nd\nX\ne\n";
    expect(refresh(head, reverted, "default", saved, new Map())).toEqual({ owner: "default", partialLists: [], assignments: [] });
    expect(partialCommitContent(head, reverted, "default", saved, new Set(["other"]))).toBeNull();
  });
});


describe("D20 partial changelists: random sequences (invariants)", () => {
  /**
   * Random sequences of: Move Lines (the dialog's ranges may be of an older HEAD), commits of
   * changelists from the Commit view, commits of ranges from the terminal (`git commit -p`,
   * amend), pull (U lines in HEAD and in the working file), edits inside a range, rollback of a
   * range, new changes — with or without a refresh in between (several HEAD changes may pass
   * between two refreshes). Invariants:
   *  - after every refresh, each range's changelist is the one the model gave it;
   *  - a commit of some changelists commits exactly their ranges (Default only → Default's only).
   * A sequence whose texts the diff aligns across blocks (a tie between alignments: no single
   * identity for the range) ends there; those are counted and must stay rare.
   */
  it("keeps every remaining range's changelist across HEAD changes (500 seeds × 40 steps)", () => {
    const LISTS = ["default", "other", "third"];
    const stats = { checkedRanges: 0, commits: 0, migrations: 0, moves: 0, ended: 0 };
    for (let seed = 1; seed <= 500; seed++) {
      const rnd = random(seed);
      const model = new PartialModel(rnd, 4 + rnd.int(6));
      const blobs = new Map<string, string>();
      const head = () => { const current = version(model.headText); blobs.set(current.base, current.text); return current; };
      let owner = "default";
      let saved: ChangelistRangeAssignment[] = [];
      for (let made = 0; made < 5; made++) model.addChange(owner);
      head();
      // The steps of the sequence, shown when an invariant fails.
      const log: string[] = [];
      const state = () => `HEAD=${JSON.stringify(model.headText)} local=${JSON.stringify(model.localText)} owner=${owner} lists=${JSON.stringify([...model.lists])} saved=${JSON.stringify(saved)}`;
      const doRefresh = () => {
        log.push(`refresh ${state()}`);
        const current = head();
        stats.migrations += saved.filter((key) => key.base !== undefined && key.base !== current.base).length;
        const ranges = fileRanges(current.text, model.localText);
        const resolved = resolvePartialFile(ranges, owner, migrateRangeKeys(saved, current, blobs), known, current.base);
        if (resolved.owner !== owner) { owner = resolved.owner; saved = []; } else saved = resolved.assignments;
        const lists = rangeLists(ranges, owner, saved);
        ranges.forEach((range, index) => {
          stats.checkedRanges++;
          expect({ block: model.blockOf(range), list: lists[index] }).toEqual({ block: model.blockOf(range), list: model.lists.get(model.blockOf(range)) });
        });
      };
      try {
        expect(model.shapeOk()).toBe(true);
        doRefresh();
        for (let step = 0; step < 40; step++) {
          const blocks = [...model.lists.keys()];
          const op = rnd.int(10);
          log.push(`step ${step} op ${op} ${state()}`);
          if (op <= 2) {
            if (blocks.length === 0) continue;
            // Move Lines: the dialog opened at this HEAD, maybe a terminal commit before its OK.
            const opened = head();
            const picked = blocks.filter(() => rnd.next() < 0.5);
            const target = rnd.pick(LISTS);
            const dialog = model.ranges().filter((range) => picked.includes(model.blockOf(range)))
              .map(({ vcs, current: text, vcsLine1, occurrence }) => ({ vcs, current: text, vcsLine1, occurrence, base: opened.base }));
            if (rnd.next() < 0.3) {
              const others = blocks.filter((block) => !picked.includes(block) && rnd.next() < 0.5);
              model.committed(others, model.withBlocks(others));
              if (!model.shapeOk()) { stats.ended++; break; }
            }
            const now = head();
            const ranges = fileRanges(now.text, model.localText);
            saved = moveRanges(ranges, owner, migrateRangeKeys(saved, now, blobs), migrateRangeKeys(dialog, now, blobs), target, now.base);
            for (const block of picked) model.lists.set(block, target);
            stats.moves++;
            doRefresh();
          } else if (op <= 4) {
            // Commit of changelists from the Commit view (often Default only).
            const included = new Set(rnd.next() < 0.5 ? ["default"] : LISTS.filter(() => rnd.next() < 0.5));
            const current = head();
            stats.migrations += saved.filter((key) => key.base !== undefined && key.base !== current.base).length;
            const content = partialCommitContent(current.text, model.localText, owner, migrateRangeKeys(saved, current, blobs), included);
            expect({ step, included: [...included], content }).toEqual({ step, included: [...included], content: model.expectedCommit(included) });
            stats.commits++;
            const committedBlocks = blocks.filter((block) => included.has(model.lists.get(block)!));
            if (content !== null) model.committed(committedBlocks, content ?? model.localText);
            if (!model.shapeOk()) { stats.ended++; break; }
            if (rnd.next() < 0.6) doRefresh();
          } else if (op === 5) {
            // `git commit -p` / amend from the terminal: any of the ranges, whatever their changelists.
            const chosen = blocks.filter(() => rnd.next() < 0.4);
            model.committed(chosen, model.withBlocks(chosen));
            if (!model.shapeOk()) { stats.ended++; break; }
            if (rnd.next() < 0.6) doRefresh();
          } else if (op === 6) {
            model.pull();
            if (!model.shapeOk()) { stats.ended++; break; }
            if (rnd.next() < 0.6) doRefresh();
          } else if (op === 7) {
            if (blocks.length > 0) model.editChange(rnd.pick(blocks));
            doRefresh();
          } else if (op === 8) {
            if (blocks.length > 0) model.revert(rnd.pick(blocks));
            doRefresh();
          } else {
            model.addChange(owner);
            doRefresh();
          }
        }
      } catch (error) {
        throw new Error(`seed ${seed}: ${(error as Error).message}\n${log.slice(-8).join("\n")}`);
      }
    }
    // The sequences did exercise the paths (not vacuous), and few ended on an ambiguous alignment.
    const summary = JSON.stringify(stats);
    expect(stats.checkedRanges, summary).toBeGreaterThan(10000);
    expect(stats.commits, summary).toBeGreaterThan(3000);
    expect(stats.migrations, summary).toBeGreaterThan(400);
    expect(stats.moves, summary).toBeGreaterThan(2000);
    expect(stats.ended, summary).toBeLessThan(40);
  });
});
