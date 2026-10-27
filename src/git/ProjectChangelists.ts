import type { Changelist } from "../types";
import type { ChangelistManager } from "./ChangelistManager";
import { FILE_OWNER, type ChangelistRangeAssignment } from "./partialChangelists";

/** The changelist operations of the Commit view: one repository's ChangelistManager, or ProjectChangelists over several. */
export type ChangelistStore = Pick<ChangelistManager,
  "getAll" | "create" | "remove" | "rename" | "edit" | "moveFile" | "setDefault" | "ownerOf" |
  "rangeAssignments" | "setRangeAssignments" | "filesWithRanges" | "setPartialMembership" | "assignUntracked" | "pruneFiles">;

/** A Git root of the project: its path prefix in the Commit view ("" for the project directory) and its store. */
export interface ChangelistRoot {
  prefix: string;
  manager: ChangelistManager;
}

/**
 * ChangeListManagerImpl is project-level: one set of changelists holds the changes of every
 * Git root. Each root keeps its files in its own store (.git/intellij-git), and this merges them
 * for the Commit view: changelists of the same name are one changelist, file paths carry their
 * root's view prefix, and the active changelist is the first (current) root's. View ids are
 * taken from the roots in path order, so they stay the same when the current root changes.
 * A change to a file goes to the store of the file's root, where a missing changelist is created (with the
 * view's id when it is free); a change to a changelist goes to every root that has it.
 */
export class ProjectChangelists implements ChangelistStore {
  /** `roots[0]` is the current repository: its active changelist is the project's. */
  constructor(private readonly _roots: ChangelistRoot[]) {}

  getAll(): Changelist[] {
    const merged: Changelist[] = [];
    const byName = new Map<string, Changelist>();
    const ids = new Set<string>();
    const active = this._roots[0]?.manager.getAll().find((list) => list.isDefault)?.name;
    // The view ids and order come from the roots in a fixed order (by path), not from which
    // repository is current: switching the current repository must not change a changelist's
    // id, which the Commit view keeps its state (included changelists, expanded nodes) by.
    for (const root of this._stableRoots()) {
      for (const list of root.manager.getAll()) {
        let view = byName.get(list.name);
        if (!view) {
          // Two roots may use one id for different changelists ("default" renamed in one of them).
          const id = ids.has(list.id) ? `${list.id}@${root.prefix}` : list.id;
          ids.add(id);
          view = { id, name: list.name, isDefault: list.name === active, files: [], ...(list.comment ? { comment: list.comment } : {}) };
          byName.set(list.name, view);
          merged.push(view);
        } else if (!view.comment && list.comment) {
          view.comment = list.comment;
        }
        view.files.push(...list.files.map((file) => this._viewPath(root, file)));
        if (list.partial?.length) view.partial = [...(view.partial ?? []), ...list.partial.map((file) => this._viewPath(root, file))];
      }
    }
    if (merged.length > 0 && !merged.some((list) => list.isDefault)) merged[0].isDefault = true;
    return merged;
  }

  create(name: string, comment?: string): Changelist {
    const existing = this.getAll().find((list) => list.name === name);
    if (existing) return existing;
    this._roots[0].manager.create(name, comment);
    return this.getAll().find((list) => list.name === name)!;
  }

  remove(id: string): boolean {
    const lists = this.getAll();
    const list = lists.find((candidate) => candidate.id === id);
    const active = lists.find((candidate) => candidate.isDefault);
    if (!list || !active || list.isDefault) return false;
    let removed = false;
    for (const root of this._roots) {
      const own = root.manager.getAll().find((candidate) => candidate.name === list.name);
      if (!own) continue;
      // A root whose own active changelist this is takes the project's active one first.
      if (own.isDefault) root.manager.setDefault(this._idIn(root, active)!);
      removed = root.manager.remove(own.id) || removed;
    }
    return removed;
  }

  rename(id: string, newName: string): boolean {
    const list = this._list(id);
    if (!list) return false;
    let renamed = false;
    for (const root of this._roots) {
      const own = root.manager.getAll().find((candidate) => candidate.name === list.name);
      if (own) renamed = root.manager.rename(own.id, newName) || renamed;
    }
    return renamed;
  }

  edit(id: string, name: string, comment?: string): boolean {
    const list = this._list(id);
    if (!list) return false;
    let edited = false;
    for (const root of this._roots) {
      const own = root.manager.getAll().find((candidate) => candidate.name === list.name);
      if (own) edited = root.manager.edit(own.id, name, comment) || edited;
    }
    return edited;
  }

  moveFile(filePath: string, targetChangelistId: string): boolean {
    const list = this._list(targetChangelistId);
    const located = this._locate(filePath);
    if (!list || !located) return false;
    return located.root.manager.moveFile(located.path, this._idIn(located.root, list)!);
  }

  setDefault(id: string): boolean {
    const list = this._list(id);
    if (!list) return false;
    for (const root of this._roots) root.manager.setDefault(this._idIn(root, list)!);
    return true;
  }

  ownerOf(filePath: string): string {
    const located = this._locate(filePath);
    if (!located) return this.getAll().find((list) => list.isDefault)?.id ?? "default";
    return this._viewId(located.root, located.root.manager.ownerOf(located.path));
  }

  rangeAssignments(filePath: string): ChangelistRangeAssignment[] {
    const located = this._locate(filePath);
    if (!located) return [];
    return located.root.manager.rangeAssignments(located.path)
      .map((range) => ({ ...range, list: range.list === FILE_OWNER ? FILE_OWNER : this._viewId(located.root, range.list) }));
  }

  setRangeAssignments(filePath: string, ranges: ChangelistRangeAssignment[]): void {
    const located = this._locate(filePath);
    if (!located) return;
    const lists = this.getAll();
    located.root.manager.setRangeAssignments(located.path, ranges.flatMap((range) => {
      // The file's own changelist in every root.
      if (range.list === FILE_OWNER) return [range];
      const list = lists.find((candidate) => candidate.id === range.list);
      return list ? [{ ...range, list: this._idIn(located.root, list)! }] : [];
    }));
  }

  filesWithRanges(): string[] {
    return this._roots.flatMap((root) => root.manager.filesWithRanges().map((file) => this._viewPath(root, file)));
  }

  setPartialMembership(membership: Map<string, string[]>): void {
    const lists = this.getAll();
    for (const root of this._roots) {
      const own = new Map<string, string[]>();
      for (const [id, files] of membership) {
        const list = lists.find((candidate) => candidate.id === id);
        const ownId = list && this._idIn(root, list, false);
        const paths = files.flatMap((file) => {
          const located = this._locate(file);
          return located?.root === root ? [located.path] : [];
        });
        if (ownId && paths.length > 0) own.set(ownId, paths);
      }
      root.manager.setPartialMembership(own);
    }
  }

  assignUntracked(filePaths: string[]): void {
    for (const [root, paths] of this._byRoot(filePaths)) root.manager.assignUntracked(paths);
  }

  /** Every root's files: a root without any of `currentFiles` has none left. */
  pruneFiles(currentFiles: string[]): void {
    const byRoot = this._byRoot(currentFiles);
    for (const root of this._roots) root.manager.pruneFiles(byRoot.get(root) ?? []);
  }

  /** The roots by view prefix: an order that does not depend on the current repository. */
  private _stableRoots(): ChangelistRoot[] {
    return [...this._roots].sort((x, y) => (x.prefix < y.prefix ? -1 : x.prefix > y.prefix ? 1 : 0));
  }

  private _list(id: string): Changelist | undefined {
    return this.getAll().find((list) => list.id === id);
  }

  /** The root holding a view path (the innermost one) and the path in it. */
  private _locate(filePath: string): { root: ChangelistRoot; path: string } | undefined {
    let best: ChangelistRoot | undefined;
    for (const root of this._roots) {
      if ((root.prefix === "" || filePath.startsWith(`${root.prefix}/`)) && (!best || root.prefix.length > best.prefix.length)) best = root;
    }
    return best && { root: best, path: best.prefix ? filePath.slice(best.prefix.length + 1) : filePath };
  }

  private _byRoot(filePaths: string[]): Map<ChangelistRoot, string[]> {
    const byRoot = new Map<ChangelistRoot, string[]>();
    for (const filePath of filePaths) {
      const located = this._locate(filePath);
      if (located) byRoot.set(located.root, [...(byRoot.get(located.root) ?? []), located.path]);
    }
    return byRoot;
  }

  private _viewPath(root: ChangelistRoot, filePath: string): string {
    return root.prefix ? `${root.prefix}/${filePath}` : filePath;
  }

  /** The view id of a root's changelist (the changelists are one by name). */
  private _viewId(root: ChangelistRoot, ownId: string): string {
    const name = root.manager.getAll().find((list) => list.id === ownId)?.name;
    return this.getAll().find((list) => list.name === name)?.id ?? ownId;
  }

  /** The root's id of a view changelist; when the root lacks it, it is created there unless `create` is false. */
  private _idIn(root: ChangelistRoot, list: Changelist, create = true): string | undefined {
    const own = root.manager.getAll().find((candidate) => candidate.name === list.name);
    if (own || !create) return own?.id;
    return root.manager.create(list.name, list.comment, list.id).id;
  }
}
