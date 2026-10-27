import { describe, expect, it, vi } from "vitest";
import * as compareFilterModule from "../webview/git-log/compareFilter";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { GraphBuilder, collapseLinearBranches, expandCollapsedFragment } from "../git/GraphBuilder";
import { messageCommitHashes } from "../git/commitMessageHashes";

// D20 #1: a commit row is its repository and hash (VcsLogUtil.getRoot). The repository goes with
// the request for the row's details, comes back with them and stays with every action taken
// from the details afterwards — in the Compare panel (whose rows are not in state.commits), for
// a row not loaded yet, and whatever order the answers arrive in.
const script = ts.transpileModule(
  readFileSync(resolve(__dirname, "../webview/git-log/index.tsx"), "utf8") + `
    render = renderBranchTree = renderOperationBanner = renderBranchesContaining = updateAuthorDropdown =
      renderStashSection = renderLoading = showError = renderCommitDetail = renderVisible = renderCommitList = () => {};
    globalThis.testApi = {
      state, vscode, selectCompareCommit, selectCommit, showFileContextMenu, activateComparePane,
      openCommitFirstDiff: typeof openCommitFirstDiff === "function" ? openCommitFirstDiff : undefined,
      showCompareCommitContextMenu: typeof showCompareCommitContextMenu === "function" ? showCompareCommitContextMenu : undefined,
      messageCommitHashes: typeof messageCommitHashes === "function" ? messageCommitHashes : undefined,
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
    setAttribute() {}
    getAttribute() { return null; }
    appendChild() {}
    querySelectorAll() { return []; }
    querySelector() { return null; }
    addEventListener() {}
    getBoundingClientRect() { return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }; }
    remove() {}
    focus() {}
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
  const sent = () => postMessage.mock.calls.map(([message]) => message);
  return {
    ...context.testApi, postMessage, sent,
    message: (msg: any) => windowListeners.get("message")!({ data: msg }),
    ofType: (type: string) => sent().filter((message) => message.type === type),
    /** Runs the item of the last context menu with this label. */
    menuAction: (label: string) => {
      const item = (context.testApi.menus() ?? []).find((candidate: any) => candidate.label === label);
      if (!item) throw new Error(`no menu item ${label}`);
      item.action();
    },
  };
}

const commit = (hash: string, root?: string, parents: string[] = []) => ({
  hash, shortHash: hash.slice(0, 8), ...(root ? { root } : {}), parents, refs: [], subject: `${hash.slice(0, 4)} in ${root}`, body: "",
  authorName: "T", authorEmail: "t@e.com", authorTimestamp: 1, commitTimestamp: 1,
} as any);
const H1 = "1111111111111111111111111111111111111111";
const H2 = "2222222222222222222222222222222222222222";
const H3 = "3333333333333333333333333333333333333333";
const A = "/w/a";
const B = "/w/b";
const FILES = [{ path: "f.txt", status: "modified" }, { path: "g.txt", status: "modified" }];
/** The answer of an extension that does not name the repository (as S20's did). */
const detail = (request: any, root?: string) => ({
  type: "commit-detail-loaded", commit: commit(request.hash), files: FILES, requestId: request.requestId, ...(root ? { root } : {}),
});

function comparePanel() {
  const h = harness({ __IG_COMPARE__: { branch: "main", otherBranch: "feature" } });
  h.message({
    type: "compare-branch-commits-loaded", branch: "main", otherBranch: "feature", currentBranch: "feature",
    onlyInBranch: [commit(H1, A), commit(H1, B), commit(H3, B)], onlyInOther: [commit(H2, A), commit(H2, B)], roots: [A, B],
  });
  return h;
}

/** The detail-area actions of the Compare panel's changes (their messages name a commit). */
const DETAIL_ACTIONS = ["Show Diff", "Compare with Local", "Open Repository Version", "Get from Revision", "Revert Selected Changes", "Cherry-Pick Selected Changes"];

describe("D20: Compare panel details keep the row's repository", () => {
  it("b's row: the request names b, the details keep b without the answer naming it, and every detail action acts in b", () => {
    const h = comparePanel();
    h.selectCompareCommit("top", H1, undefined, B);
    const request = h.ofType("fetch-commit-detail").at(-1);
    expect(request).toMatchObject({ hash: H1, repositoryRoot: B });
    h.message(detail(request));
    expect(h.state.selectedCommit?.root).toBe(B);
    for (const label of DETAIL_ACTIONS) {
      h.postMessage.mockClear();
      h.showFileContextMenu({ clientX: 0, clientY: 0 }, H1, "f.txt", undefined, "modified", { paths: ["f.txt"], total: 2, singleCommit: true });
      h.menuAction(label);
      expect(h.sent(), label).toEqual([expect.objectContaining({ hash: H1, repositoryRoot: B })]);
    }
  });

  it("the answer naming the repository is kept as well", () => {
    const h = comparePanel();
    h.selectCompareCommit("top", H1, undefined, B);
    h.message(detail(h.ofType("fetch-commit-detail").at(-1), B));
    expect(h.state.selectedCommit?.root).toBe(B);
    h.vscode.postMessage({ type: "extract-changes-from-commit", hash: H1, filePaths: ["f.txt"] });
    expect(h.ofType("extract-changes-from-commit").at(-1)).toMatchObject({ repositoryRoot: B });
  });

  it("answers of both panes arriving in reverse order leave each pane with its own row's repository", () => {
    const h = comparePanel();
    h.selectCompareCommit("top", H1, undefined, B);
    const top = h.ofType("fetch-commit-detail").at(-1);
    h.selectCompareCommit("bottom", H2, undefined, A);
    const bottom = h.ofType("fetch-commit-detail").at(-1);
    h.message(detail(bottom));
    h.message(detail(top));
    h.activateComparePane("top");
    expect(h.state.selectedCommit).toMatchObject({ hash: H1, root: B });
    h.vscode.postMessage({ type: "open-file-readonly", hash: H1, filePath: "f.txt" });
    expect(h.ofType("open-file-readonly").at(-1)).toMatchObject({ repositoryRoot: B });
    h.activateComparePane("bottom");
    expect(h.state.selectedCommit).toMatchObject({ hash: H2, root: A });
    h.vscode.postMessage({ type: "open-file-readonly", hash: H2, filePath: "f.txt" });
    expect(h.ofType("open-file-readonly").at(-1)).toMatchObject({ repositoryRoot: A });
  });

  it("Show Diff (double-click) of b's row while its details load opens b's diff, without selecting a's row", () => {
    const h = comparePanel();
    h.selectCompareCommit("top", H1, undefined, B);
    const request = h.ofType("fetch-commit-detail").at(-1);
    h.openCommitFirstDiff(H1, B);
    // a's row of the same hash is not selected nor asked for.
    expect(h.state.compare.panes.top).toMatchObject({ selectedHash: H1, selectedRoot: B });
    expect(h.ofType("fetch-commit-detail").every((message: any) => message.repositoryRoot === B)).toBe(true);
    h.message(detail(request));
    expect(h.ofType("open-diff").at(-1)).toMatchObject({ hash: H1, filePath: "f.txt", repositoryRoot: B });
  });

  it("the commit menu of b's row acts in b (Show Diff, Compare with Local, Show Commit Details)", () => {
    const h = comparePanel();
    h.selectCompareCommit("top", H1, undefined, B);
    h.message(detail(h.ofType("fetch-commit-detail").at(-1)));
    h.showCompareCommitContextMenu({ clientX: 0, clientY: 0 }, H1, B);
    h.menuAction("Compare with Local");
    expect(h.ofType("compare-with-local").at(-1)).toMatchObject({ hash: H1, repositoryRoot: B });
    h.menuAction("Show Commit Details");
    expect(h.ofType("fetch-commit-detail").at(-1)).toMatchObject({ hash: H1, repositoryRoot: B });
    expect(h.state.compare.panes.top).toMatchObject({ selectedHash: H1, selectedRoot: B });
  });
});

describe("D20: Log of two clones — a selection waiting for its commit keeps the repository", () => {
  const log = () => {
    const h = harness();
    h.state.logRoots = [{ path: A, name: "a", color: 0 }, { path: B, name: "b", color: 1 }];
    h.state.commits = [commit(H1, A), commit(H1, B)];
    h.state.allCommits = h.state.commits;
    return h;
  };

  it("Show in Git Log of b's commit not loaded yet: the request names b, and b's row is the one selected when it arrives", () => {
    const h = log();
    h.message({ type: "select-commit", hash: H3, root: B });
    const request = h.ofType("fetch-commit-detail").at(-1);
    expect(request).toMatchObject({ hash: H3, repositoryRoot: B });
    // The rows of both clones arrive, a's first; then the details (an answer without the root).
    h.state.commits = [commit(H3, A), commit(H3, B), commit(H1, A), commit(H1, B)];
    h.message(detail(request));
    expect(h.state.selectedCommit).toMatchObject({ hash: H3, root: B });
    expect(h.state.selectedIndex).toBe(1);
    expect(h.ofType("fetch-branches-containing").at(-1)).toMatchObject({ hash: H3, repositoryRoot: B });
    h.vscode.postMessage({ type: "revert-commit", hash: H3 });
    expect(h.ofType("revert-commit").at(-1)).toMatchObject({ repositoryRoot: B });
  });

  it("an answer naming the repository resolves a selection that did not know it", () => {
    const h = log();
    h.message({ type: "select-commit", hash: H3 });
    h.state.commits = [commit(H3, A), commit(H3, B)];
    h.message(detail(h.ofType("fetch-commit-detail").at(-1), B));
    expect(h.state.selectedCommit).toMatchObject({ hash: H3, root: B });
    expect(h.state.selectedIndex).toBe(1);
  });

  it("branches containing the commit are kept per row", () => {
    const h = log();
    h.selectCommit(H1, B);
    h.message({ type: "branches-containing-loaded", hash: H1, branches: ["in-a"], root: A });
    h.message({ type: "branches-containing-loaded", hash: H1, branches: ["in-b"], root: B });
    expect(h.state.branchesContaining[`${B}\u0000${H1}`]).toEqual(["in-b"]);
    expect(h.state.branchesContaining[`${A}\u0000${H1}`]).toEqual(["in-a"]);
  });

  it("a refresh that drops b's row does not move the selection to a's row of the hash", () => {
    const h = log();
    h.selectCommit(H1, B);
    h.message({ type: "git-log-loaded", commits: [commit(H1, A)], hasMore: false });
    expect(h.state.selectedCommit).toBeNull();
  });
});

describe("D20: one rule for the commits a message names", () => {
  it("the webview and the extension extract the same commits", () => {
    const h = harness();
    const corpus: any[] = [
      { type: "cherry-pick", hash: H1 },
      { type: "cherry-pick-multiple", hashes: [H1, H2.slice(0, 7)] },
      { type: "compare-two-commits", hash1: H1, hash2: H2 },
      { type: "open-diff", filePath: "f", leftRef: `${H1}^`, rightRef: H2 },
      { type: "open-diff", filePath: "f", leftRef: "__empty__", rightRef: "__working__" },
      { type: "open-diffs", title: "t", diffs: [{ filePath: "f", leftRef: `${H1}~2`, rightRef: H3 }] },
      { type: "execute-interactive-rebase", onto: H3, entries: [{ action: "pick", hash: H1 }, { action: "drop", hash: H2 }] },
      { type: "checkout-branch", name: H2 },
      { type: "checkout-branch", name: "feature" },
      { type: "checkout-branch", name: "deadbeef" },
      { type: "create-branch", name: "x", from: "main" },
      { type: "reset-head-with-mode", revision: "HEAD~1", mode: "mixed" },
      { type: "create-tag-with-options", name: "t", commit: H3.slice(0, 10), force: false },
      { type: "commit-amend-specific", targetHash: H1 },
      { type: "execute-push", remote: "o", branch: "b", force: false, setUpstream: false, upToHash: H2 },
      { type: "copy-to-clipboard", text: H1 },
    ];
    for (const message of corpus) expect(h.messageCommitHashes(message), JSON.stringify(message)).toEqual(messageCommitHashes(message));
    expect(messageCommitHashes(corpus[6])).toEqual([H3, H1, H2]);
    expect(messageCommitHashes(corpus[8])).toEqual([]);
  });
});

/**
 * Random sequences over the Compare panel and the Log of two clones sharing every hash: rows
 * selected in either pane or repository, answers delivered late, out of order or never, panes
 * switched, rows of a commit not loaded yet, and actions taken from the details. Invariants:
 * - the details shown are the selected row's: same hash and repository;
 * - every message naming the shown commit names the shown row's repository.
 */
describe("D20: random sequences keep each row's repository", () => {
  const random = (seed: number) => () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const pick = <T,>(rand: () => number, items: T[]): T => items[Math.floor(rand() * items.length)];
  const HASHES = [H1, H2, H3];

  for (let run = 0; run < 60; run++) {
    it(`Compare panel sequence ${run}`, () => {
      const rand = random(1000 + run);
      const h = harness({ __IG_COMPARE__: { branch: "main", otherBranch: "feature" } });
      const rows = { top: [commit(H1, A), commit(H1, B), commit(H3, B)], bottom: [commit(H2, B), commit(H2, A), commit(H3, A)] };
      h.message({
        type: "compare-branch-commits-loaded", branch: "main", otherBranch: "feature", currentBranch: "feature",
        onlyInBranch: rows.top, onlyInOther: rows.bottom, roots: [A, B],
      });
      const pending: any[] = [];
      const selected: Record<string, { hash: string; root: string } | undefined> = {};
      for (let step = 0; step < 30; step++) {
        const op = rand();
        if (op < 0.35) {
          const pane = pick(rand, ["top", "bottom"] as const);
          const row = pick(rand, rows[pane]);
          h.selectCompareCommit(pane, row.hash, undefined, row.root);
          selected[pane] = { hash: row.hash, root: row.root };
          pending.push({ request: h.ofType("fetch-commit-detail").at(-1), root: row.root });
        } else if (op < 0.65 && pending.length > 0) {
          // An answer, in any order, naming its repository or not (an older extension).
          const [answer] = pending.splice(Math.floor(rand() * pending.length), 1);
          h.message(detail(answer.request, rand() < 0.5 ? answer.root : undefined));
        } else if (op < 0.75) {
          const pane = pick(rand, ["top", "bottom"] as const);
          h.activateComparePane(pane);
        } else {
          const shown = h.state.selectedCommit;
          if (!shown || h.state.detailLoading) continue;
          h.postMessage.mockClear();
          h.showFileContextMenu({ clientX: 0, clientY: 0 }, shown.hash, "f.txt", undefined, "modified", { paths: ["f.txt"], total: 2, singleCommit: true });
          h.menuAction(pick(rand, DETAIL_ACTIONS));
          for (const message of h.sent()) expect(message.repositoryRoot, JSON.stringify(message)).toBe(shown.root);
        }
        const active = h.state.compare.activePane;
        const shown = h.state.selectedCommit;
        if (shown) {
          expect({ hash: shown.hash, root: shown.root }).toEqual(selected[active]);
          expect(h.state.compare.panes[active]).toMatchObject({ selectedHash: shown.hash, selectedRoot: shown.root });
        }
        for (const message of h.ofType("fetch-commit-detail")) expect(message.repositoryRoot).toMatch(/^\/w\/[ab]$/);
      }
    });
  }

  for (let run = 0; run < 60; run++) {
    it(`Log sequence ${run}`, () => {
      const rand = random(5000 + run);
      const h = harness();
      h.state.logRoots = [{ path: A, name: "a", color: 0 }, { path: B, name: "b", color: 1 }];
      const all = HASHES.flatMap((hash) => [commit(hash, A), commit(hash, B)]);
      h.state.commits = all.filter(() => rand() < 0.7);
      h.state.allCommits = h.state.commits;
      let want: { hash: string; root: string } | undefined;
      let latest: any;
      const pending: any[] = [];
      for (let step = 0; step < 30; step++) {
        const op = rand();
        if (op < 0.3) {
          // Click a loaded row, or the extension selects a row that may not be loaded yet.
          const row = rand() < 0.5 && h.state.commits.length > 0 ? pick(rand, h.state.commits) : pick(rand, all);
          if (h.state.commits.includes(row)) h.selectCommit(row.hash, row.root);
          else h.message({ type: "select-commit", hash: row.hash, root: row.root });
          want = { hash: row.hash, root: row.root };
          latest = h.ofType("fetch-commit-detail").at(-1);
          expect(latest).toMatchObject({ hash: row.hash, repositoryRoot: row.root });
          pending.push({ request: latest, root: row.root });
        } else if (op < 0.6 && pending.length > 0) {
          const [answer] = pending.splice(Math.floor(rand() * pending.length), 1);
          h.message(detail(answer.request, rand() < 0.5 ? answer.root : undefined));
        } else if (op < 0.7) {
          // The rows reload (some rows come and go; a selected row that is gone is unselected).
          h.state.commits = all.filter(() => rand() < 0.8);
          h.message({ type: "git-log-loaded", commits: h.state.commits, hasMore: false });
          if (want && !h.state.selectedCommit && !h.state.requestedCommitDetailHash) want = undefined;
        } else {
          const shown = h.state.selectedCommit;
          if (!shown || h.state.detailLoading) continue;
          h.postMessage.mockClear();
          h.showFileContextMenu({ clientX: 0, clientY: 0 }, shown.hash, "f.txt", undefined, "modified", { paths: ["f.txt"], total: 2, singleCommit: true });
          h.menuAction(pick(rand, [...DETAIL_ACTIONS, "Edit Source", "History Up to Here"]));
          for (const message of h.sent()) expect(message.repositoryRoot, JSON.stringify(message)).toBe(shown.root);
        }
        const shown = h.state.selectedCommit;
        if (shown) {
          expect(shown.root).toBeDefined();
          if (want) expect({ hash: shown.hash, root: shown.root }).toEqual(want);
          const row = h.state.commits[h.state.selectedIndex];
          if (row) expect({ hash: row.hash, root: row.root }).toEqual({ hash: shown.hash, root: shown.root });
        }
      }
    });
  }
});
