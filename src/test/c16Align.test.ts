import { describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";

vi.mock("vscode", () => ({
  QuickPickItemKind: { Separator: -1 },
  window: { showErrorMessage: vi.fn() },
  commands: { executeCommand: vi.fn() },
}));

import { changeMarkerCaretLine, nextChangeRange, type LineStatusRange } from "../git/lineStatusRanges";
import { vcsOperationItems } from "../vcsOperationsPopup";
import { annotatedLineItems } from "../annotatedLineOperations";
import * as history from "../git/commitMessageHistory";

const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../../package.json"), "utf8"));

describe("C16 VcsShowNextChangeMarker / VcsShowPrevChangeMarker (LineStatusTrackerBlockOperations)", () => {
  const range = (line1: number, line2: number): LineStatusRange => ({ line1, line2, vcsLine1: line1, vcsLine2: line2 });
  const ranges = [range(1, 2), range(5, 5), range(8, 10)];

  it("Next: the first range ending after the caret line that is not under it; none after the last", () => {
    expect(nextChangeRange(ranges, 0)).toEqual(range(1, 2));
    expect(nextChangeRange(ranges, 1)).toEqual(range(5, 5));
    expect(nextChangeRange(ranges, 5)).toEqual(range(8, 10));
    expect(nextChangeRange(ranges, 8)).toBeUndefined();
    expect(nextChangeRange(ranges, 12)).toBeUndefined();
  });

  it("Prev: the last range starting before the caret line that is not under it; none before the first", () => {
    expect(nextChangeRange(ranges, 12, true)).toEqual(range(8, 10));
    expect(nextChangeRange(ranges, 9, true)).toEqual(range(5, 5));
    expect(nextChangeRange(ranges, 5, true)).toEqual(range(1, 2));
    expect(nextChangeRange(ranges, 1, true)).toBeUndefined();
  });

  it("the caret goes to the start of the range's last line (a deletion: the line after it)", () => {
    expect(changeMarkerCaretLine(range(8, 10), 20)).toBe(9);
    expect(changeMarkerCaretLine(range(5, 5), 20)).toBe(5);
    expect(changeMarkerCaretLine(range(20, 20), 20)).toBe(19);
  });
});

describe("C16 disabled actions in action popups (createActionGroupPopup showDisabledActions)", () => {
  it("VCS Operations lists a disabled action without extra text", () => {
    const [item] = vcsOperationItems([{ label: "Show Diff", command: "x", shortcut: "⌘D", disabled: true }]);
    expect(item.description).toBe("⌘D");
    expect(JSON.stringify(vcsOperationItems([{ label: "Annotate", command: "y", disabled: true }]))).not.toContain("unavailable");
  });

  it("Annotated Line Operations too", () => {
    expect(JSON.stringify(annotatedLineItems([{ label: "Annotate Revision", command: "z", disabled: true }]))).not.toContain("unavailable");
  });
});

describe("C16 VcsConfiguration recent commit messages", () => {
  it("newest first, no duplicates, at most 25, listeners told", () => {
    const store = new Map<string, unknown>();
    history.initCommitMessageHistory({ get: (key, fallback) => (store.has(key) ? store.get(key) : fallback) as any, update: (key, value) => store.set(key, value) });
    const seen: string[][] = [];
    const listener = history.onCommitMessageHistoryChanged((messages) => seen.push(messages));
    for (let i = 0; i < 30; i++) history.saveCommitMessage(`m${i}`);
    history.saveCommitMessage("m10");
    history.saveCommitMessage("   ");
    expect(history.getCommitMessageHistory()).toHaveLength(25);
    expect(history.getCommitMessageHistory().slice(0, 3)).toEqual(["m10", "m29", "m28"]);
    expect(seen).toHaveLength(31);
    listener.dispose();
    // The Commit view's own list comes first; the merge does not notify.
    expect(history.mergeCommitMessageHistory(["view"]).slice(0, 2)).toEqual(["view", "m10"]);
    expect(seen).toHaveLength(31);
    expect((store.get("intellijGit.commitMessageHistory") as string[])[0]).toBe("view");
  });
});

describe("C16 manifest", () => {
  const commands = (manifest.contributes.commands as Array<{ command: string }>).map((entry) => entry.command);
  const menus = manifest.contributes.menus as Record<string, Array<{ command: string; when?: string }>>;

  it("has no Bisect (git4idea has none)", () => {
    expect(JSON.stringify(manifest.contributes)).not.toMatch(/bisect/i);
    const source = ["extension.ts", "git/GitService.ts", "providers/GitLogPanelProvider.ts", "types.ts", "webview/git-log/index.tsx"]
      .map((file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8")).join("\n");
    expect(source.replace(/stash,\s*\* bisect, notes/, "")).not.toMatch(/bisect/i);
  });

  it("Shelve Changes… is hidden in the staging area mode (GitStagingAreaCommitMode.isDefaultCommitActionDisabled)", () => {
    expect(commands).toContain("intellijGit.shelveChanges");
    const palette = menus.commandPalette.find((entry) => entry.command === "intellijGit.shelveChanges");
    expect(palette?.when).toContain("!config.intellijGit.enableStagingArea");
    for (const [menu, entries] of Object.entries(menus)) {
      if (menu === "commandPalette") continue;
      for (const entry of entries.filter((candidate) => candidate.command === "intellijGit.shelveChanges")) {
        expect(entry.when ?? "").toContain("!config.intellijGit.enableStagingArea");
      }
    }
    const extension = fs.readFileSync(path.join(__dirname, "../extension.ts"), "utf8");
    expect(extension).toMatch(/"intellijGit\.shelveChanges", async \(\) => \{\n(?:\s*\/\/.*\n)*\s*if \(vscode\.workspace\.getConfiguration\("intellijGit"\)\.get<boolean>\("enableStagingArea", true\)\) return;/);
  });

  it("Next / Previous Change are commands with IntelliJ's texts", () => {
    const title = (command: string) => (manifest.contributes.commands as Array<{ command: string; title: string }>).find((entry) => entry.command === command)?.title;
    expect(title("intellijGit.nextChangeMarker")).toBe("Next Change");
    expect(title("intellijGit.previousChangeMarker")).toBe("Previous Change");
  });
});
