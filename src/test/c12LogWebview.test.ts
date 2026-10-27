import { describe, expect, it, vi } from "vitest";
import * as compareFilterModule from "../webview/git-log/compareFilter";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { GraphBuilder, collapseLinearBranches, expandCollapsedFragment } from "../git/GraphBuilder";

// C12: the branches pane of a log of several roots (BranchesTree: the refs of every repository,
// " (alpha)" for a ref of only some), its Group By menu, and the Update Info Log tab.
const script = ts.transpileModule(
  readFileSync(resolve(__dirname, "../webview/git-log/index.tsx"), "utf8") + `
    render = renderBranchTree = renderOperationBanner = renderBranchesContaining = updateAuthorDropdown =
      renderStashSection = renderLoading = showError = renderCommitDetail = () => {};
    globalThis.testApi = {
      state, branchesPane, buildBranchTree, renderTreeNode, renderToolWindowTabs, showBranchesGroupByMenu, showBranchesSettingsMenu, persistUiState,
      tabs: () => viewTabs, active: () => activeViewId,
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
  const setState = vi.fn();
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
    acquireVsCodeApi: () => ({ postMessage, getState: () => (globals.__state as any) ?? null, setState }),
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  runInNewContext(script, context);
  return {
    ...context.testApi, postMessage, setState,
    message: (msg: any) => windowListeners.get("message")!({ data: msg }),
    sent: (type: string) => postMessage.mock.calls.map(([m]) => m).filter((m) => m.type === type),
  };
}


const branch = (name: string, remote?: string) => ({ name, remote, current: false, hash: "h" + name } as any);
const repositories = [
  { root: "/w/alpha", branches: [branch("main"), branch("only-alpha"), branch("origin/main", "origin")], tags: [{ name: "v1-alpha", hash: "t1" }], current: "main" },
  { root: "/w/beta", branches: [branch("main"), branch("only-beta"), branch("origin/main", "origin")], tags: [], current: "only-beta" },
];

function flatten(nodes: any[]): any[] {
  return nodes.flatMap((node) => [node, ...flatten(node.children ?? [])]);
}

describe("branches pane of several roots, not grouped by repository", () => {
  it("lists every repository's refs once; a ref of only some repositories names them", () => {
    const h = harness();
    h.branchesPane.repositories = repositories;
    h.branchesPane.workspaceRoot = "/w/alpha";
    h.branchesPane.groupByRepository = false;
    h.state.branches = repositories[0].branches;
    h.state.tags = repositories[0].tags;
    const refs = flatten(h.buildBranchTree()).filter((node) => node.kind === "ref");
    expect(refs.map((node) => `${node.refKind}:${node.refName}`).sort()).toEqual(
      ["local:main", "local:only-alpha", "local:only-beta", "remote:origin/main", "tag:v1-alpha"]);
    const onlyBeta = refs.find((node) => node.refName === "only-beta");
    // Its actions run in beta, the only repository having it; current there.
    expect(onlyBeta).toMatchObject({ root: "/w/beta", repos: ["/w/beta"], current: true });
    expect(refs.find((node) => node.refName === "main")).toMatchObject({ root: "/w/alpha", repos: ["/w/alpha", "/w/beta"] });
    expect(h.renderTreeNode(onlyBeta, 1, "")).toContain('<span class="tree-node-repos"> (beta)</span>');
    expect(h.renderTreeNode(refs.find((node) => node.refName === "main"), 1, "")).not.toContain("tree-node-repos");
  });

  it("Group By: Directory, and Repository with several repositories; Branches Pane Settings keep Show Tags", () => {
    const h = harness();
    h.branchesPane.repositories = repositories;
    h.showBranchesGroupByMenu(0, 0);
    expect(h.menus().map((item: any) => item.label)).toEqual(["Directory", "Repository"]);
    h.showBranchesSettingsMenu(0, 0);
    expect(h.menus().map((item: any) => item.label)).not.toContain("Group by Directory");
    expect(h.menus().map((item: any) => item.label)).toContain("Show Tags");
    h.branchesPane.repositories = [];
    h.showBranchesGroupByMenu(0, 0);
    expect(h.menus().map((item: any) => item.label)).toEqual(["Directory"]);
  });
});

describe("GitUpdateInfoAsLog: the Update Info tab", () => {
  it("opens unselected after an update, View Commits selects the same tab", () => {
    const h = harness();
    const filter = { branch: ["a..b"] };
    h.message({ type: "open-update-info-tab", filter, title: "Update Info: 10/20/26, 2:15 AM", select: false });
    expect(h.tabs().map((tab: any) => tab.title)).toEqual([undefined, "Update Info: 10/20/26, 2:15 AM"]);
    expect(h.active()).toBe("log");
    expect(h.renderToolWindowTabs()).toContain(">Update Info: 10/20/26, 2:15 AM<");
    h.message({ type: "open-update-info-tab", filter, title: "Update Info: 10/20/26, 2:15 AM", select: true });
    expect(h.tabs()).toHaveLength(2);
    expect(h.active()).toBe(h.tabs()[1].id);
  });
});

describe("VcsLogTabsManager.createTabs: the extra Log tabs come back", () => {
  it("restores the tabs with filters and one without; saves the Log tabs but not Update Info", () => {
    const h = harness({ __state: { logTabs: [{ branch: ["main"] }, {}, {}, { paths: ["src"] }] } });
    expect(h.tabs().map((tab: any) => tab.id)).toEqual(["log", "log-1", "log-2", "log-3"]);
    h.message({ type: "open-update-info-tab", filter: { branch: ["a..b"] }, title: "Update Info: x", select: true });
    h.persistUiState();
    const saved = h.setState.mock.calls.at(-1)[0];
    expect(saved.logTabs).toEqual([{ branch: ["main"] }, {}, { paths: ["src"] }]);
  });
});
