import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as crypto from "crypto";
import { literalPathspecs, type GitService } from "../git/GitService";
import { byteString, displayText, encodePath, fromByteString, quoteCStyle, readPatchFiles, unquoteCStyle, type PatchContent, type PatchFile } from "../git/patchFiles";
import { applyPatchToText } from "../git/ShelfManager";
import { worktreeEntryExists } from "../git/worktreeEntries";
import { withRepositoryLock } from "../git/repositoryLock";
import { worktreeFs } from "../git/worktreeFs";
import type { PatchDialogFile } from "../types";

/** The local file's bytes as a byte string (patches are applied to bytes). */
function readLocal(root: string, filePath: string): string | undefined {
  try {
    return fs.readFileSync(path.join(root, filePath)).toString("latin1");
  } catch {
    return undefined;
  }
}

/**
 * The Apply Patch dialog's changes (AbstractFilePatchInProgress): a file is
 * valid when its base is found — the file to modify or delete exists, a new
 * file does not ("missing base" otherwise, PatchChange.isValid).
 */
export function describePatchFiles(root: string, content: PatchContent): PatchDialogFile[] {
  return readPatchFiles(content).map((file) => {
    const base = file.oldPath ?? file.path;
    // lstat: a symbolic link (dangling or not) is the file Git patches, and it occupies its path.
    const exists = worktreeEntryExists(path.join(root, base));
    const valid = file.status === "added" ? !worktreeEntryExists(path.join(root, file.path))
      : file.status === "copied" ? exists && !worktreeEntryExists(path.join(root, file.path)) : exists;
    return { path: file.path, oldPath: file.oldPath, status: file.status, valid };
  });
}

/**
 * Local and patched text of one file, for the dialog's Show Diff (ApplyPatchDifferentiatedDialog.MyShowDiff).
 * The patch is applied to the file's bytes; both sides are then shown as UTF-8, as other Git content is.
 */
export function patchPreview(root: string, content: PatchContent, filePath: string): { before: string; after: string } | undefined {
  const file = readPatchFiles(content).find((candidate) => candidate.path === filePath);
  if (!file) return undefined;
  const before = file.status === "added" ? "" : readLocal(root, file.oldPath ?? file.path) ?? "";
  if (file.status === "deleted") return { before: displayText(before), after: "" };
  return { before: displayText(before), after: displayText(applyPatchToText(before, file.section.toString("latin1"))) };
}

/** Stage-0 index entries (`git ls-files -s`) of `paths`, by path. */
async function indexEntries(service: GitService, paths: string[], env: Record<string, string>): Promise<Map<string, { mode: string; oid: string }>> {
  const entries = new Map<string, { mode: string; oid: string }>();
  if (paths.length === 0) return entries;
  const output = await service.git(["ls-files", "-s", "-z", "--", ...literalPathspecs(paths)], undefined, env);
  for (const record of output.split("\0")) {
    const match = record.match(/^(\d+) ([0-9a-f]+) 0\t([\s\S]*)$/);
    if (match) entries.set(match[3], { mode: match[1], oid: match[2] });
  }
  return entries;
}

/**
 * Puts the index entries of `paths` back as `saved` recorded them: a path
 * that was not in the index is removed from it again (its file stays).
 */
async function restoreIndexEntries(service: GitService, paths: string[], saved: Map<string, { mode: string; oid: string }>, env: Record<string, string>): Promise<void> {
  const kept = paths.filter((filePath) => saved.has(filePath));
  const removed = paths.filter((filePath) => !saved.has(filePath));
  if (kept.length > 0) {
    await service.git(["update-index", "--add", ...kept.flatMap((filePath) => {
      const entry = saved.get(filePath)!;
      return ["--cacheinfo", `${entry.mode},${entry.oid},${filePath}`];
    })], undefined, env);
  }
  if (removed.length > 0) await service.git(["update-index", "--force-remove", "--", ...removed], undefined, env);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * PatchApplier for the included files: `git apply`, or when the hunks do not
 * fit, `git apply --3way` so the conflicts are resolved in the merge window
 * (IntelliJ's "Patch Conflict" merge). Returns the conflicted files.
 */
export async function applyPatchFiles(service: GitService, content: PatchContent, filePaths: string[]): Promise<string[]> {
  // One operation: the check, the merge, the index entries put back and the emptied files removed
  // hold the repository's lock together.
  return withRepositoryLock(service.workspaceRoot, "Apply patch", async () => {
    const included = new Set(filePaths);
    const files: PatchFile[] = readPatchFiles(content).filter((file) => included.has(file.path));
    if (files.length === 0) throw new Error("No changes selected");
    const tmp = path.join(os.tmpdir(), `intellij-git-apply-${crypto.randomBytes(6).toString("hex")}.patch`);
    // The sections' bytes as read: the patched files' own encodings and line ends.
    fs.writeFileSync(tmp, Buffer.concat(files.map((file) => file.section)));
    try {
      try {
        await service.git(["apply", "--check", tmp]);
      } catch (checkError) {
        // `--3way` writes the index, but a patch only changes local files: the
        // staged state of every touched path (a rename's old path too) is
        // recorded first and put back afterwards, for the cleanly applied files
        // and when the merge fails. Conflicted files stay unmerged for the merge window.
        // Recorded, merged and put back in Git's own index lock (withIndexLock): a file staged by
        // another Git tool meanwhile is not put back over (that tool waits, or is refused).
        const touched = [...new Set(files.flatMap((file) => (file.oldPath ? [file.oldPath, file.path] : [file.path])))];
        // A failure to put the entries back is reported once the index is written (the merge's
        // conflicts stay in it for the merge window, as before).
        const outcome = await service.withIndexLock("Apply patch", async (env) => {
          const saved = await indexEntries(service, touched, env);
          let failed = false;
          await service.git(["apply", "--3way", tmp], undefined, env).catch(() => { failed = true; });
          // -z: raw NUL-separated paths. Without it a path with a tab, quote or
          // newline comes back quoted, is not recognised as conflicted, and its
          // stage 0 entry would be put back over the conflict.
          const unmerged = [...new Set((await service.git(["diff", "--name-only", "-z", "--diff-filter=U"], undefined, env))
            .split("\0").filter((filePath) => included.has(filePath)))];
          const conflicted = new Set(files.filter((file) => unmerged.includes(file.path))
            .flatMap((file) => (file.oldPath ? [file.oldPath, file.path] : [file.path])));
          const restored = failed && unmerged.length === 0 ? touched : touched.filter((filePath) => !conflicted.has(filePath));
          const restoreError = await restoreIndexEntries(service, restored, saved, env).then(() => undefined, (error: unknown) => ({ error }));
          return { failed: failed && unmerged.length === 0, unmerged, restoreError };
        });
        if (outcome.failed) {
          if (outcome.restoreError) throw new Error(`${errorMessage(checkError)}\nThe staged state of the patched files could not be restored: ${errorMessage(outcome.restoreError.error)}`);
          throw checkError;
        }
        if (outcome.restoreError) {
          // The conflicts still go to the merge window; the caller reports the message.
          throw Object.assign(new Error(`The patch was applied, but the staged state of the patched files could not be restored: ${errorMessage(outcome.restoreError.error)}`), { conflicts: outcome.unmerged });
        }
        return outcome.unmerged;
      }
      await service.git(["apply", tmp]);
      // A unified diff that is not Git's deletes a file by one hunk to nothing (`diff -N`): git
      // apply leaves it empty, PatchApplier removes it (TextFilePatch.isDeletedFile).
      for (const file of files) {
        if (file.status !== "deleted" || file.section.toString("latin1").startsWith("diff --git ")) continue;
        const local = path.join(service.workspaceRoot, file.path);
        try {
          const stat = fs.lstatSync(local);
          if (stat.isFile() && stat.size === 0) worktreeFs.unlinkSync(service.workspaceRoot, local);
        } catch {
          // already gone
        }
      }
      return [];
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  });
}

/** The name at the start of a "--- " / "+++ " line's rest and what follows it (a tab and a date, …). */
function splitSideName(rest: string): { name: string; tail: string } {
  if (rest.startsWith('"')) {
    const quoted = unquoteCStyle(rest);
    if (quoted) return { name: quoted.value, tail: rest.slice(quoted.end) };
  }
  const tab = rest.indexOf("\t");
  return tab >= 0 ? { name: rest.slice(0, tab), tail: rest.slice(tab) } : { name: rest, tail: "" };
}

/**
 * AbstractFilePatchInProgress with a new base: the files of the patch at other paths (Map Base
 * Directory…, Remove / Restore Leading Directory). `mapping` gives a file's (or its old path's)
 * new path; the header lines of its section are rewritten — the names quoted as Git quotes them
 * (quote_c_style) — and every other byte stays as it is.
 */
export function rewritePatchPaths(content: PatchContent, mapping: ReadonlyMap<string, string>): Buffer {
  return Buffer.concat(readPatchFiles(content).map((file) => {
    const to = (filePath: string | undefined) => (filePath === undefined ? undefined : mapping.get(filePath) ?? filePath);
    const newPath = to(file.path)!;
    const newOld = to(file.oldPath) ?? (file.status === "added" ? undefined : newPath);
    const quoted = (prefix: string, filePath: string) => quoteCStyle(encodePath(`${prefix}${filePath}`));
    const lines = byteString(file.section).split("\n");
    let inHeader = true;
    return fromByteString(lines.map((raw) => {
      if (!inHeader) return raw;
      const cr = raw.endsWith("\r") ? "\r" : "";
      const line = cr ? raw.slice(0, -1) : raw;
      if (line.startsWith("@@") || line.startsWith("GIT binary patch") || line.startsWith("Binary files ")) {
        inHeader = false;
        return raw;
      }
      const side = (marker: string, filePath: string | undefined) => {
        const { name, tail } = splitSideName(line.slice(marker.length));
        if (name === "/dev/null" || filePath === undefined) return raw;
        const prefix = /^[ab]\//.test(name) ? name.slice(0, 2) : "";
        // Git ends a name that has a space with a tab (diff.c), so that GNU patch reads it whole.
        return `${marker}${quoted(prefix, filePath)}${tail || (filePath.includes(" ") ? "\t" : "")}${cr}`;
      };
      if (line.startsWith("diff --git ")) return `diff --git ${quoted("a/", newOld ?? newPath)} ${quoted("b/", newPath)}${cr}`;
      if (line.startsWith("--- ")) return side("--- ", newOld ?? newPath);
      if (line.startsWith("+++ ")) return side("+++ ", newPath);
      if (line.startsWith("rename from ") && newOld) return `rename from ${quoted("", newOld)}${cr}`;
      if (line.startsWith("rename to ")) return `rename to ${quoted("", newPath)}${cr}`;
      if (line.startsWith("copy from ") && newOld) return `copy from ${quoted("", newOld)}${cr}`;
      if (line.startsWith("copy to ")) return `copy to ${quoted("", newPath)}${cr}`;
      if (line.startsWith("Index: ")) return `Index: ${encodePath(newPath)}${cr}`;
      return raw;
    }).join("\n"));
  }));
}

/** A patch file's path with `strip` leading directories removed and put under `base` (AbstractFilePatchInProgress.up/down/setNewBase). */
export function strippedPath(original: string, strip: number, base: string): string {
  const parts = original.split("/");
  const kept = parts.slice(Math.min(strip, parts.length - 1)).join("/");
  return base ? `${base.replace(/\/+$/, "")}/${kept}` : kept;
}
