import * as path from "path";
import * as fs from "fs";
import * as crypto from "crypto";
import { ShelfEntry, FileChange, ShelfPatchEntry } from "../types";
import { GitService } from "./GitService";
import { resolveGitDir } from "./GitPaths";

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
    this._shelfDir = path.join(
      resolveGitDir(workspaceRoot),
      "intellij-git",
      "shelf",
    );

    // One-time migration from old location
    const oldParentDir = path.join(workspaceRoot, ".intellij-git");
    const oldShelfDir = path.join(oldParentDir, "shelf");
    let migrated = false;
    if (fs.existsSync(oldShelfDir) && !fs.existsSync(this._shelfDir)) {
      try {
        // Ensure parent directory exists before rename
        fs.mkdirSync(path.dirname(this._shelfDir), { recursive: true });
        fs.renameSync(oldShelfDir, this._shelfDir);
        migrated = true;
      } catch {
        // Fall back to the legacy directory without deleting it. This keeps
        // shelves usable even when the one-time migration cannot complete.
        this._shelfDir = oldShelfDir;
      }
    }
    if (migrated && fs.existsSync(oldParentDir)) {
      try {
        fs.rmdirSync(oldParentDir);
      } catch {
        /* keep unrelated legacy contents */
      }
    }

    this._ensureDir();
  }

  private _ensureDir(): void {
    if (!fs.existsSync(this._shelfDir)) {
      fs.mkdirSync(this._shelfDir, { recursive: true });
    }
  }

  private _entryPath(id: string): string {
    return path.join(this._shelfDir, `${id}.json`);
  }

  private _writePatchToTempFile(content: string, prefix: string): string {
    const tmpPath = path.join(
      this._shelfDir,
      `${prefix}_${crypto.randomBytes(6).toString("hex")}.patch`,
    );
    fs.writeFileSync(tmpPath, content, "utf-8");
    return tmpPath;
  }

  private _restorePatchEntry(
    filePath: string,
    patch: Extract<ShelfPatchEntry, { kind: "untracked" }>,
  ): void {
    const absPath = path.join(this._gitService.workspaceRoot, filePath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const buf =
      patch.encoding === "base64"
        ? Buffer.from(patch.content, "base64")
        : Buffer.from(patch.content, "utf-8");
    fs.writeFileSync(absPath, buf);
  }

  private _removeRestoredUntrackedFile(filePath: string): void {
    const absPath = path.join(this._gitService.workspaceRoot, filePath);
    if (fs.existsSync(absPath)) {
      fs.rmSync(absPath, { force: true, recursive: true });
    }
  }

  private async _applyPatchEntry(
    patch: ShelfPatchEntry,
    reverse = false,
  ): Promise<void> {
    const tmpPath = this._writePatchToTempFile(
      patch.content,
      reverse ? "tmp_reverse" : "tmp_apply",
    );
    try {
      const args = reverse ? ["apply", "-R", tmpPath] : ["apply", tmpPath];
      await this._gitService.git(args);
    } finally {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        /* ignore */
      }
    }
  }

  private async _rollbackAppliedShelfEntries(
    entry: ShelfEntry,
    appliedPaths: string[],
  ): Promise<void> {
    const rollbackFailures: string[] = [];
    for (const filePath of [...appliedPaths].reverse()) {
      const patch = entry.patches[filePath];
      if (!patch) {
        continue;
      }
      try {
        if (patch.kind === "untracked") {
          this._removeRestoredUntrackedFile(filePath);
        } else {
          await this._applyPatchEntry(patch, true);
        }
      } catch {
        rollbackFailures.push(filePath);
      }
    }
    if (rollbackFailures.length > 0) {
      throw new Error(
        `Failed to rollback partially applied shelf changes for: ${rollbackFailures.join(", ")}`,
      );
    }
  }

  async shelveFiles(filePaths: string[], name: string): Promise<ShelfEntry> {
    const id = `shelf_${Date.now()}`;
    const patches: Record<string, ShelfPatchEntry> = {};
    const status = await this._gitService.getStatus();
    const statusByPath = new Map(
      [...status.staged, ...status.unstaged].map((file) => [file.path, file]),
    );

    const captureFailures: string[] = [];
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
        captureFailures.push(filePath);
      }
    }

    if (captureFailures.length > 0) {
      throw new Error(
        `Failed to capture shelved changes for: ${captureFailures.join(", ")}`,
      );
    }

    const capturedPaths = Object.keys(patches);
    if (capturedPaths.length === 0) {
      throw new Error("No changes could be shelved");
    }

    const files: FileChange[] = capturedPaths.map((p) => ({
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
    const entryPath = this._entryPath(id);
    atomicWriteJson(entryPath, entry);

    // Revert the shelved files in the working tree
    const revertedPaths: string[] = [];
    const revertFailures: string[] = [];
    for (const filePath of capturedPaths) {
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
        revertedPaths.push(filePath);
      } catch {
        revertFailures.push(filePath);
      }
    }

    if (revertFailures.length > 0) {
      for (const filePath of [...revertedPaths].reverse()) {
        const patch = entry.patches[filePath];
        if (!patch) {
          continue;
        }
        try {
          if (patch.kind === "untracked") {
            this._restorePatchEntry(filePath, patch);
          } else {
            await this._applyPatchEntry(patch, false);
          }
        } catch {
          /* best-effort restore */
        }
      }
      try {
        fs.unlinkSync(entryPath);
      } catch {
        /* ignore */
      }
      throw new Error(
        `Failed to shelve changes for: ${revertFailures.join(", ")}`,
      );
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
    const appliedPaths: string[] = [];
    for (const [filePath, patch] of Object.entries(entry.patches)) {
      try {
        if (patch.kind === "untracked") {
          this._restorePatchEntry(filePath, patch);
        } else {
          await this._applyPatchEntry(patch);
        }
        appliedPaths.push(filePath);
      } catch {
        failures.push(filePath);
        break;
      }
    }

    if (failures.length > 0) {
      await this._rollbackAppliedShelfEntries(entry, appliedPaths);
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
