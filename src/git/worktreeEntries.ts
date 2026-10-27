import * as fs from "fs";

/**
 * Whether there is a directory entry at `filePath` itself — a file, a directory, or a symbolic
 * link, dangling or not (lstat). `fs.existsSync` follows links and calls a dangling link (or one
 * whose target is gone or unreachable) absent, while for Git it is a working tree entry like any
 * other: a decision to commit, stage, delete or patch the path must see it. Throws on errors other
 * than "no such entry" (ENOENT, or ENOTDIR for a path below a file).
 */
export function worktreeEntryExists(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch (error: any) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false;
    throw error;
  }
}
