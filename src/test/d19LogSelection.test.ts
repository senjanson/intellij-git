import { describe, expect, it, vi } from "vitest";
import * as compareFilterModule from "../webview/git-log/compareFilter";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { GraphBuilder, collapseLinearBranches, expandCollapsedFragment } from "../git/GraphBuilder";

// A log (and a Compare panel) of several roots where two clones share a commit: a row is
// its repository and hash (VcsLogUtil.getRoot), so selecting, batch actions and the messages
// they send act on the rows picked, never on another repository's row of the same hash.
const script = ts.transpileModule(
  readFileSync(resolve(__dirname, "../webview/git-log/index.tsx"), "utf8") + `
    render = renderBranchTree = renderOperationBanner = renderBranchesContaining = updateAuthorDropdown =
      renderStashSection = renderLoading = showError = renderCommitDetail = renderVisible = () => {};
    globalThis.testApi = {
      state, vscode, showCommitContextMenu, selectCompareCommit,
      rowKey: typeof commitRowKey === "function" ? commitRowKey : (commit) => commit.hash,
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

const commit = (hash: string, root: string, parents: string[] = []) => ({
  hash, shortHash: hash.slice(0, 8), root, parents, refs: [], subject: `${hash} in ${root}`, body: "",
  authorName: "T", authorEmail: "t@e.com", authorTimestamp: 1, commitTimestamp: 1,
} as any);
const H1 = "1111111111111111111111111111111111111111";
const H2 = "2222222222222222222222222222222222222222";

describe("Log of two clones with a shared commit", () => {
  const setup = () => {
    const h = harness();
    const a1 = commit(H1, "/w/a");
    const b2 = commit(H2, "/w/b", [H1]);
    const b1 = commit(H1, "/w/b");
    h.state.logRoots = ["/w/a", "/w/b"];
    h.state.commits = [b2, a1, b1];
    h.state.allCommits = h.state.commits;
    // b's two rows are selected; a's row of the same hash is not.
    h.state.selectedCommit = b1;
    h.state.selectedCommits = new Set([h.rowKey(b2), h.rowKey(b1)]);
    return h;
  };

  it("the multi-selection is the rows picked: Cherry-Pick goes to b only, with b's commits", () => {
    const h = setup();
    h.showCommitContextMenu({ clientX: 0, clientY: 0 }, H1, "/w/b");
    const cherryPick = h.menus().find((item: any) => item.label === "Cherry-Pick");
    cherryPick.action();
    expect(h.sent("cherry-pick-multiple")).toEqual([
      expect.objectContaining({ type: "cherry-pick-multiple", hashes: [H1, H2], repositoryRoot: "/w/b" }),
    ]);
    // Editing actions are not disabled as "from different repositories".
    expect(h.menus().find((item: any) => item.label === "Drop Commits")?.disabled ?? false).toBe(false);
  });

  it("a batch message of the selected hashes carries the selected rows' repository", () => {
    const h = setup();
    h.vscode.postMessage({ type: "drop-commits", hashes: [H1, H2] });
    expect(h.sent("drop-commits")).toEqual([expect.objectContaining({ hashes: [H1, H2], repositoryRoot: "/w/b" })]);
  });

  it("the extension's select-commit with a root selects that repository's row", () => {
    const h = setup();
    h.state.selectedCommits.clear();
    h.message({ type: "select-commit", hash: H1, root: "/w/b" });
    expect(h.state.selectedCommit?.root).toBe("/w/b");
    h.message({ type: "select-commit", hash: H1, root: "/w/a" });
    expect(h.state.selectedCommit?.root).toBe("/w/a");
  });
});

describe("Compare panel of two clones with a shared commit", () => {
  it("selecting b's row loads b's commit and its actions carry b's root", () => {
    const h = harness({ __IG_COMPARE__: { branch: "main", otherBranch: "feature" } });
    h.message({
      type: "compare-branch-commits-loaded", branch: "main", otherBranch: "feature", currentBranch: "feature",
      onlyInBranch: [commit(H1, "/w/a"), commit(H1, "/w/b")], onlyInOther: [], roots: ["/w/a", "/w/b"],
    });
    h.selectCompareCommit("top", H1, undefined, "/w/b");
    expect(h.state.selectedCommit?.root).toBe("/w/b");
    expect(h.sent("fetch-commit-detail").at(-1)).toMatchObject({ hash: H1, repositoryRoot: "/w/b" });
    h.vscode.postMessage({ type: "compare-with-local", hash: H1 });
    expect(h.sent("compare-with-local").at(-1)).toMatchObject({ hash: H1, repositoryRoot: "/w/b" });
    expect(h.state.compare.panes.top).toMatchObject({ selectedHash: H1, selectedRoot: "/w/b" });
  });
});
