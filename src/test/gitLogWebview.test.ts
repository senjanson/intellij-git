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
    expect(menu).toContain("selectCommit(hash)");
    expect(menu).toContain("openCommitFirstDiff(hash)");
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
      "function showConflictFiles(",
    );
    const showConflicts = sourceBetween(
      "function showConflictFiles(",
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
    expect(showConflicts).toMatch(
      /files\.length === 0[\s\S]*clearConflictPresentation\(\)/,
    );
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

  it("rebase and cherry-pick cannot continue while conflicts remain", () => {
    const banner = sourceBetween(
      "function renderOperationBanner(",
      "// ── Stash Section",
    );

    expect(banner).toContain('disabled aria-disabled="true"');
    expect(banner).toContain("Resolve all conflicts to continue");
    expect(banner).toMatch(
      /opType === "rebase"[\s\S]*id="op-continue"\$\{continueDisabled\}/,
    );
    expect(banner).toMatch(
      /opType === "cherry-pick"[\s\S]*id="op-continue"\$\{continueDisabled\}/,
    );
  });

  it("Refs tree has an accessible name and synchronized roving selection", () => {
    const branchTree = sourceBetween(
      "function renderBranchTree(",
      "function buildBranchTree(",
    );

    expect(webviewSource).toContain(
      'id="branch-tree" role="tree" aria-label="Git references"',
    );
    expect(branchTree).toContain('label.setAttribute("aria-selected"');
    expect(branchTree).toContain("label.tabIndex = -1");
    expect(branchTree).toContain("rovingLabel.tabIndex = 0");
    expect(branchTree).toContain("focusBranchTreeLabel(label)");
    expect(branchTree).toContain("selectBranchTreeLabel(labels[next])");
  });

  it("compact filter trigger exposes and tracks its dialog state", () => {
    const filtersDialog = sourceBetween(
      "function showLogFiltersDialog(",
      "function renderCommitList(",
    );

    expect(webviewSource).toMatch(
      /id="btn-compact-filters"[^>]*aria-haspopup="dialog"[^>]*aria-expanded="false"/,
    );
    expect(filtersDialog).toContain(
      'trigger?.setAttribute("aria-expanded", "true")',
    );
    expect(filtersDialog).toContain(
      'trigger?.setAttribute("aria-expanded", "false")',
    );
  });

  it("Git Console does not prefix an already complete git command twice", () => {
    const consoleTab = sourceBetween(
      "function renderConsoleTab(",
      "// ── Feature 3: Column Resize",
    );

    expect(consoleTab).toContain('$ ${escapeHtml(e.command)}');
    expect(consoleTab).not.toContain('$ git ${escapeHtml(e.command)}');
  });
});
