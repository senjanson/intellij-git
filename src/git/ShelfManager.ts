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
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf-8");
    fs.renameSync(tmpPath, filePath);
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
}

function entryExists(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch (error: any) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function parseEntry(content: string, id: string): ShelfEntry {
  const entry = JSON.parse(content) as ShelfEntry;
  if (!entry || entry.id !== id || typeof entry.name !== "string" ||
      !Number.isFinite(entry.createdAt) || !Array.isArray(entry.files) ||
      !entry.files.every((file) => file && typeof file.path === "string" && typeof file.status === "string") ||
      !entry.patches || typeof entry.patches !== "object" || Array.isArray(entry.patches) ||
      !Object.values(entry.patches).every((patch) => patch && typeof patch.content === "string" &&
        (patch.kind === "patch" || (patch.kind === "untracked" &&
          (patch.encoding === undefined || patch.encoding === "base64" || patch.encoding === "utf-8") &&
          (patch.mode === undefined || (Number.isInteger(patch.mode) && patch.mode >= 0 && patch.mode <= 0o777)) &&
          (patch.symlink === undefined || typeof patch.symlink === "boolean"))))) {
    throw new Error("Invalid shelf entry");
  }
  return entry;
}

/**
 * Manages shelf entries — a more flexible alternative to git stash.
 * Supports shelving individual files or hunks, storing as patch files.
 */
export class ShelfManager {
  private static readonly _operations = new Map<string, Promise<unknown>>();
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

  private _runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = ShelfManager._operations.get(this._shelfDir) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    ShelfManager._operations.set(this._shelfDir, next);
    const cleanup = () => {
      if (ShelfManager._operations.get(this._shelfDir) === next) {
        ShelfManager._operations.delete(this._shelfDir);
      }
    };
    void next.then(cleanup, cleanup);
    return next;
  }

  private _assertIdle(): void {
    if (ShelfManager._operations.has(this._shelfDir)) {
      throw new Error("A shelf operation is in progress. Please retry when it finishes.");
    }
  }

  private _workspacePath(filePath: string): string {
    const root = path.resolve(this._gitService.workspaceRoot);
    const absPath = path.resolve(root, filePath);
    const relative = path.relative(root, absPath);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ||
        relative.split(path.sep).some((part) => part.toLowerCase() === ".git")) {
      throw new Error(`Invalid shelf file path: ${filePath}`);
    }
    // Never follow a directory symlink while restoring/deleting local files.
    for (let dir = path.dirname(absPath); dir !== root; dir = path.dirname(dir)) {
      if (entryExists(dir) && fs.lstatSync(dir).isSymbolicLink()) {
        throw new Error(`Shelf path contains a symbolic link: ${filePath}`);
      }
    }
    return absPath;
  }

  private _matchesUntracked(filePath: string, patch: Extract<ShelfPatchEntry, { kind: "untracked" }>): boolean {
    const absPath = this._workspacePath(filePath);
    const stat = fs.lstatSync(absPath);
    if (stat.isSymbolicLink() !== !!patch.symlink) return false;
    if (!patch.symlink && !stat.isFile()) return false;
    if (!patch.symlink && patch.mode !== undefined && (stat.mode & 0o777) !== patch.mode) return false;
    const content = patch.symlink ? Buffer.from(fs.readlinkSync(absPath)) : fs.readFileSync(absPath);
    return content.equals(Buffer.from(patch.content, patch.encoding === "base64" ? "base64" : "utf-8"));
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
    const absPath = this._workspacePath(filePath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const buf =
      patch.encoding === "base64"
        ? Buffer.from(patch.content, "base64")
        : Buffer.from(patch.content, "utf-8");
    if (patch.symlink) {
      fs.symlinkSync(buf.toString("utf-8"), absPath);
    } else {
      // Preflight may have awaited another patch; exclusive creation protects
      // files created since then, including dangling symbolic links.
      const fd = fs.openSync(absPath, "wx", patch.mode);
      try {
        fs.writeFileSync(fd, buf);
        if (patch.mode !== undefined) fs.fchmodSync(fd, patch.mode);
      } catch (error) {
        fs.unlinkSync(absPath);
        throw error;
      } finally {
        fs.closeSync(fd);
      }
    }
  }

  private _removeRestoredUntrackedFile(filePath: string, patch: Extract<ShelfPatchEntry, { kind: "untracked" }>): void {
    const absPath = this._workspacePath(filePath);
    if (!this._matchesUntracked(filePath, patch)) {
      throw new Error(`File changed during shelf operation: ${filePath}`);
    }
    fs.unlinkSync(absPath);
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
          this._removeRestoredUntrackedFile(filePath, patch);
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
    return this._runExclusive(() => this._shelveFiles([...new Set(filePaths)], name));
  }

  private async _shelveFiles(filePaths: string[], name: string): Promise<ShelfEntry> {
    const id = `shelf_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
    const patches: Record<string, ShelfPatchEntry> = Object.create(null);
    const status = await this._gitService.getStatus();
    const stagedPaths = new Set(status.staged.map((file) => file.path));
    const replacedDeletion = status.unstaged.find((file) =>
      file.status === "untracked" && stagedPaths.has(file.path) && filePaths.includes(file.path));
    if (replacedDeletion) {
      throw new Error(`Cannot shelve '${replacedDeletion.path}' while it has both a staged deletion and new untracked contents. Resolve the staged deletion first.`);
    }
    const statusByPath = new Map(
      [...status.staged, ...status.unstaged].map((file) => [file.path, file]),
    );

    const captureFailures: string[] = [];
    for (const filePath of filePaths) {
      try {
        const fileStatus = statusByPath.get(filePath);
        if (fileStatus?.status === "untracked") {
          const absPath = this._workspacePath(filePath);
          const stat = fs.lstatSync(absPath);
          const symlink = stat.isSymbolicLink();
          const buf = symlink ? Buffer.from(fs.readlinkSync(absPath)) : fs.readFileSync(absPath);
          const binary = isBinaryBuffer(buf) || !Buffer.from(buf.toString("utf-8")).equals(buf);
          patches[filePath] = {
            kind: "untracked",
            mode: stat.mode & 0o777,
            symlink,
            encoding: binary ? "base64" : "utf-8",
            content: binary ? buf.toString("base64") : buf.toString("utf-8"),
          };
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
      ...(statusByPath.get(p) ?? { path: p, status: "modified" as const }),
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
          this._removeRestoredUntrackedFile(filePath, patchEntry);
        } else {
          if (await this._gitService.getShelfPatch(filePath) !== patchEntry.content) {
            throw new Error(`File changed while capturing shelf: ${filePath}`);
          }
          await this._gitService.resetFileToHead(filePath);
        }
        revertedPaths.push(filePath);
      } catch {
        revertFailures.push(filePath);
      }
    }

    if (revertFailures.length > 0) {
      const restoreFailures: string[] = [];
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
          restoreFailures.push(filePath);
        }
      }
      // A failed reset may already have changed the index or working tree.
      // Preserve the captured data even when the earlier paths restored cleanly.
      throw new Error(
        `Failed to shelve changes for: ${revertFailures.join(", ")}` +
        (restoreFailures.length ? `. Could not restore: ${restoreFailures.join(", ")}` : "") +
        `. Shelf '${entry.name}' was retained for recovery.`,
      );
    }

    return entry;
  }

  async unshelve(id: string, deleteAfter: boolean = true): Promise<void> {
    return this._runExclusive(() => this._unshelve(id, deleteAfter));
  }

  private async _unshelve(id: string, deleteAfter: boolean): Promise<void> {
    const entry = this.getEntry(id);
    if (!entry) {
      throw new Error(`Shelf entry ${id} not found`);
    }

    const preflightFailures: string[] = [];
    for (const [filePath, patch] of Object.entries(entry.patches)) {
      try {
        if (patch.kind === "untracked") {
          const absPath = this._workspacePath(filePath);
          if (entryExists(absPath)) {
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
      this._deleteEntry(id);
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
        entries.push(parseEntry(content, file.slice(0, -5)));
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
      return parseEntry(fs.readFileSync(entryPath, "utf-8"), id);
    } catch {
      return null;
    }
  }

  deleteEntry(id: string): void {
    this._assertIdle();
    this._deleteEntry(id);
  }

  private _deleteEntry(id: string): void {
    const entryPath = this._safeEntryPath(id);
    if (entryPath && fs.existsSync(entryPath)) {
      fs.unlinkSync(entryPath);
    }
  }

  renameEntry(id: string, newName: string): void {
    this._assertIdle();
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
