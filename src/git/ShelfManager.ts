import * as path from "path";
import * as fs from "fs";
import * as crypto from "crypto";
import { ShelfEntry, FileChange, ShelfPatchEntry } from "../types";
import { GitService } from "./GitService";

function isBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, 8000);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const tmpPath = `${filePath}.tmp-${crypto.randomBytes(6).toString("hex")}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf-8");
  fs.renameSync(tmpPath, filePath);
}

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
    const oldParentDir = path.join(workspaceRoot, ".intellij-git");
    const oldShelfDir = path.join(oldParentDir, "shelf");
    if (fs.existsSync(oldShelfDir) && !fs.existsSync(this._shelfDir)) {
      try {
        // Ensure parent directory exists before rename
        fs.mkdirSync(path.dirname(this._shelfDir), { recursive: true });
        fs.renameSync(oldShelfDir, this._shelfDir);
      } catch {
        /* ignore */
      }
    }
    // Clean up old directory regardless of migration outcome
    if (fs.existsSync(oldShelfDir)) {
      try { fs.rmSync(oldShelfDir, { recursive: true }); } catch { /* ignore */ }
    }
    if (fs.existsSync(oldParentDir)) {
      try { fs.rmdirSync(oldParentDir); } catch { /* ignore – not empty yet */ }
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
            const buf = fs.readFileSync(absPath);
            const binary = isBinaryBuffer(buf);
            patches[filePath] = {
              kind: "untracked",
              encoding: binary ? "base64" : "utf-8",
              content: binary
                ? buf.toString("base64")
                : buf.toString("utf-8"),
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

    // Save to disk atomically — only proceed to revert if the write succeeds
    const entryPath = path.join(this._shelfDir, `${id}.json`);
    atomicWriteJson(entryPath, entry);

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

    const preflightFailures: string[] = [];
    for (const [filePath, patch] of Object.entries(entry.patches)) {
      try {
        if (patch.kind === "untracked") {
          const absPath = path.join(this._gitService.workspaceRoot, filePath);
          if (fs.existsSync(absPath)) {
            throw new Error("target file already exists");
          }
        } else {
          const tmpPath = path.join(
            this._shelfDir,
            `tmp_check_${crypto.randomBytes(6).toString("hex")}.patch`,
          );
          fs.writeFileSync(tmpPath, patch.content, "utf-8");
          try {
            await this._gitService.git(["apply", "--check", tmpPath]);
          } finally {
            fs.unlinkSync(tmpPath);
          }
        }
      } catch {
        preflightFailures.push(filePath);
      }
    }

    if (preflightFailures.length > 0) {
      throw new Error(
        `Failed to apply shelved changes for: ${preflightFailures.join(", ")}`,
      );
    }

    // Apply patches
    const failures: string[] = [];
    for (const [filePath, patch] of Object.entries(entry.patches)) {
      try {
        if (patch.kind === "untracked") {
          const absPath = path.join(this._gitService.workspaceRoot, filePath);
          fs.mkdirSync(path.dirname(absPath), { recursive: true });
          const buf =
            patch.encoding === "base64"
              ? Buffer.from(patch.content, "base64")
              : Buffer.from(patch.content, "utf-8");
          fs.writeFileSync(absPath, buf);
        } else {
          const tmpPath = path.join(
            this._shelfDir,
            `tmp_${crypto.randomBytes(6).toString("hex")}.patch`,
          );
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
      } catch (e) {
        console.warn(
          `[IntelliJ Git] skipping corrupt shelf entry ${file}:`,
          e,
        );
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
      atomicWriteJson(entryPath, entry);
    }
  }
}
