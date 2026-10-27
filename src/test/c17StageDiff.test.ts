import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { vi } from "vitest";

vi.mock("vscode", () => ({}));

import { GitService } from "../git/GitService";
import { verbatimPatch } from "../git/contentFidelity";
import { applySelectedChanges, buildFilePatch, compareLineStatus, minimalModification, stageRange } from "../git/lineStatusRanges";

/**
 * Staging from the editor marker popup and the staging diffs, against IntelliJ IDEA 2025.3.4 doing
 * the same in the same repository (scratchpad t/mk16.sh; jobs c17/ij/l1–l4.groovy): the
 * `git diff --cached` after each step must be byte for byte IntelliJ's.
 *   D1 marker popup "Stage" on a.txt's second change (GitStageLineStatusTracker.stageChanges)
 *   D2 Staged ↔ Local of lines.txt, caret on "B", editor menu "Stage" (ReplaceSelectedChangesAction)
 *   D3 Staged ↔ Local of a.txt, lines 2–6 selected, "Stage"
 *   D4 HEAD ↔ Staged of a.txt, caret on staged line 6, "Unstage"
 *   D5 HEAD | Staged | Local of a.txt, caret on local line 10, "Stage"
 */
const IJ: Record<string, string> = {
  "D1": "diff --git a/a.txt b/a.txt\nindex 624b469..722955a 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -3,7 +3,7 @@ line 2\n line 3\n line 4\n line 5\n-line 6\n+line 6 changed\n line 7\n line 8\n line 9\ndiff --git a/src/new.ts b/src/new.ts\nnew file mode 100644\nindex 0000000..a68bff8\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1 @@\n+export const z = 3;\n",
  "D2": "diff --git a/a.txt b/a.txt\nindex 624b469..722955a 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -3,7 +3,7 @@ line 2\n line 3\n line 4\n line 5\n-line 6\n+line 6 changed\n line 7\n line 8\n line 9\ndiff --git a/lines.txt b/lines.txt\nindex 3f9577a..1280a46 100644\n--- a/lines.txt\n+++ b/lines.txt\n@@ -1,5 +1,5 @@\n x\n-a\n-b\n-c\n+A\n+B\n+C\n y\ndiff --git a/src/new.ts b/src/new.ts\nnew file mode 100644\nindex 0000000..a68bff8\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1 @@\n+export const z = 3;\n",
  "D3": "diff --git a/a.txt b/a.txt\nindex 624b469..a172965 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1,9 +1,9 @@\n line 1\n-line 2\n+line 2 changed\n line 3\n line 4\n line 5\n-line 6\n+line 6 changed\n line 7\n line 8\n line 9\n",
  "D4": "diff --git a/a.txt b/a.txt\nindex 624b469..038c38a 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1,5 +1,5 @@\n line 1\n-line 2\n+line 2 changed\n line 3\n line 4\n line 5\n",
  "D5": "diff --git a/a.txt b/a.txt\nindex 624b469..4ae6e61 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1,5 +1,5 @@\n line 1\n-line 2\n+line 2 changed\n line 3\n line 4\n line 5\n@@ -7,6 +7,6 @@ line 6\n line 7\n line 8\n line 9\n-line 10\n+line 10 changed\n line 11\n line 12\n"
};

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" });
}

let root: string;
let repo: string;
let service: GitService;
const read = (file: string) => fs.readFileSync(path.join(repo, file), "utf-8");
const index = (file: string) => git(repo, ["cat-file", "blob", `:${file}`]);
const head = (file: string) => git(repo, ["cat-file", "blob", `HEAD:${file}`]);
const writeIndex = async (file: string, before: string, after: string) => {
  const patch = buildFilePatch(file, before, after);
  if (patch) await service.stageHunk(verbatimPatch(Buffer.from(patch)));
};

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-c17-")));
  repo = path.join(root, "c17");
  fs.mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.name", "Tester"]);
  git(repo, ["config", "user.email", "t@e.st"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  // t/mk16.sh
  fs.writeFileSync(path.join(repo, "a.txt"), Array.from({ length: 12 }, (_, i) => `line ${i + 1}\n`).join(""));
  fs.writeFileSync(path.join(repo, "lines.txt"), "x\na\nb\nc\ny\n");
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src/util.ts"), "export const x = 1;\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "Initial commit"]);
  fs.writeFileSync(path.join(repo, "src/util.ts"), "export const x = 1;\nexport const y = 2;\n");
  git(repo, ["commit", "-q", "-am", "Local commit"]);
  fs.writeFileSync(path.join(repo, "a.txt"), read("a.txt").replace(/^line (2|6|10)$/gm, "line $1 changed"));
  fs.writeFileSync(path.join(repo, "src/util.ts"), "export const x = 10;\nexport const y = 2;\n");
  fs.writeFileSync(path.join(repo, "src/new.ts"), "export const z = 3;\n");
  git(repo, ["add", "src/new.ts"]);
  fs.writeFileSync(path.join(repo, "lines.txt"), "x\nA\nB\nC\ny\n");
  service = new GitService(repo);
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("C17 staging from the marker popup and the staging diffs = IntelliJ (git diff --cached)", () => {
  it("D1 marker popup Stage on the second change of a.txt", async () => {
    const before = index("a.txt");
    const range = compareLineStatus(before, read("a.txt"))[1];
    await writeIndex("a.txt", before, stageRange(before, read("a.txt"), range));
    expect(git(repo, ["diff", "--cached"])).toBe(IJ.D1);
  });

  it("D2 Staged ↔ Local, caret on one line of a three-line change: the whole change is staged", async () => {
    const before = index("lines.txt");
    await writeIndex("lines.txt", before, applySelectedChanges(before, read("lines.txt"), new Set([2]), "right", "left", "replace"));
    expect(git(repo, ["diff", "--cached"])).toBe(IJ.D2);
  });

  it("D3 Staged ↔ Local, lines 2–6 selected: the changes they touch", async () => {
    const before = index("a.txt");
    await writeIndex("a.txt", before, applySelectedChanges(before, read("a.txt"), new Set([1, 2, 3, 4, 5]), "right", "left", "replace"));
    expect(git(repo, ["diff", "--cached", "--", "a.txt"])).toBe(IJ.D3);
  });

  it("D4 HEAD ↔ Staged, caret on a staged change: Unstage gives it the HEAD lines", async () => {
    const before = index("a.txt");
    await writeIndex("a.txt", before, applySelectedChanges(head("a.txt"), before, new Set([5]), "right", "right", "replace"));
    expect(git(repo, ["diff", "--cached", "--", "a.txt"])).toBe(IJ.D4);
  });

  it("D5 HEAD | Staged | Local, caret on local line 10: Stage", async () => {
    const before = index("a.txt");
    await writeIndex("a.txt", before, applySelectedChanges(before, read("a.txt"), new Set([9]), "right", "left", "replace"));
    expect(git(repo, ["diff", "--cached", "--", "a.txt"])).toBe(IJ.D5);
  });

  it("the working tree is never touched by Stage / Unstage", () => {
    expect(read("a.txt")).toContain("line 2 changed\n");
    expect(read("lines.txt")).toBe("x\nA\nB\nC\ny\n");
  });
});

describe("C17 Append and Revert of the staging diffs (SimpleDiffViewer.appendChange / replaceChange)", () => {
  const left = "x\na\nb\ny\nz\n";
  const right = "x\nA\ny\nZ\n";

  it("Append to the Left puts the local lines after the staged lines of the selected change", () => {
    expect(applySelectedChanges(left, right, new Set([1]), "right", "left", "append")).toBe("x\na\nb\nA\ny\nz\n");
  });

  it("Append to the Right / Revert from the staged side work on the local text", () => {
    expect(applySelectedChanges(left, right, new Set([4]), "left", "right", "append")).toBe("x\nA\ny\nZ\nz\n");
    expect(applySelectedChanges(left, right, new Set([4]), "left", "right", "replace")).toBe("x\nA\ny\nz\n");
  });

  it("a selection touching no change changes nothing; one touching both changes applies both", () => {
    expect(applySelectedChanges(left, right, new Set([0]), "right", "left", "replace")).toBe(left);
    expect(applySelectedChanges(left, right, new Set([0, 1, 2, 3]), "right", "left", "replace")).toBe(right);
  });

  it("CRLF text keeps its terminators", () => {
    expect(applySelectedChanges("a\r\nb\r\n", "a\r\nB\r\nC\r\n", new Set([1]), "right", "left", "replace")).toBe("a\r\nB\r\nC\r\n");
  });

  it("minimalModification replaces only the differing middle", () => {
    expect(minimalModification("x\nA\ny\n", "x\na\nb\ny\n")).toEqual({ start: 2, end: 3, newText: "a\nb" });
    expect(minimalModification("same", "same")).toBeUndefined();
  });
});

describe("C17 staging diff recognition (GitStageDiffUtil requests by their sides)", () => {
  const uri = (scheme: string, ref?: string) => ({ scheme, query: ref ? new URLSearchParams({ ref, root: "/r" }).toString() : "" }) as any;
  it("Staged ↔ Local and HEAD ↔ Staged only", async () => {
    const { stageDiffKind, STAGE_DIFF_ACTIONS } = await import("../providers/LineStatusMarkers");
    expect(stageDiffKind(uri("intellij-git", "__index__"), uri("file"))).toBe("stagedLocal");
    expect(stageDiffKind(uri("intellij-git", "HEAD"), uri("intellij-git", "__index__"))).toBe("headStaged");
    expect(stageDiffKind(uri("intellij-git", "__empty__"), uri("intellij-git", "__index__"))).toBe("headStaged");
    // Changes (HEAD ↔ Local), revisions and plain files are not staging diffs.
    expect(stageDiffKind(uri("intellij-git", "HEAD"), uri("file"))).toBeUndefined();
    expect(stageDiffKind(uri("intellij-git", "abc123"), uri("intellij-git", "def456"))).toBeUndefined();
    expect(stageDiffKind(uri("file"), uri("file"))).toBeUndefined();
    // SimpleDiffViewer.createEditorPopupActions of each diff, with the side the action is on.
    expect(STAGE_DIFF_ACTIONS.map((a) => `${a.command}:${a.kind}:${a.side}>${a.target}:${a.op}`)).toEqual([
      "intellijGit.diff.stageSelected:stagedLocal:right>left:replace",
      "intellijGit.diff.appendToStaged:stagedLocal:right>left:append",
      "intellijGit.diff.revertSelected:stagedLocal:left>right:replace",
      "intellijGit.diff.appendToLocal:stagedLocal:left>right:append",
      "intellijGit.diff.unstageSelected:headStaged:any>right:replace",
      "intellijGit.diff.appendHeadToStaged:headStaged:any>right:append",
    ]);
  });

  it("the editor context menu shows them where IntelliJ does, with IntelliJ's texts", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../../package.json"), "utf8"));
    const title = (command: string) => manifest.contributes.commands.find((c: any) => c.command === command)?.title;
    const menu = manifest.contributes.menus["editor/context"].filter((m: any) => m.command?.startsWith("intellijGit.diff."));
    expect(menu.map((m: any) => `${title(m.command)}|${m.group}|${m.when}`)).toEqual([
      "Stage|0_intellijGit_diff@1|isInDiffEditor && isInDiffRightEditor && intellijGit.stageDiff == stagedLocal",
      "Revert|0_intellijGit_diff@1|isInDiffEditor && !isInDiffRightEditor && intellijGit.stageDiff == stagedLocal",
      "Unstage|0_intellijGit_diff@1|isInDiffEditor && intellijGit.stageDiff == headStaged",
      "Append to the Left|0_intellijGit_diff@2|isInDiffEditor && isInDiffRightEditor && intellijGit.stageDiff == stagedLocal",
      "Append to the Right|0_intellijGit_diff@2|isInDiffEditor && !isInDiffRightEditor && intellijGit.stageDiff == stagedLocal",
      "Append|0_intellijGit_diff@2|isInDiffEditor && intellijGit.stageDiff == headStaged",
    ]);
  });
});
