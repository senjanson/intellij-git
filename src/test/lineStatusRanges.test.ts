import { describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";

vi.mock("vscode", () => ({}));

import {
  applyLineModification,
  buildFilePatch,
  compareLineStatus,
  compareStaged,
  isSelectedByLine,
  rangeFragments,
  rangeFromQuickDiffChange,
  rollbackModification,
  stageRange,
  stagedBlocksOfRange,
  unstageBlocks,
  vcsContent,
} from "../git/lineStatusRanges";
import { fileStatusOf } from "../providers/FileStatusDecorations";
import { operationWidgetActions } from "../providers/GitOperationWidget";

const apply = (text: string, modification: ReturnType<typeof rollbackModification>) =>
  modification ? text.slice(0, modification.start) + modification.newText + text.slice(modification.end) : text;

describe("line status ranges (LineStatusTracker)", () => {
  it("reads VS Code's quick diff changes: an empty side names the line before it", () => {
    // Lines 13–15 inserted after original line 12.
    expect(rangeFromQuickDiffChange({ originalStartLineNumber: 12, originalEndLineNumber: 0, modifiedStartLineNumber: 13, modifiedEndLineNumber: 15 }))
      .toEqual({ line1: 12, line2: 15, vcsLine1: 12, vcsLine2: 12 });
    // Original lines 21–23 deleted after line 23.
    expect(rangeFromQuickDiffChange({ originalStartLineNumber: 21, originalEndLineNumber: 23, modifiedStartLineNumber: 23, modifiedEndLineNumber: 0 }))
      .toEqual({ line1: 23, line2: 23, vcsLine1: 20, vcsLine2: 23 });
    expect(rangeFromQuickDiffChange({ originalStartLineNumber: 6, originalEndLineNumber: 6, modifiedStartLineNumber: 6, modifiedEndLineNumber: 6 }))
      .toEqual({ line1: 5, line2: 6, vcsLine1: 5, vcsLine2: 6 });
  });

  it("applies DiffUtil.applyModification: insert, delete (with the terminator) and replace", () => {
    expect(applyLineModification("a\nb\nc\n", 1, 1, ["x", "y"])).toBe("a\nx\ny\nb\nc\n");
    expect(applyLineModification("a\nb", 2, 2, ["c"])).toBe("a\nb\nc");
    expect(applyLineModification("a\nb\nc\n", 1, 2, [])).toBe("a\nc\n");
    expect(applyLineModification("a\nb", 1, 2, [])).toBe("a");
    expect(applyLineModification("a\nb\n", 0, 1, [])).toBe("b\n");
    expect(applyLineModification("a\r\nb\r\nc\r\n", 1, 2, ["B1", "B2"])).toBe("a\r\nB1\r\nB2\r\nc\r\n");
  });

  it("rolls back, stages and copies one range of the document against the index", () => {
    const index = "one\ntwo\nthree\nfour\n";
    const local = "one\nTWO\nthree\nnew\nfour\n";
    const ranges = compareLineStatus(index, local);
    expect(ranges).toEqual([
      { vcsLine1: 1, vcsLine2: 2, line1: 1, line2: 2 },
      { vcsLine1: 3, vcsLine2: 3, line1: 3, line2: 4 },
    ]);
    expect(apply(local, rollbackModification(local, index, ranges[1]))).toBe("one\nTWO\nthree\nfour\n");
    expect(stageRange(index, local, ranges[0])).toBe("one\nTWO\nthree\nfour\n");
    expect(vcsContent(index, ranges[0])).toBe("two\n");
    expect(vcsContent(index, ranges[1])).toBeUndefined();
    expect(rangeFragments(index, local, ranges[0])).toEqual({ vcs: "one\ntwo\nthree", current: "one\nTWO\nthree" });
  });

  it("selects ranges by lines like DiffUtil.isSelectedByLine", () => {
    expect(isSelectedByLine(new Set([3]), 3, 3)).toBe(true);
    expect(isSelectedByLine(new Set([4]), 3, 3)).toBe(false);
    expect(isSelectedByLine(new Set([2]), 1, 3)).toBe(true);
    expect(isSelectedByLine(new Set([3]), 1, 3)).toBe(false);
  });

  it("unstages the staged blocks merged with the range (BlockMerger: overlapping or touching)", () => {
    const head = "a\nb\nc\nd\ne\nf\ng\n";
    const index = "a\nB\nc\nd\ne\nF\ng\n";
    const staged = compareStaged(head, index);
    expect(staged).toHaveLength(2);
    // An unstaged change on line "c" (index line 2) touches the staged "B" block only.
    const unstaged = [{ vcsLine1: 2, vcsLine2: 3, line1: 2, line2: 3 }];
    const blocks = stagedBlocksOfRange(staged, unstaged, 0);
    expect(blocks).toEqual([staged[0]]);
    expect(unstageBlocks(head, index, blocks)).toBe("a\nb\nc\nd\ne\nF\ng\n");
    // A range away from both has nothing to unstage.
    expect(stagedBlocksOfRange(staged, [{ vcsLine1: 4, vcsLine2: 4, line1: 4, line2: 5 }], 0)).toEqual([]);
  });
});

describe("index patches applied by real Git", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const repo = (content: string, name = "file.txt") => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "line-status-"));
    git(dir, "init", "-q");
    git(dir, "config", "core.autocrlf", "false");
    fs.writeFileSync(path.join(dir, name), content);
    git(dir, "add", name);
    return dir;
  };
  const cases: Array<[string, string, string]> = [
    ["middle line", "1\n2\n3\n4\n5\n6\n7\n8\n", "1\n2\n3\nFOUR\n5\n6\n7\n8\n"],
    ["insert at start", "1\n2\n", "0\n1\n2\n"],
    ["append without final newline", "1\n2", "1\n2\n3"],
    ["add final newline", "1\n2", "1\n2\n"],
    ["remove everything", "1\n2\n", ""],
    ["CRLF lines", "a\r\nb\r\nc\r\n", "a\r\nB\r\nc\r\n"],
  ];
  it.each(cases)("git apply --cached turns the index into the new text: %s", (_name, before, after) => {
    const name = "a file.txt";
    const dir = repo(before, name);
    try {
      const patch = buildFilePatch(name, before, after)!;
      fs.writeFileSync(path.join(dir, ".git", "p.patch"), patch);
      git(dir, "apply", "--cached", ".git/p.patch");
      expect(git(dir, "show", `:${name}`)).toBe(after);
      // Reverse application restores it (Unstage uses unstageHunk = --cached --reverse).
      git(dir, "apply", "--cached", "--reverse", ".git/p.patch");
      expect(git(dir, "show", `:${name}`)).toBe(before);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("equal texts give no patch", () => {
    expect(buildFilePatch("f", "a\n", "a\n")).toBeUndefined();
  });
});

describe("file status colors and the merge/rebase widget", () => {
  it("uses the index status first, then the work tree (LightFileStatus.StatusRecord.getFileStatus)", () => {
    expect(fileStatusOf({ path: "a", status: "added", staged: true }, { path: "a", status: "modified", staged: false })).toBe("added");
    expect(fileStatusOf(undefined, { path: "a", status: "untracked", staged: false })).toBe("unknown");
    expect(fileStatusOf({ path: "a", status: "renamed", staged: true })).toBe("modified");
    expect(fileStatusOf(undefined, { path: "a", status: "conflicted", staged: false })).toBe("mergedWithConflicts");
    expect(fileStatusOf()).toBeUndefined();
  });

  it("offers Resolve Conflicts… while conflicts remain, else the operation's continue action", () => {
    expect(operationWidgetActions("none", false)).toEqual({});
    expect(operationWidgetActions("merge", true).resolve?.command).toBe("intellijGit.resolveConflicts");
    expect(operationWidgetActions("merge", false).resolve?.text).toBe("Commit merge");
    expect(operationWidgetActions("rebase", true).resolve?.text).toBe("Continue Rebase");
    expect(operationWidgetActions("cherry-pick", false).resolve?.text).toBe("Continue Cherry-Pick");
    expect(operationWidgetActions("revert", false).resolve).toBeUndefined();
    expect(operationWidgetActions("revert", false).abort?.command).toBe("intellijGit.revertAbort");
  });
});
