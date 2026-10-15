import { describe, expect, it, vi } from "vitest";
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
    };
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
});
