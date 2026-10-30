import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import { AsyncLocalStorage } from "async_hooks";
import { GitService, IndexNotSyncedError, literalPathspecs, StagingAreaChangedError } from "../git/GitService";
import { worktreeEntryExists } from "../git/worktreeEntries";
import { worktreeFs, WorktreeLockError } from "../git/worktreeFs";
import { applyWorktreeEdit, DocumentsNotSavedError, hasUnsavedDocuments, saveDocumentsForAction, saveWorktreeDocument, saveWorktreeDocuments } from "./worktreeEdits";
import { ShelfManager } from "../git/ShelfManager";
import { ChangelistManager } from "../git/ChangelistManager";
import { ProjectChangelists, type ChangelistStore } from "../git/ProjectChangelists";
import { FILE_OWNER, fileRanges, gitFoundNothing, matchRangeKeys, migrateRangeKeysFromGit, migrateTrackerStateFromGit, moveRangesInState, NO_HEAD_BASE, partialCommitContentOf, readHeadVersion, resolveRangeState, type BlobDecoder, type BlobText, type ChangelistRangeAssignment, type FileRange, type HeadVersion, type RangeState } from "../git/partialChangelists";
import { encodeEditedLines, hasLoneCarriageReturn, LosslessContentError, type FaithfulBytes } from "../git/contentFidelity";
import { fileEncoding, versionText } from "./fileEncoding";
import { isSelectedByLine, rollbackModification } from "../git/lineStatusRanges";
import { writeFile } from "../git/fileWrites";
import type { PartialShelf } from "../git/ShelfManager";
import { GitFileContentProvider, executeDiff } from "./GitFileContentProvider";
import { applyPatchFiles, describePatchFiles, patchPreview, rewritePatchPaths, strippedPath } from "./applyPatch";
import { encodePatchFile, patchBytes, patchClipboardText, readPatchFiles, type PatchContent } from "../git/patchFiles";
import { suggestPatchFile } from "./GitLogPanelProvider";
import { reportSequencerResult } from "./sequencerNotifications";
import { confirmStashClear, confirmStashDrop, stashWithOptions, unstashWithOptions } from "./stashDialogs";
import { withRepositoryLocks, withoutRepositoryLocks } from "../git/repositoryLock";
import { freezeChangeConcerns, freezeReason, freezeSnapshot, FrozenWhileReadingError, isFrozen, onDidChangeFreeze, unchangedSince, type FreezeChange, type FreezeSnapshot } from "../git/freeze";
import { getNonce } from "../utils/nonce";
import { confirmAbort } from "../abortConfirm";
import { WebviewToExtensionMessage, ExtensionToWebviewMessage } from "../types";
import type { CommitRootInfo, FileChange } from "../types";
import { isGitRootDirectory } from "../git/GitPaths";
import { resolveFixedGitService } from "../git/GitServiceManager";
import { mergeCommitMessageHistory, onCommitMessageHistoryChanged } from "../git/commitMessageHistory";
import { runGitCommitChecks, CRLF_RECOMMENDED_VALUE, type CommitCheckRoot, type CrlfDecision } from "../git/commitChecks";
import { ownEntry, pathRecord } from "../utils/pathRecord";

/** The lines of some changelists of a file with lines in several (CommitPanelProvider._changelistPart). */
interface ChangelistPart {
  service: GitService;
  relative: string;
  absolute: string;
  /** The file as saved, and its text. */
  bytes: Buffer;
  saved: BlobText;
  resolved: ResolvedFile;
  /** Its ranges of the selected changelists. */
  picked: FileRange[];
  selected: readonly string[];
}

/** A file's ranges and their changelists (CommitPanelProvider._resolveFile). */
type ResolvedFile = RangeState & {
  head: HeadVersion; ranges: FileRange[]; text: string; service: GitService; relative: string; decoder: BlobDecoder;
  /**
   * I3: the file's tracker state (and its document, when this was made of the document's text) is
   * still the one this was worked out from — checked again by a caller that waits before it records
   * something derived from it.
   */
  stillCurrent: () => boolean;
  /** The tracker state this was worked out from (its attempt's stamp), and the one it left (after its own record, if any). */
  stateBefore: string;
  stateAfter: string;
};

/** What a resolve of a file was made from (CommitPanelProvider._trackerStamp). */
interface TrackerStamp {
  state: string;
  absolute: string;
  document?: vscode.TextDocument;
  version?: number;
}

/**
 * Where a resolve takes the file's text from (CommitPanelProvider._resolveFile): a reader, called by
 * every attempt (the live text, read again); a string, a snapshot the caller took; or `initial`, the
 * text an editor was opened with (the tracker's initial state).
 */
type ResolveText = string | (() => Promise<string | undefined>) | { initial: string };

/** A resolve whose tracker state or document changed while it waited: nothing of it is recorded. */
const STALE = Symbol("stale");

/**
 * The file's tracker state in the store: the changelist holding it, its recorded ranges, and the
 * changelists there are (with the active one) — everything a resolve of its ranges is made from.
 */
/**
 * The same lines: equal, or equal once each line separator is "\n" (an editor makes a file's mixed
 * separators one; its text is still the file's).
 */
function sameLines(a: string, b: string | undefined): boolean {
  return b !== undefined && (a === b || a.replace(/\r\n?/g, "\n") === b.replace(/\r\n?/g, "\n"));
}

function trackerState(manager: ChangelistStore, viewPath: string): string {
  return JSON.stringify([
    manager.ownerOf(viewPath),
    manager.rangeAssignments(viewPath),
    manager.getAll().map((list) => [list.id, list.isDefault]),
  ]);
}

/** A file's changelists changed (or its document did) every time they were worked out: nothing was recorded. */
export class ChangedWhileResolvingError extends Error {
  constructor(viewPath: string) {
    super(`The changed lines of ${viewPath} were changed meanwhile`);
    this.name = "ChangedWhileResolvingError";
  }
}

/** A file of an editor tab: its document's text, else its bytes when the tab opened or closed. */
interface TabFile {
  viewPath: string;
  /** The file's tracker state when the tab opened or closed (what its text is the text of). */
  state?: string;
  text?: string;
  bytes?: Buffer;
  fsPath: string;
}

/** A `git status` of the repository at `root`. */
export interface LoadedStatus {
  root: string;
  staged: FileChange[];
  unstaged: FileChange[];
}

/** The workspace's Git roots (GitServiceManager, IntelliJ's VcsRootDetector). */
export interface CommitProject {
  /** The directory the view's paths start from when there are several roots. */
  base: string;
  /** Every Git root, sorted. */
  roots: string[];
  /** The workspace folders. */
  folders: string[];
  service(root: string): GitService;
}

/** Messages whose paths do not name working tree files of the roots. */
const UNROUTED_MESSAGES = new Set<string>(["move-to-changelist", "changelist-move-files", "changelist-create", "changelist-move-lines", "open-shelf-diffs", "unshelve-changes", "apply-patch-preview", "apply-patch-ok", "create-shelf-patch", "save-shelf-patch", "delete-shelf-files"]);
/** Messages about one stash; with several roots they carry the stash's `root`. */
const STASH_MESSAGES = new Set<string>(["stash-pop", "stash-apply", "stash-drop", "fetch-stash-changes", "unstash-with-options", "fetch-stash-dialog-info"]);
const ROUTED_PATH_KEYS = ["path", "paths", "filePath", "filePaths"] as const;
/** Messages the webview waits on as a commit in progress (commit-success / commit-error). */
const COMMIT_MESSAGES = new Set<string>(["commit", "commit-no-verify", "commit-signed", "commit-and-push", "commit-and-push-no-verify", "commit-amend-specific"]);
/** Staging operations answered by staging-operation-finished; the banner's by commit-operation-finished. */
const STAGING_MESSAGES = new Set<string>(["stage-file", "unstage-file", "stage-files", "unstage-files", "stage-hunk", "unstage-hunk", "rollback-hunk", "stage-lines", "unstage-lines"]);
/** Messages about one shelf; with several roots its id names the root ("<root>::<id>"). */
const SHELF_MESSAGES = new Set<string>([
  "unshelve", "apply-shelf", "delete-shelf", "rename-shelf", "open-shelf-diffs",
  "rename-shelf-dialog", "delete-shelf-dialog", "unshelve-changes", "restore-shelf",
  "create-shelf-patch", "save-shelf-patch", "delete-shelf-files",
]);
const SHELF_ROOT_SEPARATOR = "::";
/**
 * GitOperationActionBase: the merge / rebase widget acts on the repository in
 * that state (GitUtil.getRepositoriesInStates), chosen when there are several.
 */
const OPERATION_MESSAGES: Record<string, "merge" | "rebase" | "cherry-pick" | "revert"> = {
  "complete-merge": "merge",
  "merge-abort": "merge",
  "rebase-continue": "rebase",
  "rebase-skip": "rebase",
  "rebase-abort": "rebase",
  "cherry-pick-continue": "cherry-pick",
  "cherry-pick-abort": "cherry-pick",
  "revert-continue": "revert",
  "revert-abort": "revert",
};
/** Further paths of a routed message, relative to the same root. */
const ROUTED_EXTRA_KEYS = ["leftFilePath", "rightFilePath"] as const;

function commitMessageText(commit: { subject: string; body: string }): string {
  return [commit.subject, commit.body.trimEnd()].filter((part) => part.trim()).join("\n\n");
}

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function toPosix(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

/**
 * VcsUtil.getShortVcsRootName (NewMappings.buildMappingShortNameMap): the
 * root's directory name, extended with parent directories while it clashes.
 */
export function shortRootNames(roots: string[]): Map<string, string> {
  const names = new Map<string, string>();
  const segments = new Map(roots.map((root) => [root, root.split(path.sep).filter(Boolean)]));
  for (const root of roots) {
    const own = segments.get(root)!;
    let length = 1;
    const name = () => own.slice(-length).join("/");
    while (
      length < own.length &&
      roots.some((other) => other !== root && segments.get(other)!.slice(-length).join("/") === name())
    ) {
      length++;
    }
    names.set(root, name() || root);
  }
  return names;
}

export class CommitPanelProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "intellijGit.commitPanel";
  private _view?: vscode.WebviewView;
  /** The number of changed files on the activity bar, held by the view or else by _badgeHolder. */
  private _badge: vscode.ViewBadge = { value: 0, tooltip: "" };
  private _badgeHolder?: { badge?: vscode.ViewBadge };
  /** The webview has loaded its script and asked for state. */
  private _webviewReady = false;
  private _mergeHandlers?: {
    showConflicts(service: GitService, files?: string[]): Promise<void>;
    showMergeWindow(service: GitService, filePath: string): Promise<void>;
  };
  /** A repository shown instead of the active one (see _runWithResolvedGitService). */
  private _pinnedService: { service: GitService; activeRoot: string } | undefined;
  private _shelfManager?: ShelfManager;
  private _changelistManager?: ChangelistManager;
  /** One ChangelistManager per repository: the single-root view and the project view share them. */
  private readonly _changelistManagers = new Map<string, ChangelistManager>();
  private _managerWorkspaceRoot?: string;
  private readonly _gitServiceContext = new AsyncLocalStorage<{
    service: GitService;
    view?: vscode.WebviewView;
    generation: number;
    /** A message routed to one root of several: its paths start with this in the view. */
    prefix?: string;
  }>();
  private _project?: () => CommitProject | undefined;
  private _displayedRoot?: string;
  private _repositoryGeneration = 0;
  private readonly _fallbackGitService: GitService;
  private readonly _resolveGitService: () => GitService;
  // Serializes git-mutating operations so parallel messages never race on
  // `.git/index.lock`. Each enqueued task runs strictly after the previous.
  private _gitOpChain: Promise<void> = Promise.resolve();
  /** A partial changelists refresh asked for and not started yet: later requests join it. */
  private _partialRefresh?: { root: string; paths?: Set<string>; promise: Promise<void> };
  /** HEAD's version of files, read once per HEAD commit of each repository. */
  private readonly _headVersions = new Map<string, { commit: string; files: Map<string, Promise<HeadVersion>> }>();
  /** Repositories whose tracker states left by an earlier session were checked (only partial ones stay). */
  private readonly _restoredStatesChecked = new Set<string>();
  private _openPushDialog?: (service: GitService, committed?: GitService[]) => Promise<void>;
  private readonly _statusListeners = new Set<(status: LoadedStatus) => void>();

  constructor(
    private readonly _extensionUri: vscode.Uri,
    gitService: GitService,
    resolveGitService?: () => GitService,
  ) {
    this._fallbackGitService = gitService;
    this._resolveGitService = resolveGitService ?? (() => gitService);
    onDidChangeFreeze((change) => this._onFreezeChanged(change));
  }

  /** The freeze reason the webview shows (undefined: none). */
  private _shownFreezeReason?: string;

  /**
   * VcsFreezingProcess.Listener: an operation froze or unfroze a repository of the view. The
   * changelists show the reason while frozen (ChangesBrowserChangeListNode); when the freeze ends
   * the view updates once from what is there now (ChangeListManagerImpl.unfreeze →
   * updateRequestsQueue.go), whatever the operation's outcome.
   */
  private _onFreezeChanged(change: FreezeChange): void {
    let roots: string[];
    try {
      roots = this._lockRoots();
    } catch {
      return;
    }
    if (!freezeChangeConcerns(change, roots)) return;
    this._postFreezeReason(roots);
    if (!isFrozen(roots)) void this.refresh().catch(() => undefined);
  }

  /** The changelists' freeze reason (only with changelists: the staging area is GitStageTracker's, not frozen). */
  private _postFreezeReason(roots = this._lockRoots()): void {
    const reason = CommitPanelProvider.stagingAreaEnabled() ? undefined : freezeReason(roots);
    if (reason === this._shownFreezeReason) return;
    this._shownFreezeReason = reason;
    this._postMessage({ type: "changes-frozen", ...(reason ? { reason } : {}) });
  }

  /**
   * ChangeListManager.isFreezedWithNotification(null) (VcsBalloonProblemNotifier.showOverChangesView):
   * an action on the local changes while an operation freezes them is refused with the reason.
   */
  private _isFrozenWithNotification(): boolean {
    const reason = freezeReason(this._lockRoots());
    if (!reason) return false;
    void vscode.window.showWarningMessage(reason);
    return true;
  }

  /**
   * Every status the view loads. The editor's change markers, file status colors and conflict
   * actions use it rather than running `git status` again.
   */
  onDidLoadStatus(listener: (status: LoadedStatus) => void): vscode.Disposable {
    this._statusListeners.add(listener);
    return { dispose: () => { this._statusListeners.delete(listener); } };
  }

  /**
   * The workspace's Git roots. With several, the view lists the changes of all
   * of them and commits each root (GitStagePanel, GitStageCommitWorkflow).
   */
  setProject(project: () => CommitProject | undefined): void {
    this._project = project;
  }

  /** The project when it has several roots; one root keeps the single repository view. */
  private _multiRootProject(): CommitProject | undefined {
    const project = this._project?.();
    return project && project.roots.length > 1 ? project : undefined;
  }

  /** The webview's identity: the project directory when it shows several roots. */
  private _panelRoot(service: GitService): string {
    const project = this._multiRootProject();
    return project && project.roots.includes(service.workspaceRoot) ? project.base : service.workspaceRoot;
  }

  /** The view's path prefix of `root` ("" for the project directory itself). */
  private _rootPrefix(project: CommitProject, root: string): string {
    return toPosix(path.relative(project.base, root));
  }

  /**
   * RepositoryChangesGroupingPolicy.getRepositoryFor: the innermost root that
   * holds the file; a submodule itself (its gitlink) belongs to its parent.
   */
  private _rootOfPath(project: CommitProject, filePath: string): string | undefined {
    const absolute = path.join(project.base, filePath);
    let best: string | undefined;
    for (const root of project.roots) {
      if (isInside(absolute, root) && (!best || root.length > best.length)) best = root;
    }
    return best;
  }

  private _runInRoot<T>(project: CommitProject, root: string, task: () => Promise<T>): Promise<T> {
    const context = this._gitServiceContext.getStore();
    return this._gitServiceContext.run({
      service: project.service(root),
      view: context?.view ?? this._view,
      generation: context?.generation ?? this._repositoryGeneration,
      prefix: this._rootPrefix(project, root) || undefined,
    }, task);
  }

  /**
   * A message about files of several roots runs once per root, with paths
   * relative to that root; undefined when the message names no files.
   */
  private _routeMessage(
    project: CommitProject,
    msg: WebviewToExtensionMessage,
  ): Array<{ root: string; msg: WebviewToExtensionMessage }> | undefined {
    if (UNROUTED_MESSAGES.has(msg.type)) return undefined;
    const record = msg as unknown as Record<string, unknown>;
    const key = ROUTED_PATH_KEYS.find((candidate) =>
      typeof record[candidate] === "string" ||
      (Array.isArray(record[candidate]) && (record[candidate] as unknown[]).length > 0));
    if (!key) return undefined;
    const value = record[key];
    const paths = Array.isArray(value) ? (value as string[]) : [value as string];
    const byRoot = new Map<string, string[]>();
    for (const filePath of paths) {
      const root = this._rootOfPath(project, filePath);
      if (!root) continue;
      const prefix = this._rootPrefix(project, root);
      byRoot.set(root, [...(byRoot.get(root) ?? []), prefix ? filePath.slice(prefix.length + 1) : filePath]);
    }
    if (byRoot.size === 0) return undefined;
    const parts = [...byRoot.entries()];
    return parts.map(([root, rootPaths], index) => {
      const prefix = this._rootPrefix(project, root);
      const routed: Record<string, unknown> = { ...record, [key]: Array.isArray(value) ? rootPaths : rootPaths[0] };
      for (const extra of ROUTED_EXTRA_KEYS) {
        const extraPath = routed[extra];
        if (prefix && typeof extraPath === "string" && extraPath.startsWith(`${prefix}/`)) {
          routed[extra] = extraPath.slice(prefix.length + 1);
        }
      }
      // One completion per request: the last part reports it.
      if (index < parts.length - 1) delete routed.requestId;
      return { root, msg: routed as unknown as WebviewToExtensionMessage };
    });
  }

  /** IntelliJ's "Commit and Push…" commits, then shows the Push dialog. */
  setPushDialogOpener(opener: (service: GitService, committed?: GitService[]) => Promise<void>): void {
    this._openPushDialog = opener;
  }

  /** The Conflicts dialog and the merge window (src/providers/MergeConflictsPanels.ts). */
  setMergeHandlers(handlers: NonNullable<CommitPanelProvider["_mergeHandlers"]>): void {
    this._mergeHandlers = handlers;
  }

  /** IntelliJ Git.ResolveConflicts: the Conflicts dialog (MultipleFileMergeDialog). */
  async showConflictsDialog(service?: GitService, files?: string[]): Promise<void> {
    await this._runWithResolvedGitService(async () => {
      await this._mergeHandlers?.showConflicts(this._gitService, files);
    }, service);
  }

  private get _gitService(): GitService {
    return this._gitServiceContext.getStore()?.service ?? this._fallbackGitService;
  }

  private async _runWithResolvedGitService<T>(
    task: () => Promise<T>,
    service?: GitService,
  ): Promise<T> {
    if (this._gitServiceContext.getStore() && !service) {
      return task();
    }
    const active = this._resolveGitService();
    let gitService = service ?? active;
    if (service && service.workspaceRoot !== active.workspaceRoot) {
      // The Conflicts dialog of another repository: the panel stays on it
      // (conflict details, the merge commit) until the active one changes.
      this._pinnedService = { service, activeRoot: active.workspaceRoot };
    } else if (service) {
      this._pinnedService = undefined;
    } else if (this._pinnedService) {
      if (this._pinnedService.activeRoot === active.workspaceRoot) gitService = this._pinnedService.service;
      else this._pinnedService = undefined;
    }
    // Several roots share one view: switching between them keeps it (and the message).
    const panelRoot = this._panelRoot(gitService);
    if (this._displayedRoot !== panelRoot) {
      this._displayedRoot = panelRoot;
      this._repositoryGeneration++;
      this._postMessage({
        type: "commit-repository-changed",
        workspaceRoot: panelRoot,
        generation: this._repositoryGeneration,
      });
    }
    return this._gitServiceContext.run(
      {
        service: gitService,
        view: this._view,
        generation: this._repositoryGeneration,
      },
      task,
    );
  }

  private _isCurrentContext(): boolean {
    const context = this._gitServiceContext.getStore();
    if (!context) return true;
    // The generation identifies the repository the webview displays. Comparing
    // with the resolved repository instead would drop completion messages when
    // the preferred root changes without a panel switch, leaving the webview
    // busy with no repository reset to unlock it.
    return (
      context.view === this._view &&
      context.generation === this._repositoryGeneration
    );
  }

  /**
   * GitStageCommitter with "Commit All": the tracked changes are staged in the
   * same queued task, right before the commit.
   */
  private async _stageTrackedChanges(): Promise<void> {
    const { unstaged } = await this._gitService.getStatus({ untracked: false });
    const paths = unstaged
      .filter((file) => file.status !== "untracked" && file.status !== "conflicted")
      .map((file) => file.path);
    await this._gitService.stageFiles(paths);
  }

  /**
   * The changes a commit of `service` takes, which the commit checks look at: in changelists mode
   * the included changes (`selection`, paths in the root: the commit's own selection — unstaged
   * files and new, unversioned ones that are added with it included; CheckinProjectPanel
   * .getVirtualFiles of the included changes); otherwise the staged ones, or with "Commit All" the
   * tracked ones.
   */
  private async _commitCheckRoot(service: GitService, commitAll: boolean | undefined, selection: readonly string[] | undefined): Promise<CommitCheckRoot> {
    if (selection) {
      const { staged, unstaged } = await service.getStatus()
        .catch(() => ({ staged: [] as FileChange[], unstaged: [] as FileChange[] }));
      // The working tree's state of a file decides what is committed of it (the commit takes the
      // file as it is, `--only` or its partial content); a file not in the status is a new one.
      const byPath = new Map<string, FileChange>();
      for (const file of [...staged, ...unstaged]) byPath.set(file.path, file);
      return {
        service,
        changes: [...new Set(selection)]
          .map((filePath): FileChange => byPath.get(filePath) ?? { path: filePath, status: "added", staged: false })
          .filter((file) => file.status !== "conflicted"),
      };
    }
    const { staged, unstaged } = await service.getStatus({ untracked: false })
      .catch(() => ({ staged: [] as FileChange[], unstaged: [] as FileChange[] }));
    const changes = staged.filter((file) => file.status !== "conflicted");
    if (commitAll && changes.length === 0) {
      changes.push(...unstaged.filter((file) => file.status !== "untracked" && file.status !== "conflicted"));
    }
    return { service, changes };
  }

  /**
   * GitCheckinHandlerFactory's checks (Settings | Git | Commit): problems stop
   * the commit and are shown under the message; the next press is "Commit
   * Anyway" (NonModalCommitWorkflowHandler.runEarlyCommitChecks).
   */
  private async _commitChecksPass(roots: CommitCheckRoot[], skip?: boolean): Promise<boolean> {
    // AbstractCommitWorkflowHandler.executeSession: FileDocumentManager.saveAllDocuments() before
    // the commit checks and the commit: what is committed is what is saved.
    await this._saveAllDocuments();
    if (skip) return true;
    const config = vscode.workspace?.getConfiguration?.("intellijGit");
    const flag = (key: string) => config?.get<boolean>(key, true) !== false;
    const limit = Number(config?.get<number>("warnAboutLargeFilesLimitMb", 50) ?? 50);
    const problems = await runGitCommitChecks(roots, {
      warnAboutCrlf: flag("warnAboutCrlf"),
      warnAboutLargeFiles: flag("warnAboutLargeFiles"),
      warnAboutLargeFilesLimitMb: Number.isFinite(limit) ? limit : 50,
      warnAboutDetachedHead: flag("warnAboutDetachedHead"),
      warnAboutBadFileNames: flag("warnAboutBadFileNames"),
    // GitCRLFCheckinHandler is a before-commit check: asked before the commit runs, without the lock.
    }, () => withoutRepositoryLocks(() => this._askCrlf()));
    if (problems.length === 0) return true;
    this._postMessage({ type: "commit-checks-failed", problems });
    return false;
  }

  /**
   * FileDocumentManager.saveAllDocuments: the unsaved editors are saved before a commit or another
   * operation of the view — by it, holding the locks of `roots` (saveWorktreeDocuments).
   */
  private async _saveAllDocuments(roots = this._lockRoots()): Promise<void> {
    try {
      await saveWorktreeDocuments(roots);
    } catch (error) {
      if (error instanceof WorktreeLockError || error instanceof DocumentsNotSavedError) throw error;
      console.warn("[IntelliJ Git] Saving the documents before the operation failed:", error);
    }
  }

  /** GitCrlfDialog ("Line Separators Warning"): Fix and Commit, Commit As Is, Cancel. */
  private async _askCrlf(): Promise<CrlfDecision> {
    const fix = "Fix and Commit";
    const asIs = "Commit As Is";
    const choice = await vscode.window.showWarningMessage("Line Separators Warning", {
      modal: true,
      // text.crlf.fix.dialog.description.warning / .proposed.fix
      detail: "You are about to commit CRLF line separators to the Git repository.\n" +
        `It is recommended to set the core.autocrlf Git attribute to ${CRLF_RECOMMENDED_VALUE} to avoid line separator issues.\n\n` +
        `If you choose Fix and Commit, git config --global core.autocrlf ${CRLF_RECOMMENDED_VALUE} will be executed.\n` +
        "If you choose Commit As Is, the config value won't be changed.",
    }, fix, asIs);
    return choice === fix ? "fix" : choice === asIs ? "as-is" : "cancel";
  }

  /** GitStageShowNotificationCommitResultHandler: "Committed '<root>': <message>". */
  private _commitNotification(message: string): string {
    return `Committed '${path.basename(this._gitService.workspaceRoot)}': ${message.trim()}`;
  }

  /** Both sides of a staging area diff: Git revisions, or the working tree file. */
  private _diffUris(
    diff: { filePath: string; leftFilePath?: string; rightFilePath?: string; leftRef?: string; rightRef?: string },
    workspaceRoot = this._gitService.workspaceRoot,
  ): {
    leftUri: vscode.Uri; rightUri: vscode.Uri;
  } {
    const rightRef = diff.rightRef || "__working__";
    const rightPath = diff.rightFilePath || diff.filePath;
    // GitSubmoduleDiffRequestProvider: a submodule compares the commits it records and is at.
    if (rightRef === "__working__" && isGitRootDirectory(path.join(workspaceRoot, rightPath))) {
      return {
        leftUri: GitFileContentProvider.createUri(diff.leftFilePath || diff.filePath, diff.leftRef || "HEAD", workspaceRoot),
        rightUri: GitFileContentProvider.createUri(rightPath, "__submodule_head__", workspaceRoot),
      };
    }
    return {
      leftUri: GitFileContentProvider.createUri(diff.leftFilePath || diff.filePath, diff.leftRef || "HEAD", workspaceRoot),
      rightUri: rightRef === "__working__"
        ? vscode.Uri.file(path.join(workspaceRoot, rightPath))
        : GitFileContentProvider.createUri(rightPath, rightRef, workspaceRoot),
    };
  }

  /**
   * Runs `task` after the view's earlier Git tasks. One that changes the working tree, the index,
   * the stash or refs names its operation (`activity`, IntelliJ's activity name: "Commit changes",
   * "Git unstash", …) and holds the repository's lock (every root of a project of several) while it
   * runs — taken in its turn of the queue, so it waits for an Update Project in progress instead of
   * running between the Update's saving and restoring of the local changes.
   * Such a task starts from the documents saved (FileDocumentManager.saveAllDocuments before a
   * staging operation, Rollback, Shelve, Stash…; VcsFreezingProcess.saveAndBlock): the view lists
   * unsaved changes as changes of their files. Not with `keepDocuments`: a hunk or lines of the
   * diff preview, which shows the files as saved, or an operation that leaves the working tree
   * (dropping or clearing stashes).
   */
  private _enqueueGitOp<T>(task: () => Promise<T>, activity?: string, options: { keepDocuments?: boolean } = {}): Promise<T> {
    const run = activity
      ? () => {
        const roots = this._lockRoots();
        return withRepositoryLocks(roots, activity, async () => {
          if (hasUnsavedDocuments() && !options.keepDocuments) await this._saveAllDocuments(roots);
          return task();
        });
      }
      : task;
    const next = this._gitOpChain.then(run, run);
    // Don't let a rejection from one task poison subsequent ones.
    this._gitOpChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** The repositories a Git task of the view may change: the project's roots, or the shown one. */
  private _lockRoots(): string[] {
    const project = this._changelistProject();
    return project ? [...project.roots] : [this._gitService.workspaceRoot];
  }

  private _ensureManagersForCurrentRoot(): void {
    const workspaceRoot = this._gitService.workspaceRoot;
    if (
      workspaceRoot === this._managerWorkspaceRoot &&
      this._shelfManager &&
      this._changelistManager
    ) {
      return;
    }
    this._shelfManager = new ShelfManager(this._gitService, workspaceRoot);
    this._changelistManager = this._changelistManagerOf(workspaceRoot);
    this._managerWorkspaceRoot = workspaceRoot;
  }

  private _changelistManagerOf(root: string): ChangelistManager {
    let manager = this._changelistManagers.get(root);
    if (!manager) {
      manager = new ChangelistManager(root);
      this._changelistManagers.set(root, manager);
    }
    return manager;
  }

  private _getShelfManager(): ShelfManager {
    this._ensureManagersForCurrentRoot();
    return this._shelfManager!;
  }

  /**
   * The view's changelists. With several roots they are the project's (ChangeListManager is
   * project-level): every root's changelists merged, file paths with the root's view prefix.
   */
  private _getChangelistManager(): ChangelistStore {
    const project = this._changelistProject();
    if (project) {
      const current = this._gitService.workspaceRoot;
      return new ProjectChangelists([current, ...project.roots.filter((root) => root !== current)]
        .map((root) => ({ prefix: this._rootPrefix(project, root), manager: this._changelistManagerOf(root) })));
    }
    this._ensureManagersForCurrentRoot();
    return this._changelistManager!;
  }

  /** The project when the view shows the changes of its several roots (the current repository is one of them). */
  private _changelistProject(): CommitProject | undefined {
    const project = this._multiRootProject();
    return project && project.roots.includes(this._gitService.workspaceRoot) ? project : undefined;
  }

  /** The repository of a file path of the view and the path in it. */
  private _viewFile(filePath: string): { service: GitService; relative: string } {
    const project = this._changelistProject();
    const root = project && this._rootOfPath(project, filePath);
    if (!project || !root) return { service: this._gitService, relative: filePath };
    const prefix = this._rootPrefix(project, root);
    return { service: project.service(root), relative: prefix ? filePath.slice(prefix.length + 1) : filePath };
  }

  /** The view's included changes in one repository, as paths in it (with several roots the view's paths carry the root's prefix). */
  private _changesOfRoot(service: GitService, changes: string[] | undefined): string[] | undefined {
    const project = this._changelistProject();
    if (!changes || !project) return changes;
    const prefix = this._rootPrefix(project, service.workspaceRoot);
    return changes
      .filter((filePath) => this._rootOfPath(project, filePath) === service.workspaceRoot)
      .map((filePath) => (prefix ? filePath.slice(prefix.length + 1) : filePath));
  }

  /** The view's path prefix of a repository's files ("" when the view shows that repository alone or not at all). */
  private _viewPrefix(service: GitService): string {
    const project = this._changelistProject();
    return project && project.roots.includes(service.workspaceRoot) ? this._rootPrefix(project, service.workspaceRoot) : "";
  }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ): void {
    this._view = webviewView;
    this._showBadge();
    this._webviewReady = false;
    this._repositoryGeneration++;
    // A re-created webview must receive the repository identity again, even
    // when it resolves to the same workspace folder.
    this._displayedRoot = undefined;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this._extensionUri, "dist"),
        vscode.Uri.joinPath(this._extensionUri, "resources"),
      ],
    };

    webviewView.webview.html = this._getHtml(webviewView.webview);
    const subscription = webviewView.webview.onDidReceiveMessage(
      (msg: WebviewToExtensionMessage) => {
        if (this._view !== webviewView) return;
        return this._handleMessage(msg).catch((e) => {
          if (e instanceof DocumentsNotSavedError) {
            this._refuseUnsaved(msg, e);
            return;
          }
          console.error(
            "[IntelliJ Git] CommitPanel message handler error:",
            (msg as any)?.type,
            e,
          );
          vscode.window.showErrorMessage(
            `Operation failed: ${e?.message ?? e}`,
          );
        });
      },
    );
    // A message committed from a commit dialog joins the view's Commit Message History.
    const history = onCommitMessageHistoryChanged((messages) => {
      if (this._view === webviewView) void webviewView.webview.postMessage({ type: "message-history", history: messages } satisfies ExtensionToWebviewMessage);
    });
    webviewView.onDidDispose(() => {
      subscription.dispose();
      history.dispose();
      if (this._view !== webviewView) return;
      this._view = undefined;
      this._webviewReady = false;
      this._showBadge();
    });
  }

  /**
   * An operation that did not run because the documents it saves first could not be saved: the
   * error is shown, and the request the webview waits for (a commit, a staging operation, an
   * operation of the banner) is answered with it.
   */
  private _refuseUnsaved(msg: WebviewToExtensionMessage, error: DocumentsNotSavedError): void {
    void vscode.window.showErrorMessage(error.message);
    // A repository shown since then reset the webview's requests.
    if (msg.repositoryGeneration !== undefined && msg.repositoryGeneration !== this._repositoryGeneration) return;
    const requestId = (msg as { requestId?: unknown }).requestId;
    if (COMMIT_MESSAGES.has(msg.type)) this._postMessage({ type: "commit-error", error: error.message });
    else if (typeof requestId === "number" && STAGING_MESSAGES.has(msg.type)) this._postMessage({ type: "staging-operation-finished", requestId, error: error.message });
    else if (typeof requestId === "number") this._postMessage({ type: "commit-operation-finished", requestId, error: error.message });
  }

  /** Git.Stage.ToggleCommitAll from the view's options menu. */
  /** ChangesViewCommitPanel.activate: focus the commit message (CheckinProject, ⌘K). */
  async focusCommitMessage(): Promise<void> {
    for (let waited = 0; !(this._view && this._webviewReady) && waited < 5000; waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (!this._view || !this._webviewReady) return;
    this._view.webview.postMessage({ type: "focus-commit-message" } satisfies ExtensionToWebviewMessage);
  }

  /** RollbackAction with nothing selected: RollbackChangesDialog.rollbackChanges(project), all changes. */
  async showRollbackDialog(): Promise<void> {
    for (let waited = 0; !(this._view && this._webviewReady) && waited < 5000; waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (!this._view || !this._webviewReady) return;
    this._view.webview.postMessage({ type: "show-rollback-dialog" } satisfies ExtensionToWebviewMessage);
  }

  /** Patch File Settings defaults kept for the session (VCS_PATCH_PATH_KEY, VCS_PATCH_TO_CLIPBOARD). */
  private static _patchDirectory?: string;
  private static _patchToClipboard = false;

  /**
   * Changelists mode (GitCheckinEnvironment): included unversioned files are
   * added first, then only the included paths are committed with their
   * working tree content; other staged content stays staged.
   */
  private async _changesToCommit(
    service: GitService,
    changes: string[] | undefined,
    partialLists?: Record<string, string[]>,
  ): Promise<{ only?: string[]; partial?: Record<string, FaithfulBytes>; remove?: string[] }> {
    return withRepositoryLocks(this._lockRoots(), "Commit changes", async () => {
      if (!changes) return {};
      const { staged, unstaged } = await service.getStatus();
      const untracked = new Set(unstaged.filter((file) => file.status === "untracked").map((file) => file.path));
      const toAdd = changes.filter((filePath) => untracked.has(filePath));
      // Partial changelists: a file with lines in several changelists commits the included ones only.
      // The view knows a file (and `partialLists` its included changelists) by its path in the view.
      const shown = service === this._gitService || !!this._changelistProject()?.roots.includes(service.workspaceRoot);
      const manager = shown ? this._getChangelistManager() : undefined;
      const prefix = this._viewPrefix(service);
      const viewPath = (filePath: string) => (prefix ? `${prefix}/${filePath}` : filePath);
      const partial = pathRecord<FaithfulBytes>();
      const only: string[] = [];
      const remove: string[] = [];
      // A staged rename is one change: its old path's deletion is committed with it
      // (ChangeListChange of a moved file), or the commit would look like a copy. When a new,
      // unversioned file was created at the old path since, only the deletion is committed
      // (`remove`, from a temporary index): the new file is neither committed nor deleted.
      const renamedFrom = new Map(staged.filter((file) => file.status === "renamed" && file.oldPath).map((file) => [file.path, file.oldPath!]));
      for (const filePath of changes) {
        const oldPath = renamedFrom.get(filePath);
        if (!oldPath || changes.includes(oldPath) || only.includes(oldPath) || remove.includes(oldPath)) continue;
        // A staged rename means the old path is not in the index: a file there is a new one (untracked or ignored).
        // lstat: a symbolic link there (even a dangling one) is such an entry too, and must not be committed.
        if (!worktreeEntryExists(path.join(service.workspaceRoot, oldPath))) only.push(oldPath);
        else remove.push(oldPath);
      }
      const open = manager ? this._openViewPaths() : new Set<string>();
      // The documents were saved (_saveAllDocuments, before the checks): every file is committed
      // with its content on disk, the partial ones too (one that could not be saved commits what is saved).
      await this._saveAllDocuments();
      const commits = new Map<string, Promise<string>>();
      for (const filePath of changes) {
        // A file with a tracker state (or open, as IntelliJ tracks open documents) is resolved again
        // now, with its saved text: the ranges committed are the ones the view shows in the
        // included changelists, whatever HEAD or the text did since the last refresh.
        const view = viewPath(filePath);
        const absolute = path.join(service.workspaceRoot, filePath);
        const bytes = manager && (manager.rangeAssignments(view).length > 0 || open.has(view))
          ? await readSavedBytes(absolute)
          : undefined;
        // The saved file decoded as VS Code decodes it (the text the view's ranges are made of).
        const saved = bytes !== undefined ? await versionText(bytes, await fileEncoding(vscode.Uri.file(absolute)), filePath) : undefined;
        const resolved = manager && saved !== undefined ? await this._resolveFile(manager, view, saved.text, commits) : undefined;
        if (!resolved || !saved) {
          only.push(filePath);
          continue;
        }
        const included = new Set(ownEntry(partialLists, view) ?? [resolved.owner]);
        const content = partialCommitContentOf(resolved.head.text, resolved.text, resolved.ranges, resolved.lists, included);
        if (content === undefined) only.push(filePath);
        else if (content !== null) {
          const edits = resolved.ranges.filter((_, index) => included.has(resolved.lists[index]));
          partial[filePath] = await partialCommitBytes(filePath, resolved.head, saved, content, edits);
        }
      }
      // Only once the content of every file is known (a file refused leaves nothing staged).
      if (toAdd.length > 0) await service.stageFiles(toAdd);
      return {
        only,
        ...(Object.keys(partial).length > 0 ? { partial } : {}),
        ...(remove.length > 0 ? { remove } : {}),
      };
    });
  }

  /**
   * A commit (or an amend! commit) of the Commit view. A commit made from a temporary index whose
   * real index could not be brought to the new HEAD afterwards (IndexNotSyncedError) is committed:
   * it goes on as a commit that succeeded (the view refreshed, the message cleared), and the user is
   * warned that the staging area was not updated and how to update it (GitStagingAreaStateManager
   * .restore does not fail the commit either).
   */
  private async _committed<T>(service: GitService, commit: () => Promise<T>): Promise<T | string> {
    try {
      return await commit();
    } catch (error) {
      if (!(error instanceof IndexNotSyncedError)) throw error;
      void this._warnIndexNotSynced(service, error);
      return error.hash;
    }
  }

  private async _warnIndexNotSynced(service: GitService, error: IndexNotSyncedError): Promise<void> {
    const shown = error.paths.slice(0, 5).map((filePath) => `'${filePath.replace(/'/g, "'\\''")}'`).join(" ") + (error.paths.length > 5 ? " …" : "");
    const command = `git reset -q HEAD -- ${shown}`;
    const update = "Update Staging Area";
    const choice = await vscode.window.showWarningMessage(
      `${error.message}. The staged versions of the committed files are still the ones from before the commit: update the staging area, or run "${command}" in ${service.workspaceRoot}.`,
      update,
    );
    if (choice !== update) return;
    // The button may be clicked long after the commit: the staging area is updated only while HEAD
    // is the commit and the files' staged versions are the ones the warning is about (checked in
    // Git's index lock, syncIndexWithHead) — a file staged again since is never reset.
    try {
      await service.syncIndexWithHead(error.paths, error.state);
    } catch (again) {
      if (again instanceof StagingAreaChangedError) {
        void vscode.window.showWarningMessage(`The staging area was not updated: ${again.message}, so it is left as it is. To update it anyway, run "${command}" in ${service.workspaceRoot}.`);
      } else {
        void vscode.window.showErrorMessage(`The staging area was not updated: ${again instanceof Error ? again.message : String(again)}. Run "${command}" in ${service.workspaceRoot}.`);
      }
    }
    await this.refresh().catch(() => undefined);
  }

  /**
   * The file's text: the open document's (unsaved edits included, like IntelliJ's Document), else
   * the file's bytes decoded as VS Code decodes them (fileEncoding).
   */
  private async _currentText(filePath: string, root = this._gitService.workspaceRoot): Promise<string | undefined> {
    const absolute = path.join(root, filePath);
    const document = (vscode.workspace.textDocuments ?? []).find((candidate) => candidate.uri.scheme === "file" && candidate.uri.fsPath === absolute);
    if (document) return document.getText();
    const bytes = await readSavedBytes(absolute);
    if (bytes === undefined) return undefined;
    return (await versionText(bytes, await fileEncoding(vscode.Uri.file(absolute)), filePath)).text;
  }

  /**
   * The ranges of a file and their changelists now, by PartialLocalLineStatusTracker's rules
   * (resolveRangeState), recorded as the file's tracker state: the view's refresh, a commit, Move
   * Lines and its dialog all read a file's partial changelists through this, with the latest text
   * (`text`, else the open document's or the file's). HEAD may have changed since the state was
   * recorded (a partial commit, a commit from the terminal, pull, amend): it is brought to HEAD's
   * version first (migrateRangeKeys). Undefined when the file is gone; a failure to read the file or
   * HEAD's version of it is passed on, the state left as it was (never resolved against a wrong base).
   * `guard`: taken before the text was read — when an operation froze the repository since, nothing
   * is recorded (FrozenWhileReadingError): the text may be the operation's, not the user's.
   * `text`: where the file's text comes from. Undefined or a reader: the file's live text (the
   * open document's, else the file's; or how the caller reads it, e.g. a Rollback's unsaved
   * document else the file as saved), read again by every attempt. A string: a snapshot, a version
   * of the file the caller took (the file as saved for a commit or a patch, an editor's text when
   * its tab opened or closed) — resolved as it is, and recorded only while it is the file's actual
   * text (_isActualText: its document shows it, or with none open the file on disk has it, read
   * after the last wait): a snapshot never replaces the tracker's state of another text. The live
   * text of a file no document shows is checked the same way (the file may change while HEAD is read).
   * `{ initial }`: the text an editor was opened with (PartialLocalLineStatusTracker's initial state,
   * what is typed next being a new change): recorded while the file still has no tracker state —
   * never over a state recorded since, however the document reads now.
   * `record` false: resolved without recording anything (a patch or a shelf of the file as saved).
   */
  private async _resolveFile(manager: ChangelistStore, viewPath: string, text?: ResolveText, commits?: Map<string, Promise<string>>, guard?: FreezeSnapshot, record = true): Promise<ResolvedFile | undefined> {
    // I3: the resolve reads the file's tracker state and text, then waits (the file, HEAD, its
    // encoding). A move of the file's lines meanwhile (Move Lines, Move to Another Changelist, a
    // newer refresh), or typing in its document, makes what it worked out stale: it is not recorded
    // over the newer state — it is worked out again from that state and the text now (up to three
    // times; the live text is read again each time, never the one an earlier attempt read).
    for (let attempt = 1; ; attempt++) {
      const stamp = this._trackerStamp(manager, viewPath);
      const resolved = await this._resolveFileOnce(manager, viewPath, text, commits, guard, record, stamp);
      if (resolved !== STALE) return resolved;
      if (attempt >= 3) throw new ChangedWhileResolvingError(viewPath);
    }
  }

  /**
   * What a resolve of the file is made from (_resolveFile): its tracker state in the store — the
   * changelist that holds it, its recorded ranges, the changelists there are and the active one —
   * and its open document (version and text). `stillCurrent` (_stillCurrent) tells whether it is so still.
   */
  private _trackerStamp(manager: ChangelistStore, viewPath: string): TrackerStamp {
    const { service, relative } = this._viewFile(viewPath);
    const absolute = path.join(service.workspaceRoot, relative);
    const document = (vscode.workspace.textDocuments ?? []).find((candidate) => candidate.uri.scheme === "file" && candidate.uri.fsPath === absolute);
    return { state: trackerState(manager, viewPath), absolute, document, version: document?.version };
  }

  /** The file's tracker state is the one the stamp has (no move of its lines, no newer resolve recorded since). */
  private _trackerUnchanged(manager: ChangelistStore, viewPath: string, stamp: TrackerStamp): boolean {
    return trackerState(manager, viewPath) === stamp.state;
  }

  /**
   * The file's live text is `text`: its open document shows it; with none open, the file's text
   * (read or given) is it — undefined (the file gone) only then.
   */
  private _showsText(absolute: string, text: string | undefined): boolean {
    const document = (vscode.workspace.textDocuments ?? []).find((candidate) => candidate.uri.scheme === "file" && candidate.uri.fsPath === absolute);
    return document ? document.getText() === text : true;
  }

  /**
   * `text` is the file's actual text now: its open document shows it; with none open, the file's
   * text on disk (`onDisk`, read after the resolve's other waits) is it. What is resolved of another
   * text (a snapshot taken earlier, a reading made before the file changed) is never recorded.
   */
  private _isActualText(absolute: string, text: string, onDisk: string | undefined): boolean {
    const document = (vscode.workspace.textDocuments ?? []).find((candidate) => candidate.uri.scheme === "file" && candidate.uri.fsPath === absolute);
    return document ? document.getText() === text : onDisk !== undefined && sameLines(onDisk, text);
  }

  /**
   * What was resolved of `current` (read after the stamp, or a snapshot) is the file's state still:
   * its tracker state is the stamp's and its document not changed since (the same document, the
   * same version) and showing `current`'s lines (sameLines: the file as saved, its line separators
   * made one by the editor, is the same text) — a document kept loaded after its tab closed, then
   * shown again and edited, may be the stamp's while its text is not the one resolved; without a
   * document then, none is open now or it shows `current`. Any difference is stale — never
   * "current" because the text resolved is another one.
   */
  private _stillCurrent(manager: ChangelistStore, viewPath: string, stamp: TrackerStamp, current: string | undefined): boolean {
    if (trackerState(manager, viewPath) !== stamp.state) return false;
    const document = (vscode.workspace.textDocuments ?? []).find((candidate) => candidate.uri.scheme === "file" && candidate.uri.fsPath === stamp.absolute);
    if (stamp.document) return document === stamp.document && document.version === stamp.version && sameLines(document.getText(), current);
    return this._showsText(stamp.absolute, current);
  }

  private async _resolveFileOnce(manager: ChangelistStore, viewPath: string, text: ResolveText | undefined, commits: Map<string, Promise<string>> | undefined, guard: FreezeSnapshot | undefined, record: boolean, stamp: TrackerStamp): Promise<ResolvedFile | undefined | typeof STALE> {
    const { service, relative } = this._viewFile(viewPath);
    const live = text === undefined || typeof text === "function";
    const initial = typeof text === "object" ? text.initial : undefined;
    // The live text is read by this attempt (after its stamp), never kept from an earlier one.
    const current = typeof text === "string" ? text : typeof text === "function" ? await text() : initial ?? await this._currentText(relative, service.workspaceRoot);
    if (current === undefined) {
      if (guard && !unchangedSince(guard)) throw new FrozenWhileReadingError();
      if (!this._stillCurrent(manager, viewPath, stamp, current)) return STALE;
      // (only the live text can be gone: a snapshot is a text)
      if (record && live) manager.setRangeAssignments(viewPath, []);
      return undefined;
    }
    // HEAD's version (and earlier ones) decoded with the file's encoding, as the file's text is.
    const encoding = await fileEncoding(vscode.Uri.file(path.join(service.workspaceRoot, relative)));
    const decoder: BlobDecoder = (bytes, what) => versionText(bytes, encoding, what);
    const head = await this._headVersionOf(service, relative, commits, encoding, decoder);
    // A HEAD change since the state was recorded is taken as IntelliJ's tracker takes a new base
    // revision (setBaseRevisionContent: the ranges it went through decide what is there now).
    const { records: saved, regions } = await migrateTrackerStateFromGit(service, manager.rangeAssignments(viewPath), head, decoder);
    const owner = manager.ownerOf(viewPath);
    const ranges = fileRanges(head.text, current);
    const lists = manager.getAll();
    const state = resolveRangeState(ranges, owner, saved, {
      knownLists: new Set(lists.map((list) => list.id)),
      active: lists.find((list) => list.isDefault)?.id ?? owner,
      base: head.base,
      regions,
    });
    // With no document open, the file's text on disk now (the last wait): what is recorded must be
    // made of it — a snapshot (a closed tab's text, the file as a commit saved it) or a reading made
    // before HEAD's version was read may be another text by now.
    const document = (vscode.workspace.textDocuments ?? []).find((candidate) => candidate.uri.scheme === "file" && candidate.uri.fsPath === stamp.absolute);
    const onDisk = record && initial === undefined && !document ? await this._currentText(relative, service.workspaceRoot).catch(() => undefined) : undefined;
    if (guard && !unchangedSince(guard)) throw new FrozenWhileReadingError();
    // I3: after the last wait — the tracker state (and, for the live text, the document) are the
    // ones this was made of. A snapshot is the caller's text whatever is typed since (a commit is
    // not interrupted by typing): only the tracker state it was resolved against must be so still.
    if (live ? !this._stillCurrent(manager, viewPath, stamp, current) : !this._trackerUnchanged(manager, viewPath, stamp)) return STALE;
    // Recorded only as the tracker's state of the file's actual text (_isActualText: the text the
    // document shows, else the file's text on disk now): a snapshot or a reading of another text
    // (the file as saved while the editor has unsaved changes, a closed tab's text the file no
    // longer has) is used, never recorded — except an editor's initial text while the file has no
    // state yet (what was typed since is then a new change).
    const recording = record && (initial !== undefined
      ? this._showsText(stamp.absolute, current) || manager.rangeAssignments(viewPath).length === 0
      : this._isActualText(stamp.absolute, current, onDisk));
    if (recording) {
      if (state.owner !== owner) manager.moveFile(viewPath, state.owner);
      manager.setRangeAssignments(viewPath, state.records);
      if (state.damaged) this._notifyRangesDamaged(viewPath, path.join(service.workspaceRoot, relative));
    }
    // After a record of its own, the file's state is the recorded one: what a caller checks later.
    const recorded = recording ? this._trackerStamp(manager, viewPath) : stamp;
    return {
      ...state, head, ranges, text: current, service, relative, decoder,
      stillCurrent: () => this._stillCurrent(manager, viewPath, recorded, current),
      stateBefore: stamp.state, stateAfter: recorded.state,
    };
  }

  /**
   * HEAD's version of a file (readHeadVersion), read once per HEAD commit: the commit is read once
   * per refresh (`commits`, by repository), the file's blob only when that commit is new.
   */
  private async _headVersionOf(
    service: GitService,
    relative: string,
    commits = new Map<string, Promise<string>>(),
    encoding?: string,
    decoder?: BlobDecoder,
  ): Promise<HeadVersion> {
    const root = service.workspaceRoot;
    let commitRead = commits.get(root);
    if (!commitRead) {
      // No HEAD yet (an unborn branch): `--verify --quiet` exits 1 quietly. Other failures are passed on.
      commitRead = service.git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])
        .then((output) => output.trim(), (error) => (gitFoundNothing(error) ? "" : Promise.reject(error)));
      commits.set(root, commitRead);
    }
    const commit = await commitRead;
    if (!/^[0-9a-f]{7,}$/.test(commit)) return { base: NO_HEAD_BASE, text: "" };
    let cache = this._headVersions.get(root);
    if (!cache || cache.commit !== commit) {
      cache = { commit, files: new Map() };
      this._headVersions.set(root, cache);
    }
    // Per encoding too: the file reopened with another encoding decodes HEAD's version again.
    const key = `${relative}\0${encoding ?? ""}`;
    let version = cache.files.get(key);
    if (!version) {
      const reading = readHeadVersion(service, relative, commit, decoder);
      version = reading;
      cache.files.set(key, reading);
      // A failed read is not kept: the next resolve reads again.
      reading.catch(() => {
        if (cache!.files.get(key) === reading) cache!.files.delete(key);
      });
    }
    return version;
  }

  /**
   * The lines of the `selected` changelists of a file with lines in several (PartialChangesUtil
   * .processPartialChanges: the operation gets the ChangeListChanges of those changelists).
   * Undefined when it takes the whole file: no tracker state, or every changelist of the file's
   * ranges is selected (RollbackWorker.revertPartialChanges: selectedIds.containsAll(affected)).
   * Resolved with the file's live text (the open document's: what the tracker's ranges are made of —
   * a move acts on them; or as `live` reads it), read again by every attempt of the resolve. `record` false:
   * resolved with the file as saved, not recorded (a patch or a shelf of the saved file — the
   * document may have other ranges, the tracker keeps them). `guard`: see _resolveFile.
   */
  private async _changelistPart(
    viewPath: string,
    selected: readonly string[] | undefined,
    options: { record?: boolean; guard?: FreezeSnapshot; live?: () => Promise<string | undefined> } = {},
  ): Promise<ChangelistPart | undefined> {
    if (!selected || selected.length === 0 || CommitPanelProvider.stagingAreaEnabled()) return undefined;
    const manager = this._getChangelistManager();
    if (manager.rangeAssignments(viewPath).length === 0) return undefined;
    const { service, relative } = this._viewFile(viewPath);
    const absolute = path.join(service.workspaceRoot, relative);
    const bytes = await readSavedBytes(absolute);
    if (bytes === undefined) return undefined;
    const saved = await versionText(bytes, await fileEncoding(vscode.Uri.file(absolute)), relative);
    const resolved = options.record === false
      ? await this._resolveFile(manager, viewPath, saved.text, undefined, options.guard, false)
      : await this._resolveFile(manager, viewPath, options.live, undefined, options.guard);
    if (!resolved || resolved.lists.every((list) => selected.includes(list))) return undefined;
    const picked = resolved.ranges.filter((_, index) => selected.includes(resolved.lists[index]));
    return { service, relative, absolute, bytes, saved, resolved, picked, selected };
  }

  /** HEAD with the ranges of the part's changelists, as bytes (partialCommitBytes): what a patch or a shelf takes of the file. */
  private async _changelistContent(part: ChangelistPart, action: "shelve" | "create a patch of"): Promise<FaithfulBytes | undefined> {
    const included = new Set(part.selected);
    const { head, text, ranges, lists } = part.resolved;
    const content = partialCommitContentOf(head.text, text, ranges, lists, included);
    if (content === null || content === undefined) return undefined;
    return partialCommitBytes(part.relative, head, part.saved, content, ranges.filter((_, index) => included.has(lists[index])), action);
  }

  /**
   * RollbackWorker.revertPartialChanges → PartialLocalLineStatusTracker.rollbackChanges(changelists):
   * only the ranges of the selected changelists get HEAD's lines back, the other changelists' lines
   * stay. In the file, byte for byte (encodeEditedLines, writeWorktreeFile: its encoding, its line
   * separators — mixed ones too — and its end stay), which an unmodified document follows; in the
   * document when it has unsaved changes (they are the local version; IntelliJ edits the Document),
   * left unsaved. One of the file's writes, under its repository's lock. False when the whole file
   * is to be rolled back instead. `expected`: the bytes the file must still have (a Shelve rolls
   * back what it captured).
   */
  private async _rollbackChangelistPart(viewPath: string, selected: readonly string[] | undefined, expected?: Buffer): Promise<boolean> {
    if (!selected || selected.length === 0 || CommitPanelProvider.stagingAreaEnabled()) return false;
    const { service, relative } = this._viewFile(viewPath);
    return writeFile(service.workspaceRoot, relative, "Rollback", async () => {
      const absolute = path.join(service.workspaceRoot, relative);
      const dirtyDocument = () => (vscode.workspace.textDocuments ?? []).find((candidate) => candidate.uri.scheme === "file" && candidate.uri.fsPath === absolute && candidate.isDirty);
      for (let attempt = 1; ; attempt++) {
        const document = dirtyDocument();
        const before = document?.getText();
        // The text this attempt edits: its unsaved document's, else the file as saved — read again
        // by each attempt of the resolve (a document modified meanwhile: this attempt starts again).
        const part = await this._changelistPart(viewPath, selected, {
          live: async () => {
            if (document) return document.getText();
            // Modified since this attempt began: the document's text is the live one now (this
            // attempt then starts again with that document, `changed` below).
            const modified = dirtyDocument();
            if (modified) return modified.getText();
            const bytes = await readSavedBytes(absolute);
            return bytes === undefined ? undefined : (await versionText(bytes, await fileEncoding(vscode.Uri.file(absolute)), relative)).text;
          },
        });
        // I3: the edit's offsets are those of the text read before the waits (the file, HEAD, their
        // encoding): typed in the editor meanwhile (or the document modified), it is worked out again.
        const changed = () => dirtyDocument() !== document || (document !== undefined && document.getText() !== before);
        const again = () => {
          if (attempt < 3) return true;
          throw new Error(`${relative} changed meanwhile: nothing of it was rolled back`);
        };
        // Resolved with a document modified since this attempt began (its text, not the file's):
        // started again with that document.
        if (changed() && again()) continue;
        if (!part) return false;
        if (part.picked.length === 0) return true;
        if (expected && !part.bytes.equals(expected)) throw new Error(`${relative} changed meanwhile: nothing of it was rolled back`);
        const { head, text } = part.resolved;
        const refuse = (reason: string) => new LosslessContentError(`Nothing of ${relative} was rolled back: ${reason}`);
        // HEAD's lines come back as the file's encoding has them: only from a version that decodes without loss.
        if (head.problem || (head.base !== NO_HEAD_BASE && !head.decoded)) throw refuse(head.problem ?? "HEAD's version could not be read as bytes");
        if (hasLoneCarriageReturn(head.text) || hasLoneCarriageReturn(text)) throw refuse("it has a carriage return that does not end a line the same way everywhere");
        // Bottom-up: each edit's offsets are those of the text before every edit.
        const modifications = [...part.picked].sort((a, b) => b.line1 - a.line1).map((range) => rollbackModification(text, head.text, range))
          .filter((modification): modification is NonNullable<typeof modification> => !!modification);
        if (document) {
          if (changed() && again()) continue;
          // Unsaved changes: the document is edited and stays unsaved, as the editor left it.
          const edit = new vscode.WorkspaceEdit();
          for (const modification of modifications) {
            edit.replace(document.uri, new vscode.Range(document.positionAt(modification.start), document.positionAt(modification.end)), modification.newText);
          }
          if (!(await applyWorktreeEdit(service.workspaceRoot, edit))) throw new Error(`${relative} could not be edited`);
          return true;
        }
        if (!part.saved.decoded) throw refuse(part.saved.problem ?? "it could not be read as bytes");
        const result = modifications.reduce((current, modification) => current.slice(0, modification.start) + modification.newText + current.slice(modification.end), text);
        // The rolled-back ranges get HEAD's bytes; every other byte of the file stays.
        const edits = part.picked.map((range) => ({ vcsLine1: range.line1, vcsLine2: range.line2, line1: range.vcsLine1, line2: range.vcsLine2 }));
        const bytes = await encodeEditedLines(part.saved.decoded, result, edits, relative, head.decoded);
        // A document modified meanwhile is the local version now: the file is not written under it.
        if (changed() && again()) continue;
        await service.writeWorktreeFile(relative, bytes, part.bytes);
        return true;
      }
    });
  }

  /**
   * IdeaTextPatchBuilder (PartialChangesUtil.processPartialChanges): of each file with lines in
   * several changelists, only the selected changelists' lines go into the patch (`contents`,
   * GitService.partialPatch); the other files whole (`whole`, createLocalPatch).
   */
  private async _patchParts(filePaths: string[], changelists: Record<string, string[]> | undefined): Promise<{ whole: string[]; contents: Record<string, FaithfulBytes> }> {
    const whole: string[] = [];
    const contents = pathRecord<FaithfulBytes>();
    for (const filePath of filePaths) {
      // The patch is of the file as saved: its ranges are not recorded over the document's.
      const selected = ownEntry(changelists, filePath);
      const part = selected ? await this._changelistPart(filePath, selected, { record: false }) : undefined;
      if (!part) {
        whole.push(filePath);
        continue;
      }
      const content = await this._changelistContent(part, "create a patch of");
      if (content) contents[part.relative] = content;
    }
    return { whole, contents };
  }

  /**
   * ShelveChangesManager with partial changes: of each file with lines in several changelists, the
   * selected changelists' lines are shelved (their patch) and then rolled back alone. The file's
   * document is saved first (IntelliJ shelves what the documents have).
   */
  private async _shelfParts(filePaths: string[], changelists: Record<string, string[]> | undefined): Promise<Record<string, PartialShelf>> {
    const parts = pathRecord<PartialShelf>();
    for (const filePath of filePaths) {
      const selected = ownEntry(changelists, filePath);
      if (!selected) continue;
      const { service, relative } = this._viewFile(filePath);
      const absolute = path.join(service.workspaceRoot, relative);
      const document = (vscode.workspace.textDocuments ?? []).find((candidate) => candidate.uri.scheme === "file" && candidate.uri.fsPath === absolute);
      if (document?.isDirty && !(await saveWorktreeDocument(service.workspaceRoot, document))) throw new Error(`${relative} could not be saved`);
      const part = await this._changelistPart(filePath, selected, { record: false });
      if (!part) continue;
      const content = await this._changelistContent(part, "shelve");
      const patch = content ? await service.partialPatch({ [relative]: content }) : Buffer.alloc(0);
      parts[filePath] = { patch, rollback: async () => { await this._rollbackChangelistPart(filePath, selected, part.bytes); } };
    }
    return parts;
  }

  /**
   * LineStatusTrackerManager.notifyInactiveRangesDamaged / InactiveRangesDamagedNotification
   * (lst.inactive.ranges.damaged.notification): not for the file of the current editor.
   */
  private _notifyRangesDamaged(viewPath: string, absolute: string): void {
    if (vscode.window.activeTextEditor?.document.uri.fsPath === absolute) return;
    const view = "View Changes…";
    void Promise.resolve(vscode.window.showInformationMessage("Part of the changes were moved to active changelist", view)).then(async (choice) => {
      if (choice !== view) return;
      await vscode.commands.executeCommand("intellijGit.commitPanel.focus");
      this._postMessage({ type: "select-file-in-tree", path: viewPath });
    }, () => undefined);
  }

  /**
   * The view paths of the files open in editors — text editors and diff editors, in any tab group
   * (LineStatusTrackerManager tracks the documents of the editors: editorCreated / editorReleased).
   * Tabs, not textDocuments: VS Code keeps a document loaded for a while after its editor closed.
   */
  private _openViewPaths(): Set<string> {
    const base = this._changelistProject()?.base ?? this._gitService.workspaceRoot;
    const paths = new Set<string>();
    for (const uri of editorTabUris(vscode.window.tabGroups?.all ?? [])) {
      const viewPath = this._viewPathOf(base, uri);
      if (viewPath) paths.add(viewPath);
    }
    return paths;
  }

  /** The view path of a file below `base`, if it is one. */
  private _viewPathOf(base: string, uri: vscode.Uri): string | undefined {
    if (uri.scheme !== "file") return undefined;
    const relative = path.relative(base, uri.fsPath);
    return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative.split(path.sep).join("/") : undefined;
  }

  /**
   * PartialLocalLineStatusTracker: the files with ranges in other changelists show in those
   * too; a file whose ranges all went to one changelist moves there. The files resolved: those
   * with a tracker state, and the changed files open in an editor (a tracker per open document,
   * LineStatusTrackerManager; one is also installed when a file of another changelist is edited).
   */
  private async _updatePartialChangelists(manager: ChangelistStore, only?: ReadonlySet<string>, guard?: FreezeSnapshot): Promise<void> {
    // Frozen (DocumentTracker.freeze): no tracker state is set up, changed or released.
    if (guard && !unchangedSince(guard)) return;
    const files = new Set(manager.filesWithRanges());
    const known = manager.getAll();
    const listed = new Set(known.flatMap((list) => list.files));
    const open = this._openViewPaths();
    for (const viewPath of open) if (listed.has(viewPath)) files.add(viewPath);
    // States left by an earlier session: LineStatusTrackerManager keeps (and restores) the state of
    // partially changed files only; a closed file without one has no tracker when the IDE starts.
    const sessionKey = this._lockRoots().join("\0");
    if (!this._restoredStatesChecked.has(sessionKey)) {
      this._restoredStatesChecked.add(sessionKey);
      for (const filePath of manager.filesWithRanges()) {
        if (!open.has(filePath) && !hasPartialState(manager.rangeAssignments(filePath))) {
          manager.setRangeAssignments(filePath, []);
          files.delete(filePath);
        }
      }
    }
    const commits = new Map<string, Promise<string>>();
    for (const filePath of files) {
      if (only && !only.has(filePath)) continue;
      // A file no editor shows keeps its tracker only while it has a partial state
      // (LineStatusTrackerManager.checkIfTrackerCanBeReleased): resolved (and recorded) with its
      // text first — a change made just before its editor closed counts — then released when in
      // one changelist (_releaseIfNotPartial decides with a resolve of its own, recording nothing).
      if (guard && !unchangedSince(guard)) break;
      await this._resolveSafely(manager, filePath, undefined, commits, guard);
      if (!open.has(filePath)) await this._releaseIfNotPartial(manager, filePath, undefined, commits, guard);
    }
    this._updatePartialMembership(manager);
  }

  /** _resolveFile; a file that cannot be resolved now (Git or the file system failed, a freeze) keeps its state. */
  private async _resolveSafely(manager: ChangelistStore, viewPath: string, text?: ResolveText, commits?: Map<string, Promise<string>>, guard?: FreezeSnapshot, record = true) {
    try {
      return await this._resolveFile(manager, viewPath, text, commits, guard, record);
    } catch (error) {
      // Changed while resolving: the newer state stays (the change that made it refreshes again).
      if (!(error instanceof FrozenWhileReadingError) && !(error instanceof ChangedWhileResolvingError)) console.warn(`[IntelliJ Git] ${viewPath}: the partial changelists are left as they were:`, error);
      return undefined;
    }
  }

  /**
   * LineStatusTrackerManager.editorReleased → checkIfTrackerCanBeReleased: the file's ranges are
   * resolved with its text (`snapshot`: the text it had when its editor closed, and its tracker
   * state then; else its live text), and its tracker state is dropped when they are all in one
   * changelist (hasPartialState) — and no editor shows the file (checkIfTrackerCanBeReleased: a
   * file with an editor keeps its tracker). The resolve only decides: it records nothing (a closed
   * tab's text may not be the file's any more — opened again, edited, saved and closed meanwhile);
   * the only write is the release, after every check.
   */
  private async _releaseIfNotPartial(manager: ChangelistStore, viewPath: string, snapshot?: { text: string; state: string }, commits?: Map<string, Promise<string>>, guard?: FreezeSnapshot): Promise<void> {
    if (manager.rangeAssignments(viewPath).length === 0) return;
    // Another state than the closed tab's text goes with (its lines moved since): nothing to decide on.
    if (snapshot && trackerState(manager, viewPath) !== snapshot.state) return;
    // The state the release is decided on: the one the closed editor's text goes with, else the one now.
    const state = snapshot?.state ?? trackerState(manager, viewPath);
    const resolved = await this._resolveSafely(manager, viewPath, snapshot?.text, commits, guard, false);
    if (!resolved || resolved.partialLists.length > 0 || (guard && !unchangedSince(guard))) return;
    // I3: after the last wait — released only while no editor shows the file (opened again
    // meanwhile: its tracker is the editor's) and its tracker state is the one the text resolved
    // goes with, unchanged since (a move of its lines — of a text typed since the tab closed — is
    // never dropped by a release worked out from the closed tab's text). The live text: also its
    // document still showing what was resolved (stillCurrent).
    if (this._openViewPaths().has(viewPath) || resolved.stateBefore !== state || trackerState(manager, viewPath) !== resolved.stateAfter) return;
    if (!snapshot && !resolved.stillCurrent()) return;
    manager.setRangeAssignments(viewPath, []);
  }

  /** The changelists showing files of other changelists, from every file's recorded ranges. */
  private _updatePartialMembership(manager: ChangelistStore): void {
    const known = manager.getAll();
    const ids = new Set(known.map((list) => list.id));
    const membership = new Map<string, string[]>();
    for (const filePath of manager.filesWithRanges()) {
      const owner = manager.ownerOf(filePath);
      const lists = new Set(manager.rangeAssignments(filePath).map((range) => range.list).filter((list) => list !== FILE_OWNER && list !== owner && ids.has(list)));
      for (const list of lists) membership.set(list, [...(membership.get(list) ?? []), filePath]);
    }
    manager.setPartialMembership(membership);
  }

  /**
   * The changelists of the open files follow their editors: a change of a document resolves the
   * changed files again shortly after (IntelliJ's tracker decides at every edit, this at most
   * every 300 ms of typing), so that edits are taken one by one as far as possible.
   */
  watchDocuments(): vscode.Disposable {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changed = new Set<string>();
    const schedule = (paths: Iterable<string>) => {
      for (const viewPath of paths) changed.add(viewPath);
      if (changed.size === 0) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        const paths = [...changed];
        changed.clear();
        void this.refreshPartialChangelists(paths).catch(() => undefined);
      }, 300);
    };
    const listener = vscode.workspace.onDidChangeTextDocument?.((event) => {
      if (event.contentChanges.length === 0 || CommitPanelProvider.stagingAreaEnabled()) return;
      // Only the changed file, and only a file of the view that is tracked here (in a changelist).
      const viewPath = this._trackedViewPath(event.document.uri);
      if (viewPath) schedule([viewPath]);
    });
    // editorCreated / editorReleased: the text a file has when its editor opens or closes is taken
    // at once, and the tracker set up or checked with it in the view's turn.
    const tabs = vscode.window.tabGroups?.onDidChangeTabs?.((event) => {
      if (CommitPanelProvider.stagingAreaEnabled()) return;
      // Before the texts are read: a text read while an operation freezes the repository sets up
      // or releases nothing (the freeze's end updates every tracked file).
      const guard = freezeSnapshot(this._lockRoots());
      const opened = this._tabFiles(event.opened).filter(({ viewPath }) => this._getChangelistManager().rangeAssignments(viewPath).length === 0);
      const closed = this._tabFiles(event.closed);
      if (opened.length > 0 || closed.length > 0) void this._onEditorTabs(opened, closed, guard).catch(() => undefined);
    });
    return { dispose: () => { clearTimeout(timer); listener?.dispose(); tabs?.dispose(); } } as vscode.Disposable;
  }

  /**
   * The tracked files of tabs, with their text now: the loaded document's, else the file's bytes
   * (decoded as VS Code decodes them when their turn comes, _tabText).
   */
  private _tabFiles(tabs: readonly vscode.Tab[]): TabFile[] {
    const files: TabFile[] = [];
    for (const uri of editorTabUris([{ tabs }])) {
      const viewPath = this._trackedViewPath(uri);
      if (!viewPath || files.some((file) => file.viewPath === viewPath)) continue;
      const document = (vscode.workspace.textDocuments ?? []).find((candidate) => candidate.uri.toString() === uri.toString());
      const text = document?.getText();
      let bytes: Buffer | undefined;
      if (text === undefined) {
        try {
          bytes = fs.readFileSync(uri.fsPath);
        } catch {
          // read when its turn comes
        }
      }
      files.push({ viewPath, state: trackerState(this._getChangelistManager(), viewPath), text, bytes, fsPath: uri.fsPath });
    }
    return files;
  }

  private async _tabText(file: TabFile): Promise<string | undefined> {
    if (file.text !== undefined || !file.bytes) return file.text;
    return (await versionText(file.bytes, await fileEncoding(vscode.Uri.file(file.fsPath)), file.viewPath)).text;
  }

  /**
   * Editors opened and closed: an opened file of a changelist without a tracker state gets one, with
   * the text it was opened with — every range in the file's changelist (PartialLocalLineStatusTracker
   * initialChangeListId), so what is typed next is a new change; a closed file is resolved with the
   * text it had when its editor closed, and released when not partial.
   */
  private _onEditorTabs(opened: TabFile[], closed: TabFile[], guard: FreezeSnapshot): Promise<void> {
    return this._runWithResolvedGitService(() => this._enqueueGitOp(async () => {
      if (!unchangedSince(guard)) return;
      this._ensureManagersForCurrentRoot();
      const manager = this._getChangelistManager();
      const open = this._openViewPaths();
      const commits = new Map<string, Promise<string>>();
      for (const file of opened) {
        if (manager.rangeAssignments(file.viewPath).length === 0) {
          const opened = await this._tabText(file).catch(() => undefined);
          await this._resolveSafely(manager, file.viewPath, opened === undefined ? undefined : { initial: opened }, commits, guard);
        }
      }
      for (const file of closed) {
        if (!open.has(file.viewPath)) {
          const text = await this._tabText(file).catch(() => undefined);
          await this._releaseIfNotPartial(manager, file.viewPath, text === undefined ? undefined : { text, state: file.state ?? trackerState(manager, file.viewPath) }, commits, guard);
        }
      }
      this._updatePartialMembership(manager);
      this._postMessage({ type: "changelists-loaded", changelists: manager.getAll() });
    }));
  }

  /** The view path of a file the partial changelists follow: listed in a changelist, or with a tracker state. */
  private _trackedViewPath(uri: vscode.Uri): string | undefined {
    const base = this._changelistProject()?.base ?? this._gitService.workspaceRoot;
    const viewPath = this._viewPathOf(base, uri);
    if (!viewPath) return undefined;
    const manager = this._getChangelistManager();
    if (manager.rangeAssignments(viewPath).length > 0 || manager.getAll().some((list) => list.files.includes(viewPath))) return viewPath;
    return undefined;
  }

  /**
   * The partial changelists of the tracked files (or of `paths` only), resolved again and shown.
   * Requests made while one waits in the view's queue join it: however many come while an
   * operation holds the repository, one refresh runs after it.
   */
  refreshPartialChangelists(paths?: Iterable<string>): Promise<void> {
    if (CommitPanelProvider.stagingAreaEnabled()) return Promise.resolve();
    const root = this._gitService.workspaceRoot;
    const waiting = this._partialRefresh;
    if (waiting && waiting.root === root) {
      if (!paths) waiting.paths = undefined;
      else if (waiting.paths) for (const viewPath of paths) waiting.paths.add(viewPath);
      return waiting.promise;
    }
    const request: { root: string; paths?: Set<string>; promise: Promise<void> } = { root, paths: paths ? new Set(paths) : undefined, promise: Promise.resolve() };
    this._partialRefresh = request;
    request.promise = this._runWithResolvedGitService(() => this._enqueueGitOp(async () => {
      // Started: what is asked from now on is a new refresh.
      if (this._partialRefresh === request) this._partialRefresh = undefined;
      // Frozen: the documents' texts are the operation's (a file stashed by an Update and
      // reloaded): nothing changes now, the freeze's end updates every tracked file.
      const guard = freezeSnapshot(this._lockRoots());
      if (!unchangedSince(guard)) return;
      this._ensureManagersForCurrentRoot();
      const manager = this._getChangelistManager();
      await this._updatePartialChangelists(manager, request.paths, guard);
      if (!unchangedSince(guard)) return;
      this._postMessage({ type: "changelists-loaded", changelists: manager.getAll() });
    }));
    return request.promise;
  }

  /**
   * MoveChangesLineStatusAction (Vcs.MoveChangedLinesToChangelist, ⇧⌘M / Alt+Shift+M): the
   * changed ranges of the selected lines go to a changelist chosen in ChangeListChooser.
   * Only with changelists (PartialLocalLineStatusTracker): nothing in staging-area mode.
   */
  async moveLinesToAnotherChangelist(editor: vscode.TextEditor | undefined, selected: ReadonlySet<number>): Promise<void> {
    if (!editor || CommitPanelProvider.stagingAreaEnabled() || editor.document.uri.scheme !== "file") return;
    // With several roots the view knows the file by its path below the project directory.
    const base = this._changelistProject()?.base ?? this._gitService.workspaceRoot;
    const viewPath = path.relative(base, editor.document.uri.fsPath).split(path.sep).join("/");
    if (!viewPath || viewPath.startsWith("..")) return;
    if (this._isFrozenWithNotification()) return;
    const guard = freezeSnapshot(this._lockRoots());
    const manager = this._getChangelistManager();
    // The changelists the view shows: the file resolved with the editor's text (its document's, the
    // live text: read again when the resolve is worked out again).
    const resolved = await this._resolveFile(manager, viewPath, undefined, undefined, guard).catch((error) => {
      if (error instanceof FrozenWhileReadingError) {
        this._isFrozenWithNotification();
        return undefined;
      }
      if (error instanceof ChangedWhileResolvingError) {
        void vscode.window.showWarningMessage("Nothing was moved: the changed lines were changed meanwhile.");
        return undefined;
      }
      throw error;
    });
    if (!resolved) return;
    const { ranges, lists, head } = resolved;
    const picked = ranges.filter((range) => isSelectedByLine(selected, range.line1, range.line2));
    if (picked.length === 0) return;
    const affected = [...new Set(picked.map((range) => lists[ranges.indexOf(range)]))];
    await vscode.commands.executeCommand("intellijGit.commitPanel.focus");
    this._postMessage({
      type: "show-move-lines-dialog",
      filePath: viewPath,
      // The ranges of this HEAD version: HEAD may change before the dialog's OK.
      ranges: picked.map(({ vcs, current, vcsLine1, occurrence }) => ({ vcs, current, vcsLine1, occurrence, base: head.base })),
      affected,
      sameFile: [...new Set(lists)],
    });
  }

  /**
   * CheckinFiles ("Commit File…", changelists mode only: with the staging area IntelliJ's Git
   * menu has no such item, ij/c12-ij-commitfile-menu.png): the Commit view with only these files included.
   */
  async commitFiles(uris: vscode.Uri[]): Promise<void> {
    if (CommitPanelProvider.stagingAreaEnabled()) return;
    const project = this._multiRootProject();
    const base = project?.base ?? this._gitService.workspaceRoot;
    const paths = uris.map((uri) => toPosix(path.relative(base, uri.fsPath))).filter((relative) => relative && !relative.startsWith(".."));
    if (paths.length === 0) return;
    await vscode.commands.executeCommand("intellijGit.commitPanel.focus");
    for (let waited = 0; !(this._view && this._webviewReady) && waited < 5000; waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    this._postMessage({ type: "include-only-in-commit", paths });
  }

  /** GitVcsApplicationSettings.isStagingAreaEnabled (settings.enable.staging.area). */
  static stagingAreaEnabled(): boolean {
    return vscode.workspace.getConfiguration("intellijGit").get<boolean>("enableStagingArea", true);
  }

  /** Git.Stage.Enable / Git.Stage.Disable changed the setting. */
  updateLocalChangesMode(): void {
    this._postMessage({ type: "local-changes-mode", changelists: !CommitPanelProvider.stagingAreaEnabled() });
  }

  /**
   * VcsApplicationSettings.SHOW_EDITOR_PREVIEW_ON_DOUBLE_CLICK, VcsConfiguration.LOCAL_CHANGES_DETAILS_PREVIEW_SHOWN,
   * GitVcsApplicationSettings.SPLIT_DIFF_PREVIEW_IN_STASHES_ENABLED and the commit message inspections.
   */
  updateViewSettings(): void {
    const config = vscode.workspace.getConfiguration("intellijGit");
    this._postMessage({
      type: "commit-view-settings",
      showDiffOnDoubleClick: config.get<boolean>("commit.showDiffOnDoubleClick", true),
      previewDiff: config.get<boolean>("commit.previewDiff", true),
      stashPreviewDiff: config.get<boolean>("stash.previewDiff", true),
      messageInspections: {
        subjectBodySeparation: config.get<boolean>("commitMessage.blankLineBetweenSubjectAndBody", false),
        bodyLimit: config.get<boolean>("commitMessage.limitBodyLine", false),
        bodyRightMargin: config.get<number>("commitMessage.bodyRightMargin", 72),
      },
    });
  }

  /**
   * GitStashProvider: the stashes of every root of the project, each tagged
   * with its root, which the Stash tab groups them by.
   */
  private async _stashEntries(): Promise<Array<Awaited<ReturnType<GitService["stashList"]>>[number] & { root?: string }>> {
    const project = this._multiRootProject();
    if (!project || !project.roots.includes(this._gitService.workspaceRoot)) return this._gitService.stashList();
    const lists = await Promise.all(project.roots.map(async (root) =>
      (await project.service(root).stashList().catch(() => [])).map((entry) => ({ ...entry, root: this._rootPrefix(project, root) }))));
    return lists.flat();
  }

  /** Unversioned files among `filePaths` (CreatePatchFromChangesAction adds them as new files). */
  private async _untrackedAmong(filePaths: string[]): Promise<string[]> {
    if (filePaths.length === 0) return [];
    const status = await this._gitService.getStatus();
    const untracked = new Set(status.unstaged.filter((file) => file.status === "untracked").map((file) => file.path));
    return filePaths.filter((filePath) => untracked.has(filePath));
  }

  /** The patch of an open Apply Patch dialog: its file's bytes, or the clipboard's text as UTF-8. */
  private _pendingPatch?: {
    content: Buffer;
    path?: string;
    title: string;
    service: GitService;
    /** The patch as read, and each original path's changed directory (Change Directory Paths). */
    original?: Buffer;
    paths?: Map<string, { strip: number; base: string }>;
  };

  private async _postWhenReady(message: ExtensionToWebviewMessage): Promise<boolean> {
    await vscode.commands.executeCommand("intellijGit.commitPanel.focus");
    for (let waited = 0; !(this._view && this._webviewReady) && waited < 5000; waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (!this._view || !this._webviewReady) return false;
    await this._view.webview.postMessage(message);
    return true;
  }

  /**
   * ApplyPatchAction / ApplyPatchFromClipboardAction: the Apply Patch dialog
   * (ApplyPatchDifferentiatedDialog) for a patch file or the clipboard text.
   */
  async showApplyPatchDialog(content: PatchContent, patchPath?: string): Promise<void> {
    // The repository selected now, not the workspace proxy: the dialog applies
    // to it even when another repository becomes active while it is open.
    const service = resolveFixedGitService(this._gitService);
    // VcsBundle patch.apply.dialog.title.
    this._pendingPatch = { content: patchBytes(content), path: patchPath, title: "Apply Patch", service };
    await this._postWhenReady(this._applyPatchDialogMessage());
  }

  private _applyPatchDialogMessage(error?: string): ExtensionToWebviewMessage {
    const pending = this._pendingPatch!;
    return {
      type: "apply-patch-dialog",
      title: pending.title,
      patchPath: pending.path,
      files: describePatchFiles(pending.service.workspaceRoot, pending.content).map((file) => {
        const original = [...(pending.paths ?? [])].find(([key, value]) => strippedPath(key, value.strip, value.base) === file.path);
        if (!original) return file;
        const [, { strip, base }] = original;
        // patch.apply.stripped.description
        return { ...file, description: base ? `→ ${base}` : strip > 0 ? `stripped ${strip}` : undefined };
      }),
      error,
    };
  }

  /** ApplyPatchDifferentiatedDialog: MapDirectory, StripUp, ZeroStrip, StripDown, ResetStrip of the selected files. */
  private async _changePatchPaths(paths: string[], action: "map" | "up" | "zero" | "down" | "reset"): Promise<void> {
    const pending = this._pendingPatch;
    if (!pending) return;
    pending.original ??= pending.content;
    pending.paths ??= new Map();
    const root = pending.service.workspaceRoot;
    let base: string | undefined;
    if (action === "map") {
      // patch.apply.select.base.directory.title
      const folder = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, defaultUri: vscode.Uri.file(root), title: "Select Base Directory for a Path" });
      if (!folder?.length) return;
      base = toPosix(path.relative(root, folder[0].fsPath));
      if (base.startsWith("..")) return;
    }
    const originals = readPatchFiles(pending.original);
    for (const shown of paths) {
      const entry = originals.flatMap((file) => [file.path, ...(file.oldPath ? [file.oldPath] : [])])
        .find((original) => {
          const state = pending.paths!.get(original) ?? { strip: 0, base: "" };
          return strippedPath(original, state.strip, state.base) === shown;
        });
      if (!entry) continue;
      const state = pending.paths.get(entry) ?? { strip: 0, base: "" };
      const depth = entry.split("/").length - 1;
      const next = action === "up" ? { ...state, strip: Math.min(depth, state.strip + 1) }
        : action === "zero" ? { ...state, strip: depth }
          : action === "down" ? { ...state, strip: Math.max(0, state.strip - 1) }
            : action === "reset" ? { strip: 0, base: "" }
              : { strip: state.strip, base: base! };
      pending.paths.set(entry, next);
      // A rename's old path moves with it.
      const renamed = originals.find((file) => file.path === entry && file.oldPath);
      if (renamed?.oldPath) pending.paths.set(renamed.oldPath, next);
    }
    const mapping = new Map([...pending.paths].map(([original, state]) => [original, strippedPath(original, state.strip, state.base)]));
    pending.content = rewritePatchPaths(pending.original, mapping);
    this._postMessage(this._applyPatchDialogMessage());
  }

  /** ChangesView.CreatePatch: Patch File Settings for all local changes. */
  async createPatchFromLocalChanges(): Promise<void> {
    const service = this._gitService;
    // The patch is of the files as saved: their unsaved changes are listed once saved.
    await saveDocumentsForAction([service.workspaceRoot], "Create patch");
    const status = await service.getStatus();
    const filePaths = [...new Set([...status.staged, ...status.unstaged].map((file) => file.path))];
    if (filePaths.length === 0) {
      vscode.window.showInformationMessage("No changes to create patch from");
      return;
    }
    const directory = CommitPanelProvider._patchDirectory && fs.existsSync(CommitPanelProvider._patchDirectory)
      ? CommitPanelProvider._patchDirectory : service.workspaceRoot;
    await this._postWhenReady({
      type: "local-patch-settings", filePaths, mixed: true,
      file: suggestPatchFile(directory, ""), basePath: service.workspaceRoot, toClipboard: CommitPanelProvider._patchToClipboard,
    });
  }

  /** ShelveChanges.UnshelveWithDialog from the Unshelve… command. */
  async showUnshelveDialog(id: string, root?: string): Promise<void> {
    const project = this._multiRootProject();
    if (project && root && project.roots.includes(root)) id = `${this._rootPrefix(project, root)}${SHELF_ROOT_SEPARATOR}${id}`;
    await this._postWhenReady({ type: "show-unshelve-dialog", id });
  }

  /** VcsShowToolWindowTabAction: selects the Shelf / Stash tab (shown while it has entries). */
  /**
   * ChangesView.SaveToShelve (SaveToShelveAction): the active changelist's
   * changes go to the Shelf under its name, the local files stay changed.
   */
  async saveToShelf(): Promise<void> {
    await this._enqueueGitOp(async () => {
      try {
        const manager = this._getChangelistManager();
        const active = manager.getAll().find((list) => list.isDefault);
        const prefix = this._viewPrefix(this._gitService);
        const { staged, unstaged } = await this._gitService.getStatus();
        const filePaths = [...new Set([...staged, ...unstaged]
          .filter((file) => file.status !== "untracked" && file.status !== "conflicted")
          .map((file) => file.path))]
          .filter((filePath) => !active || manager.ownerOf(prefix ? `${prefix}/${filePath}` : filePath) === active.id);
        if (filePaths.length === 0) {
          vscode.window.showInformationMessage("No changes to shelve");
          return;
        }
        await this._getShelfManager().shelveFiles(filePaths, active?.name ?? "", true);
      } catch (e: any) {
        vscode.window.showErrorMessage(`Shelve failed: ${e?.message ?? e}`);
      } finally {
        await this._refreshState(true);
      }
    }, "Shelve changes");
  }

  async showSavedWorkTab(tab: "shelf" | "stash", root?: string | null): Promise<void> {
    await this._postWhenReady({ type: "select-toolwindow-tab", tab, ...(root !== undefined ? { root } : {}) });
  }

  /** GitRefreshStashesAction. */
  async refreshStashes(): Promise<void> {
    await this._runWithResolvedGitService(() => this._enqueueGitOp(async () => {
      const entries = await this._stashEntries();
      this._postMessage({ type: "stash-list-loaded", entries });
    }));
  }

  setCommitAll(enabled: boolean): void {
    this._postMessage({ type: "set-commit-all", enabled });
  }

  /**
   * Git.Commit.And.Push.Executor (⌥⌘K): CommitExecutorAction runs the view's
   * commit workflow with the push executor, like its "Commit and Push…" button.
   */
  async runCommitAndPush(): Promise<boolean> {
    // The view resolves after the focus command; wait for its webview.
    for (let waited = 0; !(this._view && this._webviewReady) && waited < 5000; waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (!this._view || !this._webviewReady) return false;
    this._view.webview.postMessage({ type: "run-commit-and-push" } satisfies ExtensionToWebviewMessage);
    return true;
  }

  /** ChangesViewCommitWorkflowHandler.setCommitMessage (Undo Commit, Fixup… from the Git Log). */
  setCommitMessage(message: string): void {
    this._postMessage({ type: "commit-message-template", template: message, replace: true });
  }

  async refresh(): Promise<void> {
    await this._runWithResolvedGitService(async () => {
      this._ensureManagersForCurrentRoot();
      await this._enqueueGitOp(() => this._refreshState(true, true));
    });
  }

  private async _handleMessage(msg: WebviewToExtensionMessage): Promise<void> {
    if (msg.type === "message-history-changed") {
      // Project-wide, not tied to the shown repository.
      const merged = mergeCommitMessageHistory(msg.history);
      if (merged.join("\0") !== msg.history.join("\0")) this._postMessage({ type: "message-history", history: merged });
      return;
    }
    await this._runWithResolvedGitService(async () => {
      if (
        (msg.workspaceRoot !== undefined &&
          msg.workspaceRoot !== this._panelRoot(this._gitService)) ||
        (msg.repositoryGeneration !== undefined &&
          msg.repositoryGeneration !== this._repositoryGeneration)
      ) {
        if (
          !msg.type.startsWith("fetch-") &&
          // Read-only; also re-requested automatically after status snapshots.
          msg.type !== "get-file-diff" &&
          msg.type !== "webview-ready" &&
          msg.type !== "webview-focus" &&
          msg.type !== "refresh"
        ) {
          throw new Error(
            "The active repository changed. Please retry the action in the current repository.",
          );
        }
        return;
      }
      const project = this._multiRootProject();
      // A stash operation runs in the stash's own repository.
      const stashRoot = (msg as { root?: unknown }).root;
      if (project && typeof stashRoot === "string" && STASH_MESSAGES.has(msg.type)) {
        const root = project.roots.find((candidate) => this._rootPrefix(project, candidate) === stashRoot);
        if (root) {
          await this._runInRoot(project, root, () => this._handleMessageForService(msg));
          return;
        }
      }
      // A shelf operation runs in the repository whose shelf holds it.
      const shelfId = (msg as { id?: unknown }).id;
      if (project && typeof shelfId === "string" && SHELF_MESSAGES.has(msg.type) && shelfId.includes(SHELF_ROOT_SEPARATOR)) {
        const separator = shelfId.lastIndexOf(SHELF_ROOT_SEPARATOR);
        const shelfRoot = shelfId.slice(0, separator);
        const root = project.roots.find((candidate) => this._rootPrefix(project, candidate) === shelfRoot);
        if (root) {
          const routed = { ...msg, id: shelfId.slice(separator + SHELF_ROOT_SEPARATOR.length) } as WebviewToExtensionMessage;
          await this._runInRoot(project, root, () => this._handleMessageForService(routed));
          return;
        }
      }
      const operation = OPERATION_MESSAGES[msg.type];
      if (project && operation) {
        const root = await this._operationRoot(project, operation);
        if (root === null) {
          const requestId = (msg as { requestId?: number }).requestId;
          if (requestId !== undefined) this._postMessage({ type: "commit-operation-finished", requestId });
          return;
        }
        if (root) {
          await this._runInRoot(project, root, () => this._handleMessageForService(msg));
          return;
        }
      }
      if (project && await this._handleProjectMessage(project, msg)) return;
      const parts = project && this._routeMessage(project, msg);
      if (parts) {
        for (const part of parts) {
          await this._runInRoot(project, part.root, () => this._handleMessageForService(part.msg));
        }
        return;
      }
      await this._handleMessageForService(msg);
    });
  }

  /**
   * GitOperationActionBase.getChosenRepository: the root in `state`; with
   * several, GitSelectRootDialog (the current one preselected). Undefined when
   * no root is in it; null when the choice was cancelled.
   */
  private async _operationRoot(project: CommitProject, state: string): Promise<string | undefined | null> {
    const roots = project.roots.filter((root) => {
      try {
        return project.service(root).getOperationState().type === state;
      } catch {
        return false;
      }
    });
    if (roots.length <= 1) return roots[0];
    const names = shortRootNames(project.roots);
    const current = this._gitService.workspaceRoot;
    const ordered = [...roots.filter((root) => root === current), ...roots.filter((root) => root !== current)];
    const picked = await vscode.window.showQuickPick(
      ordered.map((root) => ({ label: names.get(root) ?? path.basename(root), description: root, root })),
      { placeHolder: `Multiple Git roots have unfinished ${state} process, please select root to perform action on.` },
    );
    return picked ? picked.root : null;
  }

  /**
   * The Shelf tab lists the shelves of every root of the project; with
   * several roots an id carries its root's prefix (see SHELF_MESSAGES).
   */
  private _shelfEntries(): ReturnType<ShelfManager["getEntries"]> {
    const project = this._multiRootProject();
    if (!project || !project.roots.includes(this._gitService.workspaceRoot)) {
      return this._getShelfManager().getEntries();
    }
    return project.roots
      .flatMap((root) => {
        const prefix = this._rootPrefix(project, root);
        return new ShelfManager(project.service(root), root).getEntries()
          .map((entry) => ({ ...entry, id: `${prefix}${SHELF_ROOT_SEPARATOR}${entry.id}` }));
      })
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * AmendCommitHandlerImpl.setAmendMessage with several roots: the distinct
   * last commit messages of the included roots, one per line.
   */
  private async _multiRootAmendMessage(included: string[] | undefined): Promise<string | undefined> {
    const project = this._multiRootProject();
    if (!project || !included?.length || !project.roots.includes(this._gitService.workspaceRoot)) return undefined;
    const roots = project.roots.filter((root) => included.includes(this._rootPrefix(project, root)));
    const messages = await Promise.all(roots.map(async (root) => {
      const { commits: [last] } = await project.service(root).getLog({ maxCount: 1, branch: ["HEAD"] })
        .catch(() => ({ commits: [] as Array<{ subject: string; body: string }> }));
      return last ? commitMessageText(last) : "";
    }));
    const joined = [...new Set(messages)].join("\n");
    return joined.trim() ? joined : undefined;
  }

  /** Commit view actions on every root of the project (GitStagePanel with several roots). */
  private async _handleProjectMessage(project: CommitProject, msg: WebviewToExtensionMessage): Promise<boolean> {
    switch (msg.type) {
      case "stage-all":
      case "unstage-all":
        await this._enqueueGitOp(async () => {
          try {
            for (const root of project.roots) {
              const service = project.service(root);
              if (msg.type === "stage-all") await service.stageAll();
              else await service.unstageAll();
            }
          } finally {
            await this._refreshState();
          }
        }, msg.type === "stage-all" ? "Staging Files" : "Unstaging Files");
        return true;
      case "commit":
      case "commit-no-verify":
      case "commit-signed":
      case "commit-and-push":
      case "commit-and-push-no-verify":
        await this._commitProject(project, msg);
        return true;
      case "fetch-ignored-files": {
        try {
          const files = (await Promise.all(project.roots.map(async (root) => {
            const prefix = this._rootPrefix(project, root);
            return (await project.service(root).getIgnoredFiles()).map((file) => (prefix ? `${prefix}/${file}` : file));
          }))).flat();
          this._postMessage({ type: "ignored-files-loaded", files, requestId: msg.requestId });
        } catch (e: any) {
          this._postMessage({
            type: "ignored-files-loaded", files: [], requestId: msg.requestId, error: e?.message ?? String(e),
          });
        }
        return true;
      }
      case "open-diffs": {
        const resources = msg.diffs.map((diff) => {
          const root = this._rootOfPath(project, diff.filePath) ?? this._gitService.workspaceRoot;
          const prefix = this._rootPrefix(project, root);
          const strip = (filePath?: string) =>
            filePath && prefix && filePath.startsWith(`${prefix}/`) ? filePath.slice(prefix.length + 1) : filePath;
          const rootDiff = {
            ...diff, filePath: strip(diff.filePath)!, leftFilePath: strip(diff.leftFilePath), rightFilePath: strip(diff.rightFilePath),
          };
          const { leftUri, rightUri } = this._diffUris(rootDiff, root);
          return [vscode.Uri.file(path.join(root, rootDiff.filePath)), leftUri, rightUri];
        });
        if (msg.beside) await vscode.commands.executeCommand("workbench.action.newGroupRight");
        await vscode.commands.executeCommand("vscode.changes", msg.title, resources);
        return true;
      }
      default:
        return false;
    }
  }

  /**
   * GitStageCommitWorkflow: the same message is committed in every root with
   * staged changes (with "Commit All", every root with tracked changes) that
   * is checked in the tree; GitStageShowNotificationCommitResultHandler reports
   * "Committed 'a', 'b': message" and "Failed to commit 'c'".
   */
  private async _commitProject(
    project: CommitProject,
    msg: Extract<WebviewToExtensionMessage, { type: "commit" | "commit-no-verify" | "commit-signed" | "commit-and-push" | "commit-and-push-no-verify" }>,
  ): Promise<void> {
    if (!msg.message.trim()) {
      vscode.window.showErrorMessage("Commit message cannot be empty");
      return;
    }
    const noVerify = msg.type === "commit-no-verify" || msg.type === "commit-and-push-no-verify" ||
      (msg.type === "commit-signed" && msg.noVerify);
    const names = shortRootNames(project.roots);
    const primary = this._gitService;
    const committed = await this._enqueueGitOp(async () => {
      const included = msg.roots ? new Set(msg.roots) : undefined;
      const states = await Promise.all(project.roots.map(async (root) => {
        const { staged, unstaged } = await project.service(root).getStatus({ untracked: false })
          .catch(() => ({ staged: [] as FileChange[], unstaged: [] as FileChange[] }));
        return {
          root,
          staged: staged.some((file) => file.status !== "conflicted"),
          changed: unstaged.some((file) => file.status !== "conflicted" && file.status !== "untracked"),
        };
      }));
      const commitAll = !!msg.commitAll && !states.some((state) => state.staged);
      // Changelists mode: the roots of the included changes.
      const changesOf = (root: string) => {
        if (!msg.changes) return undefined;
        const prefix = this._rootPrefix(project, root);
        return msg.changes
          .filter((filePath) => this._rootOfPath(project, filePath) === root)
          .map((filePath) => (prefix ? filePath.slice(prefix.length + 1) : filePath));
      };
      let roots = states
        .filter((state) => (msg.changes ? changesOf(state.root)!.length > 0 : commitAll ? state.changed || state.staged : state.staged))
        .map((state) => state.root)
        .filter((root) => !included || included.has(this._rootPrefix(project, root)));
      // Amending only the message: the repository the view works with.
      if (roots.length === 0 && msg.amend && project.roots.includes(primary.workspaceRoot)) roots = [primary.workspaceRoot];
      const checkRoots = await Promise.all(roots.map((root) => this._commitCheckRoot(project.service(root), commitAll, changesOf(root))));
      if (!(await this._commitChecksPass(checkRoots, msg.skipCommitChecks))) return [];
      const succeeded: Array<{ root: string; hash: string }> = [];
      const failed: Array<{ root: string; error: string }> = [];
      for (const root of roots) {
        const service = project.service(root);
        try {
          if (commitAll) {
            const { unstaged } = await service.getStatus({ untracked: false });
            await service.stageFiles(unstaged
              .filter((file) => file.status !== "untracked" && file.status !== "conflicted")
              .map((file) => file.path));
          }
          // msg.partial is keyed by the view's paths, as _changesToCommit looks them up.
          const options = { author: msg.author, signOff: msg.signOff, ...(await this._changesToCommit(service, changesOf(root), msg.partial)) };
          const hash = await this._committed(service, () => msg.type === "commit-signed"
            ? service.commitSigned(msg.message, msg.amend, msg.noVerify, options)
            : service.commit(msg.message, msg.amend, noVerify, options));
          succeeded.push({ root, hash });
        } catch (e: any) {
          failed.push({ root, error: e?.message ?? String(e) });
        }
      }
      const quoted = (list: Array<{ root: string }>) => list.map(({ root }) => `'${names.get(root)}'`).join(", ");
      if (succeeded.length > 0) {
        this._postMessage({ type: "commit-success", hash: succeeded[succeeded.length - 1].hash });
        vscode.window.showInformationMessage(`Committed ${quoted(succeeded)}: ${msg.message.trim()}`);
      } else {
        const error = failed.map((failure) => failure.error).join("\n") || "Select roots to commit";
        this._postMessage({ type: "commit-error", error });
      }
      if (failed.length > 0) {
        vscode.window.showErrorMessage(`Failed to commit ${quoted(failed)}: ${failed.map((failure) => failure.error).join("\n")}`);
      }
      try {
        await this._refreshState();
      } catch (e: any) {
        this._postMessage({ type: "error", message: `Refreshing status failed: ${e?.message ?? e}` });
      }
      return succeeded;
    }, "Commit changes");
    if (committed.length === 0 || (msg.type !== "commit-and-push" && msg.type !== "commit-and-push-no-verify")) return;
    // GitPushAfterCommitDialog.showOrPush: the Push dialog of every repository, the committed ones checked.
    const pushService = project.service(committed[0].root);
    if (this._openPushDialog) {
      try {
        await this._openPushDialog(pushService, committed.map(({ root }) => project.service(root)));
      } catch (e: any) {
        vscode.window.showErrorMessage(`Commit succeeded, but the Push dialog failed: ${e?.message ?? e}`);
      }
      return;
    }
    try {
      await pushService.push();
    } catch (e: any) {
      const error = `Commit succeeded, but push failed: ${e.message}`;
      this._postMessage({ type: "error", message: error });
      vscode.window.showErrorMessage(error);
    }
  }

  private async _handleMessageForService(
    msg: WebviewToExtensionMessage,
  ): Promise<void> {
    this._ensureManagersForCurrentRoot();
    switch (msg.type) {
      case "webview-ready":
      case "fetch-status":
        if (msg.type === "webview-ready") {
          // A new webview shows no freeze yet: the status load tells it.
          this._shownFreezeReason = undefined;
          this.updateLocalChangesMode();
          this.updateViewSettings();
        }
        await this._enqueueGitOp(() => this._loadStatus());
        if (msg.type === "webview-ready") this._webviewReady = true;
        break;

      case "set-commit-view-setting":
        await vscode.workspace.getConfiguration("intellijGit").update(msg.key, msg.value, vscode.ConfigurationTarget.Global);
        this.updateViewSettings();
        break;

      case "refresh":
        await this.refresh();
        break;

      case "open-commit-check-details":
        // CommitProblemWithDetails.showDetails: BrowserUtil.browse(help link).
        if (/^https:\/\/git-scm\.com\//.test(msg.url)) await vscode.env.openExternal(vscode.Uri.parse(msg.url));
        break;

      case "fetch-commit-message-template": {
        try {
          const template = await this._gitService.getCommitMessageTemplate();
          this._postMessage({ type: "commit-message-template", template });
        } catch {
          this._postMessage({ type: "commit-message-template", template: "" });
        }
        break;
      }

      case "stage-file":
      case "unstage-file":
      case "stage-files":
      case "unstage-files":
        await this._enqueueGitOp(async () => {
          let error: string | undefined;
          try {
            switch (msg.type) {
              case "stage-file":
                await this._gitService.stageFile(msg.path);
                break;
              case "unstage-file":
                await this._gitService.unstageFile(msg.path);
                break;
              case "stage-files":
                await this._gitService.stageFiles(msg.paths);
                break;
              case "unstage-files":
                await this._gitService.unstageFiles(msg.paths);
                break;
            }
          } catch (e: any) {
            error = e?.message ?? String(e);
            // StagingAreaOperation: an error notification titled by the operation.
            const title = msg.type.startsWith("stage") ? "Failed to Stage Files" : "Failed to Unstage Files";
            void vscode.window.showErrorMessage(`${title}: ${error}`);
          } finally {
            try {
              await this._refreshState();
            } finally {
              if (msg.requestId !== undefined) {
                this._postMessage({
                  type: "staging-operation-finished",
                  requestId: msg.requestId,
                  error,
                });
              }
            }
          }
        }, msg.type.startsWith("stage") ? "Staging Files" : "Unstaging Files");
        break;

      case "stage-all":
        await this._enqueueGitOp(async () => {
          await this._gitService.stageAll();
          await this._refreshState();
        }, "Staging Files");
        break;

      case "unstage-all":
        await this._enqueueGitOp(async () => {
          await this._gitService.unstageAll();
          await this._refreshState();
        }, "Unstaging Files");
        break;

      case "commit":
        if (!msg.message.trim()) {
          vscode.window.showErrorMessage("Commit message cannot be empty");
          return;
        }
        await this._enqueueGitOp(async () => {
          try {
            if (!(await this._commitChecksPass([await this._commitCheckRoot(this._gitService, msg.commitAll, msg.changes)], msg.skipCommitChecks))) return;
            if (msg.commitAll) await this._stageTrackedChanges();
            const changes = await this._changesToCommit(this._gitService, msg.changes, msg.partial);
            const hash = await this._committed(this._gitService, () => this._gitService.commit(msg.message, msg.amend, false, {
              author: msg.author,
              signOff: msg.signOff,
              ...changes,
            }));
            this._postMessage({ type: "commit-success", hash });
            await this._refreshState();
            vscode.window.showInformationMessage(this._commitNotification(msg.message));
          } catch (e: any) {
            this._postMessage({ type: "commit-error", error: e.message });
            vscode.window.showErrorMessage(`Commit failed: ${e.message}`);
          }
        }, "Commit changes");
        break;

      case "commit-no-verify":
        if (!msg.message.trim()) {
          vscode.window.showErrorMessage("Commit message cannot be empty");
          return;
        }
        await this._enqueueGitOp(async () => {
          try {
            if (!(await this._commitChecksPass([await this._commitCheckRoot(this._gitService, msg.commitAll, msg.changes)], msg.skipCommitChecks))) return;
            if (msg.commitAll) await this._stageTrackedChanges();
            const changes = await this._changesToCommit(this._gitService, msg.changes, msg.partial);
            const hash = await this._committed(this._gitService, () => this._gitService.commit(
              msg.message,
              msg.amend,
              true,
              { author: msg.author, signOff: msg.signOff, ...changes },
            ));
            this._postMessage({ type: "commit-success", hash });
            await this._refreshState();
            vscode.window.showInformationMessage(this._commitNotification(msg.message));
          } catch (e: any) {
            this._postMessage({ type: "commit-error", error: e.message });
            vscode.window.showErrorMessage(`Commit failed: ${e.message}`);
          }
        }, "Commit changes");
        break;

      case "commit-signed":
        if (!msg.message.trim()) {
          vscode.window.showErrorMessage("Commit message cannot be empty");
          return;
        }
        await this._enqueueGitOp(async () => {
          try {
            if (!(await this._commitChecksPass([await this._commitCheckRoot(this._gitService, msg.commitAll, msg.changes)], msg.skipCommitChecks))) return;
            if (msg.commitAll) await this._stageTrackedChanges();
            const changes = await this._changesToCommit(this._gitService, msg.changes, msg.partial);
            const hash = await this._committed(this._gitService, () => this._gitService.commitSigned(
              msg.message,
              msg.amend,
              msg.noVerify,
              { author: msg.author, signOff: msg.signOff, ...changes },
            ));
            this._postMessage({ type: "commit-success", hash });
            await this._refreshState();
            vscode.window.showInformationMessage(this._commitNotification(msg.message));
          } catch (e: any) {
            this._postMessage({ type: "commit-error", error: e.message });
            vscode.window.showErrorMessage(`Signed commit failed: ${e.message}`);
          }
        }, "Commit changes");
        break;

      case "commit-and-push":
      case "commit-and-push-no-verify": {
        if (!msg.message.trim()) {
          vscode.window.showErrorMessage("Commit message cannot be empty");
          return;
        }
        const noVerify = msg.type === "commit-and-push-no-verify";
        const hash = await this._enqueueGitOp(async (): Promise<string | undefined> => {
          let committed: string;
          try {
            if (!(await this._commitChecksPass([await this._commitCheckRoot(this._gitService, msg.commitAll, msg.changes)], msg.skipCommitChecks))) return;
            if (msg.commitAll) await this._stageTrackedChanges();
            const changes = await this._changesToCommit(this._gitService, msg.changes, msg.partial);
            committed = await this._committed(this._gitService, () => this._gitService.commit(msg.message, msg.amend, noVerify, {
              author: msg.author,
              signOff: msg.signOff,
              ...changes,
            }));
          } catch (e: any) {
            this._postMessage({ type: "commit-error", error: e.message });
            vscode.window.showErrorMessage(`Commit failed: ${e.message}`);
            return undefined;
          }

          this._postMessage({ type: "commit-success", hash: committed });
          try {
            await this._refreshState();
          } catch (e: any) {
            this._postMessage({
              type: "error",
              message: `Commit ${committed} succeeded, but refreshing status failed: ${e?.message ?? e}`,
            });
          }
          return committed;
        }, "Commit changes");
        if (!hash) break;
        if (this._openPushDialog) {
          try {
            await this._openPushDialog(this._gitService);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Commit ${hash} succeeded, but the Push dialog failed: ${e?.message ?? e}`);
          }
          break;
        }
        // Push only updates the remote and remote-tracking refs. Running it
        // outside the queue keeps status, diff and stash reads from waiting on
        // the network or on a credential prompt.
        try {
          await this._gitService.push();
          vscode.window.showInformationMessage(
            noVerify ? `Committed and pushed (no-verify): ${hash}` : `Committed and pushed: ${hash}`,
          );
        } catch (e: any) {
          const error = `Commit ${hash} succeeded, but push failed: ${e.message}`;
          this._postMessage({ type: "error", message: error });
          vscode.window.showErrorMessage(error);
        }
        break;
      }

      case "open-diffs": {
        // One multi-file diff editor that steps through the files.
        const resources = msg.diffs.map((diff) => {
          const { leftUri, rightUri } = this._diffUris(diff);
          return [vscode.Uri.file(path.join(this._gitService.workspaceRoot, diff.filePath)), leftUri, rightUri];
        });
        if (msg.beside) await vscode.commands.executeCommand("workbench.action.newGroupRight");
        await vscode.commands.executeCommand("vscode.changes", msg.title, resources);
        break;
      }

      case "open-diff": {
        const leftRef = msg.leftRef || "HEAD";
        const rightRef = msg.rightRef || "__working__";
        const { leftUri, rightUri } = this._diffUris(msg);
        // label.diff.content.title.submodule.suffix
        const submodule = rightUri.query.includes("__submodule_head__");
        await executeDiff(leftUri,
          rightUri,
          submodule ? `${msg.filePath} (Submodule)` : msg.title || `${msg.filePath} (${leftRef} ↔ ${rightRef})`,
          // Diff.ShowStandaloneDiff opens next to the current editor; Preview Diff keeps the focus in the view.
          msg.beside ? { viewColumn: vscode.ViewColumn.Beside } : msg.preview ? { preview: true, preserveFocus: true } : undefined,
        );
        break;
      }

      case "fetch-shelves":
        await this._enqueueGitOp(async () => {
          this._postMessage({
            type: "shelves-loaded",
            shelves: this._shelfEntries(),
          });
        });
        break;

      case "shelve-files":
        await this._enqueueGitOp(async () => {
          try {
            await this._getShelfManager().shelveFiles(msg.filePaths, msg.name, false, await this._shelfParts(msg.filePaths, msg.changelists));
            vscode.window.showInformationMessage(
              `Shelved ${msg.filePaths.length} file(s)`,
            );
          } catch (e: any) {
            vscode.window.showErrorMessage(`Shelve failed: ${e.message}`);
          } finally {
            await this._refreshState(true);
          }
        }, "Shelve changes");
        break;

      case "unshelve":
        await this._enqueueGitOp(async () => {
          try {
            await this._getShelfManager().unshelve(msg.id, true);
            vscode.window.showInformationMessage("Unshelved successfully");
          } catch (e: any) {
            vscode.window.showErrorMessage(`Unshelve failed: ${e.message}`);
          } finally {
            await this._refreshState(true);
          }
        }, "Unshelve");
        break;

      case "apply-shelf":
        await this._enqueueGitOp(async () => {
          try {
            await this._getShelfManager().unshelve(msg.id, false);
            vscode.window.showInformationMessage("Shelf applied (kept)");
          } catch (e: any) {
            vscode.window.showErrorMessage(`Apply shelf failed: ${e.message}`);
          } finally {
            await this._refreshState(true);
          }
        }, "Unshelve");
        break;

      case "delete-shelf":
        await this._enqueueGitOp(async () => {
          try {
            this._getShelfManager().deleteEntry(msg.id);
            await this._refreshState(true);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Delete shelf failed: ${e.message}`);
          }
        });
        break;

      case "rename-shelf":
        await this._enqueueGitOp(async () => {
          try {
            this._getShelfManager().renameEntry(msg.id, msg.name);
            await this._refreshState(true);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Rename shelf failed: ${e.message}`);
          }
        });
        break;

      case "open-file-readonly": {
        // OpenRepositoryVersionAction: the saved version in a read-only editor.
        await vscode.commands.executeCommand("vscode.open", GitFileContentProvider.createUri(msg.filePath, msg.hash, this._gitService.workspaceRoot));
        break;
      }

      case "apply-selected-changes": {
        // RevertSelectedChangesAction$Apply ("Cherry-Pick Selected Changes") of a stash's files.
        await this._enqueueGitOp(async () => {
          const title = msg.reverse ? "Revert Changes" : "Apply Changes";
          try {
            const { conflicts } = await this._gitService.applyCommitChangesToWorkingTree(msg.hash, msg.filePaths, msg.reverse);
            if (conflicts.length > 0) {
              vscode.window.showWarningMessage(
                `${title}: ${conflicts.join(", ")} merged with conflicts. Resolve the conflict markers in the ${conflicts.length === 1 ? "file" : "files"}.`,
              );
            } else {
              // VcsBundle patch.apply.success.applied.text
              vscode.window.showInformationMessage("Patch successfully applied");
            }
          } catch (e: any) {
            vscode.window.showErrorMessage(title, { modal: true, detail: e?.message ?? String(e) });
          } finally {
            await this._refreshState(false, true);
          }
        }, "Apply patch");
        break;
      }

      case "ignore-files": {
        // The Project View commands write the entries and open the ignore file.
        const uris = msg.paths.map((filePath) => vscode.Uri.file(path.join(this._gitService.workspaceRoot, filePath)));
        if (uris.length > 0) await vscode.commands.executeCommand(`intellijGit.ignore.${msg.target}`, uris[0], uris);
        break;
      }

      case "ignore-file":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.ignoreFile(msg.path);
            await this._refreshState();
            vscode.window.showInformationMessage(
              `Added '${msg.path}' to .gitignore`,
            );
          } catch (e: any) {
            vscode.window.showErrorMessage(`Ignore failed: ${e.message}`);
          }
        }, "Ignore");
        break;

      // ── Stash operations ──

      case "fetch-stash-list": {
        await this._enqueueGitOp(async () => {
          try {
            const entries = await this._stashEntries();
            this._postMessage({ type: "stash-list-loaded", entries });
          } catch (e: any) {
            this._postMessage({ type: "error", message: `Unable to refresh stashes: ${e?.message ?? e}` });
          }
        });
        break;
      }

      case "fetch-stash-changes":
        // A read answered by its request id: not behind the view's queue (see get-file-diff).
        try {
          const groups = await this._gitService.getStashChanges(msg.hash);
          this._postMessage({ type: "stash-changes-loaded", hash: msg.hash, requestId: msg.requestId, groups });
        } catch (e: any) {
          this._postMessage({
            type: "stash-changes-loaded", hash: msg.hash, requestId: msg.requestId, groups: [], error: e?.message ?? String(e),
          });
        }
        break;

      case "fetch-stash-dialog-info": {
        const branch = await this._gitService.getCurrentBranch().catch(() => "");
        this._postMessage({
          type: "stash-dialog-info", requestId: msg.requestId, branch, root: this._gitService.workspaceRoot,
        });
        break;
      }

      case "open-shelf-diffs": {
        // ShelvedWrapper diff: base revision ↔ "Shelved Version"; Compare
        // with Local: the shelved version ↔ the working tree file.
        const workspaceRoot = this._gitService.workspaceRoot;
        const sides = (filePath: string) => {
          const after = GitFileContentProvider.createUri(filePath, `__shelf_after__:${msg.id}`, workspaceRoot);
          return msg.withLocal
            ? [after, vscode.Uri.file(path.join(workspaceRoot, filePath))]
            : [GitFileContentProvider.createUri(filePath, `__shelf_before__:${msg.id}`, workspaceRoot), after];
        };
        if (msg.beside) await vscode.commands.executeCommand("workbench.action.newGroupRight");
        if (msg.filePaths.length === 1) {
          const [left, right] = sides(msg.filePaths[0]);
          // VcsBundle shelve.editor.diff.preview.title.
          await executeDiff(left, right, `Shelved: ${path.basename(msg.filePaths[0])}`);
        } else if (msg.filePaths.length > 1) {
          await vscode.commands.executeCommand("vscode.changes", "Shelved Version",
            msg.filePaths.map((filePath) => [vscode.Uri.file(path.join(workspaceRoot, filePath)), ...sides(filePath)]));
        }
        break;
      }

      case "stash-push":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.stashPush(msg.message, msg.filePaths);
            vscode.window.showInformationMessage("Changes stashed");
            await this._refreshState(false, true);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Stash failed: ${e.message}`);
          }
        }, "Git stash");
        break;

      case "stash-pop":
      case "stash-apply":
      case "stash-drop":
        if (msg.type === "stash-drop" && !(await confirmStashDrop(this._gitService, msg.index, msg.hash))) break;
        // A drop leaves the working tree: GitStashUtils.dropStashWithConfirmation saves no document.
        await this._enqueueGitOp(async () => {
          try {
            // A pop whose entry could not be dropped cleanly says so instead.
            let warning: string | undefined;
            if (msg.type === "stash-pop") {
              warning = await this._gitService.stashPop(msg.index, msg.hash);
            } else if (msg.type === "stash-apply") {
              await this._gitService.stashApply(msg.index, msg.hash);
            } else {
              await this._gitService.stashDrop(msg.index, msg.hash);
            }
            if (warning) void vscode.window.showWarningMessage(warning);
            else vscode.window.showInformationMessage(
              msg.type === "stash-drop" ? "Stash dropped" : "Stash successfully applied",
            );
          } catch (e: any) {
            if (msg.type === "stash-drop") {
              vscode.window.showErrorMessage(`Stash operation failed: ${e?.message ?? e}`);
            } else {
              await reportSequencerResult(this._gitService, "Unstash", e);
            }
          } finally {
            // A conflicted apply/pop still changes the working tree.
            await this._refreshState(false, true);
          }
        }, msg.type === "stash-drop" ? "Git stash" : "Git unstash", { keepDocuments: msg.type === "stash-drop" });
        break;

      case "stash-clear": {
        if (await confirmStashClear()) {
          // GitStashUtils.clearStashesWithConfirmation saves no document: the working tree is left as it is.
          await this._enqueueGitOp(async () => {
            try {
              await this._gitService.stashClear();
              vscode.window.showInformationMessage("All stashes cleared");
              await this._refreshState(false, true);
            } catch (e: any) {
              vscode.window.showErrorMessage(`Stash clear failed: ${e.message}`);
            }
          }, "Git stash", { keepDocuments: true });
        }
        break;
      }

      // ── Operation state ──

      case "fetch-operation-state": {
        await this._enqueueGitOp(() => this._postOperationState());
        break;
      }

      // ── Conflict resolution (in commit panel) ──

      case "accept-theirs":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.acceptTheirs(msg.path);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Accept theirs failed: ${e.message}`);
          } finally {
            await this._refreshState();
          }
        }, "Resolve Conflicts");
        break;

      case "accept-yours":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.acceptYours(msg.path);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Accept yours failed: ${e.message}`);
          } finally {
            await this._refreshState();
          }
        }, "Resolve Conflicts");
        break;

      // ── Continuations (merge/rebase/cherry-pick) ──

      case "cherry-pick-continue":
        await this._enqueueGitOp(async () => {
          let error: string | undefined;
          try {
            await this._gitService.cherryPickContinue();
            await reportSequencerResult(this._gitService, "Cherry-pick");
          } catch (e: any) {
            error = e?.message ?? String(e);
            await reportSequencerResult(this._gitService, "Cherry-pick", e);
          } finally {
            try {
              await this._refreshState();
            } finally {
              if (msg.requestId !== undefined) {
                this._postMessage({ type: "commit-operation-finished", requestId: msg.requestId, error });
              }
            }
          }
        }, "Git cherry-pick");
        break;

      case "cherry-pick-abort":
        if (!(await confirmAbort("cherry-pick", this._gitService.workspaceRoot))) {
          if (msg.requestId !== undefined) this._postMessage({ type: "commit-operation-finished", requestId: msg.requestId });
          break;
        }
        await this._enqueueGitOp(async () => {
          let error: string | undefined;
          try {
            await this._gitService.cherryPickAbort();
            vscode.window.showInformationMessage("Cherry-pick abort succeeded");
          } catch (e: any) {
            error = e?.message ?? String(e);
            vscode.window.showErrorMessage(
              `Cherry-pick abort failed: ${e.message}`,
            );
          } finally {
            try {
              await this._refreshState();
            } finally {
              if (msg.requestId !== undefined) {
                this._postMessage({ type: "commit-operation-finished", requestId: msg.requestId, error });
              }
            }
          }
        }, "Git abort cherry-pick");
        break;

      case "rebase-continue":
        await this._enqueueGitOp(async () => {
          let error: string | undefined;
          try {
            await this._gitService.rebaseContinue();
            await reportSequencerResult(this._gitService, "Rebase");
          } catch (e: any) {
            error = e?.message ?? String(e);
            await reportSequencerResult(this._gitService, "Rebase", e);
          } finally {
            try {
              await this._refreshState();
            } finally {
              if (msg.requestId !== undefined) {
                this._postMessage({ type: "commit-operation-finished", requestId: msg.requestId, error });
              }
            }
          }
        }, "Git rebase");
        break;

      case "rebase-abort":
        if (!(await confirmAbort("rebase", this._gitService.workspaceRoot))) {
          if (msg.requestId !== undefined) this._postMessage({ type: "commit-operation-finished", requestId: msg.requestId });
          break;
        }
        await this._enqueueGitOp(async () => {
          let error: string | undefined;
          try {
            await this._gitService.rebaseAbort();
            vscode.window.showInformationMessage("Abort rebase succeeded");
          } catch (e: any) {
            error = e?.message ?? String(e);
            vscode.window.showErrorMessage(`Abort rebase failed: ${e.message}`);
          } finally {
            try {
              await this._refreshState();
            } finally {
              if (msg.requestId !== undefined) {
                this._postMessage({ type: "commit-operation-finished", requestId: msg.requestId, error });
              }
            }
          }
        }, "Git abort rebase");
        break;

      case "rebase-skip":
        await this._enqueueGitOp(async () => {
          let error: string | undefined;
          try {
            await this._gitService.rebaseSkip();
            vscode.window.showInformationMessage("Rebase step skipped");
          } catch (e: any) {
            error = e?.message ?? String(e);
            vscode.window.showErrorMessage(`Rebase skip failed: ${e.message}`);
          } finally {
            try {
              await this._refreshState();
            } finally {
              if (msg.requestId !== undefined) {
                this._postMessage({ type: "commit-operation-finished", requestId: msg.requestId, error });
              }
            }
          }
        }, "Git rebase");
        break;

      case "complete-merge":
        await this._enqueueGitOp(async () => {
          let error: string | undefined;
          try {
            await this._gitService.completeMerge();
          } catch (e: any) {
            error = e?.message ?? String(e);
            vscode.window.showErrorMessage(`Merge commit failed: ${e.message}`);
          } finally {
            try {
              await this._refreshState();
            } finally {
              if (msg.requestId !== undefined) {
                this._postMessage({ type: "commit-operation-finished", requestId: msg.requestId, error });
              }
            }
          }
        }, "Git merge");
        break;

      case "merge-abort":
        if (!(await confirmAbort("merge", this._gitService.workspaceRoot))) {
          if (msg.requestId !== undefined) this._postMessage({ type: "commit-operation-finished", requestId: msg.requestId });
          break;
        }
        await this._enqueueGitOp(async () => {
          let error: string | undefined;
          try {
            await this._gitService.mergeAbort();
            vscode.window.showInformationMessage("Merge abort succeeded");
          } catch (e: any) {
            error = e?.message ?? String(e);
            vscode.window.showErrorMessage(`Merge abort failed: ${e.message}`);
          } finally {
            try {
              await this._refreshState();
            } finally {
              if (msg.requestId !== undefined) {
                this._postMessage({ type: "commit-operation-finished", requestId: msg.requestId, error });
              }
            }
          }
        }, "Git abort merge");
        break;

      case "revert-abort":
        if (!(await confirmAbort("revert", this._gitService.workspaceRoot))) {
          if (msg.requestId !== undefined) this._postMessage({ type: "commit-operation-finished", requestId: msg.requestId });
          break;
        }
        await this._enqueueGitOp(async () => {
          let error: string | undefined;
          try {
            await this._gitService.revertAbort();
            vscode.window.showInformationMessage("Revert abort succeeded");
          } catch (e: any) {
            error = e?.message ?? String(e);
            vscode.window.showErrorMessage(`Revert abort failed: ${e.message}`);
          } finally {
            try {
              await this._refreshState();
            } finally {
              if (msg.requestId !== undefined) {
                this._postMessage({ type: "commit-operation-finished", requestId: msg.requestId, error });
              }
            }
          }
        }, "Git abort revert");
        break;

      // ── Create patch (from commit panel) ──

      case "create-patch": {
        try {
          const filePaths = msg.filePaths ?? [];
          const untracked = await this._untrackedAmong(filePaths);
          if (msg.output === "dialog") {
            // CreatePatchCommitExecutor.getAdditionalConfigurationUI: "unnamed"
            // patch in the last patch directory, base path = the root.
            const root = this._gitService.workspaceRoot;
            const directory = CommitPanelProvider._patchDirectory && fs.existsSync(CommitPanelProvider._patchDirectory)
              ? CommitPanelProvider._patchDirectory : root;
            this._postMessage({
              type: "local-patch-settings", filePaths, staged: msg.staged, mixed: msg.mixed,
              file: suggestPatchFile(directory, ""), basePath: root, toClipboard: CommitPanelProvider._patchToClipboard,
              ...(msg.changelists ? { changelists: msg.changelists } : {}),
            });
            break;
          }
          // The patch is of the files as saved: their unsaved changes the view lists are saved first.
          await saveDocumentsForAction(this._lockRoots(), "Create patch");
          // Of a file with lines in several changelists, only the selected changelists' lines.
          const parts = await this._patchParts(filePaths, msg.changelists);
          const patch = Buffer.concat([
            parts.whole.length > 0 ? await this._gitService.createLocalPatch(parts.whole, { staged: msg.staged, head: msg.mixed, untracked }) : Buffer.alloc(0),
            await this._gitService.partialPatch(parts.contents),
          ]);
          if (!patch.toString("latin1").trim()) {
            vscode.window.showInformationMessage(
              "No changes to create patch from",
            );
            break;
          }
          if (msg.output === "file") {
            const uri = await vscode.window.showSaveDialog({
              defaultUri: vscode.Uri.file(
                path.join(this._gitService.workspaceRoot, "changes.patch"),
              ),
              filters: { Patches: ["patch", "diff"] },
            });
            if (uri) {
              fs.writeFileSync(uri.fsPath, patch);
              vscode.window.showInformationMessage(`Patch saved to ${uri.fsPath}`);
            }
          } else {
            // The clipboard holds text: bytes that are not UTF-8 cannot be copied exactly (patchClipboardText).
            await vscode.env.clipboard.writeText(patchClipboardText(patch));
            // VcsBundle patch.copied.to.clipboard.
            vscode.window.showInformationMessage("Patch copied to clipboard");
          }
        } catch (e: any) {
          vscode.window.showErrorMessage(`Create patch failed: ${e.message}`);
        }
        break;
      }

      case "create-local-patch": {
        CommitPanelProvider._patchToClipboard = msg.toClipboard;
        try {
          // The patch is of the files as saved: their unsaved changes the view lists are saved first.
          await saveDocumentsForAction(this._lockRoots(), "Create patch");
          const untracked = await this._untrackedAmong(msg.filePaths);
          const parts = await this._patchParts(msg.filePaths, msg.changelists);
          const patch = Buffer.concat([
            parts.whole.length > 0 ? await this._gitService.createLocalPatch(parts.whole, {
              staged: msg.staged, head: msg.mixed, untracked, reverse: msg.reverse, basePath: msg.basePath,
            }) : Buffer.alloc(0),
            await this._gitService.partialPatch(parts.contents, { reverse: msg.reverse, basePath: msg.basePath }),
          ]);
          if (!patch.toString("latin1").trim()) {
            vscode.window.showInformationMessage("No changes to create patch from");
            break;
          }
          if (msg.toClipboard) {
            await vscode.env.clipboard.writeText(patchClipboardText(patch));
            vscode.window.showInformationMessage("Patch copied to clipboard");
            break;
          }
          const file = path.resolve(this._gitService.workspaceRoot, msg.file);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, encodePatchFile(patch, msg.encoding));
          CommitPanelProvider._patchDirectory = path.dirname(file);
          // CreatePatchCommitExecutor.showDialog: "Successfully created patch …" with Reveal.
          const reveal = process.platform === "darwin" ? "Reveal in Finder" : process.platform === "win32" ? "Show in Explorer" : "Open Containing Folder";
          const choice = await vscode.window.showInformationMessage(`Successfully created patch ${file}`, reveal);
          if (choice === reveal) await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(file));
        } catch (e: any) {
          // VcsBundle create.patch.error.title.
          vscode.window.showErrorMessage(`Error creating patch: ${e?.message ?? e}`);
        }
        break;
      }

      case "pick-patch-path": {
        const uris = msg.kind === "file"
          ? await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(msg.current || this._gitService.workspaceRoot), title: "Save Patch File", filters: { Patches: ["patch", "diff"] } })
          : (await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, defaultUri: vscode.Uri.file(msg.current || this._gitService.workspaceRoot) }))?.[0];
        if (uris) this._postMessage({ type: "patch-path-picked", kind: msg.kind, path: uris.fsPath });
        break;
      }

      // ── Partial staging and diff preview ──

      case "get-file-diff":
        // A read answered by its request id (the diff preview): not behind the view's queue of Git
        // operations, which may wait for the repository's lock (a content read is not frozen by
        // IntelliJ's GitFreezingProcess either, only the ChangeListManager's refresh).
        await this._loadFileDiff(msg.path, msg.staged, msg.requestId);
        break;

      case "stage-hunk":
      case "unstage-hunk":
      case "rollback-hunk":
      case "stage-lines":
      case "unstage-lines":
        await this._enqueueGitOp(async () => {
          const filePath = "path" in msg ? msg.path : msg.filePath;
          const staged =
            msg.type === "unstage-hunk" || msg.type === "unstage-lines";
          let error: string | undefined;
          // The preview's diff the hunk came from: checked again in the operation, its turn come.
          const expected = "patch" in msg && msg.expectedDiff !== undefined ? { filePath: msg.path, diff: msg.expectedDiff } : undefined;
          try {
            const check = expected ? [expected] as const : [] as const;
            // The webview has the hunk as text (UTF-8): what is applied is that hunk of Git's own bytes.
            if (msg.type === "stage-hunk") {
              await this._gitService.stageHunk(await this._gitService.hunkPatch(msg.path, false, msg.patch), ...check);
            } else if (msg.type === "unstage-hunk") {
              await this._gitService.unstageHunk(await this._gitService.hunkPatch(msg.path, true, msg.patch), ...check);
            } else if (msg.type === "rollback-hunk") {
              await this._gitService.revertHunk(await this._gitService.hunkPatch(msg.path, false, msg.patch), ...check);
            } else {
              await this._gitService.stageLines(
                msg.filePath, msg.lineRefs, staged, msg.expectedDiff,
              );
            }
          } catch (e: any) {
            error = e?.message ?? String(e);
            vscode.window.showErrorMessage(`Partial staging failed: ${error}`);
          } finally {
            try {
              await this._refreshState();
              await this._loadFileDiff(filePath, staged, msg.requestId, error);
            } finally {
              if (msg.requestId !== undefined) {
                this._postMessage({
                  type: "staging-operation-finished",
                  requestId: msg.requestId,
                  error,
                });
              }
            }
          }
        }, msg.type === "rollback-hunk" ? "Rollback" : msg.type.startsWith("unstage") ? "Unstaging Files" : "Staging Files", { keepDocuments: true });
        break;

      case "open-exclude-file": {
        try {
          const excludePath = await this._gitService.openExcludeFile();
          const doc = await vscode.workspace.openTextDocument(excludePath);
          await vscode.window.showTextDocument(doc);
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Open exclude file failed: ${e.message}`,
          );
        }
        break;
      }

      case "webview-focus":
        await vscode.commands.executeCommand(
          "setContext",
          "intellijGitFocus",
          msg.focused,
        );
        break;

      case "fetch-recent-commits": {
        try {
          // HEAD first (its message prefills an amend), then the targets
          // offered for amending a specific commit.
          const { commits: [head] } = await this._gitService.getLog({ maxCount: 1, branch: ["HEAD"] });
          const patterns = vscode.workspace
            ?.getConfiguration("intellijGit")
            .get<string[]>("protectedBranches", ["master", "main"]);
          const targets = head
            ? await this._gitService.getAmendSpecificTargets(Array.isArray(patterns) ? patterns : ["master", "main"])
            : [];
          const commits = head ? [head, ...targets] : [];
          const currentUser = await this._gitService.getCurrentUserIdent().catch(() => "");
          const amendMessage = await this._multiRootAmendMessage(msg.roots);
          this._postMessage({
            type: "recent-commits-loaded",
            requestId: msg.requestId,
            commits: commits.map((c, index) => ({
              hash: c.hash,
              subject: c.subject,
              date: c.authorDate,
              message: (index === 0 && amendMessage) || commitMessageText(c),
              author: c.authorEmail ? `${c.authorName} <${c.authorEmail}>` : c.authorName,
            })),
            currentUser,
          });
        } catch {
          this._postMessage({ type: "recent-commits-loaded", requestId: msg.requestId, commits: [], failed: true });
        }
        break;
      }

      case "commit-amend-specific": {
        let amendCommit: string | undefined;
        const created = await this._enqueueGitOp(async (): Promise<boolean> => {
          try {
            // The same changes as a commit: Commit All stages the tracked changes first, changelists
            // mode commits the included changes (partial ones from a temporary index).
            if (msg.commitAll) await this._stageTrackedChanges();
            const changes = await this._changesToCommit(this._gitService, this._changesOfRoot(this._gitService, msg.changes), msg.partial);
            await this._committed(this._gitService, () => this._gitService.createAmendFixup(msg.targetHash, msg.message, changes));
            amendCommit = (await this._gitService.headState()).hash;
          } catch (e: any) {
            this._postMessage({
              type: "commit-error",
              error: e?.message ?? String(e),
            });
            vscode.window.showErrorMessage(
              `Amend specific commit failed: ${e?.message ?? e}`,
            );
            return false;
          }
          this._postMessage({ type: "commit-success" });
          try {
            await this._refreshState();
          } catch (e: any) {
            this._postMessage({
              type: "error",
              message: `Fixup commit succeeded, but refreshing status failed: ${e?.message ?? e}`,
            });
          }
          return true;
        }, "Commit changes");
        if (!created) break;
        // Show prompt outside the queue so it doesn't block other ops
        const choice = await vscode.window.showInformationMessage(
          `Created "amend!" fixup commit. Run interactive rebase with --autosquash to apply?`,
          "Run Rebase --autosquash",
          "Later",
        );
        if (choice === "Run Rebase --autosquash") {
          await this._enqueueGitOp(async () => {
            try {
              // GitAmendSpecificCommitSquasher: the amend! commit just created is squashed into its
              // target only (InMemoryRebaseOperations.squash of [amend, target]), not every
              // fixup!/squash!/amend! commit of the branch as `rebase --autosquash` would.
              if (!amendCommit) throw new Error("The amend! commit was not found");
              await this._gitService.squashIntoCommit(msg.targetHash, amendCommit, { useFixupMessage: true });
              vscode.window.showInformationMessage("Rebase completed");
              // Already running inside _gitOpChain. Calling refresh() here
              // would enqueue behind this task and deadlock the queue.
              await this._refreshState(true, true);
            } catch (e: any) {
              vscode.window.showErrorMessage(
                `Autosquash rebase failed: ${e.message}`,
              );
            }
          }, "Git rebase");
        }
        break;
      }

      // ── Changelist management ──

      case "fetch-changelists": {
        this._postMessage({
          type: "changelists-loaded",
          changelists: this._getChangelistManager().getAll(),
        });
        break;
      }

      case "create-changelist": {
        this._getChangelistManager().create(msg.name);
        this._postMessage({
          type: "changelists-loaded",
          changelists: this._getChangelistManager().getAll(),
        });
        break;
      }

      case "remove-changelist": {
        this._getChangelistManager().remove(msg.id);
        this._postMessage({
          type: "changelists-loaded",
          changelists: this._getChangelistManager().getAll(),
        });
        break;
      }

      case "rename-changelist": {
        this._getChangelistManager().rename(msg.id, msg.name);
        this._postMessage({
          type: "changelists-loaded",
          changelists: this._getChangelistManager().getAll(),
        });
        break;
      }

      case "move-to-changelist": {
        this._getChangelistManager().moveFile(msg.filePath, msg.changelistId);
        this._postMessage({
          type: "changelists-loaded",
          changelists: this._getChangelistManager().getAll(),
        });
        break;
      }

      case "set-default-changelist": {
        this._getChangelistManager().setDefault(msg.id);
        this._postMessage({
          type: "changelists-loaded",
          changelists: this._getChangelistManager().getAll(),
        });
        break;
      }

      case "fetch-amend-commit": {
        // EditedCommitNode: the files of the commit being amended.
        try {
          const files = await this._gitService.getCommitFiles(msg.hash);
          this._postMessage({ type: "amend-commit-loaded", hash: msg.hash, files });
        } catch (e: any) {
          this._postMessage({
            type: "amend-commit-loaded", hash: msg.hash, files: [], error: e?.message ?? String(e),
          });
        }
        break;
      }

      case "fetch-commit-options-info": {
        const [hasCommitHooks, currentUser] = await Promise.all([
          this._gitService.hasCommitHooks().catch(() => false),
          this._gitService.getCurrentUserIdent().catch(() => ""),
        ]);
        this._postMessage({ type: "commit-options-info", hasCommitHooks, currentUser });
        break;
      }

      case "fetch-ignored-files": {
        try {
          const files = await this._gitService.getIgnoredFiles();
          this._postMessage({
            type: "ignored-files-loaded", files, requestId: msg.requestId,
          });
        } catch (e: any) {
          this._postMessage({
            type: "ignored-files-loaded",
            files: [],
            requestId: msg.requestId,
            error: e?.message ?? String(e),
          });
        }
        break;
      }

      case "rollback-unstaged": {
        // StagingAreaOperationAction.performStageOperation: no confirmation;
        // a failure is reported as stage.revert.error.title.
        await this._enqueueGitOp(async () => {
          try {
            // IntelliJ GitRevertOperation: only unstaged changes of tracked files are discarded;
            // the index (staged part) is kept. Read with the documents saved (performStageOperation
            // saves them first): an unsaved change the view lists is one of them.
            const unstaged = new Set(
              (await this._gitService.getStatus({ untracked: false })).unstaged
                .filter((file) => file.status !== "conflicted" && file.status !== "untracked")
                .map((file) => file.path),
            );
            const paths = msg.paths.filter((filePath) => unstaged.has(filePath));
            if (paths.length === 0) {
              vscode.window.showInformationMessage("Nothing to rollback.");
              return;
            }
            await this._gitService.revertUnstagedFiles(paths);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Failed to Rollback Files: ${e?.message ?? e}`);
          } finally {
            await this._refreshState();
          }
        }, "Rollback");
        break;
      }

      case "merge-conflict":
        // GitChangesViewNodeAction.handleDoubleClick: the merge window for one file.
        await this._mergeHandlers?.showMergeWindow(this._gitService, msg.path);
        await this._refreshState();
        break;

      case "resolve-conflicts":
        await this._mergeHandlers?.showConflicts(this._gitService, msg.paths);
        break;

      case "stash-with-options":
        await this._enqueueGitOp(async () => {
          try {
            await stashWithOptions(this._gitService, msg.message, msg.keepIndex, msg.includeUntracked);
          } finally {
            await this._refreshState(false, true);
          }
        }, "Git stash");
        break;

      case "unstash-with-options":
        await this._enqueueGitOp(async () => {
          try {
            await unstashWithOptions(this._gitService, msg.index, msg.hash, msg);
          } finally {
            await this._refreshState(false, true);
          }
        }, "Git unstash");
        break;


      case "stage-without-content":
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.stageWithoutContent(msg.paths);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Failed to Stage Files: ${e?.message ?? e}`);
          } finally {
            await this._refreshState();
          }
        }, "Staging Files");
        break;

      case "stash-files":
        await this._enqueueGitOp(async () => {
          try {
            // Stash Silently keeps untracked files; Stash Files stashes them too.
            await this._gitService.stashPush(undefined, msg.paths, !!msg.paths?.length);
            vscode.window.showInformationMessage("Changes stashed");
          } catch (e: any) {
            vscode.window.showErrorMessage(`Failed to stash: ${e?.message ?? e}`);
          } finally {
            await this._refreshState(false, true);
          }
        }, "Git stash");
        break;

      case "compare-three-versions":
        await vscode.commands.executeCommand(
          "intellijGit.compareThreeVersions",
          vscode.Uri.file(path.join(this._gitService.workspaceRoot, msg.filePath)),
        );
        break;

      case "show-file-history":
        await vscode.commands.executeCommand(
          "intellijGit.showFileHistory",
          msg.filePath,
          this._gitService.workspaceRoot,
        );
        break;

      case "open-files-in-editor": {
        // EditSource opens every selected file; the last one keeps focus.
        try {
          for (const filePath of [...new Set(msg.paths)]) {
            await vscode.commands.executeCommand(
              "vscode.open",
              vscode.Uri.file(path.join(this._gitService.workspaceRoot, filePath)),
              { preview: false },
            );
          }
        } catch (e: any) {
          vscode.window.showErrorMessage(`Open file failed: ${e?.message ?? e}`);
        }
        break;
      }

      case "commit-all-changed":
        await vscode.commands.executeCommand("setContext", "intellijGit.commitAllEnabled", msg.enabled);
        break;

      case "delete-files": {
        const paths = [...new Set(msg.paths)];
        if (paths.length === 0) break;
        const confirm = await vscode.window.showWarningMessage(
          paths.length === 1 ? `Delete ${paths[0]}?` : `Delete ${paths.length} files?`,
          { modal: true },
          "Delete",
        );
        if (confirm !== "Delete") break;
        await this._enqueueGitOp(async () => {
          try {
            for (const filePath of paths) {
              const absPath = path.join(this._gitService.workspaceRoot, filePath);
              // Tracked files: git rm (index + disk); otherwise just the disk.
              const tracked = (
                await this._gitService
                  .gitAllowNonZero(["ls-files", "--", ...literalPathspecs([filePath])])
                  .catch(() => "")
              ).trim();
              if (tracked) {
                await this._gitService.git(["rm", "-f", "--", ...literalPathspecs([filePath])]);
              } else if (worktreeEntryExists(absPath)) {
                // lstat: a dangling symbolic link is deleted too; rmSync removes a link, not its target.
                worktreeFs.rmSync(this._gitService.workspaceRoot, absPath, { recursive: true, force: true });
              }
            }
          } catch (e: any) {
            vscode.window.showErrorMessage(`Delete failed: ${e?.message ?? e}`);
          } finally {
            await this._refreshState();
          }
        }, "Delete");
        break;
      }

      case "commit-file-dialog": {
        const message = await vscode.window.showInputBox({
          title: `Commit ${msg.path}`,
          prompt: "Commit message",
          ignoreFocusOut: true,
        });
        if (!message?.trim()) break;
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.git([
              "commit",
              "-o",
              "-m",
              message.trim(),
              "--",
              ...literalPathspecs([msg.path]),
            ]);
            this._postMessage({ type: "commit-success", preserveDraft: true });
            vscode.window.showInformationMessage(`Committed ${msg.path}`);
            await this._refreshState();
          } catch (e: any) {
            vscode.window.showErrorMessage(
              `Commit file failed: ${e?.message ?? e}`,
            );
          }
        }, "Commit changes");
        break;
      }

      case "new-changelist-dialog": {
        const name = await vscode.window.showInputBox({
          title: "New Changelist",
          prompt: "Changelist name",
          ignoreFocusOut: true,
        });
        if (!name?.trim()) break;
        this._getChangelistManager().create(name.trim());
        this._postMessage({
          type: "changelists-loaded",
          changelists: this._getChangelistManager().getAll(),
        });
        break;
      }

      case "edit-changelist-dialog": {
        const cl = this._getChangelistManager().getAll().find((c) => c.id === msg.id);
        if (!cl) break;
        const name = await vscode.window.showInputBox({
          title: "Rename Changelist",
          prompt: "New name",
          value: cl.name,
          ignoreFocusOut: true,
        });
        if (!name?.trim() || name.trim() === cl.name) break;
        this._getChangelistManager().rename(msg.id, name.trim());
        this._postMessage({
          type: "changelists-loaded",
          changelists: this._getChangelistManager().getAll(),
        });
        break;
      }

      case "shelve-file-dialog": {
        const name = await vscode.window.showInputBox({
          title: "Shelve Changes",
          prompt: "Shelf name (optional)",
          ignoreFocusOut: true,
        });
        if (name === undefined) break;
        await this._enqueueGitOp(async () => {
          try {
            await this._getShelfManager().shelveFiles(msg.filePaths, name, false, await this._shelfParts(msg.filePaths, msg.changelists));
            vscode.window.showInformationMessage(
              `Shelved ${msg.filePaths.length} file(s)`,
            );
          } catch (e: any) {
            vscode.window.showErrorMessage(`Shelve failed: ${e?.message ?? e}`);
          } finally {
            await this._refreshState(true);
          }
        }, "Shelve changes");
        break;
      }

      case "stash-file-dialog": {
        const message = await vscode.window.showInputBox({
          title: "Stash File",
          prompt: "Stash message (optional)",
          ignoreFocusOut: true,
        });
        if (message === undefined) break;
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.stashPush(
              message || undefined,
              msg.filePaths,
            );
            await this._refreshState(false, true);
            vscode.window.showInformationMessage("Stashed file(s)");
          } catch (e: any) {
            vscode.window.showErrorMessage(`Stash failed: ${e?.message ?? e}`);
          }
        }, "Git stash");
        break;
      }

      case "stash-all-dialog": {
        const message = await vscode.window.showInputBox({
          title: "Stash All Changes",
          prompt: "Stash message (optional)",
          ignoreFocusOut: true,
        });
        if (message === undefined) break;
        await this._enqueueGitOp(async () => {
          try {
            await this._gitService.stashPush(message || undefined);
            await this._refreshState(false, true);
            vscode.window.showInformationMessage("Changes stashed");
          } catch (e: any) {
            vscode.window.showErrorMessage(`Stash failed: ${e?.message ?? e}`);
          }
        }, "Git stash");
        break;
      }

      case "delete-changelist-dialog": {
        const cl = this._getChangelistManager()
          .getAll()
          .find((c) => c.id === msg.id);
        if (!cl) break;
        if (cl.isDefault) {
          vscode.window.showErrorMessage(
            "Cannot delete the default changelist.",
          );
          break;
        }
        const confirm = await vscode.window.showWarningMessage(
          `Delete changelist "${cl.name}"? Its files will be moved to the default changelist.`,
          { modal: true },
          "Delete",
        );
        if (confirm !== "Delete") break;
        this._getChangelistManager().remove(msg.id);
        this._postMessage({
          type: "changelists-loaded",
          changelists: this._getChangelistManager().getAll(),
        });
        break;
      }

      case "rename-shelf-dialog": {
        const entries = this._getShelfManager().getEntries();
        const entry = entries.find((s) => s.id === msg.id);
        if (!entry) break;
        const name = await vscode.window.showInputBox({
          title: "Rename Shelf",
          prompt: "New name",
          value: entry.name,
          ignoreFocusOut: true,
        });
        if (!name?.trim() || name.trim() === entry.name) break;
        await this._enqueueGitOp(async () => {
          try {
            this._getShelfManager().renameEntry(msg.id, name.trim());
            await this._refreshState(true);
          } catch (e: any) {
            vscode.window.showErrorMessage(
              `Rename shelf failed: ${e?.message ?? e}`,
            );
          }
        });
        break;
      }

      case "delete-shelf-files":
        await this._enqueueGitOp(async () => {
          try {
            this._getShelfManager().deleteFiles(msg.id, msg.filePaths);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Delete shelf failed: ${e?.message ?? e}`);
          }
          await this._refreshState(true);
        });
        break;

      case "create-shelf-patch": {
        try {
          const manager = this._getShelfManager();
          const entry = manager.getEntry(msg.id);
          if (!entry) break;
          if (msg.output === "dialog") {
            // CreatePatchFromChangesAction$Dialog: the patch is named after the shelved list.
            const root = this._gitService.workspaceRoot;
            const directory = CommitPanelProvider._patchDirectory && fs.existsSync(CommitPanelProvider._patchDirectory)
              ? CommitPanelProvider._patchDirectory : root;
            this._postMessage({
              type: "local-patch-settings", filePaths: msg.filePaths ?? [], file: suggestPatchFile(directory, entry.name),
              basePath: root, toClipboard: CommitPanelProvider._patchToClipboard, shelfId: msg.id,
            });
            break;
          }
          await vscode.env.clipboard.writeText(patchClipboardText(await manager.createPatch(msg.id, msg.filePaths)));
          vscode.window.showInformationMessage("Patch copied to clipboard");
        } catch (e: any) {
          vscode.window.showErrorMessage(`Error creating patch: ${e?.message ?? e}`);
        }
        break;
      }

      case "save-shelf-patch": {
        CommitPanelProvider._patchToClipboard = msg.toClipboard;
        try {
          const patch = await this._getShelfManager().createPatch(msg.id, msg.filePaths, msg.reverse);
          if (msg.toClipboard) {
            await vscode.env.clipboard.writeText(patchClipboardText(patch));
            vscode.window.showInformationMessage("Patch copied to clipboard");
            break;
          }
          const file = path.resolve(this._gitService.workspaceRoot, msg.file);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, encodePatchFile(patch, msg.encoding));
          CommitPanelProvider._patchDirectory = path.dirname(file);
          const reveal = process.platform === "darwin" ? "Reveal in Finder" : process.platform === "win32" ? "Show in Explorer" : "Open Containing Folder";
          const choice = await vscode.window.showInformationMessage(`Successfully created patch ${file}`, reveal);
          if (choice === reveal) await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(file));
        } catch (e: any) {
          vscode.window.showErrorMessage(`Error creating patch: ${e?.message ?? e}`);
        }
        break;
      }

      case "delete-shelf-dialog": {
        // DropShelfAction: no confirmation; the list goes to "Recently Deleted"
        // and showUndoDeleteNotification offers Undo.
        await this._enqueueGitOp(async () => {
          const manager = this._getShelfManager();
          const name = manager.getEntry(msg.id)?.name ?? "";
          let originalDate: number | undefined;
          try {
            originalDate = manager.deleteShelf(msg.id);
            await this._refreshState(true);
          } catch (e: any) {
            vscode.window.showErrorMessage(
              `Delete shelf failed: ${e?.message ?? e}`,
            );
            return;
          }
          if (originalDate === undefined) return;
          // VcsBundle shelve.delete.successful.message / shelve.delete.changelist.name.message.
          void vscode.window.showInformationMessage(`The '${name}' changelist deleted from shelf successfully`, "Undo").then(async (choice) => {
            if (choice !== "Undo") return;
            await this._enqueueGitOp(async () => {
              try {
                manager.restoreEntry(msg.id, originalDate);
              } catch (e: any) {
                vscode.window.showWarningMessage(`Undo Shelf Deletion: ${e?.message ?? e}`);
              }
              await this._refreshState(true);
            });
          });
        });
        break;
      }

      case "apply-patch-browse": {
        const pending = this._pendingPatch;
        if (!pending) break;
        // VcsBundle patch.apply.select.title.
        const uris = await vscode.window.showOpenDialog({
          canSelectMany: false,
          canSelectFiles: true,
          defaultUri: pending.path ? vscode.Uri.file(pending.path) : vscode.Uri.file(pending.service.workspaceRoot),
          title: "Select Patch File",
          filters: { Patches: ["patch", "diff"] },
        });
        if (!uris?.length) break;
        let error: string | undefined;
        try {
          // The patch's bytes: the patched files' own encodings and line ends.
          pending.content = fs.readFileSync(uris[0].fsPath);
        } catch (e: any) {
          pending.content = Buffer.alloc(0);
          error = `Cannot read patch ${path.basename(uris[0].fsPath)}: ${e?.message ?? e}`;
        }
        // Another patch: the changed directories of the previous one no longer apply.
        pending.original = undefined;
        pending.paths = undefined;
        pending.path = uris[0].fsPath;
        this._postMessage(this._applyPatchDialogMessage(error));
        break;
      }

      case "apply-patch-preview": {
        const pending = this._pendingPatch;
        if (!pending) break;
        const root = pending.service.workspaceRoot;
        const pairs = msg.paths.flatMap((filePath) => {
          const preview = patchPreview(root, pending.content, filePath);
          if (!preview) return [];
          const key = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
          GitFileContentProvider.virtualContent.set(`${key}:before`, preview.before);
          GitFileContentProvider.virtualContent.set(`${key}:after`, preview.after);
          return [[
            filePath,
            GitFileContentProvider.createUri(filePath, `__virtual__:${key}:before`, root),
            GitFileContentProvider.createUri(filePath, `__virtual__:${key}:after`, root),
          ] as const];
        });
        if (pairs.length === 1) {
          // VcsBundle patch.apply.before.patch.label.text / after.patch.
          await executeDiff(pairs[0][1], pairs[0][2], `${path.basename(pairs[0][0])} (Before patch ↔ After patch)`);
        } else if (pairs.length > 1) {
          await vscode.commands.executeCommand("vscode.changes", "Apply Patch",
            pairs.map(([filePath, before, after]) => [vscode.Uri.file(path.join(root, filePath)), before, after]));
        }
        break;
      }

      case "apply-patch-cancel":
        this._pendingPatch = undefined;
        break;

      case "apply-patch-paths":
        await this._changePatchPaths(msg.paths, msg.action);
        break;

      case "apply-patch-ok": {
        const pending = this._pendingPatch;
        if (!pending) break;
        this._pendingPatch = undefined;
        let conflicts: string[] = [];
        await this._enqueueGitOp(async () => {
          try {
            conflicts = await applyPatchFiles(pending.service, pending.content, msg.paths);
            // VcsBundle patch.apply.success.applied.text.
            if (conflicts.length === 0) vscode.window.showInformationMessage("Patch successfully applied");
          } catch (e: any) {
            // A failure to restore the staged state after a --3way merge still leaves conflicts to resolve.
            if (Array.isArray(e?.conflicts)) conflicts = e.conflicts;
            // VcsBundle patch.apply.notification.title.
            vscode.window.showErrorMessage(`Apply patch: ${e?.message ?? e}`);
          } finally {
            await this._refreshState(true);
          }
        }, "Apply patch");
        if (conflicts.length > 0) await this._mergeHandlers?.showConflicts(pending.service, conflicts);
        break;
      }

      case "unshelve-changes":
        // Unshelve Changes dialog, Vcs.Shelf.UnshelveChanges / UnshelveChangesAndRemove.
        await this._enqueueGitOp(async () => {
          try {
            await this._getShelfManager().unshelve(msg.id, msg.removeFromShelf, msg.filePaths);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Unshelve failed: ${e?.message ?? e}`);
          } finally {
            await this._refreshState(true);
          }
        }, "Unshelve");
        break;

      case "revert-resolved": {
        const uris = msg.paths.map((filePath) => vscode.Uri.file(path.join(this._gitService.workspaceRoot, filePath)));
        await vscode.commands.executeCommand("intellijGit.revertResolved", uris[0], uris);
        break;
      }

      case "open-staging-area-help":
        // HelpManager.invokeHelp: JetBrains web help by topic id.
        await vscode.env.openExternal(vscode.Uri.parse("https://www.jetbrains.com/help/idea/?reference.VersionControl.Git.StagingArea"));
        break;

      case "show-local-history": {
        const uri = vscode.Uri.file(path.join(this._gitService.workspaceRoot, msg.path));
        await vscode.window.showTextDocument(uri, { preview: true });
        await vscode.commands.executeCommand("files.openTimeline");
        break;
      }

      case "changelist-create": {
        // NewEditChangelistPanel (AddChangeListAction): name, comment, "Set active".
        const manager = this._getChangelistManager();
        if (manager.getAll().some((list) => list.name === msg.name)) {
          vscode.window.showErrorMessage("A changelist with that name already exists");
          break;
        }
        const list = manager.create(msg.name, msg.comment);
        for (const filePath of msg.filePaths ?? []) manager.moveFile(filePath, list.id);
        if (msg.setActive) manager.setDefault(list.id);
        this._postMessage({ type: "changelists-loaded", changelists: manager.getAll() });
        break;
      }

      case "changelist-edit": {
        const manager = this._getChangelistManager();
        if (manager.getAll().some((list) => list.name === msg.name && list.id !== msg.id)) {
          vscode.window.showErrorMessage("A changelist with that name already exists");
          break;
        }
        manager.edit(msg.id, msg.name, msg.comment);
        if (msg.setActive) manager.setDefault(msg.id);
        this._postMessage({ type: "changelists-loaded", changelists: manager.getAll() });
        break;
      }

      case "changelist-move-lines": {
        // PartialLocalLineStatusTracker.moveToChangelist. Not while an operation freezes the local
        // changes: the lines the dialog names may be the operation's (isFreezedWithNotification).
        if (this._isFrozenWithNotification()) break;
        const guard = freezeSnapshot(this._lockRoots());
        const manager = this._getChangelistManager();
        let target = msg.changelistId ?? manager.getAll().find((list) => list.name === msg.newName)?.id;
        if (!target && msg.newName) target = manager.create(msg.newName).id;
        if (!target) break;
        // A file not listed yet goes to its changelist first.
        if (!manager.getAll().some((list) => list.files.includes(msg.filePath))) manager.moveFile(msg.filePath, manager.ownerOf(msg.filePath));
        // The file's changelists now (the one resolve), then the dialog's ranges — brought to the
        // current HEAD version — go to the target. I3: bringing them to HEAD waits again; the file's
        // tracker state (or its document) changed meanwhile makes the resolve stale: worked out
        // again from the newer state, never recorded over it.
        let frozen = false;
        for (let attempt = 1; ; attempt++) {
          const resolved = await this._resolveFile(manager, msg.filePath, undefined, undefined, guard).catch((error) => {
            if (error instanceof FrozenWhileReadingError) return undefined;
            if (error instanceof ChangedWhileResolvingError) return null;
            throw error;
          });
          if (!unchangedSince(guard)) {
            frozen = true;
            break;
          }
          if (resolved === null) {
            void vscode.window.showWarningMessage("Nothing was moved: the changed lines were changed meanwhile.");
            break;
          }
          if (!resolved) break;
          // The dialog's ranges were made of an earlier HEAD version: it is read with the file's
          // encoding, as the current one is (a Latin-1 line read as UTF-8 would not be found again).
          const moved = await migrateRangeKeysFromGit(resolved.service, msg.ranges, resolved.head, resolved.decoder);
          const state = moveRangesInState(resolved.ranges, resolved.owner, resolved.lists, moved, target, resolved.head.base);
          if (!unchangedSince(guard)) {
            frozen = true;
            break;
          }
          if (!resolved.stillCurrent()) {
            if (attempt < 3) continue;
            void vscode.window.showWarningMessage("Nothing was moved: the changed lines were changed meanwhile.");
            break;
          }
          // Ranges of the dialog that are not there any more (changed, committed meanwhile) are not
          // moved: the user is told, rather than shown a move that did nothing.
          const found = matchRangeKeys(resolved.ranges, moved).filter(Boolean).length;
          if (found < msg.ranges.length) {
            void vscode.window.showWarningMessage(found === 0
              ? "Nothing was moved: the changed lines were changed meanwhile."
              : "Some of the changed lines were changed meanwhile and were not moved.");
          }
          if (state.owner !== resolved.owner) manager.moveFile(msg.filePath, state.owner);
          manager.setRangeAssignments(msg.filePath, state.records);
          break;
        }
        if (frozen) {
          this._isFrozenWithNotification();
          break;
        }
        if (msg.setActive) manager.setDefault(target);
        await this._updatePartialChangelists(manager, undefined, guard);
        this._postMessage({ type: "changelists-loaded", changelists: manager.getAll() });
        break;
      }

      case "changelist-move-files": {
        // MoveChangesToAnotherListAction: an existing list, or a new one by name.
        const manager = this._getChangelistManager();
        let target = msg.changelistId ?? manager.getAll().find((list) => list.name === msg.newName)?.id;
        if (!target && msg.newName) target = manager.create(msg.newName).id;
        if (!target) break;
        // A file with lines in several changelists: only the selected changelists' ranges move
        // (ChangeListChange → the tracker's moveToChangelist). They are resolved with the open
        // document's text (the tracker's ranges are the document's), and not while an operation
        // freezes the local changes — the text is then the operation's (a stash's clean file), and
        // resolving it would drop the lines' changelists (isFreezedWithNotification, as Move Lines).
        // Moving whole files needs no resolve: it goes on during a freeze, as in IntelliJ.
        const partial = (filePath: string) => !!ownEntry(msg.changelists, filePath)?.length && !CommitPanelProvider.stagingAreaEnabled() && manager.rangeAssignments(filePath).length > 0;
        let frozen = msg.filePaths.some(partial) && this._isFrozenWithNotification();
        const guard = freezeSnapshot(this._lockRoots());
        let movedRanges = false;
        for (const filePath of msg.filePaths) {
          if (!partial(filePath)) {
            manager.moveFile(filePath, target);
            continue;
          }
          if (frozen) continue;
          let part: ChangelistPart | undefined;
          try {
            // The file's live text (its open document's): read again by each attempt of the resolve.
            part = await this._changelistPart(filePath, ownEntry(msg.changelists, filePath), { guard });
          } catch (error) {
            if (error instanceof FrozenWhileReadingError) {
              frozen = true;
              this._isFrozenWithNotification();
              continue;
            }
            // Not known which lines are whose: nothing of the file is moved (never all of it instead).
            void vscode.window.showErrorMessage(`${filePath} was not moved: ${error instanceof Error ? error.message : String(error)}`);
            continue;
          }
          // I3: after the last wait (the file, HEAD), an operation that froze the changes since makes the read the operation's.
          if (!unchangedSince(guard)) {
            frozen = true;
            this._isFrozenWithNotification();
            continue;
          }
          // I3: the resolve is checked again right before what is derived from it is recorded (its
          // own check is at its end; a move of the file's lines may have run since).
          if (part && !part.resolved.stillCurrent()) {
            void vscode.window.showWarningMessage(`${filePath} was not moved: its changed lines were changed meanwhile.`);
            continue;
          }
          if (!part) {
            manager.moveFile(filePath, target);
            continue;
          }
          const { resolved } = part;
          const state = moveRangesInState(resolved.ranges, resolved.owner, resolved.lists, part.picked, target, resolved.head.base);
          if (state.owner !== resolved.owner) manager.moveFile(filePath, state.owner);
          manager.setRangeAssignments(filePath, state.records);
          movedRanges = true;
        }
        if (msg.setActive) manager.setDefault(target);
        if (movedRanges) await this._updatePartialChangelists(manager, undefined, guard);
        this._postMessage({ type: "changelists-loaded", changelists: manager.getAll() });
        break;
      }

      case "rollback-changes":
        // RollbackWorker: tracked files get their HEAD content back; added
        // files are unversioned, or deleted with "Delete local copies".
        await this._enqueueGitOp(async () => {
          try {
            // A file with lines in several changelists loses only the selected changelists' lines
            // (RollbackWorker.revertPartialChanges); the other files are rolled back whole.
            const whole: string[] = [];
            for (const filePath of msg.paths) {
              if (!(await this._rollbackChangelistPart(filePath, ownEntry(msg.changelists, filePath)))) whole.push(filePath);
            }
            const { staged } = await this._gitService.getStatus({ untracked: false });
            const added = new Set(staged.filter((file) => file.status === "added").map((file) => file.path));
            const keep = whole.filter((filePath) => added.has(filePath) && !msg.deleteAdded);
            if (keep.length > 0) await this._gitService.unstageFiles(keep);
            for (const filePath of whole.filter((candidate) => !keep.includes(candidate))) {
              await this._gitService.revertFile(filePath);
            }
          } catch (e: any) {
            vscode.window.showErrorMessage(`Rollback failed: ${e?.message ?? e}`);
          } finally {
            await this._refreshState();
          }
        }, "Rollback");
        break;

      case "restore-shelf":
        // ShelvedChanges.Restore.
        await this._enqueueGitOp(async () => {
          try {
            this._getShelfManager().restoreEntry(msg.id);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Restore shelf failed: ${e?.message ?? e}`);
          }
          await this._refreshState(true);
        });
        break;

      case "import-patches": {
        // ImportIntoShelfAction: a multi-file chooser of patch files.
        const uris = await vscode.window.showOpenDialog({
          canSelectMany: true,
          canSelectFiles: true,
          canSelectFolders: false,
          defaultUri: vscode.Uri.file(this._gitService.workspaceRoot),
          openLabel: "Import",
          title: "Import Patches",
          filters: { Patches: ["patch", "diff"] },
        });
        if (!uris?.length) break;
        await this._enqueueGitOp(async () => {
          try {
            const { failed } = this._getShelfManager().importPatches(uris.map((uri) => uri.fsPath));
            for (const file of failed) {
              vscode.window.showErrorMessage(`Import Patches: ${path.basename(file)} is not a patch`);
            }
          } catch (e: any) {
            vscode.window.showErrorMessage(`Import Patches failed: ${e?.message ?? e}`);
          }
          await this._refreshState(true);
        });
        break;
      }

      case "select-opened-file": {
        const uri = vscode.window.activeTextEditor?.document.uri;
        if (uri?.scheme !== "file") break;
        const relative = path.relative(this._gitService.workspaceRoot, uri.fsPath);
        if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) {
          this._postMessage({ type: "select-file-in-tree", path: relative.split(path.sep).join("/") });
        }
        break;
      }

      case "reveal-file": {
        const absPath = path.join(this._gitService.workspaceRoot, msg.path);
        try {
          await vscode.commands.executeCommand(
            "revealInExplorer",
            vscode.Uri.file(absPath),
          );
        } catch {
          // Fall back to opening
          await vscode.commands.executeCommand(
            "vscode.open",
            vscode.Uri.file(absPath),
          );
        }
        break;
      }

      case "commit-single-file": {
        if (!msg.message.trim()) {
          vscode.window.showErrorMessage("Commit message cannot be empty");
          break;
        }
        await this._enqueueGitOp(async () => {
          try {
            // `git commit -o -m <msg> -- <path>` commits ONLY the given path,
            // bypassing the index state of other files.
            await this._gitService.git([
              "commit",
              "-o",
              "-m",
              msg.message,
              "--",
              ...literalPathspecs([msg.path]),
            ]);
            this._postMessage({ type: "commit-success", preserveDraft: true });
            vscode.window.showInformationMessage(`Committed ${msg.path}`);
            await this._refreshState();
          } catch (e: any) {
            this._postMessage({
              type: "commit-error",
              error: e?.message ?? String(e),
            });
            vscode.window.showErrorMessage(
              `Commit file failed: ${e?.message ?? e}`,
            );
          }
        }, "Commit changes");
        break;
      }
    }
  }

  private async _loadFileDiff(
    filePath: string,
    staged: boolean,
    requestId?: number,
    error?: string,
  ): Promise<void> {
    let diff = "";
    try {
      diff = await this._gitService.getWorkingDiff(filePath, staged);
    } catch (e: any) {
      error = error ?? e?.message ?? String(e);
    }
    this._postMessage({
      type: "file-diff-loaded", filePath, staged, requestId, diff, error,
    });
  }

  private async _loadStatus(): Promise<void> {
    const project = this._multiRootProject();
    if (project) {
      await this._loadProjectStatus(project);
      return;
    }
    try {
      // Taken before the status is read: a status read while an operation froze the repository
      // (the local changes stashed by an Update, a checkout half done) changes no changelist.
      const roots = this._lockRoots();
      const snapshot = freezeSnapshot(roots);
      const status = await this._gitService.getStatus();
      for (const listener of this._statusListeners) {
        try { listener({ root: this._gitService.workspaceRoot, ...status }); }
        catch (error) { console.warn("[IntelliJ Git] Status listener failed:", error); }
      }
      const { staged } = status;
      const unstaged = [...status.unstaged, ...await this._unsavedChanges(this._gitService, status.unstaged)];
      if (!this._isCurrentContext()) return;
      const staging = CommitPanelProvider.stagingAreaEnabled();
      const frozen = !unchangedSince(snapshot);
      this._postFreezeReason(roots);
      // Frozen (ChangeListManagerImpl.freeze: updateRequestsQueue.pause): the changelists stay as
      // they were, the update comes when the freeze ends (_onFreezeChanged). The staging area's
      // tree is GitStageTracker's, which is not frozen: it is shown, its changelists are not kept.
      if (frozen && !staging) return;
      const scopes = this._scopes(this._gitService.workspaceRoot);
      this._postMessage({ type: "staged-files-updated", staged, unstaged, ...(scopes ? { scopes } : {}) });
      // Sync changelists with current files
      const allFiles = [
        ...new Set([...staged.map((f) => f.path), ...unstaged.map((f) => f.path)]),
      ];
      this._updateBadge(allFiles.length);
      if (frozen) return;
      this._getChangelistManager().pruneFiles(allFiles);
      this._getChangelistManager().assignUntracked(allFiles);
      if (!staging) await this._updatePartialChangelists(this._getChangelistManager(), undefined, snapshot);
      this._postMessage({
        type: "changelists-loaded",
        changelists: this._getChangelistManager().getAll(),
      });
    } catch (e: any) {
      this._postMessage({ type: "commit-status-error", message: e.message });
    }
  }

  /**
   * GitStageTracker.doUpdateState / GitChangeProvider (NonChangedHolder.feedBuilder): a tracked file
   * whose document has unsaved changes is modified in the working tree before Git sees it (an
   * untracked or ignored one is not). `unstaged`: Git's unstaged changes, which list a file once.
   */
  private async _unsavedChanges(service: GitService, unstaged: readonly FileChange[]): Promise<FileChange[]> {
    const listed = new Set(unstaged.map((file) => file.path));
    const candidates = new Set<string>();
    const documents = (vscode.workspace.textDocuments ?? []).filter((document) => document.isDirty && document.uri.scheme === "file");
    if (documents.length === 0) return [];
    let root: string;
    try {
      root = fs.realpathSync.native(service.workspaceRoot);
    } catch {
      return [];
    }
    for (const document of documents) {
      // VcsUtil.resolveSymlinkIfNeeded: saving a symbolic link's document changes the file it points to
      // (realpath(3): the JavaScript realpathSync takes a `..` in a link's target from its text).
      // A document whose file is gone is not one (VirtualFile.isValid).
      let file: string;
      try {
        file = fs.realpathSync.native(document.uri.fsPath);
      } catch {
        continue;
      }
      if (!isInside(file, root)) continue;
      const filePath = toPosix(path.relative(root, file));
      if (!listed.has(filePath)) candidates.add(filePath);
    }
    if (candidates.size === 0) return [];
    try {
      const tracked = await service.trackedAmong([...candidates]);
      return [...candidates].filter((filePath) => tracked.has(filePath))
        .map((filePath): FileChange => ({ path: filePath, status: "modified", staged: false }));
    } catch {
      return [];
    }
  }

  /**
   * Workspace folders below `base` as path prefixes: files outside them are
   * outside the project (VfsPresentationUtil.getFileBackgroundColor, Non-Project Files).
   */
  private _scopes(base: string): string[] | undefined {
    const folders = this._project?.()?.folders ?? [];
    if (folders.length === 0 || folders.some((folder) => !isInside(folder, base))) return undefined;
    return folders.map((folder) => toPosix(path.relative(base, folder)));
  }

  /** GitStageTracker with several roots: the status of every root, grouped by root in the view. */
  private async _loadProjectStatus(project: CommitProject): Promise<void> {
    const names = shortRootNames(project.roots);
    // ChangeListManager is the project's: an operation freezing any root freezes its changelists.
    const snapshot = freezeSnapshot(project.roots);
    const loaded = await Promise.all(project.roots.map(async (root, index) => {
      const service = project.service(root);
      try {
        const [{ staged, unstaged }, branch] = await Promise.all([service.getStatus(), this._branchText(service)]);
        return { root, index, staged, unstaged, unsaved: await this._unsavedChanges(service, unstaged), branch };
      } catch (error: any) {
        return { root, index, error: error?.message ?? String(error) };
      }
    }));
    const ok = loaded.filter((part): part is Extract<typeof part, { staged: FileChange[] }> => "staged" in part);
    for (const part of ok) {
      for (const listener of this._statusListeners) {
        try { listener({ root: part.root, staged: part.staged, unstaged: part.unstaged }); }
        catch (error) { console.warn("[IntelliJ Git] Status listener failed:", error); }
      }
    }
    if (!this._isCurrentContext()) return;
    if (ok.length === 0) {
      this._postMessage({ type: "commit-status-error", message: (loaded[0] as { error: string }).error });
      return;
    }
    const staged: FileChange[] = [];
    const unstaged: FileChange[] = [];
    for (const part of ok) {
      const prefix = this._rootPrefix(project, part.root);
      const inProject = (file: FileChange) => {
        const absolute = path.join(part.root, file.path).replace(/[\\/]+$/, "");
        // Files of a nested root are listed under it, not under the outer root; the
        // outer root keeps a submodule's own (gitlink) change.
        return !project.roots.some((other) => other !== part.root && isInside(other, part.root) &&
          (isInside(absolute, other) || (absolute === other && file.status === "untracked")));
      };
      const toView = (file: FileChange): FileChange => prefix
        ? { ...file, path: `${prefix}/${file.path}`, ...(file.oldPath ? { oldPath: `${prefix}/${file.oldPath}` } : {}) }
        : file;
      staged.push(...part.staged.filter(inProject).map(toView));
      unstaged.push(...[...part.unstaged, ...part.unsaved].filter(inProject).map(toView));
    }
    const roots: CommitRootInfo[] = ok.map((part) => ({
      path: this._rootPrefix(project, part.root),
      name: names.get(part.root) ?? path.basename(part.root),
      branch: part.branch,
      color: part.index,
    }));
    const staging = CommitPanelProvider.stagingAreaEnabled();
    const frozen = !unchangedSince(snapshot);
    this._postFreezeReason(project.roots);
    if (frozen && !staging) return;
    const scopes = this._scopes(project.base);
    this._postMessage({ type: "staged-files-updated", staged, unstaged, roots, ...(scopes ? { scopes } : {}) });
    this._updateBadge(new Set([...staged, ...unstaged].map((file) => file.path)).size);
    if (frozen) return;
    // The project's changelists (every root's, by view path), synced with each loaded root's files.
    for (const part of ok) {
      const files = [...new Set([...part.staged, ...part.unstaged, ...part.unsaved].map((file) => file.path))];
      const manager = this._changelistManagerOf(part.root);
      manager.pruneFiles(files);
      manager.assignUntracked(files);
    }
    const changelists = this._getChangelistManager();
    if (!staging) await this._updatePartialChangelists(changelists, undefined, snapshot);
    this._postMessage({ type: "changelists-loaded", changelists: changelists.getAll() });
  }

  /** CurrentBranchComponent: the branch, or the short hash of a detached HEAD. */
  private async _branchText(service: GitService): Promise<string | undefined> {
    const branch = await service.getCurrentBranch().catch(() => "");
    if (branch !== "HEAD") return branch || undefined;
    return (await service.git(["rev-parse", "--short", "HEAD"]).catch(() => "")).trim() || undefined;
  }

  /**
   * The view of the Commit view's container that holds the badge until the webview is first
   * shown: a webview view has no badge before it is resolved, and the status is read without it.
   */
  setBadgeHolder(holder: { badge?: vscode.ViewBadge }): void {
    this._badgeHolder = holder;
    this._showBadge();
  }

  private _updateBadge(count: number): void {
    this._badge = {
      value: count,
      tooltip: count === 0 ? "" : count === 1 ? "1 changed file" : `${count} changed files`,
    };
    this._showBadge();
  }

  /**
   * The activity bar adds up the badges of a container's views: the count is on the webview view
   * once it is resolved, else on the holder, and the other one shows 0. A webview view's badge set
   * to undefined keeps the number already shown; a badge of 0 is not drawn, so it clears the number.
   */
  private _showBadge(): void {
    const none = { value: 0, tooltip: "" };
    if (this._view) {
      if (this._badgeHolder) this._badgeHolder.badge = none;
      this._view.badge = this._badge;
    } else if (this._badgeHolder) {
      this._badgeHolder.badge = this._badge;
    }
  }

  private _postMessage(msg: ExtensionToWebviewMessage): void {
    // A message routed to one root answers with the view's path.
    const prefix = this._gitServiceContext.getStore()?.prefix;
    if (prefix && msg.type === "file-diff-loaded") msg = { ...msg, filePath: `${prefix}/${msg.filePath}` };
    if (!this._isCurrentContext()) {
      // The panel switched repositories while this commit ran. The shared
      // message box may still hold the committed draft, so report the result
      // tagged with its generation and let the webview clear only that draft.
      const context = this._gitServiceContext.getStore();
      if (msg.type === "commit-success" && !msg.preserveDraft && context && context.view === this._view) {
        this._view?.webview.postMessage({ ...msg, generation: context.generation });
      }
      return;
    }
    this._view?.webview.postMessage(msg);
  }

  private async _postOperationState(): Promise<void> {
    let opState = this._gitService.getOperationState();
    // The widget shows while any root of the project is in an operation.
    const project = this._multiRootProject();
    if (opState.type === "none" && project?.roots.includes(this._gitService.workspaceRoot)) {
      for (const root of project.roots) {
        const state = project.service(root).getOperationState();
        if (state.type !== "none") {
          opState = state;
          break;
        }
      }
    }
    this._postMessage({ type: "operation-state", state: opState });
  }

  private async _refreshState(
    includeShelves: boolean = false,
    includeStashes: boolean = false,
  ): Promise<void> {
    await this._loadStatus();
    try {
      await this._postOperationState();
    } catch (e: any) {
      this._postMessage({ type: "error", message: `Unable to refresh operation state: ${e?.message ?? e}` });
    }
    if (includeShelves) {
      try {
        this._postMessage({
          type: "shelves-loaded",
          shelves: this._shelfEntries(),
        });
      } catch (e: any) {
        this._postMessage({ type: "error", message: `Unable to refresh shelves: ${e?.message ?? e}` });
      }
    }
    if (includeStashes) {
      try {
        const entries = await this._stashEntries();
        this._postMessage({ type: "stash-list-loaded", entries });
      } catch (e: any) {
        this._postMessage({ type: "error", message: `Unable to refresh stashes: ${e?.message ?? e}` });
      }
    }
  }

  private _getHtml(webview: vscode.Webview): string {
    const nonce = getNonce();
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(
        this._extensionUri,
        "dist",
        "webview",
        "commit-panel",
        "index.js",
      ),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(
        this._extensionUri,
        "dist",
        "webview",
        "commit-panel",
        "index.css",
      ),
    );
    const codiconsUri = webview.asWebviewUri(
      vscode.Uri.joinPath(
        this._extensionUri,
        "dist",
        "webview",
        "codicons",
        "codicon.css",
      ),
    );

    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none';
    style-src ${webview.cspSource} 'unsafe-inline';
    font-src ${webview.cspSource};
    script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link href="${codiconsUri}" rel="stylesheet">
  <link href="${styleUri}" rel="stylesheet">
  <title>Commit</title>
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

/**
 * The files shown by editor tabs: text editors, diff editors (both sides), the merge editor (base,
 * both inputs and the result), custom editors and notebooks (and their diffs).
 */
export function* editorTabUris(groups: ReadonlyArray<{ readonly tabs: readonly vscode.Tab[] }>): Iterable<vscode.Uri> {
  const is = <T>(input: unknown, type: (new (...args: any[]) => T) | undefined): input is T => !!type && input instanceof type;
  for (const group of groups) {
    for (const tab of group.tabs) {
      const input = tab.input;
      if (is(input, vscode.TabInputText) || is(input, vscode.TabInputCustom) || is(input, vscode.TabInputNotebook)) yield input.uri;
      else if (is(input, vscode.TabInputTextDiff) || is(input, vscode.TabInputNotebookDiff)) {
        yield input.modified;
        yield input.original;
      } else if (isMergeInput(input)) {
        yield input.result;
        yield input.base;
        yield input.input1;
        yield input.input2;
      }
    }
  }
}

/**
 * The merge editor's tab input (TabInputTextMerge): a proposed API (tabInputTextMerge), so its class
 * is not in the extension API — the object VS Code gives the tab has its four files.
 */
function isMergeInput(input: unknown): input is { base: vscode.Uri; input1: vscode.Uri; input2: vscode.Uri; result: vscode.Uri } {
  if (!input || typeof input !== "object") return false;
  const candidate = input as Record<string, unknown>;
  return ["base", "input1", "input2", "result"].every((key) => {
    const uri = candidate[key] as { scheme?: unknown; fsPath?: unknown } | undefined;
    return !!uri && typeof uri.scheme === "string" && typeof uri.fsPath === "string";
  });
}

/** A file's saved text; undefined when there is no such file (other failures are passed on). */
/** The file's bytes as saved; undefined when there is no file. */
async function readSavedBytes(absolute: string): Promise<Buffer | undefined> {
  try {
    return await fs.promises.readFile(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT" || (error as NodeJS.ErrnoException)?.code === "ENOTDIR") return undefined;
    throw error;
  }
}

/**
 * The bytes a partial commit commits of a file (GitCheckinEnvironment.convertDocumentContentToBytesWithBOM,
 * kept byte for byte): HEAD's version with the included ranges (`edits`) taken from the saved file,
 * in HEAD's encoding. Every byte of HEAD outside those ranges stays, and the lines they put in are
 * the saved file's own bytes (encodeEditedLines); otherwise nothing is committed.
 */
async function partialCommitBytes(
  filePath: string, head: HeadVersion, saved: BlobText, content: string, edits: readonly FileRange[], action: "commit" | "shelve" | "create a patch of" = "commit",
): Promise<FaithfulBytes> {
  const done = { commit: "committed", shelve: "shelved", "create a patch of": "written" }[action];
  const refuse = (reason: string) => new LosslessContentError(
    `Cannot ${action} only some changes of ${filePath}: ${reason}. Nothing was ${done}; take the whole file, or reopen it with its encoding.`);
  const problem = head.problem ?? saved.problem;
  if (problem || !saved.decoded || (head.base !== NO_HEAD_BASE && !head.decoded)) throw refuse(problem ?? "its versions could not be read as bytes");
  // VS Code ends a line at a lone carriage return, Git and the ranges here do not.
  if (hasLoneCarriageReturn(head.text) || hasLoneCarriageReturn(saved.text)) throw refuse("it has a carriage return that does not end a line the same way everywhere");
  const base = head.decoded ?? { bytes: Buffer.alloc(0), text: "", codec: saved.decoded.codec };
  try {
    return await encodeEditedLines(base, content, edits, `${filePath}`, saved.decoded);
  } catch (error) {
    if (error instanceof LosslessContentError) throw refuse(error.message);
    throw error;
  }
}

/** The recorded ranges of a file are in more than one changelist (PartialLocalLineStatusTracker.hasPartialState). */
function hasPartialState(records: readonly ChangelistRangeAssignment[]): boolean {
  // Data saved before tracker states held only ranges of other changelists: partial.
  if (!records.some((range) => range.vcsLine2 !== undefined)) return records.length > 0;
  return new Set(records.map((range) => range.list)).size > 1;
}
