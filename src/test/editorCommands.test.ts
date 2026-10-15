import { beforeEach, describe, expect, it, vi } from "vitest";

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
    mocks.showQuickPick.mockImplementation(async (items: any[]) => items.find((item) => item.ref === "feature"));
    await compareWithBranch(target({ getBranches, pathExistsInRevision }));
    const items = mocks.showQuickPick.mock.calls[0][0];
    expect(items.map((item: any) => item.label)).toEqual(["Local", "feature", "Remote", "origin/main", "Tags", "v1"]);
    expect(mocks.executeCommand.mock.calls[0][3]).toBe("app.ts (feature ↔ main (Local))");

    mocks.executeCommand.mockClear();
    pathExistsInRevision.mockResolvedValue(false);
    mocks.showQuickPick.mockImplementation(async (list: any[]) => list.find((item) => item.ref === "v1"));
    await compareWithBranch(target({ getBranches, pathExistsInRevision }));
    expect(mocks.showErrorMessage).toHaveBeenCalledWith("File src/app.ts doesn't exist in tag 'v1'");
    expect(mocks.executeCommand).not.toHaveBeenCalled();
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
    expect(opened.path).toBe("/src/old.ts");
    expect(mocks.showTextDocument.mock.calls[0][1]).toMatchObject({ preview: false, selection: { startLine: 9 } });
    expect(provider.annotate).toHaveBeenCalledWith(editor);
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
    "intellijGit.showFileHistory",
    "intellijGit.toggleBlame",
    "intellijGit.closeAnnotations",
    "intellijGit.compareWithSameVersion",
    "intellijGit.showBranches",
    "intellijGit.push",
    "intellijGit.stashChanges",
    "intellijGit.unstashChanges",
    "intellijGit.resolveConflicts",
    "intellijGit.unshallow",
  ]);
  const labels = (entries: any[]) => entries.map((entry) => ("separator" in entry ? `--${entry.separator}` : entry.label));

  it("lists the Git section in IntelliJ order", () => {
    expect(labels(buildVcsOperations({ hasFile: true, annotated: false, shallow: true, availableCommands: all }))).toEqual([
      "--Git",
      "Commit…",
      "--",
      "Show History",
      "Annotate with Git Blame",
      "Compare with Same Repository Version",
      "--",
      "Branches…",
      "Push…",
      "Stash Changes…",
      "Unstash Changes…",
      "--",
      "Resolve Conflicts…",
      "Unshallow repository",
    ]);
  });

  it("drops file actions without a file, unregistered commands and empty sections", () => {
    const available = new Set([...all].filter((command) => command !== "intellijGit.showBranches" && command !== "intellijGit.resolveConflicts"));
    expect(labels(buildVcsOperations({ hasFile: false, annotated: false, shallow: false, availableCommands: available }))).toEqual([
      "--Git",
      "Commit…",
      "--",
      "Push…",
      "Stash Changes…",
      "Unstash Changes…",
    ]);
    expect(labels(buildVcsOperations({ hasFile: true, annotated: true, shallow: false, availableCommands: all }))).toContain("Close Annotations");
  });
});
