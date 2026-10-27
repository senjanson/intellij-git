import { BASE, LEFT, RIGHT, type ThreeSide } from "../../merge/MergeModel";

/** HEAD | Staged | Local (GitStageDiffUtil.compareThreeVersions): pure helpers of the editable diff (unit tested). */

/** SimpleDiffViewerHighlighters.getApplyActionText with GitStageDiffUtil.compareThreeVersions' texts. */
export function compareActionText(source: ThreeSide, target: ThreeSide): string {
  if (source === LEFT && target === BASE) return "Unstage"; // action.label.reset.staged.range
  if (source === RIGHT && target === BASE) return "Stage"; // action.label.add.unstaged.range
  if (source === BASE && target === RIGHT) return "Revert"; // action.presentation.diff.revert.text
  return "Accept";
}

/**
 * The shortcut ReplaceSelectedChangesAction copies (SimpleThreesideDiffViewer.getReplaceActionId):
 * Diff.ApplyLeftSide for Left → Middle, Diff.ApplyRightSide for Right → Middle — ⌃⌘→ / ⌃⌘← in
 * Mac OS X 10.5+, Ctrl+Alt+R / Ctrl+Alt+A in $default; none for Middle → Right.
 */
export function compareShortcut(source: ThreeSide, target: ThreeSide, mac: boolean): { key: string; label: string } | undefined {
  if (source === LEFT && target === BASE) return mac ? { key: "Ctrl-Cmd-ArrowRight", label: "⌃⌘→" } : { key: "Ctrl-Alt-r", label: "Ctrl+Alt+R" };
  if (source === RIGHT && target === BASE) return mac ? { key: "Ctrl-Cmd-ArrowLeft", label: "⌃⌘←" } : { key: "Ctrl-Alt-a", label: "Ctrl+Alt+A" };
  return undefined;
}

/** One replacement turning `before` into `after` (the common head and tail stay, so do carets and folds). */
export function minimalChange(before: string, after: string): { from: number; to: number; insert: string } {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  return { from: start, to: before.length - end, insert: after.slice(start, after.length - end) };
}

/** DiffUtil.applyModification: lines [targetStart, targetEnd) of `target` become lines [sourceStart, sourceEnd) of `source`. */
export function applyModification(target: string, targetStart: number, targetEnd: number, source: string, sourceStart: number, sourceEnd: number): string {
  const lines = target.split("\n");
  lines.splice(targetStart, targetEnd - targetStart, ...source.split("\n").slice(sourceStart, sourceEnd));
  return lines.join("\n");
}
