import * as fs from "fs";
import * as path from "path";
import { randomBytes } from "crypto";
import { Changelist } from "../types";
import { resolveExtensionStoreDir } from "./GitPaths";
import { FILE_OWNER, type ChangelistRangeAssignment } from "./partialChangelists";
import { pathRecord } from "../utils/pathRecord";

const DEFAULT_CHANGELIST_NAME = "Changes";

/**
 * Manages IntelliJ-style changelists.
 * Changelists group files logically for selective commits.
 * Stored in .git/intellij-git/changelists.json (not tracked by git)
 */
export class ChangelistManager {
  /** Undefined outside a repository: the lists then live in memory only. */
  private _storePath: string | undefined;
  private _changelists: Changelist[] = [];
  private _persistedChangelists: Changelist[] = [];
  /**
   * Partial changelists (changelist-ranges.json): a file's tracker state — every range with its
   * changelist, FILE_OWNER for the file's own — or, in data saved before, its ranges assigned to
   * a changelist other than its own.
   */
  private _rangesPath: string | undefined;
  // By path, without a prototype (pathRecord): a file named "constructor" or "__proto__" is a file like any other.
  private _ranges: Record<string, ChangelistRangeAssignment[]> = pathRecord();
  /** Changelists that show a file of another changelist because some of its ranges are theirs. */
  private _partial = new Map<string, string[]>();

  constructor(workspaceRoot: string) {
    const storeDir = resolveExtensionStoreDir(workspaceRoot);
    if (!storeDir) {
      this._load();
      return;
    }
    if (!fs.existsSync(storeDir)) {
      fs.mkdirSync(storeDir, { recursive: true });
    }
    let storePath = path.join(storeDir, "changelists.json");

    // One-time migration from old location
    const oldDir = path.join(workspaceRoot, ".intellij-git");
    const oldPath = path.join(oldDir, "changelists.json");
    let migrated = false;
    if (fs.existsSync(oldPath) && !fs.existsSync(storePath)) {
      try {
        fs.renameSync(oldPath, storePath);
        migrated = true;
      } catch {
        // Keep using the legacy store for this session. Never replace valid
        // user data with an empty default merely because migration failed.
        storePath = oldPath;
      }
    }
    if (migrated && fs.existsSync(oldDir)) {
      try {
        fs.rmdirSync(oldDir);
      } catch {
        /* keep unrelated legacy contents */
      }
    }

    this._storePath = storePath;
    this._load();
    this._rangesPath = path.join(storeDir, "changelist-ranges.json");
    this._loadRanges();
  }

  private _loadRanges(): void {
    try {
      if (!this._rangesPath || !fs.existsSync(this._rangesPath)) return;
      const data = JSON.parse(fs.readFileSync(this._rangesPath, "utf-8"));
      if (!data || typeof data !== "object" || Array.isArray(data)) return;
      for (const [file, ranges] of Object.entries(data)) {
        if (!Array.isArray(ranges)) continue;
        const valid = ranges.filter((range): range is ChangelistRangeAssignment =>
          !!range && typeof range.list === "string" && typeof range.vcs === "string" && typeof range.current === "string" &&
          // Saved before ranges had a HEAD version (base), a HEAD line (vcsLine1) or an occurrence:
          // matched as partialChangelists.matchRangeKeys describes, and upgraded when resolved.
          (range.vcsLine1 === undefined || (Number.isInteger(range.vcsLine1) && range.vcsLine1 >= 0)) &&
          (range.occurrence === undefined || (Number.isInteger(range.occurrence) && range.occurrence >= 0)) &&
          (range.base === undefined || (typeof range.base === "string" && range.base.length > 0)) &&
          // The tracker state (every range of the file): the end of its HEAD lines, after their start.
          (range.vcsLine2 === undefined || (Number.isInteger(range.vcsLine2) && range.vcsLine1 !== undefined && range.vcsLine2 >= range.vcsLine1)));
        if (valid.length > 0) this._ranges[file] = valid;
      }
    } catch {
      this._ranges = pathRecord();
    }
  }

  private _saveRanges(): void {
    if (!this._rangesPath) return;
    if (Object.keys(this._ranges).length === 0) {
      fs.rmSync(this._rangesPath, { force: true });
      return;
    }
    const tempPath = `${this._rangesPath}.tmp-${randomBytes(6).toString("hex")}`;
    try {
      fs.writeFileSync(tempPath, JSON.stringify(this._ranges, null, 2), "utf-8");
      fs.renameSync(tempPath, this._rangesPath);
    } finally {
      fs.rmSync(tempPath, { force: true });
    }
  }

  /** The changelist that holds the file (the default one for a file not listed yet). */
  ownerOf(filePath: string): string {
    return (this._changelists.find((list) => list.files.includes(filePath)) ?? this._changelists.find((list) => list.isDefault))?.id ?? "default";
  }

  rangeAssignments(filePath: string): ChangelistRangeAssignment[] {
    return (this._ranges[filePath] ?? []).map((range) => ({ ...range }));
  }

  /** Files with ranges in other changelists. */
  filesWithRanges(): string[] {
    return Object.keys(this._ranges);
  }

  setRangeAssignments(filePath: string, ranges: ChangelistRangeAssignment[]): void {
    const before = JSON.stringify(this._ranges[filePath] ?? []);
    if (ranges.length > 0) this._ranges[filePath] = ranges.map((range) => ({ ...range }));
    else delete this._ranges[filePath];
    if (JSON.stringify(this._ranges[filePath] ?? []) !== before) this._saveRanges();
  }

  /** Which changelists show which files of other changelists (computed from the ranges). */
  setPartialMembership(membership: Map<string, string[]>): void {
    this._partial = new Map([...membership].filter(([, files]) => files.length > 0));
  }

  private _load(): void {
    const storePath = this._storePath;
    try {
      if (storePath && fs.existsSync(storePath)) {
        const data = JSON.parse(fs.readFileSync(storePath, "utf-8"));
        if (Array.isArray(data) && data.length > 0 && data.every((item) =>
          item && typeof item.id === "string" && item.id && typeof item.name === "string" &&
          Array.isArray(item.files) && item.files.every((file: unknown) => typeof file === "string"))) {
          const ids = new Set<string>();
          const files = new Set<string>();
          this._changelists = data.filter((item) => {
            if (ids.has(item.id)) return false;
            ids.add(item.id);
            return true;
          }).map((item) => ({
            id: item.id,
            name: item.name,
            isDefault: item.isDefault === true,
            files: item.files.filter((file: string) => {
              if (files.has(file)) return false;
              files.add(file);
              return true;
            }),
            ...(typeof item.comment === "string" && item.comment ? { comment: item.comment } : {}),
          }));
          const defaultIndex = Math.max(0, this._changelists.findIndex((item) => item.isDefault));
          this._changelists.forEach((item, index) => { item.isDefault = index === defaultIndex; });
          this._persistedChangelists = this._changelists.map((c) => ({ ...c, files: [...c.files] }));
          return;
        }
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    // Keep malformed data recoverable instead of overwriting the only copy.
    if (storePath && fs.existsSync(storePath)) {
      fs.copyFileSync(storePath, `${storePath}.corrupt-${Date.now()}-${randomBytes(4).toString("hex")}`);
    }
    // Default: one changelist called "Changes"
    this._changelists = [
      {
        id: "default",
        name: DEFAULT_CHANGELIST_NAME,
        files: [],
        isDefault: true,
      },
    ];
    this._save();
  }

  private _save(): void {
    const storePath = this._storePath;
    if (!storePath) {
      this._persistedChangelists = this._changelists.map((c) => ({ ...c, files: [...c.files] }));
      return;
    }
    const tempPath = `${storePath}.tmp-${randomBytes(6).toString("hex")}`;
    try {
      fs.writeFileSync(tempPath, JSON.stringify(this._changelists, null, 2), "utf-8");
      fs.renameSync(tempPath, storePath);
      this._persistedChangelists = this._changelists.map((c) => ({ ...c, files: [...c.files] }));
    } catch (error) {
      this._changelists = this._persistedChangelists.map((item) => ({ ...item, files: [...item.files] }));
      throw error;
    } finally {
      fs.rmSync(tempPath, { force: true });
    }
  }

  getAll(): Changelist[] {
    return this._changelists.map((c) => {
      const partial = this._partial.get(c.id)?.filter((file) => !c.files.includes(file));
      return { ...c, files: [...c.files], ...(partial && partial.length > 0 ? { partial } : {}) };
    });
  }

  /** `id`: the id to use when no changelist has it (a project changelist created in another root, ProjectChangelists). */
  create(name: string, comment?: string, id?: string): Changelist {
    if (!id || this._changelists.some((list) => list.id === id)) id = `cl-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
    const cl: Changelist = { id, name, files: [], isDefault: false, ...(comment ? { comment } : {}) };
    this._changelists.push(cl);
    this._save();
    return { ...cl, files: [...cl.files] };
  }

  remove(id: string): boolean {
    const idx = this._changelists.findIndex((c) => c.id === id);
    if (idx === -1 || this._changelists[idx].isDefault) return false;
    // Move files to default changelist
    const defaultCl = this._changelists.find((c) => c.isDefault);
    if (defaultCl) {
      defaultCl.files.push(...this._changelists[idx].files);
    }
    this._changelists.splice(idx, 1);
    this._save();
    return true;
  }

  rename(id: string, newName: string): boolean {
    const cl = this._changelists.find((c) => c.id === id);
    if (!cl) return false;
    cl.name = newName;
    this._save();
    return true;
  }

  /** NewEditChangelistPanel: name and comment. */
  edit(id: string, name: string, comment?: string): boolean {
    const cl = this._changelists.find((c) => c.id === id);
    if (!cl) return false;
    cl.name = name;
    if (comment) cl.comment = comment;
    else delete cl.comment;
    this._save();
    return true;
  }

  moveFile(filePath: string, targetChangelistId: string): boolean {
    const targetCl = this._changelists.find((c) => c.id === targetChangelistId);
    if (!targetCl) return false;

    // Remove from all changelists
    for (const cl of this._changelists) {
      cl.files = cl.files.filter((f) => f !== filePath);
    }

    // Add to target
    if (!targetCl.files.includes(filePath)) {
      targetCl.files.push(filePath);
    }
    this._save();
    // Moving the change moves all of its ranges (PartialLocalLineStatusTracker.moveToChangelist of
    // every range): the tracker state stays, every range now the file's own; older data has no
    // ranges of the file's own to keep.
    const ranges = this._ranges[filePath];
    if (ranges) {
      this.setRangeAssignments(filePath, ranges.some((range) => range.vcsLine2 !== undefined)
        ? ranges.map((range) => ({ ...range, list: FILE_OWNER }))
        : []);
    }
    return true;
  }

  setDefault(id: string): boolean {
    const cl = this._changelists.find((c) => c.id === id);
    if (!cl) return false;
    for (const c of this._changelists) {
      c.isDefault = c.id === id;
    }
    this._save();
    return true;
  }

  /**
   * Auto-assign files that don't belong to any changelist
   * to the default changelist.
   */
  assignUntracked(filePaths: string[]): void {
    const assigned = new Set<string>();
    for (const cl of this._changelists) {
      for (const f of cl.files) {
        assigned.add(f);
      }
    }
    const defaultCl = this._changelists.find((c) => c.isDefault);
    if (!defaultCl) return;

    let changed = false;
    for (const fp of filePaths) {
      if (!assigned.has(fp)) {
        defaultCl.files.push(fp);
        assigned.add(fp);
        changed = true;
      }
    }
    if (changed) this._save();
  }

  /**
   * Remove files that no longer have changes from all changelists.
   */
  pruneFiles(currentFiles: string[]): void {
    const currentSet = new Set(currentFiles);
    let changed = false;
    const staleRanges = Object.keys(this._ranges).filter((file) => !currentSet.has(file));
    if (staleRanges.length > 0) {
      for (const file of staleRanges) delete this._ranges[file];
      this._saveRanges();
    }
    for (const cl of this._changelists) {
      const before = cl.files.length;
      cl.files = cl.files.filter((f) => currentSet.has(f));
      if (cl.files.length !== before) changed = true;
    }
    if (changed) this._save();
  }
}
