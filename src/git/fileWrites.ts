import * as fs from "fs";
import * as path from "path";
import { holdsRepositoryLock, repositoryLockKey, withRepositoryLock } from "./repositoryLock";

/**
 * The writes of one file's staged (index) or local version by this extension: the HEAD | Staged |
 * Local windows (also a closed window's last retry), the merge window's result and the Conflicts
 * dialog's Accept Yours / Theirs, the editor's Stage / Unstage / Rollback of a change. IntelliJ
 * edits one document per version (GitIndexVirtualFile, the file's document), so a later edit is
 * never overwritten by an earlier one; here every write of a file runs under its repository's lock
 * (first in, first out) and is recorded per repository + file from the moment it is asked for, so
 * that a window opened on the file waits for the writes asked for before it (whenFileWritesDone)
 * and reads what they left. The HEAD | Staged | Local windows also record each version they wrote
 * (recordFileWrite): a window whose write finds the version changed since it read it names the
 * window that changed it.
 */
const outstanding = new Map<string, Set<Promise<unknown>>>();

/** Whether names that differ only in case are one file in the repository (by its real path). */
const caseInsensitiveRepositories = new Map<string, boolean>();

/**
 * Whether the repository's volume ignores case (APFS and NTFS by default; a case-sensitive APFS
 * volume does not). Probed inside the repository — its `.git` (a folder, or a file in a worktree or
 * submodule), else one of its entries named with letters — under the same name in another case:
 * the same entry means the case is ignored. FilePathsHelper.convertPath folds case on such volumes.
 */
function isCaseInsensitive(rootKey: string): boolean {
  const known = caseInsensitiveRepositories.get(rootKey);
  if (known !== undefined) return known;
  let insensitive = process.platform === "darwin" || process.platform === "win32";
  const candidates = [".git"];
  try {
    candidates.push(...fs.readdirSync(rootKey).filter((name) => name !== ".git" && name.toUpperCase() !== name.toLowerCase()).slice(0, 3));
  } catch {
    // not readable: the platform's default
  }
  for (const name of candidates) {
    let entry: fs.Stats;
    try {
      entry = fs.lstatSync(path.join(rootKey, name));
    } catch {
      continue;
    }
    const other = name.toUpperCase() !== name ? name.toUpperCase() : name.toLowerCase();
    try {
      const same = fs.lstatSync(path.join(rootKey, other));
      insensitive = same.ino === entry.ino && same.dev === entry.dev;
    } catch {
      insensitive = false;
    }
    break;
  }
  caseInsensitiveRepositories.set(rootKey, insensitive);
  return insensitive;
}

/**
 * The file's path with its folders' real paths: symbolic links among the folders resolved and the
 * folders' case as on disk; the file's own name is kept as given (a symbolic link tracked by Git is
 * its own file, with its own index entry, not its target). Folders that do not exist (yet) are the
 * nearest existing folder's real path + the rest of the name.
 */
function realFilePath(absolute: string): string {
  const rest: string[] = [path.basename(absolute)];
  for (let current = path.dirname(absolute); ; current = path.dirname(current)) {
    try {
      return path.join(fs.realpathSync.native(current), ...rest.reverse());
    } catch {
      if (path.dirname(current) === current) return absolute;
      rest.push(path.basename(current));
    }
  }
}

/**
 * Repository (real path) + the file's path in it. Two names of one file give one key: another case
 * on a case-insensitive volume (the key is in one case there, also for a file that does not exist),
 * a path through a symbolically linked folder. A tracked symbolic link and its target keep two keys.
 */
export function fileWriteKey(root: string, filePath: string): string {
  const rootKey = repositoryLockKey(root);
  const file = realFilePath(path.resolve(rootKey, filePath.replace(/\\/g, "/")));
  const relative = path.relative(rootKey, file).split(path.sep).join("/");
  return `${rootKey}\0${isCaseInsensitive(rootKey) ? relative.toLowerCase() : relative}`;
}

/** Records a write of the file asked for now (`write` settles when it is done or failed). */
export function trackFileWrite<T>(root: string, filePath: string, write: Promise<T>): Promise<T> {
  const key = fileWriteKey(root, filePath);
  let writes = outstanding.get(key);
  if (!writes) {
    writes = new Set();
    outstanding.set(key, writes);
  }
  const entry: Promise<unknown> = write.then(() => undefined, () => undefined);
  writes.add(entry);
  void entry.then(() => {
    writes!.delete(entry);
    if (writes!.size === 0 && outstanding.get(key) === writes) outstanding.delete(key);
  });
  return write;
}

/** A recorded write of one version of a file (1: staged, 2: local): who made it, and when (a counter). */
export interface FileWriteRecord {
  writer: string;
  sequence: number;
}

const lastWrites = new Map<string, FileWriteRecord>();
let writeSequence = 0;

/** Records that `writer` has just written the version `side` of the file (called under the repository's lock). */
export function recordFileWrite(root: string, filePath: string, side: 1 | 2, writer: string): FileWriteRecord {
  const record = { writer, sequence: ++writeSequence };
  lastWrites.set(`${fileWriteKey(root, filePath)}\0${side}`, record);
  return record;
}

/** The last recorded write of the version `side` of the file (undefined: none since the extension started). */
export function lastFileWrite(root: string, filePath: string, side: 1 | 2): FileWriteRecord | undefined {
  return lastWrites.get(`${fileWriteKey(root, filePath)}\0${side}`);
}

/** Writes the file under its repository's lock, after the writes asked for before (and records it). */
export function writeFile<T>(root: string, filePath: string, label: string, write: () => Promise<T>): Promise<T> {
  return trackFileWrite(root, filePath, withRepositoryLock(root, label, write));
}

/** Whether writes of the file asked for are still to end. */
export function hasFileWrites(root: string, filePath: string): boolean {
  return (outstanding.get(fileWriteKey(root, filePath))?.size ?? 0) > 0;
}

/**
 * Settles once every write of the file asked for until now has ended. A chain holding the
 * repository's lock does not wait: those writes wait for it.
 */
export async function whenFileWritesDone(root: string, filePath: string): Promise<void> {
  const writes = outstanding.get(fileWriteKey(root, filePath));
  if (!writes || writes.size === 0 || holdsRepositoryLock(root)) return;
  await Promise.all([...writes]);
}
