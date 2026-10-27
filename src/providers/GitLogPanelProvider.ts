import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import { AsyncLocalStorage } from "async_hooks";
import { CommitNotLastError, GitService, UpdateNotReadyError, type CheckoutOptions, type CheckoutResult, type PreservedLocalChanges } from "../git/GitService";
import { worktreeEntryExists } from "../git/worktreeEntries";
import { encodePatchFile, patchClipboardText } from "../git/patchFiles";
import { resolveFixedGitService } from "../git/GitServiceManager";
import { GraphBuilder } from "../git/GraphBuilder";
import { showRepositoryBrowser } from "./RepositoryBrowser";
import { GitFileContentProvider, executeDiff } from "./GitFileContentProvider";
import { clearPendingRebase, notifyConflicts, reportSequencerResult, setPendingRebase } from "./sequencerNotifications";
import { confirmStashClear, confirmStashDrop, stashWithOptions, unstashWithOptions } from "./stashDialogs";
import { withRepositoryLocks, withoutRepositoryLocks } from "../git/repositoryLock";
import { withFreezingLocks } from "../git/freeze";
import { getFromRevision } from "./getFromRevision";
import { diffBlocks } from "../git/selectionHistory";
import { FETCH_FAILED, FETCH_SUCCESSFUL, UPDATE_FAILED, gitOperationFailed, notifyError, notifySuccess, notifyUpdated, pushAndDescribe } from "../notifications";
import { CompareBranchesPanel } from "./CompareBranchesPanel";
import { BranchDiffPanel } from "./BranchDiffPanel";
import { getNonce } from "../utils/nonce";
import { resolveExtensionStoreDir } from "../git/GitPaths";
import { getFavoriteRefs, toggleFavoriteRef } from "../git/BranchFavorites";
import { confirmAbort } from "../abortConfirm";
import { joinRootLogs, type ProjectRoots } from "../git/projectRoots";
import { ambiguousCommit, hasCommitObject, messageCommitHashes, notOfThisLog } from "../git/commitMessageHashes";
import type { FileChange, PushRepositoryPreview } from "../types";
import { shortRootNames } from "./CommitPanelProvider";
import { clearVcsConsole, onVcsConsoleChanged, vcsConsoleEntries } from "../git/VcsConsole";
import { getCommitMessageHistory, saveCommitMessage } from "../git/commitMessageHistory";
import {
  WebviewToExtensionMessage,
  ExtensionToWebviewMessage,
  CommitInfo,
  LogFilter,
  GitDialogRequest,
  GitLogDateFormat,
} from "../types";

type WorkspaceRequestContext = {
  workspaceRoot: string;
  workspaceGeneration: number;
  viewGeneration: number;
  /**
   * Results that target whichever view is current rather than the webview
   * instance that asked. File history is requested right after the focus
   * command, which may resolve the view only while the history is loading.
   */
  anyView?: boolean;
};

type ActiveLogContext = WorkspaceRequestContext & {
  logGeneration: number;
  filterKey: string;
  /** Commits shown in the webview, its offset for the next page. */
  loadedCommitCount: number | null;
  /** Commits consumed from Git's paging: the hash match is not one of them. */
  gitSkip: number;
  hashMatch?: string;
  appendRequestId?: number;
};

/** Where a webview message acts: a repository, or refused (with the reason shown). */
type MessageRoute = { service?: GitService; refused?: string };

/** The repository that has the commits a message names; refused when they are in several. */
function routeByRoots(project: ProjectRoots, hashes: string[], roots: string[][]): MessageRoute {
  const all = [...new Set(roots.flat())];
  if (all.length > 1) {
    return { refused: ambiguousCommit(hashes.find((_, index) => roots[index].length > 1), all) };
  }
  return all.length === 1 ? { service: project.service(all[0]) } : {};
}

/** The dialogs whose answers act in the repository they were opened for (they carry its root). */
const ROOTED_DIALOG_MESSAGES = new Set<ExtensionToWebviewMessage["type"]>([
  "show-git-dialog", "reword-dialog", "squash-commits-dialog", "interactive-rebase-loaded", "push-preview-loaded",
  "patch-settings-dialog", "extract-changes-dialog", "autosquash-commit-dialog", "compare-commits-loaded",
]);

/**
 * How one repository's part of a branch operation ended (GitBranchOperation: markSuccessful,
 * markSkip, fatalError). A fatal error ends an operation of several roots; the roots that
 * succeeded before are offered `rollback` (GitBranchOperation.showFatalErrorDialogWithRollback).
 */
interface BranchRootOutcome {
  kind: "success" | "skipped" | "fatal";
  /** The fatal error's title ("Could not checkout X"). */
  title?: string;
  /** The fatal error's text; none when the user cancelled (fatalLocalChangesError). */
  error?: string;
  /** Undoes this repository's part (GitBranchOperation.rollback). */
  rollback?: () => Promise<void>;
  /** What HEAD was on before (the rollback proposal's "checkout back to …"). */
  previous?: string;
}

interface BranchOutcomeSink {
  outcome?: BranchRootOutcome;
  /** Earlier roots succeeded: a fatal error is shown with the rollback proposal, not on its own. */
  deferFatal: boolean;
}

/**
 * The branch operations GitBranchOperation runs root after root until a fatal error
 * (`while (hasMoreRepositories() && !fatalErrorHappened)`), with the texts of the rollback
 * proposal: "However, <operation> has succeeded for the following repositories:" and
 * "You may rollback (…) not to let branches diverge." (GitCheckoutOperation, GitDeleteBranchOperation,
 * GitDeleteTagOperation, GitMergeOperation). Rebases stop at the first root that fails too
 * (GitRebaseProcess), without a rollback.
 */
const CHECKOUT_ROLLBACK = {
  however: "checkout",
  rollback: (_name: string, previous: string) => `You may rollback (checkout back to ${previous}) not to let branches diverge.`,
  rollbackError: "Error during rollback",
};
const ROOT_BY_ROOT_OPERATIONS: Partial<Record<WebviewToExtensionMessage["type"], {
  however: string;
  rollback?: (name: string, previous: string) => string;
  rollbackError?: string;
}>> = {
  "checkout-branch": CHECKOUT_ROLLBACK,
  "checkout-revision": CHECKOUT_ROLLBACK,
  "checkout-and-update": CHECKOUT_ROLLBACK,
  "delete-branch": {
    however: "branch deletion",
    rollback: (name) => `You may rollback (recreate ${name} in these roots) not to let branches diverge.`,
    rollbackError: "Error during rollback of branch deletion",
  },
  "delete-tag": {
    however: "tag deletion",
    rollback: (name) => `You may rollback (recreate ${name} in these roots) not to let tags diverge.`,
    rollbackError: "Error during rollback of tag deletion",
  },
  "merge-branch": {
    however: "merge",
    rollback: () => "You may rollback (reset to the commit before merging) not to let branches diverge.",
    rollbackError: "Error during rollback",
  },
  "rebase-onto": { however: "rebase" },
  "checkout-and-rebase": { however: "rebase" },
};

/**
 * GitLocalChangesWouldBeOverwrittenDetector: the files of "Your local changes
 * to the following files would be overwritten" or "Entry 'x' not uptodate".
 */
export function localChangesOverwrittenBy(output: string): string[] {
  const files = new Set<string>();
  for (const match of output.matchAll(/Entry '(.+?)' (?:not uptodate|would be overwritten)/g)) files.add(match[1]);
  const list = /following files would be overwritten by [^\n]*:\n((?:\s+\S.*\n?)+)/.exec(output);
  for (const line of list?.[1].split("\n") ?? []) if (line.trim()) files.add(line.trim());
  return [...files];
}

/**
 * ShelveChangesManager.suggestPatchName: the commit message as a file name
 * (PathUtil.suggestFileName), numbered when the file exists.
 */
export function suggestPatchFile(directory: string, message: string): string {
  let name = message.trim().replace(/[\s<>:"/\\|?*\x00-\x1f]+/g, "_").replace(/^_+|_+$/g, "") || "unnamed";
  if (name.length > 90) name = name.slice(0, 90);
  for (let index = 0; ; index++) {
    const file = path.join(directory, `${name}${index ? `_${index}` : ""}.patch`);
    // lstat: a dangling symbolic link takes the name too (writing to it would create its target).
    if (!worktreeEntryExists(file)) return file;
  }
}

/** GitDropLogAction undo notification titles. */
const DROP_UNDO = { impossibleTitle: "Cannot undo drop", failedTitle: "Undo drop failed" };

/**
 * GitSquashedCommitsMessage.prettySquash: distinct messages joined by two
 * blank lines; a fixup!/squash!/amend! subject is dropped when its target is
 * among the squashed commits.
 */
export function prettySquashMessage(messages: string[]): string {
  const autosquash = /^(fixup|squash|amend)! (.+)/;
  const subjectOf = (message: string) => message.split("\n")[0];
  const subjects = new Set(messages.filter((message) => !autosquash.test(subjectOf(message))).map(subjectOf));
  const result = new Set<string>();
  for (const message of messages) {
    const target = autosquash.exec(subjectOf(message))?.[2];
    if (target !== undefined && subjects.has(target)) {
      const rest = message.includes("\n") ? message.slice(message.indexOf("\n") + 1).trim() : "";
      if (rest.trim()) result.add(rest);
    } else {
      result.add(message);
    }
  }
  return [...result].join("\n\n\n");
}

/**
 * The operation a serialized action of the log runs as, holding the repository's lock (IntelliJ's
 * activity names, GitBundle activity.name.*); undefined for the actions that do not take it:
 * - network actions — fetch, push, clone and remote changes (GitCommand.FETCH / PUSH / REMOTE /
 *   CLONE are READ commands: they do not change the working tree or the index), so a push that
 *   waits for the network or for credentials does not keep everything else waiting;
 * - patches written to a file (create-patch-from-commit…), which change nothing in the repository;
 * - actions that ask the user first and then run one Git operation that takes the lock itself
 *   (stash-all-dialog: GitService's stash queue);
 * - deleting branches and tags (delete-refs): only refs change, and IntelliJ runs
 *   GitDeleteBranchOperation / GitDeleteRemoteBranchOperation outside workingTreeChangeStarted; the
 *   remote branches' deletion is confirmed after the local ones are deleted, and is a push.
 * Every Git command that changes something takes the lock on its own anyway (GitService.git).
 * An action that holds it asks what it asks before changing anything without it
 * (withoutRepositoryLocks: _askBeforeOperation).
 */
const NO_OPERATION_LOCK = new Set<WebviewToExtensionMessage["type"]>([
  "quick-fetch", "push-tag", "push-all-tags", "quick-push", "execute-push", "execute-project-push",
  "push-define-remote", "push-up-to-commit", "delete-remote-branch", "add-remote", "remove-remote", "rename-remote",
  "set-remote-url", "clone-repo", "create-patch-from-commit", "create-patch-from-commits", "set-gpg-sign-commits",
  "set-gpg-signing-key", "stash-all-dialog", "delete-refs",
]);

export function logMessageActivity(type: WebviewToExtensionMessage["type"]): string | undefined {
  if (NO_OPERATION_LOCK.has(type)) return undefined;
  if (type.startsWith("stash-pop") || type.startsWith("stash-apply") || type.startsWith("unstash")) return "Git unstash";
  if (type.startsWith("stash")) return "Git stash";
  if (/abort/.test(type)) return `Git abort ${type.replace(/-abort$/, "")}`;
  if (/cherry-pick|apply-selected-changes/.test(type)) return "Git cherry-pick";
  if (/revert/.test(type)) return "Git revert";
  if (/rebase|reword|squash|fixup|drop|autosquash|extract|amend/.test(type)) return "Git rebase";
  if (/uncommit/.test(type)) return "Git undo commit";
  if (/reset/.test(type)) return "Git reset";
  if (/merge|accept-|complete-merge/.test(type)) return "Git merge";
  if (/pull|update/.test(type)) return "Git Update";
  if (/checkout|branch|refs/.test(type)) return "Git checkout";
  if (/tag/.test(type)) return "Git tag";
  if (/commit/.test(type)) return "Commit changes";
  if (/patch/.test(type)) return "Apply patch";
  return `Git ${type.replace(/-/g, " ")}`;
}

export class GitLogPanelProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "intellijGit.gitLog";
  /** GitShowExternalLogAction: a log of repositories outside the project (no branches pane, as IntelliJ's). */
  externalLog = false;
  private _view?: vscode.WebviewView;
  private _currentFilter: LogFilter = {};
  private _savedFilters: Map<string, LogFilter> = new Map();
  private _fileHistoryMode = false;
  private _activeWorkspaceRoot?: string;
  private _webviewReady = false;
  private _deferredMessages: ExtensionToWebviewMessage[] = [];
  private _gitOpChain: Promise<void> = Promise.resolve();
  private readonly _serviceContext = new AsyncLocalStorage<GitService>();
  /** The outcome of one repository's part of a branch operation of several roots (runBranchActionInRoots). */
  private readonly _branchOutcomes = new AsyncLocalStorage<BranchOutcomeSink>();
  private _workspaceGeneration = 0;
  private _viewGeneration = 0;
  private _historyGeneration = 0;
  private readonly _requestContext = new AsyncLocalStorage<WorkspaceRequestContext>();
  private _logGeneration = 0;
  private _branchGeneration = 0;
  private _branchSyncGeneration = 0;
  private _stashGeneration = 0;
  private _appendRequestSequence = 0;
  private _activeLogContext?: ActiveLogContext;
  private _project?: () => ProjectRoots | undefined;
  /**
   * A log of several roots: the roots of each commit shown, for its actions (VcsLogUtil.getRoot).
   * One hash can be a commit of several roots (clones, shared history).
   */
  private readonly _commitRoots = new Map<string, string[]>();
  /** The Git lookups of commits that route messages, pending (_routeInOrder). */
  private _lookups?: Promise<MessageRoute>;
  /** The repository the panel's branches and status follow within a log of several roots. */
  private _activeServiceRoot?: string;
  /** The open Update Project dialog's answer. */
  private _updateOptionsAnswer?: (answer: { method: "merge" | "rebase"; dontShowAgain: boolean } | undefined) => void;
  private readonly _serializedMessageTypes = new Set<
    WebviewToExtensionMessage["type"]
  >([
    "checkout-branch",
    "checkout-and-rebase",
    "create-branch",
    "delete-branch",
    "cherry-pick",
    "cherry-pick-multiple",
    "drop-commits",
    "squash-commits",
    "revert-commit",
    "revert-commits",
    "extract-changes-from-commit",
    "reset-to-commit",
    "create-tag",
    "rename-branch",
    "merge-branch",
    "rebase-onto",
    "set-upstream",
    "update-branch",
    "ignore-file",
    "stash-push",
    "stash-all-dialog",
    "stash-pop",
    "stash-apply",
    "stash-drop",
    "stash-clear",
    "uncommit",
    "reword-commit",
    "drop-commit",
    "fixup-commit",
    "squash-commit",
    "cherry-pick-continue",
    "cherry-pick-abort",
    "rebase-continue",
    "rebase-abort",
    "rebase-skip",
    "complete-merge",
    "merge-abort",
    "revert-abort",
    "delete-tag",
    "push-tag",
    "push-all-tags",
    "create-annotated-tag",
    "new-tag-at-commit",
    "quick-fetch",
    "quick-pull",
    "quick-push",
    "add-remote",
    "remove-remote",
    "rename-remote",
    "set-remote-url",
    "accept-theirs",
    "accept-yours",
    "push-up-to-commit",
    "create-patch-from-commit",
    "create-patch-from-commits",
    "execute-interactive-rebase",
    "execute-push",
    "execute-project-push",
    "push-define-remote",
    "merge-branch-with-strategy",
    "pull-with-options",
    "reset-to-commit-with-mode",
    "commit-signed",
    "set-gpg-sign-commits",
    "set-gpg-signing-key",
    "clone-repo",
    "submodule-add",
    "submodule-update",
    "submodule-sync",
    "worktree-add",
    "worktree-remove",
    "apply-patch-file",
    "apply-selected-changes",
    "extract-selected-changes",
    "drop-selected-changes",
    "autosquash-commit",
    "autosquash-rollback",
    "commit-amend-specific",
    "delete-remote-branch",
    "new-branch-from-branch",
    "new-branch-from-commit",
    "rename-branch-dialog",
    "create-branch-dialog",
    "checkout-and-update",
    "update-branches",
    "delete-refs",
    "new-worktree-from-ref",
    "create-tag-with-options",
    "create-branch-with-options",
    "reset-head-with-mode",
    "rebase-with-options",
    "checkout-revision",
    "stash-with-options",
    "unstash-with-options",
  ]);

  constructor(
    private readonly _extensionUri: vscode.Uri,
    private readonly _gitServiceProxy: GitService,
    private readonly _resolveCurrentGitService?: () => GitService,
  ) {
    this._syncWorkspaceRootState(false);
    // The Compare panes' Log actions run in their repository like the Log's.
    CompareBranchesPanel.logActionHandler = (msg, service) => this._handleMessage(msg, service);
  }

  private get _gitService(): GitService {
    return (
      this._serviceContext.getStore() ??
      resolveFixedGitService(this._gitServiceProxy)
    );
  }

  private _getCurrentWorkspaceService(): GitService {
    return this._resolveCurrentGitService?.() ?? resolveFixedGitService(this._gitServiceProxy);
  }

  /** The workspace's Git roots: with several, one log shows them all (VcsLogManager of the project). */
  setProject(project: () => ProjectRoots | undefined): void {
    this._project = project;
  }

  /** The project when it has several roots; one root keeps the single repository log. */
  private _multiRootProject(): ProjectRoots | undefined {
    const project = this._project?.();
    return project && project.roots.length > 1 ? project : undefined;
  }

  /** The log's identity: the project directory when it shows several roots. */
  private _panelRoot(service: GitService): string {
    const project = this._multiRootProject();
    return project && project.roots.includes(service.workspaceRoot) ? project.base : service.workspaceRoot;
  }

  /**
   * The repository a message about commits acts in: a log of several roots runs a commit's
   * actions in its root (VcsLogUtil.getRoot / groupByRoot) — the one the message names
   * (`repositoryRoot`: the row's, the branches pane's or the dialog's), else the one repository
   * that has the commits it names. A repository that is not the log's, or a commit of several
   * repositories without the one meant, is refused rather than run in a guessed repository.
   */
  private _routeMessage(msg: WebviewToExtensionMessage, received: GitService): MessageRoute | Promise<MessageRoute> {
    const project = this._multiRootProject();
    if (!project) {
      // One repository: its rows carry no root, so a root names another (stale) repository.
      if (msg.repositoryRoot && path.resolve(msg.repositoryRoot) !== path.resolve(received.workspaceRoot)) return { refused: notOfThisLog(msg.repositoryRoot) };
      return {};
    }
    if (msg.repositoryRoot) {
      return project.roots.includes(msg.repositoryRoot) ? { service: project.service(msg.repositoryRoot) } : { refused: notOfThisLog(msg.repositoryRoot) };
    }
    // The changes of rows of several roots: each commit names its own (the handler routes them).
    if (msg.type === "fetch-commits-changes" && msg.roots) {
      const foreign = msg.roots.find((root) => root && !project.roots.includes(root));
      return foreign ? { refused: notOfThisLog(foreign) } : {};
    }
    // Go to Hash only selects a row (the webview picks it); it runs nothing.
    if (msg.type === "go-to-hash") return {};
    const hashes = messageCommitHashes(msg);
    const known = hashes.map((hash) => this._knownRootsOfCommit(project, hash));
    if (known.every((roots) => roots.length > 0)) return routeByRoots(project, hashes, known);
    // A commit the log does not show: each repository is asked.
    return Promise.all(hashes.map((hash, index) => known[index].length > 0 ? known[index] : this._lookUpRootsOfCommit(project, hash)))
      .then((roots) => routeByRoots(project, hashes, roots));
  }

  /**
   * The route of a message, taken at receipt like the repository it falls back to; behind a Git
   * lookup of an earlier message's commit it waits for that one, so the serialized operations
   * keep the order the messages arrived in.
   */
  private _routeInOrder(msg: WebviewToExtensionMessage, received: GitService): MessageRoute | Promise<MessageRoute> {
    const route = this._lookups
      ? this._lookups.then(() => this._routeMessage(msg, received))
      : this._routeMessage(msg, received);
    if (!(route instanceof Promise)) return route;
    const tracked = route.catch((error: unknown): MessageRoute => ({ refused: `Cannot run the action: ${error instanceof Error ? error.message : String(error)}` }));
    this._lookups = tracked;
    void tracked.then(() => {
      if (this._lookups === tracked) this._lookups = undefined;
    });
    return tracked;
  }

  /** The roots of the log whose rows (shown so far) have the commit. */
  private _knownRootsOfCommit(project: ProjectRoots, hash: string): string[] {
    const known = new Set<string>();
    for (const [commit, commitRoots] of this._commitRoots) {
      if (commit.startsWith(hash)) for (const root of commitRoots) if (project.roots.includes(root)) known.add(root);
    }
    return [...known];
  }

  /** The roots of the log that have the commit, asking each repository. */
  private async _lookUpRootsOfCommit(project: ProjectRoots, hash: string): Promise<string[]> {
    const found = await Promise.all(project.roots.map((root) =>
      hasCommitObject(project.service(root), hash).then((found) => (found ? root : undefined), () => undefined)));
    return found.filter((root): root is string => !!root);
  }

  /**
   * A file history's rows in a log of several roots: the commits of the file's repository, with it
   * (the same hash can be a row of another repository's history or of the Log).
   */
  private _historyRows(commits: CommitInfo[], service: GitService): CommitInfo[] {
    const root = this._rowRoot(service);
    if (!root) return commits;
    for (const commit of commits) this._addCommitRoot(commit.hash, root);
    return commits.map((commit) => ({ ...commit, root }));
  }

  /** The root a message for `service` names in a log of several roots (rows, answers, dialogs). */
  private _rowRoot(service: GitService = this._gitService): string | undefined {
    return this._multiRootProject()?.roots.includes(service.workspaceRoot) ? service.workspaceRoot : undefined;
  }

  /**
   * A refused message: the error, and the answer a request waits for (so the webview stops
   * waiting for details or changes that will not come).
   */
  private _refuseMessage(msg: WebviewToExtensionMessage, reason: string): void {
    if (msg.type === "fetch-commit-detail") {
      this._postMessage({ type: "commit-detail-error", hash: msg.hash, requestId: msg.requestId, message: reason });
      return;
    }
    if (msg.type === "fetch-commits-changes") {
      this._postMessage({ type: "commits-changes-error", requestId: msg.requestId, message: reason });
      return;
    }
    if (msg.type === "fetch-branches-containing") {
      this._postMessage({ type: "branches-containing-loaded", hash: msg.hash, branches: [] });
      return;
    }
    void vscode.window.showErrorMessage(reason);
  }

  private _addCommitRoot(hash: string, root: string): void {
    const roots = this._commitRoots.get(hash);
    if (!roots) this._commitRoots.set(hash, [root]);
    else if (!roots.includes(root)) roots.push(root);
  }

  /**
   * @param loadRepositoryState false when the caller loads the whole panel
   * itself (refresh); other callers only load their own data.
   */
  private _syncWorkspaceRootState(loadRepositoryState = true): void {
    const current = this._getCurrentWorkspaceService();
    const workspaceRoot = this._panelRoot(current);
    if (this._gitService.workspaceRoot !== current.workspaceRoot) return;
    if (workspaceRoot === this._activeWorkspaceRoot) {
      // A log of several roots stays; its branches and status follow the active repository.
      if (this._activeServiceRoot !== current.workspaceRoot) {
        this._activeServiceRoot = current.workspaceRoot;
        if (loadRepositoryState && this._view) {
          queueMicrotask(() => {
            this.refresh(false).catch((error) => {
              console.warn("[IntelliJ Git] Log refresh after repository switch failed:", error);
            });
          });
        }
      }
      return;
    }
    this._activeServiceRoot = current.workspaceRoot;
    this._commitRoots.clear();
    // The open dialogs belonged to the previous repository's view.
    this._cancelPendingAnswers();
    this._activeWorkspaceRoot = workspaceRoot;
    this._workspaceGeneration += 1;
    this._historyGeneration += 1;
    this._deferredMessages = [];
    this._logGeneration += 1;
    this._branchGeneration += 1;
    this._activeLogContext = undefined;
    this._currentFilter = {};
    this._fileHistoryMode = false;
    this._savedFilters = new Map();
    this._loadSavedFilters();
    // The sync can run inside an older request (e.g. after a slow fetch). The
    // generation has advanced regardless, so the webview must learn about it.
    this._requestContext.exit(() => {
      this._postMessage({ type: "loading", loading: false });
      this._postMessage({
        type: "git-log-repository-changed",
        workspaceRoot,
        generation: this._workspaceGeneration,
      });
      if (!loadRepositoryState || !this._view) return;
      // The webview has just cleared refs, stashes and operation state. Load
      // them after the caller's synchronous setup (history mode) has run.
      queueMicrotask(() => {
        this.refresh().catch((error) => {
          console.warn("[IntelliJ Git] Log refresh after repository switch failed:", error);
        });
      });
    });
  }

  private _captureWorkspaceRequest(): WorkspaceRequestContext {
    this._syncWorkspaceRootState();
    return {
      workspaceRoot: this._panelRoot(this._gitService),
      workspaceGeneration: this._workspaceGeneration,
      viewGeneration: this._viewGeneration,
    };
  }

  private _isWorkspaceRequestCurrent(
    context: WorkspaceRequestContext,
  ): boolean {
    try {
      return (
        (context.anyView === true || context.viewGeneration === this._viewGeneration) &&
        context.workspaceGeneration === this._workspaceGeneration &&
        context.workspaceRoot === this._activeWorkspaceRoot &&
        context.workspaceRoot === this._panelRoot(this._getCurrentWorkspaceService())
      );
    } catch {
      return false;
    }
  }

  private _getLogFilterKey(filter: LogFilter): string {
    const { skip: _skip, maxCount: _maxCount, ...baseFilter } = filter;
    // Default values must compare equal to absent ones: the panel loads with
    // {} while the webview pages with { sortOrder: "date" }.
    const isDefault = (key: string, value: unknown) =>
      value === undefined ||
      value === false ||
      value === "" ||
      (Array.isArray(value) && value.length === 0) ||
      (key === "sortOrder" && value === "date");
    return JSON.stringify(
      Object.fromEntries(
        Object.entries(baseFilter)
          .filter(([key, value]) => !isDefault(key, value))
          .sort(([left], [right]) => left.localeCompare(right)),
      ),
    );
  }

  private _enqueueGitOp(task: () => Promise<void>): Promise<void> {
    const next = this._gitOpChain.then(task, task);
    this._gitOpChain = next.catch(() => {});
    return next;
  }

  /** A notification action's Git task (Restore, Undo, …): in the queue, holding the repository's lock. */
  private _enqueueLockedGitOp(service: GitService, activity: string, task: () => Promise<void>): Promise<void> {
    return this._enqueueGitOp(() => this._serviceContext.run(service, () => withRepositoryLocks(this._lockRootsOf(service), activity, task)));
  }

  /**
   * What an action asks the user before it changes anything (IntelliJ asks on the EDT before the
   * operation's task starts: GitDropLogAction.actionPerformedAfterChecks, GitAbortOperationAction,
   * the stash dialogs' confirmations): asked without the repository's lock, which the action takes
   * again, in its turn, once answered (withoutRepositoryLocks). What IntelliJ asks in the middle of
   * an operation (GitCheckoutOperation's smart checkout and other-worktree dialogs, GitResetOperation's
   * smart reset, the Conflicts dialog) is asked holding it.
   */
  private _askBeforeOperation<T>(ask: () => PromiseLike<T> | T): Promise<T> {
    return withoutRepositoryLocks(ask);
  }

  /** The repositories an action of the log may change: the project's roots, or the action's one. */
  private _lockRootsOf(service: GitService): string[] {
    const project = this._multiRootProject();
    return project && project.roots.includes(service.workspaceRoot) ? [...project.roots] : [service.workspaceRoot];
  }

  private async _refreshAfterMutation(
    refreshBranchSync = false,
  ): Promise<void> {
    try {
      await this.refresh();
      if (refreshBranchSync) await this._postBranchSync();
    } catch (error) {
      console.error("[IntelliJ Git] Post-mutation refresh failed:", error);
    }
  }

  private _shouldSerializeMessage(
    type: WebviewToExtensionMessage["type"],
  ): boolean {
    return this._serializedMessageTypes.has(type);
  }

  private _flushDeferredMessages(): void {
    if (!this._view || !this._webviewReady || this._deferredMessages.length === 0) {
      return;
    }
    const messages = this._deferredMessages.splice(0);
    for (const message of messages) {
      if (message.type === "show-git-dialog" && (this._updateOptionsAnswer || this._dropConfirmAnswer)) this._answerDialogShown = true;
      void this._view.webview.postMessage(message);
    }
  }

  /** Undefined outside a repository, where filters are not saved. */
  private _getSavedFiltersPath(): string | undefined {
    const storeDir = resolveExtensionStoreDir(this._activeWorkspaceRoot ?? this._gitService.workspaceRoot);
    return storeDir && path.join(storeDir, "saved-filters.json");
  }

  private _loadSavedFilters(): void {
    try {
      const filtersPath = this._getSavedFiltersPath();
      if (filtersPath && fs.existsSync(filtersPath)) {
        const data = JSON.parse(fs.readFileSync(filtersPath, "utf-8"));
        this._savedFilters = new Map(Object.entries(data));
      }
    } catch {
      /* ignore */
    }
  }

  private _persistSavedFilters(): void {
    try {
      const filtersPath = this._getSavedFiltersPath();
      if (!filtersPath) return;
      const dir = path.dirname(filtersPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const obj = Object.fromEntries(this._savedFilters);
      fs.writeFileSync(filtersPath, JSON.stringify(obj, null, 2), "utf-8");
    } catch {
      /* ignore */
    }
  }

  /**
   * Checkout of a branch from the Log / the Branches popup (GitBranchPopupActions → GitBrancher):
   * a local branch is checked out (GitBranchWorker.checkout); a remote one becomes a new local
   * branch tracking it (checkoutNewBranchStartingFrom), or, when that name is taken, the local
   * branch is checked out or overwritten with the remote one (`git checkout -B <name> --track
   * <remote> --`, overwriteIfNeeded: atomic, no branch deletion first). The question about the
   * taken name is asked before the operation (without the repository's lock).
   */
  private async _checkoutBranchLikeIntelliJ(name: string): Promise<void> {
    const service = this._gitService;
    const { branches } = await service.getBranches();
    const remote = branches.find((branch) => branch.name === name)?.remote;
    if (!remote) {
      await this._checkoutLikeIntelliJ({
        shown: name,
        attempt: (options) => service.checkoutBranch(name, options),
        // GitCheckoutOperation.getSuccessMessage: checkout.operation.checked.out
        success: `Checked out ${name}`,
        refMayBeMissing: true,
      });
      return;
    }
    const shortName = name.replace(/^[^/]+\//, "");
    const local = branches.find((branch) => !branch.remote && branch.name === shortName);
    if (local) {
      const choice = await this._askBeforeOperation(() => vscode.window.showWarningMessage(
        `A local branch '${shortName}' already exists. What would you like to do?`,
        { modal: true },
        "Checkout Local Branch",
        "Overwrite with Remote",
        "Cancel",
      ));
      if (!choice || choice === "Cancel") {
        this._reportBranchOutcome({ kind: "fatal", title: `Could not checkout ${name}` });
        return;
      }
      if (choice === "Checkout Local Branch") {
        await this._checkoutLikeIntelliJ({
          shown: shortName,
          attempt: (options) => service.checkoutBranch(shortName, options),
          success: `Checked out ${shortName}`,
        });
        return;
      }
      await this._checkoutLikeIntelliJ({
        shown: name,
        attempt: (options) => service.checkoutRemoteBranch(name, shortName, { ...options, reset: true }),
        success: `Checked out new branch ${shortName} from ${name}`,
        newBranch: shortName,
      });
      return;
    }
    await this._checkoutLikeIntelliJ({
      shown: name,
      attempt: (options) => service.checkoutRemoteBranch(name, shortName, options),
      // checkout.operation.checked.out.new.branch.from
      success: `Checked out new branch ${shortName} from ${name}`,
      newBranch: shortName,
    });
  }

  /**
   * GitCheckoutOperation for this repository: the checkout; when Git refuses it because of local
   * changes, the smart checkout question (asked holding the lock, as in the middle of the
   * operation): Stash and Checkout runs the checkout inside GitPreservingProcess
   * (runWithPreservedLocalChanges: the changes are restored whatever the checkout did, or the
   * notification tells where they are), Discard Changes and Checkout rolls back the local changes
   * of the files Git listed and checks out again (the other local changes are kept), Cancel ends
   * the operation (fatalLocalChangesError). Another worktree's branch is offered Checkout Anyway
   * (checkoutIgnoringOtherWorktreeOrNotify), which goes through the same handling. Whether the
   * checkout happened is told by HEAD (GitService.checkout): a failing post-checkout hook is a
   * warning, not a failure.
   */
  private async _checkoutLikeIntelliJ(request: {
    shown: string;
    attempt: (options: CheckoutOptions) => Promise<CheckoutResult>;
    success: string;
    /** The branch the checkout creates (or overwrites, `-B`): rolled back with it. */
    newBranch?: string;
    /**
     * GitBranchWorker.checkout (refShouldBeValid = false): a root of several that does not have
     * the reference is skipped ("Revision not found in …"), not a fatal error.
     */
    refMayBeMissing?: boolean;
  }): Promise<void> {
    const service = this._gitService;
    const title = `Could not checkout ${request.shown}`;
    // What a rollback needs (GitBranchOperation.myCurrentHeads, the branch's tip before -B).
    const rollbackOf = this._inRootByRootOperation() ? await this._checkoutRollback(service, request.newBranch) : undefined;
    const fail = (error: string | undefined) => {
      if (this._reportBranchOutcome({ kind: "fatal", title, error }) && error) {
        vscode.window.showErrorMessage(`Checkout failed: ${error}`);
      }
    };
    const succeed = (result: CheckoutResult, localChanges?: PreservedLocalChanges) => {
      this._notifyBranchSuccess(request.success);
      if (result.hookFailure) {
        void vscode.window.showWarningMessage(`${request.success}, but the post-checkout hook failed: ${result.hookFailure}`);
      }
      if (localChanges !== undefined) this._reportPreservedLocalChanges(service, localChanges, "checkout");
      this._reportBranchOutcome({ kind: "success", rollback: rollbackOf?.rollback, previous: rollbackOf?.previous });
    };
    let options: CheckoutOptions = {};
    try {
      for (;;) {
        let message: string;
        try {
          succeed(await request.attempt(options));
          return;
        } catch (e: any) {
          message = String(e?.message ?? e);
        }
        const overwritten = localChangesOverwrittenBy(message);
        if (!/untracked working tree files would be/i.test(message) &&
            (overwritten.length > 0 || /would be overwritten by checkout|Please commit your changes or stash them/i.test(message))) {
          const action = await vscode.window.showWarningMessage(
            `You have local changes that would be overwritten by checkout. What would you like to do?`,
            { modal: true, ...(overwritten.length > 0 ? { detail: overwritten.join("\n") } : {}) },
            "Stash and Checkout",
            "Discard Changes and Checkout",
            "Cancel",
          );
          if (!action || action === "Cancel") {
            // GitBranchOperation.fatalLocalChangesError: nothing to tell for one repository.
            fail(undefined);
            return;
          }
          const attempt = options;
          if (action === "Stash and Checkout") {
            try {
              // GitCheckoutOperation.smartCheckout runs as a GitFreezingProcess (RA I1): from saving
              // the changes to restoring them the local changes are frozen.
              const { result, localChanges } = await withFreezingLocks([service.workspaceRoot], "Git checkout", () =>
                service.runWithPreservedLocalChanges("checkout", () => request.attempt(attempt)));
              succeed(result, localChanges);
            } catch (e2: any) {
              // GitPreservingProcess loads the changes in `finally`: restored, or told where they are.
              this._reportPreservedLocalChanges(service, e2?.localChanges, "checkout");
              fail(String(e2?.message ?? e2));
            }
            return;
          }
          try {
            const result = await withFreezingLocks([service.workspaceRoot], "Git checkout", async () => {
              await service.discardLocalChangesOf(overwritten);
              return request.attempt(attempt);
            });
            succeed(result);
          } catch (e2: any) {
            fail(String(e2?.message ?? e2));
          }
          return;
        }
        if (!options.ignoreOtherWorktrees && /is already (?:checked out|used by worktree) at/i.test(message)) {
          // GitBranchUiHandler: "Worktree Conflict" with "Checkout Anyway".
          const worktreePath = /at '([^']+)'/.exec(message)?.[1];
          const choice = await vscode.window.showWarningMessage(
            "Worktree Conflict",
            {
              modal: true,
              detail: worktreePath
                ? `Branch '${request.shown}' is already checked out in a worktree at:\n${worktreePath}`
                : `Branch '${request.shown}' is already checked out in another worktree.`,
            },
            "Checkout Anyway",
          );
          if (choice !== "Checkout Anyway") {
            fail(undefined);
            return;
          }
          options = { ...options, ignoreOtherWorktrees: true };
          continue;
        }
        if (request.refMayBeMissing && this._inRootByRootOperation() &&
            /invalid reference|did not match any|is not a commit|unknown revision|bad revision/i.test(message)) {
          this._reportBranchOutcome({ kind: "skipped" });
          return;
        }
        fail(message);
        return;
      }
    } finally {
      await this.refresh();
    }
  }

  /** The rollback of a new branch dialog in one root, taken before it runs. */
  private async _newBranchRollback(service: GitService, name: string, checkout: boolean): Promise<{ rollback: () => Promise<void>; previous?: string }> {
    if (checkout) return this._checkoutRollback(service, name);
    const tip = (await service.gitAllowNonZero(["rev-parse", "--verify", "--quiet", `refs/heads/${name}^{commit}`]).catch(() => "")).trim() || undefined;
    return {
      rollback: async () => {
        if (tip) await service.git(["branch", "-f", "--", name, tip]);
        else await service.deleteBranch(name, true);
      },
    };
  }

  /**
   * GitCheckoutOperation.rollback for this repository: back to the branch (or commit) HEAD was on,
   * and the branch the checkout created is deleted, or moved back to its tip when it existed
   * (`-B`; IntelliJ deletes it, which would drop the commits it had).
   */
  private async _checkoutRollback(service: GitService, newBranch: string | undefined): Promise<{ rollback: () => Promise<void>; previous?: string }> {
    const head = await service.headState();
    const branch = head.ref?.startsWith("refs/heads/") ? head.ref.slice("refs/heads/".length) : undefined;
    const tip = newBranch
      ? (await service.gitAllowNonZero(["rev-parse", "--verify", "--quiet", `refs/heads/${newBranch}^{commit}`]).catch(() => "")).trim() || undefined
      : undefined;
    return {
      previous: branch ?? head.hash?.slice(0, 8),
      rollback: async () => {
        if (newBranch && newBranch === branch && tip) {
          // `-B` of the branch HEAD was on: it is moved back (keeping the local changes).
          await service.git(["reset", "--keep", await service.safeRev(tip)]);
          return;
        }
        if (branch) await service.checkoutBranch(branch);
        else if (head.hash) await service.checkout(head.hash, { detach: true });
        if (newBranch && newBranch !== branch) {
          if (tip) await service.git(["branch", "-f", "--", newBranch, tip]);
          else await service.deleteBranch(newBranch, true);
        }
      },
    };
  }

  /**
   * IntelliJ GitDeleteBranchOperation: `branch -d`, falling back to `-D` when
   * the branch is not fully merged, then a notification that can restore it.
   */
  private async _deleteBranchLikeIntelliJ(name: string): Promise<void> {
    const service = this._gitService;
    let tip: string;
    let upstream: string | undefined;
    try {
      tip = (await service.git(["rev-parse", "--verify", `refs/heads/${name}^{commit}`])).trim();
      upstream = (await service.gitAllowNonZero([
        "for-each-ref", "--format=%(upstream:short)", `refs/heads/${name}`,
      ])).trim() || undefined;
    } catch (e: any) {
      if (this._reportBranchOutcome({ kind: "fatal", title: `Branch ${name} wasn't deleted`, error: e?.message })) {
        vscode.window.showErrorMessage(`Branch ${name} wasn't deleted: ${e.message}`);
      }
      return;
    }
    let unmerged = false;
    try {
      try {
        await service.deleteBranch(name, false);
      } catch (e: any) {
        if (!/not fully merged/i.test(e?.message ?? "")) throw e;
        unmerged = true;
        await service.deleteBranch(name, true);
      }
    } catch (e: any) {
      if (this._reportBranchOutcome({ kind: "fatal", title: `Branch ${name} wasn't deleted`, error: e?.message })) {
        vscode.window.showErrorMessage(`Branch ${name} wasn't deleted: ${e.message}`);
      }
      return;
    } finally {
      await this._refreshAfterMutation();
    }
    // GitDeleteBranchOperation.rollback: the branch again at its tip, with its upstream.
    this._reportBranchOutcome({
      kind: "success",
      rollback: async () => {
        await service.git(["branch", "--", name, tip]);
        if (upstream) await service.setUpstream(name, upstream);
      },
    });

    const actions = ["Restore"];
    if (unmerged) actions.push("View Commits");
    if (upstream && !(await this._isUpstreamProtectedOrShared(service, upstream, name))) {
      actions.push("Delete Tracked Branch");
    }
    // The notification may stay open indefinitely: never hold the Git queue.
    this._notifyWithActions(
      unmerged
        // delete.branch.operation.deleted.branch.bold (+ unmerged.commits.were.discarded on the next line,
        // a sentence here: a notification is one line)
        ? `Deleted Branch: ${name}. Unmerged commits were discarded`
        : `Deleted Branch: ${name}`,
      actions,
      (choice) => {
      if (choice === "View Commits") {
        this.postToWebview({ type: "select-commit", hash: tip }, service);
        return;
      }
      if (choice !== "Restore" && choice !== "Delete Tracked Branch") return;
      // Restore creates a ref (the repository's lock); deleting the tracked branch is a push (GitCommand.PUSH is READ).
      const task = async () => {
        try {
          if (choice === "Restore") {
            await service.git(["branch", "--", name, tip]);
            if (upstream) await service.setUpstream(name, upstream);
          } else if (upstream) {
            const slash = upstream.indexOf("/");
            await service.git(["push", "--delete", "--", upstream.slice(0, slash), upstream.slice(slash + 1)]);
            vscode.window.showInformationMessage(`Deleted remote branch ${upstream}`);
          }
        } catch (e: any) {
          vscode.window.showErrorMessage(
            choice === "Restore" ? `Could not Restore ${name}: ${e.message}` : `Failed to delete remote branch ${upstream}: ${e.message}`,
          );
        } finally {
          await this._refreshAfterMutation();
        }
      };
      return choice === "Restore"
        ? this._enqueueLockedGitOp(service, "Git checkout", task)
        : this._enqueueGitOp(() => this._serviceContext.run(service, task));
      },
    );
  }

  /**
   * GitDeleteTagOperation: no confirmation; "Deleted tag X" offers Restore
   * and, when there are remotes, Delete on Remote(s).
   */
  private async _deleteTagLikeIntelliJ(name: string): Promise<void> {
    const service = this._gitService;
    let target: string;
    try {
      target = (await service.git(["rev-parse", "--verify", `refs/tags/${name}`])).trim();
      await service.deleteTag(name);
    } catch (e: any) {
      if (this._reportBranchOutcome({ kind: "fatal", title: `Tag ${name} wasn't deleted`, error: String(e?.message ?? e) })) {
        vscode.window.showErrorMessage(`Tag ${name} wasn't deleted: ${e?.message ?? e}`);
      }
      return;
    } finally {
      await this._refreshAfterMutation();
    }
    // GitDeleteTagOperation.rollback: the tag again (an annotated one with its tag object) — created,
    // as `git tag` creates it: a tag of that name made since is not replaced (old value "": none).
    this._reportBranchOutcome({ kind: "success", rollback: async () => { await service.git(["update-ref", `refs/tags/${name}`, target, ""]); } });
    const remotes = await service.getRemotes().catch(() => [] as string[]);
    const deleteOnRemote = remotes.length === 1 ? "Delete on Remote" : "Delete on Remotes";
    // The notification may stay open indefinitely: never hold the Git queue.
    this._notifyWithActions(
      `Deleted tag ${name}`,
      ["Restore", ...(remotes.length > 0 ? [deleteOnRemote] : [])],
      (choice) => {
      if (choice !== "Restore" && choice !== deleteOnRemote) return;
      // Restore changes a ref (the repository's lock); deleting on the remotes is a push (no lock, GitCommand.PUSH is READ).
      if (choice !== "Restore") return this._enqueueGitOp(() => this._serviceContext.run(service, async () => {
        const failures: string[] = [];
        for (const remote of remotes) {
          try {
            await service.deleteRemoteTag(name, remote);
          } catch (e: any) {
            failures.push(`${remote}: ${e?.message ?? e}`);
          }
        }
        if (failures.length > 0) {
          vscode.window.showErrorMessage(`Failed to delete tag ${name} on remote: ${failures.join("; ")}`);
        } else {
          vscode.window.showInformationMessage(`Deleted tag ${name} on ${remotes.join(", ")}`);
        }
      }));
      return this._enqueueLockedGitOp(service, "Git tag", async () => {
        try {
          // Clicked any time later: only while there is no tag of that name (one made since stays).
          await service.git(["update-ref", `refs/tags/${name}`, target, ""]);
        } catch (e: any) {
          vscode.window.showErrorMessage(`Could not restore tag ${name}: ${e?.message ?? e}`);
        } finally {
          await this._refreshAfterMutation();
        }
      });
      },
    );
  }

  /** GitDeleteRemoteBranchOperation: one confirmation for all branches. */
  private async _deleteRemoteBranches(requested: Array<{ remote: string; name: string }>): Promise<void> {
    // GitDeleteRefAction is disabled for protected remote branches (isRemoteBranchProtected).
    const refused = requested.filter((branch) => this._isProtectedBranchName(branch.name));
    if (refused.length > 0) {
      vscode.window.showErrorMessage(`Cannot delete protected ${refused.map((branch) => `${branch.remote}/${branch.name}`).join(", ")}`);
    }
    const branches = requested.filter((branch) => !refused.includes(branch));
    if (branches.length === 0) return;
    const names = branches.map((branch) => `${branch.remote}/${branch.name}`);
    const plural = branches.length > 1;
    // The modal's bold line is the dialog title (branches-ij-delete-remote.png), then the question.
    const choice = await vscode.window.showWarningMessage(
      plural ? "Delete Remote Branches" : "Delete Remote Branch",
      { modal: true, detail: `Delete remote ${plural ? "branches" : "branch"} ${names.join(", ")}?` },
      "Delete",
    );
    if (choice !== "Delete") return;
    const failures: string[] = [];
    for (const branch of branches) {
      try {
        await this._gitService.git(["push", "--delete", "--", branch.remote, branch.name]);
      } catch (e: any) {
        failures.push(`${branch.remote}/${branch.name}: ${e?.message ?? e}`);
      }
    }
    if (failures.length > 0) {
      vscode.window.showErrorMessage(`Failed to delete remote branch ${failures.join("; ")}`);
    } else {
      vscode.window.showInformationMessage(`Deleted remote ${plural ? "branches" : "branch"} ${names.join(", ")}`);
    }
    await this.refresh();
  }

  /**
   * GitCreateWorkingTreeAction: the New Worktree dialog (GitWorkingTreeDialog). The location
   * defaults to the folder holding the repository (computeInitialParentPath), the project name
   * to `<repository>-<last ref segment>` (suggestProjectName).
   */
  private _openNewWorktreeDialog(ref?: string): void {
    const root = this._gitService.workspaceRoot;
    this._postMessage({
      type: "show-git-dialog",
      dialog: { kind: "new-worktree", ref, parentPath: path.dirname(root), projectBase: path.basename(root) },
    });
  }

  /**
   * GitRenameBranchAction: GitNewBranchDialog (RENAME) titled "Rename Branch <name>", with
   * "Unset upstream branch" when the branch tracks one in any of the repositories.
   */
  private async _openRenameBranchDialog(name: string, services: GitService[]): Promise<void> {
    const tracked = await Promise.all(services.map((service) =>
      service.getBranches().then(({ branches }) => branches.some((branch) => !branch.remote && branch.name === name && !!branch.upstream), () => false)));
    await this.openGitDialog({
      kind: "rename-branch",
      name,
      hasUpstream: tracked.some(Boolean),
      roots: services.length > 1 ? services.map((service) => service.workspaceRoot) : undefined,
    }, services[0]);
  }

  /** "Create and Open Worktree": `git worktree add`, then the worktree opens in a new window. */
  private async _createWorktree(ref: string, location: string, newBranch?: string): Promise<void> {
    const service = this._gitService;
    try {
      if (fs.existsSync(location) && fs.readdirSync(location).length > 0) {
        // working.tree.dialog.location.validation.is.not.empty
        vscode.window.showErrorMessage(`'${location}' is not empty`);
        return;
      }
    } catch {
      vscode.window.showErrorMessage(`'${location}' is not a directory`);
      return;
    }
    const branches = (await service.getBranches().catch(() => undefined))?.branches ?? [];
    const remote = branches.find((branch) => branch.remote && branch.name === ref);
    // A remote branch gets a local tracking branch (GitWorktreeCreationRequest default name).
    // I5: the location and the ref after `--` (worktree add's parse-options ends the options there).
    const args = newBranch
      ? ["worktree", "add", "-b", newBranch, "--", location, ref]
      : remote
        ? ["worktree", "add", "--track", "-b", ref.slice(remote.remote!.length + 1), "--", location, ref]
        : ["worktree", "add", "--", location, ref];
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Creating worktree…" },
        () => service.git(args),
      );
    } catch (e: any) {
      vscode.window.showErrorMessage(`Could not create worktree: ${e?.message ?? e}`);
      return;
    }
    await this._postBranchWorktrees(service);
    await this._postWorktrees();
    await vscode.commands.executeCommand(
      "vscode.openFolder",
      vscode.Uri.file(location),
      { forceNewWindow: true },
    );
  }

  /** `intellijGit.maxLogCount`: commits per log page (VcsLogData.getRecentCommitsCount, 1000). */
  private _logPageSize(): number {
    const count = vscode.workspace.getConfiguration?.("intellijGit")?.get<number>("maxLogCount", 1000) ?? 1000;
    return Number.isFinite(count) && count >= 1 ? Math.floor(count) : 1000;
  }

  /** `intellijGit.dateFormat` (DateTimeFormatManager: pretty formatting / system format / pattern). */
  private _logDateFormat(): GitLogDateFormat {
    const format = vscode.workspace.getConfiguration?.("intellijGit")?.get<string>("dateFormat", "relative");
    return format === "absolute" || format === "iso" ? format : "relative";
  }

  /** GitSharedSettings.isBranchProtected: `intellijGit.protectedBranches` patterns. */
  private _isProtectedBranchName(branch: string): boolean {
    const patterns = vscode.workspace
      .getConfiguration("intellijGit")
      .get<string[]>("protectedBranches", ["master", "main"]);
    return (Array.isArray(patterns) ? patterns : []).some((pattern) => {
      try {
        return new RegExp(`^(?:${pattern})$`).test(branch);
      } catch {
        return false;
      }
    });
  }

  /** IntelliJ only offers "Delete Tracked Branch" for unprotected, unshared upstreams. */
  private async _isUpstreamProtectedOrShared(
    service: GitService,
    upstream: string,
    deletedBranch: string,
  ): Promise<boolean> {
    const patterns = vscode.workspace
      .getConfiguration("intellijGit")
      .get<string[]>("protectedBranches", ["master", "main"]);
    const remoteBranch = upstream.slice(upstream.indexOf("/") + 1);
    const isProtected = (Array.isArray(patterns) ? patterns : []).some((pattern) => {
      try {
        return new RegExp(`^(?:${pattern})$`).test(remoteBranch);
      } catch {
        return false;
      }
    });
    if (isProtected) return true;
    const output = await service.gitAllowNonZero([
      "for-each-ref", "--format=%(refname:short)%09%(upstream:short)", "refs/heads",
    ]);
    return output.split("\n").some((line) => {
      const [branch, tracked] = line.split("\t");
      return branch && branch !== deletedBranch && tracked === upstream;
    });
  }

  /**
   * IntelliJ GitCommitEditingActionBase: history already pushed to a
   * protected branch must not be rewritten. Returns false after telling the
   * user why.
   */
  /**
   * GitApplyChangesProcess: a cherry-pick or revert that stops on conflicts
   * shows the Conflicts dialog and the "performed with conflicts" notification
   * instead of a failure. Returns whether it did.
   */
  private async _reportConflictStop(operation: "Cherry-pick" | "Revert", error: unknown): Promise<boolean> {
    if (this._gitService.getOperationState().type === "none") return false;
    if ((await this._gitService.getConflictFiles().catch(() => [])).length === 0) return false;
    await reportSequencerResult(this._gitService, operation, error);
    return true;
  }

  private async _ensureCommitEditable(hash: string, failureTitle: string): Promise<boolean> {
    const patterns = vscode.workspace
      .getConfiguration("intellijGit")
      .get<string[]>("protectedBranches", ["master", "main"]);
    let protectedBranch: string | undefined;
    try {
      protectedBranch = await this._gitService.findProtectedRemoteBranchContaining(
        hash,
        Array.isArray(patterns) ? patterns : [],
      );
    } catch (error: any) {
      vscode.window.showErrorMessage(failureTitle, { modal: true, detail: error?.message ?? String(error) });
      return false;
    }
    if (!protectedBranch) return true;
    vscode.window.showErrorMessage(failureTitle, {
      modal: true,
      detail: `The commit is already pushed to protected branch '${protectedBranch}'`,
    });
    return false;
  }

  /**
   * IntelliJ GitMultipleCommitEditingAction (Drop, Squash): the commits must
   * lie on a merge-free path from HEAD before the protected-branch check of
   * the oldest one.
   */
  private async _ensureCommitsEditable(hashes: string[], oldest: string, failureTitle: string): Promise<boolean> {
    let description: string | undefined;
    try {
      description = await this._gitService.checkHeadLinearHistory(hashes);
    } catch (error: any) {
      description = error?.message ?? String(error);
    }
    if (description) {
      vscode.window.showErrorMessage(failureTitle, { modal: true, detail: description });
      return false;
    }
    return this._ensureCommitEditable(oldest, failureTitle);
  }

  /**
   * GitDropLogAction.actionPerformedAfterChecks: the confirmation (without the repository's lock,
   * _askBeforeOperation), then the operation. HEAD moved while the question was open (a commit, an
   * Update): the editing checks run again on what is there now.
   */
  private async _confirmDropBeforeOperation(hashes: string[], oldest: string): Promise<boolean> {
    const head = await this._headOf(this._gitService);
    if (!(await this._askBeforeOperation(() => this._confirmDrop(hashes.length)))) return false;
    if ((await this._headOf(this._gitService)) === head) return true;
    return this._ensureCommitsEditable(hashes, oldest, "Could not Drop Commits");
  }

  /** IntelliJ GitDropLogAction.askForConfirmation, after the editing checks. */
  private async _confirmDrop(count: number): Promise<boolean> {
    // GitVcsApplicationSettings.isShowDropCommitDialog (settings.show.rebase.log.drop.confirmation)
    if (vscode.workspace.getConfiguration("intellijGit").get<boolean>("showDropCommitDialog", true) === false) return true;
    const view = this._viewGeneration;
    const workspace = this._workspaceGeneration;
    const branch = await this._gitService.getCurrentBranch().catch(() => "");
    // The view was closed / rebuilt or switched repositories meanwhile: the request is cancelled
    // (the dialog would go to a view that never answers it).
    if (view !== this._viewGeneration || workspace !== this._workspaceGeneration) return false;
    if (this._view && this._webviewReady) {
      // MessageDialogBuilder.doNotAsk: the Log shows the dialog with "Don't ask again".
      this._dropConfirmAnswer?.({ ok: false, dontAskAgain: false });
      let resolveAnswer!: (answer: { ok: boolean; dontAskAgain: boolean }) => void;
      const answer = new Promise<{ ok: boolean; dontAskAgain: boolean }>((resolve) => {
        this._dropConfirmAnswer = resolveAnswer = resolve;
      });
      if (!this._postMessage({ type: "drop-confirm-dialog", count, ...(branch && branch !== "HEAD" ? { branch } : {}) })) {
        this._cancelUnshown(resolveAnswer, { ok: false, dontAskAgain: false });
      }
      const { ok, dontAskAgain } = await answer;
      // DoNotAskOption.Adapter: the choice is remembered on OK only.
      if (ok && dontAskAgain) {
        await vscode.workspace.getConfiguration("intellijGit").update("showDropCommitDialog", false, vscode.ConfigurationTarget.Global);
      }
      return ok;
    }
    const commits = count === 1 ? "1 commit" : `${count} commits`;
    const detail = branch && branch !== "HEAD"
      ? `Do you want to drop ${commits} from the '${branch}' branch?`
      : `The repository is in the detached HEAD state. Do you want to drop ${commits}?`;
    const choice = await vscode.window.showWarningMessage(
      count === 1 ? "Drop Commit" : "Drop Commits",
      { modal: true, detail },
      "OK",
    );
    return choice === "OK";
  }

  /** The open Drop Commit confirmation's answer. */
  private _dropConfirmAnswer?: (answer: { ok: boolean; dontAskAgain: boolean }) => void;
  /** A dialog waiting for an answer is shown in the current webview (a reloaded webview no longer shows it). */
  private _answerDialogShown = false;

  /**
   * The webview dialogs waiting for an answer end as cancelled: the view that shows them went
   * away (or now shows another repository), and the queued Git operation waiting for the answer
   * must not stay blocked.
   */
  private _cancelPendingAnswers(): void {
    this._answerDialogShown = false;
    const drop = this._dropConfirmAnswer;
    this._dropConfirmAnswer = undefined;
    drop?.({ ok: false, dontAskAgain: false });
    const update = this._updateOptionsAnswer;
    this._updateOptionsAnswer = undefined;
    update?.(undefined);
  }

  /** A dialog that was never shown ends as cancelled; it stops being the pending one of its kind if it still is. */
  private _cancelUnshown<T>(resolve: (answer: T) => void, cancelled: T): void {
    if (this._dropConfirmAnswer === (resolve as unknown)) this._dropConfirmAnswer = undefined;
    if (this._updateOptionsAnswer === (resolve as unknown)) this._updateOptionsAnswer = undefined;
    if (!this._dropConfirmAnswer && !this._updateOptionsAnswer) this._answerDialogShown = false;
    resolve(cancelled);
  }

  /** Fills the Commit tool window's message (ChangesViewCommitWorkflowHandler.setCommitMessage). */
  private _commitMessageSetter?: (message: string) => void;

  setCommitMessageSetter(setter: (message: string) => void): void {
    this._commitMessageSetter = setter;
  }

  private _protectedBranchPatterns(): string[] {
    const patterns = vscode.workspace
      .getConfiguration("intellijGit")
      .get<string[]>("protectedBranches", ["master", "main"]);
    return Array.isArray(patterns) ? patterns : [];
  }

  private async _headOf(service: GitService): Promise<string | undefined> {
    try {
      return (await service.git(["rev-parse", "--verify", "HEAD^{commit}"])).trim() || undefined;
    } catch {
      return undefined;
    }
  }

  /** The Commit Changes dialog's changes: the tracked local changes, staged or not. */
  private async _autosquashChanges(service: GitService): Promise<FileChange[]> {
    const { staged, unstaged } = await service.getStatus({ untracked: false });
    return [...staged, ...unstaged.filter((file) => !staged.some((other) => other.path === file.path))];
  }

  private async _subjectsOf(service: GitService, hashes: string[]): Promise<string[]> {
    const subjects: string[] = [];
    for (const hash of hashes) {
      try {
        subjects.push((await service.git(["log", "-1", "--format=%s", await service.safeRev(hash), "--"])).trim() || hash);
      } catch {
        subjects.push(hash);
      }
    }
    return subjects;
  }

  private async _fullMessageOf(hash: string): Promise<string | undefined> {
    try {
      return (await this._gitService.git(["log", "-1", "--format=%B", await this._gitService.safeRev(hash), "--"])).replace(/\s+$/, "") || undefined;
    } catch {
      return undefined;
    }
  }

  /** GitDropLogAction notification content: up to 10 quoted subjects shortened to 40 characters. */
  private _quotedSubjects(subjects: string[]): string {
    const shown = subjects.slice(0, 10).map((subject) => `"${subject.length > 40 ? `${subject.slice(0, 39)}…` : subject}"`);
    return shown.join(", ") + (subjects.length > 10 ? ", ..." : "");
  }

  /** GitSingleCommitEditingAction.lastCheckCommitsEditingAvailability: the commit must be in HEAD. */
  private async _ensureCommitInHead(hash: string, failureTitle: string): Promise<boolean> {
    try {
      await this._gitService.git(["merge-base", "--is-ancestor", "--", hash, "HEAD"]);
      return true;
    } catch {
      vscode.window.showErrorMessage(failureTitle, { modal: true, detail: "The commit is not in the current branch" });
      return false;
    }
  }

  /**
   * GitResetOperation.proposeSmartReset (GitSmartOperationDialog "Git Reset
   * Problem"): Smart Reset stashes the local changes, resets and unstashes
   * them; Hard Reset overwrites them; Don't Reset leaves everything.
   */
  private async _proposeSmartReset(hash: string, files: string[]): Promise<void> {
    const service = this._gitService;
    const product = vscode.env?.appName || "IntelliJ Git";
    const dontReset: vscode.MessageItem = { title: "Don't Reset", isCloseAffordance: true };
    const choice = await vscode.window.showWarningMessage(
      "Git Reset Problem",
      {
        modal: true,
        detail: `Your local changes to the following files would be overwritten by reset.\n${product} can stash the changes, reset and unstash them after that.\n\n${files.join("\n")}`,
      },
      { title: "Smart Reset" },
      { title: "Hard Reset" },
      dontReset,
    );
    if (!choice || choice === dontReset) return;
    try {
      if (choice.title === "Smart Reset") {
        const { localChanges } = await service.runWithPreservedLocalChanges("reset", () => service.resetToCommitKeep(hash));
        vscode.window.showInformationMessage("Reset successful");
        this._reportPreservedLocalChanges(service, localChanges, "reset");
      } else {
        await service.resetToCommit(hash, "hard");
        vscode.window.showInformationMessage("Reset successful");
      }
    } catch (e: any) {
      this._reportPreservedLocalChanges(service, e?.localChanges, "reset");
      vscode.window.showErrorMessage(`Reset failed: ${e?.message ?? e}`);
    }
  }

  /** The commit menu's protected branches, web hosting and local changes. */
  private async _postLogActionsContext(request?: WorkspaceRequestContext): Promise<void> {
    try {
      const service = this._gitService;
      const [webUrl, hasLocalChanges] = await Promise.all([
        service.getWebUrl().catch(() => null),
        service.hasTrackedLocalChanges().catch(() => false),
      ]);
      if (request && !this._isWorkspaceRequestCurrent(request)) return;
      this._postMessage({
        type: "log-actions-context",
        protectedBranches: this._protectedBranchPatterns(),
        webHosting: !!webUrl,
        hasLocalChanges,
      });
    } catch {
      // Without it the menu keeps its items enabled; the actions check again.
    }
  }

  /** TabbedShowHistoryForRevisionAction: the file's history from `hash` down, in the history view. */
  private async _loadHistoryUpTo(filePath: string, hash: string): Promise<void> {
    const service = this._gitService;
    const request = { ...this._captureWorkspaceRequest(), anyView: true };
    const generation = ++this._historyGeneration;
    // FileHistoryTabsManager: the history opens in its own tab, the Log keeps loading.
    this._fileHistoryMode = true;
    await this._requestContext.run(request, async () => {
      this._postMessage({ type: "loading", loading: true });
      try {
        const history = await service.getFileLogUpTo(filePath, hash);
        if (generation !== this._historyGeneration || !this._isWorkspaceRequestCurrent(request)) return;
        const commits = this._historyRows(history.commits, service);
        GraphBuilder.buildGraph(commits);
        const root = this._rowRoot(service);
        this._postMessage({ type: "file-history-mode", filePath, historyFilePath: filePath, commits, revision: hash, ...(root ? { root } : {}) });
      } catch (error: any) {
        if (generation !== this._historyGeneration || !this._isWorkspaceRequestCurrent(request)) return;
        this._fileHistoryMode = false;
        this._postMessage({ type: "error", message: `History failed: ${error.message}` });
      } finally {
        if (generation === this._historyGeneration) this._postMessage({ type: "loading", loading: false });
      }
    });
  }

  /** Patch File Settings defaults kept for the session (VCS_PATCH_PATH_KEY, VCS_PATCH_TO_CLIPBOARD). */
  private _patchDirectory?: string;
  private _patchToClipboard = false;

  /**
   * CreatePatchCommitSession.getAdditionalConfigurationUI: the file is named
   * after the commit message (ShelveChangesManager.suggestPatchName) in the
   * last patch directory, the base path is the repository root.
   */
  private async _openPatchSettings(hashes: string[], filePaths?: string[]): Promise<void> {
    const root = this._gitService.workspaceRoot;
    const [subject] = await this._subjectsOf(this._gitService, hashes.slice(-1));
    const directory = this._patchDirectory && fs.existsSync(this._patchDirectory) ? this._patchDirectory : root;
    this._postMessage({
      type: "patch-settings-dialog",
      hashes,
      filePaths,
      file: suggestPatchFile(directory, subject ?? ""),
      basePath: root,
      toClipboard: this._patchToClipboard,
    });
  }

  private async _createPatchWithOptions(msg: Extract<WebviewToExtensionMessage, { type: "create-patch-with-options" }>): Promise<void> {
    this._patchToClipboard = msg.toClipboard;
    try {
      const patch = await this._gitService.createCommitPatch(msg.hashes, {
        filePaths: msg.filePaths,
        reverse: msg.reverse,
        basePath: msg.basePath,
      });
      if (msg.toClipboard) {
        // The clipboard holds text: bytes that are not UTF-8 cannot be copied exactly (patchClipboardText).
        await vscode.env.clipboard.writeText(patchClipboardText(patch));
        vscode.window.showInformationMessage("Patch copied to clipboard");
        return;
      }
      const file = path.resolve(this._gitService.workspaceRoot, msg.file);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, encodePatchFile(patch, msg.encoding));
      this._patchDirectory = path.dirname(file);
      // CreatePatchCommitExecutor.showDialog: "Successfully created patch …" with Reveal / Close.
      const reveal = process.platform === "darwin" ? "Reveal in Finder" : process.platform === "win32" ? "Show in Explorer" : "Open Containing Folder";
      const choice = await vscode.window.showInformationMessage(`Successfully created patch ${file}`, reveal);
      if (choice === reveal) await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(file));
    } catch (e: any) {
      vscode.window.showErrorMessage(`Error creating patch: ${e?.message ?? e}`);
    }
  }

  /** GitApplyChangesProcess commitDetails: "<short hash> <subject>" per commit. */
  private async _commitDetailsOf(hashes: string[]): Promise<string> {
    const subjects = await this._subjectsOf(this._gitService, hashes);
    return hashes.map((hash, index) => `${hash.substring(0, 8)} ${subjects[index] === hash ? "" : subjects[index]}`.trim()).join(", ");
  }

  /**
   * CherryPickProcess.shouldAddSuffix: a commit already pushed to a protected
   * branch is picked with "(cherry picked from commit …)" (`-x`), as the
   * intellijGit.addSuffixToCherryPicksOfPublishedCommits setting says.
   */
  private async _cherryPickCommit(hash: string): Promise<void> {
    const addSuffix = vscode.workspace
      .getConfiguration("intellijGit")
      .get<boolean>("addSuffixToCherryPicksOfPublishedCommits", true);
    let published = false;
    if (addSuffix) {
      try {
        published = !!(await this._gitService.findProtectedRemoteBranchContaining(hash, this._protectedBranchPatterns()));
      } catch {
        published = false;
      }
    }
    if (published) await this._gitService.cherryPickWithSuffix(hash, true);
    else await this._gitService.cherryPick(hash);
  }

  /**
   * GitCommitEditingNotifications.notifySuccess: the title, the content and
   * "Undo", which resets (--keep) to the HEAD before the operation as long as
   * HEAD has not moved (GitCommitEditingOperationResult.Complete.undo).
   */
  private async _notifyCommitEditingSuccess(
    service: GitService,
    title: string,
    content: string | undefined,
    oldHead: string | undefined,
    undo: { impossibleTitle: string; failedTitle: string },
  ): Promise<void> {
    const newHead = await this._headOf(service);
    const text = content ? `${title}: ${content}` : title;
    if (!oldHead || !newHead || oldHead === newHead) {
      void vscode.window.showInformationMessage(text);
      return;
    }
    void Promise.resolve(vscode.window.showInformationMessage(text, "Undo")).then((choice) => {
      if (choice !== "Undo") return;
      return this._enqueueLockedGitOp(service, "Git reset", async () => {
        if ((await this._headOf(service)) !== newHead) {
          vscode.window.showErrorMessage(`${undo.impossibleTitle}: Repository has already been changed`);
          return;
        }
        const protectedBranch = await service
          .findProtectedRemoteBranchContaining(newHead, this._protectedBranchPatterns())
          .catch(() => undefined);
        if (protectedBranch) {
          vscode.window.showErrorMessage(
            `${undo.impossibleTitle}: Commits from current branch have already been pushed to protected branch ${protectedBranch}`,
          );
          return;
        }
        try {
          await service.resetToCommitKeep(oldHead);
        } catch (e: any) {
          vscode.window.showErrorMessage(`${undo.failedTitle}: ${e?.message ?? e}`);
        }
        await this._refreshAfterMutation();
      });
    });
  }

  /** GitPreservingProcess outcomes that need attention (GitStashChangesSaver.load). */
  private _reportPreservedLocalChanges(service: GitService, outcome: PreservedLocalChanges | undefined, operation: string): void {
    if (typeof outcome === "object") {
      // Not restored (with why and where the changes are), or restored but the stash entry was not cleaned up.
      void vscode.window.showWarningMessage(outcome.warning);
    } else if (outcome === "conflicts") {
      void notifyConflicts(service, "Unstash");
    } else if (outcome === "saved") {
      // GitBundle restore.notification.failed.title / restore.notification.failed.stash.message
      void vscode.window.showWarningMessage(
        `Local changes were not restored: Before ${operation} your uncommitted changes were saved to stash.`,
      );
    }
  }

  /** A commit editing rebase that stopped on conflicts is reported as such (GitRebaseProcess). */
  private async _reportCommitEditingFailure(service: GitService, failureTitle: string, error: any, operation: string): Promise<void> {
    this._reportPreservedLocalChanges(service, error?.localChanges, operation);
    const stopped = service.getOperationState().type === "rebase" &&
      (await service.getConflictFiles().catch(() => [])).length > 0;
    if (stopped) {
      await reportSequencerResult(service, "Rebase", error);
      return;
    }
    vscode.window.showErrorMessage(`${failureTitle}: ${error?.message ?? error}`);
  }

  private async _resolveRemote(preferred?: string): Promise<string> {
    const remotes = await this._gitService.getRemotes();
    if (preferred && remotes.includes(preferred)) {
      return preferred;
    }
    // IntelliJ GitUtil.getDefaultOrFirstRemote
    if (remotes.includes("origin")) return "origin";
    return remotes[0] || preferred || "origin";
  }

  private _parseUpstreamRef(
    upstream?: string,
  ): { remote: string; branch: string } | null {
    if (!upstream) {
      return null;
    }
    const slashIndex = upstream.indexOf("/");
    if (slashIndex <= 0 || slashIndex === upstream.length - 1) {
      return null;
    }
    return {
      remote: upstream.slice(0, slashIndex),
      branch: upstream.slice(slashIndex + 1),
    };
  }

  private async _resolvePushTarget(
    localBranch: string,
    preferredRemote?: string,
    upstream?: string,
  ): Promise<{ remote: string; remoteBranch: string }> {
    const upstreamRef = this._parseUpstreamRef(upstream);
    // A fork setup fetches from the upstream remote but pushes elsewhere.
    const configuredRemote = preferredRemote
      ? undefined
      : await this._gitService.getConfiguredPushRemote(localBranch);
    const remote = await this._resolveRemote(
      preferredRemote || configuredRemote || upstreamRef?.remote,
    );
    return {
      remote,
      remoteBranch:
        upstreamRef && upstreamRef.remote === remote
          ? upstreamRef.branch
          : localBranch,
    };
  }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ): void {
    this._view = webviewView;
    this._viewGeneration += 1;
    this._webviewReady = false;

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
          console.error(
            "[IntelliJ Git] GitLogPanel message handler error:",
            (msg as any)?.type,
            e,
          );
          vscode.window.showErrorMessage(
            `Operation failed: ${e?.message ?? e}`,
          );
        });
      },
    );
    const configuration = vscode.workspace.onDidChangeConfiguration?.((event) => {
      if (this._view !== webviewView) return;
      if (event.affectsConfiguration("intellijGit.dateFormat")) {
        this._postMessage({ type: "log-date-format", format: this._logDateFormat() });
      }
      if (event.affectsConfiguration("intellijGit.maxLogCount") && !this._fileHistoryMode) {
        void this._loadLog(this._currentFilter).catch(() => {});
      }
    });
    // VcsConsoleTabService.addMessage: the console follows every command as it runs.
    let consoleTimer: ReturnType<typeof setTimeout> | undefined;
    const consoleSubscription = onVcsConsoleChanged(() => {
      if (this._view !== webviewView || consoleTimer) return;
      consoleTimer = setTimeout(() => {
        consoleTimer = undefined;
        if (this._view === webviewView) this._postConsole();
      }, 100);
    });
    webviewView.onDidDispose(() => {
      subscription.dispose();
      configuration?.dispose();
      consoleSubscription.dispose();
      if (consoleTimer) clearTimeout(consoleTimer);
      if (this._view !== webviewView) return;
      this._view = undefined;
      this._viewGeneration += 1;
      this._webviewReady = false;
      this._deferredMessages = [];
      this._cancelPendingAnswers();
    });
  }

  /** @param includeLog false: the log of several roots stays, the active repository's state reloads. */
  async refresh(includeLog = true): Promise<void> {
    const inherited = this._requestContext.getStore();
    if (inherited && !this._isWorkspaceRequestCurrent(inherited)) return;
    let service: GitService;
    try {
      service = this._serviceContext.getStore() ?? this._getCurrentWorkspaceService();
    } catch {
      // Watchers may finish after the final workspace folder is removed.
      return;
    }
    await this._serviceContext.run(service, async () => {
      this._syncWorkspaceRootState(false);
      const workspaceRequest = this._captureWorkspaceRequest();
      if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
      await this._requestContext.run(workspaceRequest, async () => {
        await Promise.all([
          // The Log tab reloads while a History tab is shown (the webview keeps both).
          !includeLog
            ? Promise.resolve()
            : this._loadLog(this._currentFilter, false, workspaceRequest),
          this._loadBranches(workspaceRequest),
          this._postStashList(workspaceRequest),
          this._postSubmodules(false, workspaceRequest),
          this._postWorktrees(false, workspaceRequest),
          // Status bar ahead/behind: any refresh implies HEAD or remote-tracking
          // could have shifted (push/pull/merge/rebase/checkout/reset/...). Push
          // the fast sync alongside `branches-loaded` so the toolbar arrows update
          // the moment the operation completes, not 30s later on poll.
          this._postBranchSync(workspaceRequest),
          this._postLogActionsContext(workspaceRequest),
        ]);
        if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
        this._postLogRoots();
        // Also send operation state from the same fixed repository snapshot.
        const opState = this._gitService.getOperationState();
        this._postMessage({ type: "operation-state", state: opState });
      });
    });
  }

  public postToWebview(
    msg: ExtensionToWebviewMessage,
    service: GitService = this._gitService,
  ): void {
    // A commit selected for a repository of a log of several roots is that repository's row.
    if (msg.type === "select-commit" && !msg.root && this._multiRootProject()?.roots.includes(service.workspaceRoot)) {
      msg = { ...msg, root: service.workspaceRoot };
    }
    this._serviceContext.run(service, () => {
      const request = this._captureWorkspaceRequest();
      if (!this._isWorkspaceRequestCurrent(request)) return;
      this._requestContext.run(request, () => this._postMessage(msg));
    });
  }

  /**
   * IntelliJ's Push dialog for the current branch ("Push…", "Commit and
   * Push…", "Push All up to Here…").
   */
  /**
   * GitPushAfterCommitDialog.showOrPush: after "Commit and Push…" the Push
   * dialog is skipped when "Show Push dialog for Commit and Push" is off, or
   * when "only when committing to protected branches" is on and no target is
   * protected. A repository that cannot be pushed without choices (no remote,
   * detached HEAD, empty repository) still shows the dialog (!canPush()).
   * Returns false when the dialog has to be shown.
   */
  public async pushWithoutDialog(service: GitService, committed?: GitService[]): Promise<boolean> {
    const config = vscode.workspace.getConfiguration("intellijGit");
    const showDialog = config.get<boolean>("previewPushOnCommitAndPush", true) !== false;
    const protectedOnly = config.get<boolean>("previewPushProtectedOnly", false) === true;
    if (showDialog && !protectedOnly) return false;
    const services = committed && committed.length > 0 ? committed : [service];
    const pushes: Array<{ service: GitService; remote: string; branch: string; targetBranch: string; upstream?: string }> = [];
    for (const candidate of services) {
      const target = await this._serviceContext.run(candidate, async () => {
        const [{ branches, current }, remotes] = await Promise.all([candidate.getBranches(), candidate.getRemotes()]);
        const local = branches.find((branch) => !branch.remote && branch.name === current);
        if (!current || current === "HEAD" || !local || local.lastCommitHash === "" || remotes.length === 0) return undefined;
        const { remote, remoteBranch } = await this._resolvePushTarget(current, undefined, local.upstream);
        return { service: candidate, remote, branch: current, targetBranch: remoteBranch, upstream: local.upstream };
      }).catch(() => undefined);
      if (!target) return false;
      // PushUtils.getProhibitedTarget
      if (showDialog && this._isProtectedBranchName(target.targetBranch)) return false;
      pushes.push(target);
    }
    if (showDialog && protectedOnly && pushes.length === 0) return false;
    const project = this._multiRootProject();
    if (pushes.length > 1 && project) {
      await this._handleMessage({
        type: "execute-project-push",
        pushes: pushes.map((push) => ({
          root: push.service.workspaceRoot, remote: push.remote, branch: push.branch,
          targetBranch: push.targetBranch, setUpstream: !push.upstream,
        })),
        force: false,
      }, pushes[0].service);
      return true;
    }
    for (const push of pushes) {
      await this._handleMessage({
        type: "execute-push", remote: push.remote, branch: push.branch, force: false,
        setUpstream: !push.upstream, upstream: push.upstream, targetBranch: push.targetBranch,
      }, push.service);
    }
    return true;
  }

  public async openPushDialog(
    service: GitService = this._gitService,
    upToHash?: string,
    /** "Commit and Push…": the repositories committed (VcsPushDialog's selected repositories). */
    selected?: GitService[],
    /** GitPushBranchAction: push this branch instead of each root's current branch. */
    branchName?: string,
  ): Promise<void> {
    // VcsPushDialog lists every repository of a project with several roots.
    const project = this._multiRootProject();
    if (project && !upToHash && project.roots.includes(service.workspaceRoot)) {
      await this._serviceContext.run(service, () =>
        this._postProjectPushPreview(project, service, (selected ?? []).map((candidate) => candidate.workspaceRoot), branchName));
      return;
    }
    await this._serviceContext.run(service, async () => {
      const { branches, current } = await service.getBranches();
      // GitPushTargetPanel: a fresh repository shows "main → Empty repository"
      // (push.dialog.target.panel.empty.repository) and cannot be pushed
      // (GitPushSupport.canBePushed).
      // getBranches lists an unborn branch without a commit hash.
      const unborn = branches.find((candidate) => !candidate.remote && candidate.name === current && candidate.lastCommitHash === "");
      if (unborn) {
        this._postMessage({ type: "push-preview-loaded", remote: "", branch: current, remoteBranch: current, commits: [], emptyRepository: true });
        return;
      }
      const branch = branches.find((candidate) => !candidate.remote && candidate.name === current);
      if (!current || !branch) {
        await this._postDetachedPushPreview(service, upToHash);
        return;
      }
      await this._postPushPreview(current, undefined, branch.upstream, upToHash);
    });
  }

  /**
   * VcsPushDialog / PushController with several repositories: one node per
   * root with its source → remote : target and outgoing commits. Checked are
   * the selected repositories, or the current one when none is selected; with
   * "Execute Branch Operations on All Roots" all of them, each unchecked after
   * loading when it has nothing to push (isPreChecked, shouldSelectNodeAfterLoad).
   */
  private async _postProjectPushPreview(
    project: ProjectRoots,
    currentService: GitService,
    selected: string[],
    branchName?: string,
  ): Promise<void> {
    const sync = project.executeOnAllRoots?.() ?? false;
    const names = shortRootNames(project.roots);
    const repositories = await Promise.all(project.roots.map(async (root, color) => {
      const service = project.service(root);
      const preChecked = sync || selected.includes(root) || (selected.length === 0 && root === currentService.workspaceRoot);
      const base = { root, name: names.get(root) ?? path.basename(root), color };
      return this._serviceContext.run(service, async (): Promise<PushRepositoryPreview> => {
        try {
          const [{ branches, current }, remotes] = await Promise.all([service.getBranches(), service.getRemotes()]);
          const remoteBranches = Object.fromEntries(remotes.map((remote) => [remote, branches
            .filter((branch) => branch.remote === remote)
            .map((branch) => branch.name.slice(remote.length + 1))]));
          const source = branchName ?? current;
          const local = branches.find((candidate) => !candidate.remote && candidate.name === source);
          if (local && local.lastCommitHash === "") {
            return { ...base, branch: source, remote: "", remoteBranch: source, commits: [], remotes, remoteBranches, checked: false, emptyRepository: true };
          }
          if (!source || source === "HEAD" || !local) {
            // GitPushSource.createDetached
            const revision = (await service.git(["rev-parse", "HEAD"])).trim();
            const short = revision.substring(0, 8);
            if (remotes.length === 0) {
              return { ...base, branch: short, remote: "", remoteBranch: short, commits: [], remotes, remoteBranches, checked: false, noRemote: true, detached: true, upToHash: revision };
            }
            const remote = remotes.includes("origin") ? "origin" : remotes[0];
            // UniqueNameGenerator.generateUniqueName("detached", …): detached, detached2, detached3… (verified in the IDE).
            let target = "detached";
            for (let i = 2; remoteBranches[remote].includes(target); i++) target = `detached${i}`;
            const commits = await service.getAheadCommits(remote, short, target, revision);
            return { ...base, branch: short, remote, remoteBranch: target, commits, remotes, remoteBranches, checked: preChecked && (commits.length > 0 || !sync), detached: true, upToHash: revision };
          }
          if (remotes.length === 0) {
            return { ...base, branch: source, remote: "", remoteBranch: source, commits: [], remotes, remoteBranches, checked: false, noRemote: true };
          }
          const { remote, remoteBranch } = await this._resolvePushTarget(source, undefined, local.upstream);
          const commits = await service.getAheadCommits(remote, source, remoteBranch);
          return {
            ...base, branch: source, remote, remoteBranch, upstream: local.upstream, commits, remotes, remoteBranches,
            checked: preChecked && (commits.length > 0 || !sync),
          };
        } catch (error: any) {
          // PushController: a repository whose commits fail to load shows the error, unchecked.
          return { ...base, branch: "", remote: "", remoteBranch: "", commits: [], remotes: [], remoteBranches: {}, checked: false, error: error?.message ?? String(error) };
        }
      });
    }));
    const patterns = vscode.workspace?.getConfiguration("intellijGit").get<string[]>("protectedBranches", ["master", "main"]);
    this._postMessage({
      type: "project-push-preview-loaded",
      repositories,
      protectedBranches: Array.isArray(patterns) ? patterns : ["master", "main"],
      prePushHook: (await Promise.all(project.roots.map((root) => prePushHookAvailable(project.service(root))))).some(Boolean),
    });
  }

  /**
   * GitPushOperation of several repositories and GitPushResultNotification:
   * "Push successful" (or partially failed / failed) with "root: result" lines.
   */
  private async _executeProjectPush(msg: Extract<WebviewToExtensionMessage, { type: "execute-project-push" }>): Promise<void> {
    const project = this._multiRootProject();
    if (!project) return;
    const names = shortRootNames(project.roots);
    const lines: string[] = [];
    let succeeded = 0;
    let failed = 0;
    let rejected = 0;
    for (const push of msg.pushes) {
      if (!project.roots.includes(push.root)) continue;
      const service = project.service(push.root);
      const name = names.get(push.root) ?? path.basename(push.root);
      try {
        // ForcePushAction: force push to a protected branch is prohibited.
        if (msg.force && this._isProtectedBranchName(push.targetBranch)) {
          throw new Error(`Force push to ${push.remote}/${push.targetBranch} is prohibited`);
        }
        const pushed = await pushAndDescribe(service, push.remote, push.branch, msg.force,
          push.setUpstream && !push.upToHash, push.targetBranch, push.upToHash, { tags: msg.tags, noVerify: msg.noVerify });
        lines.push(`${name}: ${pushed}`);
        succeeded++;
      } catch (error: any) {
        const message = String(error?.message ?? error);
        if (/\[rejected\]|non-fast-forward|fetch first|Updates were rejected/i.test(message)) {
          // push.notification.description.rejected
          lines.push(`${name}: Push to ${push.remote}/${push.targetBranch} was rejected`);
          rejected++;
        } else {
          lines.push(`${name}: ${message}`);
          failed++;
        }
      }
    }
    // GitPushOperation: the rejected current branches are updated (GitRejectedPushUpdateDialog for
    // all of them) and pushed again.
    if (rejected > 0 && !msg.force && failed === 0) {
      const retry: Array<{ push: (typeof msg.pushes)[number]; service: GitService; name: string }> = [];
      for (const push of msg.pushes) {
        if (!project.roots.includes(push.root) || push.upToHash) continue;
        const name = names.get(push.root) ?? path.basename(push.root);
        if (!lines.includes(`${name}: Push to ${push.remote}/${push.targetBranch} was rejected`)) continue;
        const service = project.service(push.root);
        if (await service.getCurrentBranch().then((current) => current === push.branch, () => false)) retry.push({ push, service, name });
      }
      if (retry.length > 0) {
        const sameBranch = retry.every((entry) => entry.push.branch === retry[0].push.branch);
        const description = retry.length === 1
          ? `Push of the current branch "${retry[0].push.branch}" in repository "${retry[0].name}" was rejected.`
          : sameBranch
            ? `Push of the current branch "${retry[0].push.branch}" was rejected:\n${retry.map((entry) => `    ${entry.name}`).join("\n")}`
            : `Push of the current branch was rejected:\n${retry.map((entry) => `    ${entry.push.branch} in ${entry.name}`).join("\n")}`;
        const method = await this._askPushRejectedUpdate(`${description}\nRemote changes need to be merged before pushing.`, retry[0].service);
        if (method) {
          for (const entry of retry) {
            const line = lines.indexOf(`${entry.name}: Push to ${entry.push.remote}/${entry.push.targetBranch} was rejected`);
            try {
              // I3: the dialog was open meanwhile — the branch checked out is read again in the
              // repository's lock (pullWithFlags currentBranch): a repository whose current branch
              // changed, or that has an unfinished operation, is skipped and said so.
              await entry.service.pullWithFlags(entry.push.remote, entry.push.targetBranch, method === "rebase" ? ["--rebase"] : [], { currentBranch: entry.push.branch });
              const pushed = await pushAndDescribe(entry.service, entry.push.remote, entry.push.branch, false,
                entry.push.setUpstream, entry.push.targetBranch, undefined, { tags: msg.tags, noVerify: msg.noVerify });
              lines[line] = `${entry.name}: ${pushed}`;
              rejected--;
              succeeded++;
            } catch (error: any) {
              if (error instanceof UpdateNotReadyError) {
                // Not updated, not pushed again: the push stays rejected.
                lines[line] = `${entry.name}: Push to ${entry.push.remote}/${entry.push.targetBranch} was rejected; not updated: ${error.message}`;
                continue;
              }
              lines[line] = `${entry.name}: ${error?.message ?? error}`;
              rejected--;
              failed++;
            }
          }
        }
      }
    }
    const detail = lines.join("\n");
    if (failed > 0) {
      void notifyError(succeeded > 0 ? "Push partially failed" : "Push failed", detail);
    } else if (rejected > 0) {
      // push.notification.partially.rejected.title / push.notification.rejected.title
      void vscode.window.showWarningMessage(`${succeeded > 0 ? "Push partially rejected" : "Push rejected"}: ${detail}`);
    } else {
      notifySuccess("Push successful", detail);
    }
  }

  /**
   * GitPushSource.createDetached: a detached HEAD pushes its revision (shown
   * as the 8-character hash) to a new branch named "detached" on the default
   * remote (GitPushSupport.getDefaultTarget, UniqueNameGenerator), with the
   * spec <revision>:refs/heads/<target> (GitPushOperation.createPushSpec).
   */
  private async _postDetachedPushPreview(service: GitService, upToHash?: string): Promise<void> {
    try {
      const revision = upToHash || (await service.git(["rev-parse", "HEAD"])).trim();
      const source = revision.substring(0, 8);
      const remotes = await service.getRemotes();
      if (remotes.length === 0) {
        this._postMessage({ type: "push-preview-loaded", remote: "", branch: source, remoteBranch: source, commits: [], upToHash: revision, noRemote: true, detached: true });
        return;
      }
      const remote = remotes.includes("origin") ? "origin" : remotes[0];
      const { branches } = await service.getBranches();
      const existing = new Set(branches.filter((branch) => branch.remote === remote).map((branch) => branch.name.slice(remote.length + 1)));
      let target = "detached";
      for (let i = 2; existing.has(target); i++) target = `detached${i}`; // UniqueNameGenerator: detached2, detached3…
      const commits = await service.getAheadCommits(remote, source, target, revision);
      this._postMessage({ type: "push-preview-loaded", remote, branch: source, remoteBranch: target, commits, upToHash: revision, detached: true, prePushHook: await prePushHookAvailable(this._gitService) });
    } catch (e: any) {
      vscode.window.showErrorMessage(`Push preview failed: ${e.message}`);
    }
  }

  /**
   * The Update Project dialog (UpdateOptionsDialog) in the Git tool window:
   * resolves with the chosen method, or undefined when it is cancelled.
   */
  public async askUpdateOptions(
    method: "merge" | "rebase",
    service: GitService = this._gitService,
  ): Promise<{ method: "merge" | "rebase"; dontShowAgain: boolean } | undefined> {
    this._updateOptionsAnswer?.(undefined);
    let resolveAnswer!: (answer: { method: "merge" | "rebase"; dontShowAgain: boolean } | undefined) => void;
    const answer = new Promise<{ method: "merge" | "rebase"; dontShowAgain: boolean } | undefined>((resolve) => {
      this._updateOptionsAnswer = resolveAnswer = resolve;
    });
    // A dialog that was never shown can never be answered: it ends as cancelled.
    if (!(await this.openGitDialog({ kind: "update-project", method }, service))) this._cancelUnshown(resolveAnswer, undefined);
    return answer;
  }

  /**
   * GitPushOperation.updateOrForcePushIfNeeded: with "Auto-update if push of the current branch was
   * rejected" the saved update method runs silently; otherwise GitRejectedPushUpdateDialog asks.
   * savePushUpdateSettings: the chosen method becomes the update method, and "Remember the update
   * method…" turns the auto-update on.
   */
  private async _askPushRejectedUpdate(description: string, service: GitService = this._gitService): Promise<"merge" | "rebase" | undefined> {
    const config = vscode.workspace.getConfiguration("intellijGit");
    const saved = config.get<string>("update.method", "merge") === "rebase" ? "rebase" : "merge";
    if (config.get<boolean>("autoUpdateIfPushRejected", false) === true) return saved;
    this._updateOptionsAnswer?.(undefined);
    let resolveAnswer!: (answer: { method: "merge" | "rebase"; dontShowAgain: boolean } | undefined) => void;
    const answer = new Promise<{ method: "merge" | "rebase"; dontShowAgain: boolean } | undefined>((resolve) => {
      this._updateOptionsAnswer = resolveAnswer = resolve;
    });
    if (!(await this.openGitDialog({ kind: "push-rejected", description, method: saved }, service))) this._cancelUnshown(resolveAnswer, undefined);
    const chosen = await answer;
    if (!chosen) return undefined;
    if (chosen.method !== saved) {
      await config.update("update.method", chosen.method, vscode.ConfigurationTarget.Global);
    }
    if (chosen.dontShowAgain) {
      await config.update("autoUpdateIfPushRejected", true, vscode.ConfigurationTarget.Global);
    }
    return chosen.method;
  }

  /**
   * GitUpdateInfoAsLog: a Log tab of the "Update Info" group named after the update time
   * (DateFormatUtil.formatDateTime), filtered to the updated ranges; one per range.
   */
  public showUpdateInfo(ranges: string[], select: boolean, service: GitService = this._gitService): void {
    const key = ranges.join(" ");
    let title = this._updateInfoTitles.get(key);
    if (!title) {
      title = `Update Info: ${new Date().toLocaleString(undefined, { year: "2-digit", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" })}`;
      this._updateInfoTitles.set(key, title);
    }
    this._serviceContext.run(service, () => this._postMessage({ type: "open-update-info-tab", filter: { branch: ranges }, title: title!, select }));
  }

  private readonly _updateInfoTitles = new Map<string, string>();

  /** A Log tab with these filters (an open tab with the same branch and paths filters is reused). */
  public openLogTab(filter: LogFilter, service: GitService = this._gitService): void {
    this._serviceContext.run(service, () => this._postMessage({ type: "open-log-tab", filter }));
  }

  /** GitUpdateSession "View Commits": the log filtered to the updated ranges. */
  public showFilteredLog(filter: LogFilter, service: GitService = this._gitService): void {
    this._serviceContext.run(service, () => this._postMessage({ type: "apply-log-filter", filter }));
  }

  /**
   * Show History of a folder (VcsLogDirectoryHistoryProvider.showFileHistoryUi): a Log tab with
   * the folder's paths filter and the HEAD branch filter, "Show Only Affected Changes" on; an
   * open tab with the same filters is reused.
   */
  public showDirectoryHistory(relativePath: string, service: GitService = this._gitService): void {
    this._serviceContext.run(service, () => this._postMessage({
      type: "open-log-tab",
      filter: { branch: ["HEAD"], paths: [relativePath || "."], sortOrder: "date" },
      showOnlyAffectedChanges: true,
    }));
  }

  /** Shows one of the IntelliJ Git dialogs the webview implements. */
  /** @returns false when the dialog was not shown (the request belongs to another repository or an older view). */
  public async openGitDialog(
    dialog: GitDialogRequest,
    service: GitService = this._gitService,
  ): Promise<boolean> {
    return this._serviceContext.run(service, async () => this._postMessage({ type: "show-git-dialog", dialog }));
  }

  /**
   * IntelliJ "Checkout Tag or Revision…" (GitCheckoutFromInputAction): a
   * reference name or commit hash, checked out as a detached HEAD.
   */
  /** @param services several repositories (the popup's common branches): the references all of them have, checked out in each. */
  public async checkoutRevision(service: GitService = this._gitService, services?: GitService[]): Promise<void> {
    await this._serviceContext.run(service, async () => {
      const all = services && services.length > 1 ? await Promise.all(services.map((root) => root.getBranches())) : undefined;
      const { branches, tags } = all
        ? {
          branches: all[0].branches.filter((branch) => all.every((other) => other.branches.some((candidate) => candidate.name === branch.name))),
          tags: all[0].tags.filter((tag) => all.every((other) => other.tags.some((candidate) => candidate.name === tag.name))),
        }
        : await service.getBranches();
      type RefItem = vscode.QuickPickItem & { reference: string };
      const refItems: RefItem[] = [
        ...branches.filter((branch) => !branch.remote).map((branch) => ({ label: branch.name, description: "Local", reference: branch.name })),
        ...branches.filter((branch) => branch.remote).map((branch) => ({ label: branch.name, description: "Remote", reference: branch.name })),
        ...tags.map((tag) => ({ label: tag.name, description: "Tag", reference: tag.name })),
      ];
      const quickPick = vscode.window.createQuickPick<RefItem>();
      quickPick.title = "Checkout";
      quickPick.placeholder = "Enter reference (branch, tag) name or commit hash:";
      quickPick.items = refItems;
      const updateItems = () => {
        const typed = quickPick.value.trim();
        quickPick.items = typed && !refItems.some((item) => item.reference === typed)
          ? [{ label: typed, description: "Reference", reference: typed, alwaysShow: true }, ...refItems]
          : refItems;
      };
      const reference = await new Promise<string | undefined>((resolve) => {
        quickPick.onDidChangeValue(updateItems);
        quickPick.onDidAccept(() => {
          const picked = quickPick.selectedItems[0]?.reference ?? quickPick.value.trim();
          resolve(picked || undefined);
          quickPick.hide();
        });
        quickPick.onDidHide(() => {
          resolve(undefined);
          quickPick.dispose();
        });
        quickPick.show();
      });
      if (!reference) return;
      if (services && services.length > 1) {
        await this.runBranchActionInRoots({ type: "checkout-revision", reference }, services);
        return;
      }
      // The list came from `service`: the checkout runs there or not at all.
      await this.runBranchAction({ type: "checkout-revision", reference }, service);
    });
  }

  /** GitRebaseDialog: run the rebase, or open the Interactive Rebase dialog for --interactive. */
  private async _rebaseWithOptions(
    msg: Extract<WebviewToExtensionMessage, { type: "rebase-with-options" }>,
  ): Promise<void> {
    const service = this._gitService;
    const root = msg.options.includes("--root");
    if (msg.options.includes("--interactive")) {
      try {
        if (msg.branch) await service.checkoutBranch(msg.branch);
        const upstream = root ? undefined : msg.upstream;
        const commits = (await service.git(["rev-list", "--reverse", "--no-merges", upstream ? `${await service.safeRev(upstream)}..HEAD` : "HEAD"]))
          .split("\n")
          .filter(Boolean);
        if (commits.length === 0) {
          vscode.window.showInformationMessage("There are no commits to rebase");
          return;
        }
        const { onto, entries } = await service.getInteractiveRebaseEntries(commits[0], {
          upstream,
          ...(msg.options.includes("--autosquash") ? { autosquash: true } : {}),
        });
        const base = msg.onto || upstream;
        const ontoHash = base ? (await service.git(["rev-parse", `${await service.safeRev(base)}^{commit}`])).trim() : onto;
        this._postMessage({
          type: "interactive-rebase-loaded",
          entries: entries.map((e) => ({
            action: e.action,
            hash: e.hash,
            shortHash: e.hash.substring(0, 8),
            subject: e.subject,
            message: e.message,
            ...(e.overrideMessage ? { overrideMessage: true } : {}),
          })),
          // --root --onto <base>: the whole history moves onto the base.
          onto: root && !msg.onto ? null : ontoHash,
          fromHash: commits[0],
          // Kept by this dialog and sent back with its execution.
          ...(msg.options.includes("--update-refs") ? { updateRefs: true } : {}),
        });
      } catch (e: any) {
        vscode.window.showErrorMessage("Cannot Start Rebase", { modal: true, detail: e?.message ?? String(e) });
        await this.refresh();
      }
      return;
    }
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Rebasing…" },
        () => service.rebaseWithOptions(msg.upstream, msg.onto, msg.branch, msg.options, msg.current),
      );
      vscode.window.showInformationMessage("Rebase successful");
    } catch (e: any) {
      if (e instanceof UpdateNotReadyError) {
        vscode.window.showErrorMessage(`Rebase failed: ${e.message}`);
      } else if (await service.isRebaseInProgress()) {
        await reportSequencerResult(service, "Rebase", e);
      } else {
        vscode.window.showErrorMessage(`Rebase failed: ${e?.message ?? e}`);
      }
    } finally {
      await this._refreshAfterMutation();
    }
  }

  private async _postPushPreview(
    branch: string,
    preferredRemote?: string,
    upstream?: string,
    upToHash?: string,
  ): Promise<void> {
    try {
      // GitPushTargetPanel without remotes: "branch → Define remote", nothing to push.
      if ((await this._gitService.getRemotes()).length === 0) {
        this._postMessage({ type: "push-preview-loaded", remote: "", branch, remoteBranch: branch, commits: [], upToHash, noRemote: true });
        return;
      }
      const { remote, remoteBranch } = await this._resolvePushTarget(
        branch,
        preferredRemote,
        upstream,
      );
      const commits = await this._gitService.getAheadCommits(
        remote,
        branch,
        remoteBranch,
        upToHash,
      );
      this._postMessage({
        type: "push-preview-loaded",
        remote,
        branch,
        remoteBranch,
        upstream:
          upstream ||
          (remoteBranch !== branch ? `${remote}/${remoteBranch}` : undefined),
        commits,
        upToHash,
        prePushHook: await prePushHookAvailable(this._gitService),
        protectedBranches: (() => {
          const patterns = vscode.workspace
            ?.getConfiguration("intellijGit")
            .get<string[]>("protectedBranches", ["master", "main"]);
          return Array.isArray(patterns) ? patterns : ["master", "main"];
        })(),
      });
    } catch (e: any) {
      vscode.window.showErrorMessage(`Push preview failed: ${e.message}`);
    }
  }

  public async showFileHistory(
    filePath: string,
    gitService: GitService = this._gitService,
    branches?: string[],
  ): Promise<void> {
    await this._loadHistory(filePath, undefined, gitService, branches);
  }

  /**
   * Runs a Git.Branch action for the active repository from outside the
   * webview (the Git Branches popup), with the same queue and handlers.
   */
  public async runBranchAction(msg: WebviewToExtensionMessage, service?: GitService): Promise<void> {
    if (!service) {
      await this._handleMessage(msg);
      return;
    }
    // The popup was built for `service`: an action picked after the active
    // repository changed must not run in the other one. A project of several
    // roots runs it in any of them (the popup's repositories).
    const current = this._getCurrentWorkspaceService();
    const project = this._multiRootProject();
    if (project && project.roots.includes(service.workspaceRoot) && this._panelRoot(current) === project.base) {
      await this._handleMessage({ ...msg, workspaceRoot: project.base }, service);
      return;
    }
    if (service.workspaceRoot !== current.workspaceRoot) {
      vscode.window.showWarningMessage("Repository changed. Run the action again.");
      return;
    }
    await this._handleMessage({ ...msg, workspaceRoot: service.workspaceRoot });
  }

  /**
   * A Git.Branch action of the branches popup on several repositories
   * ("Execute Branch Operations on All Roots": GitBranchWorker runs it in each
   * of them). The new branch and rename dialogs ask once for all of them.
   */
  public async runBranchActionInRoots(msg: WebviewToExtensionMessage, services: GitService[]): Promise<void> {
    if (services.length <= 1) {
      if (services[0]) await this.runBranchAction(msg, services[0]);
      return;
    }
    switch (msg.type) {
      case "create-branch-dialog":
      case "new-branch-from-branch":
        await this.openGitDialog(
          { kind: "new-branch", from: msg.type === "new-branch-from-branch" ? msg.from : undefined, roots: services.map((service) => service.workspaceRoot) },
          services[0],
        );
        return;
      case "fetch-push-preview":
        // GitPushBranchAction: the Push dialog of the repositories, pushing that branch.
        await this.openPushDialog(services[0], undefined, services, msg.branch);
        return;
      case "rename-branch-dialog":
        await this._openRenameBranchDialog(msg.name, services);
        return;
      case "compare-with-current": {
        // GitBranchesUIHandler.compareWithCurrent(repositories, branch): one Compare tab of all of them.
        const fixed = services.map((service) => new GitService(service.workspaceRoot));
        const currents = await Promise.all(fixed.map((service) => service.getCurrentBranch().catch(() => "HEAD")));
        const current = currents.every((name) => name === currents[0]) ? currents[0] : "HEAD";
        CompareBranchesPanel.show(this._extensionUri, fixed[0], msg.name, current, fixed);
        return;
      }
      case "show-diff-with-working-tree": {
        // GitShowDiffWithBranchAction of the repositories: one "Changes Between" tab.
        const fixed = services.map((service) => new GitService(service.workspaceRoot));
        BranchDiffPanel.show(this._extensionUri, fixed[0], msg.ref, undefined, undefined, fixed);
        return;
      }
      default: {
        // GitBranchOperation notifies once for all repositories: equal success messages of the
        // roots become one notification.
        const batch = new Map<string, number>();
        const actionBatch = new Map<string, { actions: string[]; handlers: Array<(choice: string) => unknown> }>();
        this._notificationBatch = batch;
        this._actionNotificationBatch = actionBatch;
        // GitBranchOperation: root after root while no fatal error happened; the roots that
        // succeeded before a fatal error are offered a rollback.
        const operation = ROOT_BY_ROOT_OPERATIONS[msg.type];
        const succeeded: Array<{ service: GitService; outcome: BranchRootOutcome }> = [];
        const skipped: GitService[] = [];
        let fatal: BranchRootOutcome | undefined;
        try {
          for (let index = 0; index < services.length; index++) {
            const service = services[index];
            const sink: BranchOutcomeSink = { deferFatal: !!operation?.rollback && succeeded.length > 0 };
            await this._branchOutcomes.run(sink, () => this.runBranchAction(msg, service));
            // GitRebaseProcess.doRebase: the roots are rebased one after another; a root that stops
            // (conflicts, editing) ends the run and Continue rebases the rest (getIncompleteRepositories).
            if ((msg.type === "rebase-onto" || msg.type === "checkout-and-rebase") &&
                await service.isRebaseInProgress().catch(() => false)) {
              const rest = services.slice(index + 1);
              if (rest.length > 0) setPendingRebase(service.workspaceRoot, () => this.runBranchActionInRoots(msg, rest));
              break;
            }
            if (sink.outcome?.kind === "success") succeeded.push({ service, outcome: sink.outcome });
            if (sink.outcome?.kind === "skipped") skipped.push(service);
            if (operation && sink.outcome?.kind === "fatal") {
              fatal = sink.outcome;
              break;
            }
          }
        } finally {
          this._notificationBatch = undefined;
          this._actionNotificationBatch = undefined;
          // After a fatal error there is no success notification (GitBranchOperation notifies success
          // only when !fatalErrorHappened); the rollback proposal stands for it.
          if (!fatal && skipped.length > 0) {
            // GitCheckoutOperation: "<success> in <roots>" and "Revision not found in <roots>", or, with
            // no root checked out, "Could not checkout X" (checkout.operation.in / revision.not.found).
            const names = shortRootNames(services.map((service) => service.workspaceRoot));
            const where = (list: GitService[]) => list.map((service) => names.get(service.workspaceRoot)).join(", ");
            const reference = "name" in msg && typeof msg.name === "string" ? msg.name : "reference" in msg && typeof msg.reference === "string" ? msg.reference : "";
            if (succeeded.length > 0) {
              for (const message of batch.keys()) void vscode.window.showInformationMessage(`${message} in ${where(succeeded.map((entry) => entry.service))}. Revision not found in ${where(skipped)}`);
            } else {
              void vscode.window.showErrorMessage(`Could not checkout ${reference}: Revision not found in ${where(skipped)}`);
            }
            batch.clear();
          }
          if (!fatal) {
            for (const message of batch.keys()) void vscode.window.showInformationMessage(message);
            // Notifications with actions too: one per message, its actions run in every repository.
            for (const [message, entry] of actionBatch) {
              void Promise.resolve(vscode.window.showInformationMessage(message, ...entry.actions)).then((choice) => {
                if (choice) for (const handler of entry.handlers) void handler(choice);
              });
            }
          }
        }
        if (fatal && operation?.rollback && succeeded.length > 0) {
          await this._proposeRollback(msg, operation as Required<NonNullable<typeof operation>>, fatal, succeeded);
        }
      }
    }
  }

  /** Success notifications collected while one branch action runs in several roots. */
  private _notificationBatch?: Map<string, number>;
  /** Notifications with actions collected while one branch action runs in several roots. */
  private _actionNotificationBatch?: Map<string, { actions: string[]; handlers: Array<(choice: string) => unknown> }>;

  /**
   * A notification with actions (Restore, Delete Tracked Branch…). In a branch action of several
   * roots, equal messages become one notification whose action runs for each root (GitBranchOperation).
   */
  private _notifyWithActions(message: string, actions: string[], onChoice: (choice: string) => unknown): void {
    const batch = this._actionNotificationBatch;
    if (batch) {
      const entry = batch.get(message) ?? { actions: [], handlers: [] };
      for (const action of actions) if (!entry.actions.includes(action)) entry.actions.push(action);
      entry.handlers.push(onChoice);
      batch.set(message, entry);
      return;
    }
    void Promise.resolve(vscode.window.showInformationMessage(message, ...actions)).then((choice) => {
      if (choice) return onChoice(choice);
    });
  }

  /**
   * GitBranchOperation.fatalError with successful roots: showFatalErrorDialogWithRollback ("Rollback"
   * / "Don't Rollback"), then rollback() in each of them. A rollback never discards local changes:
   * it is the opposite Git operation, which Git refuses (and is reported) rather than overwriting
   * them (IntelliJ's checkout rollback is a `--force` checkout).
   */
  private async _proposeRollback(
    msg: WebviewToExtensionMessage,
    operation: { however: string; rollback: (name: string, previous: string) => string; rollbackError: string },
    fatal: BranchRootOutcome,
    succeeded: Array<{ service: GitService; outcome: BranchRootOutcome }>,
    options: {
      /** create.branch.operation.however.the.branch.was.created.in.the.following.repositories */
      howeverPrefix?: string;
      /** Asked by an action running in the Git queue, holding the roots' locks: roll back right there. */
      inOperation?: boolean;
    } = {},
  ): Promise<void> {
    const howeverPrefix = options.howeverPrefix ?? `However, ${operation.however} has succeeded for the following`;
    const name = "name" in msg && typeof msg.name === "string" ? msg.name : "reference" in msg && typeof msg.reference === "string" ? msg.reference : "";
    const previous = [...new Set(succeeded.map((entry) => entry.outcome.previous))];
    const roots = shortRootNames(succeeded.map((entry) => entry.service.workspaceRoot));
    const proposal = [
      `${howeverPrefix} ${succeeded.length === 1 ? "repository" : "repositories"}:`,
      ...succeeded.map((entry) => roots.get(entry.service.workspaceRoot) ?? entry.service.workspaceRoot),
      operation.rollback(name, previous.length === 1 && previous[0] ? previous[0] : "previous branch"),
    ].join("\n");
    const choice = await vscode.window.showErrorMessage(
      fatal.title ?? `Could not ${operation.however} ${name}`,
      { modal: true, detail: fatal.error ? `${fatal.error}\n\n${proposal}` : proposal },
      "Rollback",
      "Don't Rollback",
    );
    if (choice !== "Rollback") return;
    const failures: string[] = [];
    for (const { service, outcome } of succeeded) {
      try {
        if (options.inOperation) {
          await this._serviceContext.run(service, async () => outcome.rollback?.());
        } else {
          await this._enqueueLockedGitOp(service, logMessageActivity(msg.type) ?? "Git checkout", async () => {
            await outcome.rollback?.();
          });
        }
      } catch (e: any) {
        failures.push(`${roots.get(service.workspaceRoot) ?? service.workspaceRoot}: ${e?.message ?? e}`);
      }
    }
    if (failures.length > 0) vscode.window.showErrorMessage(`${operation.rollbackError}: ${failures.join("\n")}`);
    await this.refresh();
  }

  /**
   * Reports how this repository's part of a branch operation ended, for runBranchActionInRoots.
   * Returns whether the handler shows a fatal error itself: not when earlier roots succeeded,
   * whose rollback proposal shows it.
   */
  private _reportBranchOutcome(outcome: BranchRootOutcome): boolean {
    const sink = this._branchOutcomes.getStore();
    if (sink) sink.outcome = outcome;
    return !(sink?.deferFatal && outcome.kind === "fatal");
  }

  /** Whether a branch operation runs as a part of one of several roots (rollback data is needed then). */
  private _inRootByRootOperation(): boolean {
    return !!this._branchOutcomes.getStore();
  }

  /** A success notification of a branch operation (one per message for several roots). */
  private _notifyBranchSuccess(message: string): void {
    if (this._notificationBatch) {
      this._notificationBatch.set(message, (this._notificationBatch.get(message) ?? 0) + 1);
      return;
    }
    void vscode.window.showInformationMessage(message);
  }

  public async selectCommit(hash: string, service: GitService = this._gitService): Promise<void> {
    this.postToWebview({ type: "select-commit", hash }, service);
  }

  public async handleBlockHistory(
    filePath: string,
    startLine: number,
    endLine: number,
    service: GitService = this._gitService,
  ): Promise<void> {
    await this._loadHistory(filePath, { startLine, endLine }, service);
  }

  private async _loadHistory(
    filePath: string,
    blockRange: { startLine: number; endLine: number } | undefined,
    service: GitService,
    /** FileHistoryFilterUi: Branch: HEAD by default; empty for every branch. */
    branches: string[] = ["HEAD"],
  ): Promise<void> {
    await this._serviceContext.run(service, async () => {
      const request = { ...this._captureWorkspaceRequest(), anyView: true };
      if (!this._isWorkspaceRequestCurrent(request)) return;
      const generation = ++this._historyGeneration;
      // FileHistoryTabsManager: the history opens in its own tab, the Log keeps loading.
      this._fileHistoryMode = true;
      await this._requestContext.run(request, async () => {
        this._postMessage({ type: "loading", loading: true });
        try {
          const history = blockRange
            ? await service.getBlockHistory(filePath, blockRange.startLine, blockRange.endLine)
            : await service.getFileHistory(filePath, branches);
          if (generation !== this._historyGeneration || !this._isWorkspaceRequestCurrent(request)) return;
          const commits = this._historyRows(history.commits, service);
          GraphBuilder.buildGraph(commits);
          const root = this._rowRoot(service);
          this._postMessage({
            type: "file-history-mode",
            filePath: blockRange ? `${filePath} (L${blockRange.startLine}-L${blockRange.endLine})` : filePath,
            historyFilePath: filePath,
            blockRange,
            commits,
            ...(blockRange ? {} : { branches }),
            ...(root ? { root } : {}),
          });
        } catch (error: any) {
          if (generation !== this._historyGeneration || !this._isWorkspaceRequestCurrent(request)) return;
          this._fileHistoryMode = false;
          this._postMessage({ type: "error", message: `History failed: ${error.message}` });
        } finally {
          if (generation === this._historyGeneration) this._postMessage({ type: "loading", loading: false });
        }
      });
    });
  }

  private async _handleMessage(msg: WebviewToExtensionMessage, service?: GitService): Promise<void> {
    // The service proxy follows the active editor. Capture its concrete
    // repository at message receipt so queued operations and confirmation
    // dialogs cannot jump to another workspace root midway through a task.
    // A commit of a log of several roots acts in its own root.
    const received = service ?? this._getCurrentWorkspaceService();
    let route = service ? { service } : this._routeInOrder(msg, received);
    if (route instanceof Promise) route = await route;
    if (route.refused) {
      this._refuseMessage(msg, route.refused);
      return;
    }
    const fixedService = route.service ?? received;
    await this._serviceContext.run(fixedService, async () => {
      this._syncWorkspaceRootState();
      const request = this._captureWorkspaceRequest();
      if (
        (msg.workspaceRoot !== undefined && msg.workspaceRoot !== request.workspaceRoot) ||
        (msg.repositoryGeneration !== undefined && msg.repositoryGeneration !== request.workspaceGeneration)
      ) {
        if (this._shouldSerializeMessage(msg.type)) {
          throw new Error("Repository changed. Refresh the Git Log and try again.");
        }
        return;
      }
      await this._requestContext.run(request, async () => {
        if (this._shouldSerializeMessage(msg.type)) {
          // An action that changes the working tree, the index, the stash or refs holds the
          // repository's lock while it runs (logMessageActivity), taken in its turn of the queue.
          const activity = logMessageActivity(msg.type);
          await this._enqueueGitOp(() =>
            this._serviceContext.run(fixedService, () =>
              this._requestContext.run(request, () => (activity
                ? withRepositoryLocks(this._lockRootsOf(fixedService), activity, () => this._handleMessageInner(msg))
                : this._handleMessageInner(msg))),
            ),
          );
        } else {
          await this._handleMessageInner(msg);
        }
      });
    });
  }

  private async _handleMessageInner(
    msg: WebviewToExtensionMessage,
  ): Promise<void> {
    switch (msg.type) {
      case "webview-ready":
        // A reloaded webview (Developer: Reload Webviews) lost the dialogs it showed.
        if (this._answerDialogShown) this._cancelPendingAnswers();
        this._webviewReady = true;
        this._postMessage({ type: "git-log-repository-changed", workspaceRoot: this._panelRoot(this._gitService), generation: this._workspaceGeneration });
        this._postMessage({ type: "log-date-format", format: this._logDateFormat() });
        this._postConsole();
        await this.refresh();
        this._flushDeferredMessages();
        break;

      case "refresh":
        this._historyGeneration += 1;
        this._fileHistoryMode = false;
        await this.refresh();
        break;

      case "fetch-log":
        this._historyGeneration += 1;
        this._fileHistoryMode = false;
        this._currentFilter = { ...msg.filter };
        await this._loadLog(this._currentFilter);
        break;

      case "fetch-more-log":
        await this._loadLog(
          { ...msg.filter, skip: msg.offset, maxCount: this._logPageSize() },
          true,
        );
        break;

      case "fetch-branches":
        await this._loadBranches();
        break;

      case "fetch-branch-sync":
        await this._postBranchSync();
        break;

      case "fetch-commit-detail": {
        // The details name the commit's repository: the webview keeps it with the selection.
        const root = this._rowRoot();
        try {
          const files = await this._gitService.getCommitFiles(msg.hash);
          const { commits } = await this._gitService.getCommitDetail(msg.hash);
          const commit = commits[0];
          if (commit && commit.parents.length > 1) {
            // VcsLogChangesBrowser of a merge: merged conflicts + changes to each parent.
            const merge = await this._gitService.getMergeCommitChanges(commit.hash, commit.parents);
            const subjects = await Promise.all(commit.parents.map((parent) =>
              this._gitService.getCommitDetail(parent).then((detail) => detail.commits[0]?.subject ?? "", () => "")));
            this._postMessage({
              type: "commit-detail-loaded",
              commit,
              files: merge.files,
              requestId: msg.requestId,
              changesToParents: merge.changesToParents.map((entry, index) => ({ ...entry, subject: subjects[index] })),
              ...(root ? { root } : {}),
            });
          } else if (commit) {
            this._postMessage({
              type: "commit-detail-loaded",
              commit,
              files,
              requestId: msg.requestId,
              ...(root ? { root } : {}),
            });
          } else {
            throw new Error("Commit not found");
          }
        } catch (error: any) {
          this._postMessage({ type: "commit-detail-error", hash: msg.hash, requestId: msg.requestId, message: error.message, ...(root ? { root } : {}) });
        }
        break;
      }

      case "open-commit-tool-window":
        await vscode.commands.executeCommand("intellijGit.commitPanel.focus");
        break;

      case "fetch-commits-changes": {
        try {
          const changes = [];
          for (const [index, hash] of msg.hashes.slice(0, 50).entries()) {
            // A log of several roots: each commit's changes come from its row's root.
            const route = await this._routeMessage({ type: "fetch-commit-detail", hash, repositoryRoot: msg.roots?.[index] || msg.repositoryRoot }, this._gitService);
            if (route.refused) throw new Error(route.refused);
            changes.push({ hash, files: await (route.service ?? this._gitService).getCommitFiles(hash) });
          }
          this._postMessage({ type: "commits-changes-loaded", requestId: msg.requestId, changes });
        } catch (error: any) {
          this._postMessage({ type: "commits-changes-error", requestId: msg.requestId, message: error.message });
        }
        break;
      }

      case "open-diff": {
        const workspaceRoot = this._gitService.workspaceRoot;
        let leftRef = msg.leftRef;
        let rightRef = msg.rightRef;
        if (!leftRef || !rightRef) {
          if (!msg.hash) {
            break;
          }
          const { commits } = await this._gitService.getCommitDetail(msg.hash);
          const commit = commits[0];
          rightRef = msg.hash;
          leftRef = commit?.parents[0] || "__empty__";
        }
        const leftPath = msg.leftFilePath || msg.filePath;
        const rightPath = msg.rightFilePath || msg.filePath;
        const leftUri = GitFileContentProvider.createUri(
          leftPath,
          leftRef,
          workspaceRoot,
        );
        const rightUri = rightRef === "__working__"
          ? vscode.Uri.file(path.join(workspaceRoot, rightPath))
          : GitFileContentProvider.createUri(
              rightPath,
              rightRef,
              workspaceRoot,
            );
        const title =
          msg.title ||
          `${msg.filePath} (${leftRef === "__empty__" ? "Initial" : leftRef.substring(0, 8)} ↔ ${rightRef.substring(0, 8)})`;
        await executeDiff(leftUri,
          rightUri,
          title,
          ...(msg.preview ? [{ preview: true, preserveFocus: true }] : []),
        );
        break;
      }

      case "checkout-branch":
        await this._checkoutBranchLikeIntelliJ(msg.name);
        break;

      case "checkout-and-rebase": {
        // IntelliJ GitCheckoutWithRebaseAction runs at once in the
        // background ("Rebasing X…"), without a confirmation.
        try {
          let target = msg.name;
          const { branches } = await this._gitService.getBranches();
          const remote = branches.find((branch) => branch.remote && branch.name === msg.name)?.remote;
          if (remote) {
            // checkoutAndRebaseRemote: a local branch tracking the remote one
            // (named like it); ask for a name when that name is taken.
            target = msg.name.slice(remote.length + 1);
            const existing = branches.find((branch) => !branch.remote && branch.name === target);
            if (existing && existing.upstream !== msg.name) {
              const name = await this._askBeforeOperation(() => vscode.window.showInputBox({
                title: `Checkout ${msg.name}`,
                prompt: "New branch name",
                value: target,
                validateInput: (value) =>
                  !value.trim()
                    ? "Branch name cannot be empty"
                    : branches.some((branch) => !branch.remote && branch.name === value.trim())
                      ? `Branch '${value.trim()}' already exists`
                      : undefined,
              }));
              if (!name) {
                this._reportBranchOutcome({ kind: "fatal" });
                break;
              }
              target = name.trim();
            }
            if (!branches.some((branch) => !branch.remote && branch.name === target)) {
              await this._gitService.git(["branch", "--track", "--", target, msg.name]);
            }
          }
          const onto = await this._gitService.getCurrentBranch().catch(() => "");
          await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: `Rebasing ${target}…` },
            () => this._gitService.checkoutAndRebase(target),
          );
          // rebase.notification.successful.title / rebase.notification.successful.rebased.checkout.message
          this._notifyBranchSuccess(`Rebase successful: Checked out ${target} and rebased it${onto ? ` on ${onto}` : ""}`);
          this._reportBranchOutcome({ kind: "success" });
          await this.refresh();
        } catch (e: any) {
          // Conflicts open the Conflicts dialog (GitConflictResolver.merge).
          this._reportBranchOutcome({ kind: "fatal" });
          void reportSequencerResult(this._gitService, "Rebase", e);
          await this.refresh();
        }
        break;
      }

      case "create-branch":
        try {
          await this._gitService.createBranch(msg.name, msg.from);
          // create.branch.operation.branch.created
          vscode.window.showInformationMessage(`Branch ${msg.name} was created`);
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Create branch failed: ${e.message}`);
        }
        break;

      case "delete-branch":
        await this._deleteBranchLikeIntelliJ(msg.name);
        break;

      case "cherry-pick":
        try {
          await this._cherryPickCommit(msg.hash);
          // GitApplyChangesProcess: "{0} successful" with "<hash> <subject>".
          notifySuccess("Cherry-pick successful", await this._commitDetailsOf([msg.hash]));
        } catch (e: any) {
          if (!(await this._reportConflictStop("Cherry-pick", e))) {
            vscode.window.showErrorMessage(`Cherry-pick failed: ${e.message}`);
          }
        } finally {
          await this._refreshAfterMutation();
        }
        break;

      case "drop-commits": {
        const oldest = msg.hashes[0];
        if (!oldest || !(await this._ensureCommitsEditable(msg.hashes, oldest, "Could not Drop Commits"))) break;
        // GitDropLogAction: the checks, the confirmation, then the operation (with the lock).
        if (!(await this._confirmDropBeforeOperation(msg.hashes, oldest))) break;
        const service = this._gitService;
        try {
          const oldHead = await this._headOf(service);
          const { onto, entries } = await service.getInteractiveRebaseEntries(oldest, { autosquash: false });
          const dropped = new Set(msg.hashes);
          if (msg.hashes.some((hash) => !entries.some((entry) => entry.hash === hash))) {
            throw new Error("Selected commits must be non-merge commits of the current branch");
          }
          const { localChanges } = await service.runWithPreservedLocalChanges("drop", () => service.executeInteractiveRebase(
            onto,
            entries.map((entry) => ({ hash: entry.hash, action: dropped.has(entry.hash) ? "drop" : "pick" })),
          ));
          // GitDropLogAction: "Dropped N commits" with the quoted subjects, newest first.
          const subjects = [...msg.hashes].reverse().map((hash) => entries.find((entry) => entry.hash === hash)?.subject ?? hash);
          await this._notifyCommitEditingSuccess(service, `Dropped ${msg.hashes.length} commits`, this._quotedSubjects(subjects), oldHead, DROP_UNDO);
          this._reportPreservedLocalChanges(service, localChanges, "drop");
        } catch (e: any) {
          await this._reportCommitEditingFailure(service, "Could not Drop Commits", e, "drop");
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      }

      case "squash-commits": {
        const oldest = msg.hashes[0];
        if (!oldest || msg.hashes.length < 2) break;
        if (!(await this._ensureCommitsEditable(msg.hashes, oldest, "Could not Squash Commits"))) break;
        try {
          const { onto, entries } = await this._gitService.getInteractiveRebaseEntries(oldest, { autosquash: false });
          const selected = msg.hashes.map((hash) => entries.find((entry) => entry.hash === hash));
          if (selected.some((entry) => !entry)) {
            throw new Error("Selected commits must be non-merge commits of the current branch");
          }
          if (msg.message === undefined) {
            this._postMessage({
              type: "squash-commits-dialog",
              hashes: msg.hashes,
              // The log selection lists the newest commit first.
              message: prettySquashMessage(selected.map((entry) => entry!.message).reverse()),
            });
            break;
          }
          // Keep the oldest selected commit in place and fold the others into it.
          const squashed = new Set(msg.hashes.slice(1));
          const todo: Array<{ action: string; hash: string; message?: string }> = [];
          for (const entry of entries) {
            if (squashed.has(entry.hash)) continue;
            if (entry.hash === oldest) {
              todo.push({ action: "pick", hash: entry.hash, message: msg.message });
              for (const hash of msg.hashes.slice(1)) todo.push({ action: "squash", hash });
            } else {
              todo.push({ action: "pick", hash: entry.hash });
            }
          }
          const service = this._gitService;
          const oldHead = await this._headOf(service);
          const { localChanges } = await service.runWithPreservedLocalChanges("squash", () => service.executeInteractiveRebase(onto, todo));
          // GitSquashLogAction: "Commits Squashed" with Undo.
          await this._notifyCommitEditingSuccess(service, "Commits Squashed", undefined, oldHead, {
            impossibleTitle: "Cannot Undo Squash",
            failedTitle: "Undo Squash Failed",
          });
          this._reportPreservedLocalChanges(service, localChanges, "squash");
        } catch (e: any) {
          await this._reportCommitEditingFailure(this._gitService, "Could not Squash Commits", e, "squash");
        } finally {
          if (msg.message !== undefined) await this._refreshAfterMutation();
        }
        break;
      }

      case "browse-repo-at-revision": {
        try {
          // GitBrowseRepoAtRevisionAction: the "Repositories" tool window.
          await showRepositoryBrowser(this._gitService, msg.hash);
        } catch (e: any) {
          vscode.window.showErrorMessage(`Show repository at revision failed: ${e.message}`);
        }
        break;
      }

      case "compare-with-local": {
        try {
          const files = await this._gitService.compareWithWorkingTree(msg.hash);
          this._postMessage({
            type: "compare-commits-loaded",
            hash1: msg.hash,
            hash2: "__working__",
            files,
          });
        } catch (e: any) {
          vscode.window.showErrorMessage(`Compare with local failed: ${e.message}`);
        }
        break;
      }

      case "cherry-pick-multiple": {
        let picked = 0;
        try {
          for (const hash of msg.hashes) {
            await this._cherryPickCommit(hash);
            picked++;
          }
          notifySuccess("Cherry-pick successful", await this._commitDetailsOf(msg.hashes));
        } catch (e: any) {
          if (!(await this._reportConflictStop("Cherry-pick", e))) {
            vscode.window.showErrorMessage(
              `Cherry-pick failed after ${picked}/${msg.hashes.length} commits: ${e.message}`,
            );
          }
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      }

      case "revert-commit":
        try {
          await this._gitService.revertCommit(msg.hash);
          notifySuccess("Revert successful", await this._commitDetailsOf([msg.hash]));
        } catch (e: any) {
          if (!(await this._reportConflictStop("Revert", e))) {
            vscode.window.showErrorMessage(`Revert failed: ${e.message}`);
          }
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      case "revert-commits":
        // GitRevertAction with several commits: one revert commit per commit, newest first.
        try {
          await this._gitService.revertCommits(msg.hashes);
          notifySuccess("Revert successful", await this._commitDetailsOf(msg.hashes));
        } catch (e: any) {
          if (!(await this._reportConflictStop("Revert", e))) {
            vscode.window.showErrorMessage(`Revert failed: ${e.message}`);
          }
        } finally {
          await this._refreshAfterMutation();
        }
        break;

      case "extract-changes-from-commit": {
        const target = msg.targetPath;
        const renamed = target !== undefined && msg.filePaths.length === 1 && msg.filePaths[0] !== target;
        if (await getFromRevision(this._gitService, msg.hash, renamed ? [target] : msg.filePaths, renamed
          ? { apply: () => this._gitService.getFileFromRevision(msg.hash, msg.filePaths[0], target) }
          : {})) {
          await this.refresh();
        }
        break;
      }

      case "reset-to-commit": {
        // Webview already handles the confirm modal (info severity for
        // soft/mixed, danger for hard). No native warning needed.
        try {
          await this._gitService.resetToCommit(msg.hash, msg.mode);
          vscode.window.showInformationMessage(
            "Reset successful",
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Reset failed: ${e.message}`);
        }
        break;
      }

      case "create-tag":
        try {
          await this._gitService.createTag(msg.name, msg.hash);
          vscode.window.showInformationMessage(`Created tag '${msg.name}'`);
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Create tag failed: ${e.message}`);
        }
        break;

      case "copy-to-clipboard":
        await vscode.env.clipboard.writeText(msg.text);
        break;

      case "rename-branch": {
        // GitBrancher.renameBranch / renameBranchAndUnsetUpstream in every root of the dialog.
        const project = this._multiRootProject();
        const services = msg.roots && project
          ? msg.roots.filter((root) => project.roots.includes(root)).map((root) => project.service(root))
          : [this._gitService];
        // GitRenameBranchOperation: root after root; the first failure ends it, and the roots renamed
        // before are offered a rollback (rename back, with their upstream).
        const renamed: Array<{ service: GitService; upstream?: string }> = [];
        try {
          for (const service of services) {
            const upstream = msg.unsetUpstream
              ? (await service.gitAllowNonZero(["for-each-ref", "--format=%(upstream:short)", `refs/heads/${msg.oldName}`]).catch(() => "")).trim() || undefined
              : undefined;
            await service.renameBranch(msg.oldName, msg.newName);
            if (msg.unsetUpstream) await service.git(["branch", "--unset-upstream", "--", msg.newName]);
            // markSuccessful: renamed (and its upstream unset when asked).
            renamed.push({ service, upstream });
          }
          // git.rename.branch.was.renamed.to
          vscode.window.showInformationMessage(`Branch ${msg.oldName} was renamed to ${msg.newName}`);
        } catch (e: any) {
          // git.rename.branch.could.not.rename.from.to
          const title = `Could not rename ${msg.oldName} to ${msg.newName}`;
          const done = renamed;
          if (done.length > 0) {
            const names = shortRootNames(done.map((entry) => entry.service.workspaceRoot));
            const choice = await vscode.window.showErrorMessage(title, {
              modal: true,
              detail: `${e?.message ?? e}\n\nHowever, rename has succeeded for the following ${done.length === 1 ? "repository" : "repositories"}:\n` +
                `${done.map((entry) => names.get(entry.service.workspaceRoot)).join("\n")}\nYou may rollback (rename branch back to ${msg.oldName}) not to let branches diverge.`,
            }, "Rollback", "Don't Rollback");
            if (choice === "Rollback") {
              const failures: string[] = [];
              for (const entry of done) {
                try {
                  await entry.service.renameBranch(msg.newName, msg.oldName);
                  if (entry.upstream) await entry.service.setUpstream(msg.oldName, entry.upstream);
                } catch (rollbackError: any) {
                  failures.push(`${names.get(entry.service.workspaceRoot)}: ${rollbackError?.message ?? rollbackError}`);
                }
              }
              if (failures.length > 0) vscode.window.showErrorMessage(`Rollback failed: ${failures.join("\n")}`);
              else vscode.window.showInformationMessage(`Rollback successful: Renamed back to ${msg.oldName}`);
            }
          } else {
            vscode.window.showErrorMessage(`${title}: ${e?.message ?? e}`);
          }
        } finally {
          await this.refresh();
        }
        break;
      }

      case "merge-branch":
        try {
          // IntelliJ GitBrancher.merge: no dialog, a background task, then
          // "Merged X to Y" that proposes deleting a merged local branch.
          const service = this._gitService;
          const target = await service.getCurrentBranch();
          const isLocalBranch = Boolean(
            (await service.gitAllowNonZero(["for-each-ref", "--format=%(refname)", `refs/heads/${msg.name}`])).trim(),
          );
          const before = this._inRootByRootOperation() ? (await service.headState()).hash : undefined;
          await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: `Merging ${msg.name}…` },
            () => service.mergeBranch(msg.name),
          );
          // GitMergeOperation.rollback: reset to the commit before merging, keeping the local
          // changes (smartRollback: GitPreservingProcess around `reset --hard`).
          this._reportBranchOutcome({
            kind: "success",
            rollback: before ? async () => {
              const { localChanges } = await service.runWithPreservedLocalChanges("merge", () => service.resetToCommit(before, "hard"));
              this._reportPreservedLocalChanges(service, localChanges, "merge");
            } : undefined,
          });
          await this.refresh();
          const offerDelete = isLocalBranch && !this._isProtectedBranchName(msg.name);
          const deleteLabel = `Delete ${msg.name}`;
          // The notification may stay open indefinitely: never hold the Git queue.
          void vscode.window.showInformationMessage(
            `Merged ${msg.name} to ${target}`,
            ...(offerDelete ? [deleteLabel] : []),
          ).then((choice) => {
            if (choice !== deleteLabel) return;
            return this._enqueueGitOp(() =>
              this._serviceContext.run(service, () => this._deleteBranchLikeIntelliJ(msg.name)),
            );
          });
        } catch (e: any) {
          // GitMergeOperation: conflicts count as merged (resolved in the Conflicts dialog, rolled
          // back with `reset --merge`); any other error is fatal.
          const service = this._gitService;
          const shown = service.getOperationState().type === "merge"
            ? this._reportBranchOutcome({ kind: "success", rollback: async () => { await service.git(["reset", "--merge"]); } })
            : this._reportBranchOutcome({ kind: "fatal", title: `Could Not Merge ${msg.name}`, error: String(e?.message ?? e) });
          // Conflicts open the Conflicts dialog (GitConflictResolver.merge).
          if (shown) void reportSequencerResult(this._gitService, "Merge", e, msg.name);
          await this.refresh();
        }
        break;

      case "rebase-onto": {
        // IntelliJ GitRebaseBranchAction: no confirmation, background task.
        try {
          const rebased = await this._gitService.getCurrentBranch().catch(() => "");
          await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: `Rebasing onto ${msg.name}…` },
            () => this._gitService.rebaseOnto(msg.name),
          );
          // rebase.notification.successful.title / rebase.notification.successful.rebased.message
          this._notifyBranchSuccess(`Rebase successful: Rebased${rebased && rebased !== "HEAD" ? ` ${rebased}` : ""} on ${msg.name}`);
          this._reportBranchOutcome({ kind: "success" });
          await this.refresh();
        } catch (e: any) {
          this._reportBranchOutcome({ kind: "fatal" });
          void reportSequencerResult(this._gitService, "Rebase", e);
          await this.refresh();
        }
        break;
      }

      case "set-upstream":
        try {
          const [preferredRemote, ...rest] = msg.upstream.split("/");
          const resolvedRemote = await this._resolveRemote(preferredRemote);
          const upstreamBranch = rest.join("/") || msg.branch;
          const resolvedUpstream = `${resolvedRemote}/${upstreamBranch}`;
          await this._gitService.setUpstream(msg.branch, resolvedUpstream);
          vscode.window.showInformationMessage(
            `Set upstream of '${msg.branch}' to '${resolvedUpstream}'`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Set upstream failed: ${e.message}`);
        }
        break;

      // ── Branches pane (IntelliJ Branches dashboard / Git.Branch actions) ──

      case "toggle-branch-favorite": {
        const service = this._gitService;
        await toggleFavoriteRef(service.workspaceRoot, msg.refType, msg.name);
        const { branches, tags } = await service.getBranches();
        this._postBranchFavorites(service, branches, tags);
        break;
      }

      case "fetch-branch-worktrees":
        await this._postBranchWorktrees(this._gitService);
        break;

      case "open-worktree":
        // OpenWorkingTreeAction / GitOpenExistingWorkingTreeForLocalBranchAction.
        await vscode.commands.executeCommand(
          "vscode.openFolder",
          vscode.Uri.file(msg.path),
          { forceNewWindow: true },
        );
        break;

      case "new-worktree-from-ref":
        // An empty ref: GitCreateWorkingTreeAction without a branch ("Select branch").
        this._openNewWorktreeDialog(msg.ref || undefined);
        break;

      case "worktree-create":
        await this._createWorktree(msg.ref, msg.path, msg.newBranch);
        break;

      case "worktree-prune": {
        // PruneWorkingTreesAction: Git.WorkingTrees.dialog.prune.worktree.*
        const prunable = (await this._gitService.worktreeList().catch(() => [])).filter((worktree) => worktree.prunable);
        if (prunable.length === 0) {
          vscode.window.showInformationMessage("No worktrees to prune");
          break;
        }
        const names = prunable.map((worktree) => path.basename(worktree.path)).join(", ");
        const choice = await vscode.window.showWarningMessage(
          "Prune Worktrees",
          { modal: true, detail: `Remove Git records for missing worktrees: \`${names}\`?` },
          "Prune Worktrees",
        );
        if (choice !== "Prune Worktrees") break;
        try {
          await this._gitService.git(["worktree", "prune"]);
          vscode.window.showInformationMessage("Successfully pruned worktrees");
        } catch (e: any) {
          vscode.window.showErrorMessage(`Failed to prune worktrees: ${e?.message ?? e}`);
        }
        await this._postWorktrees();
        break;
      }

      case "worktree-lock":
        // GitToggleLockWorkingTreeAction
        try {
          await this._gitService.git(["worktree", msg.lock ? "lock" : "unlock", "--", msg.path]);
        } catch (e: any) {
          vscode.window.showErrorMessage(`${msg.lock ? "Lock" : "Unlock"} worktree failed: ${e?.message ?? e}`);
        }
        await this._postWorktrees();
        break;

      case "checkout-and-update": {
        // GitCheckoutWithUpdateAction: checkout, then update from the tracked branch.
        await this._handleMessageInner({ type: "checkout-branch", name: msg.name });
        if ((await this._gitService.getCurrentBranch()) !== msg.name) break;
        await this._handleMessageInner({ type: "update-branch", name: msg.name, strategy: "merge" });
        break;
      }

      case "update-branches": {
        // UpdateSelectedBranchAction for several branches.
        const failures: string[] = [];
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "Updating branches…" },
          async () => {
            for (const name of msg.names) {
              try {
                await this._gitService.updateTrackingBranch(name, "merge");
              } catch (e: any) {
                failures.push(`${name}: ${e?.message ?? e}`);
              }
            }
          },
        );
        if (failures.length > 0) {
          vscode.window.showErrorMessage(`Update failed: ${failures.join("; ")}`);
        } else {
          vscode.window.showInformationMessage(
            `Updated ${msg.names.length} ${msg.names.length === 1 ? "branch" : "branches"}`,
          );
        }
        await this._refreshAfterMutation(true);
        break;
      }

      case "delete-refs": {
        // DeleteBranchAction: tags, local branches first, then remote branches.
        for (const name of msg.tags) await this._deleteTagLikeIntelliJ(name);
        for (const name of msg.localBranches) await this._deleteBranchLikeIntelliJ(name);
        if (msg.remoteBranches.length > 0) {
          const { branches } = await this._gitService.getBranches();
          await this._deleteRemoteBranches(
            msg.remoteBranches.flatMap((fullName) => {
              const remote = branches.find((branch) => branch.remote && branch.name === fullName)?.remote;
              return remote ? [{ remote, name: fullName.slice(remote.length + 1) }] : [];
            }),
          );
        }
        break;
      }

      case "compare-two-branches":
        // ShowArbitraryBranchesDiffAction: GitBrancher.compareAny.
        CompareBranchesPanel.show(
          this._extensionUri,
          new GitService(this._gitService.workspaceRoot),
          msg.branch,
          msg.otherBranch,
        );
        break;

      case "show-branches-files-diff":
        // ShowArbitraryBranchesFileDiffAction: GitBrancher.showDiff.
        BranchDiffPanel.show(
          this._extensionUri,
          new GitService(this._gitService.workspaceRoot),
          msg.branch,
          msg.otherBranch,
        );
        break;

      case "show-diff-with-working-tree":
        // GitShowDiffWithRefAction: GitShowDiffWithBranchPanel.showAsTab.
        BranchDiffPanel.show(
          this._extensionUri,
          new GitService(this._gitService.workspaceRoot),
          msg.ref,
        );
        break;

      case "update-branch": {
        try {
          const strategy: "merge" | "rebase" =
            msg.strategy === "rebase" ? "rebase" : "merge";
          // GitBranchActionsUtil.updateBranches: the current branch goes through the update
          // process ("N files updated in M commits"), another one is fetched ("Fetched 1 targets").
          const service = this._gitService;
          const isCurrent = await Promise.resolve().then(() => service.getCurrentBranch()).then((current) => current === msg.name, () => false);
          const before = isCurrent ? String(await Promise.resolve().then(() => service.gitAllowNonZero(["rev-parse", "HEAD"])).catch(() => "")).trim() : "";
          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: `Updating branch '${msg.name}'...`,
            },
            async () => {
              await this._gitService.updateTrackingBranch(msg.name, strategy);
            },
          );
          if (isCurrent) await notifyUpdated(this._gitService, before || undefined);
          else this._notifyBranchSuccess("Fetched 1 targets"); // branches.fetch.finished
        } catch (e: any) {
          // notification.title.update.failed
          void notifyError(UPDATE_FAILED, e?.message ?? String(e));
        } finally {
          await this._refreshAfterMutation(true);
        }
        break;
      }

      case "compare-with-current":
        // Open the compare view in the main editor area as a separate webview
        // panel — mirrors IntelliJ's behaviour where Compare with X opens a
        // full editor tab rather than living in the bottom Git panel.
        try {
          // The main providers use a workspace-switching proxy. An editor tab
          // must stay bound to the repository it was opened from, otherwise
          // changing the active editor can silently redirect refresh/diff
          // actions to another workspace root.
          const compareGitService = new GitService(
            this._gitService.workspaceRoot,
          );
          const current = await compareGitService.getCurrentBranch();
          // GitBranchesUIHandler.compareWithCurrent: compare(selected, current),
          // so the upper pane lists commits of the selected branch.
          CompareBranchesPanel.show(
            this._extensionUri,
            compareGitService,
            msg.name,
            current,
          );
        } catch (e: any) {
          vscode.window.showErrorMessage(`Compare failed: ${e.message}`);
        }
        break;

      case "sort-order":
        this._currentFilter.sortOrder = msg.order;
        await this._loadLog(this._currentFilter);
        break;

      case "go-to-hash": {
        const targetHash = msg.hash.trim();
        if (targetHash) {
          this._postMessage({ type: "select-commit", hash: targetHash });

        }
        break;
      }

      case "webview-focus":
        await vscode.commands.executeCommand(
          "setContext",
          "intellijGitFocus",
          msg.focused,
        );
        // Local changes may have changed since the last refresh (Fixup…, Squash Into…).
        if (msg.focused) await this._postLogActionsContext();
        break;

      case "fetch-authors": {
        try {
          const authors = await this._gitService.getAuthors();
          this._postMessage({ type: "authors-loaded", authors });
        } catch {
          this._postMessage({ type: "authors-loaded", authors: [] });
        }
        try {
          const ident = await this._gitService.getCurrentUserIdent();
          const match = ident.match(/^(.*?)\s*<([^>]*)>$/);
          this._postMessage({
            type: "log-current-user",
            name: match ? match[1] : ident,
            email: match ? match[2] : "",
          });
        } catch {
          // No configured user: "me" and My Commits stay unavailable.
        }
        break;
      }

      case "pick-log-filter-paths": {
        const root = this._gitService.workspaceRoot;
        const picked = await vscode.window.showOpenDialog({
          title: "Select Paths",
          defaultUri: vscode.Uri.file(root),
          canSelectFiles: true,
          canSelectFolders: true,
          canSelectMany: true,
          openLabel: "Select",
        });
        if (!picked) break;
        const paths = picked
          .map((uri) => path.relative(root, uri.fsPath).split(path.sep).join("/"))
          .filter((relative) => relative && !relative.startsWith(".."));
        this._postMessage({ type: "log-filter-paths-picked", paths: paths.length > 0 ? paths : [] });
        break;
      }

      case "fetch-branches-containing": {
        const root = this._rowRoot();
        try {
          const branches = await this._gitService.getBranchesContaining(
            msg.hash,
          );
          this._postMessage({
            type: "branches-containing-loaded",
            hash: msg.hash,
            branches,
            ...(root ? { root } : {}),
          });
        } catch {
          this._postMessage({
            type: "branches-containing-loaded",
            hash: msg.hash,
            branches: [],
            ...(root ? { root } : {}),
          });
        }
        break;
      }
      case "fetch-cherry-picked": {
        try {
          const cherryHashes = await this._gitService.getCherryPickedCommits(
            msg.compareBranch,
          );
          this._postMessage({
            type: "cherry-picked-loaded",
            hashes: Array.from(cherryHashes),
          });
        } catch (e: any) {
          this._postMessage({ type: "cherry-picked-loaded", hashes: [] });
        }
        break;
      }

      case "log-view-activated":
        this._fileHistoryMode = msg.history === true;
        if (msg.filter) this._currentFilter = { ...msg.filter };
        break;

      case "show-file-history": {
        try {
          await this.showFileHistory(msg.filePath, undefined, msg.branches);
        } catch (e: any) {
          vscode.window.showErrorMessage(`File history failed: ${e.message}`);
        }
        break;
      }

      case "open-file-readonly": {
        const uri = GitFileContentProvider.createUri(
          msg.filePath,
          msg.hash,
          this._gitService.workspaceRoot,
        );
        await vscode.commands.executeCommand("vscode.open", uri);
        break;
      }

      case "diff-with-local": {
        const leftUri = GitFileContentProvider.createUri(
          msg.filePath,
          msg.hash,
          this._gitService.workspaceRoot,
        );
        const absPath = path.join(this._gitService.workspaceRoot, msg.localPath ?? msg.filePath);
        const rightUri = vscode.Uri.file(absPath);
        const title = `${msg.localPath ?? msg.filePath} (${msg.hash.substring(0, 8)} ↔ Local)`;
        await executeDiff(leftUri,
          rightUri,
          title,
        );
        break;
      }

      case "copy-file-path": {
        let copyPath: string;
        if (msg.relative) {
          copyPath = msg.path;
        } else {
          copyPath = path.join(this._gitService.workspaceRoot, msg.path);
        }
        await vscode.env.clipboard.writeText(copyPath);
        break;
      }

      // ── Vcs.RepositoryChangesBrowserMenu ──

      case "apply-selected-changes": {
        // RevertCommittedStuffAbstractAction: "{Revert|Apply} Changes" through PatchApplier.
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
          await this._refreshAfterMutation();
        }
        break;
      }

      case "extract-selected-changes": {
        // GitExtractSelectedChangesAction (GitSingleCommitEditingAction checks).
        const failureTitle = "Could Not Extract Selected Changes";
        if (!(await this._ensureCommitsEditable([msg.hash], msg.hash, failureTitle))) break;
        const service = this._gitService;
        if (msg.message === undefined) {
          try {
            const { commits } = await service.getCommitDetail(msg.hash);
            const commit = commits[0];
            if (!commit) throw new Error("Commit not found");
            this._postMessage({
              type: "extract-changes-dialog",
              hash: commit.hash,
              shortHash: commit.hash.substring(0, 8),
              author: commit.authorName,
              message: [commit.subject, commit.body.trimEnd()].filter((part) => part.trim()).join("\n\n"),
              filePaths: msg.filePaths,
            });
          } catch (e: any) {
            vscode.window.showErrorMessage(failureTitle, { modal: true, detail: e?.message ?? String(e) });
          }
          break;
        }
        try {
          const oldHead = await this._headOf(service);
          const extracted = await service.extractSelectedChanges(msg.hash, msg.filePaths, msg.message);
          await this._notifyCommitEditingSuccess(service, "Changes extracted", undefined, oldHead, {
            impossibleTitle: "Cannot undo extract changes",
            failedTitle: "Undo extract changes failed",
          });
          await this._refreshAfterMutation();
          // focusCommitWhenReady(commitToFocus = the extracted commit)
          this._postMessage({ type: "select-commit", hash: extracted, ...(this._multiRootProject()?.roots.includes(service.workspaceRoot) ? { root: service.workspaceRoot } : {}) });
        } catch (e: any) {
          vscode.window.showErrorMessage(failureTitle, { modal: true, detail: e?.message ?? String(e) });
          await this._refreshAfterMutation();
        }
        break;
      }

      case "drop-selected-changes": {
        // GitDropSelectedChangesAction / GitDropSelectedChangesOperation.
        const failureTitle = "Could Not Drop Selected Changes";
        if (!(await this._ensureCommitsEditable([msg.hash], msg.hash, failureTitle))) break;
        const service = this._gitService;
        try {
          const oldHead = await this._headOf(service);
          const { localChanges } = await service.runWithPreservedLocalChanges("drop selected changes", () =>
            service.dropSelectedChanges(msg.hash, msg.filePaths));
          await this._notifyCommitEditingSuccess(service, "Changes dropped", undefined, oldHead, {
            impossibleTitle: "Cannot undo drop changes",
            failedTitle: "Undo drop changes failed",
          });
          this._reportPreservedLocalChanges(service, localChanges, "drop selected changes");
        } catch (e: any) {
          await this._reportCommitEditingFailure(service, failureTitle, e, "drop selected changes");
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      }

      case "drop-confirm-answer": {
        const resolve = this._dropConfirmAnswer;
        this._dropConfirmAnswer = undefined;
        if (!this._dropConfirmAnswer && !this._updateOptionsAnswer) this._answerDialogShown = false;
        resolve?.({ ok: msg.ok, dontAskAgain: msg.dontAskAgain });
        break;
      }

      case "autosquash-commit": {
        // CommitChangeListDialog of GitAutoSquashCommitAction; "Commit and Rebase…"
        // (GitRebaseAfterCommitExecutor) then edits the commits from the target on.
        const service = this._gitService;
        try {
          await service.commitPaths(msg.message, msg.filePaths, msg.options);
        } catch (e: any) {
          vscode.window.showErrorMessage("Commit failed", { modal: true, detail: e?.message ?? String(e) });
          await this._refreshAfterMutation();
          break;
        }
        // CommitChangeListDialog: VcsConfiguration.saveCommitMessage.
        saveCommitMessage(msg.message);
        await this._refreshAfterMutation();
        if (msg.then === "push") {
          await vscode.commands.executeCommand("intellijGit.push");
        } else if (msg.then === "rebase") {
          await this._handleMessage({ type: "fetch-interactive-rebase", hash: msg.hash }, service);
        }
        break;
      }

      case "dialog-space": {
        // The webview checks that the panel really grew (the Log may have been moved out of the
        // panel) and asks for the restore only when it did.
        if (msg.request || msg.restore) {
          await Promise.resolve(vscode.commands.executeCommand("workbench.action.toggleMaximizedPanel")).catch(() => undefined);
        }
        break;
      }

      case "autosquash-refresh": {
        // ChangesView.Refresh in the Commit Changes dialog: the local changes again.
        this._postMessage({ type: "autosquash-changes", changes: await this._autosquashChanges(this._gitService) });
        break;
      }

      case "autosquash-rollback": {
        // RollbackDialogAction → RollbackChangesDialog → RollbackWorker: tracked files get their
        // HEAD content back; added files are unversioned, or deleted with "Delete local copies".
        const service = this._gitService;
        try {
          const { staged } = await service.getStatus({ untracked: false });
          const added = new Set(staged.filter((file) => file.status === "added").map((file) => file.path));
          const keep = msg.paths.filter((filePath) => added.has(filePath) && !msg.deleteAdded);
          if (keep.length > 0) await service.unstageFiles(keep);
          for (const filePath of msg.paths.filter((candidate) => !keep.includes(candidate))) await service.revertFile(filePath);
        } catch (e: any) {
          vscode.window.showErrorMessage(`Rollback failed: ${e?.message ?? e}`);
        }
        this._postMessage({ type: "autosquash-changes", changes: await this._autosquashChanges(service) });
        await this._refreshAfterMutation();
        break;
      }

      case "fetch-autosquash-diff": {
        // CommitChangeListDialog's diff preview (ChangeDiffRequestProducer): HEAD ↔ "Current version".
        const service = this._gitService;
        const missing = () => null;
        const [head, local] = await Promise.all([
          service.getFileAtRevision("HEAD", msg.oldPath ?? msg.filePath).catch(missing),
          fs.promises.readFile(path.join(service.workspaceRoot, msg.filePath), "utf8").catch(missing),
        ]);
        const revision = (await service.gitAllowNonZero(["rev-parse", "--verify", "-q", "HEAD"]).catch(() => "")).trim().slice(0, 8);
        const lines = (text: string | null) => (text === null || text === "" ? [] : text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n"));
        const left = { title: revision || "HEAD", lines: lines(head), start: 0 };
        const right = { title: "Current version", lines: lines(local), start: 0 };
        this._postMessage({
          type: "autosquash-diff",
          requestId: msg.requestId,
          left,
          right,
          fragments: diffBlocks(left.lines, right.lines),
          leftPath: path.basename(msg.oldPath ?? msg.filePath),
        });
        break;
      }

      case "fetch-rebase-commit-changes": {
        try {
          const { commits } = await this._gitService.getCommitDetail(msg.hash);
          const files = await this._gitService.getCommitFiles(msg.hash);
          if (commits[0]) this._postMessage({ type: "rebase-commit-changes-loaded", hash: msg.hash, commit: commits[0], files });
        } catch {
          /* the dialog keeps "No differences" */
        }
        break;
      }

      case "open-diff-in-new-tab": {
        const root = this._gitService.workspaceRoot;
        const parent = (await this._gitService.getCommitDetail(msg.hash)).commits[0]?.parents[0] || "__empty__";
        const left = GitFileContentProvider.createUri(msg.leftFilePath || msg.filePath, parent, root);
        const right = GitFileContentProvider.createUri(msg.filePath, msg.hash, root);
        await executeDiff(left,
          right,
          `${msg.filePath} (${parent === "__empty__" ? "Initial" : parent.substring(0, 8)} ↔ ${msg.hash.substring(0, 8)})`,
          { preview: false },
        );
        break;
      }

      case "fetch-my-branches": {
        const branches = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Window, title: "Calculating My Branches" },
          () => this._gitService.getMyBranches(),
        ).then((names) => names, () => [] as string[]);
        this._postMessage({ type: "my-branches-loaded", branches });
        break;
      }

      case "annotate-file-at-revision": {
        // AnnotateRevisionActionBase: open the revision and annotate it (Git blame).
        const document = await GitFileContentProvider.openRevision(
          msg.filePath, msg.hash, this._gitService.workspaceRoot, msg.hash.substring(0, 8),
        );
        const editor = await vscode.window.showTextDocument(document, { preview: false });
        await vscode.commands.executeCommand("intellijGit.toggleBlame", editor.document.uri);
        break;
      }

      case "diff-before-with-local": {
        const root = this._gitService.workspaceRoot;
        const parent = (await this._gitService.getCommitDetail(msg.hash)).commits[0]?.parents[0];
        const localPath = msg.localPath ?? msg.filePath;
        const left = parent
          ? GitFileContentProvider.createUri(msg.filePath, parent, root)
          : GitFileContentProvider.createUri(msg.filePath, "__empty__", root);
        await executeDiff(left,
          vscode.Uri.file(path.join(root, localPath)),
          `${localPath} (${parent ? parent.substring(0, 8) : "Initial"} ↔ Local)`,
        );
        break;
      }

      case "edit-source": {
        const file = path.join(this._gitService.workspaceRoot, msg.filePath);
        if (!fs.existsSync(file)) {
          vscode.window.showErrorMessage(`File ${msg.filePath} does not exist`);
          break;
        }
        await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(file), { preview: false });
        break;
      }

      case "show-file-history-up-to":
        await this._loadHistoryUpTo(msg.filePath, msg.hash);
        break;

      case "create-patch-dialog":
        await this._openPatchSettings(msg.hashes, msg.filePaths);
        break;

      case "create-patch-with-options":
        await this._createPatchWithOptions(msg);
        break;

      case "pick-patch-path": {
        const current = msg.current ? vscode.Uri.file(msg.current) : vscode.Uri.file(this._gitService.workspaceRoot);
        const picked = msg.kind === "file"
          ? await vscode.window.showSaveDialog({ defaultUri: current, filters: { Patches: ["patch", "diff"] }, title: "Save Patch to" })
          : (await vscode.window.showOpenDialog({ defaultUri: current, canSelectFiles: false, canSelectFolders: true, canSelectMany: false }))?.[0];
        if (picked) this._postMessage({ type: "patch-path-picked", kind: msg.kind, path: picked.fsPath });
        break;
      }

      case "ignore-file":
        try {
          await this._gitService.ignoreFile(msg.path);
          vscode.window.showInformationMessage(
            `Added '${msg.path}' to .gitignore`,
          );
        } catch (e: any) {
          vscode.window.showErrorMessage(`Ignore failed: ${e.message}`);
        }
        break;

      case "new-branch-from-branch":
      case "new-branch-from-commit":
        // IntelliJ GitNewBranchDialog, shown by the webview.
        this._postMessage({ type: "show-git-dialog", dialog: { kind: "new-branch", from: msg.from } });
        break;

      // ── IntelliJ Git dialogs (domain D) ──

      case "validate-revision": {
        const result = await this._gitService.validateRevision(msg.revision);
        this._postMessage({ type: "revision-validated", requestId: msg.requestId, ...result });
        break;
      }

      case "create-tag-with-options":
        try {
          await this._gitService.createTagWithOptions(msg.name, msg.commit, msg.message, msg.force);
          vscode.window.showInformationMessage(`Created tag '${msg.name}'`);
        } catch (e: any) {
          vscode.window.showErrorMessage(`Create tag failed: ${e?.message ?? e}`);
        } finally {
          await this.refresh();
        }
        break;

      case "create-branch-with-options": {
        // GitBranchWorker.createBranch / checkoutNewBranchStartingFrom in every root the dialog was
        // opened for: root after root, the first failure ends it and the roots done are offered a
        // rollback (GitCreateBranchOperation: delete the branch; GitCheckoutOperation: checkout back
        // and delete it). A branch that existed (overwrite) is moved back to its tip instead.
        const project = this._multiRootProject();
        const services = msg.roots && project
          ? msg.roots.filter((root) => project.roots.includes(root)).map((root) => project.service(root))
          : [this._gitService];
        const done: Array<{ service: GitService; rollback: () => Promise<void>; previous?: string }> = [];
        try {
          for (const service of services) {
            const undo = services.length > 1 ? await this._newBranchRollback(service, msg.name, msg.checkout) : undefined;
            await service.createBranchWithOptions(msg.name, msg.from, msg.checkout, msg.overwrite, msg.track);
            if (undo) done.push({ service, ...undo });
          }
          vscode.window.showInformationMessage(
            // checkout.operation.checked.out.new.branch.from (GitCheckoutOperation.getRefPresentation drops "^0")
            // or create.branch.operation.branch.created
            msg.checkout
              ? `Checked out new branch ${msg.name} from ${(msg.from ?? "HEAD").replace(/\^0$/, "")}`
              : `Branch ${msg.name} was created`,
          );
        } catch (e: any) {
          if (done.length === 0) {
            vscode.window.showErrorMessage(`Create branch failed: ${e?.message ?? e}`);
          } else {
            const previous = [...new Set(done.map((entry) => entry.previous))];
            await this._proposeRollback(
              { type: "delete-branch", name: msg.name, force: true },
              msg.checkout
                ? { ...CHECKOUT_ROLLBACK, rollback: () => `You may rollback (checkout back to ${previous.length === 1 && previous[0] ? previous[0] : "previous branch"}, and delete ${msg.name}) not to let branches diverge.` }
                : { however: "", rollback: () => `You may rollback (delete ${msg.name}) not to let branches diverge.`, rollbackError: "Error during rollback" },
              { kind: "fatal", title: msg.checkout ? `Could not checkout ${msg.name}` : `Could not create branch ${msg.name}`, error: String(e?.message ?? e) },
              done.map((entry) => ({ service: entry.service, outcome: { kind: "success" as const, rollback: entry.rollback, previous: entry.previous } })),
              { howeverPrefix: msg.checkout ? undefined : "However, the branch was created in the following", inOperation: true },
            );
          }
        } finally {
          await this.refresh();
        }
        break;
      }

      case "reset-head-with-mode":
        try {
          await this._gitService.resetHead(msg.revision, msg.mode);
          vscode.window.showInformationMessage("Reset successful");
        } catch (e: any) {
          vscode.window.showErrorMessage(`Reset Head failed: ${e?.message ?? e}`);
        } finally {
          await this.refresh();
        }
        break;

      case "rebase-with-options":
        await this._rebaseWithOptions(msg);
        break;

      case "stash-with-options":
        await stashWithOptions(this._gitService, msg.message, msg.keepIndex, msg.includeUntracked);
        await this._refreshAfterMutation();
        break;

      case "unstash-with-options":
        await unstashWithOptions(this._gitService, msg.index, msg.hash, msg);
        await this._refreshAfterMutation();
        break;

      case "resolve-conflicts":
        await vscode.commands.executeCommand("intellijGit.resolveConflicts");
        break;

      case "checkout-revision": {
        // GitCheckoutFromInputAction: GitBrancher.checkout(reference, detach = true), a GitCheckoutOperation.
        const service = this._gitService;
        await this._checkoutLikeIntelliJ({
          shown: msg.reference,
          attempt: (options) => service.checkoutDetached(msg.reference, options),
          success: `Checked out ${msg.reference}`,
          refMayBeMissing: true,
        });
        break;
      }

      case "rename-branch-dialog":
        await this._openRenameBranchDialog(msg.name, [this._gitService]);
        break;

      case "new-tag-at-commit":
        // IntelliJ GitCreateTagAction: a question dialog with one input, a lightweight tag
        // (the webview posts "create-tag").
        this._postMessage({ type: "show-git-dialog", dialog: { kind: "new-tag-at-commit", hash: msg.hash } });
        break;

      // ── Stash operations ──

      case "fetch-stash-list": {
        await this._postStashList();
        break;
      }

      case "stash-push": {
        try {
          await this._gitService.stashPush(msg.message, msg.filePaths);
          vscode.window.showInformationMessage("Changes stashed");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Stash failed: ${e.message}`);
        }
        break;
      }

      case "stash-all-dialog": {
        const message = await vscode.window.showInputBox({
          title: "Stash All Changes",
          prompt: "Stash message (optional)",
          ignoreFocusOut: true,
        });
        if (message === undefined) break;
        try {
          await this._gitService.stashPush(message || undefined);
          vscode.window.showInformationMessage("Changes stashed");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Stash failed: ${e.message}`);
        }
        break;
      }

      case "stash-pop": {
        try {
          const warning = await this._gitService.stashPop(msg.index, msg.hash);
          if (warning) void vscode.window.showWarningMessage(warning);
          else vscode.window.showInformationMessage("Stash successfully applied");
        } catch (e: any) {
          await reportSequencerResult(this._gitService, "Unstash", e);
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      }

      case "stash-apply": {
        try {
          await this._gitService.stashApply(msg.index, msg.hash);
          vscode.window.showInformationMessage("Stash successfully applied");
        } catch (e: any) {
          await reportSequencerResult(this._gitService, "Unstash", e);
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      }

      case "stash-drop": {
        if (!(await this._askBeforeOperation(() => confirmStashDrop(this._gitService, msg.index, msg.hash)))) break;
        try {
          await this._gitService.stashDrop(msg.index, msg.hash);
          vscode.window.showInformationMessage("Stash dropped");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Stash drop failed: ${e.message}`);
        }
        break;
      }

      case "stash-clear": {
        if (await this._askBeforeOperation(() => confirmStashClear())) {
          try {
            await this._gitService.stashClear();
            vscode.window.showInformationMessage("All stashes cleared");
            this._postMessage({ type: "stash-list-loaded", entries: [] });
          } catch (e: any) {
            vscode.window.showErrorMessage(`Stash clear failed: ${e.message}`);
          }
        }
        break;
      }

      // ── Uncommit / Drop / Fixup ──

      case "uncommit": {
        try {
          const head = (await this._gitService.git(["rev-parse", "HEAD"])).trim();
          // GitUncommitAction is enabled on the last commit of the branch only (git.undo.action.description)
          // and resets to that commit's parent: the commit chosen must still be HEAD now that its
          // turn came (a commit or an Update may have run meanwhile), or a newer commit is undone.
          if (msg.hash && !head.startsWith(msg.hash.toLowerCase())) {
            vscode.window.showErrorMessage("Cannot Undo Commit", { modal: true, detail: "The selected commit is not the last in the current branch" });
            break;
          }
          if (!(await this._ensureCommitEditable(head, "Cannot Undo Commit"))) break;
          // GitUncommitAction.onSuccess (IJPL-224933): the commit's message goes to the commit message field.
          const message = await this._fullMessageOf(head);
          // uncommit checks again, holding the lock, that `head` is HEAD: refused when not.
          await this._gitService.uncommit(head);
          vscode.window.showInformationMessage("Undo commit successful");
          if (message) this._commitMessageSetter?.(message);
          await this.refresh();
        } catch (e: any) {
          if (e instanceof CommitNotLastError) {
            vscode.window.showErrorMessage("Cannot Undo Commit", { modal: true, detail: e.message });
            await this.refresh();
          } else {
            vscode.window.showErrorMessage(`Undo commit failed: ${e.message}`);
          }
        }
        break;
      }

      case "reword-commit": {
        if (msg.message === undefined && !(await this._ensureCommitInHead(msg.hash, "Could not Edit Commit Message"))) break;
        if (!(await this._ensureCommitEditable(msg.hash, "Could not Edit Commit Message"))) break;
        if (msg.message === undefined) {
          try {
            const { commits } = await this._gitService.getCommitDetail(msg.hash);
            const commit = commits[0];
            if (!commit) throw new Error("Commit not found");
            this._postMessage({
              type: "reword-dialog",
              hash: commit.hash,
              message: [commit.subject, commit.body.trimEnd()].filter((part) => part.trim()).join("\n\n"),
              author: commit.authorName,
            });
          } catch (e: any) {
            vscode.window.showErrorMessage("Could not Edit Commit Message", { modal: true, detail: e.message });
          }
          break;
        }
        const service = this._gitService;
        const newMessage = msg.message;
        try {
          const oldHead = await this._headOf(service);
          // Rewording HEAD amends the message only; an older commit needs a rebase.
          const rebases = !!oldHead && !oldHead.startsWith(msg.hash.toLowerCase());
          let localChanges: PreservedLocalChanges | undefined;
          if (rebases) {
            ({ localChanges } = await service.runWithPreservedLocalChanges("reword", () => service.rewordCommit(msg.hash, newMessage)));
          } else {
            await service.rewordCommit(msg.hash, newMessage);
          }
          // GitRewordService.notifyRewordSuccess
          await this._notifyCommitEditingSuccess(service, "Commit message changed", undefined, oldHead, {
            impossibleTitle: "Cannot undo commit message edit",
            failedTitle: "Undo commit message edit failed",
          });
          this._reportPreservedLocalChanges(service, localChanges, "reword");
        } catch (e: any) {
          await this._reportCommitEditingFailure(service, "Could not Edit Commit Message", e, "reword");
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      }

      case "drop-commit": {
        // Confirmation handled in webview via showDangerConfirmDialog.
        if (!(await this._ensureCommitsEditable([msg.hash], msg.hash, "Could not Drop Commits"))) break;
        if (!(await this._confirmDropBeforeOperation([msg.hash], msg.hash))) break;
        const service = this._gitService;
        try {
          const oldHead = await this._headOf(service);
          const subjects = await this._subjectsOf(service, [msg.hash]);
          const { localChanges } = await service.runWithPreservedLocalChanges("drop", () => service.dropCommit(msg.hash));
          await this._notifyCommitEditingSuccess(service, "Dropped 1 commit", this._quotedSubjects(subjects), oldHead, DROP_UNDO);
          this._reportPreservedLocalChanges(service, localChanges, "drop");
        } catch (e: any) {
          await this._reportCommitEditingFailure(service, "Could not Drop Commits", e, "drop");
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      }

      case "fixup-commit":
      case "squash-commit": {
        // GitCommitFixupBySubjectAction / GitCommitSquashBySubjectAction
        // (GitAutoSquashCommitAction): the local changes are committed from the
        // commit dialog with "fixup! <subject>" / "squash! <subject>".
        const fixup = msg.type === "fixup-commit";
        const failureTitle = fixup ? "Cannot Create Fixup Commit" : "Cannot Create Squash Commit";
        if (!(await this._ensureCommitInHead(msg.hash, failureTitle))) break;
        if (!(await this._ensureCommitEditable(msg.hash, failureTitle))) break;
        try {
          if (!(await this._gitService.hasTrackedLocalChanges())) {
            // CommitChangeListDialog.showNothingToCommitMessage
            vscode.window.showInformationMessage("Nothing to Commit", { modal: true, detail: "No changes detected" });
            break;
          }
          const [subject] = await this._subjectsOf(this._gitService, [msg.hash]);
          // CommitChangeListDialog.showCommitDialog with the default changelist's changes;
          // "Commit and Rebase…" only when a rebase may start (getProhibitedStateMessage).
          const changes = await this._autosquashChanges(this._gitService);
          const [hasCommitHooks, currentUser] = await Promise.all([
            this._gitService.hasCommitHooks().catch(() => false),
            this._gitService.getCurrentUserIdent().catch(() => ""),
          ]);
          this._postMessage({
            hasCommitHooks,
            currentUser,
            type: "autosquash-commit-dialog",
            hash: msg.hash,
            message: `${fixup ? "fixup!" : "squash!"} ${subject ?? msg.hash}`,
            changes,
            canRebase: this._gitService.getOperationState().type === "none",
            repositoryName: path.basename(this._gitService.workspaceRoot),
            messageHistory: getCommitMessageHistory(),
          });
        } catch (e: any) {
          vscode.window.showErrorMessage(failureTitle, { modal: true, detail: e?.message ?? String(e) });
        }
        break;
      }

      // ── Cherry-pick / Rebase / Merge continuations ──

      case "cherry-pick-continue": {
        try {
          await this._gitService.cherryPickContinue();
          await reportSequencerResult(this._gitService, "Cherry-pick");
        } catch (e: any) {
          await reportSequencerResult(this._gitService, "Cherry-pick", e);
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      }

      case "cherry-pick-abort": {
        if (!(await this._askBeforeOperation(() => confirmAbort("cherry-pick", this._gitService.workspaceRoot)))) break;
        try {
          await this._gitService.cherryPickAbort();
          vscode.window.showInformationMessage("Cherry-pick abort succeeded");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Cherry-pick abort failed: ${e.message}`,
          );
        }
        break;
      }

      case "rebase-continue": {
        try {
          await this._gitService.rebaseContinue();
          await reportSequencerResult(this._gitService, "Rebase");
        } catch (e: any) {
          await reportSequencerResult(this._gitService, "Rebase", e);
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      }

      case "rebase-abort": {
        if (!(await this._askBeforeOperation(() => confirmAbort("rebase", this._gitService.workspaceRoot)))) break;
        try {
          await this._gitService.rebaseAbort();
          clearPendingRebase(this._gitService.workspaceRoot);
          vscode.window.showInformationMessage("Abort rebase succeeded");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Abort rebase failed: ${e.message}`);
        }
        break;
      }

      case "rebase-skip": {
        try {
          await this._gitService.rebaseSkip();
          vscode.window.showInformationMessage("Rebase step skipped");
        } catch (e: any) {
          vscode.window.showErrorMessage(`Rebase skip failed: ${e.message}`);
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      }

      case "complete-merge": {
        try {
          await this._gitService.completeMerge();
          await this.refresh();
        } catch (e: any) {
          void notifyError("Merge commit failed", e.message);
        }
        break;
      }

      case "merge-abort": {
        if (!(await this._askBeforeOperation(() => confirmAbort("merge", this._gitService.workspaceRoot)))) break;
        try {
          await this._gitService.mergeAbort();
          vscode.window.showInformationMessage("Merge abort succeeded");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Merge abort failed: ${e.message}`);
        }
        break;
      }

      case "revert-abort": {
        if (!(await this._askBeforeOperation(() => confirmAbort("revert", this._gitService.workspaceRoot)))) break;
        try {
          await this._gitService.revertAbort();
          vscode.window.showInformationMessage("Revert abort succeeded");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Revert abort failed: ${e.message}`);
        }
        break;
      }

      // ── Tags (extended) ──

      case "delete-tag":
        await this._deleteTagLikeIntelliJ(msg.name);
        break;

      case "push-tag": {
        try {
          const remote = await this._resolveRemote(msg.remote);
          await this._gitService.pushTag(msg.name, remote);
          vscode.window.showInformationMessage(
            `Pushed tag '${msg.name}' to '${remote}'`,
          );
        } catch (e: any) {
          vscode.window.showErrorMessage(`Push tag failed: ${e.message}`);
        }
        break;
      }

      case "push-all-tags": {
        try {
          const remote = await this._resolveRemote(msg.remote);
          await this._gitService.pushAllTags(remote);
          vscode.window.showInformationMessage(
            `Pushed all tags to '${remote}'`,
          );
        } catch (e: any) {
          vscode.window.showErrorMessage(`Push tags failed: ${e.message}`);
        }
        break;
      }

      case "create-annotated-tag": {
        try {
          await this._gitService.createAnnotatedTag(
            msg.name,
            msg.hash,
            msg.message,
          );
          vscode.window.showInformationMessage(
            `Created annotated tag '${msg.name}'`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Create tag failed: ${e.message}`);
        }
        break;
      }

      // ── Remotes ──

      case "quick-fetch": {
        try {
          await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: "Fetching all remotes..." },
            async () => { await this._gitService.fetch(); }
          );
          notifySuccess(FETCH_SUCCESSFUL);
          await this.refresh();
          await this._postBranchSync();
        } catch (e: any) {
          void notifyError(FETCH_FAILED, e.message);
        }
        break;
      }

      case "quick-pull": {
        try {
          const pullBefore = await this._gitService.getHeadHash().catch(() => undefined);
          await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: "Pulling..." },
            async () => { await this._gitService.pull(); }
          );
          await notifyUpdated(this._gitService, pullBefore);
        } catch (e: any) {
          void notifyError(gitOperationFailed("Pull"), e.message);
        } finally {
          await this._refreshAfterMutation(true);
        }
        break;
      }

      case "quick-push": {
        try {
          const currentBranch = await this._gitService.getCurrentBranch();
          if (!currentBranch) { vscode.window.showErrorMessage("No current branch"); break; }
          const { branches } = await this._gitService.getBranches();
          const currentBranchInfo = branches.find(
            (branch) => branch.name === currentBranch && !branch.remote,
          );
          const { remote, remoteBranch } = await this._resolvePushTarget(
            currentBranch,
            undefined,
            currentBranchInfo?.upstream,
          );
          const setUpstream = !currentBranchInfo?.upstream;
          const pushed = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: `Pushing '${currentBranch}'...` },
            async () => {
              return pushAndDescribe(this._gitService,
                remote,
                currentBranch,
                false,
                setUpstream,
                remoteBranch,
              );
            }
          );
          vscode.window.showInformationMessage(
            pushed,
          );
          await this.refresh();
          await this._postBranchSync();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Push failed: ${e.message}`);
        }
        break;
      }

      case "fetch-remotes": {
        try {
          const remotes = await this._gitService.getRemoteUrls();
          this._postMessage({ type: "remotes-loaded", remotes });
        } catch {
          this._postMessage({ type: "remotes-loaded", remotes: [] });
        }
        break;
      }

      case "add-remote": {
        try {
          await this._gitService.addRemote(msg.name, msg.url);
          vscode.window.showInformationMessage(`Added remote '${msg.name}'`);
          const remotes = await this._gitService.getRemoteUrls();
          this._postMessage({ type: "remotes-loaded", remotes });
        } catch (e: any) {
          vscode.window.showErrorMessage(`Add remote failed: ${e.message}`);
        }
        break;
      }

      case "remove-remote": {
        try {
          await this._gitService.removeRemote(msg.name);
          vscode.window.showInformationMessage(`Removed remote '${msg.name}'`);
          const remotes = await this._gitService.getRemoteUrls();
          this._postMessage({ type: "remotes-loaded", remotes });
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Remove remote failed: ${e.message}`);
        }
        break;
      }

      case "rename-remote": {
        try {
          await this._gitService.renameRemote(msg.oldName, msg.newName);
          vscode.window.showInformationMessage(
            `Renamed remote '${msg.oldName}' to '${msg.newName}'`,
          );
          const remotes = await this._gitService.getRemoteUrls();
          this._postMessage({ type: "remotes-loaded", remotes });
        } catch (e: any) {
          vscode.window.showErrorMessage(`Rename remote failed: ${e.message}`);
        }
        break;
      }

      case "set-remote-url": {
        try {
          await this._gitService.setRemoteUrl(msg.name, msg.url);
          vscode.window.showInformationMessage(
            `Updated URL for remote '${msg.name}'`,
          );
          const remotes = await this._gitService.getRemoteUrls();
          this._postMessage({ type: "remotes-loaded", remotes });
        } catch (e: any) {
          vscode.window.showErrorMessage(`Set URL failed: ${e.message}`);
        }
        break;
      }

      // ── Operation State ──

      case "fetch-operation-state": {
        const opState = this._gitService.getOperationState();
        this._postMessage({ type: "operation-state", state: opState });
        break;
      }

      // ── Compare two commits ──

      case "compare-two-commits": {
        try {
          const files = await this._gitService.compareCommits(
            msg.hash1,
            msg.hash2,
          );
          // GitLogDiffHandler.showDiffForPaths: the "Changes Between" dialog, no diff opened.
          this._postMessage({
            type: "compare-commits-loaded",
            hash1: msg.hash1,
            hash2: msg.hash2,
            files,
          });
        } catch (e: any) {
          vscode.window.showErrorMessage(`Compare failed: ${e.message}`);
        }
        break;
      }

      // ── Conflict resolution ──

      case "accept-theirs": {
        try {
          await this._gitService.acceptTheirs(msg.path);
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Accept theirs failed: ${e.message}`);
        }
        break;
      }

      case "accept-yours": {
        try {
          await this._gitService.acceptYours(msg.path);
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Accept yours failed: ${e.message}`);
        }
        break;
      }

      case "fetch-conflict-files": {
        try {
          const files = await this._gitService.getConflictFiles();
          this._postMessage({ type: "conflict-files-loaded", files });
        } catch {
          this._postMessage({ type: "conflict-files-loaded", files: [] });
        }
        break;
      }

      // ── Push up to commit ──

      case "push-up-to-commit": {
        // IntelliJ "Push All up to Here…" opens the Push dialog for the
        // commits up to the selected one; it never force-pushes by itself.
        await this.openPushDialog(this._gitService, msg.hash);
        break;
      }

      // ── Patch ──

      case "create-patch": {
        try {
          const patch = await this._gitService.createPatch(
            msg.filePaths,
            msg.staged,
          );
          if (!patch.toString("latin1").trim()) {
            vscode.window.showInformationMessage(
              "No changes to create patch from",
            );
            break;
          }
          const action = await vscode.window.showQuickPick(
            ["Save to File", "Copy to Clipboard"],
            { placeHolder: "Patch output" },
          );
          if (action === "Copy to Clipboard") {
            await vscode.env.clipboard.writeText(patchClipboardText(patch));
            vscode.window.showInformationMessage("Patch copied to clipboard");
          } else if (action === "Save to File") {
            const uri = await vscode.window.showSaveDialog({
              defaultUri: vscode.Uri.file(
                path.join(this._gitService.workspaceRoot, "changes.patch"),
              ),
              filters: { Patches: ["patch", "diff"] },
            });
            if (uri) {
              fs.writeFileSync(uri.fsPath, patch);
              vscode.window.showInformationMessage(
                `Patch saved to ${uri.fsPath}`,
              );
            }
          }
        } catch (e: any) {
          vscode.window.showErrorMessage(`Create patch failed: ${e.message}`);
        }
        break;
      }

      case "create-patch-from-commit":
      case "create-patch-from-commits":
        // CreatePatchFromChangesAction$Dialog: the Patch File Settings dialog.
        await this._openPatchSettings(msg.type === "create-patch-from-commits" ? msg.hashes : [msg.hash]);
        break;

      // ── Open in browser / Copy web link ──

      case "open-in-browser": {
        try {
          const webUrl = await this._gitService.getWebUrl(
            msg.filePath,
            msg.hash,
          );
          if (webUrl) {
            await vscode.env.openExternal(vscode.Uri.parse(webUrl));
          } else {
            vscode.window.showWarningMessage("Could not determine remote URL.");
          }
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Open in browser failed: ${e.message}`,
          );
        }
        break;
      }

      case "copy-web-link": {
        try {
          const webUrl = await this._gitService.getWebUrl(
            msg.filePath,
            msg.hash,
          );
          if (webUrl) {
            await vscode.env.clipboard.writeText(webUrl);
            vscode.window.showInformationMessage("Link copied to clipboard");
          } else {
            vscode.window.showWarningMessage("Could not determine remote URL.");
          }
        } catch (e: any) {
          vscode.window.showErrorMessage(`Copy link failed: ${e.message}`);
        }
        break;
      }

      // ── Open exclude file ──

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

      // ── Block history ──

      case "show-block-history": {
        await this.handleBlockHistory(msg.filePath, msg.startLine, msg.endLine);
        break;
      }

      // ── Delete remote branch ──

      case "delete-remote-branch":
        await this._deleteRemoteBranches([{ remote: msg.remote, name: msg.name }]);
        break;

      // ── Console log ──

      case "fetch-console-log":
        this._postConsole();
        break;

      case "clear-console-log":
        clearVcsConsole();
        break;

      case "checkin-project":
        await vscode.commands.executeCommand("intellijGit.commit");
        break;

      // ── Interactive Rebase ──

      case "fetch-interactive-rebase": {
        if (!(await this._ensureCommitEditable(msg.hash, "Cannot Start Rebase"))) break;
        try {
          const { onto, entries } = await this._gitService.getInteractiveRebaseEntries(msg.hash);
          this._postMessage({
            type: "interactive-rebase-loaded",
            entries: entries.map((e) => ({
              action: e.action,
              hash: e.hash,
              shortHash: e.hash.substring(0, 8),
              subject: e.subject,
              message: e.message,
              ...(e.overrideMessage ? { overrideMessage: true } : {}),
            })),
            onto,
            fromHash: msg.hash,
          });
        } catch (e: any) {
          vscode.window.showErrorMessage("Cannot Start Rebase", { modal: true, detail: e.message });
        }
        break;
      }

      case "execute-interactive-rebase": {
        try {
          const service = this._gitService;
          const { localChanges } = await service.runWithPreservedLocalChanges("rebase", () =>
            service.executeInteractiveRebase(msg.onto, msg.entries, undefined, msg.updateRefs === true));
          this._postMessage({ type: "interactive-rebase-done", success: true });
          vscode.window.showInformationMessage("Rebase successful");
          this._reportPreservedLocalChanges(service, localChanges, "rebase");
        } catch (e: any) {
          this._reportPreservedLocalChanges(this._gitService, e?.localChanges, "rebase");
          this._postMessage({
            type: "interactive-rebase-done",
            success: false,
            error: e.message,
          });
          if (await this._gitService.isRebaseInProgress()) {
            vscode.window.showWarningMessage(
              `Rebase stopped: ${e.message}`,
            );
          } else {
            vscode.window.showErrorMessage(`Rebase failed: ${e.message}`);
          }
        } finally {
          await this._refreshAfterMutation();
        }
        break;
      }

      // ── Push preview / dialog ──

      case "push-define-remote": {
        const project = this._multiRootProject();
        if (msg.root && project && project.roots.includes(msg.root)) {
          // The project Push dialog: GitDefineRemoteDialog for that repository, then the dialog reloads.
          const target = project.service(msg.root);
          try {
            await target.addRemote(msg.name, msg.url);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Could not add remote: ${e?.message ?? e}`);
          }
          const selected = [...new Set([...(msg.checkedRoots ?? []), msg.root])].filter((root) => project.roots.includes(root));
          await this.openPushDialog(this._gitService, undefined, selected.map((root) => project.service(root)));
          void this.refresh();
          break;
        }
        try {
          await this._gitService.addRemote(msg.name, msg.url);
        } catch (e: any) {
          // push.dialog.target.panel.couldnt.add.remote
          vscode.window.showErrorMessage(`Could not add remote: ${e?.message ?? e}`);
        }
        await this._postPushPreview(msg.branch, msg.name, undefined, msg.upToHash);
        void this.refresh();
        break;
      }

      case "fetch-push-preview": {
        await this._postPushPreview(msg.branch, msg.remote, msg.upstream, msg.upToHash);
        break;
      }

      case "update-project-options": {
        const resolve = this._updateOptionsAnswer;
        this._updateOptionsAnswer = undefined;
        if (!this._dropConfirmAnswer && !this._updateOptionsAnswer) this._answerDialogShown = false;
        resolve?.(msg.method ? { method: msg.method, dontShowAgain: msg.dontShowAgain === true } : undefined);
        break;
      }

      case "execute-project-push":
        try {
          await this._executeProjectPush(msg);
        } finally {
          await this.refresh();
        }
        break;

      case "execute-push": {
        let target: { remote: string; remoteBranch: string } | undefined;
        const push = async () => {
          target = msg.targetBranch
            ? { remote: msg.remote, remoteBranch: msg.targetBranch }
            : await this._resolvePushTarget(msg.branch, msg.remote, msg.upstream);
          // ForcePushAction: force push to a protected branch is prohibited.
          if (msg.force && this._isProtectedBranchName(target.remoteBranch)) {
            throw new Error(`Force push to ${target.remote}/${target.remoteBranch} is prohibited`);
          }
          const pushed = await pushAndDescribe(this._gitService,
            target.remote,
            msg.branch,
            msg.force,
            msg.setUpstream && !msg.upToHash,
            target.remoteBranch,
            msg.upToHash,
            { tags: msg.tags, noVerify: msg.noVerify },
          );
          vscode.window.showInformationMessage(
            pushed,
          );
        };
        try {
          await push();
        } catch (e: any) {
          const message = String(e?.message ?? e);
          // GitRejectedPushUpdateDialog: a non-fast-forward rejection offers
          // to update the branch with Merge or Rebase and push again.
          // GitPushOperation offers it only for the current branch: updating
          // pulls into the working tree, which holds the current branch.
          const rejected = !msg.force && target &&
            /\[rejected\]|non-fast-forward|fetch first|Updates were rejected/i.test(message) &&
            await this._gitService.getCurrentBranch().then((current) => current === msg.branch, () => false);
          if (!rejected || !target) {
            vscode.window.showErrorMessage(`Push failed: ${message}`);
          } else {
            // push.rejected.only.one.git.repo / push.rejected.specific.repo + push.rejected.merge.needed
            const project = this._multiRootProject();
            const repoName = project ? shortRootNames(project.roots).get(this._gitService.workspaceRoot) : undefined;
            const method = await this._askPushRejectedUpdate(repoName
              ? `Push of the current branch "${msg.branch}" in repository "${repoName}" was rejected. Remote changes need to be merged before pushing.`
              : `Push of the current branch "${msg.branch}" was rejected. Remote changes need to be merged before pushing.`);
            const choice = method === "rebase" ? "Rebase" : method === "merge" ? "Merge" : undefined;
            if (choice) {
              try {
                await vscode.window.withProgress(
                  { location: vscode.ProgressLocation.Notification, title: "Pushing…" },
                  async () => {
                    // I3: checked in the repository's lock, right before the pull (pullWithFlags currentBranch).
                    await this._gitService.pullWithFlags(
                      target!.remote,
                      target!.remoteBranch,
                      choice === "Rebase" ? ["--rebase"] : [],
                      { currentBranch: msg.branch },
                    );
                    await push();
                  },
                );
              } catch (updateError: any) {
                const state = this._gitService.getOperationState();
                if (updateError instanceof UpdateNotReadyError) {
                  // update.process.generic.error.title: nothing was updated or pushed again.
                  vscode.window.showErrorMessage(`Cannot update: ${updateError.message}`);
                } else if (state.type !== "none") {
                  await reportSequencerResult(this._gitService, state.type === "rebase" ? "Rebase" : "Merge", updateError);
                } else {
                  vscode.window.showErrorMessage(`Push failed: ${updateError?.message ?? updateError}`);
                }
              }
            }
          }
        } finally {
          await this.refresh();
        }
        break;
      }

      // ── Compare branches (file tree) ──

      case "compare-branches": {
        try {
          const files = await this._gitService.compareBranches(
            msg.from,
            msg.to,
          );
          this._postMessage({
            type: "compare-commits-loaded",
            hash1: msg.from,
            hash2: msg.to,
            files,
          });
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Compare branches failed: ${e.message}`,
          );
        }
        break;
      }

      // ── Merge with strategy ──

      case "merge-branch-with-strategy": {
        try {
          await this._gitService.mergeBranchWithStrategy(
            msg.name,
            msg.strategy,
            msg.message,
            msg.noCommit,
            msg.noVerify,
            msg.allowUnrelatedHistories,
            msg.into,
          );
          vscode.window.showInformationMessage(
            `Merged '${msg.name}' into current branch (${msg.strategy})`,
          );
          await this.refresh();
        } catch (e: any) {
          await this.refresh();
          if (this._gitService.getOperationState().type === "merge" || /\bCONFLICT\b/.test(e?.message ?? "")) {
            await notifyConflicts(this._gitService, "Merge", msg.name);
          } else {
            vscode.window.showErrorMessage(`Merge failed: ${e.message}`);
          }
        }
        break;
      }

      // ── Pull with options ──

      case "pull-with-options": {
        try {
          const pullBefore = await this._gitService.getHeadHash().catch(() => undefined);
          // I3: the dialog or menu named the branch pulled into; checked again in the lock, right before the pull.
          const into = msg.into ? { currentBranch: msg.into } : {};
          if (msg.options) {
            await this._gitService.pullWithFlags(msg.remote, msg.branch, msg.options, into);
          } else {
            await this._gitService.pullWithOptions(
              msg.remote,
              msg.branch,
              msg.strategy,
              into,
            );
          }
          await notifyUpdated(this._gitService, pullBefore);
          await this.refresh();
          await this._postBranchSync();
        } catch (e: any) {
          await this.refresh();
          await this._postBranchSync();
          const operation = this._gitService.getOperationState().type;
          if (e instanceof UpdateNotReadyError) {
            // Nothing was pulled (update.process.generic.error.title).
            void notifyError("Cannot update", e.message);
          } else if (operation === "rebase") {
            await notifyConflicts(this._gitService, "Rebase");
          } else if (operation === "merge" || /\bCONFLICT\b/.test(e?.message ?? "")) {
            await notifyConflicts(this._gitService, "Pull");
          } else {
            void notifyError(gitOperationFailed("Pull"), e.message);
          }
        }
        break;
      }

      // ── Reset with mode (including keep) ──

      case "reset-to-commit-with-mode": {
        // Webview confirms all modes ("hard" with danger severity, "keep"
        // with info severity). No native warning needed.
        try {
          if (msg.mode === "keep") {
            await this._gitService.resetToCommitKeep(msg.hash);
          } else {
            await this._gitService.resetToCommit(msg.hash, msg.mode);
          }
          vscode.window.showInformationMessage(
            "Reset successful",
          );
          await this.refresh();
        } catch (e: any) {
          const files = msg.mode === "keep" ? localChangesOverwrittenBy(e?.message ?? "") : [];
          if (files.length > 0) {
            await this._proposeSmartReset(msg.hash, files);
            await this._refreshAfterMutation();
            break;
          }
          vscode.window.showErrorMessage(`Reset failed: ${e.message}`);
        }
        break;
      }

      // ── GPG Config ──

      case "commit-signed": {
        try {
          const hash = await this._gitService.commitSigned(
            msg.message,
            msg.amend,
          );
          vscode.window.showInformationMessage(
            `Signed commit created: ${hash}`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Signed commit failed: ${e.message}`);
        }
        break;
      }

      case "fetch-log-tab-actions": {
        // TabbedShowHistoryAction: "Show History for <file>" of the selected editor's file.
        const document = vscode.window.activeTextEditor?.document;
        const historyFile = document?.uri.scheme === "file" ? path.basename(document.uri.fsPath) : undefined;
        this._postMessage({ type: "log-tab-actions", ...(historyFile ? { historyFile } : {}) });
        break;
      }

      case "open-log-editor-tab":
        await vscode.commands.executeCommand("intellijGit.log.openInEditor");
        break;

      case "show-active-file-history":
        await vscode.commands.executeCommand("intellijGit.showFileHistory");
        break;

      case "fetch-gpg-config": {
        try {
          const [signCommits, signingKey, keys] = await Promise.all([
            this._gitService.getGpgSignCommits(),
            this._gitService.getGpgSigningKey(),
            this._gitService.listGpgSecretKeys().then((list) => ({ list }), (error: any) => ({ error: String(error?.message ?? error) })),
          ]);
          this._postMessage({
            type: "gpg-config-loaded",
            signCommits,
            signingKey,
            ...("list" in keys
              ? keys.list.length > 0
                ? { keys: keys.list }
                : { keys: [], keysError: "Cannot find suitable private key" }
              : { keysError: keys.error }),
          });
        } catch {
          this._postMessage({
            type: "gpg-config-loaded",
            signCommits: false,
            signingKey: "",
          });
        }
        break;
      }

      case "write-gpg-config": {
        // writeGitGpgConfig: commit.gpgSign true + user.signingkey, or commit.gpgSign false.
        try {
          if (msg.key) {
            await this._gitService.setGpgSignCommits(true);
            await this._gitService.setGpgSigningKey(msg.key);
          } else {
            await this._gitService.setGpgSignCommits(false);
          }
        } catch (e: any) {
          vscode.window.showErrorMessage(`Cannot write GPG configuration: ${e.message}`);
        }
        break;
      }

      case "set-gpg-sign-commits": {
        try {
          await this._gitService.setGpgSignCommits(msg.enabled);
          vscode.window.showInformationMessage(
            `GPG signing ${msg.enabled ? "enabled" : "disabled"}`,
          );
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Set GPG signing failed: ${e.message}`,
          );
        }
        break;
      }

      case "set-gpg-signing-key": {
        try {
          await this._gitService.setGpgSigningKey(msg.key.trim());
          vscode.window.showInformationMessage("GPG signing key updated");
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Set GPG signing key failed: ${e.message}`,
          );
        }
        break;
      }

      // ── Clone ──

      case "clone-repo": {
        try {
          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: "Cloning repository...",
              cancellable: false,
            },
            async () => {
              await this._gitService.cloneRepo(
                msg.url,
                msg.directory,
                msg.shallow,
                msg.branch,
              );
            },
          );
          vscode.window.showInformationMessage(`Cloned to ${msg.directory}`);
          // Offer to open the cloned directory
          const open = await vscode.window.showInformationMessage(
            "Open cloned repository?",
            "Open",
            "Open in New Window",
          );
          if (open === "Open") {
            await vscode.commands.executeCommand(
              "vscode.openFolder",
              vscode.Uri.file(msg.directory),
              false,
            );
          } else if (open === "Open in New Window") {
            await vscode.commands.executeCommand(
              "vscode.openFolder",
              vscode.Uri.file(msg.directory),
              true,
            );
          }
        } catch (e: any) {
          vscode.window.showErrorMessage(`Clone failed: ${e.message}`);
        }
        break;
      }

      // ── Submodules ──

      case "fetch-submodules": {
        await this._postSubmodules(true);
        break;
      }

      case "submodule-add": {
        try {
          await this._gitService.submoduleAdd(msg.url, msg.path);
          vscode.window.showInformationMessage(
            `Added submodule from ${msg.url}`,
          );
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Add submodule failed: ${e.message}`);
        }
        break;
      }

      case "submodule-update": {
        try {
          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: "Updating submodules...",
            },
            async () => {
              await this._gitService.submoduleUpdate(msg.init);
            },
          );
          vscode.window.showInformationMessage("Submodules updated");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(
            `Submodule update failed: ${e.message}`,
          );
        }
        break;
      }

      case "submodule-sync": {
        try {
          await this._gitService.submoduleSync();
          vscode.window.showInformationMessage("Submodules synced");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Submodule sync failed: ${e.message}`);
        }
        break;
      }

      // ── Worktrees ──

      case "fetch-worktrees": {
        await this._postWorktrees(true);
        break;
      }

      case "worktree-add": {
        try {
          await this._gitService.worktreeAdd(msg.path, msg.branch);
          vscode.window.showInformationMessage(`Added worktree at ${msg.path}`);
          const worktrees = await this._gitService.worktreeList();
          this._postMessage({ type: "worktrees-loaded", worktrees });
        } catch (e: any) {
          vscode.window.showErrorMessage(`Add worktree failed: ${e.message}`);
        }
        break;
      }

      case "worktree-remove": {
        // RemoveWorkingTreeAction: Git.WorkingTrees.dialog.delete.worktree.*
        const confirmWt = await this._askBeforeOperation(() => vscode.window.showWarningMessage(
          "Delete Worktree",
          { modal: true, detail: `Delete worktree at \`${msg.path}\`?` },
          "Delete Worktree",
        ));
        if (confirmWt === "Delete Worktree") {
          try {
            await this._gitService.worktreeRemove(msg.path);
            vscode.window.showInformationMessage(`Deleted worktree \`${msg.path}\``);
          } catch (e: any) {
            vscode.window.showErrorMessage(`Worktree deletion failed: ${e?.message ?? e}`);
          }
          await this._postWorktrees();
        }
        break;
      }

      case "close-panel": {
        // Close the bottom panel that contains the git-log view
        await vscode.commands.executeCommand("workbench.action.closePanel");
        break;
      }

      case "go-to-hash-dialog": {
        // GoToHashOrRefPopup: a text field completing branch and tag names
        // (VcsRefCompletionProvider) that also accepts any hash.
        const target = await this._pickHashOrRef();
        if (target) this._postMessage({ type: "select-commit", hash: target });
        break;
      }

      case "save-filter-dialog": {
        const name = await vscode.window.showInputBox({
          title: "Save Log Filter",
          prompt: "Filter name",
          ignoreFocusOut: true,
        });
        if (!name?.trim()) break;
        const request = this._requestContext.getStore();
        if (request && !this._isWorkspaceRequestCurrent(request)) break;
        this._savedFilters.set(name.trim(), msg.filter);
        this._persistSavedFilters();
        this._postMessage({
          type: "saved-filters-loaded",
          filters: Array.from(this._savedFilters.entries()).map(
            ([n, filter]) => ({ name: n, filter }),
          ),
        });
        vscode.window.showInformationMessage(`Saved filter '${name.trim()}'`);
        break;
      }

      case "create-branch-dialog":
        // IntelliJ GitCreateNewBranchAction: GitNewBranchDialog from HEAD.
        this._postMessage({ type: "show-git-dialog", dialog: { kind: "new-branch" } });
        break;

      // ── Patch Import ──

      case "apply-patch-file": {
        try {
          // First check if patch applies cleanly
          try {
            await this._gitService.applyPatchFromFile(msg.filePath, true);
          } catch (checkErr: any) {
            const proceed = await this._askBeforeOperation(() => vscode.window.showWarningMessage(
              `Patch may not apply cleanly: ${checkErr.message}. Apply anyway?`,
              { modal: true },
              "Apply",
            ));
            if (proceed !== "Apply") break;
          }
          await this._gitService.applyPatchFromFile(msg.filePath);
          vscode.window.showInformationMessage("Patch applied successfully");
          await this.refresh();
        } catch (e: any) {
          vscode.window.showErrorMessage(`Apply patch failed: ${e.message}`);
        }
        break;
      }

      // ── Saved Filters ──

      case "save-log-filter": {
        this._savedFilters.set(msg.name, msg.filter);
        this._persistSavedFilters();
        this._postMessage({
          type: "saved-filters-loaded",
          filters: Array.from(this._savedFilters.entries()).map(
            ([name, filter]) => ({ name, filter }),
          ),
        });
        break;
      }

      case "fetch-saved-filters": {
        this._loadSavedFilters();
        this._postMessage({
          type: "saved-filters-loaded",
          filters: Array.from(this._savedFilters.entries()).map(
            ([name, filter]) => ({ name, filter }),
          ),
        });
        break;
      }

      case "delete-saved-filter": {
        this._savedFilters.delete(msg.name);
        this._persistSavedFilters();
        this._postMessage({
          type: "saved-filters-loaded",
          filters: Array.from(this._savedFilters.entries()).map(
            ([name, filter]) => ({ name, filter }),
          ),
        });
        break;
      }
    }
  }

  private async _loadLog(
    filter: LogFilter,
    append = false,
    workspaceRequest = this._captureWorkspaceRequest(),
  ): Promise<void> {
    if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
    const filterKey = this._getLogFilterKey(filter);
    let logContext: ActiveLogContext;
    let appendRequestId: number | undefined;

    if (append) {
      const active = this._activeLogContext;
      if (
        !active ||
        active.workspaceGeneration !== workspaceRequest.workspaceGeneration ||
        active.workspaceRoot !== workspaceRequest.workspaceRoot ||
        active.logGeneration !== this._logGeneration ||
        active.filterKey !== filterKey ||
        active.loadedCommitCount === null ||
        filter.skip !== active.loadedCommitCount ||
        active.appendRequestId !== undefined
      ) {
        return;
      }
      logContext = active;
      appendRequestId = ++this._appendRequestSequence;
      active.appendRequestId = appendRequestId;
    } else {
      logContext = {
        ...workspaceRequest,
        logGeneration: ++this._logGeneration,
        filterKey,
        loadedCommitCount: null,
        gitSkip: 0,
      };
      this._activeLogContext = logContext;
    }

    const isLogContextCurrent = () =>
      this._activeLogContext === logContext &&
      logContext.logGeneration === this._logGeneration &&
      this._isWorkspaceRequestCurrent(logContext);
    const isCurrent = () =>
      isLogContextCurrent() &&
      (!append || logContext.appendRequestId === appendRequestId);

    const service = this._gitService;
    const project = this._multiRootProject();
    const getLog = project && project.roots.includes(service.workspaceRoot)
      ? (page: LogFilter) => this._getProjectLog(project, page)
      : service.getLog.bind(service);
    this._postMessage({ type: "loading", loading: true });
    try {
      const page = { maxCount: this._logPageSize(), ...filter };
      const result = await getLog(append ? { ...page, skip: logContext.gitSkip } : page);
      if (!isCurrent()) return;
      const { hasMore } = result;
      // The hash match shown on the first page may come up again in Git's
      // text matches later on.
      const commits = append && logContext.hashMatch
        ? result.commits.filter((commit) => commit.hash !== logContext.hashMatch)
        : result.commits;
      GraphBuilder.buildGraph(commits);
      this._postMessage({ type: "git-log-loaded", commits, hasMore, append });
      if (append) {
        logContext.loadedCommitCount =
          (logContext.loadedCommitCount ?? 0) + commits.length;
        logContext.gitSkip += result.commits.length;
        logContext.appendRequestId = undefined;
      } else {
        logContext.loadedCommitCount = commits.length;
        logContext.hashMatch = result.hashMatch;
        logContext.gitSkip = commits.length - (result.hashMatch ? 1 : 0);
      }
    } catch (e: any) {
      if (!isCurrent()) return;
      if (append) logContext.appendRequestId = undefined;
      this._postMessage({ type: "error", message: e.message });
    } finally {
      if (isLogContextCurrent()) {
        this._postMessage({ type: "loading", loading: false });
      }
    }
  }

  /**
   * VcsLogMultiRepoJoiner: the log of every visible root (VcsLogRootFilter),
   * joined by commit time. A page past `skip` takes that many commits of each
   * root first. Branch values a root does not have leave it out
   * (VcsLogBranchFilter matches refs per root).
   */
  private async _getProjectLog(
    project: ProjectRoots,
    filter: LogFilter,
  ): Promise<{ commits: CommitInfo[]; hasMore: boolean; hashMatch?: string }> {
    const skip = filter.skip ?? 0;
    const count = filter.maxCount || this._logPageSize();
    const roots = project.roots.filter((root) => !filter.roots || filter.roots.includes(root));
    const failures: unknown[] = [];
    const logs = await Promise.all(roots.map(async (root) => {
      const service = project.service(root);
      try {
        const branch = filter.branch?.length ? await this._branchValuesInRoot(service, filter.branch) : undefined;
        if (branch && branch.length === 0) return { root, commits: [] as CommitInfo[], hasMore: false };
        const { commits, hasMore } = await service.getLog({ ...filter, branch, skip: 0, maxCount: skip + count });
        return { root, commits, hasMore };
      } catch (error) {
        failures.push(error);
        return { root, commits: [] as CommitInfo[], hasMore: false };
      }
    }));
    if (failures.length > 0 && failures.length === roots.length) throw failures[0];
    const joined = joinRootLogs(logs);
    for (const commit of joined) this._addCommitRoot(commit.hash, commit.root!);
    return {
      commits: joined.slice(skip, skip + count),
      hasMore: joined.length > skip + count || logs.some((log) => log.hasMore),
    };
  }

  /** The branch filter values (refs, `a..b` ranges, HEAD) that exist in the root of `service`. */
  private async _branchValuesInRoot(service: GitService, values: string[]): Promise<string[]> {
    const exists = async (revision: string) => {
      if (!revision) return true;
      try {
        const safe = await service.safeRev(revision);
        return (await service.gitAllowNonZero(["rev-parse", "--verify", "--quiet", `${safe}^{commit}`])).trim() !== "";
      } catch {
        return false;
      }
    };
    const kept: string[] = [];
    for (const value of values) {
      const ends = value.includes("..") ? value.split(/\.{2,3}/) : [value];
      if ((await Promise.all(ends.map(exists))).every(Boolean)) kept.push(value);
    }
    return kept;
  }

  /** VcsLogColorManager: the roots of a log of several, with the Commit view's colors. */
  private _postLogRoots(): void {
    const project = this._multiRootProject();
    const names = project ? shortRootNames(project.roots) : new Map<string, string>();
    this._postMessage({
      type: "log-roots",
      roots: project
        ? project.roots.map((root, color) => ({ path: root, name: names.get(root) ?? path.basename(root), color }))
        : [],
    });
  }

  /** GitBranchManager favorites of the existing refs (Branches pane icons and order). */
  private _postBranchFavorites(
    service: GitService,
    branches: Array<{ name: string; remote?: string }>,
    tags: Array<{ name: string }>,
  ): void {
    this._postMessage({
      type: "branch-favorites-loaded",
      favorites: getFavoriteRefs(service.workspaceRoot, {
        local: branches.filter((branch) => !branch.remote).map((branch) => branch.name),
        remote: branches.filter((branch) => branch.remote).map((branch) => branch.name),
        tag: tags.map((tag) => tag.name),
      }),
    });
  }

  /** Linked worktrees other than this one ("Open Worktree…", Update in place). */
  private async _postBranchWorktrees(
    service: GitService,
    workspaceRequest = this._captureWorkspaceRequest(),
  ): Promise<void> {
    let worktrees: Awaited<ReturnType<GitService["worktreeList"]>> = [];
    try {
      const realPath = (value: string) => {
        try {
          return fs.realpathSync(value);
        } catch {
          return path.resolve(value);
        }
      };
      const ownRoot = realPath(service.workspaceRoot);
      worktrees = (await service.worktreeList()).filter((worktree) => realPath(worktree.path) !== ownRoot);
    } catch {
      // Worktrees are optional decoration of the branch actions.
    }
    if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
    this._postMessage({ type: "branch-worktrees-loaded", worktrees, workspaceRoot: service.workspaceRoot });
  }

  private async _loadBranches(
    workspaceRequest = this._captureWorkspaceRequest(),
  ): Promise<void> {
    if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
    const requestGeneration = ++this._branchGeneration;
    const service = this._gitService;
    const getBranches = service.getBranches.bind(service);
    try {
      const { branches, tags, current } = await getBranches();
      // BranchesDashboardTreeModel: the refs of every repository of the log.
      const project = this._multiRootProject();
      const repositories = project
        ? await Promise.all(project.roots.map(async (root) => {
          try {
            return { root, ...(await project.service(root).getBranches()) };
          } catch {
            return { root, branches: [], tags: [], current: "" };
          }
        }))
        : undefined;
      if (
        requestGeneration !== this._branchGeneration ||
        !this._isWorkspaceRequestCurrent(workspaceRequest)
      ) {
        return;
      }
      this._postMessage({
        type: "branches-loaded",
        branches,
        tags,
        current,
        // The repository of the branches (in a log of several roots, the active one).
        workspaceRoot: service.workspaceRoot,
        ...(repositories ? { repositories } : {}),
      });
      this._postBranchFavorites(service, branches, tags);
      void this._postBranchWorktrees(service, workspaceRequest);
    } catch (e: any) {
      if (
        requestGeneration === this._branchGeneration &&
        this._isWorkspaceRequestCurrent(workspaceRequest)
      ) {
        this._postMessage({ type: "error", message: e.message });
      }
    }
  }

  private async _postBranchSync(
    workspaceRequest = this._captureWorkspaceRequest(),
  ): Promise<void> {
    if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
    const generation = ++this._branchSyncGeneration;
    const service = this._gitService;
    const getCurrentBranchSync = service.getCurrentBranchSync.bind(service);
    try {
      const { branch, ahead, behind, upstream } =
        await getCurrentBranchSync();
      if (generation !== this._branchSyncGeneration || !this._isWorkspaceRequestCurrent(workspaceRequest)) return;
      this._postMessage({
        type: "branch-sync-loaded",
        branch,
        ahead,
        behind,
        upstream,
      });
    } catch {
      // Soft-fail: status bar will keep its previous values.
    }
  }

  private async _pickHashOrRef(): Promise<string | undefined> {
    const { branches, tags } = await this._gitService.getBranches().catch(() => ({
      branches: [] as { name: string; remote?: string; current: boolean }[],
      tags: [] as { name: string }[],
    }));
    const refItems: vscode.QuickPickItem[] = [
      ...branches
        .slice()
        .sort((a, b) => Number(b.current) - Number(a.current) || Number(Boolean(a.remote)) - Number(Boolean(b.remote)))
        .map((branch) => ({
          label: branch.name,
          description: branch.current ? "current branch" : branch.remote ? "remote branch" : "local branch",
          iconPath: new vscode.ThemeIcon(branch.remote ? "cloud" : "git-branch"),
        })),
      ...tags.map((tag) => ({ label: tag.name, description: "tag", iconPath: new vscode.ThemeIcon("tag") })),
    ];
    const quickPick = vscode.window.createQuickPick<vscode.QuickPickItem>();
    quickPick.title = "Go To Hash/Branch/Tag";
    quickPick.placeholder = "Enter hash or branch/tag name:";
    quickPick.matchOnDescription = false;
    quickPick.items = refItems;
    quickPick.onDidChangeValue((value) => {
      const text = value.trim();
      const exact = refItems.some((item) => item.label === text);
      quickPick.items = text && !exact
        ? [{ label: text, description: /^[0-9a-f]{4,64}$/i.test(text) ? "hash" : "revision", alwaysShow: true }, ...refItems]
        : refItems;
    });
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: string | undefined) => {
        if (settled) return;
        settled = true;
        resolve(value);
        quickPick.dispose();
      };
      quickPick.onDidAccept(() => {
        finish(quickPick.selectedItems[0]?.label ?? (quickPick.value.trim() || undefined));
      });
      quickPick.onDidHide(() => finish(undefined));
      quickPick.show();
    });
  }

  /** The project's console does not depend on the repository the view shows. */
  private _postConsole(): void {
    if (!this._view || !this._webviewReady) return;
    void this._view.webview.postMessage({ type: "console-output", entries: vcsConsoleEntries() } satisfies ExtensionToWebviewMessage);
  }

  /** False when the message was dropped (a request of an older view or repository): no dialog waits for it. */
  private _postMessage(msg: ExtensionToWebviewMessage): boolean {
    const request = this._requestContext.getStore();
    if (request && !this._isWorkspaceRequestCurrent(request)) return false;
    const taskService = this._serviceContext.getStore();
    if (taskService) {
      try {
        if (this._panelRoot(taskService) !== this._panelRoot(this._getCurrentWorkspaceService())) return false;
      } catch { return false; }
    }
    // A dialog for a repository of a log of several roots names it: its answers act there,
    // whatever row is selected (or repository active) meanwhile.
    if (ROOTED_DIALOG_MESSAGES.has(msg.type) && !("root" in msg && msg.root)) {
      const root = this._rowRoot(taskService ?? this._getCurrentWorkspaceService());
      if (root) msg = { ...msg, root } as ExtensionToWebviewMessage;
    }
    const opensDialog = msg.type === "push-preview-loaded" || msg.type === "project-push-preview-loaded" || msg.type === "show-git-dialog" ||
      msg.type === "apply-log-filter" || msg.type === "open-log-tab" ||
      msg.type === "show-pull-dialog" || msg.type === "show-console-tab" ||
      msg.type === "log-menu-action";
    // A dialog requested from outside the panel (Git Branches popup, editor
    // commands) shows the Git Log tool window first, as IntelliJ does.
    if (opensDialog && !this._view?.visible) {
      void vscode.commands.executeCommand("intellijGit.gitLog.focus");
    }
    if (this._view && this._webviewReady) {
      if ((msg.type === "show-git-dialog" || msg.type === "drop-confirm-dialog") && (this._updateOptionsAnswer || this._dropConfirmAnswer)) {
        this._answerDialogShown = true;
      }
      void this._view.webview.postMessage(msg);
      return true;
    }
    if (opensDialog) {
      // Focusing creates the webview, which drops messages posted before it
      // loads: keep only the latest request of each kind until it is ready.
      this._deferredMessages = this._deferredMessages.filter((deferred) => deferred.type !== msg.type);
      this._deferredMessages.push(msg);
      return true;
    }
    if (
      msg.type === "select-commit" ||
      msg.type === "file-history-mode" ||
      msg.type === "error"
    ) {
      this._deferredMessages.push(msg);
      return true;
    }
    return false;
  }

  private async _postStashList(
    workspaceRequest = this._captureWorkspaceRequest(),
  ): Promise<void> {
    if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
    const generation = ++this._stashGeneration;
    const service = this._gitService;
    const stashList = service.stashList.bind(service);
    try {
      const entries = await stashList();
      if (generation !== this._stashGeneration || !this._isWorkspaceRequestCurrent(workspaceRequest)) return;
      this._postMessage({ type: "stash-list-loaded", entries });
    } catch {
      if (generation !== this._stashGeneration || !this._isWorkspaceRequestCurrent(workspaceRequest)) return;
      this._postMessage({ type: "stash-list-loaded", entries: [] });
    }
  }

  private async _postSubmodules(
    showDialog = false,
    workspaceRequest = this._captureWorkspaceRequest(),
  ): Promise<void> {
    if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
    const service = this._gitService;
    const submoduleList = service.submoduleList.bind(service);
    try {
      const submodules = await submoduleList();
      if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
      this._postMessage({ type: "submodules-loaded", submodules, showDialog });
    } catch {
      if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
      this._postMessage({
        type: "submodules-loaded",
        submodules: [],
        showDialog,
      });
    }
  }

  private async _postWorktrees(
    showDialog = false,
    workspaceRequest = this._captureWorkspaceRequest(),
  ): Promise<void> {
    if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
    const service = this._gitService;
    const worktreeList = service.worktreeList.bind(service);
    try {
      const realPath = (value: string) => {
        try {
          return fs.realpathSync(value);
        } catch {
          return path.resolve(value);
        }
      };
      const own = realPath(service.workspaceRoot);
      // GitWorkingTree.isCurrent
      const worktrees = (await worktreeList()).map((worktree) => ({ ...worktree, current: realPath(worktree.path) === own }));
      if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
      this._postMessage({ type: "worktrees-loaded", worktrees, showDialog });
    } catch {
      if (!this._isWorkspaceRequestCurrent(workspaceRequest)) return;
      this._postMessage({
        type: "worktrees-loaded",
        worktrees: [],
        showDialog,
      });
    }
  }

  private _getHtml(webview: vscode.Webview): string {
    const nonce = getNonce();
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(
        this._extensionUri,
        "dist",
        "webview",
        "git-log",
        "index.js",
      ),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(
        this._extensionUri,
        "dist",
        "webview",
        "git-log",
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
    img-src ${webview.cspSource} https://www.gravatar.com https://gravatar.com data:;
    style-src ${webview.cspSource} 'unsafe-inline';
    font-src ${webview.cspSource};
    script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link href="${codiconsUri}" rel="stylesheet">
  <link href="${styleUri}" rel="stylesheet">
  <title>Git Log</title>
</head>
<body>
  <div id="root"></div>
  ${this.externalLog ? `<script nonce="${nonce}">window.__IG_EXTERNAL_LOG__ = true;</script>` : ""}
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

/** GitPushSupport.isPrePushHookAvailable: an executable pre-push hook (core.hooksPath honoured). */
export async function prePushHookAvailable(service: GitService): Promise<boolean> {
  try {
    const hook = (await service.gitAllowNonZero(["rev-parse", "--git-path", "hooks/pre-push"])).trim();
    if (!hook) return false;
    const file = path.resolve(service.workspaceRoot, hook);
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}
