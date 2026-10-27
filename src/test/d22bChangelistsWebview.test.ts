import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as commitMessageReformat from "../git/commitMessageReformat";
import * as pathRecord from "../utils/pathRecord";

// D22-B part 2, the Commit view's side: a file with lines in several changelists has a row under
// each changelist node (ChangeListChange). The changelist of the row (or node) the user picked is
// what Rollback, Shelve, Create Patch, Copy as Patch and Move act on; only that row is selected.
// The real webview script, with a small DOM.

const script = ts.transpileModule(
  readFileSync(resolve(__dirname, "../webview/commit-panel/index.tsx"), "utf8") + `
    globalThis.testApi = { state, selectFileRow, selectedChangelistsOf, treeSelectionChangelists, nodeChangelist };
  `,
  { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } },
).outputText;

function createHarness() {
  const document: any = {
    activeElement: null,
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  const row = (path: string, changelist: string) => {
    const result: any = {
      dataset: { path, staged: "false", changelist },
      classList: { toggle: vi.fn(), add: vi.fn(), remove: vi.fn() },
      setAttribute: vi.fn(), tabIndex: -1,
      closest: () => null,
      focus: vi.fn(), scrollIntoView: vi.fn(),
    };
    return result;
  };
  const element: any = () => ({ dataset: {}, style: {}, classList: { toggle: vi.fn(), add: vi.fn(), remove: vi.fn() }, setAttribute: vi.fn(), appendChild: vi.fn(), addEventListener: vi.fn(), querySelectorAll: () => [], querySelector: () => null });
  document.createElement = element;
  document.body = element();
  const context: any = {
    exports: {}, document,
    window: { innerHeight: 800, innerWidth: 500, setTimeout: vi.fn(), clearTimeout: vi.fn(), addEventListener: () => undefined },
    acquireVsCodeApi: () => ({ postMessage: vi.fn(), getState: () => null, setState: vi.fn() }),
    setTimeout: vi.fn(), clearTimeout: vi.fn(),
    require: (name: string) => {
      if (name === "../../git/commitMessageReformat") return commitMessageReformat;
      if (name === "../../utils/pathRecord") return pathRecord;
      throw new Error(`Unexpected import ${name}`);
    },
  };
  runInNewContext(script, context);
  const api = context.testApi;
  api.state.changelistMode = true;
  api.state.unstaged = [{ path: "f.txt", status: "modified", staged: false }, { path: "g.txt", status: "modified", staged: false }];
  api.state.changelists = [
    { id: "default", name: "Changes", files: ["f.txt", "g.txt"], isDefault: true },
    { id: "other", name: "Other", files: [], isDefault: false, partial: ["f.txt"] },
  ];
  const rows = [row("f.txt", "default"), row("g.txt", "default"), row("f.txt", "other")];
  const container: any = {
    querySelectorAll: (selector: string) => (selector === ".file-item" ? rows : []),
    contains: () => true,
  };
  const selected = (target: any) => target.classList.toggle.mock.calls.filter(([name]: any[]) => name === "selected").at(-1)?.[1];
  return { ...api, rows, container, selected };
}

describe("D22-B part 2: the changelist of the rows picked (Commit view webview)", () => {
  it("the row under Other: Other's lines, and only that row is selected", () => {
    const h = createHarness();
    const [ownRow, , otherRow] = h.rows;
    h.selectFileRow(h.container, otherRow, "f.txt", false, false);
    expect(h.treeSelectionChangelists(["f.txt"])).toEqual({ "f.txt": ["other"] });
    expect(h.selected(otherRow)).toBe(true);
    expect(h.selected(ownRow), "the row under Changes is not selected").toBe(false);
  });

  it("the row under the file's own changelist: its lines; both rows (Ctrl+click): both changelists", () => {
    const h = createHarness();
    const [ownRow, , otherRow] = h.rows;
    h.selectFileRow(h.container, ownRow, "f.txt", false, false);
    expect(h.treeSelectionChangelists(["f.txt"])).toEqual({ "f.txt": ["default"] });
    h.selectFileRow(h.container, otherRow, "f.txt", false, false, { additive: true });
    expect(h.treeSelectionChangelists(["f.txt"])).toEqual({ "f.txt": ["default", "other"] });
    h.selectFileRow(h.container, ownRow, "f.txt", false, false, { additive: true });
    expect(h.treeSelectionChangelists(["f.txt"]), "Ctrl+click again deselects that row only").toEqual({ "f.txt": ["other"] });
  });

  it("a changelist node (or a folder in it) selected: that changelist; a file in one changelist: nothing to narrow", () => {
    const h = createHarness();
    h.state.selectedNodeKey = "group:cl:other";
    expect(h.treeSelectionChangelists(["f.txt", "g.txt"])).toEqual({ "f.txt": ["other"] });
    h.state.selectedNodeKey = "dir:cl:other:src";
    expect(h.nodeChangelist(h.state.selectedNodeKey)).toBe("other");
    expect(h.selectedChangelistsOf(["g.txt"])).toBeUndefined();
  });
});
