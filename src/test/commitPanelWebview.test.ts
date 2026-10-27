import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as commitMessageReformat from "../git/commitMessageReformat";
import * as pathRecord from "../utils/pathRecord";

// Run the actual webview script with a small DOM boundary and a mocked VS Code
// bridge. No extension commands or real Git processes run in these tests.
const script = ts.transpileModule(
  readFileSync(resolve(__dirname, "../webview/commit-panel/index.tsx"), "utf8") + `
    globalThis.testApi = {
      state, requestStaging, requestIgnoredFiles, openPartialStagingView,
      beginPartialStaging, selectFileRow, getVisibleFileRows, mountCommitPopup,
      renderFileLists, renderHunkDiffPanel, doCommit, doCommitAndPush,
      buildCommitPanelDiffMessage, confirmStashDrop, saveState, requestOperation,
      setAmend, isCommitAllActive, commitActionName, formatNodeCount, relativePathFrom,
      openSelectedFileDiff, jumpToSourceFromTree, isCommitReady,
      includedChangelistPaths, setIncludedInCommit, commitOptionsPayload, checkCommitCanRun,
      shownShelves, deletedShelves, changelistGroups, isCommitAllActive,
      shelfPopupMenuItems, renderShelfTreeRows, shelfSelectedFiles, formatPrettyDateTime,
    };
  `,
  { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } },
).outputText;

function createHarness(saved: unknown = null) {
  const listeners = new Map<string, Set<(event: any) => void>>();
  const windowListeners = new Map<string, (event: any) => void>();
  const postMessage = vi.fn();
  const elements = new Map<string, any>();
  const document: any = {
    activeElement: null,
    getElementById: (id: string) => elements.get(id) ?? null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (type: string, listener: (event: any) => void) => {
      const items = listeners.get(type) ?? new Set();
      items.add(listener);
      listeners.set(type, items);
    },
    removeEventListener: (type: string, listener: (event: any) => void) => listeners.get(type)?.delete(listener),
  };
  function element(path = "", hidden = false): any {
    const attributes = new Map<string, string>();
    const result: any = {
      dataset: { path, staged: "false" }, style: {}, tabIndex: -1,
      classList: { toggle: vi.fn(), add: vi.fn(), remove: vi.fn() },
      textContent: "", innerHTML: "", children: [],
      setAttribute: (key: string, value: string) => attributes.set(key, value),
      getAttribute: (key: string) => attributes.get(key),
      hasAttribute: (key: string) => attributes.has(key),
      closest: (selector: string) => selector === "[hidden]" && hidden ? result : null,
      querySelectorAll: () => result.children,
      querySelector: () => null,
      contains: (target: any) => result.children.includes(target),
      appendChild: (child: any) => result.children.push(child),
      addEventListener: vi.fn(), remove: vi.fn(), scrollIntoView: vi.fn(),
      getBoundingClientRect: () => ({ top: 0, bottom: 20, left: 0, right: 100, width: 100, height: 20 }),
      focus: vi.fn(() => { document.activeElement = result; }),
    };
    return result;
  }
  document.createElement = () => element();
  document.body = element();
  const context: any = {
    exports: {}, document,
    window: {
      innerHeight: 800, innerWidth: 500, setTimeout: vi.fn(), clearTimeout: vi.fn(),
      addEventListener: (type: string, listener: (event: any) => void) => windowListeners.set(type, listener),
    },
    acquireVsCodeApi: () => ({ postMessage, getState: () => saved, setState: vi.fn() }),
    setTimeout: vi.fn(), clearTimeout: vi.fn(),
    require: (name: string) => {
      if (name === "../../git/commitMessageReformat") return commitMessageReformat;
      if (name === "../../utils/pathRecord") return pathRecord;
      throw new Error(`Unexpected import ${name}`);
    },
  };
  runInNewContext(script, context);
  const api = context.testApi;
  api.state.statusLoaded = true;
  api.state.statusLoading = false;
  return {
    ...api, document, element, elements, postMessage,
    message: (message: any) => windowListeners.get("message")!({ data: message }),
    key: (key: string) => [...(listeners.get("keydown") ?? [])].forEach((listener) => listener({ key, preventDefault() {} })),
    listenerCount: (type: string) => listeners.get(type)?.size ?? 0,
  };
}
const file = (path: string, staged = false) => ({ path, staged, status: "modified" });

describe("Commit panel webview behavior", () => {
  it("keeps the authoritative snapshot and waits for each operation's own acknowledgement", () => {
    const h = createHarness();
    h.state.unstaged = [file("a.ts"), file("b.ts")];
    h.requestStaging(["a.ts"], true);
    h.requestStaging(["b.ts"], true);
    const [first, second] = h.postMessage.mock.calls.map(([message]: any[]) => message);
    expect(h.state.staged).toEqual([]);
    expect(h.state.unstaged).toHaveLength(2);
    h.message({ type: "staged-files-updated", staged: [file("a.ts", true)], unstaged: [file("b.ts")] });
    expect(h.state.pendingPaths).toEqual(["a.ts", "b.ts"]);
    h.message({ type: "staging-operation-finished", requestId: first.requestId });
    expect(h.state.pendingPaths).toEqual(["b.ts"]);
    h.requestStaging(["b.ts"], true);
    expect(h.postMessage).toHaveBeenCalledTimes(2);
    h.message({ type: "staging-operation-finished", requestId: first.requestId });
    expect(h.state.pendingPaths).toEqual(["b.ts"]);
    h.message({ type: "staging-operation-finished", requestId: second.requestId, error: "index locked" });
    expect(h.state.pendingPaths).toEqual([]);
    expect(h.state.unstaged).toEqual([file("b.ts")]);
    // The extension's notification reports the failure; the tree keeps the snapshot.
    expect(h.state.statusError).toBeNull();
    h.requestStaging(["b.ts"], true);
    expect(h.postMessage).toHaveBeenCalledTimes(3);
  });

  it("blocks further operations after a failed snapshot until a successful retry", () => {
    const h = createHarness();
    h.state.unstaged = [file("a.ts")];
    h.requestStaging(["a.ts"], true);
    const requestId = h.postMessage.mock.calls[0][0].requestId;
    h.message({ type: "commit-status-error", message: "status failed" });
    h.message({ type: "staging-operation-finished", requestId });
    h.requestStaging(["a.ts"], true);
    expect(h.postMessage).toHaveBeenCalledTimes(1);
    h.message({ type: "staged-files-updated", staged: [], unstaged: [file("a.ts")] });
    h.requestStaging(["a.ts"], true);
    expect(h.postMessage).toHaveBeenCalledTimes(2);
  });

  it("rejects stale, duplicate and disabled ignored-file responses", () => {
    const h = createHarness();
    h.state.showIgnored = true;
    h.requestIgnoredFiles();
    h.requestIgnoredFiles();
    const [first, second] = h.postMessage.mock.calls.map(([message]: any[]) => message);
    h.message({ type: "ignored-files-loaded", requestId: first.requestId, files: ["old"] });
    expect(h.state.ignoredLoading).toBe(true);
    h.message({ type: "ignored-files-loaded", requestId: second.requestId, files: ["new"] });
    expect(h.state.ignoredFiles).toEqual(["new"]);
    h.message({ type: "ignored-files-loaded", requestId: second.requestId, files: ["duplicate"] });
    expect(h.state.ignoredFiles).toEqual(["new"]);
    h.requestIgnoredFiles();
    h.state.showIgnored = false;
    h.message({ type: "ignored-files-loaded", requestId: h.postMessage.mock.lastCall![0].requestId, files: ["late"] });
    expect(h.state.ignoredFiles).toEqual(["new"]);
  });

  it("correlates diff requests even when the same file is reopened", () => {
    const h = createHarness();
    h.openPartialStagingView("a.ts", false);
    const first = h.postMessage.mock.lastCall![0];
    h.openPartialStagingView("b.ts", false);
    const second = h.postMessage.mock.lastCall![0];
    h.openPartialStagingView("a.ts", false);
    const latest = h.postMessage.mock.lastCall![0];
    for (const request of [first, second]) {
      h.message({ type: "file-diff-loaded", filePath: request.path, staged: false, requestId: request.requestId, diff: "" });
      expect(h.state.hunkLoading).toBe(true);
    }
    h.message({ type: "file-diff-loaded", filePath: "a.ts", staged: false, requestId: latest.requestId, diff: "", error: "diff failed" });
    expect(h.state.hunkLoading).toBe(false);
    expect(h.state.hunkError).toBe("diff failed");
  });

  it("a partial operation remains pending when the preview changes or closes", () => {
    const h = createHarness();
    h.state.hunkFile = "a.ts";
    const requestId = h.beginPartialStaging();
    expect(requestId).not.toBeNull();
    expect(h.beginPartialStaging()).toBeNull();
    h.openPartialStagingView("b.ts", false);
    h.message({ type: "file-diff-loaded", filePath: "a.ts", staged: false, requestId, diff: "" });
    expect(h.state.hunkLoading).toBe(true);
    expect(h.state.pendingPaths).toEqual(["a.ts"]);
    h.message({ type: "staging-operation-finished", requestId });
    expect(h.state.pendingPaths).toEqual([]);
    expect(h.state.hunkLoading).toBe(true);
  });

  it("range selection excludes collapsed directory rows and recovers from a hidden anchor", () => {
    const h = createHarness();
    const first = h.element("a.ts");
    const hidden = h.element("hidden.ts", true);
    const last = h.element("z.ts");
    const container = h.element();
    container.children = [first, hidden, last];
    h.selectFileRow(container, first, "a.ts", false);
    h.selectFileRow(container, last, "z.ts", false, true, { range: true });
    expect(h.state.selectedFileKeys).toEqual(["unstaged:a.ts", "unstaged:z.ts"]);
    expect(last.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
    h.state.selectionAnchorKey = "unstaged:hidden.ts";
    h.selectFileRow(container, first, "a.ts", false, true, { range: true });
    expect(h.state.selectedFileKeys).toEqual(["unstaged:a.ts"]);
    expect(h.state.selectionAnchorKey).toBe("unstaged:a.ts");
  });

  it("replacing a popup removes old listeners and Escape returns focus to the current anchor", () => {
    const h = createHarness();
    const firstAnchor = h.element();
    const nextAnchor = h.element();
    firstAnchor.setAttribute("aria-haspopup", "menu");
    nextAnchor.setAttribute("aria-haspopup", "menu");
    const first = h.element();
    const next = h.element();
    h.mountCommitPopup(first, firstAnchor);
    h.mountCommitPopup(next, nextAnchor);
    expect(first.remove).toHaveBeenCalledTimes(1);
    expect(firstAnchor.getAttribute("aria-expanded")).toBe("false");
    expect(h.listenerCount("keydown")).toBe(1);
    expect(h.listenerCount("mousedown")).toBe(1);
    h.key("Escape");
    expect(next.remove).toHaveBeenCalledTimes(1);
    expect(nextAnchor.focus).toHaveBeenCalledTimes(1);
    expect(firstAnchor.focus).not.toHaveBeenCalled();
    expect(h.listenerCount("keydown")).toBe(0);
    expect(h.listenerCount("mousedown")).toBe(0);
  });
  it("coalesces watcher updates while ignored files are loading", () => {
    const h = createHarness();
    h.state.showIgnored = true;
    for (let i = 0; i < 20; i++) h.message({ type: "staged-files-updated", staged: [], unstaged: [] });
    expect(h.postMessage).toHaveBeenCalledTimes(1);
    const requestId = h.postMessage.mock.lastCall![0].requestId;
    h.message({ type: "ignored-files-loaded", requestId, files: ["first"] });
    expect(h.state.ignoredFiles).toEqual(["first"]);
    expect(h.postMessage).toHaveBeenCalledTimes(2);
    h.message({ type: "ignored-files-loaded", requestId: h.postMessage.mock.lastCall![0].requestId, files: ["latest"] });
    expect(h.state.ignoredFiles).toEqual(["latest"]);
    expect(h.state.ignoredLoading).toBe(false);
    expect(h.postMessage).toHaveBeenCalledTimes(2);
  });

  it("sends the repository identity of the displayed snapshot with each action", () => {
    const h = createHarness();
    h.message({ type: "commit-repository-changed", workspaceRoot: "/a", generation: 7 });
    h.state.unstaged = [file("a.ts")];
    h.requestStaging(["a.ts"], true);
    expect(h.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "stage-files", workspaceRoot: "/a", repositoryGeneration: 7,
    }));
  });

  it("keeps multi-selection and its anchor when a batch moves to the other group", () => {
    const h = createHarness();
    h.state.unstaged = [file("a.ts"), file("b.ts")];
    h.state.selectedFileKeys = ["unstaged:a.ts", "unstaged:b.ts"];
    h.state.selectedFile = { path: "b.ts", staged: false };
    h.state.selectionAnchorKey = "unstaged:a.ts";
    h.requestStaging(["a.ts", "b.ts"], true);
    h.message({ type: "staged-files-updated", staged: [file("a.ts", true), file("b.ts", true)], unstaged: [] });
    h.message({ type: "staging-operation-finished", requestId: h.postMessage.mock.lastCall![0].requestId });
    expect(h.state.selectedFileKeys).toEqual(["staged:a.ts", "staged:b.ts"]);
    expect(h.state.selectionAnchorKey).toBe("staged:a.ts");
  });

  it("clears repository-bound state on a switch while preserving the commit draft", () => {
    const h = createHarness();
    h.elements.set("root", h.element());
    h.message({ type: "commit-repository-changed", workspaceRoot: "/a", generation: 1 });
    h.state.commitMessage = "my draft";
    h.state.unstaged = [file("a.ts")];
    h.state.selectedFileKeys = ["unstaged:a.ts"];
    h.requestStaging(["a.ts"], true);
    const oldRequest = h.postMessage.mock.lastCall![0].requestId;
    h.message({ type: "commit-repository-changed", workspaceRoot: "/b", generation: 2 });
    expect(h.state.pendingPaths).toEqual([]);
    expect(h.state.unstaged).toEqual([]);
    expect(h.state.selectedFileKeys).toEqual([]);
    expect(h.state.statusLoaded).toBe(false);
    expect(h.state.commitMessage).toBe("my draft");
    h.message({ type: "staging-operation-finished", requestId: oldRequest, error: "old error" });
    expect(h.state.statusError).toBeNull();
    expect(h.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "webview-ready", workspaceRoot: "/b", repositoryGeneration: 2 }));
  });

  it("preserves selected lines on an unchanged refresh but clears them when the diff changes", () => {
    const h = createHarness();
    h.openPartialStagingView("a.ts", false);
    const receive = (diff: string) => h.message({
      type: "file-diff-loaded", filePath: "a.ts", staged: false,
      requestId: h.postMessage.mock.lastCall![0].requestId, diff,
    });
    const diff = "@@ -1 +1 @@\n-old\n+new\n";
    receive(diff);
    h.state.selectedLines.add("0:add:1");
    h.message({ type: "staged-files-updated", staged: [], unstaged: [file("a.ts")] });
    receive(diff);
    expect([...h.state.selectedLines]).toEqual(["0:add:1"]);
    h.message({ type: "staged-files-updated", staged: [], unstaged: [file("a.ts")] });
    receive(diff.replace("new", "changed"));
    expect([...h.state.selectedLines]).toEqual([]);
  });

  it("refreshes the open partial staging diff without changing the file selection", () => {
    const h = createHarness();
    h.elements.set("root", h.element());
    h.state.unstaged = [file("x.ts"), file("y.ts")];
    h.openPartialStagingView("x.ts", false);
    const diff = "@@ -1 +1 @@\n-old\n+new\n";
    h.message({ type: "file-diff-loaded", filePath: "x.ts", staged: false, requestId: h.postMessage.mock.lastCall![0].requestId, diff });
    h.state.selectedFile = { path: "y.ts", staged: false };
    h.state.selectedFileKeys = ["unstaged:y.ts"];
    h.message({ type: "staged-files-updated", staged: [], unstaged: [file("x.ts"), file("y.ts")] });
    expect(h.state.selectedFile).toEqual({ path: "y.ts", staged: false });
    expect(h.state.selectedFileKeys).toEqual(["unstaged:y.ts"]);
    // The visible diff stays usable while the refresh is in flight.
    expect(h.state.hunkLoading).toBe(false);
    expect(h.state.hunkDiffText).toBe(diff);
    const refresh = h.postMessage.mock.calls.map(([m]: any[]) => m).filter((m: any) => m.type === "get-file-diff");
    expect(refresh).toHaveLength(2);
    expect(refresh[1]).toEqual(expect.objectContaining({ path: "x.ts", staged: false }));
  });

  it("a commit finishing after a repository switch clears only its own unchanged draft", () => {
    const h = createHarness();
    h.elements.set("root", h.element());
    const commitIn = (workspaceRoot: string, generation: number, message: string) => {
      h.message({ type: "commit-repository-changed", workspaceRoot, generation });
      h.state.statusLoaded = true;
      h.state.statusLoading = false;
      h.state.staged = [file("a.ts", true)];
      h.state.commitMessage = message;
      h.doCommit();
      expect(h.state.committing).toBe(true);
    };
    commitIn("/a", 1, "A change");
    h.message({ type: "commit-repository-changed", workspaceRoot: "/b", generation: 2 });
    expect(h.state.committing).toBe(false);
    expect(h.state.commitMessage).toBe("A change");
    h.message({ type: "commit-success", hash: "abc", generation: 1 });
    expect(h.state.commitMessage).toBe("");
    expect(h.state.messageHistory).toEqual(["A change"]);

    commitIn("/a", 3, "second");
    h.message({ type: "commit-repository-changed", workspaceRoot: "/b", generation: 4 });
    h.state.commitMessage = "typed in B";
    h.message({ type: "commit-success", hash: "def", generation: 3 });
    expect(h.state.commitMessage).toBe("typed in B");
    expect(h.state.messageHistory).toEqual(["second", "A change"]);
    // A repeated or unknown report changes nothing.
    h.message({ type: "commit-success", hash: "def", generation: 3 });
    expect(h.state.messageHistory).toEqual(["second", "A change"]);
  });

  it("preserves the next draft typed while a commit is running and records the actual submitted message", () => {
    const h = createHarness();
    h.elements.set("root", h.element());
    h.state.staged = [file("a.ts", true)];
    h.state.commitMessage = "submitted message";
    h.doCommit();
    expect(h.state.committing).toBe(true);
    h.state.commitMessage = "next draft";
    h.message({ type: "commit-success", hash: "committed" });
    expect(h.state.commitMessage).toBe("next draft");
    expect(h.state.messageHistory).toEqual(["submitted message"]);
    expect(h.state.statusLoaded).toBe(false);
    // VcsConfiguration.saveCommitMessage: the project-wide history learns the message.
    expect(h.postMessage).toHaveBeenCalledWith({ type: "message-history-changed", history: ["submitted message"] });
    h.doCommit();
    expect(h.postMessage.mock.calls.filter(([msg]: [{ type: string }]) => msg.type !== "message-history-changed")).toHaveLength(1);
    h.message({ type: "staged-files-updated", staged: [], unstaged: [] });
    expect(h.state.statusLoaded).toBe(true);
  });

  it("a single-file completion cannot unlock a different main commit", () => {
    const h = createHarness();
    h.elements.set("root", h.element());
    h.state.staged = [file("a.ts", true)];
    h.state.commitMessage = "main message";
    h.doCommit();
    h.message({ type: "commit-success", preserveDraft: true });
    expect(h.state.committing).toBe(true);
    expect(h.state.commitMessage).toBe("main message");
    h.message({ type: "commit-success" });
    expect(h.state.committing).toBe(false);
    expect(h.state.commitMessage).toBe("");
    expect(h.state.messageHistory).toEqual(["main message"]);
  });

  it("restores repository-specific amend options only for the saved repository", () => {
    for (const workspaceRoot of ["/a", "/b"]) {
      const h = createHarness({ workspaceRoot: "/a", amend: true, amendTargetHash: "old-hash", commitMessage: "draft" });
      h.elements.set("root", h.element());
      h.message({ type: "commit-repository-changed", workspaceRoot, generation: 8 });
      expect(h.state.amend).toBe(workspaceRoot === "/a");
      expect(h.state.amendTargetHash).toBe(workspaceRoot === "/a" ? "old-hash" : "HEAD");
      expect(h.state.commitMessage).toBe("draft");
    }
  });

  it("uses an empty document for a deleted working-tree file", () => {
    const h = createHarness();
    h.state.unstaged = [{ path: "deleted.ts", staged: false, status: "deleted" }];
    expect(h.buildCommitPanelDiffMessage("deleted.ts", false)).toMatchObject({
      leftRef: "__index__", rightRef: "__empty__",
    });
  });

  it("sends the displayed diff with selected lines so newer edits cannot be substituted", () => {
    const h = createHarness();
    const panel = h.element();
    const button = h.element();
    h.elements.set("hunk-diff-panel", panel);
    h.elements.set("btn-stage-lines", button);
    h.state.hunkFile = "a.ts";
    h.state.hunkDiffText = "@@ -1 +1 @@\n-old\n+shown\n";
    h.state.selectedLines.add("0:add:1");
    h.renderHunkDiffPanel();
    const click = button.addEventListener.mock.calls.find(([event]: any[]) => event === "click")[1];
    click();
    expect(h.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "stage-lines", filePath: "a.ts", lineRefs: ["0:add:1"],
      expectedDiff: "@@ -1 +1 @@\n-old\n+shown\n",
    }));
  });

  it("does not silently ignore signing or hook options for a specific amend target", () => {
    const h = createHarness();
    h.state.staged = [file("a.ts", true)];
    h.state.commitMessage = "amend target";
    h.state.amend = true;
    h.state.amendTargetHash = "past-hash";
    h.state.signCommit = true;
    h.doCommit();
    expect(h.postMessage).not.toHaveBeenCalled();
    expect(h.state.committing).toBe(false);
  });

  it("does not silently ignore author or sign-off for a specific amend target", () => {
    for (const option of [{ author: "Other <other@example.com>" }, { signOff: true }]) {
      const h = createHarness();
      h.state.staged = [file("a.ts", true)];
      h.state.commitMessage = "amend target";
      h.state.amend = true;
      h.state.amendTargetHash = "past-hash";
      Object.assign(h.state, option);
      h.doCommit();
      expect(h.postMessage).not.toHaveBeenCalled();
      expect(h.state.committing).toBe(false);
    }
    const h = createHarness();
    h.state.staged = [file("a.ts", true)];
    h.state.commitMessage = "amend target";
    h.state.amend = true;
    h.state.amendTargetHash = "past-hash";
    h.doCommit();
    expect(h.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "commit-amend-specific", targetHash: "past-hash",
    }));
  });

  it("falls back to HEAD when the remembered amend target is no longer offered", () => {
    const h = createHarness();
    // render() after the message only needs placeholder elements.
    h.document.getElementById = (id: string) => {
      if (!h.elements.has(id)) h.elements.set(id, h.element());
      return h.elements.get(id);
    };
    h.state.amend = true;
    h.state.amendTargetHash = "pushed-hash";
    h.message({ type: "recent-commits-loaded", commits: [
      { hash: "head-hash", subject: "head", message: "head" },
      { hash: "local-hash", subject: "local" },
    ] });
    expect(h.state.amendTargetHash).toBe("HEAD");
    h.state.amendTargetHash = "local-hash";
    h.message({ type: "recent-commits-loaded", commits: [
      { hash: "head-hash", subject: "head", message: "head" },
      { hash: "local-hash", subject: "local" },
    ] });
    expect(h.state.amendTargetHash).toBe("local-hash");
  });

  it("keeps an operation locked across unrelated snapshots until its own acknowledgement", () => {
    const h = createHarness();
    h.state.operationState = { type: "rebase" };
    h.state.unstaged = [file("a.ts")];
    h.requestOperation("rebase-skip");
    const requestId = h.postMessage.mock.lastCall![0].requestId;
    h.message({ type: "operation-state", state: { type: "rebase" } });
    h.message({ type: "staged-files-updated", staged: [], unstaged: [file("a.ts")] });
    h.requestOperation("rebase-skip");
    h.requestStaging(["a.ts"], true);
    h.message({ type: "commit-operation-finished", requestId: requestId + 1 });
    expect(h.postMessage).toHaveBeenCalledTimes(1);
    expect(h.state.operationRequestId).toBe(requestId);
    h.message({ type: "commit-operation-finished", requestId, error: "conflict remains" });
    expect(h.state.operationRequestId).toBeNull();
    expect(h.state.statusError).toBe("conflict remains");
    h.requestOperation("rebase-skip");
    expect(h.postMessage).toHaveBeenCalledTimes(2);
  });

  it("enables Commit when a delayed template supplies the message", () => {
    const h = createHarness();
    const button = h.element();
    h.elements.set("btn-commit", button);
    h.state.staged = [file("a.ts", true)];
    button.disabled = true;
    h.message({ type: "commit-message-template", template: "template message" });
    expect(button.disabled).toBe(false);
  });

  it("keeps Commit enabled and reports what is missing only when Commit is pressed", () => {
    const h = createHarness();
    const button = h.element();
    h.elements.set("btn-commit", button);
    h.state.unstaged = [{ path: "new.ts", staged: false, status: "untracked" }];
    button.disabled = true;
    h.doCommit();
    expect(button.disabled).toBe(false);
    expect(h.postMessage).not.toHaveBeenCalled();
    expect(h.state.commitCheckError).toBe("Stage files to commit and specify commit message");
    h.state.commitMessage = "message";
    h.doCommit();
    expect(h.state.commitCheckError).toBe("Stage files to commit");
    h.state.staged = [file("a.ts", true)];
    h.doCommit();
    expect(h.state.commitCheckError).toBeNull();
    expect(h.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "commit", message: "message" }));
  });

  it("reports unresolved conflicts instead of committing", () => {
    const h = createHarness();
    h.state.staged = [file("a.ts", true)];
    h.state.unstaged = [{ path: "c.ts", staged: false, status: "conflicted" }];
    h.state.commitMessage = "message";
    h.doCommit();
    expect(h.postMessage).not.toHaveBeenCalled();
    expect(h.state.commitCheckError).toBe("Resolve conflicts in order to commit");
  });

  it("commits all tracked changes when nothing is staged, unless Commit All is off", () => {
    const h = createHarness();
    h.state.unstaged = [file("a.ts"), { path: "new.ts", staged: false, status: "untracked" }];
    h.state.commitMessage = "all";
    expect(h.isCommitAllActive()).toBe(true);
    expect(h.commitActionName()).toBe("Commit All");
    h.doCommit();
    expect(h.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "commit", commitAll: true }));

    const off = createHarness();
    off.state.commitAllEnabled = false;
    off.state.unstaged = [file("a.ts")];
    off.state.commitMessage = "all";
    expect(off.commitActionName()).toBe("Commit");
    off.doCommit();
    expect(off.postMessage).not.toHaveBeenCalled();
    expect(off.state.commitCheckError).toBe("Stage files to commit");
  });

  it("Amend replaces the draft and author with the amended commit's and restores them", () => {
    const h = createHarness();
    h.document.getElementById = (id: string) => {
      if (!h.elements.has(id)) h.elements.set(id, h.element());
      return h.elements.get(id);
    };
    const lastRequestId = () => h.postMessage.mock.calls
      .map(([message]: any[]) => message)
      .filter((message: any) => message.type === "fetch-recent-commits")
      .pop()?.requestId;
    h.state.commitMessage = "my draft";
    h.setAmend(true);
    expect(h.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "fetch-amend-commit", hash: "HEAD" }));
    // A list loaded before Amend was checked may hold an old HEAD: only the
    // answer to the request Amend made fills the message.
    h.message({ type: "recent-commits-loaded", commits: [{ hash: "old", subject: "Old", message: "Old" }] });
    expect(h.state.commitMessage).toBe("my draft");
    h.message({
      type: "recent-commits-loaded", currentUser: "Me <me@example.com>", requestId: lastRequestId(),
      commits: [{ hash: "head", subject: "Subject", message: "Subject\n\nBody", author: "Other <other@example.com>" }],
    });
    expect(h.state.commitMessage).toBe("Subject\n\nBody");
    expect(h.state.author).toBe("Other <other@example.com>");
    expect(h.state.messageHistory).toEqual(["my draft"]);
    h.setAmend(false);
    expect(h.state.commitMessage).toBe("my draft");
    expect(h.state.author).toBe("");

    // An amended commit by the current user leaves Author empty.
    h.state.author = "Someone <s@example.com>";
    h.setAmend(true);
    h.message({
      type: "recent-commits-loaded", currentUser: "Me <me@example.com>", requestId: lastRequestId(),
      commits: [{ hash: "head", subject: "Mine", message: "Mine", author: "Me <me@example.com>" }],
    });
    expect(h.state.author).toBe("");
    h.setAmend(false);
    expect(h.state.author).toBe("Someone <s@example.com>");

    // A message typed while the amended commit loads is kept.
    h.state.commitMessage = "draft";
    h.setAmend(true);
    h.state.commitMessage = "typed meanwhile";
    h.message({
      type: "recent-commits-loaded", requestId: lastRequestId(),
      commits: [{ hash: "head", subject: "Subject", message: "Subject" }],
    });
    expect(h.state.commitMessage).toBe("typed meanwhile");
    h.setAmend(false);

    // HEAD requested, then an older commit picked: a late failure of the
    // first request changes neither the target nor the message.
    h.state.commitMessage = "";
    h.state.author = "";
    h.setAmend(true);
    const first = lastRequestId();
    h.setAmend(true, "older");
    h.message({
      type: "recent-commits-loaded", requestId: lastRequestId(),
      commits: [{ hash: "head", subject: "Head" }, { hash: "older", subject: "Older", message: "Older", author: "Old <o@example.com>" }],
    });
    expect(h.state.amendTargetHash).toBe("older");
    expect(h.state.commitMessage).toBe("Older");
    h.message({ type: "recent-commits-loaded", requestId: first, commits: [], failed: true });
    expect(h.state.amendTargetHash).toBe("older");
    expect(h.state.commitMessage).toBe("Older");
    h.setAmend(false);

    // An Author typed while the amended commit loads is kept.
    h.setAmend(true);
    h.state.author = "Typed <t@example.com>";
    h.message({
      type: "recent-commits-loaded", requestId: lastRequestId(),
      commits: [{ hash: "head", subject: "Head", message: "Head", author: "Other <other@example.com>" }],
    });
    expect(h.state.author).toBe("Typed <t@example.com>");
  });

  it("clears the author and re-enables Git hooks after a successful commit", () => {
    const h = createHarness();
    h.elements.set("root", h.element());
    h.state.staged = [file("a.ts", true)];
    h.state.commitMessage = "message";
    h.state.author = "Other <other@example.com>";
    h.state.noVerify = true;
    h.doCommit();
    expect(h.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "commit-no-verify", author: "Other <other@example.com>" }));
    h.message({ type: "commit-success", hash: "abc" });
    expect(h.state.author).toBe("");
    expect(h.state.noVerify).toBe(false);
  });

  it("formats node counts and moved-from paths like IntelliJ", () => {
    const h = createHarness();
    expect(h.formatNodeCount(0)).toBe("");
    expect(h.formatNodeCount(1)).toBe("1 file");
    expect(h.formatNodeCount(1234)).toBe("1,234 files");
    expect(h.formatNodeCount(2, 1)).toBe("1 directory and 2 files");
    expect(h.relativePathFrom("a/b/new.ts", "a/c/old.ts")).toBe("../c/old.ts");
    expect(h.relativePathFrom("new.ts", "src/old.ts")).toBe("src/old.ts");
  });

  it("reenables operation controls when a staging acknowledgement releases the last pending path", () => {
    const h = createHarness();
    const banner = h.element();
    const button = h.element();
    Object.defineProperty(banner, "innerHTML", { set: () => { button.disabled = false; }, get: () => "" });
    banner.children = [button];
    h.elements.set("operation-banner", banner);
    // GitMergeRebaseWidgetGroup: "Continue Rebase".
    h.elements.set("cp-op-continue", button);
    h.state.operationState = { type: "rebase" };
    h.state.unstaged = [file("a.ts")];
    h.requestStaging(["a.ts"], true);
    const requestId = h.postMessage.mock.lastCall![0].requestId;
    expect(button.disabled).toBe(true);
    h.message({ type: "staged-files-updated", staged: [file("a.ts", true)], unstaged: [] });
    expect(button.disabled).toBe(true);
    h.message({ type: "staging-operation-finished", requestId });
    expect(button.disabled).toBe(false);
  });


  it("Show Diff on several files opens one diff that steps through them, lead file first", () => {
    const h = createHarness();
    h.state.staged = [file("a.ts", true)];
    h.state.unstaged = [file("b.ts"), file("c.ts")];
    h.state.selectedFileKeys = ["unstaged:b.ts", "staged:a.ts"];
    h.state.selectedFile = { path: "a.ts", staged: true };
    h.openSelectedFileDiff();
    const message = h.postMessage.mock.calls.at(-1)![0];
    expect(message.type).toBe("open-diffs");
    expect(message.diffs.map((diff: any) => [diff.filePath, diff.rightRef])).toEqual([["a.ts", "__index__"], ["b.ts", "__working__"]]);
    h.state.selectedFileKeys = ["unstaged:c.ts"];
    h.state.selectedFile = { path: "c.ts", staged: false };
    h.openSelectedFileDiff();
    expect(h.postMessage.mock.calls.at(-1)![0]).toMatchObject({ type: "open-diff", filePath: "c.ts" });
  });

  it("Jump to Source opens every selected file", () => {
    const h = createHarness();
    h.state.unstaged = [file("b.ts"), file("c.ts")];
    h.state.selectedFileKeys = ["unstaged:b.ts", "unstaged:c.ts"];
    h.jumpToSourceFromTree();
    expect(h.postMessage).toHaveBeenLastCalledWith({ type: "open-files-in-editor", paths: ["b.ts", "c.ts"] });
  });

  it("takes Commit All from the view's options menu and reports the setting back", () => {
    const h = createHarness();
    h.message({ type: "set-commit-all", enabled: false });
    expect(h.state.commitAllEnabled).toBe(false);
    expect(h.postMessage).toHaveBeenLastCalledWith({ type: "commit-all-changed", enabled: false });
  });

  it("keeps Commit enabled while the status refreshes", () => {
    const h = createHarness();
    h.state.statusLoading = true;
    expect(h.isCommitReady()).toBe(true);
    h.state.committing = true;
    expect(h.isCommitReady()).toBe(false);
  });
});


const createHarnessForRoots = (saved: unknown = null) => createHarness(saved);

describe("Commit view with several Git roots (RepositoryChangesGroupingPolicy)", () => {
  const createBaseHarness = createHarnessForRoots;
  const roots = [
    { path: "a", name: "a", branch: "main", color: 0 },
    { path: "b", name: "b", branch: "main", color: 1 },
    { path: "b/libs/core", name: "core", branch: "core-dev", color: 2 },
  ];
  // escapeHtml goes through a DOM text node: give the harness one.
  function createHarness() {
    const h = createBaseHarness();
    h.document.createElement = () => {
      const created = h.element();
      let text = "";
      Object.defineProperty(created, "textContent", {
        get: () => text,
        set: (value: string) => {
          text = value;
          created.innerHTML = String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
        },
      });
      return created;
    };
    return h;
  }
  function rendered(h: ReturnType<typeof createHarness>): string {
    const container = h.element();
    h.elements.set("file-lists", container);
    h.renderFileLists();
    return container.innerHTML;
  }
  const names = (html: string) => [...html.matchAll(/repo-node-name"[^>]*>([^<]*)</g)].map((match) => match[1]);

  it("groups each status node by root with color, count and branch; a submodule's gitlink stays with its parent", () => {
    const h = createHarness();
    h.message({
      type: "staged-files-updated",
      staged: [],
      unstaged: [file("b/libs/core"), file("b/libs/core/core.txt"), file("a/README.md"), file("b/README.md")],
      roots,
    });
    const html = rendered(h);
    expect(names(html)).toEqual(["a", "b", "core"]);
    expect(html).toContain('repo-color-box repo-color-2');
    expect(html).toContain('<span class="repo-branch-label">core-dev</span>');
    // b holds README.md and the libs/core gitlink: 2 files.
    expect(html).toMatch(/repo-node-name" title="b">b<\/span>\s*<span class="stage-root-count">2 files<\/span>/);
    expect(html).not.toContain("repo-include-check");
  });

  it("checks staged roots when several are staged and commits only the checked ones", () => {
    const h = createHarness();
    h.message({
      type: "staged-files-updated",
      staged: [file("a/README.md", true), file("b/libs/core/core.txt", true)],
      unstaged: [file("b/README.md")],
      roots,
    });
    const html = rendered(h);
    expect([...html.matchAll(/repo-include-check" data-root-path="([^"]*)"/g)].map((match) => match[1])).toEqual(["a", "b/libs/core"]);
    h.state.commitMessage = "msg";
    h.state.excludedRoots = ["a"];
    h.doCommit();
    expect(h.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "commit", roots: ["b/libs/core"] }));

    const none = createHarness();
    none.message({ type: "staged-files-updated", staged: [file("a/x", true), file("b/y", true)], unstaged: [], roots });
    none.state.commitMessage = "msg";
    none.state.excludedRoots = ["a", "b"];
    none.doCommit();
    expect(none.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "commit" }));
    // GitStageCommitProgressPanel: error.no.selected.roots.to.commit.
    expect(none.state.commitCheckError).toBe("Select roots to commit");
  });

  it("includes a root again once it is staged anew (GitStageRootInclusionModel.updateInclusion)", () => {
    const h = createHarness();
    h.message({ type: "staged-files-updated", staged: [file("a/x", true), file("b/y", true)], unstaged: [], roots });
    h.state.excludedRoots = ["b"];
    h.message({ type: "staged-files-updated", staged: [file("a/x", true)], unstaged: [file("b/y")], roots });
    expect(h.state.excludedRoots).toEqual([]);
  });

  it("one root keeps the plain tree, and Group By ▸ Repository can turn grouping off", () => {
    const single = createHarness();
    single.message({ type: "staged-files-updated", staged: [], unstaged: [file("src/a.ts")] });
    expect(rendered(single)).not.toContain("repo-node-row");

    const off = createHarness();
    off.message({ type: "staged-files-updated", staged: [], unstaged: [file("a/README.md"), file("b/README.md")], roots });
    off.state.groupByRepository = false;
    expect(rendered(off)).not.toContain("repo-node-row");
  });

  it("shows files outside the workspace folders in their own node (non-project files)", () => {
    const h = createHarness();
    h.message({ type: "commit-repository-changed", workspaceRoot: "/x/mono", generation: 1 });
    h.message({
      type: "staged-files-updated",
      staged: [],
      unstaged: [file("packages/app/index.js"), file("packages/lib/lib.js"), file("README.md")],
      scopes: ["packages/app"],
    });
    const html = rendered(h);
    const outside = html.slice(html.indexOf("outside-project-group"));
    expect(outside).toContain(">mono</span>");
    expect(outside).toContain("2 files");
    expect(outside).toContain('data-path="README.md"');
    expect(outside).not.toContain("index.js");
    expect(html.indexOf("index.js")).toBeLessThan(html.indexOf("outside-project-group"));
  });

  // ── B9: changelists mode, MERGE_MSG, Shelf lists, diff titles ──

  it("暂存区模式和变更列表模式都预填 MERGE_MSG（GitMergeCommitMessagePolicy 是 DefaultCommitMessagePolicy），结束后恢复原草稿", () => {
    const h = createHarness();
    h.state.commitMessage = "my draft";
    h.message({ type: "operation-state", state: { type: "merge", message: "Merge branch 'feature'" } });
    expect(h.state.commitMessage).toBe("Merge branch 'feature'");
    h.message({ type: "operation-state", state: { type: "merge", message: "Merge branch 'feature'" } });
    expect(h.state.commitMessage).toBe("Merge branch 'feature'");
    h.message({ type: "operation-state", state: { type: "none" } });
    expect(h.state.commitMessage).toBe("my draft");

    const cl = createHarness();
    cl.message({ type: "local-changes-mode", changelists: true });
    cl.message({ type: "operation-state", state: { type: "merge", message: "Merge branch 'feature'" } });
    expect(cl.state.commitMessage).toBe("Merge branch 'feature'");
  });

  it("多仓库时不预填 MERGE_MSG（GitMergeCommitMessagePolicy.enabled = getSingleGitRepository != null）", () => {
    const h = createHarness();
    h.state.repoRoots = [{ path: "/a", name: "a", color: 0 }, { path: "/b", name: "b", color: 1 }];
    h.message({ type: "operation-state", state: { type: "merge", message: "Merge branch 'feature'" } });
    expect(h.state.commitMessage).toBe("");
  });

  it("只有冲突文件、没有暂存时按钮是 Commit All（GitStageCommitPanel.isCommitAll：未合并文件算 changed）", () => {
    const h = createHarness();
    h.state.unstaged = [{ path: "conflict.txt", staged: false, status: "conflicted" }];
    h.message({ type: "operation-state", state: { type: "merge" } });
    expect(h.commitActionName()).toBe("Commit All");
    h.state.staged = [file("conflict.txt", true)];
    h.state.unstaged = [];
    expect(h.commitActionName()).toBe("Commit");
  });

  it("Stash 列表刷新后没有选中时选中第一个（SavedPatchesTree.restoreState → selectFirstNode）", () => {
    const h = createHarness();
    h.message({ type: "stash-list-loaded", entries: [
      { index: 0, hash: "s0", ref: "stash@{0}", message: "On main: first", date: 1 },
      { index: 1, hash: "s1", ref: "stash@{1}", message: "On main: second", date: 1 },
    ] });
    expect(h.state.selectedStashHash).toBe("s0");
    expect(h.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "fetch-stash-changes", hash: "s0" }));
  });

  it("变更列表模式：默认包含活动列表的已跟踪改动，未跟踪文件勾选后才提交", () => {
    const h = createHarness();
    h.message({ type: "local-changes-mode", changelists: true });
    h.state.staged = [{ path: "staged.ts", staged: true, status: "added" }];
    h.state.unstaged = [file("a.ts"), file("other.ts"), { path: "new.ts", staged: false, status: "untracked" }];
    h.state.changelists = [
      { id: "default", name: "Changes", isDefault: true, files: ["a.ts", "staged.ts"] },
      { id: "cl-2", name: "Later", isDefault: false, files: ["other.ts"] },
    ];
    const groups = h.changelistGroups();
    expect(groups.lists.map((group: any) => [group.list.name, group.files.map((change: any) => change.path)])).toEqual([
      ["Changes", ["staged.ts", "a.ts"]], ["Later", ["other.ts"]],
    ]);
    expect(groups.unversioned.map((change: any) => change.path)).toEqual(["new.ts"]);
    expect(h.includedChangelistPaths()).toEqual(["staged.ts", "a.ts"]);
    h.setIncludedInCommit(["new.ts"], true);
    h.setIncludedInCommit(["a.ts"], false);
    expect(h.commitOptionsPayload()).toMatchObject({ changes: ["staged.ts", "new.ts"], commitAll: undefined, roots: undefined });
    expect(h.isCommitAllActive()).toBe(false);
    h.setIncludedInCommit(["staged.ts", "new.ts"], false);
    h.state.commitMessage = "msg";
    expect(h.checkCommitCanRun()).toBe(false);
    expect(h.state.commitCheckError).toBe("Select files to commit");
  });

  it("Diff 标题：暂存区 \"Commit: name\"，变更列表 HEAD ↔ 本地 \"Changes: name\"", () => {
    const h = createHarness();
    h.state.unstaged = [file("src/a.ts")];
    expect(h.buildCommitPanelDiffMessage("src/a.ts", false)).toMatchObject({ title: "Commit: a.ts", leftRef: "__index__", rightRef: "__working__" });
    h.message({ type: "local-changes-mode", changelists: true });
    h.state.staged = [file("src/a.ts", true)];
    expect(h.buildCommitPanelDiffMessage("src/a.ts", false)).toMatchObject({ title: "Changes: a.ts", leftRef: "HEAD", rightRef: "__working__" });
  });

  it("Shelf 列表：Already Unshelved 默认隐藏，Recently Deleted 单独列出", () => {
    const h = createHarness();
    h.state.shelves = [
      { id: "s1", name: "main", createdAt: 1, files: [], patches: {} },
      { id: "s2", name: "applied", createdAt: 3, files: [], patches: {}, recycled: true },
      { id: "s3", name: "gone", createdAt: 2, files: [], patches: {}, deleted: true },
    ];
    expect(h.shownShelves().map((shelf: any) => shelf.id)).toEqual(["s1"]);
    expect(h.deletedShelves().map((shelf: any) => shelf.id)).toEqual(["s3"]);
    h.state.showRecycledShelves = true;
    expect(h.shownShelves().map((shelf: any) => shelf.id)).toEqual(["s2", "s1"]);
  });
  it("Shelf 标签按 ShelfTree：list 节点 \"N files, 日期\"，展开后列文件，Recently Deleted 单独节点", () => {
    const h = createHarness();
    const now = Date.now();
    h.state.shelves = [
      { id: "s1", name: "Work", createdAt: now - 3 * 60000, files: [{ path: "src/a.ts", status: "modified" }, { path: "b.txt", status: "modified" }], patches: {} },
      { id: "s3", name: "gone", createdAt: now, files: [{ path: "c.txt", status: "modified" }], patches: {}, deleted: true },
    ];
    let html = h.renderShelfTreeRows();
    expect(html).toContain("Work");
    expect(html).toContain("2 files</span>, 3 minutes ago");
    expect(html).not.toContain("a.ts");
    expect(html).toContain("Recently Deleted");
    expect(html).not.toContain("gone");
    h.state.expandedShelfIds = ["s1"];
    html = h.renderShelfTreeRows();
    expect(html).toContain('data-shelf-key="shelf:s1|f:src/a.ts"');
    expect(html).toContain('<span class="file-dir">src</span>');
    expect(html).toContain('<span class="file-dir">/</span>');
  });

  it("Shelf 选择：list 节点代表全部文件，文件行只取选中的", () => {
    const h = createHarness();
    h.state.shelves = [{ id: "s1", name: "Work", createdAt: 1, files: [{ path: "src/a.ts", status: "modified" }, { path: "b.txt", status: "modified" }], patches: {} }];
    h.state.selectedShelfId = "s1";
    h.state.savedSelection.shelf = ["shelf:s1"];
    expect(h.shelfSelectedFiles().map((file: any) => file.path)).toEqual(["src/a.ts", "b.txt"]);
    h.state.savedSelection.shelf = ["shelf:s1|f:b.txt"];
    expect(h.shelfSelectedFiles().map((file: any) => file.path)).toEqual(["b.txt"]);
    h.state.savedSelection.shelf = ["shelf:s1|dir:src"];
    expect(h.shelfSelectedFiles().map((file: any) => file.path)).toEqual(["src/a.ts"]);
  });

  it("ShelvedChangesPopupMenu 顺序与置灰（Restore 只对已删除的）", () => {
    const h = createHarness();
    h.state.shelves = [{ id: "s1", name: "Work", createdAt: 1, files: [{ path: "b.txt", status: "modified" }], patches: {} }];
    h.state.selectedShelfId = "s1";
    const items = h.shelfPopupMenuItems();
    expect(items.map((item: any) => item.kind === "separator" ? "---" : item.label)).toEqual([
      "Unshelve…", "Restore", "Show Diff", "Show Diff in a New Tab", "Compare with Local", "Create Patch…",
      "Copy as Patch to Clipboard", "Import Patches…", "---", "Rename…", "Delete…",
    ]);
    expect(items.find((item: any) => item.label === "Restore").disabled).toBe(true);
    expect(items.find((item: any) => item.label === "Rename…").kbd).toBe("F2");
    h.state.shelves[0].deleted = true;
    expect(h.shelfPopupMenuItems().find((item: any) => item.label === "Restore").disabled).toBe(false);
  });

  it("formatPrettyDateTime：一小时内 \"N minutes ago\"，当天 \"Today\"", () => {
    const h = createHarness();
    const now = new Date(2026, 9, 20, 12, 0, 0);
    expect(h.formatPrettyDateTime(now.getTime() - 3 * 60000, now)).toBe("3 minutes ago");
    expect(h.formatPrettyDateTime(now.getTime() - 20000, now)).toBe("Moments ago");
    expect(h.formatPrettyDateTime(now.getTime() - 3 * 3600000, now)).toMatch(/^Today /);
  });
});

