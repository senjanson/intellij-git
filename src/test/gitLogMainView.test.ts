import { describe, expect, it, vi } from "vitest";
import * as compareFilterModule from "../webview/git-log/compareFilter";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { GraphBuilder, collapseLinearBranches } from "../git/GraphBuilder";

// Runs the Git Log webview with the real commit list, keyboard and filter code;
// only the surfaces this suite does not inspect are stubbed.
const script = ts.transpileModule(
  readFileSync(resolve(__dirname, "../webview/git-log/index.tsx"), "utf8") + `
    render = renderBranchTree = renderOperationBanner = renderBranchesContaining = updateAuthorDropdown =
      renderStashSection = renderLoading = showError = renderCommitDetail = () => {};
    globalThis.testApi = {
      state, renderCommitList, applyTextFilter, formatDate, formatDetailDate, getBranchFilterText,
      setLinearBranchesCollapsed, showGraphOptionsMenu,
      setRender: (fn) => { render = fn; },
      menus: () => lastMenu,
    };
  `,
  { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } },
).outputText.replace(
  "function showContextMenu(",
  "let lastMenu = null;\nfunction showContextMenu(x, y, items) { lastMenu = items; }\nfunction _unusedShowContextMenu(",
);

function harness() {
  const elements = new Map<string, any>();
  const windowListeners = new Map<string, (event: any) => void>();
  const postMessage = vi.fn();
  class Element {
    id = "";
    isConnected = true;
    hidden = false;
    style: Record<string, string> = {};
    dataset: Record<string, string> = {};
    children: Element[] = [];
    events = new Map<string, (event: any) => void>();
    clientHeight = 240;
    scrollTop = 0;
    value = "";
    private markup = "";
    get innerHTML() { return this.markup; }
    set innerHTML(html: string) {
      this.markup = html;
      for (const [, id] of html.matchAll(/id="([^"]+)"/g)) {
        const child = new Element();
        child.id = id;
        elements.set(id, child);
        this.children.push(child);
      }
    }
    setAttribute() {}
    removeAttribute() {}
    getAttribute() { return null; }
    appendChild(child: Element) { this.children.push(child); }
    prepend() {}
    querySelectorAll() { return []; }
    querySelector() { return null; }
    addEventListener(type: string, cb: (e: any) => void) { this.events.set(type, cb); }
    getBoundingClientRect() { return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }; }
    focus() {}
    select() {}
    remove() { this.isConnected = false; }
    classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  }
  const document: any = {
    activeElement: null,
    getElementById: (id: string) => elements.get(id) ?? null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => new Element(),
    body: new Element(),
    documentElement: { clientWidth: 1000, clientHeight: 800 },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const commitList = new Element();
  commitList.id = "commit-list";
  elements.set("commit-list", commitList);
  const context: any = {
    exports: {}, document, HTMLElement: Element, Event: class {}, CSS: { escape: (value: string) => value },
    getComputedStyle: () => ({ fontFamily: "sans-serif" }),
    Intl,
    require: (name: string) => {
      if (name === "../../git/GraphBuilder") return { GraphBuilder, collapseLinearBranches };
      if (name === "./compareFilter") return compareFilterModule;
      throw new Error(`Unexpected runtime dependency: ${name}`);
    },
    window: { addEventListener: (type: string, cb: (e: any) => void) => windowListeners.set(type, cb), setTimeout, clearTimeout },
    acquireVsCodeApi: () => ({ postMessage, getState: () => null, setState: vi.fn() }),
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  runInNewContext(script, context);
  return {
    ...context.testApi, postMessage, elements, commitList,
    message: (msg: any) => windowListeners.get("message")!({ data: msg }),
    keydown: (key: string, mods: Partial<KeyboardEvent> = {}) =>
      elements.get("virtual-scroll").events.get("keydown")({ key, preventDefault: () => {}, ...mods }),
  };
}

const commit = (hash: string, parents: string[] = [], timestamp = 1) => ({
  hash, shortHash: hash.slice(0, 8), parents, refs: [], subject: hash,
  body: "", authorName: "A", authorEmail: "a@x", authorTimestamp: timestamp, commitTimestamp: timestamp,
});
const chain = (count: number) =>
  Array.from({ length: count }, (_, i) => commit(`c${i}`, i < count - 1 ? [`c${i + 1}`] : []));

describe("Git Log main view (IntelliJ VcsLogGraphTable / VcsLogClassicFilterUi)", () => {
  it("an empty filter result ends in \"No commits matching filters\", not a lasting \"Loading commits…\" (LV-01)", () => {
    const h = harness();
    h.state.filter = { sortOrder: "date", text: "zzzz-no-such" };
    h.message({ type: "loading", loading: true });
    h.message({ type: "git-log-loaded", commits: [], hasMore: false });
    h.message({ type: "loading", loading: false });
    expect(h.commitList.innerHTML).toContain("No commits matching filters");
    expect(h.commitList.innerHTML).toContain("Reset filters");
    expect(h.commitList.innerHTML).not.toContain("Loading commits");
  });

  it("Home/End/PageUp/PageDown move the selection anchor, so Shift+Down extends from there (LV-14)", () => {
    const h = harness();
    h.message({ type: "git-log-loaded", commits: chain(40), hasMore: false });
    h.renderCommitList();
    h.keydown("ArrowDown");
    for (let i = 0; i < 16; i++) h.keydown("ArrowDown");
    h.keydown("End");
    h.keydown("Home");
    h.keydown("ArrowDown", { shiftKey: true });
    h.keydown("ArrowDown", { shiftKey: true });
    // The multi-selection holds rows (repository and hash): the hashes of the selected rows.
    const selectedHashes = () => [...h.state.selectedCommits].map((key: string) => key.slice(key.lastIndexOf("\u0000") + 1));
    expect(selectedHashes()).toEqual(["c0", "c1", "c2"]);
    h.keydown("PageDown");
    h.keydown("End", { shiftKey: true });
    expect(h.state.selectedCommits.size).toBe(40 - h.state.commits.findIndex((c: any) => c.hash === selectedHashes()[0]));
    expect(selectedHashes()).toContain("c39");
    expect(selectedHashes()).not.toContain("c0");
  });

  it("⌘F opens Go to Hash/Branch/Tag from the table (Vcs.Log.GoToRef)", () => {
    const h = harness();
    h.message({ type: "git-log-loaded", commits: chain(3), hasMore: false });
    h.renderCommitList();
    h.keydown("f", { metaKey: true });
    expect(h.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "go-to-hash-dialog" }));
  });

  it("the text filter applies on Enter only and remembers the text in its history (LV-13)", () => {
    const h = harness();
    h.setRender(() => {});
    h.state.filter = { sortOrder: "date" };
    h.applyTextFilter("engine", true);
    expect(h.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "fetch-log", filter: expect.objectContaining({ text: "engine" }) }));
    expect(h.state.textFilterHistory).toEqual(["engine"]);
    h.applyTextFilter("search", true);
    h.applyTextFilter("engine", true);
    expect(h.state.textFilterHistory).toEqual(["engine", "search"]);
    // A focus loss applies without recording.
    h.applyTextFilter("other", false);
    expect(h.state.textFilterHistory).toEqual(["engine", "search"]);
    for (const text of ["a", "b", "c", "d", "e", "f"]) h.applyTextFilter(text, true);
    expect(h.state.textFilterHistory).toHaveLength(5);
  });

  it("sorts By Commit Date by default; the menu offers By Commit Date, Topologically and the Branch Actions (LV-03)", () => {
    const h = harness();
    expect(h.state.filter.sortOrder).toBe("date");
    h.showGraphOptionsMenu({ setAttribute() {}, getBoundingClientRect: () => ({ left: 0, bottom: 0 }) });
    const labels = h.menus().map((item: any) => item.label);
    expect(labels).toEqual([
      "Sort", "By Commit Date", "Topologically", "Options", "First Parent", "No Merges",
      "Branch Actions", "Collapse Linear Branches", "Expand Linear Branches",
    ]);
    expect(h.menus()[1].checked).toBe(true);
  });

  it("Collapse Linear Branches hides rows but keeps paging by every loaded commit", () => {
    const h = harness();
    h.setRender(() => {});
    h.message({ type: "git-log-loaded", commits: chain(40), hasMore: true });
    h.setLinearBranchesCollapsed(true);
    expect(h.state.commits.map((c: any) => c.hash)).toEqual(["c0", "c39"]);
    expect(h.state.allCommits).toHaveLength(40);
    h.message({ type: "git-log-loaded", commits: [commit("d0")], hasMore: false, append: true });
    expect(h.state.allCommits).toHaveLength(41);
    expect(h.state.collapsedGraph).not.toBeNull();
    h.setLinearBranchesCollapsed(false);
    expect(h.state.commits).toHaveLength(41);
    // A reload starts expanded.
    h.setLinearBranchesCollapsed(true);
    h.message({ type: "git-log-loaded", commits: chain(5), hasMore: false });
    expect(h.state.collapsedGraph).toBeNull();
  });

  it("dates follow the locale (DateFormatUtil) and intellijGit.dateFormat (LV-17)", () => {
    const h = harness();
    const at = (y: number, m: number, d: number, hh: number, mm: number) => new Date(y, m - 1, d, hh, mm).getTime() / 1000;
    const old = at(2020, 10, 9, 14, 0);
    const expected = new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" }).format(new Date(old * 1000));
    expect(h.formatDate(old)).toBe(expected);
    expect(h.formatDetailDate(old)).toBe(new Intl.DateTimeFormat(undefined, { dateStyle: "short" }).format(new Date(old * 1000)));
    const now = new Date();
    const today = at(now.getFullYear(), now.getMonth() + 1, now.getDate(), 0, 1);
    if (Date.now() / 1000 - today > 3700) expect(h.formatDate(today)).toMatch(/^Today /);
    h.message({ type: "log-date-format", format: "iso" });
    expect(h.formatDate(old)).toBe("2020-10-09 14:00");
    h.message({ type: "log-date-format", format: "absolute" });
    expect(h.formatDate(today)).not.toMatch(/^Today/);
  });

  it("filter values are shown in full up to 20 characters, joined by | (MultipleValueFilterPopupComponent) (LV-05)", () => {
    const h = harness();
    h.state.filter = { branch: ["feature/search"] };
    expect(h.getBranchFilterText()).toBe("feature/search");
    h.state.filter = { branch: ["main", "feature/very-long-name"] };
    expect(h.getBranchFilterText()).toBe("main|feature/very-l…");
  });
});
