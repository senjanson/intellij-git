import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";

/**
 * Every keybinding of package.json against IntelliJ's keymaps.
 *
 * `win` is the IntelliJ keystroke of the action in the "$default" keymap (the Windows / Linux
 * keymap), `mac` the one in "Mac OS X 10.5+" (the macOS default), both in IntelliJ's
 * KeyStroke syntax. `source` names where IntelliJ defines it: `$default.xml` / `Mac OS X 10.5+.xml`
 * are lib/app.jar!/keymaps/ of IntelliJ IDEA 2025.3.4, the other files are in intellij/ (master).
 * Both keymaps were also read from the running IDE with
 * KeymapManagerEx.getKeymap(name).getShortcuts(id) (scratchpad c17/ij/k1.groovy, k2.groovy).
 * Popup keys (`popup: true`) are the same on every platform.
 */
type Row = {
  command: string;
  action: string;
  win: string | null;
  mac: string | null;
  source: string;
  popup?: boolean;
};

const TABLE: Row[] = [
  { command: "intellijGit.commit", action: "CheckinProject", win: "control K", mac: "meta K", source: "VcsActions.xml:11 (keymap=\"$default\"; Mac keymaps map control to meta)" },
  { command: "intellijGit.push", action: "Vcs.Push", win: "control shift K", mac: "meta shift K", source: "intellij.platform.vcs.dvcs.impl.xml:81" },
  { command: "intellijGit.updateProject", action: "Vcs.UpdateProject", win: "control T", mac: "meta T", source: "VcsActions.xml:50" },
  { command: "intellijGit.openLog", action: "ActivateVersionControlToolWindow", win: "alt 9", mac: "meta 9", source: "$default.xml:956-958 / Mac OS X 10.5+.xml" },
  { command: "intellijGit.refreshLog", action: "Vcs.Log.Refresh (use-shortcut-of Refresh)", win: "control F5", mac: "meta R", source: "intellij.platform.vcs.log.impl.xml:214; $default.xml:1033-1035" },
  { command: "intellijGit.commitAndPush", action: "Git.Commit.And.Push.Executor", win: "control alt K", mac: "meta alt K", source: "intellij.vcs.git.backend.xml:160" },
  { command: "intellijGit.vcsOperationsPopup", action: "Vcs.QuickListPopupAction", win: "alt BACK_QUOTE", mac: "control V", source: "$default.xml:1119-1121 / Mac OS X 10.5+.xml" },
  { command: "intellijGit.nextChangeMarker", action: "VcsShowNextChangeMarker", win: "shift control alt DOWN", mac: "shift control alt DOWN", source: "$default.xml:1060-1062" },
  { command: "intellijGit.previousChangeMarker", action: "VcsShowPrevChangeMarker", win: "shift control alt UP", mac: "shift control alt UP", source: "$default.xml:1063-1065" },
  { command: "intellijGit.rollbackLines", action: "Vcs.RollbackChangedLines", win: "control alt Z", mac: "meta alt Z", source: "$default.xml:657-659" },
  { command: "intellijGit.commitPanel.focus", action: "ActivateCommitToolWindow", win: "alt 0", mac: "meta 0", source: "$default.xml:959-961" },
  { command: "intellijGit.createBranch", action: "Git.CreateNewBranch", win: "control alt N", mac: "meta alt N", source: "$default.xml:1173-1175" },
  { command: "intellijGit.showBranches", action: "Git.Branches", win: "control shift BACK_QUOTE", mac: null, source: "intellij.vcs.git.backend.xml:226-228 (keymap=\"$default\"; the Mac keymaps drop it)" },
  { command: "intellijGit.repositoryBrowser.compareWithLocal", action: "Compare.SameVersion", win: "control D", mac: "meta D", source: "$default.xml:532-534" },
  { command: "intellijGit.moveLinesToChangelist", action: "Vcs.MoveChangedLinesToChangelist", win: "alt shift M", mac: "shift meta M", source: "$default.xml:663-665 / Mac OS X 10.5+.xml" },
  { command: "intellijGit.diff.stageSelected", action: "ReplaceSelectedChangesAction (Local side) = Diff.ApplyRightSide", win: "control alt A", mac: "control meta LEFT", source: "$default.xml:635-637 / Mac OS X 10.5+.xml:544-546; SimpleDiffViewer.java:711-716" },
  { command: "intellijGit.diff.revertSelected", action: "ReplaceSelectedChangesAction (Staged side) = Diff.ApplyLeftSide", win: "control alt R", mac: "control meta RIGHT", source: "$default.xml:632-634 / Mac OS X 10.5+.xml:541-543; SimpleDiffViewer.java:711-716" },
  { command: "intellijGit.diff.unstageSelected", action: "ReplaceSelectedChangesAction (HEAD ↔ Staged) = Diff.ApplyLeftSide", win: "control alt R", mac: "control meta RIGHT", source: "$default.xml:632-634 / Mac OS X 10.5+.xml:541-543; SimpleDiffViewer.java:711-716" },
  { command: "intellijGit.branchesPopup.toggleFavorite", action: "GitDefaultBranchesPopup toggle_favorite", win: "SPACE", mac: "SPACE", source: "GitDefaultBranchesPopup.kt:99", popup: true },
  { command: "intellijGit.branchesPopup.right", action: "tree popup: open the submenu", win: "RIGHT", mac: "RIGHT", source: "platform TreePopupImpl / ListPopupImpl (VK_RIGHT)", popup: true },
  { command: "intellijGit.branchesPopup.left", action: "tree popup: back to the parent", win: "LEFT", mac: "LEFT", source: "platform TreePopupImpl / ListPopupImpl (VK_LEFT)", popup: true },
];

/** Not bound in either IntelliJ keymap, so not bound here (KeymapManagerEx: empty shortcut list). */
const UNBOUND = [
  { command: "intellijGit.fetch", action: "Git.Fetch" },
  { command: "intellijGit.pull", action: "Git.Pull" },
  { command: "intellijGit.toggleBlame", action: "Annotate" },
];

const MODIFIERS: Record<string, string> = { control: "ctrl", ctrl: "ctrl", alt: "alt", shift: "shift", meta: "cmd" };
const KEYS: Record<string, string> = { BACK_QUOTE: "`", SPACE: "space", DOWN: "down", UP: "up", LEFT: "left", RIGHT: "right", ENTER: "enter" };

/** IntelliJ KeyStroke text ("shift control alt DOWN") → VS Code key ("ctrl+alt+shift+down"). */
function vscodeKey(stroke: string): string {
  const parts = stroke.split(/\s+/);
  const key = parts.pop()!;
  const mods = new Set(parts.map((part) => MODIFIERS[part] ?? part));
  const ordered = ["ctrl", "shift", "alt", "cmd"].filter((mod) => mods.has(mod));
  return [...ordered, KEYS[key] ?? key.toLowerCase()].join("+");
}

/** VS Code key with its modifiers in one order, to compare "cmd+alt+k" with "alt+cmd+k". */
function normalize(key: string): string {
  const parts = key.toLowerCase().split("+");
  const last = parts.pop()!;
  return [...["ctrl", "shift", "alt", "cmd"].filter((mod) => parts.includes(mod)), last].join("+");
}

const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../../package.json"), "utf8"));
const bindings = manifest.contributes.keybindings as Array<{ command: string; key: string; mac?: string; when?: string }>;

describe("C17 keybindings against IntelliJ $default (Windows / Linux) and Mac OS X 10.5+", () => {
  it("the converter reads IntelliJ keystrokes", () => {
    expect(vscodeKey("shift control alt DOWN")).toBe("ctrl+shift+alt+down");
    expect(vscodeKey("control shift BACK_QUOTE")).toBe("ctrl+shift+`");
    expect(vscodeKey("meta alt K")).toBe("alt+cmd+k");
    expect(normalize("ctrl+alt+shift+down")).toBe("ctrl+shift+alt+down");
  });

  it("every keybinding has a row and every row a keybinding", () => {
    expect(bindings.map((binding) => binding.command).sort()).toEqual(TABLE.map((row) => row.command).sort());
  });

  for (const row of TABLE) {
    it(`${row.command} = ${row.action} (${row.source})`, () => {
      const entries = bindings.filter((binding) => binding.command === row.command);
      expect(entries).toHaveLength(1);
      const [binding] = entries;
      // Windows / Linux: `key` (VS Code uses it on every platform without its own field).
      if (row.win) expect(normalize(binding.key)).toBe(normalize(vscodeKey(row.win)));
      // macOS: `mac`, else `key`; an action without a Mac shortcut must not be active on a Mac.
      if (row.mac) {
        expect(normalize(binding.mac ?? binding.key)).toBe(normalize(vscodeKey(row.mac)));
        expect(binding.when ?? "").not.toMatch(/!isMac/);
      } else {
        expect(binding.mac).toBeUndefined();
        expect(binding.when).toMatch(/(^|&& )!isMac( &&|$)/);
      }
      // Desktop keys are never limited to one platform except as above.
      expect(binding.when ?? "").not.toMatch(/isWindows|isLinux/);
      if (row.popup) expect(binding.mac).toBeUndefined();
    });
  }

  it("actions without a shortcut in either keymap stay unbound", () => {
    for (const { command } of UNBOUND) expect(bindings.filter((binding) => binding.command === command)).toEqual([]);
  });
});

describe("C17 Windows / Linux shortcut hints in the webviews ($default.xml)", () => {
  const commitPanel = fs.readFileSync(path.join(__dirname, "../webview/commit-panel/index.tsx"), "utf8");
  const gitLog = fs.readFileSync(path.join(__dirname, "../webview/git-log/index.tsx"), "utf8");

  it("Group By Directory / Module are Ctrl+Alt+P / Ctrl+Alt+M ($default.xml:1125-1130), ⌃P / ⌃M on a Mac", () => {
    for (const source of [commitPanel, gitLog]) {
      expect(source).not.toMatch(/IS_MAC \? "⌃P" : "Ctrl\+P"/);
      expect(source).not.toMatch(/IS_MAC \? "⌃M" : "Ctrl\+M"/);
    }
    expect(commitPanel.match(/IS_MAC \? "⌃P" : "Ctrl\+Alt\+P"/g)).toHaveLength(2);
    expect(commitPanel.match(/IS_MAC \? "⌃M" : "Ctrl\+Alt\+M"/g)).toHaveLength(2);
    expect(gitLog).toMatch(/IS_MAC \? "⌃P" : "Ctrl\+Alt\+P"/);
  });

  it("the Commit view's other hints match $default.xml", () => {
    const other = commitPanel.slice(commitPanel.indexOf("const other: Record<ShortcutId, string>"), commitPanel.indexOf("return (IS_MAC ? mac : other)[id];"));
    // Diff.ShowDiff control D, Git.Stage.Add control alt A, Git.Stage.Revert control alt Z, EditSource F4,
    // $Delete DELETE, Vcs.ShowMessageHistory control M, Vcs.ToggleAmendCommitMode alt M,
    // Git.Commit.And.Push.Executor control alt K, ChangesView.ShowCommitOptions control O,
    // CheckinProject control K, ReformatCode control alt L.
    for (const hint of ['diff: "Ctrl+D"', 'stage: "Ctrl+Alt+A"', 'unstage: "Ctrl+Alt+Z"', 'jumpToSource: "F4"', 'delete: "Delete"',
      'history: "Ctrl+M"', 'amend: "Alt+M"', 'commitAndPush: "Ctrl+Alt+K"', 'options: "Ctrl+O"', 'checkin: "Ctrl+K"', 'reformat: "Ctrl+Alt+L"']) {
      expect(other).toContain(hint);
    }
    // ShelveChanges.UnshelveWithDialog shift control U, ChangesView.SetDefault control SPACE.
    expect(commitPanel).toContain('IS_MAC ? "⇧⌘U" : "Ctrl+Shift+U"');
    expect(commitPanel).toContain('IS_MAC ? "⌃Space" : "Ctrl+Space"');
  });

  it("the Commit tree toggles Group By with Ctrl+Alt+P / M off a Mac (Ctrl+M stays Commit Message History)", () => {
    expect(commitPanel).toContain("event.altKey === !IS_MAC");
  });
});

describe("C17 HEAD | Staged | Local viewer shortcuts (SimpleThreesideDiffViewer.getReplaceActionId)", () => {
  it("Unstage = Diff.ApplyLeftSide, Stage = Diff.ApplyRightSide, Revert has none", async () => {
    const { compareShortcut } = await import("../webview/merge/compareSides");
    // ThreeSide: 0 Left (HEAD), 1 Middle (Staged), 2 Right (Local).
    expect(compareShortcut(0, 1, true)).toEqual({ key: "Ctrl-Cmd-ArrowRight", label: "⌃⌘→" }); // Mac OS X 10.5+.xml:541-543
    expect(compareShortcut(2, 1, true)).toEqual({ key: "Ctrl-Cmd-ArrowLeft", label: "⌃⌘←" }); // Mac OS X 10.5+.xml:544-546
    expect(compareShortcut(0, 1, false)).toEqual({ key: "Ctrl-Alt-r", label: "Ctrl+Alt+R" }); // $default.xml:632-634
    expect(compareShortcut(2, 1, false)).toEqual({ key: "Ctrl-Alt-a", label: "Ctrl+Alt+A" }); // $default.xml:635-637
    expect(compareShortcut(1, 2, true)).toBeUndefined();
  });
});
