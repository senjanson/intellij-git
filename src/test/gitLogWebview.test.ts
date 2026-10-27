import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";

const projectRoot = path.resolve(__dirname, "../..");
const webviewSource = fs.readFileSync(
  path.join(projectRoot, "src/webview/git-log/index.tsx"),
  "utf-8",
);
const compareProviderSource = fs.readFileSync(
  path.join(projectRoot, "src/providers/CompareBranchesPanel.ts"),
  "utf-8",
);

function sourceBetween(start: string, end: string): string {
  const startIndex = webviewSource.indexOf(start);
  const endIndex = webviewSource.indexOf(end, startIndex + start.length);
  expect(startIndex, `missing source marker: ${start}`).toBeGreaterThanOrEqual(0);
  expect(endIndex, `missing source marker: ${end}`).toBeGreaterThan(startIndex);
  return webviewSource.slice(startIndex, endIndex);
}

describe("Git Log webview regressions", () => {
  it("Compare commit menu only exposes actions routed by CompareBranchesPanel", () => {
    const menu = sourceBetween(
      "function showCompareCommitContextMenu(",
      "function showCommitContextMenuAt(",
    );
    const compareHandlers = sourceBetween(
      "function setupCompareHandlers(",
      "function setupComparePaneResize(",
    );

    expect(menu).toContain('label: "Copy Commit Hash"');
    expect(menu).toContain('label: "Show Commit Details"');
    expect(menu).toContain('label: "Show Diff"');
    expect(menu).toContain('label: "Compare with Local"');
    expect(menu).toContain('type: "copy-to-clipboard"');
    // D20: the row's repository goes with the hash (two clones list the same hash).
    expect(menu).toContain("selectCommitRow(hash, commit.root");
    expect(menu).toContain("openCommitFirstDiff(hash, commit.root");
    expect(menu).toContain('type: "compare-with-local"');

    for (const mainLogOnlyAction of [
      "Cherry-Pick",
      "Create Branch from Here",
      "Checkout This Commit",
      "Revert Commit",
      "Drop Commit",
      "Reset Current Branch",
      "Push Up To This Commit",
      "Open in Browser",
    ]) {
      expect(menu).not.toContain(mainLogOnlyAction);
    }

    expect(compareHandlers).toContain("showCompareCommitContextMenu(");
    expect(compareHandlers).toContain("showCompareCommitContextMenuAt(");
    expect(compareHandlers).not.toContain("showCommitContextMenu(event");

    // The menu calls these directly or through select/diff helpers. Every
    // resulting message must have a case in the editor-panel host.
    for (const messageType of [
      "copy-to-clipboard",
      "fetch-commit-detail",
      "fetch-branches-containing",
      "open-diff",
      "diff-with-local",
      "compare-with-local",
      "extract-changes-from-commit",
    ]) {
      expect(compareProviderSource).toContain(`case "${messageType}"`);
    }
  });

  it("ending an operation or loading an empty conflict list clears stale conflict controls", () => {
    const messageCases = sourceBetween(
      'case "operation-state":',
      'case "console-output":',
    );
    const clearConflict = sourceBetween(
      "function clearConflictPresentation(",
      "// ── New Helper Functions ──",
    );

    expect(messageCases).toMatch(
      /msg\.state\.type === "none"[\s\S]*clearConflictPresentation\(\)/,
    );
    expect(messageCases).toMatch(
      /state\.operationState\.type === "none" \|\| msg\.files\.length === 0[\s\S]*clearConflictPresentation\(\)/,
    );
    expect(clearConflict).toContain("state.conflictFiles = []");
    expect(clearConflict).toContain("state.showingConflicts = false");
    expect(clearConflict).toContain("renderCommitDetail()");
    // IntelliJ's Log has no Conflict Files panel: the Commit view and Resolve Conflicts… are the way in (E-14).
    expect(webviewSource).not.toContain("function showConflictFiles(");
    expect(webviewSource).not.toContain("⚠ Conflict Files");
  });

  it("stash row keyboard handler does not intercept focused action buttons", () => {
    const stashSection = sourceBetween(
      "function renderStashSection(",
      "function showStashContextMenu(",
    );
    const buttonGuard = stashSection.indexOf('closest("button")');
    const enterHandler = stashSection.indexOf(
      'keyboardEvent.key === "Enter" || keyboardEvent.key === "ArrowRight"',
    );

    expect(buttonGuard).toBeGreaterThanOrEqual(0);
    expect(buttonGuard).toBeLessThan(enterHandler);
    expect(stashSection).toMatch(/closest\("button"\)\) return/);
  });

  it("operation banner follows GitMergeRebaseWidgetGroup", () => {
    const banner = sourceBetween(
      "function renderOperationBanner(",
      "// ── Stash Section",
    );

    // git.status.bar.widget.text.*
    expect(banner).toContain("`Rebasing ${branch}`");
    expect(banner).toContain("`Cherry-picking in ${branch}`");
    // Continue Rebase stays available: it opens the Conflicts dialog first.
    expect(banner).toMatch(/opType === "rebase"[\s\S]*label: "Continue Rebase"/);
    expect(banner).not.toMatch(/opType === "rebase"\) \{\s*if \(hasConflicts\) actions\.push\(resolve\)/);
    // GitMergeCommitAction is hidden while conflicts remain.
    expect(banner).toContain('hasConflicts ? resolve : { id: "op-complete", label: "Commit merge"');
    expect(banner).toContain('label: "Resolve Conflicts…"');
  });

  it("Branches tree has an accessible name and synchronized roving selection", () => {
    const branchTree = sourceBetween(
      "function renderBranchTree(",
      "function setBranchSelection(",
    );

    // git.log.branches.tree.accessible.name
    expect(webviewSource).toContain(
      'id="branch-tree" role="tree" aria-multiselectable="true" aria-label="Git branches"',
    );
    expect(branchTree).toContain('label.setAttribute("aria-selected"');
    expect(branchTree).toContain("label.tabIndex = -1");
    expect(branchTree).toContain("rovingLabel.tabIndex = 0");
    expect(branchTree).toContain("focusBranchTreeLabel(label)");
    expect(branchTree).toContain("selectBranchTreeLabel(labels[next])");
  });

  it("filters that do not fit move into the toolbar's \">\" popup instead of a custom dialog", () => {
    const toolbar = sourceBetween("function renderFilterToolbar(", "/** The file whose history is shown");
    expect(toolbar).toMatch(/id="btn-filter-overflow"[^>]*aria-haspopup="menu"[^>]*hidden/);
    expect(toolbar).not.toContain("btn-compact-filters");
    // IntelliJ's Log toolbar has no Hide Git Branches / More Actions buttons.
    expect(toolbar).not.toContain("btn-toggle-refs");
    expect(toolbar).not.toContain("btn-more-actions");
    const layout = sourceBetween("function layoutFilterStrip(", "function showFilterOverflowMenu(");
    expect(layout).toContain("more.hidden = false");
    expect(layout).toContain("items[i].hidden = true");
  });

  it("Git Console lines read like GitVcsConsoleWriter: \"HH:mm:ss.SSS: [root] git …\"", () => {
    const consoleTab = sourceBetween(
      "function renderConsoleTab(",
      "// ── Feature 3: Column Resize",
    );

    expect(consoleTab).toContain('`${formatConsoleTime(entry.timestamp)}: [${entry.root}] ${entry.command}`');
    // ConsoleView toolbar: Soft-Wrap, Scroll to the End, Clear All (no Refresh, no "Back to Log").
    expect(consoleTab).toContain('title="Soft-Wrap"');
    expect(consoleTab).toContain('title="Scroll to the End"');
    expect(consoleTab).toContain('title="Clear All"');
    expect(consoleTab).toContain('{ type: "clear-console-log" }');
    expect(webviewSource).not.toContain('id="btn-back-log"');
  });

  it("Console is a closable tab next to Log that a new console line reopens (VcsConsoleTabService.addMessage)", () => {
    const tabs = sourceBetween("function renderToolWindowTabs(", "function renderConsoleTab(");
    expect(tabs).toContain('data-view-tab="${escapeHtml(tab.id)}"');
    expect(tabs).toContain('id="tw-tab-console-close"');
    expect(tabs).toMatch(/tw-tab-console-close[\s\S]*state\.consoleTabOpen = false/);
    const consoleCase = sourceBetween('case "console-output": {', 'case "reword-dialog":');
    expect(consoleCase).toMatch(/newest > state\.consoleSeenId && !state\.consoleTabOpen/);
    expect(consoleCase).toContain("state.consoleTabOpen = true");
  });
});
