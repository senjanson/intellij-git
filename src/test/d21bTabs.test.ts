import { describe, expect, it, vi } from "vitest";

// D21b review N6: a file is open while any editor tab shows it — a text editor, either side of a
// diff, the merge editor (base, both inputs, result; TabInputTextMerge is a proposed API, so its
// object is recognized by its four files), a custom editor, a notebook or a notebook diff.

const types = vi.hoisted(() => {
  const uri = (fsPath: string) => ({ scheme: "file", fsPath, path: fsPath, toString: () => `file://${fsPath}` });
  return {
    uri,
    TabInputText: class { constructor(readonly uri: unknown) {} },
    TabInputTextDiff: class { constructor(readonly original: unknown, readonly modified: unknown) {} },
    TabInputCustom: class { constructor(readonly uri: unknown, readonly viewType: string) {} },
    TabInputNotebook: class { constructor(readonly uri: unknown, readonly notebookType: string) {} },
    TabInputNotebookDiff: class { constructor(readonly original: unknown, readonly modified: unknown, readonly notebookType: string) {} },
    TabInputWebview: class { constructor(readonly viewType: string) {} },
    TabInputTerminal: class {},
  };
});
vi.mock("vscode", () => ({
  TabInputText: types.TabInputText,
  TabInputTextDiff: types.TabInputTextDiff,
  TabInputCustom: types.TabInputCustom,
  TabInputNotebook: types.TabInputNotebook,
  TabInputNotebookDiff: types.TabInputNotebookDiff,
  TabInputWebview: types.TabInputWebview,
  TabInputTerminal: types.TabInputTerminal,
  window: {},
  workspace: { getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback }) },
  Uri: { file: types.uri },
}));

const files = async (inputs: unknown[]) => {
  const { editorTabUris } = await import("../providers/CommitPanelProvider");
  return [...editorTabUris([{ tabs: inputs.map((input) => ({ input })) as any }])].map((uri) => uri.fsPath).sort();
};

describe("D21b N6: the files editor tabs show", () => {
  it("text, diff, merge, custom, notebook and notebook diff tabs count; webview and terminal tabs do not", async () => {
    const u = types.uri;
    expect(await files([new types.TabInputText(u("/r/a.txt"))])).toEqual(["/r/a.txt"]);
    expect(await files([new types.TabInputTextDiff(u("/r/b-old.txt"), u("/r/b.txt"))])).toEqual(["/r/b-old.txt", "/r/b.txt"]);
    // The merge editor's input object (TabInputTextMerge, not in the stable API).
    expect(await files([{ base: u("/r/m.base"), input1: u("/r/m.1"), input2: u("/r/m.2"), result: u("/r/m.txt") }])).toEqual(["/r/m.1", "/r/m.2", "/r/m.base", "/r/m.txt"]);
    expect(await files([new types.TabInputCustom(u("/r/c.png"), "imagePreview.previewEditor")])).toEqual(["/r/c.png"]);
    expect(await files([new types.TabInputNotebook(u("/r/n.ipynb"), "jupyter-notebook")])).toEqual(["/r/n.ipynb"]);
    expect(await files([new types.TabInputNotebookDiff(u("/r/o.ipynb"), u("/r/p.ipynb"), "jupyter-notebook")])).toEqual(["/r/o.ipynb", "/r/p.ipynb"]);
    expect(await files([new types.TabInputWebview("intellijGit.compareThreeVersions"), new types.TabInputTerminal(), undefined, { uri: "not a tab input" }])).toEqual([]);
  });
});
