import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import * as crypto from "crypto";
import { ShelfEntry, FileChange, ShelfPatchEntry } from "../types";
import { GitService } from "./GitService";
import { resolveExtensionStoreDir, resolveGitDir } from "./GitPaths";
import { worktreeEntryExists } from "./worktreeEntries";
import { withRepositoryLock } from "./repositoryLock";
import { worktreeFs } from "./worktreeFs";
import { ownEntry, pathRecord } from "../utils/pathRecord";
import { byteString, displayText, fromByteString, gitHeaderNames, patchBytes, patchHeaderLines, patchLineKinds, quoteCStyle, readPatchFiles, renamePatchHeader, unquoteCStyle, type PatchLineKind } from "./patchFiles";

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

function parseEntry(content: string, id: string): ShelfEntry {
  const entry = JSON.parse(content) as ShelfEntry;
  if (!entry || entry.id !== id || typeof entry.name !== "string" ||
      !Number.isFinite(entry.createdAt) || !Array.isArray(entry.files) ||
      !entry.files.every((file) => file && typeof file.path === "string" && typeof file.status === "string") ||
      !entry.patches || typeof entry.patches !== "object" || Array.isArray(entry.patches) ||
      !Object.values(entry.patches).every((patch) => patch && typeof patch.content === "string" &&
        ((patch.kind === "patch" && (patch.encoding === undefined || patch.encoding === "base64" || patch.encoding === "utf-8")) || (patch.kind === "untracked" &&
          (patch.encoding === undefined || patch.encoding === "base64" || patch.encoding === "utf-8") &&
          (patch.mode === undefined || (Number.isInteger(patch.mode) && patch.mode >= 0 && patch.mode <= 0o777)) &&
          (patch.symlink === undefined || typeof patch.symlink === "boolean"))))) {
    throw new Error("Invalid shelf entry");
  }
  // By path, without a prototype: a file named "constructor" or "__proto__" is a file like any other.
  return { ...entry, patches: pathRecord(entry.patches) };
}

/**
 * A shelved patch's bytes. Patches are stored as text when they are UTF-8 (as before), and in
 * base64 when they are not (a Latin-1 file): JSON text cannot hold other bytes.
 */
export function shelfPatchBytes(patch: Extract<ShelfPatchEntry, { kind: "patch" }>): Buffer {
  return Buffer.from(patch.content, patch.encoding === "base64" ? "base64" : "utf8");
}

function shelfPatchEntry(bytes: Buffer): Extract<ShelfPatchEntry, { kind: "patch" }> {
  const text = bytes.toString("utf8");
  return Buffer.from(text, "utf8").equals(bytes) ? { kind: "patch", content: text } : { kind: "patch", content: bytes.toString("base64"), encoding: "base64" };
}

/** The `diff --git` section (bytes) of a shelved patch that writes `filePath`. */
function patchSectionFor(patch: Buffer, filePath: string): Buffer {
  const files = readPatchFiles(patch);
  return files.find((file) => file.path === filePath)?.section ?? (files.length === 1 ? files[0].section : Buffer.alloc(0));
}

/** A "--- " / "+++ " name with its side prefix swapped (a/ ↔ b/), quoted or not. */
function swapSide(rest: string, from: "a/" | "b/", to: "a/" | "b/"): string {
  if (rest.startsWith('"')) {
    const quoted = unquoteCStyle(rest);
    if (quoted?.value.startsWith(from)) return `${quoteCStyle(to + quoted.value.slice(2))}${rest.slice(quoted.end)}`;
    return rest;
  }
  return rest.startsWith(from) ? to + rest.slice(2) : rest;
}

/**
 * The reverse of a git unified diff (CreatePatch "Reverse patch"): old and new sides swapped.
 * `patch` is a byte string (the files' bytes stay as they are); a binary patch's two blocks
 * (the forward data, then the reverse one) are swapped. Lines are told apart by patchLineKinds:
 * only header lines are read as headers, and a hunk's body is exactly the lines its header
 * counts — a body line "--- x" / "+++ y" (the file's "-- x" / "++ y") is reversed as a line.
 */
export function reverseUnifiedDiff(patch: string): string {
  const lines = patch.split("\n");
  const kinds = patchLineKinds(lines);
  const out: string[] = [];
  const outKinds: PatchLineKind[] = [];
  const push = (line: string, kind: PatchLineKind) => {
    out.push(line);
    outKinds.push(kind);
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const kind = kinds[i];
    if (kind === "removed") push(`+${line.slice(1)}`, "added");
    else if (kind === "added") push(`-${line.slice(1)}`, "removed");
    else if (kind === "hunk") push(line.replace(/^@@ -(\d+(?:,\d+)?) \+(\d+(?:,\d+)?) @@/, "@@ -$2 +$1 @@"), kind);
    else if (kind !== "header") push(line, kind);
    else if (line.startsWith("diff --git ")) {
      const names = gitHeaderNames(line.slice(11));
      push(names ? `diff --git ${quoteCStyle(names.b.replace(/^b\//, "a/"))} ${quoteCStyle(names.a.replace(/^a\//, "b/"))}` : line, kind);
    } else if (line === "GIT binary patch") {
      // "literal|delta N", data lines, an empty line; twice (git apply -R reads the second).
      const block = (start: number) => {
        let end = start;
        while (end < lines.length && lines[end] !== "") end++;
        return lines.slice(start, Math.min(end + 1, lines.length));
      };
      const forward = block(i + 1);
      const backward = block(i + 1 + forward.length);
      if (!/^(literal|delta) \d+$/.test(backward[0] ?? "")) {
        push(line, kind);
        continue;
      }
      for (const data of [line, ...backward, ...forward]) push(data, "header");
      i += forward.length + backward.length;
    } else if (line.startsWith("new file mode ")) push(`deleted file mode ${line.slice(14)}`, kind);
    else if (line.startsWith("deleted file mode ")) push(`new file mode ${line.slice(18)}`, kind);
    else if (line.startsWith("rename from ")) push(`rename to ${line.slice(12)}`, kind);
    else if (line.startsWith("rename to ")) push(`rename from ${line.slice(10)}`, kind);
    else if (line.startsWith("old mode ")) push(`new mode ${line.slice(9)}`, kind);
    else if (line.startsWith("new mode ")) push(`old mode ${line.slice(9)}`, kind);
    else if (/^index [0-9a-f]+\.\.[0-9a-f]+/.test(line)) push(line.replace(/^index ([0-9a-f]+)\.\.([0-9a-f]+)/, "index $2..$1"), kind);
    else if (line.startsWith("--- ") && kinds[i + 1] === "header" && lines[i + 1]?.startsWith("+++ ")) {
      push(`--- ${swapSide(lines[i + 1].slice(4), "b/", "a/")}`, kind);
      push(`+++ ${swapSide(line.slice(4), "a/", "b/")}`, kind);
      i++;
    } else if (line.startsWith("Binary files ")) push(line.replace(/^Binary files (.*) and (.*) differ$/, "Binary files $2 and $1 differ"), kind);
    else push(line, kind);
  }
  // Within a run of changed lines the removed lines come before the added ones (each with its
  // "\ No newline at end of file" marker).
  const result: string[] = [];
  for (let i = 0; i < out.length;) {
    if (outKinds[i] !== "removed" && outKinds[i] !== "added") {
      result.push(out[i++]);
      continue;
    }
    const removed: string[] = [];
    const added: string[] = [];
    while (i < out.length && (outKinds[i] === "removed" || outKinds[i] === "added")) {
      const group = outKinds[i] === "removed" ? removed : added;
      group.push(out[i++]);
      if (outKinds[i] === "no-newline") group.push(out[i++]);
    }
    result.push(...removed, ...added);
  }
  return result.join("\n");
}

/** Applies the hunks of one file's unified diff to its base text (lines counted by the hunk headers, patchLineKinds). */
export function applyPatchToText(base: string, section: string): string {
  const source = base.split("\n");
  const sourceNoEol = base !== "" && !base.endsWith("\n");
  if (!sourceNoEol) source.pop();
  const out: string[] = [];
  let cursor = 0;
  let noEol = false;
  let last: " " | "-" | "+" | null = null;
  const lines = section.split("\n");
  const kinds = patchLineKinds(lines);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    switch (kinds[index]) {
      case "hunk": {
        const header = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(line)!;
        const start = Number(header[1]);
        const target = header[2] === "0" ? start : start - 1;
        while (cursor < target && cursor < source.length) out.push(source[cursor++]);
        last = null;
        break;
      }
      case "no-newline":
        if (last === " " || last === "+") noEol = true;
        break;
      case "context":
        out.push(line.slice(1));
        cursor++;
        last = " ";
        break;
      case "removed":
        cursor++;
        last = "-";
        break;
      case "added":
        out.push(line.slice(1));
        noEol = false;
        last = "+";
        break;
      default:
        break;
    }
  }
  if (cursor < source.length) {
    while (cursor < source.length) out.push(source[cursor++]);
    noEol = sourceNoEol;
  }
  return out.join("\n") + (out.length > 0 && !noEol ? "\n" : "");
}

/**
 * Manages shelf entries — a more flexible alternative to git stash.
 * Supports shelving individual files or hunks, storing as patch files.
 */
/** A file of which only some changelists' lines are shelved: their patch, and the rollback of them. */
export interface PartialShelf {
  patch: Buffer;
  rollback(): Promise<void>;
}

export class ShelfManager {
  private static readonly _operations = new Map<string, Promise<unknown>>();
  private _shelfDir: string;
  /** Outside a repository nothing is shelved and no `.git` is created. */
  private readonly _inRepository: boolean;

  constructor(
    private readonly _gitService: GitService,
    workspaceRoot: string,
  ) {
    this._inRepository = !!resolveExtensionStoreDir(workspaceRoot);
    this._shelfDir = path.join(
      resolveGitDir(workspaceRoot),
      "intellij-git",
      "shelf",
    );
    if (!this._inRepository) return;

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
  }

  /** Created on the first shelve. */
  private _ensureDir(): void {
    if (!this._inRepository) throw new Error("Shelving needs a Git repository.");
    if (!fs.existsSync(this._shelfDir)) {
      fs.mkdirSync(this._shelfDir, { recursive: true });
    }
  }

  private _entryPath(id: string): string {
    return path.join(this._shelfDir, `${id}.json`);
  }

  /**
   * One shelf operation at a time per shelf, holding the repository's lock (VcsBundle
   * activity.name.shelve / unshelve): taken first, then the shelf's turn — a shelf operation run by
   * an operation that holds the lock (Update Project's GitShelveChangesSaver) does not wait for it.
   */
  private _runExclusive<T>(operation: () => Promise<T>, activity: string): Promise<T> {
    return withRepositoryLock(this._gitService.workspaceRoot, activity, () => this._runInTurn(operation));
  }

  private _runInTurn<T>(operation: () => Promise<T>): Promise<T> {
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
      if (worktreeEntryExists(dir) && fs.lstatSync(dir).isSymbolicLink()) {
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

  private _writePatchToTempFile(content: Buffer, prefix: string): string {
    const tmpPath = path.join(
      this._shelfDir,
      `${prefix}_${crypto.randomBytes(6).toString("hex")}.patch`,
    );
    fs.writeFileSync(tmpPath, content);
    return tmpPath;
  }

  private _restorePatchEntry(
    filePath: string,
    patch: Extract<ShelfPatchEntry, { kind: "untracked" }>,
  ): void {
    const absPath = this._workspacePath(filePath);
    const root = this._gitService.workspaceRoot;
    worktreeFs.mkdirSync(root, path.dirname(absPath), { recursive: true });
    const buf =
      patch.encoding === "base64"
        ? Buffer.from(patch.content, "base64")
        : Buffer.from(patch.content, "utf-8");
    if (patch.symlink) {
      worktreeFs.symlinkSync(root, buf.toString("utf-8"), absPath);
    } else {
      // Preflight may have awaited another patch; exclusive creation protects
      // files created since then, including dangling symbolic links.
      const fd = worktreeFs.openSync(root, absPath, "wx", patch.mode);
      try {
        worktreeFs.writeFileSync(root, fd, buf);
        if (patch.mode !== undefined) fs.fchmodSync(fd, patch.mode);
      } catch (error) {
        worktreeFs.unlinkSync(root, absPath);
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
    worktreeFs.unlinkSync(this._gitService.workspaceRoot, absPath);
  }

  private async _applyPatchEntry(
    patch: Extract<ShelfPatchEntry, { kind: "patch" }>,
    reverse = false,
  ): Promise<void> {
    const tmpPath = this._writePatchToTempFile(
      shelfPatchBytes(patch),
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

  /**
   * `keepLocal`: SaveToShelveAction (ShelveSilentlyActionBase rollbackChanges = false) leaves the files as they are.
   * `partial`: files of which only some changelists' lines are shelved (ShelveChangesManager with
   * PartialChangesUtil): their patch, and the rollback of those lines alone.
   */
  async shelveFiles(filePaths: string[], name: string, keepLocal = false, partial: Record<string, PartialShelf> = {}): Promise<ShelfEntry> {
    return this._runExclusive(() => this._shelveFiles([...new Set(filePaths)], name, keepLocal, partial), "Shelve changes");
  }

  private async _shelveFiles(filePaths: string[], name: string, keepLocal = false, partial: Record<string, PartialShelf> = {}): Promise<ShelfEntry> {
    this._ensureDir();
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
        } else if (ownEntry(partial, filePath)) {
          // Only the selected changelists' lines (Git's bytes of HEAD → HEAD with those lines).
          const part = ownEntry(partial, filePath)!;
          if (part.patch.length > 0) patches[filePath] = shelfPatchEntry(part.patch);
        } else {
          // The file's bytes as Git wrote them (stored as text only when that is UTF-8).
          const diff = await this._gitService.getShelfPatch(filePath);
          if (diff && diff.length > 0) {
            patches[filePath] = shelfPatchEntry(patchBytes(diff));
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
    if (keepLocal) return entry;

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
        } else if (ownEntry(partial, filePath)) {
          // The shelved lines go; the other changelists' lines stay (the rollback checks the file is as captured).
          await ownEntry(partial, filePath)!.rollback();
        } else {
          const current = await this._gitService.getShelfPatch(filePath);
          if (!current || !patchBytes(current).equals(shelfPatchBytes(patchEntry))) {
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

  /**
   * Unshelves the entry, or only `filePaths` of it (Vcs.Shelf.UnshelveChanges).
   * `removeFromShelf` is ShelveChangesManager's removeFilesFromShelf: the
   * applied files leave the shelf and are kept as an "Already Unshelved"
   * (recycled) list (saveRemainingPatchesIfNeeded).
   */
  async unshelve(id: string, removeFromShelf: boolean = true, filePaths?: string[]): Promise<void> {
    return this._runExclusive(() => this._unshelve(id, removeFromShelf, filePaths), "Unshelve");
  }

  private async _unshelve(id: string, deleteAfter: boolean, filePaths?: string[]): Promise<void> {
    const entry = this.getEntry(id);
    if (!entry) {
      throw new Error(`Shelf entry ${id} not found`);
    }
    const selected = Object.entries(entry.patches)
      .filter(([filePath]) => !filePaths || filePaths.includes(filePath));
    if (selected.length === 0) throw new Error("No shelved changes selected");

    const preflightFailures: string[] = [];
    for (const [filePath, patch] of selected) {
      try {
        if (patch.kind === "untracked") {
          const absPath = this._workspacePath(filePath);
          if (worktreeEntryExists(absPath)) {
            throw new Error("target file already exists");
          }
        } else {
          const tmpPath = path.join(
            this._shelfDir,
            `tmp_check_${crypto.randomBytes(6).toString("hex")}.patch`,
          );
          fs.writeFileSync(tmpPath, shelfPatchBytes(patch));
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
    for (const [filePath, patch] of selected) {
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
      this._recycleApplied(entry, appliedPaths);
    }
  }

  /**
   * ShelveChangesManager.saveRemainingPatchesIfNeeded(delete = false): all
   * files applied → the list is recycled; some → the rest stays and a
   * recycled copy keeps the applied ones. A recycled list stays as it is.
   */
  private _recycleApplied(entry: ShelfEntry, appliedPaths: string[]): void {
    const applied = new Set(appliedPaths);
    const remaining = Object.keys(entry.patches).filter((filePath) => !applied.has(filePath));
    if (remaining.length === 0) {
      atomicWriteJson(this._entryPath(entry.id), { ...entry, recycled: true, createdAt: Date.now() });
      return;
    }
    if (entry.recycled) return;
    const pick = (paths: Set<string> | string[]) => {
      const keep = new Set(paths);
      const patches: Record<string, ShelfPatchEntry> = Object.create(null);
      for (const filePath of keep) if (entry.patches[filePath]) patches[filePath] = entry.patches[filePath];
      return { files: entry.files.filter((file) => keep.has(file.path)), patches };
    };
    const copy: ShelfEntry = {
      ...entry,
      ...pick(applied),
      id: `shelf_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`,
      createdAt: Date.now(),
      recycled: true,
    };
    atomicWriteJson(this._entryPath(copy.id), copy);
    atomicWriteJson(this._entryPath(entry.id), { ...entry, ...pick(remaining) });
  }

  /**
   * ShelfActions DropShelfAction → ShelveChangesManager.deleteShelves: a list
   * goes to "Recently Deleted" (markChangeListAsDeleted); one already there is
   * removed for good (deleteChangeListCompletely). Returns the original date
   * for Undo, or undefined when the list is gone.
   */
  deleteShelf(id: string): number | undefined {
    this._assertIdle();
    const entry = this.getEntry(id);
    if (!entry) return undefined;
    if (entry.deleted) {
      this._deleteEntry(id);
      return undefined;
    }
    atomicWriteJson(this._entryPath(id), { ...entry, deleted: true, createdAt: Date.now() });
    return entry.createdAt;
  }

  /**
   * MyShelveDeleteProvider with changes selected (ShelveChangesManager.deleteShelves):
   * the files leave the list and go to "Recently Deleted" in a list of their
   * own; all of a list's files delete the list.
   */
  deleteFiles(id: string, filePaths: string[]): void {
    this._assertIdle();
    const entry = this.getEntry(id);
    if (!entry) return;
    const removed = new Set(filePaths.filter((filePath) => entry.patches[filePath]));
    if (removed.size === 0) return;
    const remaining = Object.keys(entry.patches).filter((filePath) => !removed.has(filePath));
    if (remaining.length === 0) {
      this.deleteShelf(id);
      return;
    }
    const pick = (keep: Set<string>) => {
      const patches: Record<string, ShelfPatchEntry> = Object.create(null);
      for (const filePath of keep) patches[filePath] = entry.patches[filePath];
      return { files: entry.files.filter((file) => keep.has(file.path)), patches };
    };
    if (!entry.deleted) {
      const copy: ShelfEntry = {
        ...entry,
        ...pick(removed),
        id: `shelf_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`,
        createdAt: Date.now(),
        recycled: false,
        deleted: true,
      };
      atomicWriteJson(this._entryPath(copy.id), copy);
    }
    atomicWriteJson(this._entryPath(entry.id), { ...entry, ...pick(new Set(remaining)) });
  }

  /**
   * CreatePatchFromChangesAction on shelved changes: the unified diff of the
   * selected files (all when none are given), reversed on request — the
   * files' bytes as they were shelved. An unversioned file is written by Git
   * against /dev/null, as Create Patch writes one (a link as a link, an
   * executable file 100755, a binary file a "GIT binary patch").
   */
  async createPatch(id: string, filePaths?: string[], reverse = false): Promise<Buffer> {
    const entry = this.getEntry(id);
    if (!entry) throw new Error(`Shelf entry ${id} not found`);
    const sections: Buffer[] = [];
    for (const [filePath, patch] of Object.entries(entry.patches)) {
      if (filePaths && !filePaths.includes(filePath)) continue;
      if (patch.kind === "patch") {
        const bytes = shelfPatchBytes(patch);
        const found = patchSectionFor(bytes, filePath);
        const section = byteString(found.length > 0 ? found : bytes);
        const whole = section.endsWith("\n") ? section : `${section}\n`;
        sections.push(fromByteString(reverse ? reverseUnifiedDiff(whole) : whole));
        continue;
      }
      sections.push(await this._untrackedPatch(filePath, patch, reverse));
    }
    return Buffer.concat(sections);
  }

  /** `git diff --no-index` of a shelved unversioned file (written to a temporary directory) against /dev/null. */
  private async _untrackedPatch(filePath: string, patch: Extract<ShelfPatchEntry, { kind: "untracked" }>, reverse: boolean): Promise<Buffer> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "intellij-git-shelf-"));
    try {
      const file = path.join(dir, "file");
      const bytes = Buffer.from(patch.content, patch.encoding === "base64" ? "base64" : "utf-8");
      if (patch.symlink) fs.symlinkSync(bytes.toString("utf-8"), file);
      else {
        fs.writeFileSync(file, bytes);
        fs.chmodSync(file, (patch.mode ?? 0o644) & 0o111 ? 0o755 : 0o644);
      }
      // Run in the repository, as Create Patch of an unversioned file is: its settings (core.autocrlf) apply alike.
      const diff = byteString(await this._gitService.gitBufferAllowNonZero(["diff", "--no-index", "--binary", "--no-ext-diff", "--no-textconv",
        "--src-prefix=a/", "--dst-prefix=b/", "--", ...(reverse ? [file, "/dev/null"] : ["/dev/null", file])]));
      if (!diff.startsWith("diff --git ")) throw new Error(`Cannot create a patch of ${filePath}`);
      return fromByteString(renamePatchHeader(diff, filePath));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  /** ShelveChangesManager.restoreList: back from "Recently Deleted", dated `date` (Restore: now; Undo: the original date). */
  restoreEntry(id: string, date: number = Date.now()): void {
    this._assertIdle();
    const entry = this.getEntry(id);
    if (!entry?.deleted) return;
    atomicWriteJson(this._entryPath(id), { ...entry, deleted: false, createdAt: date });
  }

  /**
   * ShelveChangesManager.importChangeLists (Import Patches…): each patch file
   * becomes a list named after the file ("my_fix.patch" → "my fix") dated by
   * the file. Returns the files that are not patches.
   */
  importPatches(patchPaths: string[]): { imported: ShelfEntry[]; failed: string[] } {
    this._assertIdle();
    this._ensureDir();
    const imported: ShelfEntry[] = [];
    const failed: string[] = [];
    for (const patchPath of patchPaths) {
      try {
        // The patch's bytes: the files' own encodings and line ends.
        const files = readPatchFiles(fs.readFileSync(patchPath));
        if (files.length === 0) throw new Error("not a patch");
        const patches: Record<string, ShelfPatchEntry> = Object.create(null);
        for (const file of files) patches[file.path] = shelfPatchEntry(file.section);
        const entry: ShelfEntry = {
          id: `shelf_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`,
          name: path.basename(patchPath).replace(/\.[^.]*$/, "").replace(/_/g, " "),
          createdAt: fs.statSync(patchPath).mtimeMs,
          files: files.map((file) => ({ path: file.path, oldPath: file.oldPath, status: file.status, staged: false })),
          patches,
        };
        atomicWriteJson(this._entryPath(entry.id), entry);
        imported.push(entry);
      } catch {
        failed.push(patchPath);
      }
    }
    return { imported, failed };
  }

  getEntries(): ShelfEntry[] {
    if (!fs.existsSync(this._shelfDir)) return [];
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

  /**
   * Both sides of a shelved file for Show Diff (ShelvedWrapper: the base
   * revision and the "Shelved Version"). `git diff --binary` names full blob
   * ids, so the base is read from the repository and the patch applied to it.
   * The patch is applied to bytes; the sides are shown as UTF-8, as other Git content is.
   */
  async getFileVersions(id: string, filePath: string): Promise<{ before: string; after: string }> {
    const patch = this.getEntry(id)?.patches[filePath];
    if (!patch) throw new Error(`${filePath} is not in this shelf.`);
    if (patch.kind === "untracked") {
      return { before: "", after: patch.encoding === "base64" ? Buffer.from(patch.content, "base64").toString("utf-8") : patch.content };
    }
    const section = byteString(patchSectionFor(shelfPatchBytes(patch), filePath));
    // Only header lines: a body line "--- /dev/null" is the file's line "-- /dev/null".
    const header = patchHeaderLines(section).join("\n");
    const blobs = /^index ([0-9a-f]+)\.\.([0-9a-f]+)/m.exec(header);
    const read = async (blob: string | undefined) =>
      blob && !/^0+$/.test(blob) ? byteString(await this._gitService.gitBuffer(["cat-file", "blob", blob])) : "";
    // Imported patches name no blobs: the local file is their base (ApplyPatchForBaseRevisionTexts).
    const local = () => {
      try {
        return byteString(fs.readFileSync(this._workspacePath(filePath)));
      } catch {
        return "";
      }
    };
    const before = blobs ? await read(blobs[1]) : /^(new file mode |--- \/dev\/null)/m.test(header) ? "" : local();
    if (/^deleted file mode /m.test(header)) return { before: displayText(before), after: "" };
    // The shelved content itself, when Git still has it (it was staged).
    const stored = blobs ? await read(blobs[2]).catch(() => undefined) : undefined;
    return { before: displayText(before), after: displayText(stored ?? applyPatchToText(before, section)) };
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
