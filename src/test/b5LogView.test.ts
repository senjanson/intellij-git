import { describe, expect, it, vi } from "vitest";
import * as compareFilterModule from "../webview/git-log/compareFilter";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { GraphBuilder, collapseLinearBranches, expandCollapsedFragment } from "../git/GraphBuilder";
import { GitService } from "../git/GitService";

// B5: the Git tool window tabs, the changes browser and the filter popups of
// the Git Log webview, run with the real webview code (rendering stubbed).
const script = ts.transpileModule(
  readFileSync(resolve(__dirname, "../webview/git-log/index.tsx"), "utf8") + `
    render = renderBranchTree = renderOperationBanner = renderBranchesContaining = updateAuthorDropdown =
      renderStashSection = renderLoading = showError = renderCommitDetail = () => {};
    globalThis.testApi = {
      state, branchesPane, branchDiff, renderToolWindowTabs, activateView, closeView, openNewLogTab, logTabTitle,
      buildFileTree, renderChangesTree, renderMergeChangesTree, changeOriginText, sortRefsForLabels,
      showBranchFilterPopup, showUserFilterPopup, showPathsFilterPopup, getBranchDiffShownFiles,
      tabs: () => viewTabs, active: () => activeViewId, owner: () => logDataViewId,
      menus: () => lastMenu,
    };
  `,
  { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } },
).outputText.replace(
  "function showContextMenu(",
  "let lastMenu = null;\nfunction showContextMenu(x, y, items) { lastMenu = items; }\nfunction _unusedShowContextMenu(",
);

function harness(globals: Record<string, unknown> = {}) {
  const windowListeners = new Map<string, (event: any) => void>();
  const postMessage = vi.fn();
  class Element {
    id = "";
    style: Record<string, string> = {};
    dataset: Record<string, string> = {};
    innerHTML = "";
    set textContent(value: string) {
      this.innerHTML = String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }
    setAttribute() {}
    getAttribute() { return null; }
    appendChild() {}
    querySelectorAll() { return []; }
    querySelector() { return null; }
    addEventListener() {}
    getBoundingClientRect() { return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }; }
    remove() {}
    classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  }
  const document: any = {
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => new Element(),
    body: new Element(),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const context: any = {
    exports: {}, document, HTMLElement: Element, CSS: { escape: (value: string) => value },
    getComputedStyle: () => ({ fontFamily: "sans-serif" }), Intl,
    require: (name: string) => {
      if (name === "../../git/GraphBuilder") return { GraphBuilder, collapseLinearBranches, expandCollapsedFragment };
      if (name === "./compareFilter") return compareFilterModule;
      throw new Error(`Unexpected runtime dependency: ${name}`);
    },
    window: { addEventListener: (type: string, cb: (e: any) => void) => windowListeners.set(type, cb), setTimeout, clearTimeout, ...globals },
    acquireVsCodeApi: () => ({ postMessage, getState: () => null, setState: vi.fn() }),
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  runInNewContext(script, context);
  return {
    ...context.testApi, postMessage,
    message: (msg: any) => windowListeners.get("message")!({ data: msg }),
    sent: (type: string) => postMessage.mock.calls.map(([m]) => m).filter((m) => m.type === type),
  };
}

const commit = (hash: string, parents: string[] = []) => ({
  hash, shortHash: hash.slice(0, 8), parents, refs: [], subject: `subject ${hash}`,
  body: "", authorName: "A", authorEmail: "a@x", authorTimestamp: 1, commitTimestamp: 1,
});
const labels = (items: any[]) => items.map((item) => item.kind === "separator" ? "---" : item.label);

describe("Git tool window tabs (FileHistoryTabsManager / VcsLogContentUtil, B.10 / LV-06)", () => {
  it("a file history opens a closable History tab and keeps the Log tab's rows", () => {
    const h = harness();
    h.message({ type: "git-log-loaded", commits: [commit("l1"), commit("l2")], hasMore: false });
    h.message({ type: "file-history-mode", filePath: "src/a.txt", historyFilePath: "src/a.txt", commits: [commit("h1")], branches: ["HEAD"] });
    expect(h.tabs().map((tab: any) => tab.kind)).toEqual(["log", "history"]);
    expect(h.state.fileHistoryMode).toBe(true);
    expect(h.state.commits.map((c: any) => c.hash)).toEqual(["h1"]);
    // VcsLogFileHistoryUiProvider.selectRowWhenOpen: the new tab selects its first row.
    expect(h.state.selectedCommit?.hash).toBe("h1");
    const header = h.renderToolWindowTabs();
    expect(header).toContain(">Log<");
    expect(header).toContain("History: a.txt");
    expect(header).toContain("Open New Git Log Tab");
    // Back on the Log tab the rows are the Log's again; the History tab stays.
    h.activateView("log");
    expect(h.state.fileHistoryMode).toBe(false);
    expect(h.state.commits.map((c: any) => c.hash)).toEqual(["l1", "l2"]);
    expect(h.tabs()).toHaveLength(2);
  });

  it("the same file selects its History tab; another file or a revision opens one more", () => {
    const h = harness();
    const history = (filePath: string, revision?: string) =>
      h.message({ type: "file-history-mode", filePath, historyFilePath: filePath, commits: [commit("h")], revision });
    history("a.txt");
    history("b.txt");
    history("a.txt");
    expect(h.tabs()).toHaveLength(3);
    expect(h.active()).toBe(h.tabs()[1].id);
    history("a.txt", "0123456789abcdef");
    expect(h.tabs()).toHaveLength(4);
    expect(h.renderToolWindowTabs()).toContain("History: a.txt (01234567)");
  });

  it("a Log refresh while a History tab is shown goes to the hidden Log tab", () => {
    const h = harness();
    h.message({ type: "git-log-loaded", commits: [commit("old")], hasMore: false });
    h.message({ type: "file-history-mode", filePath: "a.txt", commits: [commit("h1")] });
    h.message({ type: "git-log-loaded", commits: [commit("new1"), commit("new2")], hasMore: false });
    expect(h.state.commits.map((c: any) => c.hash)).toEqual(["h1"]);
    h.activateView("log");
    expect(h.state.commits.map((c: any) => c.hash)).toEqual(["new1", "new2"]);
  });

  it("closing the shown History tab shows the tab before it; the main Log tab cannot close", () => {
    const h = harness();
    h.message({ type: "file-history-mode", filePath: "a.txt", commits: [commit("h1")] });
    const id = h.active();
    h.closeView(id);
    expect(h.tabs().map((tab: any) => tab.id)).toEqual(["log"]);
    expect(h.active()).toBe("log");
    h.closeView("log");
    expect(h.tabs()).toHaveLength(1);
  });

  it("Open New Git Log Tab copies the filters and loads them (vcs.log.copy.filters.to.new.tab)", () => {
    const h = harness();
    h.state.filter = { sortOrder: "date", branch: ["main"] };
    h.openNewLogTab();
    expect(h.tabs()).toHaveLength(2);
    expect(h.owner()).toBe(h.tabs()[1].id);
    expect(h.sent("fetch-log").at(-1).filter).toEqual({ sortOrder: "date", branch: ["main"] });
    // Switching back tells the extension which filter refreshes load.
    h.activateView("log");
    expect(h.sent("log-view-activated").at(-1)).toMatchObject({ filter: { sortOrder: "date", branch: ["main"] }, history: false });
  });

  it("Show History of a folder opens a filtered Log tab once and reuses it (B8 E-02, VcsLogDirectoryHistoryProvider)", () => {
    const h = harness();
    const filter = { branch: ["HEAD"], paths: ["src"], sortOrder: "date" };
    h.message({ type: "open-log-tab", filter, showOnlyAffectedChanges: true });
    expect(h.tabs()).toHaveLength(2);
    expect(h.active()).toBe(h.tabs()[1].id);
    expect(h.sent("fetch-log").at(-1).filter).toEqual(filter);
    expect(h.state.showOnlyAffectedChanges).toBe(true);
    expect(h.logTabTitle(filter)).toBe("Log: on HEAD for src");
    h.activateView("log");
    h.message({ type: "open-log-tab", filter, showOnlyAffectedChanges: true });
    expect(h.tabs()).toHaveLength(2);
    expect(h.active()).toBe(h.tabs()[1].id);
  });

  it("History tabs refresh with their branch filter and revision", () => {
    const h = harness();
    h.message({ type: "file-history-mode", filePath: "a.txt", historyFilePath: "a.txt", commits: [commit("h")], branches: [] });
    h.message({ type: "branches-loaded", branches: [], tags: [], current: "main", workspaceRoot: "/r" });
    h.activateView("log");
    h.message({ type: "branches-loaded", branches: [], tags: [], current: "main", workspaceRoot: "/r" });
    h.activateView(h.tabs()[1].id);
    expect(h.sent("show-file-history").at(-1)).toMatchObject({ filePath: "a.txt", branches: [] });
  });
});

describe("Log tab title (VcsLogTabsUtil.generateDisplayName, LV-26)", () => {
  it("names the filters, with prefixes when there are several", () => {
    const h = harness();
    expect(h.logTabTitle({ sortOrder: "date" })).toBe("Log");
    expect(h.logTabTitle({ text: "zzzz-no-such" })).toBe("Log: 'zzzz-no-such'");
    expect(h.logTabTitle({ branch: ["main"] })).toBe("Log: main");
    expect(h.logTabTitle({ branch: ["main"], author: ["me"] })).toBe("Log: on main by me");
    expect(h.logTabTitle({ firstParent: true, paths: ["src/core/"] })).toBe("Log: --first-parent for core");
    expect(h.logTabTitle({ noMerges: true })).toBe("Log: --no-merges");
  });
});

describe("filter popups (BranchPopupBuilder / UserFilterPopupComponent / StructureFilterPopupComponent)", () => {
  it("Branch: Select…, Favorites, the starred favorites with HEAD, then Local and one group per remote; no Tags (LV-22)", () => {
    const h = harness();
    h.state.branches = [
      { name: "main", current: true, ahead: 0, behind: 0 },
      { name: "feature/x", current: false, ahead: 0, behind: 0 },
      { name: "origin/main", remote: "origin", current: false, ahead: 0, behind: 0 },
      { name: "upstream/dev", remote: "upstream", current: false, ahead: 0, behind: 0 },
    ];
    h.state.tags = [{ name: "v1", hash: "x" }];
    h.branchesPane.favorites = { local: ["main"], remote: ["origin/main"], tag: [] };
    h.showBranchFilterPopup({ setAttribute() {}, getBoundingClientRect: () => ({ left: 0, bottom: 0 }) });
    const items = h.menus();
    expect(labels(items)).toEqual(["Select…", "Favorites", "HEAD", "main", "origin/main", "---", "Local", "origin/...", "upstream/..."]);
    expect(items[2].icon).toBe("favorite-star");
  });

  it("User: Select…, me and the recent values, no author list (LV-23)", () => {
    const h = harness();
    h.state.currentUser = { name: "A", email: "a@x" };
    h.state.authors = ["Alice", "Bob"];
    h.state.recentFilters = { user: [["Bob"]] };
    h.showUserFilterPopup({ setAttribute() {}, getBoundingClientRect: () => ({ left: 0, bottom: 0 }) });
    expect(labels(h.menus())).toEqual(["Select…", "me", "Recent", "Bob"]);
  });

  it("Paths: Select… before Select in Tree… (LV-24)", () => {
    const h = harness();
    h.showPathsFilterPopup({ setAttribute() {}, getBoundingClientRect: () => ({ left: 0, bottom: 0 }) });
    expect(labels(h.menus()).slice(0, 2)).toEqual(["Select…", "Select in Tree…"]);
  });
});

describe("changes browser (LV-10 / LV-11 / LV-04)", () => {
  const change = (path: string, status = "modified", oldPath?: string) => ({ path, status, staged: false, ...(oldPath ? { oldPath } : {}) });

  it("lists directories before files and groups them under the repository module", () => {
    const h = harness();
    const tree = h.buildFileTree([change("build.gradle", "deleted"), change("src/ui/view.txt"), change("config/settings.json")]);
    expect(tree.map((node: any) => node.name)).toEqual(["config", "src/ui", "build.gradle"]);
    const html = h.renderChangesTree([change("build.gradle", "deleted"), change("src/ui/view.txt")], "repo");
    expect(html.indexOf("repo")).toBeLessThan(html.indexOf("src/ui"));
    expect(html).toContain("2 files");
    h.state.changesGroupByModule = false;
    expect(h.renderChangesTree([change("a.txt")], "repo")).not.toContain("tree-module");
  });

  it("names renamed and moved files like Change.getOriginText", () => {
    const h = harness();
    expect(h.changeOriginText(change("src/b.txt", "renamed", "src/a.txt"))).toBe("- renamed from a.txt");
    expect(h.changeOriginText(change("docs/a.txt", "renamed", "src/old/a.txt"))).toBe("- moved from ../src/old/a.txt");
    expect(h.changeOriginText(change("a.txt"))).toBe("");
  });

  it("a merge without merged conflicts: the status, then Changes to each parent when shown", () => {
    const h = harness();
    const parents = [
      { parent: "1111111122222222", subject: "Add login form", files: [change("a.txt")] },
      { parent: "3333333344444444", subject: "Fix", files: [] },
    ];
    h.state.showChangesFromParents = false;
    expect(h.renderMergeChangesTree([], parents, "repo")).toContain("No merged conflicts");
    expect(h.renderMergeChangesTree([], parents, "repo")).not.toContain("Changes to");
    h.state.showChangesFromParents = true;
    const html = h.renderMergeChangesTree([], parents, "repo");
    expect(html).toContain("Changes to 11111111 Add login form");
    expect(html).not.toContain("Changes to 33333333");
    expect(html).toContain('data-parent="1111111122222222"');
  });

  it("commit-detail-loaded keeps the changes to the parents of a merge", () => {
    const h = harness();
    h.state.requestedCommitDetailHash = "m";
    h.state.requestedCommitDetailId = 3;
    const toParents = [{ parent: "p1", subject: "s", files: [change("x.txt")] }];
    h.message({ type: "commit-detail-loaded", commit: commit("m", ["p1", "p2"]), files: [], requestId: 3, changesToParents: toParents });
    expect(h.state.selectedChangesToParents).toEqual(toParents);
    expect(h.state.selectedFiles).toEqual([]);
  });
});

describe("Show Diff with Working Tree direction (CompareBranchesDiffPanel, LV-09)", () => {
  it("shows the working tree on the left unless the sides are swapped", () => {
    const h = harness({ __IG_BRANCH_DIFF__: { branch: "feature", otherBranch: null } });
    // The bundle reads __IG_BRANCH_DIFF__ from window; without it the comparison is two branches.
    h.branchDiff.files = [{ path: "new.txt", status: "added", staged: false }, { path: "b.txt", oldPath: "a.txt", status: "renamed", staged: false }];
    h.branchDiff.swapped = true;
    expect(h.getBranchDiffShownFiles().map((f: any) => f.status)).toEqual(["added", "renamed"]);
    // Default (GitVcsOptions.SWAP_SIDES_IN_COMPARE_BRANCHES = false): working tree → branch.
    h.branchDiff.swapped = false;
    expect(h.getBranchDiffShownFiles().map((f: any) => [f.status, f.path, f.oldPath])).toEqual([
      ["deleted", "new.txt", undefined],
      ["renamed", "a.txt", "b.txt"],
    ]);
  });
});

describe("references tooltip (TooltipReferencesPanel / GitRefManager labels comparator, B.14)", () => {
  it("orders HEAD, the current branch, main, origin/main, local, remote, tags", () => {
    const h = harness();
    h.state.currentBranch = "feature";
    const refs = [
      { name: "v1", type: "tag" }, { name: "origin/x", type: "remote" }, { name: "origin/main", type: "remote" },
      { name: "zeta", type: "local" }, { name: "main", type: "local" }, { name: "feature", type: "local" }, { name: "HEAD", type: "head" },
    ];
    expect(h.sortRefsForLabels(refs).map((ref: any) => ref.name)).toEqual(["HEAD", "feature", "main", "origin/main", "zeta", "origin/x", "v1"]);
  });
});

describe("collapsed linear branches (CollapsedActionManager.LINEAR_EXPAND_CASE)", () => {
  it("a click on one dotted edge shows only that fragment", () => {
    const commits = Array.from({ length: 30 }, (_, i) => commit(`c${i}`, i < 29 ? [`c${i + 1}`] : []));
    const collapsed = collapseLinearBranches(commits as any);
    const [fragment] = [...collapsed.fragments!.keys()];
    expect(collapsed.hidden.size).toBeGreaterThan(0);
    const expanded = expandCollapsedFragment(collapsed, fragment);
    expect(expanded.hidden.size).toBe(collapsed.hidden.size - collapsed.fragments!.get(fragment)!.length);
    expect([...expanded.dotted.values()].flat()).not.toContain(fragment.split(">")[1]);
    const rows = GraphBuilder.buildGraph(commits as any, { collapsed });
    const dotted = rows.flatMap((row: any) => row.graphRow.lines).filter((line: any) => line.dotted);
    expect(dotted.every((line: any) => line.fragment === fragment)).toBe(true);
  });
});

describe("GitService (B5)", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const repo = () => {
    const dir = mkdtempSync(join(tmpdir(), "ig-b5-"));
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.name", "Me");
    git(dir, "config", "user.email", "me@x");
    git(dir, "config", "commit.gpgsign", "false");
    const commitFile = (name: string, message: string, author = "Me <me@x>") => {
      writeFileSync(join(dir, name), `${message}\n`);
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", message, "--author", author);
    };
    return { dir, commitFile };
  };

  it("short hashes have VcsLogUtil.SHORT_HASH_LENGTH (8) characters (LV-19)", async () => {
    const { dir, commitFile } = repo();
    commitFile("a.txt", "one");
    const { commits } = await new GitService(dir).getCommitDetail("HEAD");
    expect(commits[0].shortHash).toBe(commits[0].hash.slice(0, 8));
  });

  it("containing branches include HEAD and follow the labels order (LV-20)", async () => {
    const { dir, commitFile } = repo();
    commitFile("a.txt", "one");
    git(dir, "branch", "zeta");
    git(dir, "branch", "alpha");
    git(dir, "checkout", "-q", "-b", "feature");
    const branches = await new GitService(dir).getBranchesContaining(git(dir, "rev-parse", "HEAD"));
    expect(branches).toEqual(["HEAD", "feature", "main", "alpha", "zeta"]);
  });

  it("a merge commit: the merged conflicts and the changes to each parent (LV-04)", async () => {
    const { dir, commitFile } = repo();
    commitFile("base.txt", "base");
    git(dir, "checkout", "-q", "-b", "side");
    commitFile("side.txt", "side");
    git(dir, "checkout", "-q", "main");
    commitFile("main.txt", "main");
    git(dir, "merge", "-q", "--no-edit", "side");
    const service = new GitService(dir);
    const parents = git(dir, "rev-parse", "HEAD^1", "HEAD^2").split("\n");
    const merge = await service.getMergeCommitChanges(git(dir, "rev-parse", "HEAD"), parents);
    expect(merge.files).toEqual([]);
    expect(merge.changesToParents.map((entry) => entry.files.map((file) => file.path))).toEqual([["side.txt"], ["main.txt"]]);
  });

  it("my branches: every exclusive commit is by the current author (Show My Branches)", async () => {
    const { dir, commitFile } = repo();
    commitFile("a.txt", "base");
    git(dir, "checkout", "-q", "-b", "mine");
    commitFile("m.txt", "mine");
    git(dir, "checkout", "-q", "-b", "theirs", "main");
    commitFile("t.txt", "theirs", "Other <o@x>");
    git(dir, "checkout", "-q", "-b", "mixed", "main");
    commitFile("y.txt", "my part");
    commitFile("x.txt", "other", "Other <o@x>");
    const mine = await new GitService(dir).getMyBranches();
    expect(mine).toEqual(["mine"]);
  });
});
