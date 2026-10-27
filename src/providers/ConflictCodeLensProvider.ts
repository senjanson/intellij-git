import * as path from "path";
import * as vscode from "vscode";
import type { GitServiceManager } from "../git/GitServiceManager";

/**
 * MergeConflictResolveUtil.NotificationProvider: the editor of a conflicted
 * file says "File has unresolved merge conflicts" with "Resolve conflicts…",
 * and "Resolving merge conflicts is in progress" while its merge window is
 * open. VS Code has no editor notification panel, so it is a CodeLens on the
 * first line.
 */
export class ConflictCodeLensProvider implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this._onDidChange.event;
  /** Conflicted paths per repository root, until the next refresh. */
  private readonly _conflicts = new Map<string, Promise<Set<string>>>();

  constructor(
    private readonly _manager: GitServiceManager,
    private readonly _activeMergeFile: () => { workspaceRoot: string; path: string } | undefined,
  ) {}

  /** The repository state or the merge window changed. */
  refresh(): void {
    this._conflicts.clear();
    this._onDidChange.fire();
  }

  async provideCodeLenses(document: vscode.TextDocument): Promise<vscode.CodeLens[]> {
    const target = this.resolve(document.uri);
    if (!target) return [];
    let conflicts = this._conflicts.get(target.root);
    if (!conflicts) {
      conflicts = target.service.getConflictFiles()
        .then((files) => new Set(files.map((file) => file.path)))
        .catch(() => new Set<string>());
      this._conflicts.set(target.root, conflicts);
    }
    if (!(await conflicts).has(target.relativePath)) return [];
    const range = new vscode.Range(0, 0, 0, 0);
    const active = this._activeMergeFile();
    if (active && active.workspaceRoot === target.root && active.path === target.relativePath) {
      // link.label.editor.notification.merge.conflicts.resolve.in.progress
      return [new vscode.CodeLens(range, { title: "Resolving merge conflicts is in progress", command: "" })];
    }
    return [
      // link.label.editor.notification.merge.conflicts.suggest.resolve / ….suggest.resolve.show.window
      new vscode.CodeLens(range, { title: "File has unresolved merge conflicts", command: "" }),
      new vscode.CodeLens(range, {
        title: "Resolve conflicts…",
        command: "intellijGit.resolveFileConflicts",
        arguments: [document.uri],
      }),
    ];
  }

  /** Repository and repository-relative path of a working tree file. */
  resolve(uri: vscode.Uri) {
    if (uri.scheme !== "file") return undefined;
    try {
      const service = this._manager.getGitService(uri);
      const root = service.workspaceRoot;
      const relativePath = path.relative(root, uri.fsPath).split(path.sep).join("/");
      if (!relativePath || relativePath.startsWith("..") || path.isAbsolute(relativePath)) return undefined;
      return { service, root, relativePath };
    } catch {
      return undefined;
    }
  }

  dispose(): void {
    this._onDidChange.dispose();
  }
}
