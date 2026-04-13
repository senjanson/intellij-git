import * as path from "path";
import * as fs from "fs";
import { ShelfEntry, FileChange, ShelfPatchEntry } from "../types";
import { GitService } from "./GitService";

/**
 * Manages shelf entries — a more flexible alternative to git stash.
 * Supports shelving individual files or hunks, storing as patch files.
 */
export class ShelfManager {
  private _shelfDir: string;

  constructor(
    private readonly _gitService: GitService,
    workspaceRoot: string,
  ) {
    this._shelfDir = path.join(workspaceRoot, ".git", "intellij-git", "shelf");

    // One-time migration from old location
    const oldShelfDir = path.join(workspaceRoot, ".intellij-git", "shelf");
    if (fs.existsSync(oldShelfDir) && !fs.existsSync(this._shelfDir)) {
      try {
        fs.renameSync(oldShelfDir, this._shelfDir);
      } catch {
        /* ignore */
      }
    }

    this._ensureDir();
  }

  private _ensureDir(): void {
    if (!fs.existsSync(this._shelfDir)) {
      fs.mkdirSync(this._shelfDir, { recursive: true });
    }
  }

  async shelveFiles(filePaths: string[], name: string): Promise<ShelfEntry> {
    const id = `shelf_${Date.now()}`;
    const patches: Record<string, ShelfPatchEntry> = {};
    const status = await this._gitService.getStatus();
    const statusByPath = new Map(
      [...status.staged, ...status.unstaged].map((file) => [file.path, file]),
    );

    for (const filePath of filePaths) {
      try {
        const fileStatus = statusByPath.get(filePath);
        if (fileStatus?.status === "untracked") {
          const absPath = path.join(this._gitService.workspaceRoot, filePath);
          if (fs.existsSync(absPath)) {
            patches[filePath] = {
              kind: "untracked",
              content: fs.readFileSync(absPath, "utf-8"),
            };
          }
        } else {
          const diff = await this._gitService.getShelfPatch(filePath);
          if (diff) {
            patches[filePath] = {
              kind: "patch",
              content: diff,
            };
          }
        }
      } catch {
        // skip files that fail
      }
    }

    const files: FileChange[] = filePaths.map((p) => ({
      path: p,
      status: "modified" as const,
      staged: false,
    }));

    const entry: ShelfEntry = {
      id,
      name: name || `Shelf ${new Date().toLocaleString()}`,
      createdAt: Date.now(),
      files,
      patches,
    };

    // Save to disk
    const entryPath = path.join(this._shelfDir, `${id}.json`);
    fs.writeFileSync(entryPath, JSON.stringify(entry, null, 2), "utf-8");

    // Revert the shelved files in the working tree
    for (const filePath of filePaths) {
      try {
        const patchEntry = patches[filePath];
        if (!patchEntry) {
          continue;
        }
        if (patchEntry.kind === "untracked") {
          const absPath = path.join(this._gitService.workspaceRoot, filePath);
          if (fs.existsSync(absPath)) {
            fs.unlinkSync(absPath);
          }
        } else {
          await this._gitService.resetFileToHead(filePath);
        }
      } catch {
        // best-effort cleanup only
      }
    }

    return entry;
  }

  async unshelve(id: string, deleteAfter: boolean = true): Promise<void> {
    const entry = this.getEntry(id);
    if (!entry) {
      throw new Error(`Shelf entry ${id} not found`);
    }

    // Apply patches
    const failures: string[] = [];
    for (const [filePath, patch] of Object.entries(entry.patches)) {
      try {
        if (patch.kind === "untracked") {
          const absPath = path.join(this._gitService.workspaceRoot, filePath);
          fs.mkdirSync(path.dirname(absPath), { recursive: true });
          fs.writeFileSync(absPath, patch.content, "utf-8");
        } else {
          const tmpPath = path.join(this._shelfDir, `tmp_${Date.now()}.patch`);
          fs.writeFileSync(tmpPath, patch.content, "utf-8");
          try {
            await this._gitService.git(["apply", tmpPath]);
          } finally {
            fs.unlinkSync(tmpPath);
          }
        }
      } catch (e) {
        failures.push(filePath);
      }
    }

    if (failures.length > 0) {
      throw new Error(
        `Failed to apply shelved changes for: ${failures.join(", ")}`,
      );
    }

    if (deleteAfter && failures.length === 0) {
      this.deleteEntry(id);
    }
  }

  getEntries(): ShelfEntry[] {
    this._ensureDir();
    const files = fs
      .readdirSync(this._shelfDir)
      .filter((f) => f.endsWith(".json"));
    const entries: ShelfEntry[] = [];

    for (const file of files) {
      try {
        const content = fs.readFileSync(
          path.join(this._shelfDir, file),
          "utf-8",
        );
        entries.push(JSON.parse(content));
      } catch {
        // skip corrupt entries
      }
    }

    return entries.sort((a, b) => b.createdAt - a.createdAt);
  }

  private _safeEntryPath(id: string): string | null {
    // Prevent path traversal attacks
    if (!id || /[\/\\]/.test(id) || id.includes("..")) {
      return null;
    }
    const entryPath = path.join(this._shelfDir, `${id}.json`);
    // Double-check the resolved path is still inside shelfDir
    if (!entryPath.startsWith(this._shelfDir)) {
      return null;
    }
    return entryPath;
  }

  getEntry(id: string): ShelfEntry | null {
    const entryPath = this._safeEntryPath(id);
    if (!entryPath || !fs.existsSync(entryPath)) {
      return null;
    }
    try {
      return JSON.parse(fs.readFileSync(entryPath, "utf-8"));
    } catch {
      return null;
    }
  }

  deleteEntry(id: string): void {
    const entryPath = this._safeEntryPath(id);
    if (entryPath && fs.existsSync(entryPath)) {
      fs.unlinkSync(entryPath);
    }
  }

  renameEntry(id: string, newName: string): void {
    const entry = this.getEntry(id);
    if (!entry) {
      return;
    }
    entry.name = newName;
    const entryPath = this._safeEntryPath(id);
    if (entryPath) {
      fs.writeFileSync(entryPath, JSON.stringify(entry, null, 2), "utf-8");
    }
  }
}
