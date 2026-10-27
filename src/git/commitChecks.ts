import * as fs from "fs";
import * as path from "path";
import type { FileChange } from "../types";
import type { GitService } from "./GitService";
import { resolveGitDir } from "./GitPaths";

/**
 * The Git commit checks of GitCheckinHandlerFactory (EARLY execution order,
 * in the order of intellij.vcs.git.backend.xml): CRLF, large files, detached
 * HEAD / rebase, bad file names. Each enabled check that finds a problem
 * reports it; the commit stops and the button becomes "Commit Anyway"
 * (NonModalCommitWorkflowHandler.runEarlyCommitChecks).
 */
export interface CommitCheckSettings {
  /** settings.crlf */
  warnAboutCrlf: boolean;
  /** settings.large.files */
  warnAboutLargeFiles: boolean;
  /** settings.large.files, MB */
  warnAboutLargeFilesLimitMb: number;
  /** settings.detached.head */
  warnAboutDetachedHead: boolean;
  /** settings.bad.file.names */
  warnAboutBadFileNames: boolean;
}

export interface CommitProblem {
  text: string;
  /** CommitProblemWithDetails: link text and the page it opens. */
  detailsLink?: string;
  detailsUrl?: string;
}

/** GitCrlfDialog: Fix and Commit (SET), Commit As Is (DONT_SET), Cancel. */
export type CrlfDecision = "fix" | "as-is" | "cancel";

export interface CommitCheckRoot {
  service: GitService;
  /** The changes committed in this root (paths relative to the root). */
  changes: FileChange[];
}

const DETACHED_HEAD_HELP_LINK = "https://git-scm.com/docs/git-checkout#_detached_head";
const REBASE_HELP_LINK = "https://git-scm.com/docs/git-rebase";
const WINDOWS_INVALID_CHARS = "<>:\"\\|?*";
const WINDOWS_RESERVED_NAMES = new Set([
  "CON", "PRN", "AUX", "NUL",
  "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
  "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
]);
/** GitCrlfUtil.RECOMMENDED_VALUE */
export const CRLF_RECOMMENDED_VALUE = process.platform === "win32" ? "true" : "input";

/** Files that exist after the commit (Change.virtualFile): deleted ones are skipped. */
function committedFiles(root: CommitCheckRoot): string[] {
  return root.changes.filter((change) => change.status !== "deleted").map((change) => change.path);
}

/** GitCrlfProblemsDetector: CRLF files without a text/crlf attribute while core.autocrlf is not true/input. */
export async function hasCrlfProblem(roots: CommitCheckRoot[]): Promise<boolean> {
  for (const root of roots) {
    const files = committedFiles(root);
    if (files.length === 0) continue;
    const autocrlf = (await root.service.gitAllowNonZero(["config", "core.autocrlf"]).catch(() => "")).trim().toLowerCase();
    if (autocrlf === "true" || autocrlf === "input") continue;
    const crlfFiles = files.filter((file) => {
      try {
        // A symbolic link is committed as its target path, not the target's content.
        if (fs.lstatSync(path.join(root.service.workspaceRoot, file)).isSymbolicLink()) return false;
        const content = fs.readFileSync(path.join(root.service.workspaceRoot, file));
        // LoadTextUtil.detectLineSeparator: the first separator of a text file.
        if (content.subarray(0, 8000).includes(0)) return false;
        const text = content.toString("latin1");
        const index = text.search(/\r\n|\n|\r/);
        return index >= 0 && text.startsWith("\r\n", index);
      } catch {
        return false;
      }
    });
    if (crlfFiles.length === 0) continue;
    const output = await root.service.gitAllowNonZero(["check-attr", "text", "crlf", "--", ...crlfFiles]).catch(() => "");
    const withAttributes = new Set<string>();
    for (const line of output.split("\n")) {
      // "<path>: <attribute>: <value>"
      const match = /^(.*): (text|crlf): (.*)$/.exec(line);
      if (match && match[3] !== "unspecified") withAttributes.add(match[1]);
    }
    if (crlfFiles.some((file) => !withAttributes.has(file))) return true;
  }
  return false;
}

/** GitLargeFileCheckinHandler: files over the limit, in roots without Git LFS. */
export async function largeFileProblem(roots: CommitCheckRoot[], limitMb: number): Promise<CommitProblem | undefined> {
  const maxFileSize = limitMb * 1024 * 1024;
  if (!(maxFileSize > 0)) return undefined;
  let count = 0;
  let total = 0;
  for (const root of roots) {
    const sizes = committedFiles(root)
      .map((file) => {
        try {
          // lstat: Git commits a symbolic link as its target path, whatever the target's size.
          return fs.lstatSync(path.join(root.service.workspaceRoot, file)).size;
        } catch {
          return 0;
        }
      })
      .filter((size) => size > maxFileSize);
    if (sizes.length === 0) continue;
    const lfs = (await root.service.gitAllowNonZero(["config", "lfs.repositoryformatversion"]).catch(() => "")).trim();
    if (lfs) continue;
    count += sizes.length;
    total += sizes.reduce((sum, size) => sum + size, 0);
  }
  if (count === 0) return undefined;
  // commit.check.warning.title.large.file
  return {
    text: `You are about to commit a large file into the repository: ${count} ${count === 1 ? "file" : "files"} with the total size of ${Math.floor(total / 1024 / 1024)}MB.\nIt is not recommended to store large files in a Git repository. Consider using Git LFS.`,
  };
}

/** GitDetachedRootCheckinHandler: a root not on a branch, unless an interactive rebase is running. */
export async function detachedRootProblem(roots: CommitCheckRoot[]): Promise<CommitProblem | undefined> {
  for (const root of roots) {
    const branch = (await root.service.gitAllowNonZero(["symbolic-ref", "-q", "HEAD"]).catch(() => "")).trim();
    if (branch) continue;
    let gitDir: string;
    try {
      gitDir = resolveGitDir(root.service.workspaceRoot);
    } catch {
      continue;
    }
    const rebaseMerge = path.join(gitDir, "rebase-merge");
    // GitRebaseUtils.isInteractiveRebaseInProgress
    if (fs.existsSync(path.join(rebaseMerge, "interactive"))) continue;
    const presentableUrl = root.service.workspaceRoot;
    if (fs.existsSync(rebaseMerge) || fs.existsSync(path.join(gitDir, "rebase-apply"))) {
      // commit.check.warning.title.commit.during.rebase
      return {
        text: `Rebase in progress in the repository: ${presentableUrl}. Committing during rebase may lead to the commit loss.`,
        detailsLink: "More about Git rebase",
        detailsUrl: REBASE_HELP_LINK,
      };
    }
    // commit.check.warning.title.commit.with.detached.head
    return {
      text: `The repository is in the detached HEAD state: ${presentableUrl}`,
      detailsLink: "More about detached HEAD",
      detailsUrl: DETACHED_HEAD_HELP_LINK,
    };
  }
  return undefined;
}

/** GitFileNameCheckinHandler.checkFileName for new and moved paths (not on Windows). */
export function badFileNameProblem(roots: CommitCheckRoot[]): CommitProblem | undefined {
  for (const root of roots) {
    for (const change of root.changes) {
      if (change.status === "deleted") continue;
      if (change.status !== "added" && change.status !== "untracked" && !(change.oldPath && change.oldPath !== change.path)) continue;
      const parts = change.path.split("/");
      for (let i = parts.length - 1; i >= 0; i--) {
        const fileName = parts[i];
        const dot = fileName.lastIndexOf(".");
        const nameWithoutExtension = dot > 0 ? fileName.slice(0, dot) : fileName;
        if (nameWithoutExtension.length >= 3 && nameWithoutExtension.length <= 4 &&
            WINDOWS_RESERVED_NAMES.has(nameWithoutExtension.toUpperCase())) {
          // warning.message.commit.with.bad.windows.file.name.reserved
          return { text: `Some files use reserved names that are not allowed on Windows: '${fileName}'.\nIf you commit, it will not be possible to check out the Git repository on Windows.` };
        }
        if ([...fileName].some((char) => char.charCodeAt(0) <= 31 || WINDOWS_INVALID_CHARS.includes(char))) {
          // warning.message.commit.with.bad.windows.file.name.bad.character
          return { text: `Some of the file names contain characters that are not allowed on Windows: '${fileName}'.\nIf you commit, it might not be possible to check out the Git repository on Windows.` };
        }
      }
    }
  }
  return undefined;
}

/**
 * Runs the enabled checks; `askCrlf` shows GitCrlfDialog. A "fix" decision
 * sets core.autocrlf globally (GitCRLFCheckinHandler.setCoreAutoCrlfAttribute).
 */
export async function runGitCommitChecks(
  roots: CommitCheckRoot[],
  settings: CommitCheckSettings,
  askCrlf: () => Promise<CrlfDecision>,
  isWindows = process.platform === "win32",
): Promise<CommitProblem[]> {
  const problems: CommitProblem[] = [];
  if (settings.warnAboutCrlf && await hasCrlfProblem(roots)) {
    const decision = await askCrlf();
    if (decision === "cancel") {
      // text.crlf.fix.notification.description.warning
      problems.push({ text: "You are about to commit CRLF line separators to the Git repository" });
    } else if (decision === "fix" && roots.length > 0) {
      await roots[0].service.git(["config", "--global", "core.autocrlf", CRLF_RECOMMENDED_VALUE]).catch(() => undefined);
    }
  }
  if (settings.warnAboutLargeFiles) {
    const problem = await largeFileProblem(roots, settings.warnAboutLargeFilesLimitMb);
    if (problem) problems.push(problem);
  }
  if (settings.warnAboutDetachedHead) {
    const problem = await detachedRootProblem(roots);
    if (problem) problems.push(problem);
  }
  if (!isWindows && settings.warnAboutBadFileNames) {
    const problem = badFileNameProblem(roots);
    if (problem) problems.push(problem);
  }
  return problems;
}
