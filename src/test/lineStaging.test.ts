import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { GitService } from "../git/GitService";
import { verbatimPatch } from "../git/contentFidelity";

// Stage / Unstage Lines of the partial staging view, checked against what real
// Git writes to the index and the working tree.

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8", input });
}

let testRoot: string;
let repo: string;
let service: GitService;

beforeEach(() => {
  testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-lines-")));
  repo = path.join(testRoot, "repo");
  fs.mkdirSync(repo);
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.name", "Test User"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  service = new GitService(repo);
});

afterEach(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

const file = (content: string) => fs.writeFileSync(path.join(repo, "f.txt"), content);
const index = () => git(repo, ["cat-file", "blob", ":f.txt"]);
const worktree = () => fs.readFileSync(path.join(repo, "f.txt"), "utf-8");
const lines = (...items: string[]) => items.map((item) => `${item}\n`).join("");

/** HEAD, then the index, then the working tree. */
function setup(head: string, staged: string, local: string): void {
  file(head);
  git(repo, ["add", "f.txt"]);
  git(repo, ["commit", "-q", "-m", "base"]);
  file(staged);
  git(repo, ["add", "f.txt"]);
  file(local);
}

// IntelliJ RangeExclusionState.Partial (DocumentTracker.partiallyApplyBlocks): the included
// deletions leave the base in place, the included additions follow the change's base lines.
describe("Stage Lines inside one change", () => {
  it("puts the selected additions after the change's kept base lines (the audit case: -25 -26 +25' +26')", async () => {
    setup(lines("24", "25", "26", "27"), lines("24", "25", "26", "27"), lines("24", "25'", "26'", "27"));
    await service.stageLines("f.txt", ["0:del:2", "0:add:2"], false);
    expect(index()).toBe(lines("24", "26", "25'", "27"));
    expect(worktree()).toBe(lines("24", "25'", "26'", "27"));
  });

  it("stages the second pair of a change without moving the first", async () => {
    setup(lines("24", "25", "26", "27"), lines("24", "25", "26", "27"), lines("24", "25'", "26'", "27"));
    await service.stageLines("f.txt", ["0:del:3", "0:add:3"], false);
    expect(index()).toBe(lines("24", "25", "26'", "27"));
  });

  it("interleaved selections: kept base lines first, then the selected additions", async () => {
    setup(lines("x", "a", "b", "c", "y"), lines("x", "a", "b", "c", "y"), lines("x", "A", "B", "C", "y"));
    await service.stageLines("f.txt", ["0:del:2", "0:add:2", "0:del:4", "0:add:4"], false);
    expect(index()).toBe(lines("x", "b", "A", "C", "y"));
  });

  it("puts a selected addition after all kept deletions", async () => {
    setup(lines("x", "a", "b", "y"), lines("x", "a", "b", "y"), lines("x", "A", "B", "y"));
    await service.stageLines("f.txt", ["0:add:2"], false);
    expect(index()).toBe(lines("x", "a", "b", "A", "y"));
  });

  it("handles changes with more additions than deletions", async () => {
    setup(lines("x", "a", "y"), lines("x", "a", "y"), lines("x", "P", "Q", "R", "y"));
    await service.stageLines("f.txt", ["0:del:2", "0:add:3"], false);
    expect(index()).toBe(lines("x", "Q", "y"));
  });

  it("handles changes with more deletions than additions", async () => {
    setup(lines("x", "a", "b", "c", "y"), lines("x", "a", "b", "c", "y"), lines("x", "P", "y"));
    await service.stageLines("f.txt", ["0:del:3", "0:del:4"], false);
    expect(index()).toBe(lines("x", "a", "y"));
  });

  it("selects across several changes and hunks", async () => {
    const base = Array.from({ length: 20 }, (_, i) => `l${i + 1}`);
    const local = base.map((line, i) => (i === 1 || i === 3 || i === 17 ? `${line}'` : line));
    setup(lines(...base), lines(...base), lines(...local));
    // Hunk 0 holds the changes of lines 2 and 4, hunk 1 the change of line 18.
    await service.stageLines("f.txt", ["0:del:2", "0:add:2", "1:del:18", "1:add:18"], false);
    expect(index()).toBe(lines(...base.map((line, i) => (i === 1 || i === 17 ? `${line}'` : line))));
  });

  it("Revert of the rest writes the staged lines back", async () => {
    setup(lines("24", "25", "26", "27"), lines("24", "25", "26", "27"), lines("24", "25'", "26'", "27"));
    await service.stageLines("f.txt", ["0:del:2", "0:add:2"], false);
    // Staged ↔ Local "Revert" of the remaining hunk.
    await service.revertHunk(verbatimPatch(Buffer.from(await service.getWorkingDiff("f.txt", false))));
    expect(worktree()).toBe(lines("24", "26", "25'", "27"));
    expect(index()).toBe(worktree());
  });
});

// Unstaging applies Partial to the staged side: the selected deletions come back before the
// change's lines, the selected additions leave.
describe("Unstage Lines inside one change", () => {
  it("restores the selected deletions before the kept additions", async () => {
    setup(lines("24", "25", "26", "27"), lines("24", "25'", "26'", "27"), lines("24", "25'", "26'", "27"));
    await service.stageLines("f.txt", ["0:del:3", "0:add:3"], true);
    expect(index()).toBe(lines("24", "26", "25'", "27"));
    expect(worktree()).toBe(lines("24", "25'", "26'", "27"));
  });

  it("interleaved selections: restored deletions first, then the kept additions", async () => {
    setup(lines("x", "a", "b", "c", "y"), lines("x", "A", "B", "C", "y"), lines("x", "A", "B", "C", "y"));
    await service.stageLines("f.txt", ["0:del:2", "0:add:2", "0:del:4", "0:add:4"], true);
    expect(index()).toBe(lines("x", "a", "c", "B", "y"));
  });

  it("restores a deletion before all kept additions", async () => {
    setup(lines("x", "a", "b", "y"), lines("x", "A", "B", "y"), lines("x", "A", "B", "y"));
    await service.stageLines("f.txt", ["0:del:3"], true);
    expect(index()).toBe(lines("x", "b", "A", "B", "y"));
  });

  it("unstages a whole replacement of a last line without a newline exactly", async () => {
    setup("old", "new", "new");
    await service.stageLines("f.txt", ["0:del:1", "0:add:1"], true);
    expect(index()).toBe("old");
    expect(git(repo, ["diff", "--cached", "--", "f.txt"])).toBe("");
  });
});

describe("last lines without a newline", () => {
  it("stages an addition after a kept last line", async () => {
    setup("a\nb", "a\nb", "a\nB\nc");
    await service.stageLines("f.txt", ["0:add:3"], false);
    expect(index()).toBe("a\nb\nc");
  });

  it("stages a replacement of the last line before kept additions", async () => {
    setup("a\nb", "a\nb", "a\nB\nc");
    await service.stageLines("f.txt", ["0:del:2", "0:add:2"], false);
    expect(index()).toBe("a\nB\n");
  });

  it("unstages a deletion of a last line before kept lines", async () => {
    setup("a\nb", "a\nc\nd\n", "a\nc\nd\n");
    await service.stageLines("f.txt", ["0:del:2"], true);
    expect(index()).toBe("a\nb\nc\nd\n");
  });
});

/** Deterministic PRNG (mulberry32). */
function random(seed: number): () => number {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Change = { deleted: Array<{ text: string; ref: string }>; added: Array<{ text: string; ref: string }> };

/** The changes of a single-file diff, each a run of "-" and "+" lines. */
function parseChanges(diff: string): Array<{ context: string } | Change> {
  const out: Array<{ context: string } | Change> = [];
  let hunk = -1;
  let oldLine = 0;
  let newLine = 0;
  let change: Change | null = null;
  for (const line of diff.split("\n")) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header) {
      hunk++;
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      change = null;
      continue;
    }
    if (hunk < 0 || line.startsWith("\\")) continue;
    if (line.startsWith("-") || line.startsWith("+")) {
      if (!change) out.push((change = { deleted: [], added: [] }));
      if (line.startsWith("-")) change.deleted.push({ text: line.slice(1), ref: `${hunk}:del:${oldLine++}` });
      else change.added.push({ text: line.slice(1), ref: `${hunk}:add:${newLine++}` });
    } else if (line.startsWith(" ")) {
      change = null;
      out.push({ context: line.slice(1) });
      oldLine++;
      newLine++;
    }
  }
  return out;
}

describe("random partial selections (Git result equals RangeExclusionState.Partial)", () => {
  const words = ["a", "b", "c", "d", "e", "f"];
  const randomLines = (next: () => number, count: number) =>
    Array.from({ length: count }, () => words[Math.floor(next() * words.length)]);
  type Line = { text: string; noEol: boolean };
  const text = (items: Line[]) =>
    items.map((line, i) => line.text + (i === items.length - 1 && line.noEol ? "" : "\n")).join("");

  it.each(Array.from({ length: 40 }, (_, seed) => ({ seed, reverse: seed % 2 === 1 })))(
    "seed $seed (reverse: $reverse)",
    async ({ seed, reverse }) => {
      const next = random(seed + 1);
      const before = randomLines(next, 3 + Math.floor(next() * 8));
      const after = before.flatMap((line) => {
        const roll = next();
        if (roll < 0.2) return [];
        if (roll < 0.4) return [line.toUpperCase()];
        if (roll < 0.5) return [line, words[Math.floor(next() * words.length)].toUpperCase()];
        return [line];
      });
      // Every fourth file lacks the newline after its last line.
      const head = lines(...before).replace(/\n$/, seed % 4 < 2 ? "" : "\n");
      const target = lines(...after).replace(/\n$/, seed % 8 < 4 ? "" : "\n");
      if (reverse) setup(head, target, target);
      else setup(head, head, target);
      const diff = await service.getWorkingDiff("f.txt", reverse);
      if (!diff.trim()) return;

      // The source side as lines, then the expected result rebuilt from the
      // diff with the RangeExclusionState.Partial rule.
      const sourceText = index();
      const source: Line[] = sourceText.split("\n").map((line) => ({ text: line, noEol: false }));
      if (sourceText.endsWith("\n")) source.pop();
      else source[source.length - 1].noEol = true;
      const result: Line[] = [];
      const refs: string[] = [];
      type Item = { text: string; ref: string; noEol: boolean; selected: boolean };
      let deleted: Item[] = [];
      let added: Item[] = [];
      let last: Item | null = null;
      const flush = () => {
        // RangeExclusionState.Partial: the kept base lines, then the included additions
        // (unstaging: the restored deletions, then the kept additions).
        if (!reverse) result.push(...deleted.filter((del) => !del.selected), ...added.filter((add) => add.selected));
        else result.push(...deleted.filter((del) => del.selected), ...added.filter((add) => !add.selected));
        deleted = [];
        added = [];
      };
      let hunk = -1;
      let oldLine = 0;
      let newLine = 0;
      let sourceLine = 1;
      for (const line of diff.split("\n")) {
        const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
        if (header) {
          flush();
          hunk++;
          oldLine = Number(header[1]);
          newLine = Number(header[2]);
          const start = Math.max(1, reverse ? newLine : oldLine);
          while (sourceLine < start) result.push(source[sourceLine++ - 1]);
          continue;
        }
        if (hunk < 0) continue;
        if (line.startsWith("\\")) {
          if (last) last.noEol = true;
          continue;
        }
        if (line.startsWith("-") || line.startsWith("+")) {
          const del = line.startsWith("-");
          const item: Item = {
            text: line.slice(1),
            ref: del ? `${hunk}:del:${oldLine++}` : `${hunk}:add:${newLine++}`,
            noEol: false,
            selected: next() < 0.5,
          };
          if (item.selected) refs.push(item.ref);
          (del ? deleted : added).push(item);
          if (del !== reverse) sourceLine++;
          last = item;
        } else if (line.startsWith(" ")) {
          flush();
          last = { text: line.slice(1), ref: "", noEol: false, selected: false };
          result.push(last);
          oldLine++;
          newLine++;
          sourceLine++;
        }
      }
      flush();
      while (sourceLine <= source.length) result.push(source[sourceLine++ - 1]);
      if (refs.length === 0) return;

      await service.stageLines("f.txt", refs, reverse);
      expect(index()).toBe(text(result));
      expect(worktree()).toBe(target);
    },
  );

  it("selecting every line stages exactly the working tree", async () => {
    setup(lines("a", "b", "c", "d"), lines("a", "b", "c", "d"), lines("B", "a", "C", "D", "e"));
    const diff = await service.getWorkingDiff("f.txt", false);
    const refs = parseChanges(diff).flatMap((item) => ("context" in item ? [] : [...item.deleted, ...item.added].map((line) => line.ref)));
    await service.stageLines("f.txt", refs, false);
    expect(index()).toBe(worktree());
  });
});
