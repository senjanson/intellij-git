import * as fs from "fs";
import * as path from "path";

/**
 * Resolve the repository-specific git directory.
 *
 * Normal repositories use a `.git` directory, while linked worktrees and
 * submodules use a `.git` text file containing `gitdir: <path>`.
 */
export function resolveGitDir(workspaceRoot: string): string {
  const dotGitPath = path.join(workspaceRoot, ".git");
  if (!fs.existsSync(dotGitPath)) {
    return dotGitPath;
  }

  const stat = fs.statSync(dotGitPath);
  if (stat.isDirectory()) {
    return dotGitPath;
  }
  if (!stat.isFile()) {
    throw new Error(`Unsupported .git entry at ${dotGitPath}`);
  }

  const content = fs.readFileSync(dotGitPath, "utf-8").replace(/\r?\n$/, "");
  const match = content.match(/^gitdir: (.+)$/i);
  if (!match) {
    throw new Error(`Invalid .git file at ${dotGitPath}`);
  }
  return path.resolve(path.dirname(dotGitPath), match[1]);
}

/** Resolve the shared git directory used for refs and info/exclude. */
export function resolveGitCommonDir(workspaceRoot: string): string {
  const gitDir = resolveGitDir(workspaceRoot);
  const commonDirPath = path.join(gitDir, "commondir");
  if (!fs.existsSync(commonDirPath)) {
    return gitDir;
  }

  const commonDir = fs.readFileSync(commonDirPath, "utf-8").replace(/\r?\n$/, "");
  return commonDir ? path.resolve(gitDir, commonDir) : gitDir;
}
