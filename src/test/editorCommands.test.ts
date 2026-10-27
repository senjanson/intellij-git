import { beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const mocks = vi.hoisted(() => ({
  executeCommand: vi.fn(),
  showQuickPick: vi.fn(),
  showErrorMessage: vi.fn(),
  showInformationMessage: vi.fn(),
  writeText: vi.fn(),
  openTextDocument: vi.fn(),
  showTextDocument: vi.fn(),
  activeEditor: undefined as any,
}));

vi.mock("vscode", () => ({
  commands: { executeCommand: mocks.executeCommand },
  window: {
    showQuickPick: mocks.showQuickPick,
    showErrorMessage: mocks.showErrorMessage,
    showInformationMessage: mocks.showInformationMessage,
    showTextDocument: mocks.showTextDocument,
    get activeTextEditor() {
      return mocks.activeEditor;
    },
  },
  workspace: { openTextDocument: mocks.openTextDocument },
  env: { clipboard: { writeText: mocks.writeText } },
  QuickPickItemKind: { Separator: -1 },
  Range: class {
    constructor(readonly startLine: number, readonly startCharacter: number, readonly endLine: number, readonly endCharacter: number) {}
  },
  Uri: {
    from: (parts: any) => ({ ...parts, toString: () => `${parts.scheme}:${parts.path}?${parts.query}` }),
  },
}));

import {
  annotateRevision,
  compareWithBranch,
  compareWithRevision,
  compareWithSameVersion,
  copyRevisionNumber,
  diffTitle,
  setFolderChangesOpener,
  showDiffFromAnnotation,
} from "../editorCommands";
import {
  filesUpdatedInCommits,
  gitOperationFailed,
  notifyUpdated,
  pushAndDescribe,
  pushedCommits,
} from "../notifications";
import { buildVcsOperations } from "../vcsOperationsPopup";

const fileUri = { scheme: "file", fsPath: "/repo/src/app.ts", toString: () => "file:///repo/src/app.ts" };

function target(service: any) {
  return { service: { workspaceRoot: "/repo", ...service }, uri: fileUri as any, relativePath: "src/app.ts", line: 4 };
}

const query = (uri: any) => new URLSearchParams(uri.query);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.activeEditor = undefined;
});

describe("Compare (Git.FileActions)", () => {
  it("Compare with Same Repository Version: the file's last revision against Local, at the caret line", async () => {
    const getLastCommitForPath = vi.fn().mockResolvedValue("1234567890abcdef");
    await compareWithSameVersion(target({ getLastCommitForPath }));
    const [command, left, right, title, options] = mocks.executeCommand.mock.calls[0];
    expect(command).toBe("vscode.diff");
    expect(left.scheme).toBe("intellij-git");
    expect(query(left).get("ref")).toBe("1234567890abcdef");
    expect(right).toBe(fileUri);
    expect(title).toBe("app.ts (12345678 ↔ Local)");
    expect(options.selection).toMatchObject({ startLine: 4 });
  });

  it("Compare with Revision… lists the File Revisions and uses the path of a renamed revision", async () => {
    const getFileRevisions = vi.fn().mockResolvedValue([
      { hash: "a".repeat(40), message: "rename\n\nbody", authorName: "Ann", authorTimestamp: 1700000000, path: "src/old.ts" },
    ]);
    mocks.showQuickPick.mockImplementation(async (items: any[]) => items[0]);
    await compareWithRevision(target({ getFileRevisions }));
    const [items, options] = mocks.showQuickPick.mock.calls[0];
    expect(options.title).toBe("File Revisions");
    expect(items[0]).toMatchObject({ label: "aaaaaaaa", detail: "rename" });
    const [, left, , title] = mocks.executeCommand.mock.calls[0];
    expect(left.path).toBe("/src/old.ts");
    expect(title).toBe("app.ts (aaaaaaaa ↔ Local)");
  });

  it("Compare with Branch or Tag… titles the sides \"branch\" and \"current (Local)\" and reports a missing file", async () => {
    const getBranches = vi.fn().mockResolvedValue({
      current: "main",
      branches: [
        { name: "main", current: true },
        { name: "feature", current: false },
        { name: "origin/main", remote: "origin" },
        { name: "origin/HEAD", remote: "origin" },
      ],
      tags: [{ name: "v1", hash: "h" }],
    });
    const pathExistsInRevision = vi.fn().mockResolvedValue(true);
    const getRecentCheckoutBranches = vi.fn().mockResolvedValue(["main", "feature"]);
    mocks.showQuickPick.mockImplementation(async (items: any[]) => items.find((item) => item.ref === "feature"));
    await compareWithBranch(target({ getBranches, pathExistsInRevision, getRecentCheckoutBranches }));
    const items = mocks.showQuickPick.mock.calls[0][0];
    // E-22 (ij/editor-ij-11c-compare-branch.png): "Select Branch to Compare", Recent above Local.
    expect(mocks.showQuickPick.mock.calls[0][1].title).toBe("Select Branch to Compare");
    expect(items.map((item: any) => item.label)).toEqual(["Recent", "feature", "Local", "feature", "Remote", "origin/main", "Tags", "v1"]);
    expect(mocks.executeCommand.mock.calls[0][3]).toBe("app.ts (feature ↔ main (Local))");

    mocks.executeCommand.mockClear();
    pathExistsInRevision.mockResolvedValue(false);
    mocks.showQuickPick.mockImplementation(async (list: any[]) => list.find((item) => item.ref === "v1"));
    await compareWithBranch(target({ getBranches, pathExistsInRevision, getRecentCheckoutBranches }));
    expect(mocks.showErrorMessage).toHaveBeenCalledWith("File src/app.ts doesn't exist in tag 'v1'");
    expect(mocks.executeCommand).not.toHaveBeenCalled();
  });

  it("compares a folder with a branch or revision as its list of changes (E-02, DvcsCompareWithAction)", async () => {
    const opener = vi.fn();
    setFolderChangesOpener(opener);
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "ijg-folder-"));
    try {
      const folderTarget = { ...target({
        getBranches: vi.fn().mockResolvedValue({ current: "main", branches: [{ name: "main" }, { name: "feature" }], tags: [] }),
        getRecentCheckoutBranches: vi.fn().mockResolvedValue([]),
        pathExistsInRevision: vi.fn().mockResolvedValue(true),
        getFolderRevisions: vi.fn().mockResolvedValue([{ hash: "f".repeat(40), message: "m", authorName: "A", authorTimestamp: 0, path: "src" }]),
      }), uri: { scheme: "file", fsPath: folder } as any, relativePath: "src" };
      mocks.showQuickPick.mockImplementation(async (items: any[]) => items.find((item) => item.ref === "feature"));
      await compareWithBranch(folderTarget);
      expect(opener).toHaveBeenLastCalledWith(folderTarget.service, "feature", "src", "Difference Between feature and main (Local) Versions in src");
      mocks.showQuickPick.mockImplementation(async (items: any[]) => items[0]);
      await compareWithRevision(folderTarget);
      expect(folderTarget.service.getFolderRevisions).toHaveBeenCalledWith("src");
      expect(opener).toHaveBeenLastCalledWith(folderTarget.service, "f".repeat(40), "src", "Difference Between ffffffff and Local Versions in src");
      expect(mocks.executeCommand).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it("diff titles use the file name", () => {
    expect(diffTitle("a/b/c.ts", "x", "Local")).toBe("c.ts (x ↔ Local)");
  });
});

describe("annotation gutter popup actions", () => {
  const uri = { scheme: "file", toString: () => "file:///repo/src/app.ts" };
  const lineBlame = {
    hash: "c".repeat(40),
    shortHash: "cccccccc",
    lineNumber: 3,
    originalLineNumber: 10,
    filename: "src/app.ts",
    previousHash: "d".repeat(40),
    previousFilename: "src/old.ts",
    isUncommitted: false,
  };
  const provider = {
    getLineBlame: vi.fn((_uri: unknown, line: number) => (line === 2 ? lineBlame : undefined)),
    getSource: vi.fn(() => ({ workspaceRoot: "/repo", relativePath: "src/app.ts", service: {} })),
    getLastRevision: vi.fn(() => "e".repeat(40)),
    annotate: vi.fn(),
  };

  it("Show Diff opens the line's change (previous revision → revision) at the original line", async () => {
    await showDiffFromAnnotation(provider as any, { lineNumber: 3, uri });
    const [, left, right, title, options] = mocks.executeCommand.mock.calls[0];
    expect(query(left).get("ref")).toBe("d".repeat(40));
    expect(left.path).toBe("/src/old.ts");
    expect(query(right).get("ref")).toBe("c".repeat(40));
    expect(title).toBe("app.ts (dddddddd ↔ cccccccc)");
    expect(options.selection).toMatchObject({ startLine: 9 });
  });

  it("Copy Revision Number copies the full hash; uncommitted lines do nothing", async () => {
    await copyRevisionNumber(provider as any, { lineNumber: 3, uri });
    expect(mocks.writeText).toHaveBeenCalledWith("c".repeat(40));
    await copyRevisionNumber(provider as any, { lineNumber: 1, uri });
    expect(mocks.writeText).toHaveBeenCalledTimes(1);
  });

  it("Annotate Previous Revision opens the previous version in a new tab and annotates it", async () => {
    const document = { lineCount: 50 };
    const editor = { document };
    mocks.openTextDocument.mockResolvedValue(document);
    mocks.showTextDocument.mockResolvedValue(editor);
    await annotateRevision(provider as any, { lineNumber: 3, uri }, true);
    const opened = mocks.openTextDocument.mock.calls[0][0];
    expect(query(opened).get("ref")).toBe("d".repeat(40));
    // E-06: the tab is titled like IntelliJ's revision file, "old.ts (dddddddd)".
    expect(opened.path).toBe("/src/old.ts (dddddddd)");
    expect(query(opened).get("path")).toBe("src/old.ts");
    expect(mocks.showTextDocument.mock.calls[0][1]).toMatchObject({ preview: false, selection: { startLine: 9 } });
    expect(provider.annotate).toHaveBeenCalledWith(editor);
  });

  it("Annotate Previous Revision on a line not committed yet annotates the file's last revision (E-19)", async () => {
    const document = { lineCount: 50 };
    mocks.openTextDocument.mockClear();
    mocks.openTextDocument.mockResolvedValue(document);
    mocks.showTextDocument.mockResolvedValue({ document });
    await annotateRevision(provider as any, { lineNumber: 1, uri }, true);
    const opened = mocks.openTextDocument.mock.calls[0][0];
    expect(query(opened).get("ref")).toBe("e".repeat(40));
    expect(opened.path).toBe("/src/app.ts (eeeeeeee)");
    // Annotate Revision stays disabled there.
    mocks.openTextDocument.mockClear();
    await annotateRevision(provider as any, { lineNumber: 1, uri }, false);
    expect(mocks.openTextDocument).not.toHaveBeenCalled();
  });
});

describe("notification texts (GitBundle / VcsBundle)", () => {
  it("formats choice texts like IntelliJ", () => {
    expect(filesUpdatedInCommits(1, 1)).toBe("1 file updated in 1 commit");
    expect(filesUpdatedInCommits(3, 2)).toBe("3 files updated in 2 commits");
    expect(pushedCommits(1, "origin/main")).toBe("Pushed 1 commit to origin/main");
    expect(gitOperationFailed("Pull")).toBe("Git Pull failed");
  });

  it("describes a push by what it sent: commits, a new branch, or nothing", async () => {
    const service = {
      remoteBranchExists: vi.fn().mockResolvedValue(true),
      getAheadCommits: vi.fn().mockResolvedValue([{}, {}]),
      pushBranch: vi.fn().mockResolvedValue(""),
    };
    expect(await pushAndDescribe(service as any, "origin", "main", false, false, "main")).toBe("Pushed 2 commits to origin/main");
    expect(service.pushBranch).toHaveBeenCalledWith("origin", "main", false, false, "main");
    service.remoteBranchExists.mockResolvedValue(false);
    expect(await pushAndDescribe(service as any, "origin", "topic", false, true)).toBe("Pushed topic to new branch origin/topic");
    service.remoteBranchExists.mockResolvedValue(true);
    service.getAheadCommits.mockResolvedValue([]);
    expect(await pushAndDescribe(service as any, "origin", "main")).toBe("Everything is up to date");
  });

  it("reports an update as files and commits, or all files up to date", async () => {
    const service = { getUpdateStats: vi.fn().mockResolvedValue({ files: 4, commits: 2 }) };
    await notifyUpdated(service as any, "before");
    expect(mocks.showInformationMessage).toHaveBeenLastCalledWith("4 files updated in 2 commits");
    service.getUpdateStats.mockResolvedValue({ files: 0, commits: 0 });
    await notifyUpdated(service as any, "before");
    expect(mocks.showInformationMessage).toHaveBeenLastCalledWith("All files are up to date");
  });
});

describe("VCS Operations popup (GitQuickListContentProvider)", () => {
  const all = new Set([
    "intellijGit.commit",
    "intellijGit.stageAllTracked",
    "intellijGit.rollbackFile",
    "intellijGit.rollbackChanges",
    "intellijGit.showFileHistory",
    "intellijGit.toggleBlame",
    "intellijGit.closeAnnotations",
    "intellijGit.compareWithSameVersion",
    "intellijGit.showBranches",
    "intellijGit.push",
    "intellijGit.stashChanges",
    "intellijGit.unstashChanges",
    "intellijGit.log.worktrees",
    "intellijGit.copyCurrentBranchName",
    "intellijGit.resolveConflicts",
    "intellijGit.unshallow",
    "files.openTimeline",
  ]);
  const labels = (entries: any[]) => entries.map((entry) => ("separator" in entry ? `--${entry.separator}` : `${entry.label}${entry.disabled ? " [disabled]" : ""}`));

  it("lists the Git section in IntelliJ order (VcsQuickListContentProviderBase + GitQuickListContentProvider)", () => {
    expect(labels(buildVcsOperations({
      hasFile: true, fileName: "README.md", fileChanged: false, annotated: false, shallow: true,
      trackedUnstaged: false, hasStashes: false, hasConflicts: false, availableCommands: all,
    }))).toEqual([
      "--Git",
      "Commit…",
      "Stage All Tracked [disabled]",
      "Rollback… [disabled]",
      "--",
      "Show History for README.md",
      "Annotate",
      "Show Diff [disabled]",
      "--",
      "Branches…",
      "Push…",
      "Stash Changes…",
      "Unstash Changes… [disabled]",
      "--",
      "Worktrees…",
      "Copy Branch Name",
      "Unshallow repository",
      "--",
      "Show Local History…",
    ]);
  });

  it("numbers the first ten actions 1–9, 0 with icons and shortcuts; Resolve Conflicts only with conflicts", async () => {
    const { vcsOperationItems } = await import("../vcsOperationsPopup");
    const entries = buildVcsOperations({
      hasFile: true, fileChanged: true, annotated: true, shallow: false, hasConflicts: true, availableCommands: all,
    });
    const items = vcsOperationItems(entries).filter((item: any) => item.operation);
    expect(items[0].label).toBe("$(git-commit) 1\u2002Commit…");
    expect(items[9].label).toMatch(/ 0\u2002Unstash Changes…$/);
    expect(items[10].label).toMatch(/\u2007\u2002Worktrees…$/);
    expect(labels(entries)).toContain("Close Annotations");
    expect(labels(entries)).toContain("Resolve Conflicts…");
  });

  it("enables Rollback… while the project has changes: the file's changes, else all changes (RollbackAction)", () => {
    const rollback = (context: any) => buildVcsOperations({ annotated: false, shallow: false, availableCommands: all, ...context })
      .find((entry: any) => entry.label === "Rollback…") as any;
    expect(rollback({ hasFile: false, hasChanges: true })).toMatchObject({ command: "intellijGit.rollbackChanges", disabled: false });
    expect(rollback({ hasFile: true, fileChanged: false, hasChanges: true })).toMatchObject({ command: "intellijGit.rollbackChanges", disabled: false });
    expect(rollback({ hasFile: true, fileChanged: true, hasChanges: true })).toMatchObject({ command: "intellijGit.rollbackFile", disabled: false });
    expect(rollback({ hasFile: true, fileChanged: false, hasChanges: false }).disabled).toBe(true);
  });

  it("keeps file actions without a file (disabled) and drops unregistered commands and empty sections", () => {
    const available = new Set([...all].filter((command) => command !== "intellijGit.showBranches" && !command.startsWith("files.")));
    const result = labels(buildVcsOperations({ hasFile: false, annotated: false, shallow: false, hasConflicts: false, availableCommands: available }));
    expect(result).toContain("Show History [disabled]");
    expect(result).not.toContain("Branches…");
    expect(result[result.length - 1]).toBe("Copy Branch Name");
  });
});

