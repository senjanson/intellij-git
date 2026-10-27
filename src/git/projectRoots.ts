import type * as vscode from "vscode";
import type { GitService } from "./GitService";
import type { CommitInfo } from "../types";

/**
 * Several Git roots (IntelliJ's VCS roots of one project) for the views that
 * show them together: the Git Log, the Push dialog, the Git Branches popup and
 * Update Project.
 */
export interface ProjectRoots {
  /** The directory every root and workspace folder lies in. */
  base: string;
  /** Every Git root, sorted; the index is the root's color (RepositoryColors). */
  roots: string[];
  service(root: string): GitService;
  /** GitVcsSettings.shouldExecuteOperationsOnAllRoots ("Execute Branch Operations on All Roots"). */
  executeOnAllRoots?(): boolean;
}

/**
 * VcsLogMultiRepoJoiner: the roots' logs joined by commit time, each root
 * keeping its own order.
 */
export function joinRootLogs(logs: Array<{ root: string; commits: CommitInfo[] }>): CommitInfo[] {
  const positions = logs.map(() => 0);
  const joined: CommitInfo[] = [];
  for (;;) {
    let best = -1;
    for (let index = 0; index < logs.length; index++) {
      const commit = logs[index].commits[positions[index]];
      if (!commit) continue;
      if (best < 0 || commit.commitTimestamp > logs[best].commits[positions[best]].commitTimestamp) best = index;
    }
    if (best < 0) return joined;
    joined.push({ ...logs[best].commits[positions[best]++], root: logs[best].root });
  }
}

// ── "Execute Branch Operations on All Roots" (DvcsSyncSettings, GitVcsOptions.rootSync) ──

const ROOT_SYNC_KEY = "intellijGit.rootSync";

export type RootSyncValue = "SYNC" | "DONT_SYNC" | "NOT_DECIDED";

export function getRootSync(state: vscode.Memento): RootSyncValue {
  const value = state.get<string>(ROOT_SYNC_KEY);
  return value === "SYNC" || value === "DONT_SYNC" ? value : "NOT_DECIDED";
}

/** GitVcsSettings.shouldExecuteOperationsOnAllRoots: anything but DONT_SYNC. */
export function shouldExecuteOnAllRoots(state: vscode.Memento): boolean {
  return getRootSync(state) !== "DONT_SYNC";
}

export function setRootSync(state: vscode.Memento, value: RootSyncValue): Thenable<void> {
  return state.update(ROOT_SYNC_KEY, value);
}

/** MultiRootBranches.getCommonCurrentBranch: one branch for all roots, undefined when diverged or detached. */
export function commonCurrentBranch(currentBranches: Array<string | undefined>): string | undefined {
  const names = new Set(currentBranches);
  if (names.size !== 1) return undefined;
  const [name] = names;
  return name && name !== "HEAD" ? name : undefined;
}
