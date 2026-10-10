import * as fs from "fs";
import * as path from "path";
import { randomBytes } from "crypto";
import { Changelist } from "../types";
import { resolveGitDir } from "./GitPaths";

const DEFAULT_CHANGELIST_NAME = "Changes";

/**
 * Manages IntelliJ-style changelists.
 * Changelists group files logically for selective commits.
 * Stored in .git/intellij-git/changelists.json (not tracked by git)
 */
export class ChangelistManager {
  private _storePath: string;
  private _changelists: Changelist[] = [];
  private _persistedChangelists: Changelist[] = [];

  constructor(workspaceRoot: string) {
    const storeDir = path.join(resolveGitDir(workspaceRoot), "intellij-git");
    if (!fs.existsSync(storeDir)) {
      fs.mkdirSync(storeDir, { recursive: true });
    }
    this._storePath = path.join(storeDir, "changelists.json");

    // One-time migration from old location
    const oldDir = path.join(workspaceRoot, ".intellij-git");
    const oldPath = path.join(oldDir, "changelists.json");
    let migrated = false;
    if (fs.existsSync(oldPath) && !fs.existsSync(this._storePath)) {
      try {
        fs.renameSync(oldPath, this._storePath);
        migrated = true;
      } catch {
        // Keep using the legacy store for this session. Never replace valid
        // user data with an empty default merely because migration failed.
        this._storePath = oldPath;
      }
    }
    if (migrated && fs.existsSync(oldDir)) {
      try {
        fs.rmdirSync(oldDir);
      } catch {
        /* keep unrelated legacy contents */
      }
    }

    this._load();
  }

  private _load(): void {
    try {
      if (fs.existsSync(this._storePath)) {
        const data = JSON.parse(fs.readFileSync(this._storePath, "utf-8"));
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
          }));
          const defaultIndex = Math.max(0, this._changelists.findIndex((item) => item.isDefault));
          this._changelists.forEach((item, index) => { item.isDefault = index === defaultIndex; });
          this._persistedChangelists = this.getAll();
          return;
        }
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    // Keep malformed data recoverable instead of overwriting the only copy.
    if (fs.existsSync(this._storePath)) {
      fs.copyFileSync(this._storePath, `${this._storePath}.corrupt-${Date.now()}-${randomBytes(4).toString("hex")}`);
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
    const tempPath = `${this._storePath}.tmp-${randomBytes(6).toString("hex")}`;
    try {
      fs.writeFileSync(tempPath, JSON.stringify(this._changelists, null, 2), "utf-8");
      fs.renameSync(tempPath, this._storePath);
      this._persistedChangelists = this.getAll();
    } catch (error) {
      this._changelists = this._persistedChangelists.map((item) => ({ ...item, files: [...item.files] }));
      throw error;
    } finally {
      fs.rmSync(tempPath, { force: true });
    }
  }

  getAll(): Changelist[] {
    return this._changelists.map((c) => ({ ...c, files: [...c.files] }));
  }

  create(name: string): Changelist {
    const id = `cl-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
    const cl: Changelist = { id, name, files: [], isDefault: false };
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
    for (const cl of this._changelists) {
      const before = cl.files.length;
      cl.files = cl.files.filter((f) => currentSet.has(f));
      if (cl.files.length !== before) changed = true;
    }
    if (changed) this._save();
  }
}
