import * as fs from "fs";
import * as path from "path";
import { Changelist } from "../types";

const DEFAULT_CHANGELIST_NAME = "Changes";

/**
 * Manages IntelliJ-style changelists.
 * Changelists group files logically for selective commits.
 * Stored in .git/intellij-git/changelists.json (not tracked by git)
 */
export class ChangelistManager {
  private _storePath: string;
  private _changelists: Changelist[] = [];

  constructor(workspaceRoot: string) {
    const storeDir = path.join(workspaceRoot, ".git", "intellij-git");
    if (!fs.existsSync(storeDir)) {
      fs.mkdirSync(storeDir, { recursive: true });
    }
    this._storePath = path.join(storeDir, "changelists.json");

    // One-time migration from old location
    const oldDir = path.join(workspaceRoot, ".intellij-git");
    const oldPath = path.join(oldDir, "changelists.json");
    if (fs.existsSync(oldPath) && !fs.existsSync(this._storePath)) {
      try {
        fs.renameSync(oldPath, this._storePath);
      } catch {
        /* ignore */
      }
    }
    // Clean up old file regardless of migration outcome
    if (fs.existsSync(oldPath)) {
      try { fs.unlinkSync(oldPath); } catch { /* ignore */ }
    }
    if (fs.existsSync(oldDir)) {
      try { fs.rmSync(oldDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }

    this._load();
  }

  private _load(): void {
    try {
      if (fs.existsSync(this._storePath)) {
        const data = JSON.parse(fs.readFileSync(this._storePath, "utf-8"));
        if (Array.isArray(data)) {
          this._changelists = data;
          return;
        }
      }
    } catch {
      // corrupt file, reset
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
    fs.writeFileSync(
      this._storePath,
      JSON.stringify(this._changelists, null, 2),
      "utf-8",
    );
  }

  getAll(): Changelist[] {
    return this._changelists.map((c) => ({ ...c, files: [...c.files] }));
  }

  create(name: string): Changelist {
    const id = `cl-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
    const cl: Changelist = { id, name, files: [], isDefault: false };
    this._changelists.push(cl);
    this._save();
    return cl;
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
