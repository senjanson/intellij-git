import { compareLineStatus, LineStatusRange, stageRange, TextLines } from "./lineStatusRanges";
import type { DecodedContent } from "./contentFidelity";

/**
 * Partial changelists (PartialLocalLineStatusTracker): the changed ranges of a file (against
 * HEAD) can belong to different changelists. Ranges without an assignment belong to the file's
 * own changelist.
 *
 * A range is known relative to one HEAD version of the file (`base`): by its first HEAD line and
 * its HEAD lines. Editing inside the range changes its local lines, not its identity (as the
 * tracker keeps a range's changelist while its document lines change). When HEAD changes (a
 * partial commit, a commit from the terminal, pull, amend), the HEAD lines of the remaining
 * ranges move: `migrateRangeKeys` maps them from the recorded HEAD version to the new one.
 */
export interface ChangelistRangeAssignment {
  list: string;
  /** The range's HEAD lines and local lines, "\n"-joined. */
  vcs: string;
  current: string;
  /**
   * The range's first HEAD line (LineStatusRange.vcsLine1) in the HEAD version `base`. Absent in
   * data saved before it existed.
   */
  vcsLine1?: number;
  /**
   * Which of the file's ranges with this same `vcs` and `current` it was (0 for the first) when
   * saved: the fallback identity when the HEAD version it was saved for cannot be read, and the
   * identity of data saved before `vcsLine1` existed (absent in still older data: the first one).
   */
  occurrence?: number;
  /**
   * The HEAD version `vcsLine1` refers to: the blob id of `HEAD:<path>`, or NO_HEAD_BASE when the
   * file was not in HEAD. Absent in data saved before it existed.
   */
  base?: string;
  /**
   * The end of the range's HEAD lines [vcsLine1, vcsLine2): set in the file's tracker state
   * (resolveRangeState), which records every range of the file — also those of the file's own
   * changelist (`list` FILE_OWNER). Absent in data saved before (only the ranges of other
   * changelists, matched by their identity).
   */
  vcsLine2?: number;
}

/**
 * The changelist of a range that is in the file's own changelist, whichever that is (the file
 * may move to another one): never a changelist id.
 */
export const FILE_OWNER = "@file";

/** `base` of a file that is not in HEAD (a new file, an unborn branch). Blob ids are hexadecimal. */
export const NO_HEAD_BASE = "none";

/**
 * HEAD's version of a file: its blob id (or NO_HEAD_BASE) and its text — decoded as the file is,
 * with its bytes when it was read so (BlobDecoder), which a partial commit keeps.
 */
export interface HeadVersion extends BlobText {
  base: string;
}

/**
 * A version's text; `decoded` when it was decoded so that encoding the text gives its bytes back,
 * else `problem` says why not (the text is then only for showing: nothing is written from it).
 */
export interface BlobText {
  text: string;
  decoded?: DecodedContent;
  problem?: string;
}

/** How the versions of a file are read as text (the file's encoding). Without one, Git's output as UTF-8. */
export type BlobDecoder = (bytes: Buffer, what: string) => Promise<BlobText>;

/** A range's place: its first HEAD line, its HEAD lines and its local lines. */
export interface RangePlacement {
  vcsLine1: number;
  vcs: string;
  current: string;
}

export interface FileRange extends LineStatusRange {
  vcs: string;
  current: string;
  /** The number of earlier ranges of the file with the same `vcs` and `current`. */
  occurrence: number;
  /**
   * The other places of the same edit: lines inserted or removed next to equal lines can be put
   * one line up or down with the same result ("x" inserted next to an "x"), and which of them the
   * diff picks depends on the rest of the file. Absent when there are none.
   */
  slides?: RangePlacement[];
}

/** A range's identity (an assignment, a range of the Move Lines dialog, a FileRange). */
export type RangeKey = {
  vcs: string;
  current: string;
  vcsLine1?: number;
  occurrence?: number;
  base?: string;
  /**
   * Set by migrateRangeKeys only (never saved): other places in `base` where the range may be,
   * when the HEAD change cannot tell which (lines inserted at the very point of inserted lines).
   */
  candidates?: Array<{ vcsLine1: number; vcs: string }>;
};

/** The assignment of `range` to `list`, keyed by the range's identity in the HEAD version `base`. */
function assignment(list: string, range: FileRange, base: string | undefined): ChangelistRangeAssignment {
  return { list, vcs: range.vcs, current: range.current, vcsLine1: range.vcsLine1, occurrence: range.occurrence, ...(base !== undefined ? { base } : {}) };
}

/** The changed ranges of a file with their contents (LineStatusTracker.getRanges against HEAD). */
export function fileRanges(headText: string, text: string): FileRange[] {
  const vcs = new TextLines(headText.replace(/\r\n/g, "\n"));
  const local = new TextLines(text.replace(/\r\n/g, "\n"));
  const headLines = vcs.lines(0, lineCount(vcs));
  const seen = new Map<string, number>();
  return compareLineStatus(headText, text).map((range) => {
    const before = vcs.lines(range.vcsLine1, range.vcsLine2).join("\n");
    const after = local.lines(range.line1, range.line2).join("\n");
    const key = JSON.stringify([before, after]);
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    const slides = slidePlacements(headLines, range, local.lines(range.line1, range.line2));
    return { ...range, vcs: before, current: after, occurrence, ...(slides.length > 0 ? { slides } : {}) };
  });
}

/** The lines of a text, without the empty one after a final line terminator. */
function lineCount(lines: TextLines): number {
  return lines.text === "" ? 0 : lines.text.endsWith("\n") ? lines.count - 1 : lines.count;
}

/**
 * The other places of an inserted or removed block of lines: next to a HEAD line equal to its
 * last (first) line it can move up (down) one line, its lines rotating — the text it makes stays
 * the same. Changed lines (a modification) do not move.
 */
function slidePlacements(head: readonly string[], range: LineStatusRange, inserted: readonly string[]): RangePlacement[] {
  const places: RangePlacement[] = [];
  if (range.vcsLine1 === range.vcsLine2 && inserted.length > 0) {
    for (const step of [-1, 1]) {
      let lines = inserted;
      for (let at = range.vcsLine1; step < 0 ? at > 0 && head[at - 1] === lines[lines.length - 1] : at < head.length && head[at] === lines[0];) {
        lines = step < 0 ? [head[at - 1], ...lines.slice(0, -1)] : [...lines.slice(1), head[at]];
        at += step;
        places.push({ vcsLine1: at, vcs: "", current: lines.join("\n") });
      }
    }
  } else if (range.line1 === range.line2 && range.vcsLine1 < range.vcsLine2) {
    for (const step of [-1, 1]) {
      let [first, end] = [range.vcsLine1, range.vcsLine2];
      while (step < 0 ? first > 0 && head[first - 1] === head[end - 1] : end < head.length && head[first] === head[end]) {
        first += step;
        end += step;
        places.push({ vcsLine1: first, vcs: head.slice(first, end).join("\n"), current: "" });
      }
    }
  }
  return places;
}

/**
 * The key that names each range, at most one key per range and one range per key:
 *  1. a key of the HEAD version the ranges are computed against (`base` set, brought there by
 *     migrateRangeKeys): the range with that first HEAD line and those HEAD lines — whatever its
 *     local lines are now — at the place the diff picked, else at another place of the same edit
 *     (FileRange.slides);
 *  2. a key without a base but with a HEAD line (data saved before bases existed, a FileRange):
 *     that HEAD line with the same HEAD and local lines, read against the current HEAD;
 *  3. a key without a HEAD line (data saved before HEAD lines existed, or migrated to the
 *     fallback): the n-th range with the same HEAD and local lines (`occurrence`, else the first).
 * A key of 1. or 2. that names no range finds none: its range is gone (reverted, committed), and
 * matching it by content would hand its changelist to another range with the same content.
 */
export function matchRangeKeys<K extends RangeKey>(ranges: FileRange[], keys: readonly K[]): Array<K | undefined> {
  const claimed: Array<K | undefined> = ranges.map(() => undefined);
  const matched = new Set<K>();
  const claim = (key: K, test: (place: RangePlacement, range: FileRange) => boolean, slid = false) => {
    if (matched.has(key)) return;
    const index = ranges.findIndex((range, at) => claimed[at] === undefined && (slid ? (range.slides ?? []) : [range]).some((place) => test(place, range)));
    if (index === -1) return;
    claimed[index] = key;
    matched.add(key);
  };
  const based = keys.filter((key) => key.vcsLine1 !== undefined && key.base !== undefined);
  const legacy = keys.filter((key) => key.vcsLine1 !== undefined && key.base === undefined);
  for (const slid of [false, true]) {
    for (const key of based) {
      const places = [{ vcsLine1: key.vcsLine1!, vcs: key.vcs }, ...(key.candidates ?? [])];
      claim(key, (place) => places.some((candidate) => place.vcsLine1 === candidate.vcsLine1 && place.vcs === candidate.vcs), slid);
    }
  }
  for (const slid of [false, true]) {
    for (const key of legacy) claim(key, (place) => place.vcsLine1 === key.vcsLine1 && place.vcs === key.vcs && place.current === key.current, slid);
  }
  for (const key of keys) {
    if (key.vcsLine1 === undefined) {
      claim(key, (_place, range) => range.vcs === key.vcs && range.current === key.current && range.occurrence === (key.occurrence ?? 0));
    }
  }
  return claimed;
}

/** Where a range of the old HEAD version is in the new one (see migrateRangeKeys). */
type Mapped = { line: number } | { between: [number, number] } | "gone" | "committed";

/**
 * The first line in the new HEAD of the old HEAD lines [line1, line1 + count) — count 0: the
 * point before old line `line1`, where the range's local lines `current` are inserted — given the
 * old → new changes: "gone" when a change replaced or removed some of the lines (or inserted lines
 * between them), "committed" when exactly the range's lines were inserted at its point, and
 * `between` when other lines were inserted at the point of an inserted range: it is before or
 * after them, which the HEAD change does not tell.
 */
function mapLines(changes: LineStatusRange[], newLines: TextLines, line1: number, count: number, current: string): Mapped {
  const line2 = line1 + count;
  let shift = 0;
  for (const change of changes) {
    const delta = (change.line2 - change.line1) - (change.vcsLine2 - change.vcsLine1);
    if (change.vcsLine1 === change.vcsLine2) {
      // Lines inserted at old line `at`.
      const at = change.vcsLine1;
      if (count === 0 && at === line1) {
        return newLines.lines(change.line1, change.line2).join("\n") === current ? "committed" : { between: [change.line1, change.line2] };
      }
      if (line1 < at && at < line2) return "gone";
      if (at <= line1) shift += delta;
    } else {
      if (count === 0 ? change.vcsLine1 < line1 && line1 < change.vcsLine2 : change.vcsLine1 < line2 && line1 < change.vcsLine2) return "gone";
      if (change.vcsLine2 <= line1) shift += delta;
    }
  }
  return { line: line1 + shift };
}

/**
 * The places of a key's range in its HEAD version: its own, and the other places of the same
 * edit (slidePlacements) — inserted lines (no HEAD lines) or removed lines (no local lines).
 * `vcs` "" with an empty HEAD line at the range's line can also be that one line, changed.
 */
function keyPlacements(key: RangeKey & { vcsLine1: number }, old: TextLines, oldLines: readonly string[]): Array<RangePlacement & { count: number }> {
  const line1 = key.vcsLine1;
  const places: Array<RangePlacement & { count: number }> = [];
  if (key.vcs === "") {
    const inserted = key.current.split("\n");
    places.push({ vcsLine1: line1, vcs: "", current: key.current, count: 0 });
    for (const place of slidePlacements(oldLines, { vcsLine1: line1, vcsLine2: line1, line1: 0, line2: inserted.length }, inserted)) places.push({ ...place, count: 0 });
    if (line1 < old.count && old.line(line1) === "") places.push({ vcsLine1: line1, vcs: "", current: key.current, count: 1 });
    return places;
  }
  const count = key.vcs.split("\n").length;
  places.push({ vcsLine1: line1, vcs: key.vcs, current: key.current, count });
  if (key.current === "") {
    for (const place of slidePlacements(oldLines, { vcsLine1: line1, vcsLine2: line1 + count, line1: 0, line2: 0 }, [])) places.push({ ...place, count });
  }
  return places;
}

/**
 * Brings range keys saved for an earlier HEAD version of the file to `head` (the tracker's
 * ranges follow the changes of its VCS document). Keys of `head` itself and keys without a base
 * stay as they are. For another base, the old HEAD text (`oldTexts`, by base; undefined when it
 * cannot be read) is compared line by line with the new one, for each place of the range (an
 * insertion or removal next to equal lines has several, slidePlacements):
 *  - a range in unchanged lines moves by the lines inserted and removed before it, and must still
 *    have its HEAD lines there;
 *  - lines inserted at the very point of inserted lines leave two places, before and after them
 *    (`candidates`): the ranges of the new version decide (matchRangeKeys);
 *  - a range whose HEAD lines were all changed is gone (dropped), and so is one whose lines were
 *    inserted at its point: it was committed;
 *  - when the old text cannot be read, or no place holds the range's HEAD lines any more, the key
 *    falls back to its content and its order among the ranges with that content (`occurrence`).
 */
export function migrateRangeKeys<K extends RangeKey>(keys: readonly K[], head: HeadVersion, oldTexts: ReadonlyMap<string, string | undefined>): K[] {
  const newLines = new TextLines(head.text.replace(/\r\n/g, "\n"));
  const versions = new Map<string, { lines: TextLines; all: string[]; changes: LineStatusRange[] } | undefined>();
  const fallback = (key: K): K => {
    const { vcsLine1: _line, base: _base, candidates: _candidates, ...rest } = key;
    return { ...rest, occurrence: key.occurrence ?? 0 } as K;
  };
  return keys.flatMap((key): K[] => {
    if (key.base === undefined || key.base === head.base) return [key];
    if (key.vcsLine1 === undefined) return [fallback(key)];
    if (!versions.has(key.base)) {
      const oldText = key.base === NO_HEAD_BASE ? "" : oldTexts.get(key.base);
      if (oldText === undefined) {
        versions.set(key.base, undefined);
      } else {
        const lines = new TextLines(oldText.replace(/\r\n/g, "\n"));
        versions.set(key.base, { lines, all: lines.lines(0, lineCount(lines)), changes: compareLineStatus(oldText, head.text) });
      }
    }
    const old = versions.get(key.base);
    if (!old) return [fallback(key)];
    const candidates: Array<{ vcsLine1: number; vcs: string }> = [];
    let gone = true;
    for (const place of keyPlacements({ ...key, vcsLine1: key.vcsLine1 }, old.lines, old.all)) {
      const mapped = mapLines(old.changes, newLines, place.vcsLine1, place.count, place.current);
      if (mapped === "committed") return [];
      if (mapped === "gone") continue;
      gone = false;
      const lines = "line" in mapped ? [mapped.line] : mapped.between;
      for (const line of lines) {
        const count = place.count === 0 ? 0 : place.vcs.split("\n").length;
        if (line + count > newLines.count || newLines.lines(line, line + count).join("\n") !== place.vcs) continue;
        if (!candidates.some((candidate) => candidate.vcsLine1 === line && candidate.vcs === place.vcs)) candidates.push({ vcsLine1: line, vcs: place.vcs });
      }
    }
    if (gone) return [];
    if (candidates.length === 0) return [fallback(key)];
    const [first, ...others] = candidates;
    const { candidates: _previous, ...rest } = key;
    return [{ ...rest, vcsLine1: first.vcsLine1, vcs: first.vcs, base: head.base, ...(others.length > 0 ? { candidates: others } : {}) } as K];
  });
}

/** The changelist of each range: its assignment, or the file's own changelist. */
export function rangeLists(ranges: FileRange[], owner: string, assignments: ChangelistRangeAssignment[]): string[] {
  return matchRangeKeys(ranges, assignments).map((matched) => matched?.list ?? owner);
}

/**
 * The file's state after its ranges changed: the changelists other than the owner that hold
 * ranges (the file shows in them too), the assignments that still match a range (recorded for
 * the HEAD version `base`, with the ranges' current lines), and a new owner when every range is
 * in one other changelist (the file then moves there entirely).
 */
export function resolvePartialFile(
  ranges: FileRange[],
  owner: string,
  assignments: ChangelistRangeAssignment[],
  knownLists: ReadonlySet<string>,
  base?: string,
): { owner: string; partialLists: string[]; assignments: ChangelistRangeAssignment[] } {
  const matched = matchRangeKeys(ranges, assignments.filter((saved) => knownLists.has(saved.list) && saved.list !== owner));
  const valid = ranges.flatMap((range, index) => (matched[index] ? [assignment(matched[index]!.list, range, base)] : []));
  const lists = matched.map((key) => key?.list ?? owner);
  const distinct = [...new Set(lists)];
  if (distinct.length === 1 && distinct[0] !== owner) return { owner: distinct[0], partialLists: [], assignments: [] };
  if (!distinct.some((list) => list !== owner)) return { owner, partialLists: [], assignments: [] };
  return { owner, partialLists: distinct.filter((list) => list !== owner), assignments: valid };
}

/**
 * Moves the ranges named by `moved` to `target` (PartialLocalLineStatusTracker.moveToChangelist);
 * the result is recorded for the HEAD version `base` of the ranges.
 */
export function moveRanges(
  ranges: FileRange[],
  owner: string,
  assignments: ChangelistRangeAssignment[],
  moved: RangeKey[],
  target: string,
  base?: string,
): ChangelistRangeAssignment[] {
  const lists = matchRangeKeys(ranges, assignments);
  const movedRanges = matchRangeKeys(ranges, moved);
  return ranges.flatMap((range, index) => {
    const list = movedRanges[index] ? target : lists[index]?.list;
    return list !== undefined && list !== owner ? [assignment(list, range, base)] : [];
  });
}

/**
 * The content committed for a file of which only some changelists are included
 * (PartialChangesUtil / ChangeListChange): HEAD with the ranges of those changelists applied;
 * undefined when every range is included (the whole file is committed) and null when none is.
 * The assignments must be of `headText`'s version (migrateRangeKeys).
 */
export function partialCommitContent(
  headText: string,
  text: string,
  owner: string,
  assignments: ChangelistRangeAssignment[],
  includedLists: ReadonlySet<string>,
): string | undefined | null {
  const ranges = fileRanges(headText, text);
  const lists = rangeLists(ranges, owner, assignments);
  const included = ranges.filter((_, index) => includedLists.has(lists[index]));
  if (included.length === ranges.length) return undefined;
  if (included.length === 0) return null;
  let content = headText;
  for (const range of [...included].sort((a, b) => b.vcsLine1 - a.vcsLine1)) content = stageRange(content, text, range);
  return content;
}

/** The file's tracker state is recorded (every range, with its HEAD lines' end), not only old assignments. */
export function isTrackerState(saved: readonly ChangelistRangeAssignment[]): boolean {
  return saved.some((range) => range.vcsLine2 !== undefined);
}

/** What resolveRangeState found for a file's ranges. */
export interface RangeState {
  /** The changelist of each range (changelist ids). */
  lists: string[];
  /** The file's changelist: another one when every range is in it (the file moves there). */
  owner: string;
  /** The changelists other than `owner` that hold ranges (the file shows in them too). */
  partialLists: string[];
  /** The file's tracker state to record: every range, for the HEAD version `base`. */
  records: ChangelistRangeAssignment[];
  /** An edit joined ranges of different changelists: the joined range went to the active changelist. */
  damaged: boolean;
}

/** A range's HEAD lines [vcsLine1, vcsLine2) as a closed interval: an empty range is the point before line vcsLine1. */
function touches(a: { vcsLine1: number; vcsLine2: number }, b: { vcsLine1: number; vcsLine2: number }): boolean {
  return a.vcsLine1 <= b.vcsLine2 && b.vcsLine1 <= a.vcsLine2;
}

/**
 * The changelists of a file's ranges after an edit, by PartialLocalLineStatusTracker's rules
 * (PartialDocumentTrackerHandler.onRangesChanged / onRangeShifted): each range of now ("after") is
 * made of the ranges of the last resolve ("before") it touches — their HEAD lines meet or are
 * next to each other (closed intervals, `R.v1 <= E.v2 && E.v1 <= R.v2`; an empty range is a point),
 * as an edit touches the blocks whose document lines meet or border it (DocumentTracker
 * RangeChangeHandler.sortRanges):
 *  - none: the active changelist when the file has a tracker state (a new change); the file's own
 *    changelist when it has none yet (IntelliJ puts the blocks into the file's changelist when it
 *    sets up the base revision);
 *  - all of one changelist: that one (also a range that only moved or kept its HEAD lines);
 *  - of several: the active changelist, and `damaged` (notifyInactiveRangesDamaged).
 * A range of before that still is a range of now with the same HEAD lines at the same place (or
 * at another place of the same edit, FileRange.slides) is that range, whatever the diff did around
 * it. `saved` must be of the HEAD version `base` (migrateRangeKeys). Data saved before the tracker
 * state existed (only the ranges of other changelists, `vcsLine2` absent) is matched by identity
 * (matchRangeKeys), the other ranges being the file's own; the state is recorded from then on.
 *
 * IntelliJ decides at each edit; this decides when the file is resolved (every refresh, and the
 * view refreshes a file shortly after its document changes): edits made between two resolves are
 * taken as one (two edits that joined ranges of one changelist with a new change in between, for
 * instance, keep that changelist where IntelliJ would ask the active one).
 */
export function resolveRangeState(
  ranges: FileRange[],
  owner: string,
  saved: ChangelistRangeAssignment[],
  options: { knownLists: ReadonlySet<string>; active: string; base?: string; regions?: readonly HeadChangeRegion[] },
): RangeState {
  const { knownLists, active, base, regions = [] } = options;
  const listOf = (list: string) => (list === FILE_OWNER ? owner : knownLists.has(list) ? list : active);
  let lists: string[];
  let damaged = false;
  if (!isTrackerState(saved) && regions.length === 0) {
    // Data of before: the ranges of other changelists by identity, every other one the file's.
    const matched = matchRangeKeys(ranges, saved.filter((range) => knownLists.has(range.list) && range.list !== owner));
    lists = matched.map((key) => key?.list ?? owner);
  } else {
    // The ranges of before, by their HEAD lines in `base`. One that still is a range of now
    // (identity: its HEAD lines at its place, matchRangeKeys) is that range's HEAD lines.
    const before: Array<{ vcsLine1: number; vcsLine2: number; list: string }> = [];
    const identified = matchRangeKeys(ranges, saved);
    identified.forEach((key, index) => {
      if (key) before.push({ vcsLine1: ranges[index].vcsLine1, vcsLine2: ranges[index].vcsLine2, list: listOf(key.list) });
    });
    for (const range of saved) {
      if (identified.includes(range) || range.vcsLine1 === undefined || range.base !== base) continue;
      const count = range.vcs === "" ? 0 : range.vcs.split("\n").length;
      for (const place of [{ vcsLine1: range.vcsLine1 }, ...((range as RangeKey).candidates ?? [])]) {
        before.push({ vcsLine1: place.vcsLine1, vcsLine2: place.vcsLine1 + count, list: listOf(range.list) });
      }
    }
    // The places a HEAD change went through ranges of before (splitHeadChange): what is there now
    // is made of those ranges — their changelist on consensus; of several: the active one, and
    // the user is told (onRangesChanged when the base revision is set, notifyInactiveRangesDamaged).
    for (const region of regions) {
      const regionLists = [...new Set(region.lists.map(listOf))];
      if (regionLists.length > 1) damaged = true;
      for (const list of regionLists) before.push({ vcsLine1: region.vcsLine1, vcsLine2: region.vcsLine2, list });
    }
    lists = ranges.map((range) => {
      const touched = [...new Set(before.filter((old) => touches(range, old)).map((old) => old.list))];
      if (touched.length === 0) return active;
      if (touched.length === 1) return touched[0];
      damaged = true;
      return active;
    });
  }
  const distinct = [...new Set(lists)];
  // Every range in one other changelist: the file is that changelist's (ChangeListWorker).
  const newOwner = distinct.length === 1 && distinct[0] !== owner ? distinct[0] : owner;
  const records = ranges.map((range, index) => ({
    list: lists[index] === newOwner ? FILE_OWNER : lists[index],
    vcs: range.vcs,
    current: range.current,
    vcsLine1: range.vcsLine1,
    vcsLine2: range.vcsLine2,
    occurrence: range.occurrence,
    ...(base !== undefined ? { base } : {}),
  }));
  return { lists, owner: newOwner, partialLists: distinct.filter((list) => list !== newOwner), records, damaged };
}

/**
 * PartialLocalLineStatusTracker.moveToChangelist: the ranges flagged in `moved` go to `target`;
 * the others keep `lists` (resolveRangeState's). Returns the state to record.
 */
export function moveRangesInState(
  ranges: FileRange[],
  owner: string,
  lists: readonly string[],
  moved: RangeKey[],
  target: string,
  base?: string,
): RangeState {
  const flags = matchRangeKeys(ranges, moved);
  const next = lists.map((list, index) => (flags[index] ? target : list));
  // The new lists, recorded as a tracker state (every range touches only itself).
  return resolveRangeState(ranges, owner, ranges.map((range, index) => ({
    list: next[index] === owner ? FILE_OWNER : next[index],
    vcs: range.vcs,
    current: range.current,
    vcsLine1: range.vcsLine1,
    vcsLine2: range.vcsLine2,
    occurrence: range.occurrence,
    ...(base !== undefined ? { base } : {}),
  })), { knownLists: new Set([...next, owner]), active: owner, base });
}

/**
 * The content committed for a file of which only some changelists are included: HEAD with the
 * ranges whose changelist (`lists`, resolveRangeState's) is included; undefined when every range
 * is included and null when none is.
 */
export function partialCommitContentOf(
  headText: string,
  text: string,
  ranges: FileRange[],
  lists: readonly string[],
  includedLists: ReadonlySet<string>,
): string | undefined | null {
  const included = ranges.filter((_, index) => includedLists.has(lists[index]));
  if (included.length === ranges.length) return undefined;
  if (included.length === 0) return null;
  let content = headText;
  for (const range of [...included].sort((a, b) => b.vcsLine1 - a.vcsLine1)) content = stageRange(content, text, range);
  return content;
}

/**
 * A place of the new HEAD version that a HEAD change made out of ranges of the tracker state:
 * its HEAD lines [vcsLine1, vcsLine2) and the changelists (record lists) of those ranges.
 */
export interface HeadChangeRegion {
  vcsLine1: number;
  vcsLine2: number;
  lists: string[];
}

/**
 * The tracker state's ranges when HEAD's version of the file changed (a commit from the terminal,
 * pull, amend, a partial commit): LineStatusTrackerBase.setBaseRevisionContent replaces the VCS
 * document (updateDocument(Side.LEFT)) and DocumentTracker.rangesChanged(Side.LEFT) merges the
 * old HEAD → new HEAD changes with the blocks (BulkRangeChangeHandler): blocks and changes whose
 * HEAD lines meet or border each other (closed intervals, transitively) form a group; a group
 * without a change is a block that only moves (onRangeShifted: `untouched`, migrated by
 * migrateRangeKeys); a group with one becomes one block of the new HEAD (`regions`) whose
 * changelist onRangesChanged decides from the group's blocks — none: a new change (the active
 * changelist), one changelist: that one, several: the active one, notified — and which the
 * refresh splits into the ranges inside it, all of that changelist (onRangeRefreshed).
 */
export function splitHeadChange<K extends ChangelistRangeAssignment>(
  records: readonly K[],
  oldText: string,
  newText: string,
): { untouched: K[]; regions: HeadChangeRegion[] } {
  const blocks = records
    .filter((record) => record.vcsLine1 !== undefined && record.vcsLine2 !== undefined)
    .sort((a, b) => a.vcsLine1! - b.vcsLine1!);
  const changes = compareLineStatus(oldText, newText);
  const untouched: K[] = records.filter((record) => record.vcsLine1 === undefined || record.vcsLine2 === undefined);
  const regions: HeadChangeRegion[] = [];
  let dirtyStart = -1;
  let dirtyEnd = -1;
  let dirtyBlocks: K[] = [];
  let modified = false;
  let changeShift = 0;
  let dirtyChangeShift = 0;
  const markDirty = (start: number, end: number) => {
    if (dirtyEnd === -1) {
      dirtyStart = start;
      dirtyEnd = end;
    } else {
      dirtyEnd = Math.max(dirtyEnd, end);
    }
  };
  const flush = (nextLine: number) => {
    if (dirtyEnd === -1 || dirtyEnd >= nextLine) return;
    if (modified) {
      regions.push({
        vcsLine1: dirtyStart + changeShift,
        vcsLine2: dirtyEnd + changeShift + dirtyChangeShift,
        lists: [...new Set(dirtyBlocks.map((block) => block.list))],
      });
    } else {
      untouched.push(...dirtyBlocks);
    }
    dirtyStart = -1;
    dirtyEnd = -1;
    dirtyBlocks = [];
    modified = false;
    changeShift += dirtyChangeShift;
    dirtyChangeShift = 0;
  };
  let blockAt = 0;
  let changeAt = 0;
  while (blockAt < blocks.length || changeAt < changes.length) {
    const block = blocks[blockAt];
    const change = changes[changeAt];
    if (block && (!change || block.vcsLine1! <= change.vcsLine1)) {
      flush(block.vcsLine1!);
      markDirty(block.vcsLine1!, block.vcsLine2!);
      dirtyBlocks.push(block);
      blockAt++;
    } else {
      flush(change.vcsLine1);
      dirtyChangeShift += (change.line2 - change.line1) - (change.vcsLine2 - change.vcsLine1);
      markDirty(change.vcsLine1, change.vcsLine2);
      modified = true;
      changeAt++;
    }
  }
  flush(Number.POSITIVE_INFINITY);
  return { untouched, regions };
}

/**
 * The file's saved state brought to HEAD's version `head`: a tracker state saved for another HEAD
 * version is split by the HEAD change (splitHeadChange: the ranges it went through become regions,
 * the others are migrated by migrateRangeKeys); data saved before tracker states existed, and a
 * state whose old HEAD version cannot be read any more, are migrated as before.
 */
export async function migrateTrackerStateFromGit(
  service: GitReader,
  saved: readonly ChangelistRangeAssignment[],
  head: HeadVersion,
  decoder: BlobDecoder | undefined,
): Promise<{ records: ChangelistRangeAssignment[]; regions: HeadChangeRegion[] }> {
  if (!isTrackerState(saved)) return { records: await migrateRangeKeysFromGit(service, saved, head, decoder), regions: [] };
  const regions: HeadChangeRegion[] = [];
  const kept: ChangelistRangeAssignment[] = [];
  const byBase = new Map<string, ChangelistRangeAssignment[]>();
  for (const record of saved) {
    if (record.base === undefined || record.base === head.base || record.vcsLine2 === undefined) kept.push(record);
    else byBase.set(record.base, [...(byBase.get(record.base) ?? []), record]);
  }
  for (const [base, records] of byBase) {
    const oldText = base === NO_HEAD_BASE
      ? ""
      : /^[0-9a-f]{7,}$/.test(base) ? await readOldBlob(service, base, decoder) : undefined;
    if (oldText === undefined) {
      kept.push(...records);
      continue;
    }
    const split = splitHeadChange(records, oldText, head.text);
    regions.push(...split.regions);
    kept.push(...migrateRangeKeys(split.untouched, head, new Map([[base, oldText]])));
  }
  return { records: kept, regions };
}

/** Runs a Git command in the file's repository (GitService.git; gitBuffer for the bytes of a blob). */
export interface GitReader {
  git(args: string[]): Promise<string>;
  gitBuffer?(args: string[]): Promise<Buffer>;
}

/** A blob's text: decoded as the file is (`decoder`, from its bytes), else Git's output as UTF-8. */
async function blobText(service: GitReader, id: string, decoder: BlobDecoder | undefined, what: string): Promise<BlobText> {
  if (!decoder || !service.gitBuffer) return { text: await service.git(["cat-file", "blob", id]) };
  return decoder(await service.gitBuffer(["cat-file", "blob", id]), what);
}

/**
 * HEAD's version of a file: the blob id of `HEAD:<path>` and that blob's text (read by its id,
 * so the two agree even when HEAD moves in between); NO_HEAD_BASE and "" when the file is not in
 * HEAD (or there is no HEAD yet).
 */
export async function readHeadVersion(service: GitReader, filePath: string, revision = "HEAD", decoder?: BlobDecoder): Promise<HeadVersion> {
  let id: string;
  try {
    id = (await service.git(["rev-parse", "--verify", "--quiet", `${revision}:${filePath}`])).trim();
  } catch (error) {
    // Not in the revision: `--verify --quiet` exits 1 and says nothing. Any other failure is not
    // an empty file: it is passed on (the file is not resolved with a wrong base).
    if (gitFoundNothing(error)) return { base: NO_HEAD_BASE, text: "" };
    throw error;
  }
  if (!/^[0-9a-f]{7,}$/.test(id)) return { base: NO_HEAD_BASE, text: "" };
  return { base: id, ...(await blobText(service, id, decoder, `HEAD's version of ${filePath}`)) };
}

/** `git rev-parse --verify --quiet` found no such object: it exited 1 without a message. */
export function gitFoundNothing(error: unknown): boolean {
  const failure = error as { code?: unknown; stderr?: unknown } | undefined;
  return failure?.code === 1 && !String(failure?.stderr ?? "").trim();
}

/**
 * The old HEAD version of saved ranges, by its blob id: undefined when Git says the object is not
 * there any more (pruned after an amend or a reset: the keys fall back to their content); a
 * failure to run Git at all (no exit status) is passed on.
 */
async function readOldBlob(service: GitReader, base: string, decoder: BlobDecoder | undefined): Promise<string | undefined> {
  try {
    return (await blobText(service, base, decoder, "An earlier HEAD version")).text;
  } catch (error) {
    if (typeof (error as { code?: unknown } | undefined)?.code === "number") return undefined;
    throw error;
  }
}

/**
 * migrateRangeKeys with the old HEAD texts read from Git (`git cat-file blob <base>`; a blob
 * that is gone — pruned after an amend or a reset — leaves its keys to the fallback). `decoder`:
 * the file's, the one HEAD's version was read with — required, so that no caller reads an old
 * version as UTF-8 while the new one has the file's encoding (undefined only for a reader without
 * gitBuffer, whose versions are all Git's UTF-8 output).
 */
export async function migrateRangeKeysFromGit<K extends RangeKey>(service: GitReader, keys: readonly K[], head: HeadVersion, decoder: BlobDecoder | undefined): Promise<K[]> {
  const oldTexts = new Map<string, string | undefined>();
  for (const key of keys) {
    if (key.base === undefined || key.base === head.base || oldTexts.has(key.base)) continue;
    oldTexts.set(key.base, key.base === NO_HEAD_BASE
      ? ""
      : /^[0-9a-f]{7,}$/.test(key.base) ? await readOldBlob(service, key.base, decoder) : undefined);
  }
  return migrateRangeKeys(keys, head, oldTexts);
}
