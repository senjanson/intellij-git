import * as fs from "fs";
import { holdsRepositoryLock } from "./repositoryLock";

/**
 * Every change this extension makes to a repository directly — its working tree files, its index
 * (index.lock), its state files under .git (a rebase's autostash, .git/info/exclude), the
 * temporary files of an operation there — goes through these functions, called holding the
 * repository's lock (repositoryLock): what Git commands do under GitImplBase.lock, the extension's
 * own writes do under the same lock, so an Update Project that saved the local changes and has
 * not restored them yet never has a file deleted or written by Get from Revision, a rollback, a
 * shelf, … in the middle (they wait for it, first in first out). An operation of several steps
 * (a loop over files, delete then restore, a rollback after a failure) takes the lock once around
 * all of them (withRepositoryLock): the steps of one call are never separated by another operation.
 *
 * Each function checks that the calling chain holds the lock of `root` (the repository the path
 * belongs to): tests and development fail at once (WorktreeLockError); an installed extension logs
 * the error and goes on (the write itself cannot wait for a lock: some are synchronous).
 * A source scan (src/test/d22aWorktreeWrites.test.ts) keeps every other direct change of the file
 * system out of the extension's code, except the listed ones that do not change a repository.
 */

export class WorktreeLockError extends Error {
  constructor(what: string, root: string) {
    super(`${what}: the repository ${root} is changed without its lock`);
    this.name = "WorktreeLockError";
  }
}

let strict = true;

/** Whether a change outside the lock throws (tests and development, the default) or is only logged. */
export function setWorktreeLockStrict(value: boolean): void {
  strict = value;
}

/** Checks that this call chain holds the lock of `root` before `what` changes it. */
export function assertWorktreeLock(root: string, what: string): void {
  if (holdsRepositoryLock(root)) return;
  const error = new WorktreeLockError(what, root);
  if (strict) throw error;
  console.error(`[IntelliJ Git] ${error.message}`);
}

const name = (file: fs.PathLike | number) => (typeof file === "number" ? `file descriptor ${file}` : String(file));

/** fs's changing functions, each for a path of the repository at `root` (its lock held). */
export const worktreeFs = {
  writeFileSync(root: string, file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions): void {
    assertWorktreeLock(root, `write ${name(file as fs.PathLike | number)}`);
    fs.writeFileSync(file, data, options);
  },
  async writeFile(root: string, file: fs.PathLike, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions): Promise<void> {
    assertWorktreeLock(root, `write ${name(file)}`);
    await fs.promises.writeFile(file, data, options as Parameters<typeof fs.promises.writeFile>[2]);
  },
  rmSync(root: string, file: fs.PathLike, options?: fs.RmOptions): void {
    assertWorktreeLock(root, `remove ${name(file)}`);
    fs.rmSync(file, options);
  },
  async rm(root: string, file: fs.PathLike, options?: fs.RmOptions): Promise<void> {
    assertWorktreeLock(root, `remove ${name(file)}`);
    await fs.promises.rm(file, options);
  },
  unlinkSync(root: string, file: fs.PathLike): void {
    assertWorktreeLock(root, `remove ${name(file)}`);
    fs.unlinkSync(file);
  },
  async unlink(root: string, file: fs.PathLike): Promise<void> {
    assertWorktreeLock(root, `remove ${name(file)}`);
    await fs.promises.unlink(file);
  },
  mkdirSync(root: string, dir: fs.PathLike, options?: fs.MakeDirectoryOptions): void {
    assertWorktreeLock(root, `create ${name(dir)}`);
    fs.mkdirSync(dir, options);
  },
  async mkdir(root: string, dir: fs.PathLike, options?: fs.MakeDirectoryOptions): Promise<void> {
    assertWorktreeLock(root, `create ${name(dir)}`);
    await fs.promises.mkdir(dir, options);
  },
  renameSync(root: string, from: fs.PathLike, to: fs.PathLike): void {
    assertWorktreeLock(root, `rename ${name(from)}`);
    fs.renameSync(from, to);
  },
  async rename(root: string, from: fs.PathLike, to: fs.PathLike): Promise<void> {
    assertWorktreeLock(root, `rename ${name(from)}`);
    await fs.promises.rename(from, to);
  },
  symlinkSync(root: string, target: string, file: fs.PathLike): void {
    assertWorktreeLock(root, `create ${name(file)}`);
    fs.symlinkSync(target, file);
  },
  async symlink(root: string, target: string, file: fs.PathLike): Promise<void> {
    assertWorktreeLock(root, `create ${name(file)}`);
    await fs.promises.symlink(target, file);
  },
  async copyFile(root: string, from: fs.PathLike, to: fs.PathLike): Promise<void> {
    assertWorktreeLock(root, `copy ${name(from)}`);
    await fs.promises.copyFile(from, to);
  },
  openSync(root: string, file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode): number {
    assertWorktreeLock(root, `open ${name(file)} for writing`);
    return fs.openSync(file, flags, mode);
  },
  async open(root: string, file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode): Promise<fs.promises.FileHandle> {
    assertWorktreeLock(root, `open ${name(file)} for writing`);
    return fs.promises.open(file, flags, mode);
  },
};
