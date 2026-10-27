import { describe, expect, it, vi } from "vitest";
import * as compareFilterModule from "../webview/git-log/compareFilter";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { GraphBuilder } from "../git/GraphBuilder";

// Execute production state/selection/dialog code; stub rendering surfaces only.
// No extension commands or actual Git process is run.
const script = ts.transpileModule(
  readFileSync(resolve(__dirname, "../webview/git-log/index.tsx"), "utf8") + `
    render = renderVisible = renderCommitDetail = renderBranchTree = renderCommitList =
      renderOperationBanner = renderBranchesContaining = updateAuthorDropdown = renderStashSection =
      renderLoading = showError = () => {};
    globalThis.testApi = {
      state, selectCommit, openCommitFirstDiff, showDangerConfirmDialog, debounce,
      rebaseMessageTargets, showInteractiveRebaseDialog,
      buildCommitRefOperationItems, showFileContextMenu, affectedChanges, showLogTabActions,
      commitLegendHtml, renderInclusionTree, commitDialogGrouping, showAutosquashRollbackDialog,
      lastMenu: () => globalThis.lastMenu,
    };
    showContextMenu = (_x, _y, items) => { globalThis.lastMenu = items; };
  `,
  { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } },
).outputText;

function harness() {
  const listeners = new Map<string, Set<(event: any) => void>>();
  const windowListeners = new Map<string, (event: any) => void>();
  const elements = new Map<string, any>();
  const postMessage = vi.fn();
  const timers: Array<() => void> = [];
  class Element {
    id = "";
    isConnected = true;
    className = "";
    style = {};
    children: Element[] = [];
    events = new Map<string, (event: any) => void>();
    textContent = "";
    private markup = "";
    get innerHTML() { return this.textContent ? this.textContent.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") : this.markup; }
    set innerHTML(html: string) {
      this.markup = html;
      for (const [, id] of html.matchAll(/id="([^"]+)"/g)) {
        const child = new Element();
        child.id = id;
        elements.set(id, child);
        this.children.push(child);
      }
    }
    appendChild(child: Element) { this.children.push(child); }
    querySelectorAll() { return []; }
    querySelector() { return null; }
    addEventListener(type: string, cb: (e: any) => void) { this.events.set(type, cb); }
    remove() {
      this.isConnected = false;
      for (const child of this.children) { child.isConnected = false; elements.delete(child.id); }
    }
    focus() { document.activeElement = this; }
    click() { this.events.get("click")?.({ target: this }); }
  }
  class Event {}
  const document: any = {
    activeElement: null,
    getElementById: (id: string) => elements.get(id) ?? null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => new Element(),
    body: new Element(),
    addEventListener: (type: string, cb: (e: any) => void) => {
      const items = listeners.get(type) ?? new Set();
      items.add(cb); listeners.set(type, items);
    },
    removeEventListener: (type: string, cb: (e: any) => void) => listeners.get(type)?.delete(cb),
  };
  const context: any = {
    exports: {}, document, HTMLElement: Element, Event,
    require: (name: string) => {
      if (name === "../../git/GraphBuilder") return { GraphBuilder };
      if (name === "./compareFilter") return compareFilterModule;
      throw new Error(`Unexpected runtime dependency: ${name}`);
    },
    window: { addEventListener: (type: string, cb: (e: any) => void) => windowListeners.set(type, cb) },
    acquireVsCodeApi: () => ({ postMessage, getState: () => null, setState: vi.fn() }),
    setTimeout: (cb: () => void) => { timers.push(cb); return timers.length; },
    clearTimeout: vi.fn(),
  };
  runInNewContext(script, context);
  return {
    ...context.testApi, postMessage, document, elements,
    message: (msg: any) => windowListeners.get("message")!({ data: msg }),
    key: (key: string, target = document.activeElement) => {
      const event = { key, target, preventDefault: vi.fn(), stopPropagation: vi.fn() };
      [...(listeners.get("keydown") ?? [])].forEach((listener) => listener(event));
      return event;
    },
    flushTimers: () => timers.splice(0).forEach((cb) => cb()),
    listenerCount: (type: string) => listeners.get(type)?.size ?? 0,
  };
}
const commit = (hash: string, parents: string[] = []) => ({
  hash, shortHash: hash.slice(0, 8), parents, refs: [], subject: hash,
  body: "", authorName: "A", authorTimestamp: 1,
});

describe("Git Log webview behavior", () => {
  it("loads a short hash outside the current page using the correlated detail response", () => {
    const h = harness();
    h.selectCommit("abcdef");
    const request = h.postMessage.mock.calls.find(([m]: any[]) => m.type === "fetch-commit-detail")![0];
    expect(h.state.detailLoading).toBe(true);
    h.message({ type: "git-log-loaded", commits: [], hasMore: false });
    h.message({ type: "commit-detail-loaded", commit: commit("abcdef123456"), files: [{ path: "f" }], requestId: request.requestId });
    expect(h.state.selectedCommit.hash).toBe("abcdef123456");
    expect(h.state.selectedFiles).toEqual([{ path: "f" }]);
    expect(h.state.detailLoading).toBe(false);
  });

  it("same-hash ABA replies and failures cannot replace the most recent selection", () => {
    const h = harness();
    h.selectCommit("aaaa");
    h.selectCommit("bbbb");
    h.selectCommit("aaaa");
    const requests = h.postMessage.mock.calls.map(([m]: any[]) => m).filter((m: any) => m.type === "fetch-commit-detail");
    h.message({ type: "commit-detail-loaded", commit: commit("aaaa"), files: [{ path: "stale" }], requestId: requests[0].requestId });
    h.message({ type: "commit-detail-error", hash: "aaaa", message: "stale failure", requestId: requests[0].requestId });
    h.message({ type: "error", message: "unrelated remote error" });
    expect(h.state.detailLoading).toBe(true);
    expect(h.state.selectedFiles).toEqual([]);
    h.message({ type: "commit-detail-loaded", commit: commit("aaaa"), files: [{ path: "current" }], requestId: requests[2].requestId });
    expect(h.state.selectedFiles).toEqual([{ path: "current" }]);
    expect(h.state.detailLoading).toBe(false);
  });

  it("repository changes clear bound UI state and tag the next request with the new identity", () => {
    const h = harness();
    h.message({ type: "git-log-repository-changed", workspaceRoot: "/a", generation: 1 });
    h.state.stashes = [{ index: 0, hash: "a" }];
    h.state.fileHistoryMode = true;
    h.state.selectedCommits.add("old");
    h.state.pushPreview = { branch: "old" };
    h.selectCommit("old");
    h.message({ type: "git-log-repository-changed", workspaceRoot: "/b", generation: 2 });
    expect(h.state.stashes).toEqual([]);
    expect(h.state.selectedCommits.size).toBe(0);
    expect(h.state.pushPreview).toBeNull();
    expect(h.state.fileHistoryMode).toBe(false);
    expect(h.state.requestedCommitDetailHash).toBeNull();
    h.selectCommit("new");
    expect(h.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "fetch-commit-detail", workspaceRoot: "/b", repositoryGeneration: 2 }));
  });

  it("appended commits retain graph lanes across page boundaries", () => {
    const h = harness();
    h.message({ type: "git-log-loaded", commits: [commit("merge", ["left", "right"]), commit("left", ["base"])], hasMore: true });
    h.message({ type: "git-log-loaded", commits: [commit("right", ["base"]), commit("base")], hasMore: false, append: true });
    expect(h.state.commits[2].graphLane).toBe(1);
  });

  it("replacing or leaving a confirmation settles its promise and removes its keyboard listener", async () => {
    const h = harness();
    const first = h.showDangerConfirmDialog({ title: "One", primaryLabel: "Delete", message: "Delete one" });
    const second = h.showDangerConfirmDialog({ title: "Two", primaryLabel: "Delete", message: "Delete two" });
    expect(await first).toBe(false);
    expect(h.listenerCount("keydown")).toBe(1);
    h.message({ type: "git-log-repository-changed", workspaceRoot: "/a", generation: 1 });
    h.message({ type: "git-log-repository-changed", workspaceRoot: "/b", generation: 2 });
    expect(await second).toBe(false);
    expect(h.listenerCount("keydown")).toBe(0);
  });

  it("Enter on focused Cancel is not converted into destructive confirmation", async () => {
    const h = harness();
    const result = h.showDangerConfirmDialog({ title: "Drop", primaryLabel: "Delete", message: "Delete" });
    const cancel = h.elements.get("btn-cancel-danger")!;
    cancel.focus();
    const event = h.key("Enter");
    expect(event.preventDefault).not.toHaveBeenCalled();
    cancel.click(); // browser-native Enter activation of the focused button
    expect(await result).toBe(false);
  });

  it("a delayed filter callback from the previous repository is ignored", () => {
    const h = harness();
    h.message({ type: "git-log-repository-changed", workspaceRoot: "/a", generation: 1 });
    const apply = vi.fn();
    h.debounce(apply, 500)("old filter");
    h.message({ type: "git-log-repository-changed", workspaceRoot: "/b", generation: 2 });
    h.flushTimers();
    expect(apply).not.toHaveBeenCalled();
  });

  it("an empty diff or a different selection cannot resurrect an older pending diff action", () => {
    const h = harness();
    h.openCommitFirstDiff("aaaa");
    let id = h.state.requestedCommitDetailId;
    h.message({ type: "commit-detail-loaded", commit: commit("aaaa"), files: [], requestId: id });
    expect(h.state.pendingAction).toBeNull();
    h.openCommitFirstDiff("aaaa");
    h.selectCommit("bbbb");
    expect(h.state.pendingAction).toBeNull();
  });
  it("opening the first renamed file compares its old path against the new path", () => {
    const h = harness();
    h.openCommitFirstDiff("aaaa");
    h.message({ type: "commit-detail-loaded", commit: commit("aaaa"), files: [{ path: "new.ts", oldPath: "old.ts" }], requestId: h.state.requestedCommitDetailId });
    expect(h.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "open-diff", filePath: "new.ts", leftFilePath: "old.ts", rightFilePath: "new.ts" }));
  });


  it("allows Push with nothing pending, so a reset branch can be force pushed", () => {
    const h = harness();
    h.message({ type: "push-preview-loaded", remote: "origin", branch: "main", remoteBranch: "main", upstream: "origin/main", commits: [] });
    const dialog = h.document.body.children.at(-1);
    expect(dialog.innerHTML).toContain('id="btn-exec-push">Push');
    h.elements.get("btn-exec-push").click();
    expect(h.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "execute-push", remote: "origin", branch: "main", force: false,
    }));
  });

  it("Push dialog changes side has the PushLogChangesBrowser toolbar; one repository has no root handle", () => {
    const h = harness();
    h.message({ type: "push-preview-loaded", remote: "origin", branch: "main", remoteBranch: "main", upstream: "origin/main", commits: [] });
    const dialog = h.document.body.children.at(-1).innerHTML;
    const tools = [...dialog.matchAll(/data-push-tool="(\w+)"/g)].map((match: RegExpMatchArray) => match[1]);
    expect(tools).toEqual(["diff", "options", "edit", "details", "expand", "collapse"]);
    expect(dialog).toContain('class="push-details" hidden');
    // PushLog: setShowsRootHandles(root.getChildCount() > 1)
    expect(h.elements.get("push-branch-row").innerHTML).not.toContain("push-expander");
  });

  it("shows the branch the push updates, not the upstream of a fork setup", () => {
    const h = harness();
    h.message({
      type: "push-preview-loaded", remote: "fork", branch: "main", remoteBranch: "main",
      upstream: "origin/main", commits: [],
    });
    // GitPushTargetPanel: "main → fork : main".
    const target = h.elements.get("push-branch-row").innerHTML;
    expect(target).toContain(">fork</button>");
    expect(target).toContain('id="push-target" tabindex="0" role="button" title="Edit target branch">main<');
    expect(target).not.toContain("origin");
  });

  it("a fresh repository shows 'main → Empty repository' and cannot push (GitPushTargetPanel)", () => {
    const h = harness();
    h.message({ type: "push-preview-loaded", remote: "", branch: "main", remoteBranch: "main", commits: [], emptyRepository: true });
    const row = h.elements.get("push-branch-row").innerHTML;
    expect(row).toContain('<span class="push-source">main</span>');
    expect(row).toContain('<span class="push-error">Empty repository</span>');
    const dialog = h.document.body.children.at(-1);
    expect(dialog.innerHTML).toContain('id="btn-exec-push" disabled>Push');
    expect(dialog.innerHTML).not.toContain("No commits to push");
    h.elements.get("btn-exec-push").click();
    expect(h.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "execute-push" }));
  });

  it("a detached HEAD pushes its short hash to origin : detached (GitPushSource.DetachedHead)", () => {
    const h = harness();
    const hash = "6357ccc1aaaabbbbccccddddeeeeffff00001111";
    h.message({
      type: "push-preview-loaded", remote: "origin", branch: "6357ccc1", remoteBranch: "detached",
      commits: [], upToHash: hash, detached: true,
    });
    const row = h.elements.get("push-branch-row").innerHTML;
    expect(row).toContain('<span class="push-source">6357ccc1</span>');
    expect(row).toContain(">detached<");
    expect(row).toContain("New");
    h.elements.get("btn-exec-push").click();
    expect(h.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "execute-push", remote: "origin", branch: "6357ccc1", upToHash: hash, targetBranch: "detached", setUpstream: false,
    }));
  });

  it("keeps the amend! message as fixup -C in the rebase dialog", () => {
    const h = harness();
    const entry = (hash: string, action: string, message: string, overrideMessage?: boolean) => ({
      hash, shortHash: hash, subject: message.split("\n")[0], message, action, overrideMessage,
    });
    h.state.rebaseEntries = [
      entry("aaaa1111", "pick", "target"),
      entry("bbbb2222", "fixup", "amend! target\n\nreworded", true),
      entry("cccc3333", "squash", "squashed"),
    ];
    expect(h.rebaseMessageTargets(h.state.rebaseEntries).get(0).defaultMessage).toBe("reworded\n\nsquashed");

    h.state.rebaseOnto = "base0000";
    h.showInteractiveRebaseDialog();
    h.elements.get("btn-exec-rebase").click();
    expect(h.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "execute-interactive-rebase",
      entries: [
        { action: "pick", hash: "aaaa1111", message: "reworded\n\nsquashed" },
        { action: "fixup", hash: "bbbb2222", message: undefined, overrideMessage: true },
        { action: "squash", hash: "cccc3333", message: undefined },
      ],
    }));
  });

  it("Tag 'x' has only Merge and Delete; branches are ordered like labelsOrderComparator (B6 LA-15, LA-19)", () => {
    const h = harness();
    h.state.currentBranch = "main";
    const items = h.buildCommitRefOperationItems({
      ...commit("aaaa"),
      refs: [
        { name: "origin/feature", type: "remote", remote: "origin" },
        { name: "feature", type: "local" },
        { name: "v1.0", type: "tag" },
      ],
    });
    expect(items.map((item: any) => item.label)).toEqual(["Branch 'feature'", "Branch 'origin/feature'", "Tag 'v1.0'"]);
    expect(items[2].items.map((item: any) => item.label)).toEqual(["Merge 'v1.0' into 'main'", "Delete"]);
  });

  it("Log 标签下拉：Open New Git Log Editor Tab、Show History for <文件>、Show VCS Console Tab | Settings（Vcs.Log.ToolWindow.TabActions.DropDown）", () => {
    const h = harness();
    h.state.consoleTabOpen = false;
    h.showLogTabActions({ x: 0, y: 0 }, "calc.ts");
    let items = h.lastMenu();
    expect(items.map((item: any) => item.kind === "separator" ? "---" : item.label)).toEqual([
      "Open New Git Log Editor Tab", "Show History for calc.ts", "Show VCS Console Tab", "---", "Settings",
    ]);
    items[0].action();
    expect(h.postMessage).toHaveBeenCalledWith({ type: "open-log-editor-tab" });
    items[1].action();
    expect(h.postMessage).toHaveBeenCalledWith({ type: "show-active-file-history" });
    h.state.consoleTabOpen = true;
    h.showLogTabActions({ x: 0, y: 0 });
    items = h.lastMenu();
    expect(items.map((item: any) => item.kind === "separator" ? "---" : item.label)).toEqual(["Open New Git Log Editor Tab", "---", "Settings"]);
  });

  it("详情区文件菜单最后一项是 Show Changes to Parents，普通提交也显示（BooleanPropertyToggleAction 只看 Log 属性）", () => {
    const h = harness();
    h.state.commits = [commit("aaaa", ["pppp"])];
    h.showFileContextMenu({ clientX: 0, clientY: 0 }, "aaaa", "a.txt", undefined, "modified", { paths: ["a.txt"], total: 1, singleCommit: true });
    const labels = h.lastMenu().map((item: any) => item.label);
    expect(labels.at(-1)).toBe("Show Changes to Parents");
    h.state.fileHistoryMode = true;
    h.showFileContextMenu({ clientX: 0, clientY: 0 }, "aaaa", "a.txt", undefined, "modified", { paths: ["a.txt"], total: 1, singleCommit: true });
    expect(h.lastMenu().map((item: any) => item.label)).not.toContain("Show Changes to Parents");
  });

  it("Extract / Drop Selected Changes take the selection and need some unselected change (B6)", () => {
    const h = harness();
    const target = commit("aaaa", ["pppp"]);
    h.state.commits = [target];
    const menu = (paths: string[], total: number, singleCommit = true) => {
      h.showFileContextMenu({ clientX: 0, clientY: 0 }, "aaaa", paths[0], undefined, "modified", { paths, total, singleCommit });
      return h.lastMenu();
    };
    const find = (items: any[], label: string) => items.find((item: any) => item.label === label);
    let items = menu(["a.txt", "b.txt"], 3);
    expect(items.map((item: any) => item.label).slice(7, 11)).toEqual([
      "Revert Selected Changes", "Cherry-Pick Selected Changes",
      "Extract Selected Changes to Separate Commit…", "Drop Selected Changes",
    ]);
    expect(find(items, "Extract Selected Changes to Separate Commit…").disabled).toBe(false);
    expect(find(items, "History Up to Here").disabled).toBe(true);
    find(items, "Drop Selected Changes").action();
    expect(h.postMessage).toHaveBeenCalledWith({ type: "drop-selected-changes", hash: "aaaa", filePaths: ["a.txt", "b.txt"] });
    find(items, "Cherry-Pick Selected Changes").action();
    expect(h.postMessage).toHaveBeenCalledWith({ type: "apply-selected-changes", hash: "aaaa", filePaths: ["a.txt", "b.txt"], reverse: false });

    items = menu(["a.txt", "b.txt", "c.txt"], 3);
    expect(find(items, "Extract Selected Changes to Separate Commit…")).toMatchObject({
      disabled: true, description: "Unable to extract all changes from the commit",
    });
    expect(find(items, "Drop Selected Changes")).toMatchObject({ disabled: true, description: "Unable to drop all changes from the commit" });
    expect(find(menu(["a.txt"], 3, false), "Drop Selected Changes")).toBeUndefined();
  });

  it("Show Only Affected Changes keeps the changes under the Paths filter (B6)", () => {
    const h = harness();
    const files = [{ path: "src/a.ts" }, { path: "src/ab.ts" }, { path: "docs/x.md", oldPath: "src/x.md" }, { path: "other.txt" }];
    expect(h.affectedChanges(files, ["src/a.ts", "docs/"]).map((file: any) => file.path)).toEqual(["src/a.ts", "docs/x.md"]);
    expect(h.affectedChanges(files, ["src"]).map((file: any) => file.path)).toEqual(["src/a.ts", "src/ab.ts", "docs/x.md"]);
  });
});

describe("C17 RollbackChangesDialog over the Commit Changes dialog", () => {
  const change = (path: string, status: string) => ({ path, status });
  const changes = [change("src/new.ts", "added"), change("src/util.ts", "modified"), change("a.txt", "modified"), change("gone.txt", "deleted"), change("u.txt", "untracked")];

  it("CommitLegendComponent: N added (new+unversioned), N modified, N deleted in FileStatus colors", () => {
    const h = harness();
    expect(h.commitLegendHtml(changes, new Set(["src/util.ts"]))).toBe('<span class="ac-legend-modified">1 modified</span>');
    expect(h.commitLegendHtml(changes, new Set(changes.map((c) => c.path)))).toBe(
      '<span class="ac-legend-added">1+1 added</span> <span class="ac-legend-modified">2 modified</span> <span class="ac-legend-deleted">1 deleted</span>');
    expect(h.commitLegendHtml(changes, new Set(["u.txt"]))).toBe('<span class="ac-legend-added">1 added</span>');
    expect(h.commitLegendHtml(changes, new Set())).toBe("");
  });

  it("the tree groups by Module and Directory with three-state group checkboxes over their files", () => {
    const h = harness();
    const tree = h.document.createElement("div");
    h.renderInclusionTree(tree, changes.slice(0, 3), new Set(["src/util.ts"]), "c17", { onInclusion: () => {} });
    const html: string = tree.innerHTML;
    const groups = [...html.matchAll(/class="ac-check-group" data-paths="([^"]*)"/g)].map((m) => m[1].replace(/&quot;/g, '"'));
    expect(groups).toEqual(['["src/new.ts","src/util.ts","a.txt"]', '["src/new.ts","src/util.ts"]']);
    const files = [...html.matchAll(/class="ac-check" data-path="([^"]*)"( checked)?/g)].map((m) => m[1] + (m[2] ? "[x]" : "[ ]"));
    expect(files).toEqual(["src/new.ts[ ]", "src/util.ts[x]", "a.txt[ ]"]);
    expect(html).toContain("c17</span>");
    expect(html).toContain("3 files");
    h.commitDialogGrouping.directory = false;
    h.renderInclusionTree(tree, changes.slice(0, 3), new Set(), "c17", { onInclusion: () => {} });
    expect(tree.innerHTML).not.toContain("codicon-folder\"");
    expect(tree.innerHTML).toContain('<span class="file-dir-hint">src</span>');
    h.commitDialogGrouping.module = false;
    h.renderInclusionTree(tree, changes.slice(0, 3), new Set(), "c17", { onInclusion: () => {} });
    expect(tree.innerHTML).not.toContain("ac-group");
  });
});
