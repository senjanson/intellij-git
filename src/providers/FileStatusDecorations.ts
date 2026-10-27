import * as vscode from "vscode";
import * as path from "path";
import type { FileChange } from "../types";

/** IntelliJ FileStatus of a changed file (the ones `git status` reports). */
export type FileStatusKind = "modified" | "added" | "deleted" | "unknown" | "mergedWithConflicts" | "ignored";

/** FileStatus texts, shown as the decoration tooltip. */
const FILE_STATUS_TEXT: Record<FileStatusKind, string> = {
  modified: "Modified",
  added: "Added",
  deleted: "Deleted",
  unknown: "Unversioned",
  mergedWithConflicts: "Merged with conflicts",
  ignored: "Ignored",
};

/** GitIndexStatusUtil.getFileStatus(StatusCode): R, C and T count as modified. */
function kindOf(change: FileChange): FileStatusKind {
  switch (change.status) {
    case "added": return "added";
    case "deleted": return "deleted";
    case "untracked": return "unknown";
    case "conflicted": return "mergedWithConflicts";
    default: return "modified";
  }
}

/**
 * LightFileStatus.StatusRecord.getFileStatus: a conflict, else the index status, else the work
 * tree status.
 */
export function fileStatusOf(staged?: FileChange, unstaged?: FileChange): FileStatusKind | undefined {
  if (unstaged?.status === "conflicted" || staged?.status === "conflicted") return "mergedWithConflicts";
  if (staged) return kindOf(staged);
  if (unstaged) return kindOf(unstaged);
  return undefined;
}

interface RootStatus {
  kinds: Map<string, FileStatusKind>;
  staged: Set<string>;
  /** Ignored files and folders (absolute, no trailing separator): FileStatus.IGNORED. */
  ignored: Set<string>;
  /** Files whose conflict was resolved during the operation in progress (MergeConflictManager.isResolvedConflict). */
  resolved: Set<string>;
}

/** Folders (absolute) from `file`'s parent up to, without, `root`. */
function ancestorsBelow(root: string, file: string): string[] {
  const result: string[] = [];
  for (let dir = path.dirname(file); dir !== root && dir.startsWith(root + path.sep); dir = path.dirname(dir)) result.push(dir);
  return result;
}

/**
 * The statuses the Commit view loads, per repository: file status kinds by absolute path, and
 * which files have staged changes or conflicts (`resourcePath in …` context keys).
 */
export class FileStatusStore implements vscode.Disposable {
  private readonly _roots = new Map<string, RootStatus>();
  private readonly _onDidChange = new vscode.EventEmitter<{ root: string; paths: string[]; all?: boolean }>();
  /** Absolute paths whose status changed; `all` when files below a folder may have changed too. */
  readonly onDidChange = this._onDidChange.event;

  update(root: string, staged: readonly FileChange[], unstaged: readonly FileChange[]): void {
    const absolute = (file: string) => path.join(root, file);
    const stagedByPath = new Map(staged.map((file) => [absolute(file.path), file]));
    const unstagedByPath = new Map(unstaged.map((file) => [absolute(file.path), file]));
    const kinds = new Map<string, FileStatusKind>();
    for (const file of new Set([...stagedByPath.keys(), ...unstagedByPath.keys()])) {
      const kind = fileStatusOf(stagedByPath.get(file), unstagedByPath.get(file));
      if (kind) kinds.set(file, kind);
    }
    const previous = this._roots.get(root);
    this._roots.set(root, {
      kinds,
      staged: new Set(stagedByPath.keys()),
      ignored: previous?.ignored ?? new Set(),
      resolved: previous?.resolved ?? new Set(),
    });
    const changed = new Set<string>();
    for (const [file, kind] of kinds) if (previous?.kinds.get(file) !== kind) changed.add(file);
    for (const file of previous?.kinds.keys() ?? []) if (!kinds.has(file)) changed.add(file);
    for (const file of stagedByPath.keys()) if (!previous?.staged.has(file)) changed.add(file);
    for (const file of previous?.staged ?? []) if (!stagedByPath.has(file)) changed.add(file);
    if (previous && changed.size === 0) return;
    this._updateContextKeys();
    this._onDidChange.fire({ root, paths: [...changed] });
  }

  /**
   * `git ls-files --others --ignored --exclude-standard --directory` of `root`: the ignored
   * files and folders (a folder entry ends with "/"); the files below an ignored folder are
   * ignored too.
   */
  updateIgnored(root: string, entries: readonly string[]): void {
    const status = this._roots.get(root) ?? { kinds: new Map(), staged: new Set(), ignored: new Set(), resolved: new Set() };
    const ignored = new Set(entries.map((entry) => path.join(root, entry.replace(/\/+$/, ""))));
    const changed = ignored.size !== status.ignored.size || [...ignored].some((file) => !status.ignored.has(file));
    status.ignored = ignored;
    this._roots.set(root, status);
    if (changed) this._onDidChange.fire({ root, paths: [], all: true });
  }

  /** Repository-relative paths of the conflicts resolved during the operation in progress (none when idle). */
  updateResolved(root: string, relativePaths: readonly string[]): void {
    const status = this._roots.get(root);
    if (!status) return;
    const resolved = new Set(relativePaths.map((file) => path.join(root, file)));
    if (resolved.size === status.resolved.size && [...resolved].every((file) => status.resolved.has(file))) return;
    status.resolved = resolved;
    this._updateContextKeys();
  }

  kind(fsPath: string): FileStatusKind | undefined {
    for (const status of this._roots.values()) {
      const kind = status.kinds.get(fsPath);
      if (kind) return kind;
    }
    // The deepest repository decides whether a path is ignored (a nested repository is not
    // ignored by the one around it).
    const root = [...this._roots.keys()]
      .filter((candidate) => fsPath === candidate || fsPath.startsWith(candidate + path.sep))
      .sort((a, b) => b.length - a.length)[0];
    const ignored = root ? this._roots.get(root)!.ignored : undefined;
    if (ignored?.size && (ignored.has(fsPath) || ancestorsBelow(root!, fsPath).some((dir) => ignored.has(dir)))) return "ignored";
    return undefined;
  }

  hasConflicts(root: string): boolean {
    for (const kind of this._roots.get(root)?.kinds.values() ?? []) if (kind === "mergedWithConflicts") return true;
    return false;
  }

  private _updateContextKeys(): void {
    const staged: string[] = [];
    const conflicted: string[] = [];
    const unannotatable: string[] = [];
    const unversioned = new Set<string>();
    const unversionedRoots: string[] = [];
    const resolved: string[] = [];
    for (const [root, status] of this._roots) {
      for (const file of status.staged) staged.push(vscode.Uri.file(file).path);
      for (const [file, kind] of status.kinds) {
        if (kind === "mergedWithConflicts") conflicted.push(vscode.Uri.file(file).path);
        // AnnotateLocalFileAction.isEnabled: not for UNKNOWN, ADDED (or IGNORED) files.
        if (kind === "unknown" || kind === "added") unannotatable.push(vscode.Uri.file(file).path);
        // ScheduleForAdditionAction.getUnversionedFiles: the file, or a folder with unversioned files.
        if (kind === "unknown") {
          unversioned.add(vscode.Uri.file(file.replace(/[\\/]+$/, "")).path);
          for (const dir of ancestorsBelow(root, file)) unversioned.add(vscode.Uri.file(dir).path);
          if (!unversionedRoots.includes(vscode.Uri.file(root).path)) unversionedRoots.push(vscode.Uri.file(root).path);
        }
      }
      for (const file of status.resolved) if (status.kinds.get(file) !== "mergedWithConflicts") resolved.push(vscode.Uri.file(file).path);
    }
    void vscode.commands.executeCommand("setContext", "intellijGit.unannotatableResources", unannotatable);
    // Editor titles and the change marker peek match them with `resourcePath in …`.
    void vscode.commands.executeCommand("setContext", "intellijGit.stagedResources", staged);
    void vscode.commands.executeCommand("setContext", "intellijGit.conflictedResources", conflicted);
    // Git ▸ Add to .gitignore / .git/info/exclude (Git.Ignore.File) and Revert Resolved.
    void vscode.commands.executeCommand("setContext", "intellijGit.unversionedResources", [...unversioned]);
    void vscode.commands.executeCommand("setContext", "intellijGit.unversionedRoots", unversionedRoots);
    void vscode.commands.executeCommand("setContext", "intellijGit.resolvedConflictResources", resolved);
  }

  dispose(): void {
    this._onDidChange.dispose();
  }
}

/**
 * File status colors in the Explorer, editor tabs and Quick Open (IntelliJ FileStatus colors of
 * the Project view). No letter badges, and folders are not colored (VcsConfiguration
 * SHOW_DIRTY_RECURSIVELY = false).
 */
export class FileStatusDecorationProvider implements vscode.FileDecorationProvider, vscode.Disposable {
  private readonly _onDidChange = new vscode.EventEmitter<vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this._onDidChange.event;
  private readonly _subscription: vscode.Disposable;
  private _registration?: vscode.Disposable;

  constructor(private readonly _store: FileStatusStore) {
    this._subscription = _store.onDidChange(({ paths, all }) => {
      if (!this._registration) return;
      // A folder that turns ignored recolors everything below it.
      if (all) this._onDidChange.fire(undefined);
      else if (paths.length > 0) this._onDidChange.fire(paths.map((file) => vscode.Uri.file(file)));
    });
  }

  setEnabled(enabled: boolean): void {
    if (enabled && !this._registration) {
      this._registration = vscode.window.registerFileDecorationProvider(this);
    } else if (!enabled && this._registration) {
      this._registration.dispose();
      this._registration = undefined;
    }
  }

  get enabled(): boolean {
    return !!this._registration;
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== "file") return undefined;
    const kind = this._store.kind(uri.fsPath);
    if (!kind) return undefined;
    return {
      color: new vscode.ThemeColor(`intellijGit.fileStatus.${kind}`),
      tooltip: FILE_STATUS_TEXT[kind],
      propagate: false,
    };
  }

  dispose(): void {
    this.setEnabled(false);
    this._subscription.dispose();
    this._onDidChange.dispose();
  }
}
