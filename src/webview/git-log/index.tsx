import {
  CommitInfo,
  BranchInfo,
  TagInfo,
  FileChange,
  LogFilter,
  BranchTreeNode,
  StashEntry,
  OperationState,
  ConsoleEntry,
  RebaseEntry,
  WorktreeInfo,
  RemoteInfo,
  RefTag,
  GraphRow,
} from "../shared/types";

import type {
  PushRepositoryPreview,
  WebviewToExtensionMessage,
  ExtensionToWebviewMessage,
  GitDialogRequest,
  GitLogMenuAction,
  GitLogDateFormat,
  GitPullOptionFlag,
  GitRebaseOptionFlag,
  SelectionHistoryDiffFragment,
  SelectionHistoryDiffSide,
  SelectionHistoryRevision,
} from "../../types";
import { GraphBuilder, collapseLinearBranches, expandCollapsedFragment, graphColor } from "../../git/GraphBuilder";
import type { CollapsedGraph } from "../../git/GraphBuilder";
import { filterComparePaneCommits } from "./compareFilter";

const vscodeApi = acquireVsCodeApi();
let repositoryIdentity: { workspaceRoot: string; repositoryGeneration: number } | undefined;
/** The repository of the branches-pane action being run (Group by Repository); see withBranchActionRoot. */
let branchActionRoot: string | undefined;
/**
 * The repository of the dialog the extension opens (a log of several roots: GitLogPanelProvider
 * names it in ROOTED_DIALOG_MESSAGES). Each dialog reads it when it opens and names it in its
 * messages, whatever row is selected or repository active meanwhile.
 */
let dialogRepositoryRoot: string | undefined;
const ROOTED_DIALOG_MESSAGES = new Set<string>([
  "show-git-dialog", "reword-dialog", "squash-commits-dialog", "interactive-rebase-loaded", "push-preview-loaded",
  "patch-settings-dialog", "extract-changes-dialog", "autosquash-commit-dialog", "compare-commits-loaded",
]);
const vscode = {
  getState: () => vscodeApi.getState(),
  setState: (value: unknown) => vscodeApi.setState(value),
  postMessage: (message: WebviewToExtensionMessage) => {
    // A log of several roots: a commit is known by its repository and hash (VcsLogUtil.getRoot),
    // since one hash can be a commit of several roots (clones, shared history).
    const repositoryRoot = branchActionRoot ?? message.repositoryRoot ?? commitRepositoryRoot(message);
    vscodeApi.postMessage({ ...message, ...repositoryIdentity, ...(repositoryRoot ? { repositoryRoot } : {}) });
  },
};
let commitDetailRequestSequence = 0;

type PersistedLogUiState = {
  /** VcsLogProjectTabsProperties: the filters of the extra Log tabs (restored by VcsLogTabsManager.createTabs). */
  logTabs?: LogFilter[];
  consoleSoftWrap?: boolean;
  consoleScrollToEnd?: boolean;
  expandedBranchKeys?: Record<string, boolean>;
  selectedBranch?: string;
  /** vcs.branch.view.splitter.proportion: the branches tree's share of the Log (default 0.3). */
  refsSplitProportion?: number;
  changesSplitProportion?: number;
  detailsSplitProportion?: number;
  compactRefs?: boolean;
  showTagNames?: boolean;
  labelsLeftAligned?: boolean;
  refsVisible?: boolean;
  showAuthorColumn?: boolean;
  showDateColumn?: boolean;
  showHashColumn?: boolean;
  hashColumnWidth?: number;
  showLongEdges?: boolean;
  preferCommitDate?: boolean;
  highlightMyCommits?: boolean;
  highlightMergeCommits?: boolean;
  highlightCurrentBranch?: boolean;
  recentFilters?: { branch?: string[][]; user?: string[][]; paths?: string[][] };
  /** SearchTextField history of the text filter (Vcs.Log.Text.Filter.History). */
  textFilterHistory?: string[];
  authorColumnWidth?: number;
  dateColumnWidth?: number;
  fileViewMode?: "tree" | "flat";
  pushShowDetails?: boolean;
  detailsVisible?: boolean;
  compareDetailsWidth?: number;
  compareSplitPercent?: number;
  /** Branches pane settings (Git.Log.Branches.Settings). */
  branchesSelectionAction?: "" | "filter" | "navigate";
  branchesGroupByDirectory?: boolean;
  branchesShowTags?: boolean;
  branchesGroupByRepository?: boolean;
  /** IntelliJ GitVcsSettings.resetMode: the Git Reset dialog remembers the last mode. */
  resetMode?: "soft" | "mixed" | "hard" | "keep";
  /** CommonUiProperties.SHOW_ROOT_NAMES: the root column shows names (a click on it toggles). */
  showRootNames?: boolean;
  /** ChangesGroupingSupport "module" of the changes browser. */
  changesGroupByModule?: boolean;
  /** MainVcsLogUiProperties / FileHistoryUiProperties SHOW_DIFF_PREVIEW. */
  logDiffPreview?: boolean;
  historyDiffPreview?: boolean;
  historyDetailsVisible?: boolean;
  showChangesFromParents?: boolean;
  /** MainVcsLogUiProperties.SHOW_ONLY_AFFECTED_CHANGES */
  showOnlyAffectedChanges?: boolean;
  /** The Commit Changes dialog's Group By (Directory / Module). */
  commitDialogGroupByDirectory?: boolean;
  commitDialogGroupByModule?: boolean;
};

const persistedUiState = (vscode.getState() || {}) as PersistedLogUiState;
/** The Commit Changes dialog's grouping (ChangesGroupingSupport of the dialog: Directory and Module by default). */
const commitDialogGrouping = {
  directory: persistedUiState.commitDialogGroupByDirectory !== false,
  module: persistedUiState.commitDialogGroupByModule !== false,
};
let lastResetMode: "soft" | "mixed" | "hard" | "keep" = persistedUiState.resetMode ?? "mixed";

// ── State ──
let state = {
  /** Rows of the table: the loaded commits, without those in collapsed linear branches. */
  commits: [] as CommitInfo[],
  /** Every loaded commit (the permanent graph); paging counts these. */
  allCommits: [] as CommitInfo[],
  /** Vcs.Log.CollapseAll state of the visible graph; reset when the log is reloaded. */
  collapsedGraph: null as CollapsedGraph | null,
  branches: [] as BranchInfo[],
  tags: [] as TagInfo[],
  currentBranch: "",
  // Latest ahead/behind for the current branch, refreshed independently of
  // `branches-loaded` (e.g. after fetch/pull/push and on a periodic poll).
  // Refs tracking badges prefer this when its `branch` matches `currentBranch`.
  statusBarSync: null as
    | { branch: string; ahead: number; behind: number; upstream?: string }
    | null,
  currentRepositoryName: "",
  selectedCommit: null as CommitInfo | null,
  selectedFiles: [] as FileChange[],
  requestedCommitDetailHash: null as string | null,
  requestedCommitDetailId: null as number | null,
  /**
   * The repository of the requested details (a log of several roots): the row's, also while the
   * row is not loaded yet; the details keep it (the answer names it too).
   */
  requestedCommitDetailRoot: null as string | null,
  // PermanentGraph.Options.Default: Base(SortType.Normal), "By Commit Date".
  filter: { sortOrder: "date" } as LogFilter,
  loading: false,
  errorMessage: "",
  hasMore: false,
  /** A page request is in flight (IntelliJ loads more rows while scrolling). */
  loadingMore: false,
  branchSearchText: "",
  // New state fields
  authors: [] as string[],
  selectedIndex: -1,
  /** By commitRowKey (repository and hash). */
  branchesContaining: {} as Record<string, string[]>,
  fileViewMode: "tree" as "tree" | "flat",
  /** PushSettings.SHOW_DETAILS_PANEL (default true). */
  pushShowDetails: true,
  /** Merged changes of a multi-selection (A14), keyed by the selected hashes. */
  multiChanges: null as null | { key: string; loading: boolean; files: FileChange[]; requestId?: number },
  branchesContainingExpanded: false,
  selectedDetailFilePath: "",
  detailLoading: false,
  fileHistoryMode: false,
  fileHistoryFilePath: "",
  fileHistorySourcePath: "",
  fileHistoryBlockRange: null as { startLine: number; endLine: number } | null,
  /** Vcs.Log.ShowAllAffected: list every file of the commit instead of the history file. */
  fileHistoryAllFiles: false,
  /** History Up to Here: the revision the shown history starts from. */
  fileHistoryRevision: null as string | null,
  /** FileHistoryFilterUi branch filter ("Branch: HEAD"); empty = every branch, null = none (block history). */
  fileHistoryBranches: null as string[] | null,
  /** A log of several roots: the repository of the History tab's file (its refreshes load it there). */
  fileHistoryRoot: null as string | null,
  // Additional state for new features
  operationState: { type: "none" } as OperationState,
  conflictFiles: [] as FileChange[],
  showingConflicts: false,
  stashes: [] as StashEntry[],
  compareHash: null as string | null, // for compare-two-commits
  // Multi-select rows for batch operations, by commitRowKey (repository and hash): one hash can
  // be a row of several roots (clones, shared history), and only the row selected is meant.
  selectedCommits: new Set<string>(),
  inCurrentBranchHashes: new Set<string>(), // commits reachable from HEAD (visible subset)
  pendingAction: null as null | {
    kind: "diff-first-file";
    hash: string;
    /** The row's repository with several roots. */
    root?: string;
  },
  // Feature state
  activeTab: "log" as "log" | "console" | "worktrees",
  compare: null as null | {
    branch: string;
    otherBranch: string;
    onlyInBranch: CommitInfo[];
    onlyInOther: CommitInfo[];
    /** The pane whose details the shared detail state holds. */
    activePane: "top" | "bottom";
    currentBranch?: string;
    roots?: string[];
    panes: { top: ComparePaneState; bottom: ComparePaneState };
  },
  consoleEntries: [] as ConsoleEntry[],
  /** The closable "Console" content of the Git tool window (VcsConsoleTabService). */
  consoleTabOpen: false,
  // GitWorkingTreesContentProvider: the "Worktrees" content; shown while the repository has linked
  // worktrees (shouldWorkingTreesTabBeShown) unless closed, and when opened by Worktrees….
  worktreesTabOpen: false,
  worktreesTabClosed: false,
  worktreesList: [] as WorktreeInfo[],
  selectedWorktree: "",
  /** The newest console entry seen: a later one reopens a closed Console tab. */
  consoleSeenId: 0,
  /** ConsoleView "Soft-Wrap" and "Scroll to the End" toggles. */
  consoleSoftWrap: persistedUiState.consoleSoftWrap === true,
  consoleScrollToEnd: persistedUiState.consoleScrollToEnd !== false,
  /** The roots of a log of several Git roots (VcsLogColorManager); empty for one repository. */
  logRoots: [] as Array<{ path: string; name: string; color: number }>,
  showRootNames: persistedUiState.showRootNames === true,
  columnWidths: {
    graph: 80,
    message: 0,
    author: persistedUiState.authorColumnWidth || 120,
    // The Date column fits "10/16/26, 10:00 AM" in the 13px table font.
    date: persistedUiState.dateColumnWidth || 130,
    hash: persistedUiState.hashColumnWidth || 70,
  },
  searchHighlight: "",
  rebaseEntries: [] as RebaseEntry[],
  rebaseOnto: "",
  /** The open Interactive Rebase dialog was started with --update-refs. */
  rebaseUpdateRefs: false,
  pushPreview: null as null | {
    remote: string;
    branch: string;
    remoteBranch?: string;
    upstream?: string;
    commits: CommitInfo[];
    upToHash?: string;
    protectedBranches?: string[];
    noRemote?: boolean;
    emptyRepository?: boolean;
    detached?: boolean;
    prePushHook?: boolean;
  },
  remotes: [] as RemoteInfo[],
  remotesDialogOpen: false,
  cherryHighlightEnabled: false,
  /** log-actions-context: until it arrives the commit menu keeps editing actions enabled. */
  logActions: { protectedBranches: ["master", "main"], webHosting: true, hasLocalChanges: true },
  cherryHighlightBranch: "" as string,
  cherryPickedHashes: new Set<string>(),
  // UI-only state survives webview reloads. IntelliJ restores the branches
  // tree and splitters, so the log should not jump back to defaults either.
  expandedBranchKeys: persistedUiState.expandedBranchKeys || {
    "group:local": true,
    "group:remote": false,
    "group:tags": false,
  },
  selectedBranch: persistedUiState.selectedBranch || "",
  refsSplitProportion: persistedUiState.refsSplitProportion || 0.3,
  changesSplitProportion: persistedUiState.changesSplitProportion || 0.7,
  detailsSplitProportion: persistedUiState.detailsSplitProportion || 0.7,
  compactRefs: persistedUiState.compactRefs !== false,
  // VcsLogApplicationSettings defaults: Tag Names off, References on the Left off.
  showTagNames: persistedUiState.showTagNames === true,
  labelsLeftAligned: persistedUiState.labelsLeftAligned === true,
  // An external repository's log (GitShowExternalLogAction) has no branches pane by default.
  refsVisible: persistedUiState.refsVisible ?? !(window as { __IG_EXTERNAL_LOG__?: boolean }).__IG_EXTERNAL_LOG__,
  showAuthorColumn: persistedUiState.showAuthorColumn !== false,
  showDateColumn: persistedUiState.showDateColumn !== false,
  // VcsLogColumnManager: Hash is hidden until toggled; Commit Timestamp off.
  showHashColumn: persistedUiState.showHashColumn === true,
  // MainVcsLogUiProperties.SHOW_LONG_EDGES: off by default.
  showLongEdges: persistedUiState.showLongEdges === true,
  preferCommitDate: persistedUiState.preferCommitDate === true,
  // VcsLogUiPropertiesImpl: highlighters are enabled by default.
  highlightMyCommits: persistedUiState.highlightMyCommits !== false,
  highlightMergeCommits: persistedUiState.highlightMergeCommits !== false,
  highlightCurrentBranch: persistedUiState.highlightCurrentBranch !== false,
  recentFilters: persistedUiState.recentFilters || {},
  textFilterHistory: persistedUiState.textFilterHistory || [],
  /** `user.name` / `user.email` (VcsLogData current user) for "me" and My Commits. */
  currentUser: null as null | { name: string; email: string },
  detailsVisible: persistedUiState.detailsVisible !== false,
  compareDetailsWidth: persistedUiState.compareDetailsWidth || 340,
  compareSplitPercent: persistedUiState.compareSplitPercent || 50,
  logScrollTop: 0,
  // ChangesGroupingPolicy: Directory and Module grouping are on by default.
  changesGroupByModule: persistedUiState.changesGroupByModule !== false,
  // SHOW_DIFF_PREVIEW: off in the main Log, on in File History (FileHistoryUiProperties).
  logDiffPreview: persistedUiState.logDiffPreview === true,
  historyDiffPreview: persistedUiState.historyDiffPreview !== false,
  /** The changes to each parent of the selected merge commit (VcsLogChangesBrowser). */
  selectedChangesToParents: null as null | Array<{ parent: string; subject: string; files: FileChange[] }>,
  /** MainVcsLogUiProperties.SHOW_CHANGES_FROM_PARENTS: off by default. */
  showChangesFromParents: persistedUiState.showChangesFromParents === true,
  showOnlyAffectedChanges: persistedUiState.showOnlyAffectedChanges === true,
  /** FileHistoryUiProperties SHOW_DETAILS: off by default. */
  historyDetailsVisible: persistedUiState.historyDetailsVisible === true,
};

state.fileViewMode = persistedUiState.fileViewMode || "tree";
state.pushShowDetails = persistedUiState.pushShowDetails ?? true;

function persistUiState(): void {
  vscode.setState({
    showRootNames: state.showRootNames,
    expandedBranchKeys: state.expandedBranchKeys,
    selectedBranch: state.selectedBranch,
    refsSplitProportion: state.refsSplitProportion,
    changesSplitProportion: state.changesSplitProportion,
    detailsSplitProportion: state.detailsSplitProportion,
    compactRefs: state.compactRefs,
    showTagNames: state.showTagNames,
    labelsLeftAligned: state.labelsLeftAligned,
    refsVisible: state.refsVisible,
    showAuthorColumn: state.showAuthorColumn,
    showDateColumn: state.showDateColumn,
    showHashColumn: state.showHashColumn,
    hashColumnWidth: state.columnWidths.hash,
    showLongEdges: state.showLongEdges,
    preferCommitDate: state.preferCommitDate,
    highlightMyCommits: state.highlightMyCommits,
    highlightMergeCommits: state.highlightMergeCommits,
    highlightCurrentBranch: state.highlightCurrentBranch,
    recentFilters: state.recentFilters,
    textFilterHistory: state.textFilterHistory,
    authorColumnWidth: state.columnWidths.author,
    dateColumnWidth: state.columnWidths.date,
    fileViewMode: state.fileViewMode,
    pushShowDetails: state.pushShowDetails,
    detailsVisible: state.detailsVisible,
    compareDetailsWidth: state.compareDetailsWidth,
    compareSplitPercent: state.compareSplitPercent,
    resetMode: lastResetMode,
    consoleSoftWrap: state.consoleSoftWrap,
    consoleScrollToEnd: state.consoleScrollToEnd,
    changesGroupByModule: state.changesGroupByModule,
    logDiffPreview: state.logDiffPreview,
    historyDiffPreview: state.historyDiffPreview,
    historyDetailsVisible: state.historyDetailsVisible,
    showChangesFromParents: state.showChangesFromParents,
    showOnlyAffectedChanges: state.showOnlyAffectedChanges,
    commitDialogGroupByDirectory: commitDialogGrouping.directory,
    commitDialogGroupByModule: commitDialogGrouping.module,
    ...getBranchesPanePersistedState(),
    // The Update Info tabs and the History tabs are not reopened (FileHistoryTabsManager keeps none).
    logTabs: viewTabs.filter((tab) => tab.kind === "log" && tab.id !== "log" && !tab.title).map((tab) => viewFilter(tab)),
  } satisfies PersistedLogUiState);
}

// ── Git tool window tabs: Log tabs and File History tabs (VcsLogContentUtil / FileHistoryTabsManager) ──

/** The state of one Log or History tab; the shown tab's lives in `state`. */
const VIEW_STATE_KEYS = [
  "commits", "allCommits", "collapsedGraph", "filter", "loading", "errorMessage", "hasMore", "loadingMore",
  "selectedCommit", "selectedFiles", "requestedCommitDetailHash", "requestedCommitDetailId", "requestedCommitDetailRoot", "multiChanges",
  "selectedDetailFilePath", "detailLoading", "fileHistoryMode", "fileHistoryFilePath", "fileHistorySourcePath",
  "fileHistoryBlockRange", "fileHistoryAllFiles", "fileHistoryRevision", "fileHistoryBranches", "fileHistoryRoot",
  "selectedIndex", "selectedCommits", "inCurrentBranchHashes", "searchHighlight", "logScrollTop",
  "branchesContainingExpanded", "pendingAction", "selectedChangesToParents",
] as const;
type ViewSnapshot = Pick<typeof state, typeof VIEW_STATE_KEYS[number]> & { lastClickedIndex: number };
type ViewTab = {
  id: string;
  kind: "log" | "history";
  /** A tab with a fixed name: "Update Info: <date>" (GitUpdateInfoAsLog). */
  title?: string;
  /** A History tab: the file, range and revision it shows (FileHistoryUi.matches). */
  key?: string;
  /** The tab's state while another tab is shown. */
  snapshot: ViewSnapshot | null;
  /** Missed a refresh while hidden: reload when shown (VcsLogTabsWatcher postponed refresh). */
  stale: boolean;
  /** Data arrived while hidden: sync the selection when shown. */
  resync?: boolean;
};

let viewTabs: ViewTab[] = [{ id: "log", kind: "log", snapshot: null, stale: false }];
/** The tab whose state is in `state`. */
let activeViewId = "log";
/** The Log tab whose filter the extension loads (the last shown Log tab). */
let logDataViewId = "log";
let viewTabSequence = 0;

/** A filter set of a Log tab (VcsLogProjectTabsProperties.checkTabHasFilters). */
function logFilterIsSet(filter: LogFilter): boolean {
  return Boolean(filter.branch?.length || filter.author?.length || filter.text || filter.dateFrom || filter.dateTo || filter.paths?.length || filter.roots);
}

/** VcsLogTabsManager.createTabs / closeTabsWithoutFilters: the tabs with filters, and one without filters at most. */
function restoredLogTabFilters(saved: LogFilter[]): LogFilter[] {
  let unfiltered = false;
  return saved.filter((filter) => {
    if (logFilterIsSet(filter)) return true;
    if (unfiltered) return false;
    unfiltered = true;
    return true;
  });
}

for (const filter of restoredLogTabFilters(persistedUiState.logTabs ?? [])) {
  viewTabs.push({ id: `log-${++viewTabSequence}`, kind: "log", snapshot: emptyView(filter), stale: true });
}

function captureView(): ViewSnapshot {
  const snapshot = { lastClickedIndex: _lastClickedIndex } as ViewSnapshot;
  for (const key of VIEW_STATE_KEYS) (snapshot as any)[key] = state[key];
  return snapshot;
}

function restoreView(snapshot: ViewSnapshot): void {
  for (const key of VIEW_STATE_KEYS) (state as any)[key] = snapshot[key];
  _lastClickedIndex = snapshot.lastClickedIndex;
}

function emptyView(filter: LogFilter): ViewSnapshot {
  return {
    commits: [], allCommits: [], collapsedGraph: null, filter, loading: false, errorMessage: "", hasMore: false,
    loadingMore: false, selectedCommit: null, selectedFiles: [], requestedCommitDetailHash: null,
    requestedCommitDetailId: null, requestedCommitDetailRoot: null, multiChanges: null, selectedDetailFilePath: "", detailLoading: false,
    fileHistoryMode: false, fileHistoryFilePath: "", fileHistorySourcePath: "", fileHistoryBlockRange: null,
    fileHistoryAllFiles: false, fileHistoryRevision: null, fileHistoryBranches: null, fileHistoryRoot: null,
    selectedIndex: -1, selectedCommits: new Set<string>(), inCurrentBranchHashes: new Set<string>(),
    searchHighlight: "", logScrollTop: 0, branchesContainingExpanded: false, pendingAction: null,
    selectedChangesToParents: null, lastClickedIndex: -1,
  };
}

function viewTab(id: string): ViewTab | undefined {
  return viewTabs.find((tab) => tab.id === id);
}

/** The filter of a tab, shown or not. */
function viewFilter(tab: ViewTab): LogFilter {
  return tab.id === activeViewId ? state.filter : tab.snapshot?.filter ?? { sortOrder: "date" };
}

/** Tells the extension which tab is shown: refreshes reload that Log tab's filter. */
function notifyActiveView(): void {
  const owner = viewTab(logDataViewId) ?? viewTabs[0];
  vscode.postMessage({
    type: "log-view-activated",
    filter: viewFilter(owner),
    history: viewTab(activeViewId)?.kind === "history",
  });
}

/** ContentManager.setSelectedContent of a Log / History tab. */
function activateView(id: string, notify = true): void {
  const target = viewTab(id);
  if (!target) return;
  if (id !== activeViewId) {
    const current = viewTab(activeViewId);
    if (current) current.snapshot = captureView();
    restoreView(target.snapshot ?? emptyView({ sortOrder: "date" }));
    target.snapshot = null;
    activeViewId = id;
    // Requests of the previous tab are not answered into this one.
    state.loading = false;
    state.loadingMore = false;
    state.requestedCommitDetailId = null;
    if (state.detailLoading && state.selectedCommit) {
      state.detailLoading = false;
      selectCommit(state.selectedCommit.hash, state.selectedCommit.root ?? "");
    }
  }
  if (target.resync) {
    target.resync = false;
    syncSelectionWithCommitList(true);
    recomputeInCurrentBranch();
  }
  state.activeTab = "log";
  removeContextMenu();
  hideCommitRefsTooltip();
  if (target.kind === "log") logDataViewId = id;
  if (notify) {
    if (target.stale) {
      target.stale = false;
      if (target.kind === "log") {
        state.loading = true;
        vscode.postMessage({ type: "fetch-log", filter: state.filter });
      } else {
        refreshFileHistoryView();
      }
    } else {
      notifyActiveView();
    }
  }
  render();
}

/** A page of the hidden Log tab the extension loads (a refresh while a History tab is shown). */
function applyLogToHiddenView(tab: ViewTab, commits: CommitInfo[], hasMore: boolean, append: boolean): void {
  const view = tab.snapshot!;
  view.loading = false;
  view.loadingMore = false;
  view.errorMessage = "";
  view.allCommits = append ? [...view.allCommits, ...commits] : commits;
  if (!append) view.collapsedGraph = null;
  view.commits = GraphBuilder.buildGraph(view.allCommits, {
    showLongEdges: state.showLongEdges,
    collapsed: view.collapsedGraph ?? undefined,
  });
  view.hasMore = hasMore;
  tab.resync = true;
}

/** Content close: the neighbour tab is shown when the shown tab closes. */
function closeView(id: string): void {
  const index = viewTabs.findIndex((tab) => tab.id === id);
  if (index <= 0) return; // the main Log tab is not closable
  if (id === activeViewId) {
    const neighbour = viewTabs[index - 1];
    activateView(neighbour.id, false);
  }
  viewTabs.splice(index, 1);
  if (logDataViewId === id) logDataViewId = "log";
  notifyActiveView();
  persistUiState();
  render();
}

/** Vcs.Log.OpenAnotherTab ("Open New Git Log Tab"): copies the filters (vcs.log.copy.filters.to.new.tab). */
function openNewLogTab(): void {
  const source = viewTab(activeViewId)?.kind === "log" ? state.filter : viewFilter(viewTab(logDataViewId) ?? viewTabs[0]);
  const tab: ViewTab = {
    id: `log-${++viewTabSequence}`,
    kind: "log",
    snapshot: emptyView(JSON.parse(JSON.stringify(source)) as LogFilter),
    stale: true,
  };
  viewTabs.push(tab);
  activateView(tab.id);
  persistUiState();
}

/** A Log tab with these filters (VcsLogDirectoryHistoryProvider): an open one is reused (findLogUi). */
function openLogTabWithFilter(filter: LogFilter, showOnlyAffectedChanges: boolean): void {
  const key = (value: LogFilter) => JSON.stringify([value.branch ?? [], value.paths ?? []]);
  const existing = viewTabs.find((tab) => {
    if (tab.kind !== "log") return false;
    const current = viewFilter(tab);
    return key(current) === key(filter) && !current.text && !current.author?.length && !current.dateFrom && !current.dateTo;
  });
  if (showOnlyAffectedChanges) state.showOnlyAffectedChanges = true;
  if (existing) {
    activateView(existing.id);
    return;
  }
  const tab: ViewTab = { id: `log-${++viewTabSequence}`, kind: "log", snapshot: emptyView(filter), stale: true };
  viewTabs.push(tab);
  activateView(tab.id);
  persistUiState();
}

/** Closes every History tab and extra Log tab (a repository change). */
function resetViewTabs(): void {
  viewTabs = [{ id: "log", kind: "log", snapshot: null, stale: false }];
  activeViewId = "log";
  logDataViewId = "log";
}

/** VcsLogFilterCollection.getPresentation of one filter: [display text, with prefix]. */
function logFilterPresentations(filter: LogFilter): Array<[string, string]> {
  const result: Array<[string, string]> = [];
  const names = (values: string[]) => values.join(", ");
  if (filter.branch?.length) result.push([names(filter.branch), `on ${names(filter.branch)}`]);
  if (filter.text) result.push([`'${filter.text}'`, `containing '${filter.text}'`]);
  if (filter.paths?.length) {
    const files = names(filter.paths.map((path) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path));
    result.push([files, `for ${files}`]);
  }
  if (filter.roots?.length) {
    const roots = names(filter.roots.map((root) => getRepositoryName(root)));
    result.push([roots, `in ${roots}`]);
  }
  const after = filter.dateFrom ? formatShortDate(new Date(filter.dateFrom).getTime() / 1000) : "";
  const before = filter.dateTo ? formatShortDate(new Date(filter.dateTo).getTime() / 1000) : "";
  if (after && before) result.push([`between ${after} and ${before}`, `made between ${after} and ${before}`]);
  else if (after) result.push([`since ${after}`, `made since ${after}`]);
  else if (before) result.push([`until ${before}`, `made until ${before}`]);
  if (filter.author?.length) result.push([names(filter.author), `by ${names(filter.author)}`]);
  if (filter.noMerges) result.push(["--no-merges", "--no-merges"]);
  return result;
}

/** VcsLogTabsUtil.generateDisplayName: "Log", or "Log: <graph options> <filters>". */
function logTabTitle(filter: LogFilter): string {
  const options = filter.firstParent ? "--first-parent" : "";
  const filters = logFilterPresentations(filter);
  const withPrefix = filters.length !== 1 || options !== "";
  const presentation = [options, filters.map(([text, prefixed]) => (withPrefix ? prefixed : text)).join(" ")]
    .filter(Boolean)
    .join(" ");
  const short = shortenTextWithEllipsis(presentation, 150, 20);
  return short ? `Log: ${short}` : "Log";
}

/** FileHistoryTabsManager: "History: <file name>" plus " (<hash>)" for a revision. */
function historyTabTitle(tab: ViewTab): string {
  const view = tab.id === activeViewId ? state : tab.snapshot;
  if (!view) return "History";
  const name = view.fileHistoryFilePath.split(/[\\/]/).pop() || view.fileHistoryFilePath;
  return `History: ${name}${view.fileHistoryRevision ? ` (${view.fileHistoryRevision.slice(0, 8)})` : ""}`;
}

// Module-level references for virtual scroll
let _scrollEl: HTMLElement | null = null;
let _contentEl: Element | null = null;
let _lastClickedIndex = -1; // for Shift+click range selection
let _isDragSelecting = false; // for Cmd+drag multi-select
let _layoutResizeObserver: ResizeObserver | null = null;
let _contextMenuReturnFocus: HTMLElement | null = null;
let _subjectColumnWidth = 0;
/** VcsLogGraphTable row height of the Islands themes: 24 (measured in IntelliJ 2026). */
const ROW_HEIGHT = 24;

// When the bundle is loaded by `CompareBranchesPanel` (an editor-area webview),
// the host page sets `window.__IG_COMPARE__ = { branch, otherBranch }` before
// our script runs. We detect that and render only the compare layout — no
// Refs / Log / status bar / branch tree.
type CompareInit = { branch: string; otherBranch: string };
const _compareInit: CompareInit | null =
  (window as { __IG_COMPARE__?: CompareInit }).__IG_COMPARE__ ?? null;
const _isComparePanel = _compareInit !== null;

// ── Init ──
document.addEventListener("DOMContentLoaded", () => {
  setupGlobalUiBehavior();
  if (_selectionHistoryInit) {
    renderSelectionHistory(document.getElementById("root")!);
    return;
  }
  if (_cloneInit) {
    renderCloneOnly(document.getElementById("root")!);
    return;
  }
  if (_isComparePanel || _branchDiffInit) {
    // Compare-only init: render shell, ask host for compare data, skip all
    // the bottom-panel fetches (refs/stash/branch-sync) — they don't apply.
    render();
    vscode.postMessage({ type: "webview-ready" });
    return;
  }
  render();
  setupFocusTracking();
  vscode.postMessage({ type: "webview-ready" });
  vscode.postMessage({ type: "fetch-authors" });
  vscode.postMessage({ type: "fetch-operation-state" });
  vscode.postMessage({ type: "fetch-stash-list" });
  // Initial refs ahead/behind, then refresh on a 30s poll while mounted.
  vscode.postMessage({ type: "fetch-branch-sync" });
  // Pause the poll while the webview is hidden so we don't accumulate stale
  // intervals across show/hide cycles when retainContextWhenHidden=true.
  let _branchSyncTimer: number | null = null;
  const startSyncPoll = () => {
    if (_branchSyncTimer !== null) return;
    _branchSyncTimer = window.setInterval(() => {
      vscode.postMessage({ type: "fetch-branch-sync" });
    }, 30000);
  };
  const stopSyncPoll = () => {
    if (_branchSyncTimer === null) return;
    window.clearInterval(_branchSyncTimer);
    _branchSyncTimer = null;
  };
  startSyncPoll();
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopSyncPoll();
    else {
      startSyncPoll();
      vscode.postMessage({ type: "fetch-branch-sync" });
    }
  });
});

window.addEventListener("message", (event) => {
  const msg = event.data;
  if (ROOTED_DIALOG_MESSAGES.has(msg.type)) dialogRepositoryRoot = typeof msg.root === "string" && msg.root ? msg.root : undefined;
  switch (msg.type) {
    case "selection-history-state":
    case "selection-history-diff":
      handleSelectionHistoryMessage(msg);
      break;
    case "clone-directory-picked": {
      const input = document.getElementById("ij-clone-directory") as HTMLInputElement | null;
      if (input) {
        input.value = msg.path;
        input.dispatchEvent(new Event("input"));
        input.dataset.edited = "true";
      }
      break;
    }
    case "git-log-repository-changed": {
      const changed = repositoryIdentity !== undefined && (
        repositoryIdentity.workspaceRoot !== msg.workspaceRoot ||
        repositoryIdentity.repositoryGeneration !== msg.generation
      );
      // Keep the same object for an unchanged identity: pending debounced
      // filter input compares identities by reference.
      if (repositoryIdentity === undefined || changed) {
        repositoryIdentity = { workspaceRoot: msg.workspaceRoot, repositoryGeneration: msg.generation };
      }
      if (!changed) break;
      closeDangerConfirm?.();
      removeContextMenu();
      resetViewTabs();
      document.querySelectorAll(".modal-overlay").forEach((overlay) => overlay.remove());
      state.commits = [];
      state.allCommits = [];
      state.collapsedGraph = null;
      state.branches = [];
      state.tags = [];
      state.currentBranch = "";
      state.statusBarSync = null;
      state.currentRepositoryName = getRepositoryName(msg.workspaceRoot);
      state.selectedCommit = null;
      state.selectedFiles = [];
      state.selectedDetailFilePath = "";
      state.requestedCommitDetailHash = null;
      state.requestedCommitDetailId = null;
      state.detailLoading = false;
      state.pendingAction = null;
      state.filter = { sortOrder: "date" };
      state.loading = false;
      state.errorMessage = "";
      state.hasMore = false;
      state.loadingMore = false;
      state.authors = [];
      state.selectedIndex = -1;
      state.branchesContaining = {};
      state.fileHistoryMode = false;
      state.fileHistoryFilePath = "";
      state.fileHistorySourcePath = "";
      state.fileHistoryBlockRange = null;
      state.fileHistoryRevision = null;
      state.fileHistoryBranches = null;
      state.selectedChangesToParents = null;
      state.operationState = { type: "none" };
      state.conflictFiles = [];
      state.showingConflicts = false;
      state.stashes = [];
      state.compareHash = null;
      state.selectedCommits.clear();
      state.inCurrentBranchHashes.clear();
      // The console belongs to the project, not to one repository.
      if (state.activeTab !== "console") state.activeTab = "log";
      state.worktreesTabOpen = false;
      state.worktreesList = [];
      state.compare = null;
      state.rebaseEntries = [];
      state.rebaseOnto = "";
      state.rebaseUpdateRefs = false;
      state.pushPreview = null;
      state.remotes = [];
      state.remotesDialogOpen = false;
      state.cherryPickedHashes.clear();
      state.cherryHighlightEnabled = false;
      state.cherryHighlightBranch = "";
      state.branchSearchText = "";
      state.selectedBranch = "";
      branchesPane.selectedKeys.clear();
      branchesPane.favorites = { local: [], remote: [], tag: [] };
      branchesPane.worktrees = [];
      state.searchHighlight = "";
      state.logScrollTop = 0;
      _lastClickedIndex = -1;
      persistUiState();
      render();
      vscode.postMessage({ type: "fetch-authors" });
      break;
    }
    case "apply-log-filter":
      // GitUpdateSession "View Commits": the log of the updated ranges, in the main Log tab.
      activateView("log", false);
      applyLogFilter({ ...msg.filter });
      break;
    case "open-log-tab":
      openLogTabWithFilter(msg.filter, msg.showOnlyAffectedChanges === true);
      break;
    case "open-update-info-tab": {
      // GitUpdateInfoAsLog.findOrCreateLogUi: the tab of these ranges, else a new one (selected by View Commits only).
      const existing = viewTabs.find((tab) => tab.title === msg.title);
      if (existing) {
        if (msg.select) activateView(existing.id);
        break;
      }
      const tab: ViewTab = { id: `log-${++viewTabSequence}`, kind: "log", title: msg.title, snapshot: emptyView(msg.filter), stale: true };
      viewTabs.push(tab);
      if (msg.select) activateView(tab.id);
      else render();
      break;
    }
    case "log-roots": {
      const paths = (msg.roots as Array<{ path: string }>).map((root) => root.path);
      const changed = paths.join("\n") !== state.logRoots.map((root) => root.path).join("\n");
      state.logRoots = msg.roots;
      if (!changed) break;
      // A root filter keeps the roots that still exist.
      if (state.filter.roots && state.filter.roots.some((root) => !paths.includes(root))) {
        applyLogFilter({ roots: state.filter.roots.filter((root) => paths.includes(root)) });
      } else {
        render();
      }
      break;
    }
    case "git-log-loaded": {
      // The Log tab the extension loads may be hidden behind another tab.
      const owner = viewTab(logDataViewId) ?? viewTabs[0];
      if (owner.id !== activeViewId && owner.snapshot) {
        applyLogToHiddenView(owner, msg.commits, msg.hasMore, msg.append === true);
        break;
      }
      state.loadingMore = false;
      state.errorMessage = "";
      state.allCommits = msg.append
        ? [...state.allCommits, ...msg.commits]
        : msg.commits;
      // A new visible graph starts expanded; loading more pages keeps it collapsed.
      if (!msg.append) state.collapsedGraph = null;
      // The webview owns the graph options (Long Edges), so it lays out every page itself.
      layoutCommitGraph();
      state.hasMore = msg.hasMore;
      // Appended rows keep existing indexes, so the Shift+click anchor stays valid.
      syncSelectionWithCommitList(msg.append === true);
      recomputeInCurrentBranch();
      render();
      break;
    }
    case "branches-loaded":
      branchesPane.repositories = msg.repositories ?? [];
      state.branches = msg.branches;
      state.tags = msg.tags;
      state.currentBranch = msg.current;
      state.currentRepositoryName = getRepositoryName(msg.workspaceRoot);
      recomputeInCurrentBranch();
      renderBranchTree();
      render();
      // Re-align the refs ahead/behind in case branches list and the
      // fast sync fetcher diverged (e.g. fresh fetch happened in between).
      vscode.postMessage({ type: "fetch-branch-sync" });
      // A refresh: the hidden tabs reload when they are shown again.
      for (const tab of viewTabs) if (tab.id !== activeViewId && tab.id !== logDataViewId) tab.stale = true;
      // BranchesDashboardTreeModel: "my" branches are recalculated when the refs change.
      if (branchesPane.showOnlyMy) vscode.postMessage({ type: "fetch-my-branches" });
      break;
    case "branch-diff-loaded":
      branchDiff.loaded = true;
      branchDiff.current = msg.current;
      branchDiff.files = msg.files;
      branchDiff.error = msg.error ?? "";
      if (msg.swapSides !== undefined) branchDiff.swapped = msg.swapSides;
      branchDiff.repositoryName = msg.repositoryName ?? "";
      render();
      break;
    case "branch-favorites-loaded":
      branchesPane.favorites = msg.favorites;
      renderBranchTree();
      break;
    case "my-branches-loaded":
      branchesPane.myBranches = new Set(msg.branches);
      if (branchesPane.showOnlyMy) renderBranchTree();
      break;
    case "branch-worktrees-loaded":
      branchesPane.worktrees = msg.worktrees;
      branchesPane.workspaceRoot = msg.workspaceRoot;
      // GitWorktreesUiUtil.anyRepositoryHasMultipleWorktrees: the Worktrees tab shows itself.
      if (msg.worktrees.length > 0 && !state.worktreesTabOpen && !state.worktreesTabClosed) {
        state.worktreesTabOpen = true;
        if (state.activeTab === "log") {
          const header = document.querySelector(".toolwindow-header");
          if (header) header.outerHTML = renderToolWindowTabs();
          setupToolWindowTabs();
        }
      }
      break;
    case "branch-sync-loaded": {
      state.statusBarSync = {
        branch: msg.branch,
        ahead: msg.ahead,
        behind: msg.behind,
        upstream: msg.upstream,
      };
      // Patch the matching entry in state.branches so the Refs panel ↑/↓
      // tracking bar stays in sync without waiting for branches-loaded.
      if (msg.branch && msg.branch === state.currentBranch) {
        const idx = state.branches.findIndex((b) => b.name === msg.branch && !b.remote);
        if (idx !== -1) {
          state.branches[idx] = {
            ...state.branches[idx],
            ahead: msg.ahead,
            behind: msg.behind,
            upstream: msg.upstream ?? state.branches[idx].upstream,
          };
        }
      }
      renderBranchTree();
      break;
    }
    case "commit-detail-loaded":
      // Compare: the details of the pane that asked for them (the other pane may be active by now).
      if (_isComparePanel && state.compare && msg.requestId !== undefined) {
        const other = state.compare.activePane === "top" ? "bottom" : "top";
        if (state.compare.panes[other].detail.requestedCommitDetailId === msg.requestId) activateComparePane(other);
      }
      // The request id identifies the response; the requested "hash" may be a
      // branch, tag, HEAD~1 or an upper-case abbreviation from Go to Hash.
      if (
        !state.requestedCommitDetailHash ||
        (msg.requestId !== undefined
          ? msg.requestId !== state.requestedCommitDetailId
          : !msg.commit.hash.startsWith(state.requestedCommitDetailHash.toLowerCase()))
      ) {
        break;
      }
      // The details keep the repository of the row they were requested for (a log or Compare
      // panel of several roots can list the hash once per root): the one the answer names, else
      // the request's. The row is looked up in that repository, never by hash alone.
      const detailRoot = msg.root ?? state.requestedCommitDetailRoot ?? undefined;
      const isDetailRow = (commit: CommitInfo | undefined) => !!commit && commit.hash === msg.commit.hash && (commit.root ?? "") === (detailRoot ?? "");
      const unresolvedSelection = state.selectedIndex < 0;
      if (unresolvedSelection) {
        // selectCommit could not resolve the full hash that branch membership
        // is keyed by; request it now that the commit is known.
        vscode.postMessage({ type: "fetch-branches-containing", hash: msg.commit.hash, ...inRepository(detailRoot) });
      }
      state.selectedCommit = detailRoot ? { ...msg.commit, root: detailRoot } : msg.commit;
      state.selectedIndex = isDetailRow(state.commits[state.selectedIndex]) ? state.selectedIndex : state.commits.findIndex(isDetailRow);
      if (unresolvedSelection && state.selectedIndex >= 0) ensureRowVisible(state.selectedIndex);
      renderVisible();
      state.selectedChangesToParents = msg.changesToParents ?? null;
      // File History follows the first parent of a merge (FileHistoryFilterer).
      state.selectedFiles = state.fileHistoryMode && msg.changesToParents ? msg.changesToParents[0]?.files ?? [] : msg.files;
      state.selectedDetailFilePath = "";
      state.detailLoading = false;
      state.requestedCommitDetailHash = null;
      state.requestedCommitDetailId = null;
      renderCommitDetail();
      if (!state.pendingAction) showDiffPreview();
      if (
        state.pendingAction &&
        state.pendingAction.hash === msg.commit.hash &&
        (state.pendingAction.root ?? "") === (detailRoot ?? "")
      ) {
        if (msg.files.length === 0) { state.pendingAction = null; break; }
        const first = (state.fileHistoryMode && getHistoryFileChange(msg.files)) || msg.files[0];
        const filePath = first.path;
        vscode.postMessage({
          type: "open-diff",
          hash: msg.commit.hash,
          filePath,
          leftFilePath: first.oldPath || filePath,
          rightFilePath: filePath,
        });
        state.pendingAction = null;
      }
      break;
    case "commits-changes-loaded":
    case "commits-changes-error":
      if (pushChangesRequest && pushChangesRequest.id === msg.requestId) {
        const request = pushChangesRequest;
        pushChangesRequest = undefined;
        request.resolve(msg.type === "commits-changes-loaded" ? msg.changes : []);
        break;
      }
      if (!state.multiChanges || state.multiChanges.requestId !== msg.requestId) break;
      state.multiChanges = {
        ...state.multiChanges,
        loading: false,
        files: msg.type === "commits-changes-loaded" ? mergeCommitChanges(msg.changes) : [],
      };
      if (msg.type === "commits-changes-error") showError(msg.message);
      renderCommitDetail();
      break;
    case "commit-detail-error":
      if (msg.hash !== state.requestedCommitDetailHash ||
          (msg.requestId !== undefined && msg.requestId !== state.requestedCommitDetailId)) break;
      state.detailLoading = false;
      state.requestedCommitDetailHash = null;
      state.requestedCommitDetailId = null;
      state.pendingAction = null;
      renderCommitDetail();
      showError(msg.message);
      break;
    case "loading": {
      const wasLoading = state.loading;
      state.loading = msg.loading;
      if (msg.loading) state.errorMessage = "";
      renderLoading();
      // An empty result arrives before loading ends: replace "Loading commits…"
      // with "No commits matching filters" (VcsLogBundle vcs.log.no.commits.matching.status).
      if (wasLoading && !msg.loading && state.commits.length === 0) renderCommitList();
      break;
    }
    case "error":
      state.loadingMore = false;
      state.errorMessage = msg.message;
      showError(msg.message);
      if (state.commits.length === 0) renderCommitList();
      if (_isComparePanel) render();
      break;
    case "authors-loaded":
      state.authors = msg.authors;
      updateAuthorDropdown();
      break;
    case "log-current-user":
      state.currentUser = msg.name || msg.email ? { name: msg.name, email: msg.email } : null;
      renderVisible();
      break;
    case "log-filter-paths-picked":
      if (msg.paths.length > 0) {
        rememberRecentFilter("paths", msg.paths);
        applyLogFilter({ paths: msg.paths });
      }
      break;
    case "branches-containing-loaded":
      // By row: the same hash in two repositories is contained in each one's branches.
      state.branchesContaining[commitRowKey({ hash: msg.hash, root: msg.root })] = msg.branches;
      renderBranchesContaining();
      break;
    case "cherry-picked-loaded":
      state.cherryPickedHashes = new Set(msg.hashes);
      renderCommitList();
      break;
    case "file-history-mode": {
      // FileHistoryTabsManager: the history of a file opens in its own tab; a tab
      // that already shows it (same file, range and revision) is selected.
      // A log of several roots: the same path in two repositories is two histories.
      const key = JSON.stringify([msg.historyFilePath || msg.filePath, msg.blockRange ?? null, msg.revision ?? null, ...(msg.root ? [msg.root] : [])]);
      let tab = viewTabs.find((candidate) => candidate.kind === "history" && candidate.key === key);
      const opened = !tab;
      if (!tab) {
        tab = { id: `history-${++viewTabSequence}`, kind: "history", key, snapshot: emptyView({ sortOrder: "date" }), stale: false };
        viewTabs.push(tab);
      }
      if (tab.id !== activeViewId || state.activeTab !== "log") activateView(tab.id, false);
      tab.stale = false;
      state.fileHistoryMode = true;
      if (opened) state.fileHistoryAllFiles = false;
      state.fileHistoryRevision = msg.revision ?? null;
      state.fileHistoryBranches = msg.branches ?? null;
      state.fileHistoryFilePath = msg.filePath;
      state.fileHistorySourcePath = msg.historyFilePath || msg.filePath;
      state.fileHistoryBlockRange = msg.blockRange || null;
      state.fileHistoryRoot = msg.root ?? null;
      state.commits = msg.commits;
      GraphBuilder.buildGraph(state.commits, { showLongEdges: state.showLongEdges });
      state.hasMore = false;
      state.loadingMore = false;
      syncSelectionWithCommitList();
      // VcsLogFileHistoryUiProvider.selectRowWhenOpen: a new history tab selects its first row.
      if (opened && !state.selectedCommit && state.commits.length > 0) selectCommit(state.commits[0].hash, state.commits[0].root ?? "");
      notifyActiveView();
      render();
      break;
    }
    case "select-commit":
      // The extension selects commits of the Log (Show in Git Log, Go to Hash, …).
      if (viewTab(activeViewId)?.kind === "history") activateView(logDataViewId);
      state.selectedCommits.clear();
      selectCommit(msg.hash, msg.root);
      if (state.selectedIndex >= 0) ensureRowVisible(state.selectedIndex);
      break;
    case "show-pull-dialog":
      showPullDialog();
      break;
    case "show-git-dialog":
      showGitDialog(msg.dialog);
      break;
    case "revision-validated":
      handleRevisionValidated(msg.requestId, msg.ok, msg.text);
      break;
    case "log-actions-context":
      state.logActions = { protectedBranches: msg.protectedBranches, webHosting: msg.webHosting, hasLocalChanges: msg.hasLocalChanges };
      break;
    case "patch-settings-dialog":
      showPatchSettingsDialog(msg.hashes, msg.filePaths, msg.file, msg.basePath, msg.toClipboard);
      break;
    case "patch-path-picked": {
      const input = document.querySelector<HTMLInputElement>(msg.kind === "file" ? "#ij-patch-file" : "#ij-patch-base");
      if (input) input.value = msg.path;
      break;
    }
    case "show-console-tab":
      // VcsConsoleTabService.showConsoleTabAndScrollToTheEnd
      state.consoleTabOpen = true;
      state.activeTab = "console";
      vscode.postMessage({ type: "fetch-console-log" });
      render();
      break;
    case "operation-state":
      state.operationState = msg.state;
      if (msg.state.type === "none") {
        clearConflictPresentation();
      } else {
        vscode.postMessage({ type: "fetch-conflict-files" });
      }
      renderOperationBanner();
      break;
    case "stash-list-loaded":
      state.stashes = msg.entries;
      renderStashSection();
      break;
    case "compare-commits-loaded":
      showCompareResult(msg.hash1, msg.hash2, msg.files);
      break;
    case "compare-branch-commits-loaded": {
      const previous = state.compare;
      const pane = (id: "top" | "bottom", path: string | undefined, truncated: boolean | undefined): ComparePaneState => {
        const kept = previous?.panes[id] ?? newComparePane();
        // The paths the host loaded these lists with.
        return { ...kept, path: path ?? kept.path, truncated: truncated === true };
      };
      state.compare = {
        branch: msg.branch,
        otherBranch: msg.otherBranch,
        onlyInBranch: msg.onlyInBranch,
        onlyInOther: msg.onlyInOther,
        activePane: previous?.activePane ?? "top",
        currentBranch: msg.currentBranch,
        roots: msg.roots,
        panes: { top: pane("top", msg.topPath, msg.truncatedBranch), bottom: pane("bottom", msg.bottomPath, msg.truncatedOther) },
      };
      // Only CompareBranchesPanel (an editor tab) receives compare results.
      render();
      break;
    }
    case "compare-pane-commits-failed":
      // Only the pane's latest request: an older failure must not undo the
      // state of a newer request. The pane keeps its shown path, which the
      // same filter can be retried against.
      {
        const pane: "top" | "bottom" = msg.pane === "top" ? "top" : "bottom";
        if (!state.compare || msg.requestId !== comparePathRequests[pane]) break;
        state.compare.panes[pane].requestedPath = undefined;
        rerenderComparePane(pane);
      }
      break;
    case "compare-pane-commits-loaded":
      if (!state.compare) break;
      if (msg.pane === "top") state.compare.onlyInBranch = msg.commits;
      else state.compare.onlyInOther = msg.commits;
      state.compare.panes[msg.pane === "bottom" ? "bottom" : "top"].path = msg.path;
      state.compare.panes[msg.pane === "bottom" ? "bottom" : "top"].truncated = msg.truncated === true;
      rerenderComparePane(msg.pane);
      break;
    case "conflict-files-loaded":
      // A conflict fetch can finish after the operation itself has ended. Do
      // not let that stale response resurrect the conflict detail panel.
      if (state.operationState.type === "none" || msg.files.length === 0) {
        clearConflictPresentation();
        renderOperationBanner();
        break;
      }
      // The banner's "Resolve Conflicts…" needs them; IntelliJ's Log shows no conflict file list.
      state.conflictFiles = msg.files;
      renderOperationBanner();
      break;
    case "console-output": {
      state.consoleEntries = msg.entries;
      // VcsConsoleTabService.addMessage creates the Console tab (not selected) for a new line.
      const newest = msg.entries.reduce((max: number, entry: ConsoleEntry) => Math.max(max, entry.id), 0);
      const reopen = newest > state.consoleSeenId && !state.consoleTabOpen;
      state.consoleSeenId = Math.max(state.consoleSeenId, newest);
      if (reopen) {
        state.consoleTabOpen = true;
        render();
      } else if (state.activeTab === "console") renderConsoleTab();
      break;
    }
    case "reword-dialog":
      showRewordDialog(msg.hash, msg.message, msg.author);
      break;
    case "squash-commits-dialog":
      showRewordDialog(msg.hashes[0], msg.message, "", msg.hashes);
      break;
    case "interactive-rebase-loaded":
      state.rebaseEntries = msg.entries;
      state.rebaseOnto = msg.onto ?? "";
      state.rebaseUpdateRefs = msg.updateRefs === true;
      showInteractiveRebaseDialog();
      break;
    case "extract-changes-dialog":
      showExtractChangesDialog(msg.hash, msg.shortHash, msg.author, msg.message, msg.filePaths);
      break;
    case "drop-confirm-dialog":
      showDropConfirmDialog(msg.count, msg.branch);
      break;
    case "autosquash-commit-dialog":
      showAutosquashCommitDialog(msg.hash, msg.message, msg.changes, msg.canRebase, msg.repositoryName, msg);
      break;
    case "autosquash-diff":
      autosquashDiffLoaded?.(msg);
      break;
    case "autosquash-changes":
      autosquashChangesLoaded?.(msg.changes);
      break;
    case "rebase-commit-changes-loaded":
      rebaseCommitChangesLoaded?.(msg.hash, msg.commit, msg.files);
      break;
    case "interactive-rebase-done":
      if (!msg.success) {
        showError(msg.error || "Interactive rebase failed");
      }
      break;
    case "project-push-preview-loaded":
      showProjectPushDialog(msg.repositories, msg.protectedBranches, msg.prePushHook === true);
      break;
    case "push-preview-loaded":
      state.pushPreview = {
        remote: msg.remote,
        branch: msg.branch,
        remoteBranch: msg.remoteBranch,
        upstream: msg.upstream,
        commits: msg.commits,
        upToHash: msg.upToHash,
        protectedBranches: msg.protectedBranches,
        noRemote: msg.noRemote,
        emptyRepository: msg.emptyRepository,
        detached: msg.detached,
        prePushHook: msg.prePushHook,
      };
      showPushDialog();
      break;
    case "remotes-loaded":
      state.remotes = msg.remotes;
      if (state.remotesDialogOpen) {
        showRemotesDialog();
      }
      if (branchesPane.pendingEditRemote) openEditRemoteDialog(branchesPane.pendingEditRemote);
      break;
    case "log-tab-actions":
      if (tabActionsAnchor) showLogTabActions(tabActionsAnchor, msg.historyFile);
      tabActionsAnchor = null;
      break;
    case "gpg-config-loaded":
      showGpgConfigInfo(msg.signCommits, msg.signingKey, msg.keys, msg.keysError);
      break;
    case "submodules-loaded":
      if (msg.showDialog || document.getElementById("submodules-dialog")) {
        showSubmodulesInfo(msg.submodules);
      }
      break;
    case "worktrees-loaded":
      state.worktreesList = msg.worktrees;
      // Git.Show.WorkingTrees (workingTreesTabOpenedByUser): opens and selects the tab.
      if (msg.showDialog) {
        state.worktreesTabOpen = true;
        state.worktreesTabClosed = false;
        state.activeTab = "worktrees";
        render();
      } else if (state.activeTab === "worktrees") {
        renderWorktreesTab();
      }
      break;
    case "saved-filters-loaded":
      renderSavedFilters(msg.filters);
      break;
    case "log-menu-action":
      runLogMenuAction(msg.action);
      break;
    case "log-date-format":
      if (logDateFormat !== msg.format) {
        logDateFormat = msg.format;
        renderVisible();
        renderCommitDetail();
      }
      break;
  }
});

/**
 * IntelliJ's dialogs are DialogWrapper windows at their preferred size, never squeezed by the
 * tool window. A dialog that does not fit the Log panel maximizes the panel while dialogs are
 * open (only when that makes the webview taller) and the panel size comes back afterwards.
 */
let dialogSpace: { before: number; grown: boolean } | null = null;
function dialogNeededHeight(): number {
  let needed = 0;
  document.querySelectorAll<HTMLElement>(".modal-overlay").forEach((overlay) => {
    const dialog = overlay.querySelector<HTMLElement>(".modal-dialog");
    if (!dialog) return;
    let clipped = 0;
    [dialog, ...Array.from(dialog.querySelectorAll<HTMLElement>(".modal-body"))].forEach((element) => {
      clipped += Math.max(0, element.scrollHeight - element.clientHeight);
    });
    needed = Math.max(needed, dialog.offsetHeight + clipped + 24, overlay.scrollHeight);
  });
  return needed;
}
function checkDialogSpace(): void {
  if (!document.querySelector(".modal-overlay")) {
    if (dialogSpace) {
      vscode.postMessage({ type: "dialog-space", request: false, restore: dialogSpace.grown && window.innerHeight > dialogSpace.before });
      dialogSpace = null;
    }
    return;
  }
  if (dialogSpace || dialogNeededHeight() <= window.innerHeight + 1) return;
  const space = { before: window.innerHeight, grown: true };
  dialogSpace = space;
  vscode.postMessage({ type: "dialog-space", request: true });
  setTimeout(() => {
    // Not in the panel (or the panel was already maximized): undo the toggle at once.
    if (dialogSpace === space && window.innerHeight <= space.before) {
      space.grown = false;
      vscode.postMessage({ type: "dialog-space", request: false, restore: true });
    }
  }, 1500);
}

function setupGlobalUiBehavior(): void {
  const returnFocus = new WeakMap<HTMLElement, HTMLElement>();
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of Array.from(record.addedNodes)) {
        if (!(node instanceof HTMLElement)) continue;
        const overlays = node.matches(".modal-overlay")
          ? [node]
          : Array.from(node.querySelectorAll<HTMLElement>(".modal-overlay"));
        for (const overlay of overlays) {
          const previouslyFocused = document.activeElement;
          if (previouslyFocused instanceof HTMLElement) {
            returnFocus.set(overlay, previouslyFocused);
          }
          const dialog = overlay.querySelector<HTMLElement>(".modal-dialog");
          if (!dialog) continue;
          dialog.setAttribute("role", "dialog");
          dialog.setAttribute("aria-modal", "true");
          dialog.setAttribute("tabindex", "-1");
          const title = dialog.querySelector<HTMLElement>(".modal-header > span");
          if (title && !title.id) {
            title.id = `dialog-title-${Math.random().toString(36).slice(2)}`;
            dialog.setAttribute("aria-labelledby", title.id);
          }
          dialog
            .querySelectorAll<HTMLButtonElement>(
              ".modal-close, button[id^='btn-close']",
            )
            .forEach((button) => {
              if (!button.getAttribute("aria-label")) {
                button.setAttribute("aria-label", "Close dialog");
              }
              if (!button.title) button.title = "Close";
            });
          queueMicrotask(() => {
            const preferred = dialog.querySelector<HTMLElement>(
              "input:not([disabled]), select:not([disabled]), button.btn-primary:not([disabled]), button:not([disabled])",
            );
            (preferred || dialog).focus();
          });
        }
      }
      for (const node of Array.from(record.removedNodes)) {
        if (!(node instanceof HTMLElement)) continue;
        const overlays = node.matches(".modal-overlay")
          ? [node]
          : Array.from(node.querySelectorAll<HTMLElement>(".modal-overlay"));
        for (const overlay of overlays) {
          const target = returnFocus.get(overlay);
          if (target?.isConnected) queueMicrotask(() => target.focus());
        }
      }
      if ([...record.addedNodes, ...record.removedNodes].some((node) => node instanceof HTMLElement && (node.matches(".modal-overlay") || node.querySelector(".modal-overlay")))) {
        requestAnimationFrame(checkDialogSpace);
        setTimeout(checkDialogSpace, 400);
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });

  // CheckinProject (⌘K / Ctrl+K) from the Git tool window. Handled here, not forwarded,
  // so the workbench's ⌘K chords stay available everywhere else.
  document.addEventListener("keydown", (event) => {
    if (event.key.toLowerCase() !== "k" || event.altKey || event.shiftKey) return;
    if (!(IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return;
    if ((event.target as HTMLElement | null)?.closest?.("input, textarea, [contenteditable='true'], .modal-overlay")) return;
    event.preventDefault();
    event.stopPropagation();
    vscode.postMessage({ type: "checkin-project" });
  });

  document.addEventListener("keydown", (event) => {
    const overlays = Array.from(
      document.querySelectorAll<HTMLElement>(".modal-overlay"),
    );
    const overlay = overlays[overlays.length - 1];
    if (!overlay) {
      if (event.key === "Escape") {
        const savedFilters = document.getElementById("saved-filters-list");
        if (savedFilters?.style.display === "block") {
          savedFilters.style.display = "none";
          event.preventDefault();
        }
      }
      return;
    }

    if (event.key === "Escape") {
      const closeButton = overlay.querySelector<HTMLElement>(
        ".modal-close, [id^='btn-cancel'], [id^='btn-close']",
      );
      if (closeButton) closeButton.click();
      else overlay.remove();
      if (overlay.id === "remote-dialog") state.remotesDialogOpen = false;
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    if (event.key !== "Tab") return;
    const focusable = Array.from(
      overlay.querySelectorAll<HTMLElement>(
        "button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])",
      ),
    ).filter((element) => element.offsetParent !== null);
    if (focusable.length === 0) {
      event.preventDefault();
      return;
    }
    const current = focusable.indexOf(document.activeElement as HTMLElement);
    if (event.shiftKey && current <= 0) {
      focusable[focusable.length - 1].focus();
      event.preventDefault();
    } else if (!event.shiftKey && current === focusable.length - 1) {
      focusable[0].focus();
      event.preventDefault();
    }
  });

  document.addEventListener("click", (event) => {
    const overlay = event.target as HTMLElement | null;
    if (!overlay?.classList.contains("modal-overlay")) return;
    overlay
      .querySelector<HTMLElement>(".modal-close, [id^='btn-cancel'], [id^='btn-close']")
      ?.click();
  });
}

// Lane palette of the Compare Branches panes (single-lane commit lists).
const GRAPH_COLORS = [
  "var(--ig-lane-1)",
  "var(--ig-lane-2)",
  "var(--ig-lane-3)",
  "var(--ig-lane-4)",
  "var(--ig-lane-5)",
  "var(--ig-lane-6)",
];

// ── Render ──
function render(): void {
  // If the user has a modal open (push dialog, danger confirm, rebase editor,
  // remotes/GPG/submodule/worktree manager, etc.) a background data push must
  // not blow away the dialog DOM. Do a partial refresh of the surfaces that
  // matter and bail out before innerHTML rewrites the whole shell.
  const hasOpenModal = document.querySelector(".modal-overlay") !== null;
  if (hasOpenModal && !_isComparePanel) {
    renderBranchTree();
    renderVisible();
    renderCommitDetail();
    return;
  }
  // Clean up any leftover context menus from previous renders
  if (document.querySelector(".context-menu")) removeContextMenu();
  const root = document.getElementById("root")!;

  // Compare-panel mode: editor-area webview, no Refs / Log / status bar.
  if (_isComparePanel) {
    renderCompareOnly(root);
    return;
  }
  // Branch diff tab (BranchDiffPanel): only the changed files.
  if (_branchDiffInit) {
    renderBranchDiffOnly(root);
    return;
  }

  // ChangesViewContentManager: "Console" is a closable content next to "Log".
  if (state.activeTab === "console" && state.consoleTabOpen) {
    root.innerHTML = `
      <div class="toolwindow-shell">
        ${renderToolWindowTabs()}
        <div class="console-panel" id="console-panel"></div>
      </div>
    `;
    setupToolWindowTabs();
    renderConsoleTab();
    return;
  }
  if (state.activeTab === "console") state.activeTab = "log";
  if (state.activeTab === "worktrees" && state.worktreesTabOpen) {
    root.innerHTML = `
      <div class="toolwindow-shell">
        ${renderToolWindowTabs()}
        <div class="worktrees-panel" id="worktrees-panel"></div>
      </div>
    `;
    setupToolWindowTabs();
    renderWorktreesTab();
    return;
  }
  if (state.activeTab === "worktrees") state.activeTab = "log";

  root.innerHTML = `
    <div class="toolwindow-shell">
      ${renderToolWindowTabs()}
      <div class="git-log-container main-log-layout ${state.refsVisible && !state.fileHistoryMode ? "" : "refs-hidden"} ${state.fileHistoryMode ? "file-history-layout" : ""}">
        ${renderBranchesPane()}
        <div class="resize-handle" id="resize-left" role="separator" tabindex="0" aria-orientation="vertical" aria-label="Resize refs panel" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(getRefsSplitProportion() * 100)}"></div>
        <main class="log-main">
          <!-- MainFrame: toolbar + table on the left, changes browser over the
               commit details on the right (OnePixelSplitter, proportion 0.7). -->
          <div class="log-split">
            <div class="log-table-pane" style="flex:${(getChangesSplitProportion() * 100).toFixed(2)} 1 0">
              ${renderFilterToolbar()}
              <div id="operation-banner"></div>
              <div class="log-primary">
                <div class="commit-list-panel">
                  <div class="commit-list" id="commit-list"></div>
                </div>
              </div>
            </div>
            <div class="details-resize-handle" id="resize-details" role="separator" tabindex="0" aria-orientation="vertical" aria-label="Resize changes and commit details" aria-valuemin="20" aria-valuemax="85" aria-valuenow="${Math.round(getChangesSplitProportion() * 100)}"></div>
            <section class="detail-panel main-detail" id="detail-panel" style="flex:${((1 - getChangesSplitProportion()) * 100).toFixed(2)} 1 0">
              <div id="commit-detail" class="commit-detail"></div>
            </section>
          </div>
        </main>
      </div>
    </div>
  `;

  setupToolWindowTabs();
  setupBranchSearch();
  setupBranchesToolbar();
  renderBranchTree();
  renderCommitList();
  if (state.activeTab === "log") setupFilterHandlers();
  setupResizeHandles();
  setupResponsiveLayout();
  renderOperationBanner();
  renderCommitDetail();
  renderLoading();
}

function refreshFileHistoryView(): void {
  if (state.fileHistoryBlockRange && state.fileHistorySourcePath) {
    vscode.postMessage({
      type: "show-block-history",
      filePath: state.fileHistorySourcePath,
      startLine: state.fileHistoryBlockRange.startLine,
      endLine: state.fileHistoryBlockRange.endLine,
      ...inRepository(state.fileHistoryRoot),
    });
    return;
  }

  // The history's repository (several roots): the same path may be a file of another one.
  if (state.fileHistorySourcePath && state.fileHistoryRevision) {
    vscode.postMessage({ type: "show-file-history-up-to", hash: state.fileHistoryRevision, filePath: state.fileHistorySourcePath, ...inRepository(state.fileHistoryRoot) });
    return;
  }

  if (state.fileHistorySourcePath) {
    vscode.postMessage({
      type: "show-file-history",
      filePath: state.fileHistorySourcePath,
      ...(state.fileHistoryBranches ? { branches: state.fileHistoryBranches } : {}),
      ...inRepository(state.fileHistoryRoot),
    });
  }
}

function renderFilterToolbar(): string {
  if (state.fileHistoryMode) return renderFileHistoryToolbar();
  const text = _textFilterDraft ?? state.filter.text ?? "";
  // VcsLogClassicFilterUi: the text field, the filter components and the graph
  // options share one toolbar; what does not fit goes into its ">" popup.
  return `
    <div class="filter-toolbar" role="toolbar" aria-label="Git log toolbar">
      <div class="text-filter-control" title="Filter by Commit Message or Hashes ⌘L">
        <button class="text-filter-history" id="btn-text-filter-history" title="Recent Search" aria-label="Recent Search" aria-haspopup="menu" aria-expanded="false" tabindex="-1"><span class="codicon codicon-search"></span><span class="codicon codicon-triangle-down" aria-hidden="true"></span></button>
        <input type="text" class="text-filter-input" id="text-filter"
          aria-label="Filter commits by text or hash" placeholder="Text or hash" value="${escapeHtml(text)}">
        <button class="text-filter-clear" id="btn-text-filter-clear" title="Clear" aria-label="Clear" tabindex="-1" ${text ? "" : "hidden"}><span class="codicon codicon-close"></span></button>
        <button class="text-option-btn ${state.filter.textRegex ? "active" : ""}"
          id="btn-regex" title="Regex" aria-pressed="${Boolean(state.filter.textRegex)}">.*</button>
        <button class="text-option-btn ${state.filter.textCaseSensitive ? "active" : ""}"
          id="btn-case" title="Match Case" aria-pressed="${Boolean(state.filter.textCaseSensitive)}">Cc</button>
      </div>
      <div class="filter-popup-strip" id="filter-popup-strip">
        ${renderFilterChip("branch", "Branch", getBranchFilterText())}
        ${renderFilterChip("user", "User", getUserFilterText())}
        ${renderFilterChip("date", "Date", getDateFilterText())}
        ${renderFilterChip("paths", "Paths", getPathsFilterText())}
        <button class="icon-btn graph-options-btn" id="btn-graph-options" data-overflow-item="graph" title="Graph Options" aria-haspopup="menu" aria-expanded="false">${INLINE_ICONS.intellisort}${hasNonDefaultGraphOptions() ? '<span class="icon-badge" aria-hidden="true"></span>' : ""}</button>
      </div>
      <button class="icon-btn filter-overflow-btn" id="btn-filter-overflow" title="Show More" aria-label="Show More" aria-haspopup="menu" aria-expanded="false" hidden><span class="codicon codicon-chevron-right"></span></button>
      <div class="filter-actions">
        <button class="icon-btn" id="btn-refresh" title="Refresh"><span class="codicon codicon-refresh"></span></button>
        <button class="icon-btn" id="btn-toolbar-cherry-pick" title="Cherry-Pick" ${canCherryPickSelection() ? "" : "disabled"}>${INLINE_ICONS["cherry-pick"]}</button>
        <button class="icon-btn" id="btn-view-options" title="View Options" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-eye"></span></button>
        <button class="icon-btn" id="btn-go-to-hash" title="Go To Hash/Branch/Tag"><span class="codicon codicon-search"></span></button>
      </div>
      <div id="saved-filters-list" style="display:none;position:absolute;right:0;top:100%;background:var(--vscode-dropdown-background);border:1px solid var(--vscode-dropdown-border);z-index:100;min-width:200px;box-shadow:0 2px 8px rgba(0,0,0,0.3)"></div>
    </div>
  `;
}

/** The file whose history is shown, relative to the repository root. */
function getHistoryRelativePath(): string {
  const source = state.fileHistorySourcePath || state.fileHistoryFilePath;
  const root = repositoryIdentity?.workspaceRoot?.replace(/[\\/]+$/, "");
  const normalized = source.replace(/\\/g, "/");
  if (root && normalized.startsWith(`${root.replace(/\\/g, "/")}/`)) {
    return normalized.slice(root.length + 1);
  }
  return normalized;
}

/** The history file's change in the selected commit (falls back to its first change). */
function getHistoryFileChange(files: FileChange[], hash = state.selectedCommit?.hash): FileChange | undefined {
  // The file's name in that commit, which a later rename changed.
  const historyPath = hash ? findCommitByHash(hash)?.historyPath : undefined;
  const atRevision = historyPath ? files.find((file) => file.path === historyPath || file.oldPath === historyPath) : undefined;
  if (atRevision) return atRevision;
  const path = getHistoryRelativePath();
  return files.find((file) => file.path === path || file.oldPath === path) ??
    files.find((file) => path.endsWith(`/${file.path}`) || file.path.endsWith(`/${path}`));
}

/**
 * FileHistoryFilterUi (Branch filter) + Vcs.FileHistory.Toolbar +
 * Vcs.FileHistory.Toolbar.RightCorner. The tab title names the file.
 */
function renderFileHistoryToolbar(): string {
  const hasCommit = Boolean(state.selectedCommit);
  const branches = state.fileHistoryBranches;
  // The Branch filter component of FileHistoryFilterUi, drawn like the Log's filter chips.
  const selected = (branches?.length ?? 0) > 0;
  const branchChip = branches === null
    ? ""
    : `<div class="filter-chip ${selected ? "active" : ""}" id="btn-history-branch-filter" role="button" tabindex="0" aria-haspopup="menu" aria-expanded="false" title="${selected ? `Branch: ${escapeHtml(branches!.join(", "))}` : "Filter by Branch"}">
      <span class="chip-name">Branch${selected ? ":" : ""}</span>${selected ? `<span class="chip-value">${escapeHtml(displayableFilterText(branches!))}</span>` : ""}
      <span class="chip-action codicon ${selected ? "codicon-close" : "codicon-chevron-down"}" ${selected ? 'id="btn-history-branch-clear" title="Clear" role="button" aria-label="Clear Branch filter"' : 'aria-hidden="true"'}></span>
    </div>`;
  return `
    <div class="filter-toolbar file-history-toolbar" role="toolbar" aria-label="File history toolbar">
      ${branchChip}
      ${branchChip ? '<span class="toolbar-separator" aria-hidden="true"></span>' : ""}
      <button class="icon-btn" id="btn-refresh" title="Refresh"><span class="codicon codicon-refresh"></span></button>
      <button class="icon-btn" id="btn-history-show-diff" title="Show Diff" ${hasCommit ? "" : "disabled"}><span class="codicon codicon-diff"></span></button>
      <button class="icon-btn ${state.fileHistoryAllFiles ? "active" : ""}" id="btn-history-all-affected" title="Show All Affected Files" aria-pressed="${state.fileHistoryAllFiles}" ${hasCommit ? "" : "disabled"}><span class="codicon codicon-list-unordered"></span></button>
      <span class="toolbar-separator" aria-hidden="true"></span>
      <button class="icon-btn" id="btn-history-view-options" title="View Options" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-eye"></span></button>
      <span class="aux-toolbar-spacer"></span>
      <button class="icon-btn" id="btn-history-select-in-log" title="Show in Git Log" ${hasCommit ? "" : "disabled"}><span class="codicon codicon-git-commit"></span></button>
    </div>
  `;
}

function setupFileHistoryToolbarHandlers(): void {
  document.getElementById("btn-history-branch-filter")?.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).closest("#btn-history-branch-clear")) {
      setFileHistoryBranches([]);
      return;
    }
    showBranchFilterPopup(e.currentTarget as HTMLElement, state.fileHistoryBranches ?? [], setFileHistoryBranches);
  });
  document.getElementById("btn-history-show-diff")?.addEventListener("click", () => {
    if (state.selectedCommit) openCommitFirstDiff(state.selectedCommit.hash, state.selectedCommit.root ?? "");
  });
  document.getElementById("btn-history-all-affected")?.addEventListener("click", () => {
    state.fileHistoryAllFiles = !state.fileHistoryAllFiles;
    render();
  });
  document.getElementById("btn-history-view-options")?.addEventListener("click", (e) => {
    showFileHistoryViewOptionsMenu(e.currentTarget as HTMLElement);
  });
  document.getElementById("btn-history-select-in-log")?.addEventListener("click", () => {
    if (state.selectedCommit) showCommitInMainLog(state.selectedCommit.hash, state.selectedCommit.root ?? "");
  });
}

/** FileHistoryFilterUi: the history of the file in other branches (empty = all). */
function setFileHistoryBranches(branches: string[]): void {
  state.fileHistoryBranches = branches;
  refreshFileHistoryView();
  render();
}

/** Vcs.FileHistory.PresentationSettings: Commit Timestamp, Columns, Layout. */
function showFileHistoryViewOptionsMenu(anchor: HTMLElement): void {
  anchor.setAttribute("aria-expanded", "true");
  const rect = anchor.getBoundingClientRect();
  const toggle = (label: string, checked: boolean, apply: () => void): MenuItem => ({
    label,
    checked,
    action: () => {
      apply();
      persistUiState();
      render();
    },
  });
  showContextMenu(rect.left, rect.bottom + 2, [
    { kind: "group", label: "Show" },
    toggle("Commit Timestamp", state.preferCommitDate, () => (state.preferCommitDate = !state.preferCommitDate)),
    { kind: "group", label: "Columns" },
    toggle("Author", state.showAuthorColumn, () => (state.showAuthorColumn = !state.showAuthorColumn)),
    toggle("Hash", state.showHashColumn, () => (state.showHashColumn = !state.showHashColumn)),
    toggle("Date", state.showDateColumn, () => (state.showDateColumn = !state.showDateColumn)),
    { kind: "group", label: "Layout" },
    toggle("Show Details", state.historyDetailsVisible, () => (state.historyDetailsVisible = !state.historyDetailsVisible)),
    toggle("Show Diff Preview", state.historyDiffPreview, () => setDiffPreviewShown(!state.historyDiffPreview)),
  ], { caption: "View Options" });
}

/** Vcs.Log.SelectInLog ("Show in Git Log"): select the commit in the main Log tab; the History tab stays. */
function showCommitInMainLog(hash: string, root?: string): void {
  activateView("log");
  goToCommit(hash, root);
}

/** Vcs.FileHistory.ContextMenu + Dvcs.FileHistory.ContextMenu + Git.FileHistory.ContextMenu. */
function showFileHistoryContextMenu(e: MouseEvent, hash: string, root?: string): void {
  removeContextMenu();
  const commit = findCommitByHash(hash, root);
  if (!commit) return;
  const multiSelected = state.selectedCommits.size > 1 && isRowMultiSelected(commit);
  const selected = multiSelected ? multiSelectedRows().reverse() : [commit];
  const selectedHashes = selected.map((c) => c.hash);
  const filePath = getHistoryRelativePath();
  const fileChange = state.selectedCommit?.hash === hash ? getHistoryFileChange(state.selectedFiles) : undefined;
  const pathAtRevision = commit.historyPath ?? fileChange?.path ?? filePath;
  // Without the file's path in that commit, actions reading or writing the
  // file could pick a missing path (and Get would delete the file).
  const pathKnown = commit.historyPath !== undefined || fileChange !== undefined;
  const hasMerge = selected.some((c) => c.parents.length > 1);
  const items: MenuItem[] = [
    {
      label: "Copy Revision Number",
      icon: "copy",
      kbd: "⌥⇧⌘C",
      action: () => vscode.postMessage({ type: "copy-to-clipboard", text: selectedHashes.slice().reverse().join(" ") }),
    },
    {
      label: "Create Patch…",
      icon: "diff-single",
      action: () =>
        multiSelected
          ? vscode.postMessage({ type: "create-patch-from-commits", hashes: selectedHashes })
          : vscode.postMessage({ type: "create-patch-from-commit", hash }),
    },
    {
      label: "Cherry-Pick",
      icon: "cherry-pick",
      action: () =>
        multiSelected
          ? vscode.postMessage({ type: "cherry-pick-multiple", hashes: selectedHashes })
          : vscode.postMessage({ type: "cherry-pick", hash }),
    },
    { kind: "separator" },
    {
      label: "Get",
      icon: "desktop-download",
      disabled: multiSelected || !pathKnown,
      action: () => vscode.postMessage({ type: "extract-changes-from-commit", hash, filePaths: [pathAtRevision], targetPath: filePath }),
    },
    {
      label: "Show File at Revision",
      disabled: multiSelected || !pathKnown,
      action: () => vscode.postMessage({ type: "open-file-readonly", hash, filePath: pathAtRevision }),
    },
    {
      label: "Compare with Local",
      disabled: multiSelected || !pathKnown,
      action: () => vscode.postMessage({ type: "diff-with-local", hash, filePath: pathAtRevision, localPath: filePath }),
    },
    {
      label: "Show Diff",
      icon: "diff",
      kbd: "⌘D",
      disabled: multiSelected,
      action: () => openCommitFirstDiff(hash, commit.root ?? ""),
    },
    {
      // ShowDiffAction "Show Diff in a New Tab" (Log.FileHistory.KeymapGroup).
      label: "Show Diff in a New Tab",
      icon: "diff",
      disabled: multiSelected || !pathKnown,
      action: () => vscode.postMessage({ type: "open-diff-in-new-tab", hash, filePath: pathAtRevision, leftFilePath: fileChange?.oldPath || pathAtRevision }),
    },
    {
      label: "Show All Affected Files",
      icon: "list-unordered",
      disabled: multiSelected,
      action: () => {
        state.fileHistoryAllFiles = true;
        render();
      },
    },
    {
      // Vcs.Log.AnnotateRevisionAction: annotate the file as of the revision.
      label: "Annotate",
      disabled: multiSelected || !pathKnown || fileChange?.status === "deleted",
      action: () => vscode.postMessage({ type: "annotate-file-at-revision", hash, filePath: pathAtRevision }),
    },
    {
      label: "Show in Git Log",
      disabled: multiSelected,
      action: () => showCommitInMainLog(hash, commit.root ?? ""),
    },
    { kind: "separator" },
    {
      label: selected.length > 1 ? "Revert Commits" : "Revert Commit",
      disabled: hasMerge,
      description: hasMerge ? "Cannot revert a merge commit" : undefined,
      action: () =>
        multiSelected
          ? vscode.postMessage({ type: "revert-commits", hashes: selectedHashes.slice().reverse() })
          : vscode.postMessage({ type: "revert-commit", hash }),
    },
    {
      label: "Fixup…",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "fixup-commit", hash }),
    },
    {
      label: "Squash Into…",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "squash-commit", hash }),
    },
    { kind: "separator" },
    {
      label: "New Tag…",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "new-tag-at-commit", hash }),
    },
    { kind: "separator" },
    {
      label: "Open in Browser",
      icon: "globe",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "open-in-browser", hash }),
    },
  ];
  showContextMenu(e.clientX, e.clientY, items, { caption: `Revision ${commit.shortHash}` });
}

/** New UI icons without a codicon counterpart (fill follows the text color). */
const INLINE_ICONS: Record<string, string> = {
  // platform/vcs-log icons/new/intelliSort.svg
  intellisort: '<svg class="inline-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path fill="currentColor" fill-rule="evenodd" d="M1.146 10.654a.5.5 0 0 1 .708-.708L4 12.093V2.5a.5.5 0 0 1 1 0v9.593l2.146-2.147a.5.5 0 1 1 .708.708l-3 3-.354.353-.354-.353-3-3ZM11 2.5a.5.5 0 0 1 1 0v1l-.004.062a2 2 0 0 1 0 3.876L12 7.5v1l-.004.062a2 2 0 0 1 0 3.876L12 12.5v1a.5.5 0 0 1-1 0v-1l.004-.062a2 2 0 0 1 0-3.876L11 8.5v-1l.004-.062a2 2 0 0 1 0-3.876L11 3.5v-1Zm.5 4a1 1 0 1 0 0-2 1 1 0 0 0 0 2Zm1 4a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z"/></svg>',
  // platform/dvcs-impl icons/new/cherryPick.svg
  "cherry-pick": '<svg class="inline-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path fill="currentColor" fill-rule="evenodd" d="M6.5 11a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm-2 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm9-3a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm-2 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z"/><path fill="currentColor" fill-rule="evenodd" d="M11.854 1.146a.5.5 0 0 0-.394-.144C8.893 1.216 7.107 2.514 5.93 4.031 4.762 5.537 4.183 7.27 4.006 8.424a.5.5 0 0 0 .988.152c.156-1.012.677-2.58 1.726-3.932.714-.92 1.666-1.736 2.916-2.217l1.197-.554-.682.613c-.514.972-.665 1.996-.613 2.942.076 1.38.584 2.61 1.038 3.337a.5.5 0 0 0 .848-.53c-.379-.607-.822-1.676-.887-2.863-.065-1.171.237-2.439 1.317-3.519a.5.5 0 0 0 0-.707Z"/></svg>',
};

type LogFilterKind = "branch" | "user" | "date" | "paths";

/** FilterComponent (new UI): "Branch ▾" when empty, "Branch: main ×" when set. */
function renderFilterChip(kind: LogFilterKind, label: string, value: string): string {
  const selected = value !== "";
  return `<div class="filter-chip ${selected ? "active" : ""}" id="filter-${kind}" data-filter="${kind}" data-overflow-item="${kind}" role="button" tabindex="0"
      aria-haspopup="menu" aria-expanded="false" title="${escapeHtml(selected ? `${label}: ${getFilterTooltipText(kind)}` : `Filter by ${label === "Paths" ? "Paths" : label}`)}">
      <span class="chip-name">${label}${selected ? ":" : ""}</span>${selected ? `<span class="chip-value">${escapeHtml(value)}</span>` : ""}
      <span class="chip-action codicon ${selected ? "codicon-close" : "codicon-chevron-down"}" ${selected ? `data-clear-filter="${kind}" title="Clear" role="button" aria-label="Clear ${label} filter"` : 'aria-hidden="true"'}></span>
    </div>`;
}

/** StringUtil.shortenTextWithEllipsis(text, maxLength, suffixLength, useEllipsisSymbol = true) */
function shortenTextWithEllipsis(text: string, maxLength: number, suffixLength = 0): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength - suffixLength - 1)}…${suffixLength > 0 ? text.slice(-suffixLength) : ""}`;
}

/** MultipleValueFilterPopupComponent.displayableText (MAX_FILTER_VALUE_LENGTH = 20) */
function displayableFilterText(values: string[]): string {
  return shortenTextWithEllipsis(values.length === 1 ? values[0] : values.join("|"), 20);
}

function getBranchFilterText(): string {
  const values = state.filter.branch ?? [];
  return values.length ? displayableFilterText(values) : "";
}

function getUserFilterText(): string {
  const values = state.filter.author ?? [];
  return values.length ? displayableFilterText(values) : "";
}

/** StructureFilterPopupComponent.getTextFromFilePaths: the first path (shortened to 30) + the count of the others. */
function getPathsFilterText(): string {
  const paths = [...(state.filter.paths ?? [])].sort((a, b) => a.localeCompare(b));
  // getTextFromRoots: the visible roots by name ("No roots" when none is).
  if (paths.length === 0 && state.filter.roots && state.logRoots.length > 1) {
    const names = state.logRoots.filter((root) => state.filter.roots!.includes(root.path)).map((root) => root.name).sort();
    if (names.length === 0) return "No roots";
    return names.length === 1 ? names[0] : `${names[0]} + ${names.length - 1}`;
  }
  if (paths.length === 0) return "";
  // StringUtil.shortenPathWithEllipsis keeps 70% of the length at the end.
  const first = shortenTextWithEllipsis(paths[0], 30, Math.floor(30 * 0.7));
  return paths.length === 1 ? first : `${first} + ${paths.length - 1}`;
}

/** The full value of a set filter (the components' tooltips). */
function getFilterTooltipText(kind: LogFilterKind): string {
  if (kind === "branch") return (state.filter.branch ?? []).join(", ");
  if (kind === "user") return (state.filter.author ?? []).join(", ");
  if (kind === "paths" && !state.filter.paths?.length && state.filter.roots) {
    // vcs.log.filter.tooltip.no.roots.selected / vcs.log.filter.tooltip.roots
    const names = state.logRoots.filter((root) => state.filter.roots!.includes(root.path)).map((root) => root.name);
    return names.length === 0 ? "No Roots Selected" : `Roots: ${names.join(", ")}`;
  }
  if (kind === "paths") return (state.filter.paths ?? []).join(", ");
  return getDateFilterText();
}

/** DateFilterPopupComponent.getText */
function getDateFilterText(): string {
  const after = state.filter.dateFrom ? new Date(state.filter.dateFrom) : undefined;
  const before = state.filter.dateTo ? new Date(state.filter.dateTo) : undefined;
  const format = (date: Date) => formatShortDate(date.getTime() / 1000);
  if (after && before) return `${format(after)}-${format(before)}`;
  if (after) return `Since ${format(after)}`;
  if (before) return `Until ${format(before)}`;
  return "";
}

/**
 * ActionToolbar overflow: the filter components that do not fit are hidden
 * from the end and offered by the ">" button.
 */
function layoutFilterStrip(): void {
  const strip = document.getElementById("filter-popup-strip");
  const more = document.getElementById("btn-filter-overflow");
  if (!strip || !more) return;
  const items = Array.from(strip.querySelectorAll<HTMLElement>("[data-overflow-item]"));
  items.forEach((item) => (item.hidden = false));
  more.hidden = true;
  if (strip.scrollWidth <= strip.clientWidth + 1) return;
  more.hidden = false;
  for (let i = items.length - 1; i >= 0 && strip.scrollWidth > strip.clientWidth + 1; i--) {
    items[i].hidden = true;
  }
}

function showFilterOverflowMenu(anchor: HTMLElement): void {
  anchor.setAttribute("aria-expanded", "true");
  const rect = anchor.getBoundingClientRect();
  const labels: Record<LogFilterKind, string> = { branch: "Branch", user: "User", date: "Date", paths: "Paths" };
  const values: Record<LogFilterKind, () => string> = {
    branch: getBranchFilterText, user: getUserFilterText, date: getDateFilterText, paths: getPathsFilterText,
  };
  const items: MenuItem[] = Array.from(document.querySelectorAll<HTMLElement>("#filter-popup-strip [data-overflow-item]"))
    .filter((item) => item.hidden)
    .flatMap((item): MenuItem[] => {
      const kind = item.dataset.overflowItem!;
      if (kind === "graph") return [{ label: "Graph Options", icon: "intellisort", submenuArrow: true, action: () => showGraphOptionsMenu(anchor) }];
      const filterKind = kind as LogFilterKind;
      const value = values[filterKind]();
      return [
        {
          label: value ? `${labels[filterKind]}: ${value}` : labels[filterKind],
          submenuArrow: true,
          action: () => showLogFilterPopup(filterKind, anchor),
        },
        // The component's × (FilterComponent clear button).
        ...(value ? [{ label: `Clear ${labels[filterKind]} filter`, icon: "close", action: () => clearLogFilter(filterKind) } as MenuItem] : []),
      ];
    });
  showContextMenu(rect.left, rect.bottom + 2, items, { caption: "Show More" });
}

function hasNonDefaultGraphOptions(): boolean {
  return state.filter.sortOrder === "topo" || Boolean(state.filter.firstParent) || Boolean(state.filter.noMerges);
}

/** Lays out the loaded commits; the table shows the rows that are not collapsed. */
function layoutCommitGraph(): void {
  state.commits = GraphBuilder.buildGraph(state.allCommits, {
    showLongEdges: state.showLongEdges,
    collapsed: state.collapsedGraph ?? undefined,
  });
}

/** CollapsedActionManager.LINEAR_EXPAND_CASE: a click on a dotted edge expands its fragment. */
function expandGraphFragment(fragment: string): void {
  if (!state.collapsedGraph) return;
  state.collapsedGraph = expandCollapsedFragment(state.collapsedGraph, fragment);
  if (state.collapsedGraph.dotted.size === 0) state.collapsedGraph = null;
  layoutCommitGraph();
  syncSelectionWithCommitList();
  recomputeInCurrentBranch();
  renderCommitList();
  renderCommitDetail();
}

/** Vcs.Log.CollapseAll / Vcs.Log.ExpandAll (CollapsedActionManager COLLAPSE_ALL / EXPAND_ALL). */
function setLinearBranchesCollapsed(collapsed: boolean): void {
  state.collapsedGraph = collapsed ? collapseLinearBranches(state.allCommits) : null;
  layoutCommitGraph();
  syncSelectionWithCommitList();
  recomputeInCurrentBranch();
  renderCommitList();
  renderCommitDetail();
}

function canCherryPickSelection(): boolean {
  const hashes = state.selectedCommits.size > 1
    ? multiSelectedRows().map((commit) => commit.hash)
    : state.selectedCommit ? [state.selectedCommit.hash] : [];
  return hashes.length > 0 && hashes.every((hash) => !state.inCurrentBranchHashes.has(hash));
}

function hasActiveLogFilter(): boolean {
  return Boolean(
    state.filter.branch?.length ||
      state.filter.author?.length ||
      state.filter.text ||
      state.filter.dateFrom ||
      state.filter.dateTo ||
      state.filter.paths?.length,
  );
}

/** Old saved filters stored single strings; the log filter now holds lists. */
function normalizeLogFilter(filter: LogFilter): LogFilter {
  const list = (value: unknown) =>
    Array.isArray(value) ? value.filter((item) => typeof item === "string" && item) as string[]
      : typeof value === "string" && value ? [value] : undefined;
  const branch = list(filter.branch);
  const author = list(filter.author);
  const paths = list(filter.paths);
  return {
    ...filter,
    branch: branch?.length ? branch : undefined,
    author: author?.length ? author : undefined,
    paths: paths?.length ? paths : undefined,
    // An empty list is a filter too: "No roots".
    roots: Array.isArray(filter.roots) ? filter.roots : undefined,
  };
}

function applyLogFilter(change: Partial<LogFilter>): void {
  state.filter = normalizeLogFilter({ ...state.filter, ...change });
  vscode.postMessage({ type: "fetch-log", filter: state.filter });
  render();
}

function rememberRecentFilter(kind: "branch" | "user" | "paths", values: string[]): void {
  if (values.length === 0) return;
  const key = values.join("\n");
  const recent = (state.recentFilters[kind] ?? []).filter((item) => item.join("\n") !== key);
  state.recentFilters = { ...state.recentFilters, [kind]: [values, ...recent].slice(0, 5) };
  persistUiState();
}

/** MultipleValueFilterPopupComponent "Select…": several values, one per line or comma separated. */
async function selectFilterValues(title: string, current: string[], placeholder: string): Promise<string[] | undefined> {
  const values = await showInputDialog({
    title,
    primaryLabel: "OK",
    fields: [{ key: "values", label: "Values separated with commas or new lines", value: current.join(", "), placeholder }],
  });
  if (!values) return undefined;
  return values.values.split(/[\n,]/).map((value) => value.trim()).filter(Boolean);
}

/**
 * BranchPopupBuilder.createActions: Select…, Recent ▸, Favorites, the favorite
 * refs (HEAD is always one, GitRefManager.isFavorite) with a star, then
 * GitRefManager.groupForBranchFilter: "Local ▸" and one "<remote>/... ▸" per remote.
 */
function showBranchFilterPopup(
  anchor: HTMLElement,
  current: string[] = state.filter.branch ?? [],
  apply: (values: string[]) => void = (values) => applyLogFilter({ branch: values }),
): void {
  const setBranches = (values: string[]) => {
    rememberRecentFilter("branch", values);
    apply(values);
  };
  const value = (name: string, icon?: string): MenuItem => ({
    label: name,
    icon,
    checked: current.length === 1 && current[0] === name ? true : undefined,
    action: () => setBranches([name]),
  });
  const natural = new Intl.Collator(undefined, { numeric: true });
  const locals = state.branches.filter((branch) => !branch.remote).map((branch) => branch.name).sort(natural.compare);
  const remoteGroups = new Map<string, string[]>();
  for (const branch of state.branches.filter((candidate) => candidate.remote)) {
    const remote = branch.name.split("/")[0];
    remoteGroups.set(remote, [...(remoteGroups.get(remote) ?? []), branch.name]);
  }
  const branchNames = new Set(state.branches.map((branch) => branch.name));
  // Groups.favoriteGroups is a TreeMap: names in String order.
  const favorites = ["HEAD", ...branchesPane.favorites.local, ...branchesPane.favorites.remote]
    .filter((name, index, all) => all.indexOf(name) === index && (name === "HEAD" || branchNames.has(name)))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const recent = state.recentFilters.branch ?? [];
  const items: MenuItem[] = [
    {
      label: "Select…",
      action: async () => {
        const values = await selectFilterValues("Filter by Branch", current, "main, origin/main");
        if (values) setBranches(values);
      },
    },
    ...(recent.length > 0
      ? [{ kind: "submenu", label: "Recent", items: recent.map((values): MenuItem => ({ label: values.join(", "), action: () => setBranches(values) })) } as MenuItem]
      : []),
    ...(favorites.length > 1 ? [{ label: "Favorites", action: () => setBranches(favorites) } as MenuItem] : []),
    ...favorites.map((name) => value(name, "favorite-star")),
    { kind: "separator" },
    ...(locals.length > 0 ? [{ kind: "submenu", label: "Local", items: locals.map((name) => value(name)) } as MenuItem] : []),
    ...[...remoteGroups.keys()].sort().map((remote): MenuItem => ({
      kind: "submenu",
      label: `${remote}/...`,
      items: remoteGroups.get(remote)!.sort(natural.compare).map((name) => value(name)),
    })),
  ];
  showFilterPopup(anchor, items, "branch");
}

/** UserFilterPopupComponent: Select…, "me", then the recently used values. */
function showUserFilterPopup(anchor: HTMLElement): void {
  const current = state.filter.author ?? [];
  const setUsers = (values: string[]) => {
    rememberRecentFilter("user", values);
    applyLogFilter({ author: values });
  };
  const recent = state.recentFilters.user ?? [];
  const items: MenuItem[] = [
    {
      label: "Select…",
      action: async () => {
        const values = await selectFilterValues("Filter by User", current, "me, Alice");
        if (values) setUsers(values);
      },
    },
    ...(state.currentUser ? [{ label: "me", checked: current.length === 1 && current[0] === "me" ? true : undefined, action: () => setUsers(["me"]) } as MenuItem] : []),
    ...(recent.length > 0 ? [{ kind: "group", label: "Recent" } as MenuItem] : []),
    ...recent.map((values): MenuItem => ({ label: values.join(", "), action: () => setUsers(values) })),
  ];
  showFilterPopup(anchor, items, "user");
}

function showDateFilterPopup(anchor: HTMLElement): void {
  const since = (days: number) => {
    const date = new Date();
    date.setDate(date.getDate() - days);
    applyLogFilter({ dateFrom: date.toISOString(), dateTo: undefined });
  };
  showFilterPopup(anchor, [
    { label: "Select…", action: () => showDateRangeDialog() },
    { label: "Last 24 hours", action: () => since(1) },
    { label: "Last 7 days", action: () => since(7) },
  ], "date");
}

/** DateFilterPopupComponent.SelectAction: "Select Period" with After/Before dates. */
function showDateRangeDialog(): void {
  const toInput = (iso?: string) => {
    if (!iso) return "";
    const date = new Date(iso);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  };
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal-dialog" style="width:360px;max-width:calc(100vw - 24px)">
      <div class="modal-header"><span>Select Period</span><button class="modal-close" id="btn-close-date-range">×</button></div>
      <div class="modal-body"><div class="dialog-cols">
        <div class="dialog-col"><label class="dialog-label" for="date-range-after">After</label><input type="date" class="dialog-input" id="date-range-after" value="${toInput(state.filter.dateFrom)}"></div>
        <div class="dialog-col"><label class="dialog-label" for="date-range-before">Before</label><input type="date" class="dialog-input" id="date-range-before" value="${toInput(state.filter.dateTo)}"></div>
      </div></div>
      <div class="modal-footer"><button class="btn" id="btn-cancel-date-range">Cancel</button><button class="btn btn-primary" id="btn-apply-date-range">OK</button></div>
    </div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.querySelector("#btn-close-date-range")?.addEventListener("click", close);
  overlay.querySelector("#btn-cancel-date-range")?.addEventListener("click", close);
  overlay.querySelector("#btn-apply-date-range")?.addEventListener("click", () => {
    const after = (overlay.querySelector("#date-range-after") as HTMLInputElement).value;
    const before = (overlay.querySelector("#date-range-before") as HTMLInputElement).value;
    const toIso = (value: string, endOfDay: boolean) => {
      if (!value) return undefined;
      const [year, month, day] = value.split("-").map(Number);
      return new Date(year, month - 1, day, endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0).toISOString();
    };
    close();
    applyLogFilter({ dateFrom: toIso(after, false), dateTo: toIso(before, true) });
  });
}

function showPathsFilterPopup(anchor: HTMLElement): void {
  const current = state.filter.paths ?? [];
  const setPaths = (values: string[]) => {
    rememberRecentFilter("paths", values);
    applyLogFilter({ paths: values });
  };
  const recent = state.recentFilters.paths ?? [];
  // StructureFilterPopupComponent.createActionGroup: with several roots, a "Roots" group of
  // SelectVisibleRootAction check boxes in each root's color (⌘/Ctrl+click shows only that root).
  const rootItems: MenuItem[] = state.logRoots.length > 1
    ? [
        { kind: "group", label: "Roots" },
        ...[...state.logRoots].sort((a, b) => a.name.localeCompare(b.name)).map((root): MenuItem => {
          const enabled = !(state.filter.paths?.length);
          const visible = enabled && (!state.filter.roots || state.filter.roots.includes(root.path));
          return {
            label: root.name,
            icon: `root-check:${root.color % 14}:${visible ? 1 : 0}`,
            action: () => {
              const all = state.logRoots.map((candidate) => candidate.path);
              const event = window.event as MouseEvent | undefined;
              const only = !enabled || !!(event && (event.metaKey || event.ctrlKey));
              const current = state.filter.roots ?? all;
              const roots = only ? [root.path]
                : visible ? current.filter((path) => path !== root.path) : [...current, root.path];
              const allVisible = all.every((path) => roots.includes(path));
              applyLogFilter({ roots: allVisible ? undefined : roots, ...(only ? { paths: undefined } : {}) });
            },
          };
        }),
      ]
    : [];
  // StructureFilterPopupComponent.createActionGroup: Select…, then Select in Tree….
  showFilterPopup(anchor, [
    {
      label: "Select…",
      action: async () => {
        const values = await selectFilterValues("Filter by Paths", current, "src/feature, README.md");
        if (values) setPaths(values);
      },
    },
    { label: "Select in Tree…", action: () => vscode.postMessage({ type: "pick-log-filter-paths" }) },
    // Up to 15 roots come before the recent paths, more after them.
    ...(state.logRoots.length <= 15 ? rootItems : []),
    ...(recent.length > 0 ? [{ kind: "group", label: "Recent" } as MenuItem] : []),
    ...recent.map((values): MenuItem => ({ label: values.join(", "), action: () => setPaths(values) })),
    ...(state.logRoots.length > 15 ? rootItems : []),
  ], "paths");
}

function showFilterPopup(anchor: HTMLElement, items: MenuItem[], kind: LogFilterKind): void {
  anchor.setAttribute("aria-expanded", "true");
  const rect = anchor.getBoundingClientRect();
  showContextMenu(rect.left, rect.bottom + 2, items, { caption: `Filter by ${kind}` });
}

function clearLogFilter(kind: LogFilterKind): void {
  if (kind === "branch") applyLogFilter({ branch: undefined });
  else if (kind === "user") applyLogFilter({ author: undefined });
  else if (kind === "date") applyLogFilter({ dateFrom: undefined, dateTo: undefined });
  else applyLogFilter({ paths: undefined, roots: undefined });
}

function showLogFilterPopup(kind: LogFilterKind, anchor: HTMLElement): void {
  if (kind === "branch") showBranchFilterPopup(anchor);
  else if (kind === "user") showUserFilterPopup(anchor);
  else if (kind === "date") showDateFilterPopup(anchor);
  else showPathsFilterPopup(anchor);
}

/** VcsLogGraphOptionsChooserGroup: Sort, Options, then Vcs.Log.BranchActionsGroup. */
function showGraphOptionsMenu(anchor: HTMLElement): void {
  anchor.setAttribute("aria-expanded", "true");
  const rect = anchor.getBoundingClientRect();
  const hasCommits = state.allCommits.length > 0;
  showContextMenu(rect.left, rect.bottom + 2, [
    { kind: "group", label: "Sort" },
    {
      // graph.sort.off (PermanentGraph.SortType.Normal)
      label: "By Commit Date",
      description: "Sort commits topologically and by commit date",
      checked: state.filter.sortOrder !== "topo",
      action: () => applyLogFilter({ sortOrder: "date" }),
    },
    {
      // graph.sort.standard (PermanentGraph.SortType.Bek)
      label: "Topologically",
      description: "In case of merge, show incoming commits first, directly below merge commit",
      checked: state.filter.sortOrder === "topo",
      action: () => applyLogFilter({ sortOrder: "topo" }),
    },
    { kind: "group", label: "Options" },
    {
      label: "First Parent",
      description: "Follow only the first parent commit upon seeing a merge commit",
      checked: Boolean(state.filter.firstParent),
      action: () => applyLogFilter({ firstParent: !state.filter.firstParent || undefined }),
    },
    {
      label: "No Merges",
      checked: Boolean(state.filter.noMerges),
      action: () => applyLogFilter({ noMerges: !state.filter.noMerges || undefined }),
    },
    // action.vcs.log.branches.separator
    { kind: "group", label: "Branch Actions" },
    {
      label: "Collapse Linear Branches",
      description: "Collapse linear branches",
      disabled: !hasCommits,
      action: () => setLinearBranchesCollapsed(true),
    },
    {
      label: "Expand Linear Branches",
      description: "Expand linear branches",
      disabled: !hasCommits,
      action: () => setLinearBranchesCollapsed(false),
    },
  ], { caption: "Graph Options" });
}

function renderCommitList(): void {
  const container = document.getElementById("commit-list");
  if (!container) return;

  if (state.commits.length === 0) {
    if (state.loading) {
      container.innerHTML = `
        <div class="log-state-view" role="status" aria-live="polite">
          <span class="state-spinner" aria-hidden="true"></span>
          <span>Loading commits…</span>
        </div>`;
      return;
    }
    if (state.errorMessage) {
      container.innerHTML = `
        <div class="log-state-view log-error-state" role="alert">
          <span class="codicon codicon-error" aria-hidden="true"></span>
          <strong>Error loading commits</strong>
          <span>${escapeHtml(state.errorMessage)}</span>
          <button class="btn" id="btn-retry-log">Retry</button>
        </div>`;
      document.getElementById("btn-retry-log")?.addEventListener("click", () => {
        state.errorMessage = "";
        vscode.postMessage({ type: "fetch-log", filter: state.filter });
      });
      return;
    }
    // VcsLogBundle: vcs.log.no.commits.matching.status / vcs.log.reset.filters.status.action,
    // vcs.log.no.commits.status / vcs.log.commit.status.action.
    container.innerHTML = `
      <div class="log-state-view" role="status">
        <span>${hasActiveLogFilter() ? "No commits matching filters" : "No changes committed."}</span>
        ${hasActiveLogFilter()
          ? '<a href="#" class="detail-link" id="btn-empty-clear-filters">Reset filters</a>'
          : '<a href="#" class="detail-link" id="btn-empty-commit">Commit local changes</a>'}
      </div>`;
    document
      .getElementById("btn-empty-clear-filters")
      ?.addEventListener("click", (event) => {
        event.preventDefault();
        state.filter = { sortOrder: state.filter.sortOrder || "date" };
        vscode.postMessage({ type: "fetch-log", filter: state.filter });
        render();
      });
    document.getElementById("btn-empty-commit")?.addEventListener("click", (event) => {
      event.preventDefault();
      vscode.postMessage({ type: "open-commit-tool-window" });
    });
    return;
  }

  const headerAuthorAndDate = `${state.showAuthorColumn ? `<div class="col-author" style="width:${state.columnWidths.author}px;min-width:${state.columnWidths.author}px">Author</div><div class="col-resizer" data-col="author"></div>` : ""}
      ${state.showDateColumn ? `<div class="col-date" style="width:${state.columnWidths.date}px;min-width:${state.columnWidths.date}px">Date</div><div class="col-resizer" data-col="date"></div>` : ""}`;
  // Virtual scroll container
  const totalHeight =
    state.commits.length * ROW_HEIGHT + (state.hasMore ? 36 : 0);
  container.innerHTML = `
    <div class="commit-list-header">
      ${state.logRoots.length > 1 ? `<div class="col-root${state.showRootNames ? " with-names" : ""}" style="width:${rootColumnWidth()}px"></div>` : ""}
      ${state.fileHistoryMode ? headerAuthorAndDate : ""}
      <div class="col-subject">Subject</div>
      ${state.fileHistoryMode ? "" : headerAuthorAndDate}
      ${state.showHashColumn ? `<div class="col-hash" style="width:${state.columnWidths.hash}px;min-width:${state.columnWidths.hash}px">Hash</div><div class="col-resizer" data-col="hash"></div>` : ""}
    </div>
    <div class="virtual-scroll" id="virtual-scroll" tabindex="0" role="listbox" aria-label="Git commits" aria-multiselectable="true"${state.selectedCommit ? ` aria-activedescendant="commit-row-${escapeHtml(state.selectedCommit.hash)}"` : ""} style="overflow-y: auto;">
      <div class="scroll-content" style="height: ${totalHeight}px; position: relative;">
      </div>
    </div>
  `;

  _scrollEl = document.getElementById("virtual-scroll")!;
  _contentEl = _scrollEl.querySelector(".scroll-content")!;
  _scrollEl.scrollTop = Math.max(0, state.logScrollTop);
  hideCommitRefsTooltip();
  setupCommitRefsTooltip(_scrollEl);

  _scrollEl.addEventListener("scroll", () => {
    state.logScrollTop = _scrollEl?.scrollTop || 0;
    renderVisible();
  });

  // JTable selection: a move sets the anchor, Shift extends the range from it,
  // Cmd/Ctrl moves only the lead.
  const moveSelection = (newIdx: number, e: KeyboardEvent) => {
    if (e.shiftKey && state.selectedIndex >= 0) {
      const anchor = _lastClickedIndex >= 0 ? _lastClickedIndex : state.selectedIndex;
      _lastClickedIndex = anchor;
      state.selectedCommits.clear();
      for (let i = Math.min(anchor, newIdx); i <= Math.max(anchor, newIdx); i++) {
        state.selectedCommits.add(commitRowKey(state.commits[i]));
      }
    } else if (!e.metaKey && !e.ctrlKey) {
      state.selectedCommits.clear();
      _lastClickedIndex = newIdx;
    }
    selectCommit(state.commits[newIdx].hash, state.commits[newIdx].root ?? "");
    ensureRowVisible(newIdx);
    updateMultiSelectVisuals();
  };

  // Keyboard navigation
  _scrollEl.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const delta = e.key === "ArrowDown" ? 1 : -1;
      const start = state.selectedIndex < 0 ? (delta > 0 ? -1 : state.commits.length) : state.selectedIndex;
      moveSelection(Math.max(0, Math.min(state.commits.length - 1, start + delta)), e);
    } else if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
      // Vcs.Log.GoToRef (use-shortcut-of="Find")
      e.preventDefault();
      state.pendingAction = null;
      vscode.postMessage({ type: "go-to-hash-dialog" });
    } else if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "l") {
      // Vcs.Log.FocusTextFilter
      e.preventDefault();
      const input = document.getElementById("text-filter") as HTMLInputElement | null;
      input?.focus();
      input?.select();
    } else if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      // Vcs.Log.GoToParent (→) / Vcs.Log.GoToChild (←)
      e.preventDefault();
      goToAdjacentCommit(e.key === "ArrowRight");
    } else if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "a") {
      // Select all loaded rows.
      e.preventDefault();
      state.selectedCommits = new Set(state.commits.map(commitRowKey));
      if (!state.selectedCommit && state.commits.length > 0) selectCommit(state.commits[0].hash);
      else renderCommitDetail();
      updateMultiSelectVisuals();
    } else if (e.altKey && e.shiftKey && (IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey) && e.code === "KeyC") {
      // Vcs.CopyRevisionNumberAction (use-shortcut-of="CopyReference"): ⌥⇧⌘C / Ctrl+Alt+Shift+C
      e.preventDefault();
      e.stopPropagation();
      copySelectedRevisionNumbers();
    } else if (e.altKey && !e.shiftKey && (IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey) && e.code === "KeyN" && !state.fileHistoryMode) {
      // Git.New.Branch.In.Log: ⌥⌘N / Ctrl+Alt+N
      e.preventDefault();
      e.stopPropagation();
      if (state.selectedCommit && state.selectedCommits.size <= 1) {
        vscode.postMessage({ type: "new-branch-from-commit", from: state.selectedCommit.hash });
      }
    } else if ((e.key === "F2" || (e.shiftKey && e.key === "F6")) && !e.metaKey && !e.ctrlKey && !e.altKey && !state.fileHistoryMode) {
      // Git.Reword.Commit: F2 / ⇧F6, enabled like "Edit Commit Message…" in the menu.
      e.preventDefault();
      e.stopPropagation();
      const selected = state.commits.filter((commit) => isRowMultiSelected(commit) || isSameCommitRow(commit, state.selectedCommit));
      if (state.selectedCommit && selected.length === 1 && !commitEditingProblem(selected)) {
        vscode.postMessage({ type: "reword-commit", hash: state.selectedCommit.hash });
      }
    } else if (state.fileHistoryMode && state.selectedCommit &&
      (IS_MAC ? e.metaKey && e.ctrlKey && !e.altKey && !e.shiftKey : e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey) && e.code === "KeyA") {
      // VcsHistory.ShowAllAffected: ⌃⌘A / Alt+Shift+A
      e.preventDefault();
      e.stopPropagation();
      state.fileHistoryAllFiles = true;
      render();
    } else if (state.fileHistoryMode && state.selectedCommit && (IS_MAC ? e.metaKey : e.ctrlKey) &&
      !e.altKey && !e.shiftKey && e.code === "KeyD") {
      // Diff.ShowDiff of Log.FileHistory.KeymapGroup: ⌘D / Ctrl+D.
      e.preventDefault();
      e.stopPropagation();
      openCommitFirstDiff(state.selectedCommit.hash, state.selectedCommit.root ?? "");
    } else if (state.selectedCommit && (e.key === "F1" || (IS_MAC && e.ctrlKey && !e.metaKey && e.code === "KeyJ") ||
      (!IS_MAC && e.ctrlKey && e.code === "KeyQ")) && !e.altKey && !e.shiftKey) {
      // Vcs.Log.ShowTooltip (use-shortcut-of="QuickJavaDoc"): F1 / ⌃J, Ctrl+Q.
      e.preventDefault();
      e.stopPropagation();
      showCommitRefsTooltip(state.selectedCommit.hash);
    } else if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "c") {
      e.preventDefault();
      copySelectedCommitRows();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      moveSelection(e.key === "Home" ? 0 : state.commits.length - 1, e);
    } else if (e.key === "PageDown" || e.key === "PageUp") {
      e.preventDefault();
      const visibleRows = Math.max(1, Math.floor(_scrollEl!.clientHeight / ROW_HEIGHT) - 1);
      const delta = e.key === "PageDown" ? visibleRows : -visibleRows;
      moveSelection(Math.max(0, Math.min(state.commits.length - 1, Math.max(0, state.selectedIndex) + delta)), e);
    } else if (e.key === "Enter" && state.selectedCommit) {
      e.preventDefault();
      openCommitFirstDiff(state.selectedCommit.hash, state.selectedCommit.root ?? "");
    } else if ((e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) && state.selectedCommit) {
      e.preventDefault();
      const row = _contentEl?.querySelector<HTMLElement>(`.commit-row[data-hash="${CSS.escape(state.selectedCommit.hash)}"][data-root="${CSS.escape(state.selectedCommit.root ?? "")}"]`);
      const rect = row?.getBoundingClientRect();
      const root = state.selectedCommit.root ?? "";
      if (state.fileHistoryMode) {
        showFileHistoryContextMenu({ clientX: rect?.left ?? 16, clientY: rect?.bottom ?? 36 } as MouseEvent, state.selectedCommit.hash, root);
      } else {
        showCommitContextMenuAt(rect?.left ?? 16, rect?.bottom ?? 36, state.selectedCommit.hash, root);
      }
    }
  });

  renderVisible();

  // Setup column resize
  setupColumnResize();
}

function renderVisible(): void {
  if (!_scrollEl || !_contentEl) return;
  _subjectColumnWidth =
    document.querySelector<HTMLElement>(".commit-list-header .col-subject")?.offsetWidth || _scrollEl.clientWidth;
  const scrollTop = _scrollEl.scrollTop;
  const viewHeight = _scrollEl.clientHeight;
  const startIdx = Math.floor(scrollTop / ROW_HEIGHT);
  const endIdx = Math.min(
    startIdx + Math.ceil(viewHeight / ROW_HEIGHT) + 5,
    state.commits.length,
  );

  const rows: string[] = [];
  for (let i = startIdx; i < endIdx; i++) {
    const commit = state.commits[i];
    const isSelected = isSameCommitRow(state.selectedCommit, commit);
    rows.push(renderCommitRow(commit, i, isSelected));
  }

  // IntelliJ has no "Load More" button: the next page is requested as the
  // last loaded rows come into view.
  if (state.hasMore) {
    const loadMoreY = state.commits.length * ROW_HEIGHT;
    rows.push(`
      <div class="load-more-row" style="position: absolute; top: ${loadMoreY}px; height: 36px; left: 0; right: 0;" role="status">
        <span class="codicon codicon-loading codicon-modifier-spin" aria-hidden="true"></span>
        <span>Loading more commits…</span>
      </div>
    `);
    const prefetchRows = Math.ceil(viewHeight / ROW_HEIGHT) * 2;
    if (!state.loadingMore && endIdx >= state.commits.length - prefetchRows) {
      state.loadingMore = true;
      vscode.postMessage({
        type: "fetch-more-log",
        offset: state.allCommits.length,
        filter: state.filter,
      });
    }
  }

  _contentEl.innerHTML = rows.join("");
  const activeRow = state.selectedCommit
    ? _contentEl.querySelector<HTMLElement>(`#${CSS.escape(commitRowId(state.selectedCommit))}`)
    : null;
  if (activeRow) {
    _scrollEl.setAttribute("aria-activedescendant", activeRow.id);
  } else {
    _scrollEl.removeAttribute("aria-activedescendant");
  }

  // Re-apply multi-select visual state — renderCommitRow only emits .selected,
  // so newly-rendered rows would otherwise lose .multi-selected on scroll/drag.
  if (state.selectedCommits.size > 0) {
    updateMultiSelectVisuals();
  }

  // Attach click handlers
  _contentEl.querySelectorAll(".commit-row").forEach((row) => {
    row.addEventListener("mousedown", (e) => {
      const hash = (row as HTMLElement).dataset.hash!;
      // The row's repository: one hash can be a row of several roots.
      const root = (row as HTMLElement).dataset.root ?? "";
      const evt = e as MouseEvent;
      // Only handle left mouse button; ignore right-click (button=2)
      if (evt.button !== 0) return;
      // RootCellRenderer: a click on the root column toggles Show Root Names, not the selection.
      if ((evt.target as HTMLElement).closest("[data-root-cell]")) {
        e.preventDefault();
        state.showRootNames = !state.showRootNames;
        persistUiState();
        render();
        return;
      }
      // GraphCommitCellController.performMouseClick: a print element under the cursor
      // (a dotted edge expands its fragment, an arrow jumps) instead of selecting the row.
      const graphElement = (evt.target as Element).closest?.("[data-fragment], [data-jump]") as SVGElement | null;
      if (graphElement && !evt.shiftKey && !evt.metaKey && !evt.ctrlKey) {
        e.preventDefault();
        hideCommitRefsTooltip();
        const fragment = graphElement.getAttribute("data-fragment");
        const jump = graphElement.getAttribute("data-jump");
        if (fragment) expandGraphFragment(fragment);
        else if (jump) {
          const target = graphKeyTarget(jump);
          goToCommit(target.hash, target.root);
        }
        return;
      }
      const idx = state.commits.findIndex((c) => c.hash === hash && (c.root ?? "") === root);

      if (evt.shiftKey && _lastClickedIndex >= 0) {
        // Shift+click: range select from last clicked to current
        e.preventDefault();
        const start = Math.min(_lastClickedIndex, idx);
        const end = Math.max(_lastClickedIndex, idx);
        if (!evt.ctrlKey && !evt.metaKey) {
          state.selectedCommits.clear();
        }
        for (let i = start; i <= end; i++) {
          state.selectedCommits.add(commitRowKey(state.commits[i]));
        }
        selectCommit(hash, root);
        updateMultiSelectVisuals();
      } else if (evt.ctrlKey || evt.metaKey) {
        // Cmd/Ctrl+click: toggle single item in multi-select, start drag mode
        e.preventDefault();
        // When entering multi-select from a single selection, seed the
        // anchor commit so the previously-selected row is preserved.
        const key = commitRowKey({ hash, root });
        if (
          state.selectedCommits.size === 0 &&
          state.selectedCommit &&
          commitRowKey(state.selectedCommit) !== key
        ) {
          state.selectedCommits.add(commitRowKey(state.selectedCommit));
        }
        if (state.selectedCommits.has(key)) {
          state.selectedCommits.delete(key);
        } else {
          state.selectedCommits.add(key);
        }
        _lastClickedIndex = idx;
        _isDragSelecting = true;
        selectCommit(hash, root);
        updateMultiSelectVisuals();
      } else {
        // Normal click
        state.selectedCommits.clear();
        _lastClickedIndex = idx;
        selectCommit(hash, root);
        updateMultiSelectVisuals();
      }
    });
    // Cmd+drag: select rows as mouse moves over them
    row.addEventListener("mouseenter", (e) => {
      if (!_isDragSelecting) return;
      const evt = e as MouseEvent;
      if (!(evt.buttons & 1)) {
        _isDragSelecting = false;
        return;
      }
      const hash = (row as HTMLElement).dataset.hash!;
      const root = (row as HTMLElement).dataset.root ?? "";
      state.selectedCommits.add(commitRowKey({ hash, root }));
      selectCommit(hash, root);
      row.classList.add("multi-selected");
    });
    row.addEventListener("dblclick", () => {
      const hash = (row as HTMLElement).dataset.hash!;
      openCommitFirstDiff(hash, (row as HTMLElement).dataset.root ?? "");
    });
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const hash = (row as HTMLElement).dataset.hash!;
      const root = (row as HTMLElement).dataset.root ?? "";
      if (!state.selectedCommits.has(commitRowKey({ hash, root })) && !(state.selectedCommit?.hash === hash && (state.selectedCommit.root ?? "") === root)) {
        state.selectedCommits.clear();
        selectCommit(hash, root);
      }
      if (state.fileHistoryMode) showFileHistoryContextMenu(e as MouseEvent, hash, root);
      else showCommitContextMenu(e as MouseEvent, hash, root);
    });
  });
}

/** @param root the row's repository with several roots (undefined: the selected row of the hash, else its first row). */
function openCommitFirstDiff(hash: string, root?: string): void {
  const selected = state.selectedCommit;
  const isSelected = selected?.hash === hash && (root === undefined || (selected.root ?? "") === root);
  if (isSelected && !state.detailLoading && state.selectedFiles.length > 0) {
    // File history: Diff.ShowDiff opens the history file's change.
    const file = (state.fileHistoryMode && getHistoryFileChange(state.selectedFiles)) || state.selectedFiles[0];
    openDetailFileDiff(hash, file.path, state.selectedFiles);
    return;
  }
  const row = isSelected ? selected : findCommitByHash(hash, root);
  const rowRoot = row?.root ?? (root || undefined);
  state.pendingAction = { kind: "diff-first-file", hash, ...(rowRoot ? { root: rowRoot } : {}) };
  // The row's details are on their way: the diff opens when they arrive.
  if (isSelected && state.detailLoading) return;
  selectCommitRow(hash, rowRoot ?? "");
}

/** Selects the row of `hash` in `root`: in its pane of the Compare panel, else in the Log. */
function selectCommitRow(hash: string, root: string): void {
  const row = findCommitByHash(hash, root);
  const pane = _isComparePanel && state.compare && row
    ? (state.compare.onlyInBranch.includes(row) ? "top" : state.compare.onlyInOther.includes(row) ? "bottom" : undefined)
    : undefined;
  if (pane) selectCompareCommit(pane, hash, undefined, row?.root ?? "");
  else selectCommit(hash, root);
}

// End Cmd+drag on mouseup anywhere
document.addEventListener("mouseup", () => {
  _isDragSelecting = false;
});

function updateMultiSelectVisuals(): void {
  _contentEl?.querySelectorAll(".commit-row").forEach((r) => {
    const h = (r as HTMLElement).dataset.hash!;
    const multi = state.selectedCommits.has(commitRowKey({ hash: h, root: (r as HTMLElement).dataset.root ?? "" }));
    r.classList.toggle("multi-selected", multi);
    r.setAttribute(
      "aria-selected",
      multi ||
        (state.selectedCommit?.hash === h && (state.selectedCommit.root ?? "") === ((r as HTMLElement).dataset.root ?? ""))
        ? "true"
        : "false",
    );
  });
}

// Compute the set of visible commits reachable from the current branch's tip.
// Mirrors IntelliJ's CurrentBranchHighlighter: BFS from HEAD through parents,
// constrained to commits actually loaded in the log. Out-of-window ancestors
// won't be tagged, but that's acceptable visual approximation.
function recomputeInCurrentBranch(): void {
  const set = new Set<string>();
  if (state.commits.length === 0 || !state.currentBranch) {
    state.inCurrentBranchHashes = set;
    return;
  }
  const byHash = new Map<string, CommitInfo>();
  // Collapsed rows still connect HEAD to the rows below them.
  for (const c of state.collapsedGraph ? state.allCommits : state.commits) byHash.set(c.hash, c);

  // Find HEAD's full hash from the visible log first (commit ref typed "head").
  // That avoids a hash-format mismatch — branches API returns 7-char short
  // hashes (`%(objectname:short)`), but commit.hash is the full 40-char SHA.
  let headHash: string | undefined = state.commits.find((c) =>
    c.refs.some((r) => r.type === "head"),
  )?.hash;

  // Fallback 1: a local-branch ref matching state.currentBranch.
  if (!headHash) {
    headHash = state.commits.find((c) =>
      c.refs.some((r) => r.type === "local" && r.name === state.currentBranch),
    )?.hash;
  }

  // Fallback 2: prefix-match the short hash from BranchInfo.
  if (!headHash) {
    const shortHead = state.branches.find(
      (b) => b.name === state.currentBranch,
    )?.lastCommitHash;
    if (shortHead) {
      headHash = state.commits.find((c) => c.hash.startsWith(shortHead))?.hash;
    }
  }

  if (!headHash) {
    state.inCurrentBranchHashes = set;
    return;
  }

  const stack: string[] = [headHash];
  while (stack.length > 0) {
    const h = stack.pop()!;
    if (set.has(h)) continue;
    set.add(h);
    const c = byHash.get(h);
    if (!c) continue;
    for (const p of c.parents) {
      if (!set.has(p)) stack.push(p);
    }
  }
  state.inCurrentBranchHashes = set;
}

// Highlight is suppressed when the user explicitly filters to the current
// branch — every visible commit would be in HEAD, so the tint adds no info.
function shouldHighlightCurrentBranch(): boolean {
  // FileHistoryUi filters by Branch: HEAD, which turns CurrentBranchHighlighter off.
  if (state.fileHistoryMode) return false;
  if (!state.highlightCurrentBranch) return false;
  if (!state.currentBranch) return false;
  if (state.inCurrentBranchHashes.size === 0) return false;
  // CurrentBranchHighlighter.update: a single filtered branch that is HEAD or the current branch.
  const branches = state.filter.branch ?? [];
  if (branches.length === 1 && (branches[0] === "HEAD" || branches[0] === state.currentBranch)) {
    return false;
  }
  return true;
}

/** Date column value: commit time with "Commit Timestamp", author time otherwise. */
function getDisplayTimestamp(commit: CommitInfo): number {
  return state.preferCommitDate ? commit.commitTimestamp : commit.authorTimestamp;
}

function ensureRowVisible(index: number): void {
  if (!_scrollEl) return;
  const rowTop = index * ROW_HEIGHT;
  const rowBottom = rowTop + ROW_HEIGHT;
  const viewTop = _scrollEl.scrollTop;
  const viewBottom = viewTop + _scrollEl.clientHeight;
  if (rowTop < viewTop) {
    _scrollEl.scrollTop = rowTop;
  } else if (rowBottom > viewBottom) {
    _scrollEl.scrollTop = rowBottom - _scrollEl.clientHeight;
  }
}

// ── Reference labels (IntelliJ LabelPainter / GitRefManager.groupForTable) ──

type RefLabelGroup = { name: string; refs: RefTag[]; detached?: boolean };
type RefLabelPresentation = { text: string; colors: string[]; detached?: boolean; title: string };

const REF_TYPE_ORDER: Record<RefTag["type"], number> = { head: 0, local: 1, remote: 2, tag: 3 };
const REF_LABEL_MAX_LENGTH = 22;
const REF_LABEL_SIDE_PADDING = 4;
const REF_LABEL_MIDDLE_PADDING = 12;
const REF_LABEL_COMPACT_MIDDLE_PADDING = 6;
const REF_LABEL_ICON_SIZE = 14;
const REF_LABEL_FONT_SIZE = 12;

function refTypeColor(type: RefTag["type"]): string {
  return `var(--ig-ref-${type})`;
}

function isDetachedHead(): boolean {
  // "" means the branch is unknown (not loaded yet, or the Compare tab), not detached.
  return state.currentBranch === "HEAD";
}

/** GitRefManager.groupForTable: tracked pairs, current branch, then the rest. */
function groupRefsForTable(refs: RefTag[], compact: boolean, showTagNames: boolean): RefLabelGroup[] {
  if (refs.length === 0) return [];
  const sorted = refs
    .map((ref, index) => ({ ref, index }))
    .sort((a, b) => REF_TYPE_ORDER[a.ref.type] - REF_TYPE_ORDER[b.ref.type] || a.index - b.index)
    .map(({ ref }) => ref);
  const headRefs = sorted.filter((ref) => ref.type === "head");
  const locals = sorted.filter((ref) => ref.type === "local");
  const remotes = sorted.filter((ref) => ref.type === "remote");
  const tags = sorted.filter((ref) => ref.type === "tag");

  const tracked: RefLabelGroup[] = [];
  for (const local of [...locals]) {
    const upstream = state.branches.find((branch) => !branch.remote && branch.name === local.name)?.upstream;
    const remote =
      (upstream ? remotes.find((ref) => ref.name === upstream) : undefined) ??
      remotes.find((ref) => ref.remote && ref.name === `${ref.remote}/${local.name}`);
    if (!remote) continue;
    locals.splice(locals.indexOf(local), 1);
    remotes.splice(remotes.indexOf(remote), 1);
    tracked.push({ name: `${remote.remote ?? remote.name.split("/")[0]} & ${local.name}`, refs: [local, remote] });
  }
  const currentIndex = locals.findIndex((ref) => ref.name === state.currentBranch);
  const current = currentIndex >= 0 ? locals.splice(currentIndex, 1)[0] : undefined;
  const base: RefLabelGroup[] = [...(current ? [{ name: current.name, refs: [current] }] : []), ...tracked];

  // SimpleRefGroup.buildGroups
  const rest = [...locals, ...remotes, ...tags];
  let groups: RefLabelGroup[];
  if (rest.length === 0) {
    groups = base;
  } else if (compact) {
    groups = base.length === 0
      ? [{ name: rest[0].type !== "tag" || showTagNames ? rest[0].name : "", refs: rest }]
      : [{ name: base[0].name, refs: [...base.flatMap((group) => group.refs), ...rest] }];
  } else {
    groups = [
      ...base,
      ...[...locals, ...remotes].map((ref) => ({ name: ref.name, refs: [ref] })),
      ...(tags.length > 0 ? [{ name: showTagNames ? tags[0].name : "", refs: tags }] : []),
    ];
  }

  if (headRefs.length === 0) return groups;
  if (isDetachedHead()) return [{ name: "Detached HEAD", refs: headRefs, detached: true }, ...groups];
  if (groups.length === 0) return [{ name: "", refs: headRefs }];
  groups[0] = { name: groups[0].name, refs: [...headRefs, ...groups[0].refs] };
  return groups;
}

/** SimpleRefGroup.getColors: one color per ref type, doubled when the type repeats. */
function refGroupColors(refs: RefTag[]): string[] {
  const counts = new Map<RefTag["type"], number>();
  for (const ref of refs) counts.set(ref.type, (counts.get(ref.type) ?? 0) + 1);
  return Array.from(counts.entries()).flatMap(([type, count]) =>
    count > 1 ? [refTypeColor(type), refTypeColor(type)] : [refTypeColor(type)],
  );
}

const REF_TAG_PATH =
  "M13.4495 7.5001L7.01028 13.9394C6.81502 14.1347 6.49843 14.1347 6.30317 13.9394L2.06053 9.69679" +
  "C1.86527 9.50152 1.86527 9.18494 2.06053 8.98968L8.49978 2.55035C8.61106 2.43907 8.76824 2.38667 8.92404 2.40893" +
  "L12.6363 2.93926C12.8563 2.97069 13.0292 3.14354 13.0606 3.36352L13.5909 7.07584" +
  "C13.6132 7.23163 13.5608 7.38882 13.4495 7.5001Z";

function refIconWidth(colorCount: number, size = REF_LABEL_ICON_SIZE): number {
  return Math.round((6.25 + 2 * (Math.max(1, colorCount) - 1)) * (size / 6.25));
}

/** LabelIcon.paintTagsForNewUi: overlapping tag outlines, the front one with a dot. */
function renderRefIcon(colors: string[], size = REF_LABEL_ICON_SIZE): string {
  const count = Math.max(1, colors.length);
  const step = (2 * 16) / 6.25;
  const parts: string[] = [];
  for (let i = 0; i < count; i++) {
    const color = colors[count - 1 - i] ?? "var(--ig-ref-tag)";
    const last = i === count - 1;
    parts.push(
      `<path transform="translate(${(step * i).toFixed(2)} 0)" d="${REF_TAG_PATH}" class="ref-icon-fill" stroke="${color}" stroke-width="1" stroke-linejoin="round"/>`,
    );
    if (last) {
      parts.push(`<circle cx="${(step * i + 10.5).toFixed(2)}" cy="5.5" r="1" fill="${color}"/>`);
    } else {
      const maskX = step * i + step - Math.SQRT2;
      parts.push(
        `<path transform="translate(${maskX.toFixed(2)} 0)" d="${REF_TAG_PATH}" class="ref-icon-mask" stroke-width="1" stroke-linejoin="round"/>`,
      );
    }
  }
  const viewWidth = 16 + step * (count - 1);
  return `<svg class="ref-icon" width="${refIconWidth(count, size)}" height="${size}" viewBox="0 0 ${viewWidth.toFixed(2)} 16" aria-hidden="true" focusable="false">${parts.join("")}</svg>`;
}

let _measureContext: CanvasRenderingContext2D | null | undefined;
let _measureFontFamily = "";

function measureTextWidth(text: string, fontSize: number): number {
  if (!text) return 0;
  if (_measureContext === undefined) {
    try {
      _measureContext = document.createElement("canvas").getContext("2d");
      _measureFontFamily = getComputedStyle(document.body).fontFamily || "sans-serif";
    } catch {
      _measureContext = null;
    }
  }
  if (!_measureContext) return text.length * fontSize * 0.55;
  _measureContext.font = `${fontSize}px ${_measureFontFamily}`;
  return _measureContext.measureText(text).width;
}

/** LabelPainter.shortenRefName + VcsLogUiUtil.shortenTextToFit. */
function shortenRefName(refName: string, availableWidth: number): string {
  if (measureTextWidth(refName, REF_LABEL_FONT_SIZE) <= availableWidth || refName.length <= REF_LABEL_MAX_LENGTH) {
    return refName;
  }
  let name = refName;
  const separatorIndex = name.indexOf("/");
  if (separatorIndex > 2) name = `..${name.slice(separatorIndex)}`;
  const withEllipsis = (length: number) => (name.length <= length ? name : `${name.slice(0, length - 1)}…`);
  if (availableWidth > 0) {
    if (measureTextWidth(name, REF_LABEL_FONT_SIZE) <= availableWidth) return name;
    for (let length = name.length; length > REF_LABEL_MAX_LENGTH; length--) {
      const candidate = withEllipsis(length);
      if (measureTextWidth(candidate, REF_LABEL_FONT_SIZE) <= availableWidth) return candidate;
    }
  }
  return withEllipsis(REF_LABEL_MAX_LENGTH);
}

/** LabelPainter.calculatePresentation: fits groups into `availableWidth`, merging the overflow into one icon. */
function presentRefLabels(refs: RefTag[], availableWidth: number, compact: boolean): RefLabelPresentation[] {
  const groups = groupRefsForTable(refs, compact, state.showTagNames);
  if (groups.length === 0) return [];
  const middle = compact ? REF_LABEL_COMPACT_MIDDLE_PADDING : REF_LABEL_MIDDLE_PADDING;
  const result: RefLabelPresentation[] = [];
  const titleOf = (group: RefLabelGroup) => group.refs.map((ref) => ref.name).join(", ");
  let remaining = availableWidth - REF_LABEL_SIDE_PADDING * 2;
  const detached = groups[0].detached ? groups.shift()! : undefined;
  if (detached) {
    result.push({ text: detached.name, colors: [], detached: true, title: "Detached HEAD" });
    remaining -= 16 + measureTextWidth(detached.name, REF_LABEL_FONT_SIZE) + middle;
  }
  let used = 0;
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    const colors = refGroupColors(group.refs);
    const isLast = i === groups.length - 1;
    const doNotFit = !compact && !isLast
      ? refIconWidth(refGroupColors(groups.slice(i + 1).flatMap((g) => g.refs)).length)
      : 0;
    let width = used + refIconWidth(colors.length) + (isLast ? 0 : middle);
    const text = shortenRefName(group.name, remaining - width - doNotFit);
    width += text ? measureTextWidth(text, REF_LABEL_FONT_SIZE) + 1 : 0;
    if (!compact && remaining - width - doNotFit < 0) {
      const rest = groups.slice(i);
      result.push({
        text: result.length === 0 || (detached && result.length === 1) ? text : "",
        colors: refGroupColors(rest.flatMap((g) => g.refs)),
        title: rest.map(titleOf).join(", "),
      });
      break;
    }
    result.push({ text, colors, title: titleOf(group) });
    used = width;
  }
  return result;
}

/** @param titles false where the references tooltip (TooltipReferencesPanel) replaces the native title. */
function renderRefLabelPresentations(labels: RefLabelPresentation[], compact: boolean, titles = true): string {
  if (labels.length === 0) return "";
  const title = (label: RefLabelPresentation) => (titles ? ` title="${escapeHtml(label.title)}"` : "");
  return `<span class="ref-labels${compact ? " compact" : ""}">${labels
    .map((label) =>
      label.detached
        ? `<span class="ref-label detached"${title(label)}><span class="codicon codicon-warning" aria-hidden="true"></span><span class="ref-name">${escapeHtml(label.text)}</span></span>`
        : `<span class="ref-label"${title(label)}>${renderRefIcon(label.colors)}${label.text ? `<span class="ref-name">${escapeHtml(label.text)}</span>` : ""}</span>`,
    )
    .join("")}</span>`;
}

/** Labels for one commit row; `availableWidth` follows GraphCommitCellRenderer.getAvailableWidth. */
function renderRefTags(refs: RefTag[], availableWidth = Number.POSITIVE_INFINITY, titles = true): string {
  return renderRefLabelPresentations(presentRefLabels(refs, availableWidth, state.compactRefs), state.compactRefs, titles);
}

const REFS_TOOLTIP_LIMIT = 10;
let _refsTooltipTimer: number | undefined;

/**
 * GitRefManager labels comparator: HEAD, the current branch, main/master,
 * origin/main, local branches, remote branches, tags.
 */
function sortRefsForLabels(refs: RefTag[]): RefTag[] {
  const rank = (ref: RefTag) => {
    if (ref.type === "head") return 0;
    if (ref.type === "local") return ref.name === state.currentBranch ? 1 : ref.name === "main" || ref.name === "master" ? 2 : 4;
    if (ref.type === "remote") return ref.name === "origin/main" || ref.name === "origin/master" ? 3 : 5;
    return 6;
  };
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  return [...refs].sort((a, b) => rank(a) - rank(b) || collator.compare(a.name, b.name));
}

/**
 * Vcs.Log.ShowTooltip / GraphCommitCellController.showTooltip: the
 * TooltipReferencesPanel of a row's references, below its labels. One line per
 * reference grouped by type (the group's first line has the type icon),
 * "… N more in details pane" past 10.
 */
function showCommitRefsTooltip(hash: string): void {
  hideCommitRefsTooltip();
  const commit = findCommitByHash(hash);
  const row = _contentEl?.querySelector<HTMLElement>(`.commit-row[data-hash="${CSS.escape(hash)}"]`);
  if (!commit || commit.refs.length === 0 || !row) return;
  const anchor = row.querySelector<HTMLElement>(".ref-labels") ?? row.querySelector<HTMLElement>(".col-subject") ?? row;
  const sorted = sortRefsForLabels(commit.refs);
  const visible = sorted.slice(0, REFS_TOOLTIP_LIMIT);
  const groups: RefTag[][] = [];
  for (const ref of visible) {
    const last = groups[groups.length - 1];
    if (last && last[0].type === ref.type) last.push(ref);
    else groups.push([ref]);
  }
  const doubleIcons = groups.some((group) => group.length > 1);
  const iconWidth = refIconWidth(doubleIcons ? 2 : 1);
  const lines = groups.flatMap((group) => group.map((ref, index) => {
    const color = refTypeColor(ref.type);
    const icon = index === 0
      ? renderRefIcon(group.length > 1 ? [color, color] : [color])
      : "";
    return `<div class="refs-tooltip-line"><span class="refs-tooltip-icon" style="width:${iconWidth}px">${icon}</span><span>${escapeHtml(ref.name)}${index < group.length - 1 ? "," : ""}</span></div>`;
  }));
  const hidden = sorted.length - visible.length;
  if (hidden > 0) {
    lines.push(`<div class="refs-tooltip-line refs-tooltip-more"><span class="refs-tooltip-icon" style="width:${iconWidth}px"></span><span>... ${hidden} more in details pane</span></div>`);
  }
  const tooltip = document.createElement("div");
  tooltip.className = "refs-tooltip";
  tooltip.setAttribute("role", "tooltip");
  tooltip.innerHTML = lines.join("");
  document.body.appendChild(tooltip);
  const rect = anchor.getBoundingClientRect();
  const width = tooltip.offsetWidth;
  const left = Math.max(4, Math.min(window.innerWidth - width - 4, rect.left + rect.width / 2 - width / 2));
  const below = rect.bottom + 4;
  tooltip.style.left = `${left}px`;
  tooltip.style.top = `${below + tooltip.offsetHeight > window.innerHeight ? Math.max(4, rect.top - tooltip.offsetHeight - 4) : below}px`;
}

function hideCommitRefsTooltip(): void {
  if (_refsTooltipTimer !== undefined) window.clearTimeout(_refsTooltipTimer);
  _refsTooltipTimer = undefined;
  document.querySelectorAll(".refs-tooltip").forEach((element) => element.remove());
}

/**
 * GraphCommitCellController.getArrowTooltipText: vcs.log.graph.arrow.tooltip.jump.to.*,
 * shown at the right of the pointer.
 */
function showGraphArrowTooltip(key: string, x: number, y: number): void {
  hideCommitRefsTooltip();
  const { hash, root } = graphKeyTarget(key);
  const target = findCommitByHash(hash, root ?? "");
  const text = target
    ? `Jump to <b>${escapeHtml(`"${shortenTextWithEllipsis(target.subject, 50)}"`)}</b> by ${escapeHtml(getAuthorPresentation(target))} on ${escapeHtml(formatDetailDate(target.authorTimestamp))} at ${escapeHtml(formatDetailTime(target.authorTimestamp))}`
    : `Jump to commit ${escapeHtml(hash.slice(0, 8))}`;
  const tooltip = document.createElement("div");
  tooltip.className = "refs-tooltip graph-arrow-tooltip";
  tooltip.setAttribute("role", "tooltip");
  tooltip.innerHTML = text;
  document.body.appendChild(tooltip);
  tooltip.style.left = `${Math.max(4, Math.min(window.innerWidth - tooltip.offsetWidth - 4, x + 5))}px`;
  tooltip.style.top = `${Math.max(4, Math.min(window.innerHeight - tooltip.offsetHeight - 4, y - tooltip.offsetHeight / 2))}px`;
}

/** GraphCommitCellController.performMouseMove: the references tooltip on hover. */
function setupCommitRefsTooltip(scroll: HTMLElement): void {
  scroll.addEventListener("mouseover", (event) => {
    const arrow = (event.target as Element).closest?.("[data-jump]");
    if (arrow) {
      showGraphArrowTooltip(arrow.getAttribute("data-jump")!, event.clientX, event.clientY);
      return;
    }
    const labels = (event.target as HTMLElement).closest?.(".ref-labels");
    const row = labels?.closest<HTMLElement>(".commit-row");
    if (!labels || !row?.dataset.hash) return;
    if (document.querySelector(".refs-tooltip") || _refsTooltipTimer !== undefined) return;
    const hash = row.dataset.hash;
    _refsTooltipTimer = window.setTimeout(() => {
      _refsTooltipTimer = undefined;
      if (labels.matches(":hover")) showCommitRefsTooltip(hash);
    }, 600);
  });
  scroll.addEventListener("mouseout", (event) => {
    if ((event.target as Element).closest?.("[data-jump]")) hideCommitRefsTooltip();
    const labels = (event.target as HTMLElement).closest?.(".ref-labels");
    if (labels && !labels.contains(event.relatedTarget as Node | null)) hideCommitRefsTooltip();
  });
  scroll.addEventListener("scroll", hideCommitRefsTooltip);
  scroll.addEventListener("mousedown", hideCommitRefsTooltip);
  scroll.addEventListener("keydown", (event) => {
    if (event.key !== "F1" && !(event.ctrlKey && (event.code === "KeyJ" || event.code === "KeyQ"))) hideCommitRefsTooltip();
  });
}

// ── Commit graph painting (SimpleGraphCellPainter / HeadNodePainter) ──
// PaintParameters are defined for a 22px row and scale with the row height;
// values below are the 24px row aligned like PaintUtil does at 2x.
const GRAPH_ELEMENT_WIDTH = 18.5;
const GRAPH_ELEMENT_CENTER = 9;
const GRAPH_ROW_CENTER = ROW_HEIGHT / 2;
const GRAPH_LINE_WIDTH = 1.5;
const GRAPH_CIRCLE_RADIUS = 4.25;
const GRAPH_HEAD_RADIUS = 6.75;
const GRAPH_HEAD_DELTA = 2;
const GRAPH_TEXT_GAP = Math.floor((2 * ROW_HEIGHT) / 22);
const GRAPH_ARROW_LENGTH = 0.3 * ROW_HEIGHT;
const GRAPH_ARROW_COS = Math.sqrt(0.7);
const GRAPH_ARROW_SIN = Math.sqrt(1 - 0.7);

/** VersionControl.Log.Graph.saturation / brightness of the Islands themes. */
function graphPaletteColor(colorId: number): string {
  const light = document.body.classList.contains("vscode-light") ||
    document.body.classList.contains("vscode-high-contrast-light");
  return graphColor(colorId, 0.6, light ? 0.7 : 0.6);
}

function graphX(position: number): number {
  return GRAPH_ELEMENT_WIDTH * position + GRAPH_ELEMENT_CENTER;
}

function graphPixelWidth(row: GraphRow | undefined): number {
  return Math.floor((row?.width ?? 1) * GRAPH_ELEMENT_WIDTH) + GRAPH_TEXT_GAP;
}

function renderGraphSvg(row: GraphRow, isHead: boolean): string {
  const parts: string[] = [];
  const fmt = (value: number) => Number(value.toFixed(2));
  const arrowGap = GRAPH_CIRCLE_RADIUS / 2 + 1;
  for (const line of row.lines) {
    const color = graphPaletteColor(line.color);
    const x1 = graphX(line.from);
    const y1 = GRAPH_ROW_CENTER;
    let x2: number;
    let y2: number;
    let tipX: number;
    let tipY: number;
    if (line.terminal || line.from === line.to) {
      x2 = x1;
      y2 = line.dir === 1 ? (line.terminal ? ROW_HEIGHT - arrowGap : ROW_HEIGHT) : line.terminal ? arrowGap : 0;
      tipX = x2;
      tipY = y2;
    } else {
      // Non-vertical edges are painted twice as long so the halves of both rows meet.
      x2 = graphX(line.to);
      y2 = GRAPH_ROW_CENTER + line.dir * ROW_HEIGHT;
      tipX = (x1 + x2) / 2;
      tipY = (y1 + y2) / 2;
    }
    // SimpleGraphCellPainter.getDashLength: one dash per row height, centered on the nodes.
    let dash = "";
    if (line.dotted && !line.arrow) {
      const length = x1 === x2 ? ROW_HEIGHT : Math.hypot(x1 - x2, y1 - y2);
      const space = ROW_HEIGHT / 2 - 2;
      const dashLength = length / Math.max(1, Math.floor(length / ROW_HEIGHT)) - space;
      dash = ` stroke-dasharray="${fmt(dashLength)} ${fmt(space)}" stroke-dashoffset="${fmt(dashLength / 2)}"`;
    }
    parts.push(`<line x1="${fmt(x1)}" y1="${y1}" x2="${fmt(x2)}" y2="${fmt(y2)}" stroke="${color}" stroke-width="${GRAPH_LINE_WIDTH}" stroke-linecap="round"${dash}/>`);
    // SimpleGraphCellPainter.getElementUnderCursor: clickable dotted edges and arrows.
    if (line.fragment || line.jump) {
      const data = line.fragment ? `data-fragment="${escapeHtml(line.fragment)}"` : `data-jump="${escapeHtml(line.jump!)}"`;
      parts.push(`<line class="graph-hit" ${data} x1="${fmt(x1)}" y1="${y1}" x2="${fmt(line.arrow ? tipX : x2)}" y2="${fmt(line.arrow ? tipY : y2)}" stroke="transparent" stroke-width="8"/>`);
    }
    if (line.arrow) {
      const dx = x1 - tipX;
      const dy = y1 - tipY;
      const length = Math.hypot(dx, dy) || 1;
      for (const sin of [GRAPH_ARROW_SIN, -GRAPH_ARROW_SIN]) {
        const sx = (GRAPH_ARROW_LENGTH * dx) / length;
        const sy = (GRAPH_ARROW_LENGTH * dy) / length;
        const ax = sx * GRAPH_ARROW_COS - sy * sin + tipX;
        const ay = sx * sin + sy * GRAPH_ARROW_COS + tipY;
        parts.push(`<line x1="${fmt(tipX)}" y1="${fmt(tipY)}" x2="${fmt(ax)}" y2="${fmt(ay)}" stroke="${color}" stroke-width="${GRAPH_LINE_WIDTH}" stroke-linecap="round"/>`);
      }
    }
  }
  const cx = graphX(row.node);
  const nodeColor = graphPaletteColor(row.color);
  if (isHead) {
    parts.push(
      `<circle cx="${cx}" cy="${GRAPH_ROW_CENTER}" r="${GRAPH_HEAD_RADIUS}" fill="${nodeColor}"/>`,
      `<circle class="graph-head-gap" cx="${cx}" cy="${GRAPH_ROW_CENTER}" r="${GRAPH_HEAD_RADIUS - GRAPH_HEAD_DELTA}"/>`,
      `<circle cx="${cx}" cy="${GRAPH_ROW_CENTER}" r="${GRAPH_HEAD_RADIUS - 2 * GRAPH_HEAD_DELTA}" fill="${nodeColor}"/>`,
    );
  } else {
    parts.push(`<circle cx="${cx}" cy="${GRAPH_ROW_CENTER}" r="${GRAPH_CIRCLE_RADIUS}" fill="${nodeColor}"/>`);
  }
  return `<svg class="graph-svg" width="${graphPixelWidth(row)}" height="${ROW_HEIGHT}" aria-hidden="true" focusable="false">${parts.join("")}</svg>`;
}

function isMyCommit(commit: CommitInfo): boolean {
  const user = state.currentUser;
  if (!user || !state.highlightMyCommits || state.authors.length <= 1) return false;
  // VcsLogCommitsHighlighter: off while the log is already filtered by "me".
  const authors = state.filter.author ?? [];
  if (authors.length > 0 && authors.every((author) => author === "me")) return false;
  return isSameVcsUser(commit.authorName, commit.authorEmail, user.name, user.email);
}

/** The row element's id: the hash, with the repository's index in a log of several roots. */
function commitRowId(commit: CommitInfo): string {
  const root = commit.root ? state.logRoots.findIndex((candidate) => candidate.path === commit.root) : -1;
  return root >= 0 ? `commit-row-${root}-${commit.hash}` : `commit-row-${commit.hash}`;
}

function renderCommitRow(
  commit: CommitInfo,
  _index: number,
  isSelected: boolean,
): string {
  const y = _index * ROW_HEIGHT;
  const isHeadCommit = commit.refs.some((ref) => ref.type === "head");
  const graphWidth = graphPixelWidth(commit.graphRow);
  const graphSvg = commit.graphRow ? renderGraphSvg(commit.graphRow, isHeadCommit) : "";

  // GraphCommitCellRenderer.getAvailableWidth: labels get the free space
  // (compact: at most a third of the column), otherwise up to half of it.
  const textAndLabelsWidth = Math.max(0, _subjectColumnWidth - graphWidth);
  const freeSpace = textAndLabelsWidth - measureTextWidth(commit.subject, 13);
  const labelsWidth = Math.max(0, state.compactRefs
    ? Math.min(freeSpace, textAndLabelsWidth / 3)
    : Math.max(freeSpace, Math.max(textAndLabelsWidth / 2, textAndLabelsWidth - 80)));
  const refTags = renderRefTags(commit.refs, labelsWidth, false);
  const sigBadge = renderSignatureBadge(commit);

  const date = formatDate(getDisplayTimestamp(commit));
  const searchQ = state.filter.text || "";

  const inCurrentBranch =
    shouldHighlightCurrentBranch() &&
    state.inCurrentBranchHashes.has(commit.hash);
  // MergeCommitsHighlighter / CherryPickedCommitsHighlighter: unmatched foreground.
  const unmatched =
    (state.highlightMergeCommits && commit.parents.length >= 2) ||
    (state.cherryHighlightEnabled && state.cherryPickedHashes.has(commit.hash));
  const rowClasses = [
    "commit-row",
    isSelected ? "selected" : "",
    inCurrentBranch ? "in-current-branch" : "",
    unmatched ? "unmatched" : "",
  ].filter(Boolean).join(" ");
  const author = getAuthorPresentation(commit);
  // FileHistoryUiProperties COLUMN_ORDER: Author, Date, then Subject in a File History tab.
  const authorAndDate = `${state.showAuthorColumn ? `<div class="col-author${isMyCommit(commit) ? " my-commit" : ""}" style="width:${state.columnWidths.author}px;min-width:${state.columnWidths.author}px" title="${escapeHtml(author)}">
        ${highlightText(author, searchQ)}
      </div>` : ""}
      ${state.showDateColumn ? `<div class="col-date" style="width:${state.columnWidths.date}px;min-width:${state.columnWidths.date}px">${date}</div>` : ""}`;

  return `
    <div class="${rowClasses}" id="${escapeHtml(commitRowId(commit))}"
      data-hash="${commit.hash}" data-root="${escapeHtml(commit.root ?? "")}"
      role="option" aria-selected="${isSelected || isRowMultiSelected(commit) ? "true" : "false"}"
      style="position: absolute; top: ${y}px; height: ${ROW_HEIGHT}px; left: 0; right: 0;">
      ${renderRootCell(commit, _index)}
      ${state.fileHistoryMode ? authorAndDate : ""}
      <div class="col-subject">
        <span class="subject-graph" style="width:${graphWidth}px">${graphSvg}</span>
        ${state.labelsLeftAligned ? refTags : ""}
        ${sigBadge}
        <span class="commit-subject" title="${escapeHtml(commit.subject)}">${highlightText(commit.subject, searchQ)}</span>
        ${state.labelsLeftAligned ? "" : refTags}
      </div>
      ${state.fileHistoryMode ? "" : authorAndDate}
      ${state.showHashColumn ? `<div class="col-hash" style="width:${state.columnWidths.hash}px;min-width:${state.columnWidths.hash}px">${highlightText(commit.shortHash, searchQ)}</div>` : ""}
    </div>
  `;
}

/**
 * VcsLogRootColumn (NewUiRootCellRenderer): a stripe in the root's color, its
 * runs rounded at their ends (RepositoryColorStripe), or the root's name when
 * Show Root Names is on; the tooltip names the root.
 */
function renderRootCell(commit: CommitInfo, index: number): string {
  if (state.logRoots.length <= 1) return "";
  const root = state.logRoots.find((candidate) => candidate.path === commit.root);
  const sameRoot = (other?: CommitInfo) => !!other && other.root === commit.root;
  const segment = rootStripeSegment(sameRoot(state.commits[index - 1]), sameRoot(state.commits[index + 1]));
  // vcs.log.click.to.expand/collapse.paths.column.tooltip
  const tooltip = `${commit.root ?? ""}\n${state.showRootNames ? "Click to collapse" : "Click to expand"}`;
  return `<div class="col-root${state.showRootNames ? " with-names" : ""}" data-root-cell title="${escapeHtml(tooltip)}" style="width:${rootColumnWidth()}px">${state.showRootNames
    ? `<span class="root-name repo-color-bg-${(root?.color ?? 0) % 14}">${escapeHtml(root?.name ?? "")}</span>`
    : `<span class="root-stripe ${segment} repo-color-bg-${(root?.color ?? 0) % 14}"></span>`}</div>`;
}

/** RootCellRenderer: NEW_UI_ROOT_INDICATOR_WIDTH, or the longest name (up to ROOT_NAME_MAX_WIDTH). */
function rootColumnWidth(): number {
  if (!state.showRootNames) return 10;
  const longest = Math.max(...state.logRoots.map((root) => measureTextWidth(root.name, 12)));
  return Math.min(300, Math.ceil(longest) + 16);
}

/** RepositoryColorStripe.resolveSegment */
function rootStripeSegment(samePrev: boolean, sameNext: boolean): "start" | "middle" | "end" | "single" {
  if (samePrev && sameNext) return "middle";
  if (!samePrev && !sameNext) return "single";
  return samePrev ? "end" : "start";
}

// ── Branches pane (IntelliJ BranchesDashboard: BranchesTree.kt, BranchesTreeModel.kt) ──

type BranchRefKind = "local" | "remote" | "tag";

type BranchesNode = {
  key: string;
  kind: "head" | "top" | "remote-group" | "group" | "ref" | "repository";
  /** BranchNodeDescriptor.Repository and the refs under it: the repository root. */
  root?: string;
  label: string;
  /** FilteringBranchesTreeBase.getText: the full ref name or the remote name. */
  searchText?: string;
  refKind?: BranchRefKind;
  refName?: string;
  remoteName?: string;
  branch?: BranchInfo;
  tag?: TagInfo;
  current?: boolean;
  favorite?: boolean;
  hasFavorites?: boolean;
  children?: BranchesNode[];
  /** Not grouped by repository: the repositories having the ref (RefInfo.repositories). */
  repos?: string[];
};

/** group.Git.HEAD.Branch.Filter.title */
const HEAD_NODE_LABEL = "HEAD (Current Branch)";
const BRANCHES_TOP_LABELS: Record<BranchRefKind, string> = { local: "Local", remote: "Remote", tag: "Tags" };

const branchesPane = {
  favorites: { local: [] as string[], remote: [] as string[], tag: [] as string[] },
  /** BranchesDashboardController.showOnlyMy and the branches found "my" (null while calculating). */
  showOnlyMy: false,
  myBranches: null as Set<string> | null,
  worktrees: [] as WorktreeInfo[],
  workspaceRoot: "",
  /** BranchesDashboardTreeSelectionHandler.SelectionAction ("On Single Click"). */
  selectionAction: (persistedUiState.branchesSelectionAction ?? "") as "" | "filter" | "navigate",
  groupByDirectory: persistedUiState.branchesGroupByDirectory !== false,
  showTags: persistedUiState.branchesShowTags !== false,
  /** GroupingKey.GROUPING_BY_REPOSITORY: off by default, offered with several repositories. */
  groupByRepository: persistedUiState.branchesGroupByRepository === true,
  /** The refs of every root of a log of several roots (branches-loaded `repositories`). */
  repositories: [] as Array<{ root: string; branches: BranchInfo[]; tags: TagInfo[]; current: string }>,
  selectedKeys: new Set<string>(state.selectedBranch ? [state.selectedBranch] : []),
  anchorKey: state.selectedBranch,
  nodesByKey: new Map<string, BranchesNode>(),
  parentByKey: new Map<string, string>(),
  lastPattern: "",
  pendingEditRemote: "",
};

function getBranchesPanePersistedState(): Pick<
  PersistedLogUiState,
  "branchesSelectionAction" | "branchesGroupByDirectory" | "branchesShowTags" | "branchesGroupByRepository"
> {
  return {
    branchesSelectionAction: branchesPane.selectionAction,
    branchesGroupByDirectory: branchesPane.groupByDirectory,
    branchesShowTags: branchesPane.showTags,
    branchesGroupByRepository: branchesPane.groupByRepository,
  };
}

const branchNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** BranchTreeNodeComparator: current, favorites, groups with favorites, groups, the rest. */
function branchNodeWeight(node: BranchesNode): number {
  if (node.kind === "ref" && node.current) return 0;
  if (node.kind === "ref" && node.favorite) return 1;
  if (node.kind === "group" && node.hasFavorites) return 2;
  if (node.kind === "group") return 3;
  return 4;
}

function compareBranchNodes(a: BranchesNode, b: BranchesNode): number {
  return branchNodeWeight(a) - branchNodeWeight(b) ||
    branchNameCollator.compare(a.label, b.label) ||
    (a.label < b.label ? -1 : a.label > b.label ? 1 : 0);
}

function isFavoriteRef(kind: BranchRefKind, name: string): boolean {
  return branchesPane.favorites[kind].includes(name);
}

function isCurrentRef(kind: BranchRefKind, name: string): boolean {
  if (kind === "local") return name === state.currentBranch;
  // GitRepository.isCurrentTag: a tag is current when HEAD is detached on it.
  if (kind === "tag" && state.currentBranch === "HEAD") {
    const tag = state.tags.find((candidate) => candidate.name === name);
    const head = state.commits.find((commit) => commit.refs.some((ref) => ref.type === "head"));
    return Boolean(tag && head && head.hash === tag.hash);
  }
  return false;
}

function makeRefNode(kind: BranchRefKind, refName: string, label: string, branch?: BranchInfo, tag?: TagInfo): BranchesNode {
  const merged = groupingRoot === undefined ? mergedRefRoots?.get(`${kind}:${refName}`) : undefined;
  if (merged) {
    // BranchesDashboardUtil.getLocalBranches: one node per name for all repositories; current in any of them.
    // Its actions run in the repository of the Log when it has the ref, else in the first one having it.
    const root = merged.includes(branchesPane.workspaceRoot) ? branchesPane.workspaceRoot : merged[0];
    return {
      key: `ref:${kind}:${refName}`,
      kind: "ref",
      label,
      searchText: refName,
      refKind: kind,
      refName,
      branch,
      tag,
      current: kind === "local" && branchesPane.repositories.some((repository) => merged.includes(repository.root) && repository.current === refName),
      favorite: isFavoriteRef(kind, refName),
      root,
      repos: merged,
    };
  }
  const root = groupingRoot;
  const repository = root !== undefined ? branchesPane.repositories.find((candidate) => candidate.root === root) : undefined;
  return {
    key: root !== undefined ? `ref:${kind}:${root}:${refName}` : `ref:${kind}:${refName}`,
    kind: "ref",
    label,
    searchText: refName,
    refKind: kind,
    refName,
    branch,
    tag,
    // GitRepository.isCurrentBranch of the node's repository.
    current: repository ? kind === "local" && repository.current === refName : isCurrentRef(kind, refName),
    favorite: isFavoriteRef(kind, refName),
    ...(root !== undefined ? { root } : {}),
  };
}

/** The repository whose refs buildBranchTree is building (Group by Repository). */
let groupingRoot: string | undefined;
/** Not grouped, several repositories: the repositories of each "kind:name" ref. */
let mergedRefRoots: Map<string, string[]> | undefined;

/** BranchesDashboardUtil.getLocalBranches / getRemoteBranches / getTags: the refs of all repositories by name. */
function mergedRepositoryRefs(): { branches: BranchInfo[]; tags: TagInfo[]; roots: Map<string, string[]> } {
  const roots = new Map<string, string[]>();
  const branches = new Map<string, BranchInfo>();
  const tags = new Map<string, TagInfo>();
  const add = (key: string, root: string) => {
    const list = roots.get(key);
    if (!list) roots.set(key, [root]);
    else if (!list.includes(root)) list.push(root);
  };
  for (const repository of branchesPane.repositories) {
    for (const branch of repository.branches) {
      const kind = branch.remote ? "remote" : "local";
      if (!branches.has(`${kind}:${branch.name}`)) branches.set(`${kind}:${branch.name}`, branch);
      add(`${kind}:${branch.name}`, repository.root);
    }
    for (const tag of repository.tags) {
      if (!tags.has(tag.name)) tags.set(tag.name, tag);
      add(`tag:${tag.name}`, repository.root);
    }
  }
  return { branches: [...branches.values()], tags: [...tags.values()], roots };
}

type BranchLeaf = { path: string[]; make: (label: string) => BranchesNode };

/** NodeDescriptorsModel.groupByPrefix: one folder per path segment, recursively. */
function buildDirectoryNodes(leaves: BranchLeaf[], parentKey: string, depth = 0): BranchesNode[] {
  const nodes: BranchesNode[] = [];
  const groups = new Map<string, BranchLeaf[]>();
  for (const leaf of leaves) {
    const segment = leaf.path[depth];
    if (depth >= leaf.path.length - 1) {
      nodes.push(leaf.make(segment));
    } else {
      const group = groups.get(segment);
      if (group) group.push(leaf);
      else groups.set(segment, [leaf]);
    }
  }
  for (const [segment, groupLeaves] of groups) {
    const key = `${parentKey}/dir:${segment}`;
    const children = buildDirectoryNodes(groupLeaves, key, depth + 1);
    nodes.push({
      key,
      kind: "group",
      label: segment,
      children,
      hasFavorites: children.some((child) =>
        (child.kind === "ref" && child.favorite) || (child.kind === "group" && child.hasFavorites)),
    });
  }
  return nodes.sort(compareBranchNodes);
}

function buildRefNodes(kind: BranchRefKind, refs: Array<{ name: string; branch?: BranchInfo; tag?: TagInfo }>, parentKey: string, prefix = ""): BranchesNode[] {
  if (!branchesPane.groupByDirectory) {
    return refs.map((ref) => makeRefNode(kind, ref.name, ref.name, ref.branch, ref.tag)).sort(compareBranchNodes);
  }
  return buildDirectoryNodes(
    refs.map((ref) => ({
      path: ref.name.slice(prefix.length).split("/"),
      make: (label: string) => makeRefNode(kind, ref.name, label, ref.branch, ref.tag),
    })),
    parentKey,
  );
}

/**
 * NodeDescriptorsModel.buildTreeNodes: HEAD, then Local / Remote / Tags.
 * With "Group by Directory" remote branches go under one node per remote.
 */
function buildBranchTree(): BranchesNode[] {
  const tree: BranchesNode[] = [{ key: "head", kind: "head", label: HEAD_NODE_LABEL }];
  // Show My Branches: only BranchInfo with isMy == YES (no tags; nothing until calculated).
  const my = branchesPane.showOnlyMy ? branchesPane.myBranches ?? new Set<string>() : null;
  const pushTop = (kind: BranchRefKind, children: BranchesNode[]) => {
    if (children.length === 0) return;
    tree.push({ key: `top:${kind}`, kind: "top", refKind: kind, label: BRANCHES_TOP_LABELS[kind], children });
  };
  const kinds: BranchRefKind[] = ["local", "remote", ...(branchesPane.showTags && !my ? ["tag" as const] : [])];
  if (isGroupingByRepository()) {
    // NodeDescriptorsModel.groupByRepoAndPrefixIfApplicable: Local / Remote / Tags, then a node per repository.
    for (const kind of kinds) {
      const repositoryNodes: BranchesNode[] = [];
      for (const repository of branchesPane.repositories) {
        groupingRoot = repository.root;
        try {
          const branches = my ? repository.branches.filter((branch) => my.has(branch.name)) : repository.branches;
          const children = buildKindNodes(kind, branches, repository.tags, `repo:${kind}:${repository.root}`);
          if (children.length === 0) continue;
          const info = state.logRoots.find((root) => root.path === repository.root);
          repositoryNodes.push({
            key: `repo:${kind}:${repository.root}`,
            kind: "repository",
            label: info?.name ?? repository.root.split("/").pop() ?? repository.root,
            root: repository.root,
            children,
          });
        } finally {
          groupingRoot = undefined;
        }
      }
      pushTop(kind, repositoryNodes.sort(compareBranchNodes));
    }
    return tree;
  }
  // Several repositories, not grouped: every repository's refs, a ref of only some of them marked (BranchesTree).
  const merged = branchesPane.repositories.length > 1 ? mergedRepositoryRefs() : undefined;
  mergedRefRoots = merged?.roots;
  try {
    for (const kind of kinds) {
      const allBranches = merged?.branches ?? state.branches;
      const branchesShown = my ? allBranches.filter((branch) => my.has(branch.name)) : allBranches;
      pushTop(kind, buildKindNodes(kind, branchesShown, merged?.tags ?? state.tags, `top:${kind}`));
    }
  } finally {
    mergedRefRoots = undefined;
  }
  return tree;
}

/** "Group by Repository" applies to a log of several roots. */
function isGroupingByRepository(): boolean {
  return branchesPane.groupByRepository && branchesPane.repositories.length > 1;
}

/** NodeDescriptorsModel.groupByPrefixAndRemoteIfApplicable for one kind of refs. */
function buildKindNodes(kind: BranchRefKind, branches: BranchInfo[], tags: TagInfo[], parentKey: string): BranchesNode[] {
  if (kind === "tag") return buildRefNodes("tag", tags.map((tag) => ({ name: tag.name, tag })), parentKey);
  if (kind === "local") {
    return buildRefNodes("local", branches.filter((branch) => !branch.remote).map((branch) => ({ name: branch.name, branch })), parentKey);
  }
  const remoteBranches = branches.filter((branch) => Boolean(branch.remote));
  if (branchesPane.groupByDirectory) {
    const byRemote = new Map<string, BranchInfo[]>();
    for (const branch of remoteBranches) {
      const remote = branch.remote!;
      const list = byRemote.get(remote);
      if (list) list.push(branch);
      else byRemote.set(remote, [branch]);
    }
    const remoteGroups: BranchesNode[] = [];
    for (const [remote, remoteGroupBranches] of byRemote) {
      const key = groupingRoot !== undefined ? `${parentKey}/remote:${remote}` : `remote:${remote}`;
      remoteGroups.push({
        key,
        kind: "remote-group",
        label: remote,
        searchText: remote,
        remoteName: remote,
        ...(groupingRoot !== undefined ? { root: groupingRoot } : {}),
        children: buildRefNodes("remote", remoteGroupBranches.map((branch) => ({ name: branch.name, branch })), key, `${remote}/`),
      });
    }
    return remoteGroups.sort(compareBranchNodes);
  }
  return buildRefNodes("remote", remoteBranches.map((branch) => ({ name: branch.name, branch })), parentKey);
}

// ── Speed search (BranchesTreeMatcher: "*word" per space separated word) ──

type BranchMatchRange = [number, number];

function isBranchWordStart(text: string, index: number): boolean {
  if (index === 0) return true;
  const previous = text[index - 1];
  const char = text[index];
  if (!/[A-Za-z0-9]/.test(previous)) return true;
  if (/[a-z]/.test(previous) && /[A-Z]/.test(char)) return true;
  return /[A-Za-z]/.test(previous) && /[0-9]/.test(char);
}

/**
 * MinusculeMatcher for "*word", case-insensitive: the first fragment may
 * start anywhere, later fragments continue it or start a new word.
 */
function matchBranchWord(text: string, word: string): BranchMatchRange[] | null {
  const lowerText = text.toLowerCase();
  const pattern = word.toLowerCase();
  if (!pattern) return [];
  const match = (patternIndex: number, from: number, first: boolean): BranchMatchRange[] | null => {
    if (patternIndex === pattern.length) return [];
    for (let index = from; index < lowerText.length; index++) {
      if (lowerText[index] !== pattern[patternIndex]) continue;
      if (!first && !isBranchWordStart(text, index)) continue;
      let length = 1;
      while (
        patternIndex + length < pattern.length &&
        index + length < lowerText.length &&
        lowerText[index + length] === pattern[patternIndex + length]
      ) length++;
      for (let fragment = length; fragment >= 1; fragment--) {
        const rest = match(patternIndex + fragment, index + fragment, false);
        if (rest) return [[index, index + fragment], ...rest];
      }
    }
    return null;
  };
  return match(0, 0, true);
}

/** BranchesTreeMatcher: any word may match; the longest match wins. */
function matchBranchText(text: string, pattern: string): BranchMatchRange[] | null {
  const words = pattern.split(" ").map((word) => word.trim()).filter(Boolean);
  if (words.length === 0) return [];
  let best: BranchMatchRange[] | null = null;
  const total = (ranges: BranchMatchRange[]) => ranges.reduce((sum, [start, end]) => sum + end - start, 0);
  for (const word of words) {
    const ranges = matchBranchWord(text, word);
    if (ranges && (!best || total(ranges) > total(best))) best = ranges;
  }
  return best;
}

function branchMatchDegree(text: string, pattern: string, ranges: BranchMatchRange[]): number {
  let degree = ranges.reduce((sum, [start, end]) => sum + (end - start) * 10, 0) - ranges.length;
  if (ranges[0]?.[0] === 0) degree += 100;
  if (text.toLowerCase() === pattern.trim().toLowerCase()) degree += 1000;
  return degree - text.length / 1000;
}

function filterBranchNodes(nodes: BranchesNode[], pattern: string): BranchesNode[] {
  const result: BranchesNode[] = [];
  for (const node of nodes) {
    if (node.kind === "head") {
      // Nodes without text always match (FilteringBranchesTreeBase.getText).
      result.push(node);
    } else if (node.kind === "ref") {
      if (matchBranchText(node.searchText ?? node.label, pattern)) result.push(node);
    } else {
      const children = filterBranchNodes(node.children ?? [], pattern);
      if (children.length > 0) result.push({ ...node, children });
    }
  }
  return result;
}

function highlightBranchLabel(label: string, pattern: string): string {
  if (!pattern.trim()) return escapeHtml(label);
  const ranges = matchBranchText(label, pattern);
  if (!ranges || ranges.length === 0) return escapeHtml(label);
  let html = "";
  let position = 0;
  for (const [start, end] of ranges) {
    html += escapeHtml(label.slice(position, start));
    html += `<span class="branch-search-hit">${escapeHtml(label.slice(start, end))}</span>`;
    position = end;
  }
  return html + escapeHtml(label.slice(position));
}

// ── Rendering ──

function renderBranchesPane(): string {
  const hidden = !state.refsVisible || state.fileHistoryMode;
  const stripe = hidden && !state.fileHistoryMode
    ? `<button class="branches-stripe" id="branches-stripe" title="Branches" aria-label="Show Branches"><span class="codicon codicon-chevron-right"></span><span class="branches-stripe-text">Branches</span></button>`
    : "";
  return `${stripe}
        <aside class="branch-panel" id="branch-panel" style="${refsPanelStyle(getRefsSplitProportion())}">
          <div class="branches-toolbar" id="branches-toolbar" role="toolbar" aria-orientation="vertical" aria-label="Branches pane actions">
            <button class="icon-btn" data-branches-action="hide" title="Hide Git Branches"><span class="codicon codicon-chevron-left"></span></button>
            <span class="branches-toolbar-separator" role="separator"></span>
            <button class="icon-btn" data-branches-action="new-branch" title="New Branch"><span class="codicon codicon-add"></span></button>
            <button class="icon-btn" data-branches-action="update" title="Update Selected"><span class="codicon codicon-arrow-down"></span></button>
            <button class="icon-btn" data-branches-action="delete" title="Delete Branch"><span class="codicon codicon-trash"></span></button>
            <button class="icon-btn" data-branches-action="compare" title="Compare with Current"><span class="codicon codicon-diff"></span></button>
            <button class="icon-btn${branchesPane.showOnlyMy ? " selected" : ""}" data-branches-action="my-branches" aria-pressed="${branchesPane.showOnlyMy}" title="Show My Branches&#10;A branch is 'My' if all exclusive commits of this branch are made by 'me', i.e. by current Git author."><span class="codicon codicon-search"></span></button>
            <button class="icon-btn" data-branches-action="fetch" title="Fetch"><span class="codicon codicon-repo-fetch"></span></button>
            <button class="icon-btn" data-branches-action="favorite" title="Mark/Unmark As Favorite"><span class="codicon codicon-star-empty"></span></button>
            <button class="icon-btn" data-branches-action="navigate" title="Navigate Log to Selected Branch Head"><span class="codicon codicon-target"></span></button>
            <span class="branches-toolbar-separator" role="separator"></span>
            <button class="icon-btn" data-branches-action="settings" title="Branches Pane Settings" aria-haspopup="menu"><span class="codicon codicon-gear"></span></button>
            <button class="icon-btn" data-branches-action="group-by" title="Group By" aria-haspopup="menu"><span class="codicon codicon-group-by-ref-type"></span></button>
            <button class="icon-btn" data-branches-action="expand-all" title="Expand All"><span class="codicon codicon-expand-all"></span></button>
            <button class="icon-btn" data-branches-action="collapse-all" title="Collapse All"><span class="codicon codicon-collapse-all"></span></button>
          </div>
          <div class="branches-main">
            <div class="refs-toolbar" title="${escapeHtml(getPanelSubtitle())}">
              <div class="refs-search-wrap" id="branch-search-wrap">
                <span class="codicon codicon-search"></span>
                <input type="text" class="refs-search" id="branch-search"
                  aria-label="Git branches search" placeholder="Branch or tag" value="${escapeHtml(state.branchSearchText)}">
              </div>
            </div>
            <div class="branch-tree" id="branch-tree" role="tree" aria-multiselectable="true" aria-label="Git branches"></div>
          </div>
        </aside>`;
}

function renderBranchTree(): void {
  const container = document.getElementById("branch-tree");
  if (!container) return;
  const previouslyFocused = document.activeElement instanceof HTMLElement &&
    container.contains(document.activeElement)
    ? document.activeElement.closest<HTMLElement>(".tree-node-label")
    : null;
  const previouslyFocusedKey = previouslyFocused?.dataset.nodeKey;

  const pattern = state.branchSearchText.trim();
  const fullTree = buildBranchTree();
  const tree = pattern ? filterBranchNodes(fullTree, pattern) : fullTree;
  indexBranchNodes(tree);
  const patternChanged = pattern !== branchesPane.lastPattern;
  branchesPane.lastPattern = pattern;
  if (pattern && patternChanged) selectBestBranchMatch(pattern);
  // Drop selected nodes that no longer exist (deleted refs, filtered out).
  for (const key of Array.from(branchesPane.selectedKeys)) {
    if (!branchesPane.nodesByKey.has(key)) branchesPane.selectedKeys.delete(key);
  }

  container.innerHTML = tree.map((node) => renderTreeNode(node, 0, pattern)).join("");
  document.getElementById("branch-search-wrap")?.classList.toggle(
    "no-hits",
    Boolean(pattern) && !tree.some((node) => node.kind !== "head"),
  );

  const visibleLabels = getVisibleBranchTreeLabels(container);
  const restoredLabel = previouslyFocusedKey
    ? visibleLabels.find((label) => label.dataset.nodeKey === previouslyFocusedKey)
    : undefined;
  updateBranchTreeAccessibility(container, restoredLabel);
  if (previouslyFocused && restoredLabel) restoredLabel.focus();
  if (pattern && patternChanged) {
    container.querySelector<HTMLElement>(".tree-node-label.selected")?.scrollIntoView({ block: "nearest" });
  }
  updateBranchesToolbarState();

  container.querySelectorAll<HTMLElement>(".tree-node-label").forEach((label) => {
    label.addEventListener("click", (e) => {
      e.stopPropagation();
      const event = e as MouseEvent;
      if (event.metaKey || event.ctrlKey) {
        toggleBranchSelection(label);
      } else if (event.shiftKey) {
        extendBranchSelectionTo(label);
      } else {
        selectBranchTreeLabel(label);
      }
      applyBranchSelectionAction(label);
    });
    label.addEventListener("dblclick", (e) => {
      e.preventDefault();
      if (label.dataset.nodeType === "group") {
        toggleBranchTreeNode(label.closest(".tree-node") as HTMLElement | null);
      } else {
        activateBranchTreeLabel(label);
      }
    });
    label.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!branchesPane.selectedKeys.has(label.dataset.nodeKey ?? "")) selectBranchTreeLabel(label);
      else focusBranchTreeLabel(label);
      showBranchesSelectionMenu((e as MouseEvent).clientX, (e as MouseEvent).clientY);
    });
  });

  container.querySelectorAll(".tree-toggle").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleBranchTreeNode((el as HTMLElement).closest(".tree-node") as HTMLElement | null);
    });
  });

  container.onkeydown = (e: KeyboardEvent) => {
    const labels = getVisibleBranchTreeLabels(container);
    if (labels.length === 0) return;
    const focused = document.activeElement instanceof HTMLElement
      ? labels.indexOf(document.activeElement)
      : -1;
    const selected = labels.findIndex((label) => label.classList.contains("selected"));
    const current = focused >= 0 ? focused : selected;
    const mod = e.metaKey || e.ctrlKey;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const delta = e.key === "ArrowDown" ? 1 : -1;
      const next = Math.max(0, Math.min(labels.length - 1, current < 0 ? 0 : current + delta));
      if (e.shiftKey) extendBranchSelectionTo(labels[next]);
      else selectBranchTreeLabel(labels[next]);
      applyBranchSelectionAction(labels[next]);
      labels[next].scrollIntoView({ block: "nearest" });
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      const next = e.key === "Home" ? 0 : labels.length - 1;
      selectBranchTreeLabel(labels[next]);
      labels[next].scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter" && current >= 0) {
      // Git.Log.Branches.Change.Branch.Filter (Enter / double-click).
      e.preventDefault();
      if (labels[current].dataset.nodeType === "group") {
        toggleBranchTreeNode(labels[current].closest(".tree-node") as HTMLElement | null);
      } else {
        activateBranchTreeLabel(labels[current]);
      }
    } else if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && current >= 0) {
      const label = labels[current];
      const node = label.closest(".tree-node") as HTMLElement | null;
      const isGroup = label.dataset.nodeType === "group";
      const isCollapsed = node?.classList.contains("collapsed") ?? false;
      e.preventDefault();
      if (e.key === "ArrowRight") {
        if (isGroup && isCollapsed) toggleBranchTreeNode(node);
        else if (isGroup && labels[current + 1]) selectBranchTreeLabel(labels[current + 1]);
      } else if (isGroup && !isCollapsed) {
        toggleBranchTreeNode(node);
      } else {
        const parentKey = branchesPane.parentByKey.get(label.dataset.nodeKey ?? "");
        const parent = labels.find((candidate) => candidate.dataset.nodeKey === parentKey);
        if (parent) selectBranchTreeLabel(parent);
      }
    } else if ((e.key === "Delete" && !mod) || (e.key === "Backspace" && e.metaKey)) {
      // DeleteBranchAction: SafeDelete / EditorDeleteToLineStart shortcuts.
      e.preventDefault();
      runBranchesToolbarAction("delete");
    } else if (e.key === "F2" && !mod && !e.altKey && !e.shiftKey && current >= 0) {
      // Git.Rename.Local.Branch (F2, promoted by GitBranchesTreeActionPromoter): one local branch.
      e.preventDefault();
      const key = labels[current].dataset.nodeKey ?? "";
      const node = branchesPane.nodesByKey.get(key);
      const branch = node?.branch;
      if (branchesPane.selectedKeys.size <= 1 && branch && !branch.remote) {
        vscode.postMessage({ type: "rename-branch-dialog", name: branch.name });
      }
    } else if (mod && e.key.toLowerCase() === "d") {
      // ShowBranchDiffAction: Diff.ShowDiff shortcut.
      e.preventDefault();
      runBranchesToolbarAction("compare");
    } else if (mod && e.key.toLowerCase() === "f") {
      e.preventDefault();
      document.getElementById("branch-search")?.focus();
    } else if ((e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) && current >= 0) {
      e.preventDefault();
      const rect = labels[current].getBoundingClientRect();
      showBranchesSelectionMenu(rect.left + 12, rect.bottom);
    } else if (e.key.length === 1 && !mod && !e.altKey && e.key !== " ") {
      // Typing in the tree starts the speed search in the search field.
      e.preventDefault();
      const input = document.getElementById("branch-search") as HTMLInputElement | null;
      if (!input) return;
      input.focus();
      input.value += e.key;
      input.dispatchEvent(new Event("input"));
    }
  };
}

function indexBranchNodes(nodes: BranchesNode[], parentKey = ""): void {
  if (!parentKey) {
    branchesPane.nodesByKey.clear();
    branchesPane.parentByKey.clear();
  }
  for (const node of nodes) {
    branchesPane.nodesByKey.set(node.key, node);
    if (parentKey) branchesPane.parentByKey.set(node.key, parentKey);
    if (node.children) indexBranchNodes(node.children, node.key);
  }
}

/** BranchesFilteringSpeedSearch.updateSelection: select the best match. */
function selectBestBranchMatch(pattern: string): void {
  let best: { key: string; degree: number } | null = null;
  const lead = branchesPane.nodesByKey.get(state.selectedBranch);
  const degreeOf = (node: BranchesNode): number | null => {
    if (node.kind !== "ref") return null;
    const text = node.searchText ?? node.label;
    const ranges = matchBranchText(text, pattern);
    return ranges ? branchMatchDegree(text, pattern, ranges) : null;
  };
  for (const node of branchesPane.nodesByKey.values()) {
    const degree = degreeOf(node);
    if (degree !== null && (!best || degree > best.degree)) best = { key: node.key, degree };
  }
  if (!best) return;
  const leadDegree = lead ? degreeOf(lead) : null;
  if (leadDegree !== null && leadDegree >= best.degree) return;
  branchesPane.selectedKeys = new Set([best.key]);
  branchesPane.anchorKey = best.key;
  state.selectedBranch = best.key;
  persistUiState();
}

function getVisibleBranchTreeLabels(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(".tree-node-label"),
  ).filter((label) => !label.closest(".tree-children.hidden"));
}

function updateBranchTreeAccessibility(
  container: HTMLElement,
  preferredFocus?: HTMLElement,
): void {
  const labels = Array.from(
    container.querySelectorAll<HTMLElement>(".tree-node-label"),
  );
  labels.forEach((label) => {
    const selected = branchesPane.selectedKeys.has(label.dataset.nodeKey ?? "");
    label.classList.toggle("selected", selected);
    label.setAttribute("aria-selected", selected ? "true" : "false");
    label.tabIndex = -1;
  });

  const visibleLabels = getVisibleBranchTreeLabels(container);
  const leadLabel = visibleLabels.find((label) => label.dataset.nodeKey === state.selectedBranch);
  const rovingLabel = preferredFocus && visibleLabels.includes(preferredFocus)
    ? preferredFocus
    : leadLabel || visibleLabels.find((label) => label.classList.contains("selected")) || visibleLabels[0];
  if (rovingLabel) rovingLabel.tabIndex = 0;
}

function focusBranchTreeLabel(label: HTMLElement): void {
  const container = label.closest<HTMLElement>(".branch-tree");
  if (!container) return;
  updateBranchTreeAccessibility(container, label);
  label.focus();
}

function setBranchSelection(keys: string[], lead: string): void {
  branchesPane.selectedKeys = new Set(keys);
  state.selectedBranch = lead;
  persistUiState();
  updateBranchesToolbarState();
}

function selectBranchTreeLabel(label: HTMLElement): void {
  const key = label.dataset.nodeKey;
  if (!key) return;
  branchesPane.anchorKey = key;
  setBranchSelection([key], key);
  focusBranchTreeLabel(label);
}

function toggleBranchSelection(label: HTMLElement): void {
  const key = label.dataset.nodeKey;
  if (!key) return;
  const keys = new Set(branchesPane.selectedKeys);
  if (keys.has(key)) keys.delete(key);
  else keys.add(key);
  branchesPane.anchorKey = key;
  setBranchSelection(Array.from(keys), key);
  focusBranchTreeLabel(label);
}

function extendBranchSelectionTo(label: HTMLElement): void {
  const container = label.closest<HTMLElement>(".branch-tree");
  const key = label.dataset.nodeKey;
  if (!container || !key) return;
  const labels = getVisibleBranchTreeLabels(container);
  const anchorIndex = labels.findIndex((candidate) => candidate.dataset.nodeKey === branchesPane.anchorKey);
  const targetIndex = labels.indexOf(label);
  if (anchorIndex < 0 || targetIndex < 0) {
    selectBranchTreeLabel(label);
    return;
  }
  const [from, to] = anchorIndex < targetIndex ? [anchorIndex, targetIndex] : [targetIndex, anchorIndex];
  setBranchSelection(labels.slice(from, to + 1).map((candidate) => candidate.dataset.nodeKey!).filter(Boolean), key);
  focusBranchTreeLabel(label);
}

/** BranchesTreeSelection.selectedBranchFilters (HEAD and refs). */
function getSelectedBranchFilters(): string[] {
  const filters: string[] = [];
  for (const key of branchesPane.selectedKeys) {
    const node = branchesPane.nodesByKey.get(key);
    if (node?.kind === "head") filters.push("HEAD");
    else if (node?.kind === "ref" && node.refName) filters.push(node.refName);
  }
  return filters;
}

/** Git.Log.Branches.Change.Branch.Filter / UpdateBranchFilterInLogAction. */
function activateBranchTreeLabel(label: HTMLElement): void {
  if (!branchesPane.selectedKeys.has(label.dataset.nodeKey ?? "")) selectBranchTreeLabel(label);
  updateLogBranchFilterFromSelection();
}

/** VcsLogFilterUiEx.filterBy(branches): the selected HEAD/refs replace the branch filter. */
function updateLogBranchFilterFromSelection(): void {
  const branches = getSelectedBranchFilters();
  if (branches.length === 0) return;
  state.filter.branch = branches;
  vscode.postMessage({ type: "fetch-log", filter: state.filter });
  render();
}

/** BranchesDashboardTreeController selection listener ("On Single Click"). */
function applyBranchSelectionAction(label: HTMLElement): void {
  if (label.dataset.nodeType === "group") return;
  if (branchesPane.selectionAction === "filter") updateLogBranchFilterFromSelection();
  else if (branchesPane.selectionAction === "navigate" && branchesPane.selectedKeys.size === 1) navigateLogToSelectedRef();
}

function getBranchNodeHash(node: BranchesNode | undefined): string | undefined {
  if (!node) return undefined;
  if (node.kind === "head") {
    return state.branches.find((branch) => !branch.remote && branch.name === state.currentBranch)?.lastCommitHash ??
      state.commits.find((commit) => commit.refs.some((ref) => ref.type === "head"))?.hash;
  }
  return node.branch?.lastCommitHash ?? node.tag?.hash;
}

/** NavigateLogToSelectedBranchAction: jump to the selected branch head. */
function navigateLogToSelectedRef(): void {
  const node = branchesPane.nodesByKey.get(state.selectedBranch);
  const hash = getBranchNodeHash(node);
  if (!hash) return;
  // Group by Repository: the ref's repository's row.
  goToCommit(hash, node?.root);
}

function toggleBranchTreeNode(node: HTMLElement | null): void {
  if (!node) return;
  const key = node.dataset.nodeKey;
  if (!key) return;
  state.expandedBranchKeys[key] = node.classList.contains("collapsed");
  persistUiState();
  renderBranchTree();
}

function setAllBranchNodesExpanded(expanded: boolean): void {
  const visit = (nodes: BranchesNode[]) => {
    for (const node of nodes) {
      if (node.children?.length) {
        state.expandedBranchKeys[node.key] = expanded;
        visit(node.children);
      }
    }
  };
  visit(buildBranchTree());
  persistUiState();
  renderBranchTree();
}

function getBranchNodeIcon(node: BranchesNode): string {
  // GitBranchesTreeIconProvider: current label, favorite star, branch, tag label, folder.
  switch (node.kind) {
    case "head":
      return "";
    case "top":
      return "";
    case "group":
    case "remote-group":
      return '<span class="tree-icon codicon codicon-folder group-icon" aria-hidden="true"></span>';
    case "repository": {
      // VcsRepositoryIconsProvider: the repository's color.
      const color = state.logRoots.find((root) => root.path === node.root)?.color ?? 0;
      return `<span class="tree-icon repository-node-icon repo-color-bg-${color}" aria-hidden="true"></span>`;
    }
    case "ref":
      if (node.current) return '<span class="tree-icon codicon codicon-tag current-ref-icon" aria-hidden="true"></span>';
      if (node.favorite) return '<span class="tree-icon codicon codicon-star-full favorite-ref-icon" aria-hidden="true"></span>';
      if (node.refKind === "tag") return '<span class="tree-icon codicon codicon-tag ref-icon" aria-hidden="true"></span>';
      return '<span class="tree-icon codicon codicon-git-branch ref-icon" aria-hidden="true"></span>';
  }
}

function renderTreeNode(node: BranchesNode, depth: number, pattern: string): string {
  const indent = depth * 14;
  const hasChildren = Boolean(node.children && node.children.length > 0);
  const isExpanded = pattern ? true : state.expandedBranchKeys[node.key] ?? true;
  const isCollapsed = hasChildren && !isExpanded;
  const selected = branchesPane.selectedKeys.has(node.key);
  const nodeType = node.kind === "head"
    ? "head"
    : node.kind === "ref"
      ? node.refKind
      : "group";
  const groupKind = node.kind === "top" ? "top" : node.kind === "remote-group" ? "remote" : node.kind === "group" ? "dir" : node.kind === "repository" ? "repository" : "";
  const dataBranch = node.kind === "head" ? "HEAD" : node.refName ?? node.remoteName ?? node.label;
  const tracking = node.branch && !node.branch.remote ? renderTrackingProgress(node.branch) : "";
  const tooltip = node.branch && !node.branch.remote ? getTrackingTooltip(node.branch) : "";
  const label = node.kind === "ref" || node.kind === "remote-group"
    ? highlightBranchLabel(node.label, pattern)
    : escapeHtml(node.label);

  let html = `
    <div class="tree-node ${isCollapsed ? "collapsed" : ""}" data-node-key="${escapeHtml(node.key)}" role="none" style="padding-left: ${indent}px;">
      ${hasChildren ? `<span class="tree-toggle codicon ${isCollapsed ? "codicon-chevron-right" : "codicon-chevron-down"}"></span>` : '<span class="tree-spacer"></span>'}
      <span class="tree-node-label ${selected ? "selected" : ""}"
        data-branch="${escapeHtml(dataBranch)}" data-node-key="${escapeHtml(node.key)}"
        data-node-type="${nodeType}"${groupKind ? ` data-group-kind="${groupKind}"` : ""}${node.refKind ? ` data-ref-kind="${node.refKind}"` : ""}
        tabindex="-1" role="treeitem" aria-level="${depth + 1}" aria-selected="${selected ? "true" : "false"}"${hasChildren ? ` aria-expanded="${!isCollapsed}"` : ""}${tooltip ? ` title="${escapeHtml(tooltip)}"` : ""}>
        ${getBranchNodeIcon(node)}
        <span class="tree-node-name">${label}</span>${node.repos && node.repos.length < branchesPane.repositories.length ? `<span class="tree-node-repos"> (${escapeHtml(node.repos.map((root) => getRepositoryName(root)).join(", "))})</span>` : ""}
        ${tracking}
      </span>
    </div>
  `;

  if (hasChildren) {
    html += `<div class="tree-children ${isCollapsed ? "hidden" : ""}" role="group">`;
    for (const child of node.children!) {
      html += renderTreeNode(child, depth + 1, pattern);
    }
    html += "</div>";
  }

  return html;
}

// ── Toolbar (BranchesDashboardTreeComponent.createActionGroup) ──

type BranchesToolbarAction =
  | "hide" | "new-branch" | "update" | "delete" | "compare" | "fetch"
  | "favorite" | "navigate" | "settings" | "group-by" | "expand-all" | "collapse-all" | "my-branches";

function getSelectedBranchNodes(): BranchesNode[] {
  return Array.from(branchesPane.selectedKeys)
    .map((key) => branchesPane.nodesByKey.get(key))
    .filter((node): node is BranchesNode => Boolean(node));
}

function getSelectedRefNodes(): BranchesNode[] {
  return getSelectedBranchNodes().filter((node) => node.kind === "ref");
}

function hasAnyRemote(): boolean {
  return state.branches.some((branch) => Boolean(branch.remote) || Boolean(branch.upstream));
}

function updateBranchesToolbarState(): void {
  const toolbar = document.getElementById("branches-toolbar");
  if (!toolbar) return;
  const nodes = getSelectedBranchNodes();
  const refs = nodes.filter((node) => node.kind === "ref");
  const branches = refs.filter((node) => node.refKind !== "tag");
  const headSelected = nodes.some((node) => node.kind === "head");
  const set = (action: BranchesToolbarAction, enabled: boolean, title?: string, visible = true) => {
    const button = toolbar.querySelector<HTMLButtonElement>(`[data-branches-action="${action}"]`);
    if (!button) return;
    button.disabled = !enabled;
    button.hidden = !visible;
    if (title) button.title = title;
  };
  set("new-branch", headSelected ? nodes.length === 1 : branches.length === 1 && nodes.length === 1);
  const updatable = branches.filter((node) => node.refKind === "local" && node.branch?.upstream);
  set("update", updatable.length > 0 && updatable.length === branches.length && branches.length === nodes.length,
    undefined, hasAnyRemote());
  // action.Git.Delete.Branch.title "Delete {0,choice,1#Branch|2#Branches}": no selection reads "Delete Branch".
  const allBranches = refs.every((node) => node.refKind !== "tag");
  set("delete",
    refs.length > 0 && refs.length === nodes.length && refs.every((node) => !node.current),
    allBranches ? (refs.length > 1 ? "Delete Branches" : "Delete Branch") : "Delete");
  set("compare", branches.some((node) => !node.current));
  set("favorite", refs.length > 0);
  set("navigate", nodes.length === 1 && Boolean(getBranchNodeHash(nodes[0])));
}

function setupBranchesToolbar(): void {
  document.querySelectorAll<HTMLButtonElement>("[data-branches-action]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      runBranchesToolbarAction(button.dataset.branchesAction as BranchesToolbarAction, button);
    });
  });
  document.getElementById("branches-stripe")?.addEventListener("click", () => {
    state.refsVisible = true;
    persistUiState();
    render();
  });
}

function runBranchesToolbarAction(action: BranchesToolbarAction, button?: HTMLElement): void {
  const toolbarButton = button ?? document.querySelector<HTMLButtonElement>(`[data-branches-action="${action}"]`);
  if (toolbarButton instanceof HTMLButtonElement && toolbarButton.disabled) return;
  const nodes = getSelectedBranchNodes();
  const refs = nodes.filter((node) => node.kind === "ref");
  switch (action) {
    case "hide":
      state.refsVisible = false;
      persistUiState();
      render();
      break;
    case "new-branch": {
      // BranchesDashboardActions.NewBranchAction: from HEAD or the selected branch.
      const branch = refs.find((node) => node.refKind !== "tag");
      if (nodes.some((node) => node.kind === "head") || !branch?.refName) {
        vscode.postMessage({ type: "create-branch-dialog" });
      } else {
        vscode.postMessage({ type: "new-branch-from-branch", from: branch.refName });
      }
      break;
    }
    case "update": {
      const names = refs.filter((node) => node.refKind === "local" && node.refName).map((node) => node.refName!);
      if (names.length === 1) vscode.postMessage({ type: "update-branch", name: names[0], strategy: "merge" });
      else if (names.length > 1) vscode.postMessage({ type: "update-branches", names });
      break;
    }
    case "delete":
      deleteSelectedRefs(refs);
      break;
    case "compare":
      for (const node of refs) {
        if (node.refKind !== "tag" && !node.current && node.refName) {
          vscode.postMessage({ type: "compare-with-current", name: node.refName });
        }
      }
      break;
    case "fetch":
      vscode.postMessage({ type: "quick-fetch" });
      break;
    case "favorite":
      for (const node of refs) {
        if (node.refKind && node.refName) {
          vscode.postMessage({ type: "toggle-branch-favorite", refType: node.refKind, name: node.refName });
        }
      }
      break;
    case "navigate":
      navigateLogToSelectedRef();
      break;
    case "my-branches":
      // BranchesDashboardActions.ShowMyBranchesAction (a toggle).
      branchesPane.showOnlyMy = !branchesPane.showOnlyMy;
      toolbarButton?.classList.toggle("selected", branchesPane.showOnlyMy);
      toolbarButton?.setAttribute("aria-pressed", String(branchesPane.showOnlyMy));
      if (branchesPane.showOnlyMy) {
        branchesPane.myBranches = null;
        vscode.postMessage({ type: "fetch-my-branches" });
      }
      renderBranchTree();
      break;
    case "settings": {
      const rect = (toolbarButton ?? document.body).getBoundingClientRect();
      showBranchesSettingsMenu(rect.right, rect.top);
      break;
    }
    case "group-by": {
      const rect = (toolbarButton ?? document.body).getBoundingClientRect();
      showBranchesGroupByMenu(rect.right, rect.top);
      break;
    }
    case "expand-all":
      setAllBranchNodesExpanded(true);
      break;
    case "collapse-all":
      setAllBranchNodesExpanded(false);
      break;
  }
}

function persistBranchesPaneSettings(): void {
  persistUiState();
  renderBranchTree();
}

/**
 * Git.Log.Branches.Grouping.Settings ("Group By"): Directory, and Repository with several
 * repositories (GroupBranchByDirectoryAction / GroupBranchByRepositoryAction of the installed IDE).
 */
function showBranchesGroupByMenu(x: number, y: number): void {
  removeContextMenu();
  showContextMenu(x, y, [
    {
      label: "Directory",
      checked: branchesPane.groupByDirectory,
      action: () => {
        branchesPane.groupByDirectory = !branchesPane.groupByDirectory;
        persistBranchesPaneSettings();
      },
    },
    ...(branchesPane.repositories.length > 1 ? [{
      label: "Repository",
      checked: branchesPane.groupByRepository,
      action: () => {
        branchesPane.groupByRepository = !branchesPane.groupByRepository;
        persistBranchesPaneSettings();
      },
    }] : []),
  ], { caption: "Group By" });
}

/** Git.Log.Branches.Settings ("Branches Pane Settings"). */
function showBranchesSettingsMenu(x: number, y: number): void {
  removeContextMenu();
  const setSelectionAction = (mode: "filter" | "navigate") => {
    branchesPane.selectionAction = branchesPane.selectionAction === mode ? "" : mode;
    persistBranchesPaneSettings();
  };
  showContextMenu(x, y, [
    { kind: "group", label: "On Single Click" },
    {
      label: "Update Branch Filter",
      checked: branchesPane.selectionAction === "filter",
      description: "When a branch is selected, filter the log by this branch",
      action: () => setSelectionAction("filter"),
    },
    {
      label: "Navigate Log to Branch Head",
      checked: branchesPane.selectionAction === "navigate",
      description: "When a branch is selected, navigate the log to this branch head",
      action: () => setSelectionAction("navigate"),
    },
    { kind: "separator" },
    {
      label: "Show Tags",
      checked: branchesPane.showTags,
      action: () => {
        branchesPane.showTags = !branchesPane.showTags;
        persistBranchesPaneSettings();
      },
    },
  ], { caption: "Branches Pane Settings" });
}

/** DeleteBranchAction: local branches first, then remote branches; tags too. */
function deleteSelectedRefs(refs: BranchesNode[]): void {
  if (refs.length === 0 || refs.some((node) => node.current)) return;
  if (refs.length === 1) {
    const [node] = refs;
    if (node.refKind === "tag") deleteTagLikeIntelliJ(node.refName!);
    else deleteBranchLikeIntelliJ(node.refName!);
    return;
  }
  vscode.postMessage({
    type: "delete-refs",
    localBranches: refs.filter((node) => node.refKind === "local").map((node) => node.refName!),
    remoteBranches: refs.filter((node) => node.refKind === "remote").map((node) => node.refName!),
    tags: refs.filter((node) => node.refKind === "tag").map((node) => node.refName!),
  });
}

// ── Context menus (BranchesDashboardActions.BranchActionsBuilder) ──

function showBranchesSelectionMenu(x: number, y: number): void {
  removeContextMenu();
  const nodes = getSelectedBranchNodes();
  const refs = nodes.filter((node) => node.kind === "ref");
  const headSelected = nodes.some((node) => node.kind === "head");
  const remoteGroups = nodes.filter((node) => node.kind === "remote-group");
  let items: MenuItem[] = [];
  if (nodes.length === 1 && (refs.length === 1 || headSelected)) {
    // GitSingleRefActions.getSingleRefActionGroup; HEAD means the current branch.
    const node = nodes[0];
    if (node.kind === "head") {
      if (!state.currentBranch || state.currentBranch === "HEAD") return;
      items = buildBranchMenuItems(state.currentBranch);
    } else if (node.refKind === "tag") {
      items = buildTagMenuItems(node.refName!);
    } else {
      items = buildBranchMenuItems(node.refName!);
    }
  } else if (nodes.length === 2 && refs.length === 1 && headSelected && refs[0].refKind !== "tag") {
    items = buildBranchPairMenuItems(refs[0].refName!, state.currentBranch);
  } else if (refs.length === nodes.length && refs.length > 1) {
    items = buildMultipleRefsMenuItems(refs);
  } else if (nodes.length > 0 && remoteGroups.length === nodes.length) {
    items = buildRemoteGroupMenuItems(remoteGroups.map((node) => node.remoteName!));
  } else if (nodes.length === 1 && nodes[0].kind === "top" && nodes[0].refKind === "remote") {
    // RemoteGlobalActions: Git.Configure.Remotes.
    items = [{
      label: "Manage Remotes…",
      action: () => {
        state.remotesDialogOpen = true;
        vscode.postMessage({ type: "fetch-remotes" });
      },
    }];
  }
  if (items.length === 0) return;
  // BranchesTreeSelection.getSelectedRepositories: refs under a repository node act in it.
  const roots = new Set(nodes.map((node) => node.root));
  const root = roots.size === 1 ? [...roots][0] : undefined;
  showContextMenu(x, y, root ? items.map((item) => withBranchActionRoot(item, root)) : items, { caption: "Branches" });
}

/**
 * Runs a menu item's action (and the dialogs it opens) in `root`: the messages it posts carry
 * the repository until no dialog of it is open any more.
 */
function withBranchActionRoot(item: MenuItem, root: string): MenuItem {
  if ("kind" in item && item.kind === "submenu") return { ...item, items: item.items.map((child) => withBranchActionRoot(child, root)) };
  if (!("action" in item)) return item;
  const action = item.action;
  return {
    ...item,
    action: () => {
      branchActionRoot = root;
      try {
        action();
      } finally {
        releaseBranchActionRoot();
      }
    },
  };
}

function releaseBranchActionRoot(): void {
  if (!document.querySelector(".modal-overlay")) {
    branchActionRoot = undefined;
    return;
  }
  const observer = new MutationObserver(() => {
    if (document.querySelector(".modal-overlay")) return;
    observer.disconnect();
    // The dialog's own message is posted before it closes.
    setTimeout(() => (branchActionRoot = undefined), 0);
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

/** HeadAndBranchActions / MultipleLocalBranchActions pair actions. */
function buildBranchPairMenuItems(branch: string, otherBranch: string): MenuItem[] {
  const disabled = !otherBranch || otherBranch === "HEAD" || branch === otherBranch;
  return [
    {
      label: "Compare Branches",
      icon: "diff",
      disabled,
      description: disabled ? "Select branches from the same repository" : "Compare selected branches with each other",
      action: () => vscode.postMessage({ type: "compare-two-branches", branch, otherBranch }),
    },
    {
      label: "Show Files Diff",
      disabled,
      description: "Show diff between the selected branch heads",
      action: () => vscode.postMessage({ type: "show-branches-files-diff", branch, otherBranch }),
    },
  ];
}

function buildMultipleRefsMenuItems(refs: BranchesNode[]): MenuItem[] {
  const items: MenuItem[] = [];
  const branches = refs.filter((node) => node.refKind !== "tag");
  if (refs.length === 2 && branches.length === 2) {
    items.push(...buildBranchPairMenuItems(branches[0].refName!, branches[1].refName!));
  }
  const locals = branches.filter((node) => node.refKind === "local");
  if (hasAnyRemote() && branches.length === refs.length) {
    const tracked = locals.filter((node) => node.branch?.upstream);
    items.push({
      label: "Update Selected",
      disabled: tracked.length === 0 || tracked.length !== branches.length,
      description: tracked.length === branches.length
        ? `Fetch and fast-forward the ${branches.length} selected branches`
        : `Tracking branch is not configured for some of the ${branches.length} selected branches`,
      action: () => vscode.postMessage({ type: "update-branches", names: tracked.map((node) => node.refName!) }),
    });
  }
  const allBranches = branches.length === refs.length;
  items.push({
    label: allBranches ? "Delete Branches" : "Delete",
    kbd: "⌦",
    disabled: refs.some((node) => node.current),
    action: () => deleteSelectedRefs(refs),
  });
  return items;
}

/** GroupActions / MultipleGroupActions: Edit Remote, Remove Remote(s). */
function buildRemoteGroupMenuItems(remotes: string[]): MenuItem[] {
  const items: MenuItem[] = [];
  if (remotes.length === 1) {
    items.push({ label: "Edit Remote", action: () => openEditRemoteDialog(remotes[0]) });
  }
  items.push({
    label: remotes.length === 1 ? "Remove Remote" : "Remove Remotes",
    action: async () => {
      const confirmed = await showDangerConfirmDialog({
        title: remotes.length === 1 ? "Remove Remote" : "Remove Remotes",
        primaryLabel: "Remove",
        message: remotes.length === 1 ? "Remove remote" : "Remove remotes",
        ref: remotes.join(", "),
      });
      if (!confirmed) return;
      for (const name of remotes) vscode.postMessage({ type: "remove-remote", name });
    },
  });
  return items;
}

/** EditRemoteAction (git4idea.remote.editRemote): name and URL. */
function openEditRemoteDialog(name: string): void {
  const remote = state.remotes.find((candidate) => candidate.name === name);
  if (!remote) {
    branchesPane.pendingEditRemote = name;
    vscode.postMessage({ type: "fetch-remotes" });
    return;
  }
  branchesPane.pendingEditRemote = "";
  void showInputDialog({
    title: "Edit Remote",
    primaryLabel: "OK",
    fields: [
      { key: "name", label: "Name:", value: remote.name },
      { key: "url", label: "URL:", value: remote.fetchUrl },
    ],
  }).then((values) => {
    if (!values) return;
    const newName = values.name.trim();
    const newUrl = values.url.trim();
    if (newUrl && newUrl !== remote.fetchUrl) {
      vscode.postMessage({ type: "set-remote-url", name: remote.name, url: newUrl });
    }
    if (newName && newName !== remote.name) {
      vscode.postMessage({ type: "rename-remote", oldName: remote.name, newName });
    }
  });
}

/** VcsLogCommitSelectionListenerForDetails.MAX_COMMITS_TO_LOAD */
const MAX_DETAIL_COMMITS = 50;

/** Commits shown in the details/changes pane: the multi-selection (table order) or the selected commit. */
function getDetailCommits(): CommitInfo[] {
  if (state.selectedCommits.size > 1) return multiSelectedRows();
  return state.selectedCommit ? [state.selectedCommit] : [];
}

type MergedChange = FileChange & { leftRef: string; rightRef: string; leftPath: string };

/**
 * Changes of several commits merged per file (CommittedChangesTreeBrowser /
 * ChangesUtil): before = oldest commit's parent, after = newest commit.
 */
function mergeCommitChanges(changes: { hash: string; files: FileChange[] }[]): MergedChange[] {
  const byHash = new Map(state.commits.map((commit) => [commit.hash, commit]));
  const ordered = [...changes].sort(
    (a, b) => state.commits.findIndex((c) => c.hash === b.hash) - state.commits.findIndex((c) => c.hash === a.hash),
  );
  const entries = new Map<string, { path: string; leftPath: string; first: string; last: string; firstStatus: string; lastStatus: string }>();
  for (const { hash, files } of ordered) {
    for (const file of files) {
      const previous = (file.oldPath && entries.get(file.oldPath)) || entries.get(file.path);
      if (previous) {
        entries.delete(previous.path);
        entries.set(file.path, { ...previous, path: file.path, last: hash, lastStatus: file.status });
      } else {
        entries.set(file.path, {
          path: file.path,
          leftPath: file.oldPath || file.path,
          first: hash,
          last: hash,
          firstStatus: file.status,
          lastStatus: file.status,
        });
      }
    }
  }
  const result: MergedChange[] = [];
  for (const entry of entries.values()) {
    if (entry.firstStatus === "added" && entry.lastStatus === "deleted") continue;
    const status: FileChange["status"] =
      entry.firstStatus === "added" ? "added"
        : entry.lastStatus === "deleted" ? "deleted"
          : entry.leftPath !== entry.path ? "renamed"
            : "modified";
    result.push({
      path: entry.path,
      oldPath: entry.leftPath !== entry.path ? entry.leftPath : undefined,
      status,
      staged: false,
      leftRef: byHash.get(entry.first)?.parents[0] || "__empty__",
      rightRef: entry.last,
      leftPath: entry.leftPath,
    });
  }
  return result.sort((a, b) => a.path.localeCompare(b.path));
}

let _multiChangesTimer: number | null = null;
let _multiChangesRequestId = 0;

/** Loads the merged changes of the multi-selection (VcsLogCommitSelectionListenerForDiff). */
function requestMultiSelectionChanges(commits: CommitInfo[]): void {
  const shown = commits.slice(0, MAX_DETAIL_COMMITS);
  const hashes = shown.map((commit) => commit.hash);
  // Rows of several roots: each commit's changes come from its own repository.
  const roots = shown.some((commit) => commit.root) ? shown.map((commit) => commit.root ?? "") : undefined;
  const key = shown.map(commitRowKey).join(",");
  if (state.multiChanges?.key === key) return;
  state.multiChanges = { key, loading: true, files: [] };
  if (_multiChangesTimer !== null) window.clearTimeout(_multiChangesTimer);
  _multiChangesTimer = window.setTimeout(() => {
    _multiChangesTimer = null;
    if (state.multiChanges?.key !== key) return;
    state.multiChanges.requestId = ++_multiChangesRequestId;
    vscode.postMessage({ type: "fetch-commits-changes", hashes, requestId: state.multiChanges.requestId, ...(roots ? { roots } : {}) });
  }, 120);
}

function formatDetailDate(timestamp: number): string {
  return formatShortDate(timestamp);
}

function formatDetailTime(timestamp: number): string {
  return formatShortTime(timestamp);
}

function isSameVcsUser(name1: string, email1: string, name2?: string, email2?: string): boolean {
  if (name2 === undefined) return true;
  const normalize = (value: string) => value.trim().toLowerCase();
  return normalize(name1) === normalize(name2) || (!!email2 && normalize(email1) === normalize(email2));
}

/** CommitPresentationUtil.formatCommitText: bold subject, body, links for loaded hashes and URLs. */
function formatCommitMessageHtml(text: string): string {
  const pattern = /(https?:\/\/[^\s<>"']+)|\b([0-9a-fA-F]{7,64})\b/g;
  let result = "";
  let offset = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    result += escapeHtml(text.slice(offset, index));
    if (match[1]) {
      result += `<a class="detail-link" href="${escapeHtml(match[1])}">${escapeHtml(match[1])}</a>`;
    } else {
      const hash = match[2].toLowerCase();
      const target = state.commits.find((commit) => commit.hash.startsWith(hash));
      result += target
        ? `<a class="detail-link go-to-hash" href="#" data-hash="${target.hash}">${escapeHtml(match[2])}</a>`
        : escapeHtml(match[2]);
    }
    offset = index + match[0].length;
  }
  return result + escapeHtml(text.slice(offset));
}

/** ReferencesPanel: one label (tag icon + name) per reference. */
function renderDetailReferences(refs: RefTag[]): string {
  if (refs.length === 0) return "";
  return `<div class="detail-references">${refs
    .map((ref) => `<span class="ref-label">${renderRefIcon([refTypeColor(ref.type)])}<span class="ref-name">${escapeHtml(ref.name)}</span></span>`)
    .join("")}</div>`;
}

/** CommitDetailsPanel: message, hash + author, branches, tags, containing branches. */
function renderCommitDetailsPanel(commit: CommitInfo, withContainingBranches: boolean): string {
  const author = `${escapeHtml(commit.authorName)}${commit.authorEmail ? ` <a class="detail-link" href="mailto:${escapeHtml(commit.authorEmail)}">&lt;${escapeHtml(commit.authorEmail)}&gt;</a>` : ""}`;
  const sameCommitter = isSameVcsUser(commit.authorName, commit.authorEmail, commit.committerName, commit.committerEmail);
  let committed = "";
  if (!sameCommitter) {
    const by = `${escapeHtml(commit.committerName || "")}${commit.committerEmail ? ` <a class="detail-link" href="mailto:${escapeHtml(commit.committerEmail)}">&lt;${escapeHtml(commit.committerEmail)}&gt;</a>` : ""}`;
    committed = commit.commitTimestamp !== commit.authorTimestamp
      ? `committed by ${by} on ${formatDetailDate(commit.commitTimestamp)} at ${formatDetailTime(commit.commitTimestamp)}`
      : `committed by ${by}`;
  } else if (commit.commitTimestamp !== commit.authorTimestamp) {
    committed = `committed on ${formatDetailDate(commit.commitTimestamp)} at ${formatDetailTime(commit.commitTimestamp)}`;
  }
  const signature = commit.signatureStatus && commit.signatureStatus !== "none"
    ? `<span class="detail-signature">${renderSignatureBadge(commit)}<span class="sig-label">${commit.signatureStatus === "good" ? "Verified" : commit.signatureStatus === "bad" ? "Bad Signature" : "Unknown"}</span>${commit.signatureKey ? `<span class="sig-key">Key ${escapeHtml(commit.signatureKey)}</span>` : ""}</span>`
    : "";
  const message = (commit.body ? `${commit.subject}\n\n${commit.body}` : commit.subject).replace(/\s+$/, "");
  const newline = message.indexOf("\n");
  const subject = newline >= 0 ? message.slice(0, newline) : message;
  const description = newline >= 0 ? message.slice(newline + 1).replace(/^\n+/, "") : "";
  const branches = commit.refs.filter((ref) => ref.type !== "tag");
  const tags = commit.refs.filter((ref) => ref.type === "tag");
  return `
    <div class="commit-details-panel" data-hash="${commit.hash}">
      <div class="detail-message">
        <div class="detail-subject">${formatCommitMessageHtml(subject)}</div>
        ${description ? `<div class="detail-body">${formatCommitMessageHtml(description)}</div>` : ""}
      </div>
      <div class="detail-hash-author">
        <span class="detail-hash" title="Copy Revision Number" data-copy-hash="${commit.hash}" role="button" tabindex="0">${escapeHtml(commit.shortHash)}</span>
        ${author} on ${formatDetailDate(commit.authorTimestamp)} at ${formatDetailTime(commit.authorTimestamp)}${signature}
        ${committed ? `<div class="detail-committer">${committed}</div>` : ""}
      </div>
      ${renderDetailReferences(branches)}
      ${renderDetailReferences(tags)}
      ${withContainingBranches ? '<div id="branches-containing" class="detail-containing"></div>' : ""}
    </div>`;
}

// ── History for Selection (SelectionHistoryPanel: VcsSelectionHistoryDialog) ──

type SelectionHistoryInit = { filePath: string; dateFormat?: GitLogDateFormat };
const _selectionHistoryInit: SelectionHistoryInit | null =
  (window as { __IG_SELECTION_HISTORY__?: SelectionHistoryInit }).__IG_SELECTION_HISTORY__ ?? null;

const selectionHistory = {
  revisions: [] as SelectionHistoryRevision[],
  changed: [] as number[],
  changesOnly: true,
  loadedBlocks: 0,
  loading: true,
  loadingRevision: undefined as string | undefined,
  error: undefined as string | undefined,
  /** Selected rows as indexes of the whole revision list. */
  selected: [] as number[],
  anchor: -1,
  requestId: 0,
  diff: null as null | { left?: SelectionHistoryDiffSide; right?: SelectionHistoryDiffSide; fragments?: SelectionHistoryDiffFragment[]; message?: string },
  /** DIFF_SPLITTER_PROPORTION (0.5) / COMMENTS_SPLITTER_PROPORTION (0.8). */
  diffProportion: 0.5,
  currentChange: -1,
};

/** The rows of the table: every revision, or the "Changes only" ones (filteredRevisions). */
function selectionHistoryRows(): number[] {
  return selectionHistory.changesOnly
    ? selectionHistory.changed
    : selectionHistory.revisions.map((_, index) => index);
}

function renderSelectionHistory(root: HTMLElement): void {
  if (_selectionHistoryInit?.dateFormat) logDateFormat = _selectionHistoryInit.dateFormat;
  root.innerHTML = `
    <div class="sh-window" role="dialog" aria-label="History for Selection">
      <section class="sh-diff" id="sh-diff" aria-label="Diff"></section>
      <div class="sh-splitter" id="sh-splitter" role="separator" aria-orientation="horizontal"></div>
      <section class="sh-bottom">
        <div class="sh-separator-row">
          <label class="dialog-checkbox"><input type="checkbox" id="sh-changes-only"> Changes only</label>
          <span class="sh-status" id="sh-status" role="status"></span>
        </div>
        <div class="sh-table" id="sh-table" role="grid" tabindex="0" aria-label="Revisions" aria-multiselectable="true"></div>
        <div class="sh-comments">
          <div class="sh-comments-label">Commit Message:</div>
          <div class="sh-comments-text" id="sh-comments" tabindex="0"></div>
        </div>
      </section>
    </div>`;
  const checkbox = root.querySelector<HTMLInputElement>("#sh-changes-only")!;
  checkbox.checked = selectionHistory.changesOnly;
  checkbox.addEventListener("change", () => {
    selectionHistory.changesOnly = checkbox.checked;
    vscode.postMessage({ type: "selection-history-changes-only", value: checkbox.checked });
    updateSelectionHistoryRows();
  });
  const table = root.querySelector<HTMLElement>("#sh-table")!;
  table.addEventListener("mousedown", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>(".sh-row");
    if (!row) return;
    const index = Number(row.dataset.index);
    if (event.button === 2 && selectionHistory.selected.includes(index)) return;
    selectSelectionHistoryRow(index, { additive: event.metaKey || event.ctrlKey, range: event.shiftKey });
  });
  table.addEventListener("contextmenu", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>(".sh-row");
    if (!row) return;
    event.preventDefault();
    showSelectionHistoryMenu(event.clientX, event.clientY);
  });
  table.addEventListener("dblclick", (event) => {
    if ((event.target as HTMLElement).closest(".sh-row")) runSelectionHistoryAction("compare");
  });
  table.addEventListener("keydown", (event) => {
    const rows = selectionHistoryRows();
    if (rows.length === 0) return;
    const current = rows.indexOf(selectionHistory.anchor);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = Math.max(0, Math.min(rows.length - 1, current + (event.key === "ArrowDown" ? 1 : -1)));
      selectSelectionHistoryRow(rows[next], { range: event.shiftKey });
    } else if ((event.key === "d" || event.key === "D") && (event.metaKey || event.ctrlKey)) {
      // Diff.ShowDiff (⌘D).
      event.preventDefault();
      runSelectionHistoryAction("compare");
    } else if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
      event.preventDefault();
      const row = table.querySelector<HTMLElement>(".sh-row.selected");
      const rect = (row ?? table).getBoundingClientRect();
      showSelectionHistoryMenu(rect.left + 24, rect.bottom);
    }
  });
  setupSelectionHistorySplitter(root);
  renderSelectionHistoryDiff();
  updateSelectionHistoryRows();
  vscode.postMessage({ type: "selection-history-ready" });
  table.focus();
}

function setupSelectionHistorySplitter(root: HTMLElement): void {
  const splitter = root.querySelector<HTMLElement>("#sh-splitter")!;
  const diff = root.querySelector<HTMLElement>("#sh-diff")!;
  const apply = () => (diff.style.flexBasis = `${(selectionHistory.diffProportion * 100).toFixed(2)}%`);
  apply();
  splitter.addEventListener("mousedown", (event) => {
    event.preventDefault();
    const window = root.querySelector<HTMLElement>(".sh-window")!;
    const move = (e: MouseEvent) => {
      const rect = window.getBoundingClientRect();
      selectionHistory.diffProportion = Math.max(0.1, Math.min(0.9, (e.clientY - rect.top) / rect.height));
      apply();
    };
    const up = () => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  });
}

function handleSelectionHistoryMessage(msg: any): void {
  if (!_selectionHistoryInit) return;
  if (msg.type === "selection-history-state") {
    selectionHistory.revisions = msg.revisions;
    selectionHistory.changed = msg.changed;
    selectionHistory.changesOnly = msg.changesOnly;
    selectionHistory.loadedBlocks = msg.loadedBlocks;
    selectionHistory.loading = msg.loading;
    selectionHistory.loadingRevision = msg.loadingRevision;
    selectionHistory.error = msg.error;
    const checkbox = document.getElementById("sh-changes-only") as HTMLInputElement | null;
    if (checkbox) checkbox.checked = msg.changesOnly;
    updateSelectionHistoryRows();
  } else if (msg.type === "selection-history-diff") {
    if (msg.requestId !== selectionHistory.requestId) return;
    selectionHistory.diff = msg;
    selectionHistory.currentChange = -1;
    renderSelectionHistoryDiff();
  }
}

/**
 * VcsSelectionHistoryDialog.updateRevisionsList: keeps the selected revisions;
 * when none of them is shown any more, the nearest newer shown one (or the first row).
 */
function updateSelectionHistoryRows(): void {
  const rows = selectionHistoryRows();
  const previous = selectionHistory.selected;
  let selected = previous.filter((index) => rows.includes(index));
  if (selected.length === 0 && rows.length > 0) {
    const anchor = previous.length > 0 ? Math.min(...previous) : -1;
    let nearest = rows[0];
    for (let index = anchor - 1; index > 0; index--) {
      if (rows.includes(index)) { nearest = index; break; }
    }
    selected = [nearest];
  }
  const changedSelection = selected.join() !== previous.join();
  selectionHistory.selected = selected;
  if (!selected.includes(selectionHistory.anchor)) selectionHistory.anchor = selected[0] ?? -1;
  renderSelectionHistoryTable();
  renderSelectionHistoryStatus();
  // The blocks keep loading: refresh the diff while it waits for one of them.
  if (changedSelection || !selectionHistory.diff || selectionHistory.diff.message) requestSelectionHistoryDiff();
}

function selectSelectionHistoryRow(index: number, modifiers: { additive?: boolean; range?: boolean } = {}): void {
  const rows = selectionHistoryRows();
  if (modifiers.range && selectionHistory.anchor >= 0) {
    const from = rows.indexOf(selectionHistory.anchor);
    const to = rows.indexOf(index);
    selectionHistory.selected = rows.slice(Math.min(from, to), Math.max(from, to) + 1);
  } else if (modifiers.additive) {
    const set = new Set(selectionHistory.selected);
    if (set.has(index) && set.size > 1) set.delete(index);
    else set.add(index);
    selectionHistory.selected = rows.filter((row) => set.has(row));
    selectionHistory.anchor = index;
  } else {
    selectionHistory.selected = [index];
    selectionHistory.anchor = index;
  }
  renderSelectionHistoryTable();
  requestSelectionHistoryDiff();
}

function requestSelectionHistoryDiff(): void {
  const selected = selectionHistory.selected;
  const requestId = ++selectionHistory.requestId;
  if (selected.length === 0) {
    // NoDiffRequest.
    selectionHistory.diff = {};
    renderSelectionHistoryDiff();
    return;
  }
  vscode.postMessage({
    type: "selection-history-diff-request",
    requestId,
    first: Math.min(...selected),
    last: Math.max(...selected),
  });
}

function renderSelectionHistoryTable(): void {
  const table = document.getElementById("sh-table");
  if (!table) return;
  const rows = selectionHistoryRows();
  const header = `<div class="sh-row sh-header" role="row">
      <div class="sh-cell sh-col-version" role="columnheader">Version</div>
      <div class="sh-cell sh-col-date" role="columnheader">Date</div>
      <div class="sh-cell sh-col-author" role="columnheader">Author</div>
      <div class="sh-cell sh-col-message" role="columnheader">Commit Message</div>
    </div>`;
  const body = rows.map((index) => {
    const revision = selectionHistory.revisions[index];
    const selected = selectionHistory.selected.includes(index);
    // FileHistoryPanelImpl.RevisionColumnInfo: the short revision; CurrentRevision: "Local Changes".
    const version = revision.hash ? revision.hash.substring(0, 8) : "Local Changes";
    const subject = revision.message.split("\n")[0];
    return `<div class="sh-row${selected ? " selected" : ""}" role="row" aria-selected="${selected}" data-index="${index}">
      <div class="sh-cell sh-col-version" title="${escapeHtml(revision.hash || version)}">${escapeHtml(version)}</div>
      <div class="sh-cell sh-col-date">${escapeHtml(formatDate(revision.timestamp))}</div>
      <div class="sh-cell sh-col-author">${escapeHtml(revision.authorName)}</div>
      <div class="sh-cell sh-col-message" title="${escapeHtml(revision.message)}">${escapeHtml(subject)}</div>
    </div>`;
  }).join("");
  // history.loading.revisions while nothing is loaded.
  const empty = rows.length === 0 ? `<div class="sh-empty">${selectionHistory.loading ? "Loading affected revisions…" : "Nothing to show"}</div>` : "";
  table.innerHTML = header + body + empty;
  table.querySelector(".sh-row.selected")?.scrollIntoView({ block: "nearest" });
  // The commit message of a single selected revision.
  const comments = document.getElementById("sh-comments");
  if (comments) {
    const only = selectionHistory.selected.length === 1 ? selectionHistory.revisions[selectionHistory.selected[0]] : undefined;
    comments.textContent = only?.message ?? "";
  }
}

/** VcsSelectionHistoryDialog.updateStatusPanel: "Loading revision <rev>… (n/N)" while blocks load. */
function renderSelectionHistoryStatus(): void {
  const status = document.getElementById("sh-status");
  if (!status) return;
  if (!selectionHistory.loading) {
    status.innerHTML = selectionHistory.error ? `<span class="sh-error">${escapeHtml(selectionHistory.error)}</span>` : "";
    return;
  }
  const revision = selectionHistory.loadingRevision;
  const total = selectionHistory.revisions.length;
  const text = revision ? `Loading revision <tt>${escapeHtml(revision.substring(0, 8))}</tt>…` : "Loading…";
  status.innerHTML = `<span class="codicon codicon-loading codicon-modifier-spin"></span>${text}${total > 1 ? ` (${selectionHistory.loadedBlocks}/${total})` : ""}`;
}

/** Line rows of the side-by-side block diff (aligned like a unified layout of the two sides). */
function selectionHistoryDiffRows(left: SelectionHistoryDiffSide, right: SelectionHistoryDiffSide, fragments: SelectionHistoryDiffFragment[]) {
  type Cell = { line?: number; text?: string; kind: "" | "modified" | "inserted" | "deleted"; ranges?: Array<[number, number]> };
  const rows: Array<{ left: Cell; right: Cell; change: number }> = [];
  let line1 = 0;
  let line2 = 0;
  const wordRanges = (lines: string[], from: number, ranges: Array<[number, number]>, lineIndex: number): Array<[number, number]> => {
    let offset = 0;
    for (let i = from; i < lineIndex; i++) offset += (lines[i] ?? "").length + 1;
    const end = offset + (lines[lineIndex] ?? "").length;
    return ranges
      .filter(([start, stop]) => stop > offset && start < end || (start === stop && start >= offset && start <= end))
      .map(([start, stop]) => [Math.max(start, offset) - offset, Math.min(stop, end) - offset] as [number, number]);
  };
  fragments.forEach((fragment, change) => {
    for (; line1 < fragment.startLine1 && line2 < fragment.startLine2; line1++, line2++) {
      rows.push({ left: { line: line1, text: left.lines[line1], kind: "" }, right: { line: line2, text: right.lines[line2], kind: "" }, change: -1 });
    }
    const count1 = fragment.endLine1 - fragment.startLine1;
    const count2 = fragment.endLine2 - fragment.startLine2;
    const kind1 = count2 === 0 ? "deleted" : "modified";
    const kind2 = count1 === 0 ? "inserted" : "modified";
    const inner1 = (fragment.inner ?? []).map((range) => [range.start1, range.end1] as [number, number]);
    const inner2 = (fragment.inner ?? []).map((range) => [range.start2, range.end2] as [number, number]);
    for (let i = 0; i < Math.max(count1, count2); i++) {
      const l = i < count1 ? fragment.startLine1 + i : undefined;
      const r = i < count2 ? fragment.startLine2 + i : undefined;
      rows.push({
        left: l === undefined ? { kind: kind1 } : { line: l, text: left.lines[l], kind: kind1, ranges: fragment.inner ? wordRanges(left.lines, fragment.startLine1, inner1, l) : undefined },
        right: r === undefined ? { kind: kind2 } : { line: r, text: right.lines[r], kind: kind2, ranges: fragment.inner ? wordRanges(right.lines, fragment.startLine2, inner2, r) : undefined },
        change,
      });
    }
    line1 = fragment.endLine1;
    line2 = fragment.endLine2;
  });
  for (; line1 < left.lines.length || line2 < right.lines.length; line1++, line2++) {
    rows.push({
      left: line1 < left.lines.length ? { line: line1, text: left.lines[line1], kind: "" } : { kind: "" },
      right: line2 < right.lines.length ? { line: line2, text: right.lines[line2], kind: "" } : { kind: "" },
      change: -1,
    });
  }
  return rows;
}

/** The titles and rows of a side-by-side block diff (History for Selection, the Commit Changes dialog's Diff). */
function blockDiffHtml(left: SelectionHistoryDiffSide, right: SelectionHistoryDiffSide, fragments: SelectionHistoryDiffFragment[], titleHtml?: [string, string]): string {
  const cell = (side: "left" | "right", value: { line?: number; text?: string; kind: string; ranges?: Array<[number, number]> }, start: number) => {
    if (value.text === undefined) return `<div class="sh-code sh-${side} sh-filler${value.kind ? ` sh-${value.kind}` : ""}"></div>`;
    let html = "";
    const text = value.text;
    let at = 0;
    for (const [from, to] of value.ranges ?? []) {
      html += escapeHtml(text.slice(at, from));
      html += `<span class="sh-word${to === from ? " sh-word-empty" : ""} sh-word-${value.kind === "modified" ? (side === "left" ? "deleted" : "inserted") : value.kind}">${escapeHtml(text.slice(from, to))}</span>`;
      at = to;
    }
    html += escapeHtml(text.slice(at));
    return `<div class="sh-code sh-${side}${value.kind ? ` sh-${value.kind}` : ""}">${html || " "}</div>`;
  };
  const rows = selectionHistoryDiffRows(left, right, fragments).map((row) => `
    <div class="sh-diff-row${row.change >= 0 ? " sh-changed" : ""}" data-change="${row.change}">
      ${cell("left", row.left, left.start)}
      <div class="sh-gutter${row.left.kind ? ` sh-${row.left.kind}` : ""}">${row.left.line !== undefined ? left.start + row.left.line + 1 : ""}</div>
      <div class="sh-gutter${row.right.kind ? ` sh-${row.right.kind}` : ""}">${row.right.line !== undefined ? right.start + row.right.line + 1 : ""}</div>
      ${cell("right", row.right, right.start)}
    </div>`).join("");
  const title = (side: SelectionHistoryDiffSide) => side.title
    ? `<div class="sh-diff-title"><span class="codicon codicon-lock"></span>${escapeHtml(side.title)}</div>`
    : '<div class="sh-diff-title"></div>';
  return `<div class="sh-diff-titles">${titleHtml ? titleHtml.join("") : title(left) + title(right)}</div>
    <div class="sh-diff-body" tabindex="0">${rows}</div>`;
}

function renderSelectionHistoryDiff(): void {
  const container = document.getElementById("sh-diff");
  if (!container) return;
  const diff = selectionHistory.diff;
  const fragments = diff?.fragments ?? [];
  // DiffBundle diff.count.differences.status.text.
  const count = diff?.left && diff.right
    ? fragments.length === 0 ? "No differences" : fragments.length === 1 ? "1 difference" : `${fragments.length} differences`
    : "";
  const toolbar = `<div class="sh-diff-toolbar" role="toolbar">
      <button class="icon-btn" id="sh-prev-diff" title="Previous Difference" ${fragments.length ? "" : "disabled"}><span class="codicon codicon-arrow-up"></span></button>
      <button class="icon-btn" id="sh-next-diff" title="Next Difference" ${fragments.length ? "" : "disabled"}><span class="codicon codicon-arrow-down"></span></button>
      <span class="ij-footer-spacer"></span>
      <span class="sh-diff-count">${count}</span>
    </div>`;
  if (!diff?.left || !diff.right) {
    container.innerHTML = toolbar + `<div class="sh-diff-message">${escapeHtml(diff?.message ?? "")}</div>`;
    return;
  }
  container.innerHTML = `${toolbar}${blockDiffHtml(diff.left, diff.right, fragments)}`;
  const step = (delta: number) => {
    if (fragments.length === 0) return;
    selectionHistory.currentChange = (selectionHistory.currentChange + delta + fragments.length) % fragments.length;
    container.querySelector(`.sh-diff-row[data-change="${selectionHistory.currentChange}"]`)?.scrollIntoView({ block: "center" });
  };
  container.querySelector("#sh-prev-diff")?.addEventListener("click", () => step(-1));
  container.querySelector("#sh-next-diff")?.addEventListener("click", () => step(1));
}

type SelectionHistoryAction = "compare" | "compareWithLocal" | "showAllAffected" | "copyRevision" | "showInLog";

function runSelectionHistoryAction(action: SelectionHistoryAction): void {
  const selected = selectionHistory.selected;
  if (selected.length === 0) return;
  if (!selectionHistoryActionEnabled(action)) return;
  vscode.postMessage({ type: "selection-history-action", action, first: Math.min(...selected), last: Math.max(...selected) });
}

function selectionHistoryActionEnabled(action: SelectionHistoryAction): boolean {
  const selected = selectionHistory.selected;
  const single = selected.length === 1 ? selectionHistory.revisions[selected[0]] : undefined;
  switch (action) {
    // MyDiffAction: several rows, or one that is not the local revision.
    case "compare": return selected.length > 1 || (!!single && single.hash !== "");
    case "copyRevision": return selected.some((index) => selectionHistory.revisions[index]?.hash);
    default: return !!single && single.hash !== "";
  }
}

/** VcsSelectionHistoryDialog.Popup. */
function showSelectionHistoryMenu(x: number, y: number): void {
  const item = (label: string, action: SelectionHistoryAction, icon?: string, kbd?: string): MenuItem => ({
    label, icon, kbd, disabled: !selectionHistoryActionEnabled(action), action: () => runSelectionHistoryAction(action),
  });
  showContextMenu(x, y, [
    item("Compare", "compare", "diff", "⌘D"),
    item("Compare with Local", "compareWithLocal"),
    item("Show All Affected Files", "showAllAffected", "list-unordered", "⌃⌘A"),
    item("Copy Revision Number", "copyRevision", "copy", "⌥⇧⌘C"),
    item("Show in Git Log", "showInLog", "git-commit"),
  ]);
}

// ── Clone Repository (CloneDialogPanel: CloneDvcsDialog with GitCloneDialogComponent) ──

type CloneInit = { parent: string; separator: string };
const _cloneInit: CloneInit | null = (window as { __IG_CLONE__?: CloneInit }).__IG_CLONE__ ?? null;

/**
 * CloneDvcsDialog: the "Repository URL" page (the only extension point here) with "Version
 * control: Git", URL, Directory (DvcsRememberedInputs: the parent plus the repository name taken
 * from the URL until the directory is edited) and "Shallow clone with a history truncated to N
 * commits"; Clone is enabled once there is a URL.
 */
function renderCloneOnly(root: HTMLElement): void {
  const init = _cloneInit!;
  root.innerHTML = `
    <div class="clone-dialog" role="dialog" aria-label="Clone Repository">
      <div class="clone-body">
        <div class="clone-sources" role="listbox" aria-label="Sources">
          <div class="clone-source selected" role="option" aria-selected="true"><span class="codicon codicon-git-branch"></span>Repository URL</div>
        </div>
        <div class="clone-form">
          <div class="ij-form">
            <label class="ij-form-label" for="ij-clone-vcs">Version control:</label>
            <div><select class="ij-input ij-select clone-vcs" id="ij-clone-vcs"><option>Git</option></select></div>
            <label class="ij-form-label" for="ij-clone-url">URL:</label>
            <input class="ij-input" id="ij-clone-url" autocomplete="off" spellcheck="false">
            <label class="ij-form-label" for="ij-clone-directory">Directory:</label>
            <div class="ij-form-field"><input class="ij-input" id="ij-clone-directory" value="${escapeHtml(init.parent)}" autocomplete="off" spellcheck="false"><button type="button" class="icon-btn" id="ij-clone-browse" title="Browse"><span class="codicon codicon-folder"></span></button></div>
          </div>
          <div class="clone-shallow">
            <label class="dialog-checkbox"><input type="checkbox" id="ij-clone-shallow"> Shallow clone with a history truncated to</label>
            <input class="ij-input clone-depth" id="ij-clone-depth" type="number" min="1" value="1" disabled>
            <span>commits</span>
          </div>
          <div class="ij-validation" id="ij-clone-error" role="alert"></div>
        </div>
      </div>
      <div class="modal-footer">
        <span class="ij-footer-spacer"></span>
        <button class="btn" id="ij-clone-cancel">Cancel</button>
        <button class="btn btn-primary" id="ij-clone-ok" disabled>Clone</button>
      </div>
    </div>`;
  const byId = <T extends HTMLElement>(id: string) => root.querySelector<T>(`#${id}`)!;
  const url = byId<HTMLInputElement>("ij-clone-url");
  const directory = byId<HTMLInputElement>("ij-clone-directory");
  const shallow = byId<HTMLInputElement>("ij-clone-shallow");
  const depth = byId<HTMLInputElement>("ij-clone-depth");
  const ok = byId<HTMLButtonElement>("ij-clone-ok");
  // CloneDvcsValidationUtils / GitCloneDialogComponent: the repository name of the URL.
  const repoName = (value: string) => value.trim().replace(/[\\/]+$/, "").replace(/\.git$/, "").split(/[/:\\]/).pop() || "";
  const update = () => {
    const name = repoName(url.value);
    if (directory.dataset.edited !== "true") {
      directory.value = name ? `${init.parent.replace(/[\\/]+$/, "")}${init.separator}${name}` : init.parent;
    }
    depth.disabled = !shallow.checked;
    const depthValid = !shallow.checked || /^[1-9]\d*$/.test(depth.value.trim());
    ok.disabled = !url.value.trim() || !directory.value.trim() || !depthValid;
    byId("ij-clone-error").textContent = url.value.trim() && !depthValid ? "Enter a positive number of commits" : "";
  };
  url.addEventListener("input", update);
  directory.addEventListener("input", (event) => {
    if (event.isTrusted) directory.dataset.edited = "true";
    update();
  });
  shallow.addEventListener("change", update);
  depth.addEventListener("input", update);
  byId("ij-clone-browse").addEventListener("click", () => vscode.postMessage({ type: "clone-browse-directory", current: directory.value }));
  byId("ij-clone-cancel").addEventListener("click", () => vscode.postMessage({ type: "clone-cancel" }));
  const clone = () => {
    if (ok.disabled) return;
    vscode.postMessage({
      type: "clone-repository",
      url: url.value.trim(),
      directory: directory.value.trim(),
      depth: shallow.checked ? parseInt(depth.value.trim(), 10) : undefined,
    });
  };
  ok.addEventListener("click", clone);
  root.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !(event.target instanceof HTMLButtonElement)) clone();
    if (event.key === "Escape") vscode.postMessage({ type: "clone-cancel" });
  });
  update();
  url.focus();
}

// ── Branch diff tab (GitShowDiffWithBranchPanel / CompareBranchesDiffPanel) ──

type BranchDiffInit = { branch: string; otherBranch: string | null };
const _branchDiffInit: BranchDiffInit | null =
  (window as { __IG_BRANCH_DIFF__?: BranchDiffInit }).__IG_BRANCH_DIFF__ ?? null;

const branchDiff = {
  loaded: false,
  current: "",
  files: [] as FileChange[],
  error: "",
  /** GitVcsSettings.shouldSwapSidesInCompareBranches (GitVcsOptions default false). */
  swapped: false,
  repositoryName: "",
  selectedPath: "",
};

function getBranchDiffSides(file: FileChange): { left: string; right: string; leftPath: string; rightPath: string } {
  const init = _branchDiffInit!;
  const branchRef = init.branch;
  const otherRef = init.otherBranch ?? "__working__";
  // Statuses are "branch → other": an added file has no branch side.
  let left = file.status === "added" ? "__empty__" : branchRef;
  let right = file.status === "deleted" ? "__empty__" : otherRef;
  let leftPath = file.oldPath || file.path;
  let rightPath = file.path;
  if (isBranchDiffReversed()) {
    [left, right] = [right, left];
    [leftPath, rightPath] = [rightPath, leftPath];
  }
  return { left, right, leftPath, rightPath };
}

/**
 * CompareBranchesDiffPanel.refreshView: the working tree comparison
 * (GitChangeUtils.getDiffWithWorkingDir, reversed) shows the working tree on
 * the left unless "Swap branches" is on.
 */
function isBranchDiffReversed(): boolean {
  return !_branchDiffInit?.otherBranch && !branchDiff.swapped;
}

/** DvcsBranchUtil.swapRevisions: the shown changes of the reversed comparison. */
function getBranchDiffShownFiles(): FileChange[] {
  if (!isBranchDiffReversed()) return branchDiff.files;
  return branchDiff.files.map((file) => {
    const status = file.status === "added" ? "deleted" : file.status === "deleted" ? "added" : file.status;
    return file.oldPath
      ? { ...file, status, path: file.oldPath, oldPath: file.path }
      : { ...file, status };
  });
}

/** The loaded change behind a shown path. */
function getBranchDiffChange(shownPath: string): FileChange | undefined {
  const index = getBranchDiffShownFiles().findIndex((candidate) => candidate.path === shownPath);
  return index >= 0 ? branchDiff.files[index] : undefined;
}

function openBranchDiffFile(filePath: string): void {
  const file = getBranchDiffChange(filePath);
  if (!file) return;
  const sides = getBranchDiffSides(file);
  const sideLabel = (ref: string) =>
    ref === "__working__" ? "Working Tree" : ref === "__empty__" ? "Missing" : ref;
  vscode.postMessage({
    type: "open-diff",
    filePath,
    leftRef: sides.left,
    rightRef: sides.right,
    leftFilePath: sides.leftPath,
    rightFilePath: sides.rightPath,
    title: `${filePath} (${sideLabel(sides.left)} ↔ ${sideLabel(sides.right)})`,
  });
}

function renderBranchDiffOnly(root: HTMLElement): void {
  const init = _branchDiffInit!;
  const strong = (value: string) => `<strong>${escapeHtml(value)}</strong>`;
  // DvcsBundle compare.branches.diff.panel.* labels.
  const label = init.otherBranch
    ? `Changes between ${strong(init.branch)} and ${strong(init.otherBranch)}:`
    : branchDiff.swapped
      ? `Difference between files in ${strong(init.branch)} and current working tree on ${strong(branchDiff.current)}:`
      : `Difference between current working tree on ${strong(branchDiff.current)} and files in ${strong(init.branch)}:`;
  const body = !branchDiff.loaded
    ? '<div class="log-state-view" role="status"><span class="state-spinner"></span><span>Loading…</span></div>'
    : branchDiff.error
      ? `<div class="log-state-view log-error-state" role="alert"><span class="codicon codicon-error"></span><span>${escapeHtml(branchDiff.error)}</span></div>`
      : branchDiff.files.length === 0
        ? '<div class="log-state-view" role="status"><span>No differences</span></div>'
        : `<div class="file-tree" id="branch-diff-tree" role="tree" tabindex="0" aria-label="Changed files">${renderChangesTree(getBranchDiffShownFiles(), branchDiff.repositoryName)}</div>`;
  root.innerHTML = `
    <div class="toolwindow-shell branch-diff-shell">
      <div class="branch-diff-header">
        <span class="branch-diff-label">${branchDiff.loaded ? label : ""}</span>
        ${init.otherBranch || !branchDiff.loaded ? "" : '<button class="btn-link" id="branch-diff-swap">Swap branches</button>'}
        <span class="aux-toolbar-spacer"></span>
        <button class="icon-btn" id="branch-diff-refresh" title="Refresh"><span class="codicon codicon-refresh"></span></button>
      </div>
      <div class="branch-diff-body">${body}</div>
    </div>`;

  root.querySelector("#branch-diff-swap")?.addEventListener("click", () => {
    branchDiff.swapped = !branchDiff.swapped;
    vscode.postMessage({ type: "set-branch-diff-swap-sides", swapSides: branchDiff.swapped });
    render();
  });
  root.querySelector("#branch-diff-refresh")?.addEventListener("click", () => {
    vscode.postMessage({ type: "fetch-branch-diff" });
  });
  const tree = root.querySelector<HTMLElement>("#branch-diff-tree");
  if (!tree) return;
  tree.querySelectorAll<HTMLElement>(".tree-dir").forEach((dir) => {
    dir.addEventListener("click", () => {
      const children = dir.nextElementSibling as HTMLElement | null;
      const collapsed = children?.classList.toggle("hidden") ?? false;
      const toggle = dir.querySelector(".tree-toggle");
      toggle?.classList.toggle("codicon-chevron-down", !collapsed);
      toggle?.classList.toggle("codicon-chevron-right", collapsed);
    });
  });
  const files = Array.from(tree.querySelectorAll<HTMLElement>(".file-node"));
  const select = (node: HTMLElement) => {
    files.forEach((candidate) => {
      const selected = candidate === node;
      candidate.classList.toggle("selected", selected);
      candidate.setAttribute("aria-selected", selected ? "true" : "false");
      candidate.tabIndex = selected ? 0 : -1;
    });
    branchDiff.selectedPath = node.dataset.path ?? "";
    node.focus();
  };
  const restored = files.find((node) => node.dataset.path === branchDiff.selectedPath);
  files.forEach((node) => {
    node.classList.toggle("selected", node === restored);
    node.addEventListener("click", () => select(node));
    node.addEventListener("dblclick", () => openBranchDiffFile(node.dataset.path!));
    node.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      select(node);
      showBranchDiffFileMenu(event as MouseEvent, node.dataset.path!);
    });
  });
  tree.addEventListener("keydown", (event) => {
    const current = files.findIndex((node) => node.classList.contains("selected"));
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = files[Math.max(0, Math.min(files.length - 1, current + (event.key === "ArrowDown" ? 1 : -1)))];
      if (next) select(next);
    } else if (current >= 0 && (event.key === "Enter" || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "d"))) {
      event.preventDefault();
      openBranchDiffFile(files[current].dataset.path!);
    } else if (current >= 0 && event.key === "F4" && !_branchDiffInit?.otherBranch) {
      event.preventDefault();
      vscode.postMessage({ type: "open-file-in-editor", path: getBranchDiffChange(files[current].dataset.path!)?.path ?? files[current].dataset.path! });
    }
  });
}

function showBranchDiffFileMenu(event: MouseEvent, filePath: string): void {
  removeContextMenu();
  const init = _branchDiffInit!;
  const file = getBranchDiffChange(filePath);
  const currentPath = file?.path ?? filePath;
  const items: MenuItem[] = [
    { label: "Show Diff", icon: "diff", kbd: "⌘D", action: () => openBranchDiffFile(filePath) },
  ];
  if (!init.otherBranch) {
    items.push(
      {
        label: "Jump to Source",
        kbd: "F4",
        disabled: file?.status === "deleted",
        action: () => vscode.postMessage({ type: "open-file-in-editor", path: currentPath }),
      },
      { kind: "separator" },
      {
        // compare.branches.diff.panel.get.from.branch.action
        label: "Get from Branch",
        description: `Replace file content with its version from branch ${init.branch}`,
        action: () => vscode.postMessage({ type: "get-from-branch", filePaths: [currentPath] }),
      },
    );
  }
  items.push(
    { kind: "separator" },
    { label: "Copy Path", action: () => vscode.postMessage({ type: "copy-file-path", path: filePath, relative: true }) },
  );
  showContextMenu(event.clientX, event.clientY, items, { caption: "Changes" });
}

function renderCommitDetail(): void {
  const container = document.getElementById("commit-detail");
  const panel = document.getElementById("detail-panel");
  const resizeHandle = document.getElementById("resize-details");
  if (!container) return;

  // CompareBranchesPanel keeps its show-on-selection side panel.
  if (_isComparePanel) {
    if (!state.selectedCommit && state.compare) {
      renderComparePaneDetail(state.compare.activePane);
      return;
    }
  } else if (state.activeTab === "console") {
    container.innerHTML = "";
    return;
  }

  const commits = getDetailCommits();
  const multi = commits.length > 1;
  const commit = commits[0];
  let files: FileChange[] = state.selectedFiles;
  if (state.fileHistoryMode && !state.fileHistoryAllFiles && !_isComparePanel) {
    const change = getHistoryFileChange(files);
    if (change) files = [change];
  }
  let changesLoading = state.detailLoading;
  if (multi) {
    requestMultiSelectionChanges(commits);
    files = state.multiChanges?.files ?? [];
    changesLoading = state.multiChanges?.loading !== false;
  }
  // VcsLogAsyncChangesTreeModel.HAS_AFFECTED_FILES: a Paths filter is set.
  const hasAffectedFiles = !state.fileHistoryMode && !_isComparePanel && !!state.filter.paths?.length;
  if (hasAffectedFiles && state.showOnlyAffectedChanges) files = affectedChanges(files, state.filter.paths ?? []);
  const moduleName = getRepositoryName(commit?.root ?? repositoryIdentity?.workspaceRoot) || state.currentRepositoryName;
  const mergeParents = !multi && !state.fileHistoryMode && !_isComparePanel && commit && state.selectedCommit?.hash === commit.hash
    ? state.selectedChangesToParents
    : null;
  const showDetails = (state.fileHistoryMode ? state.historyDetailsVisible : state.detailsVisible) || _isComparePanel;
  const detailProportion = getDetailsSplitProportion();
  const shownCommits = commits.slice(0, MAX_DETAIL_COMMITS);
  const filesStyle = !_isComparePanel && showDetails ? ` style="flex:${(detailProportion * 100).toFixed(2)} 1 0"` : "";
  const metaStyle = !_isComparePanel ? ` style="flex:${((1 - detailProportion) * 100).toFixed(2)} 1 0"` : "";

  container.innerHTML = `
    <div class="commit-detail-layout">
      <section class="detail-files"${filesStyle}>
        <div class="files-header" role="toolbar" aria-label="Changes toolbar">
          <button class="icon-btn" id="btn-show-diff" title="Show Diff" ${files.length === 0 && !(mergeParents && state.showChangesFromParents) ? "disabled" : ""}><span class="codicon codicon-diff"></span></button>
          <button class="icon-btn" id="btn-revert-selected-changes" title="Revert Selected Changes" ${files.length === 0 || multi ? "disabled" : ""}><span class="codicon codicon-discard"></span></button>
          ${commits.length > 0 ? `<button class="icon-btn" id="btn-changes-history" title="History Up to Here" ${files.length === 0 || multi ? "disabled" : ""}><span class="codicon codicon-history"></span></button>` : "" /* TabbedShowHistoryForRevisionAction: invisible without a selected commit (no VCS data) */}
          ${hasAffectedFiles ? `<button class="icon-btn ${state.showOnlyAffectedChanges ? "active" : ""}" id="btn-only-affected" title="Show Only Affected Changes" aria-pressed="${state.showOnlyAffectedChanges}"><span class="codicon codicon-folder"></span></button>` : ""}
          <button class="icon-btn" id="btn-changes-options" title="View Options" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-eye"></span></button>
          <span class="files-toolbar-spacer"></span>
          <button class="icon-btn" id="btn-changes-expand-all" title="Expand All" ${files.length === 0 ? "disabled" : ""}><span class="codicon codicon-expand-all"></span></button>
          <button class="icon-btn" id="btn-changes-collapse-all" title="Collapse All" ${files.length === 0 ? "disabled" : ""}><span class="codicon codicon-collapse-all"></span></button>
        </div>
        <div class="file-tree" id="file-tree" role="tree" tabindex="0" aria-label="Changed files">
          ${
            !commit
              ? '<div class="detail-empty-status">Select commit to view changes</div>'
              : changesLoading
                ? '<div class="detail-loading" role="status"><span class="state-spinner" aria-hidden="true"></span><span>Loading…</span></div>'
                : mergeParents && (files.length > 0 || state.showChangesFromParents)
                  ? renderMergeChangesTree(files, mergeParents, moduleName)
                  : mergeParents
                    // VcsLogChangesTreeComponents.updateStatusText (vcs.log.changes.no.merge.conflicts.status).
                    ? '<div class="detail-empty-status">No merged conflicts.<br><a href="#" class="detail-link" id="btn-show-changes-to-parents">Show changes to parents</a></div>'
                    : files.length === 0
                      ? '<div class="detail-empty-status">No changes</div>'
                      : renderChangesTree(files, moduleName)
          }
        </div>
      </section>
      ${showDetails && !_isComparePanel ? '<div class="changes-details-resize" id="resize-changes-details" role="separator" tabindex="0" aria-orientation="horizontal" aria-label="Resize changes and details" aria-valuemin="10" aria-valuemax="90" aria-valuenow="' + Math.round(detailProportion * 100) + '"></div>' : ""}
      ${showDetails ? `<section class="detail-meta"${metaStyle}>
        ${
          !commit
            ? '<div class="detail-empty-status">No commits selected</div>'
            : shownCommits.map((item) => renderCommitDetailsPanel(item, !multi)).join('<div class="detail-separator"></div>') +
              (commits.length > MAX_DETAIL_COMMITS
                ? `<div class="detail-separator"></div><div class="detail-overflow">(showing ${MAX_DETAIL_COMMITS} of ${commits.length} selected commits)</div>`
                : "")
        }
      </section>` : ""}
    </div>
  `;

  const changesResize = document.getElementById("resize-changes-details");
  if (changesResize) {
    setupProportionSplitter(
      changesResize,
      () => container.querySelector<HTMLElement>(".commit-detail-layout"),
      true,
      () => ({ min: 0.1, max: 0.9 }),
      applyDetailsSplit,
      getDetailsSplitProportion,
    );
  }

  container.querySelectorAll<HTMLElement>("[data-copy-hash]").forEach((el) => {
    const copy = () => vscode.postMessage({ type: "copy-to-clipboard", text: el.dataset.copyHash! });
    el.addEventListener("click", copy);
    el.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        copy();
      }
    });
  });

  // A parent link: the parent in the shown commit's repository.
  container.querySelectorAll<HTMLElement>(".go-to-hash").forEach((el) => {
    el.addEventListener("click", (event) => {
      event.preventDefault();
      goToCommit(el.dataset.hash!, state.selectedCommit?.root ?? "");
    });
  });

  const openFileDiff = (filePath: string, parent?: string) => {
    if (!commit) return;
    if (parent) {
      // A change to one parent of a merge (Show Changes to Parents).
      const change = mergeParents?.find((entry) => entry.parent === parent)?.files.find((candidate) => candidate.path === filePath);
      vscode.postMessage({
        type: "open-diff",
        filePath,
        leftRef: change?.status === "added" ? "__empty__" : parent,
        rightRef: change?.status === "deleted" ? "__empty__" : commit.hash,
        leftFilePath: change?.oldPath || filePath,
        rightFilePath: filePath,
        title: `${filePath} (${parent.slice(0, 8)} ↔ ${commit.hash.slice(0, 8)})`,
        // The merge's repository: its parents are a commit of every clone too.
        ...inRepository(commit.root),
      });
      return;
    }
    if (!multi) {
      openDetailFileDiff(commit.hash, filePath, files);
      return;
    }
    const change = (files as MergedChange[]).find((candidate) => candidate.path === filePath);
    if (!change) return;
    vscode.postMessage({
      type: "open-diff",
      filePath,
      leftRef: change.leftRef,
      rightRef: change.rightRef,
      leftFilePath: change.leftPath,
      rightFilePath: filePath,
    });
  };

  document.getElementById("btn-show-diff")?.addEventListener("click", () => {
    const selectedNode = container.querySelector<HTMLElement>(".file-node.selected");
    if (selectedNode) {
      openFileDiff(selectedNode.dataset.path!, selectedNode.dataset.parent);
      return;
    }
    const target = state.selectedDetailFilePath || files[0]?.path;
    if (target) openFileDiff(target);
  });
  document.getElementById("btn-show-changes-to-parents")?.addEventListener("click", (event) => {
    event.preventDefault();
    state.showChangesFromParents = true;
    persistUiState();
    renderCommitDetail();
  });
  // Vcs.RevertSelectedChanges (Vcs.RepositoryChangesBrowserToolbar), shared with the changes menu.
  document.getElementById("btn-revert-selected-changes")?.addEventListener("click", () => {
    const selected = selectedDetailPaths();
    const targets = selected.length > 0 ? selected : files[0] ? [files[0].path] : [];
    if (targets.length > 0 && commit && !multi) {
      vscode.postMessage({ type: "apply-selected-changes", hash: commit.hash, filePaths: targets, reverse: true });
    }
  });
  // Vcs.ShowHistoryForRevision (Vcs.RepositoryChangesBrowserToolbar).
  document.getElementById("btn-changes-history")?.addEventListener("click", () => {
    const target = files.find((file) => file.path === state.selectedDetailFilePath) ?? files[0];
    if (target && commit && !multi && target.status !== "deleted") {
      vscode.postMessage({ type: "show-file-history-up-to", hash: commit.hash, filePath: target.path });
    }
  });
  // Vcs.Log.ShowOnlyAffectedChanges
  document.getElementById("btn-only-affected")?.addEventListener("click", () => {
    state.showOnlyAffectedChanges = !state.showOnlyAffectedChanges;
    persistUiState();
    renderCommitDetail();
  });
  document.getElementById("btn-changes-options")?.addEventListener("click", (event) => {
    showChangesViewOptionsMenu(event.currentTarget as HTMLElement);
  });
  // IdeActions.ACTION_EXPAND_ALL / ACTION_COLLAPSE_ALL of the changes tree.
  const setAllExpanded = (expanded: boolean) => {
    container.querySelectorAll<HTMLElement>(".tree-dir").forEach((dir) => {
      const children = dir.nextElementSibling;
      if (!children?.classList.contains("tree-children")) return;
      // Collapse All keeps the top node (the module) open, like TreeUtil.collapseAll(tree, 1).
      const keepOpen = !expanded && dir.classList.contains("tree-module");
      children.classList.toggle("hidden", !expanded && !keepOpen);
      const collapsed = children.classList.contains("hidden");
      const toggle = dir.querySelector(".tree-toggle");
      toggle?.classList.toggle("codicon-chevron-right", collapsed);
      toggle?.classList.toggle("codicon-chevron-down", !collapsed);
      const icon = dir.querySelector(".dir-icon:not(.codicon-root-folder)");
      icon?.classList.toggle("codicon-folder", collapsed);
      icon?.classList.toggle("codicon-folder-opened", !collapsed);
    });
  };
  document.getElementById("btn-changes-expand-all")?.addEventListener("click", () => setAllExpanded(true));
  document.getElementById("btn-changes-collapse-all")?.addEventListener("click", () => setAllExpanded(false));

  container.querySelectorAll(".tree-dir .tree-toggle").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const dir = (el as HTMLElement).closest(".tree-dir")!;
      const children = dir.nextElementSibling;
      if (children?.classList.contains("tree-children")) {
        children.classList.toggle("hidden");
        const collapsed = children.classList.contains("hidden");
        el.classList.toggle("codicon-chevron-right", collapsed);
        el.classList.toggle("codicon-chevron-down", !collapsed);
        const folderIcon = dir.querySelector(".dir-icon:not(.codicon-root-folder)");
        folderIcon?.classList.toggle("codicon-folder", collapsed);
        folderIcon?.classList.toggle("codicon-folder-opened", !collapsed);
      }
    });
  });

  // ChangesTree selection: ⌘/Ctrl-click toggles a file, Shift-click extends from the lead.
  const showDetailSelection = () => {
    const paths = new Set(selectedDetailPaths());
    container.querySelectorAll<HTMLElement>(".file-node").forEach((node) => {
      const isSelected = paths.has(node.dataset.path ?? "");
      node.classList.toggle("selected", isSelected);
      node.setAttribute("aria-selected", isSelected ? "true" : "false");
      node.tabIndex = node.dataset.path === state.selectedDetailFilePath ? 0 : -1;
    });
  };
  showDetailSelection();
  container.querySelectorAll(".file-node").forEach((el) => {
    el.addEventListener("click", (event) => {
      const filePath = (el as HTMLElement).dataset.path!;
      const mouse = event as MouseEvent;
      const previous = selectedDetailPaths();
      if (mouse.metaKey || mouse.ctrlKey) {
        detailFileSelection.clear();
        previous.forEach((path) => detailFileSelection.add(path));
        if (detailFileSelection.has(filePath) && detailFileSelection.size > 1) detailFileSelection.delete(filePath);
        else detailFileSelection.add(filePath);
      } else if (mouse.shiftKey && state.selectedDetailFilePath) {
        const order = Array.from(container.querySelectorAll<HTMLElement>(".file-node")).map((node) => node.dataset.path ?? "");
        const from = order.indexOf(state.selectedDetailFilePath);
        const to = order.indexOf(filePath);
        detailFileSelection.clear();
        order.slice(Math.min(from, to), Math.max(from, to) + 1).forEach((path) => detailFileSelection.add(path));
        detailFileSelection.add(state.selectedDetailFilePath);
        showDetailSelection();
        (el as HTMLElement).focus();
        return;
      } else {
        detailFileSelection.clear();
        detailFileSelection.add(filePath);
      }
      state.selectedDetailFilePath = detailFileSelection.has(filePath) ? filePath : [...detailFileSelection][0] ?? filePath;
      showDetailSelection();
      (el as HTMLElement).focus();
      if (!multi && detailFileSelection.size === 1) showDiffPreview(filePath);
    });
    el.addEventListener("dblclick", () => {
      openFileDiff((el as HTMLElement).dataset.path!, (el as HTMLElement).dataset.parent);
    });
    el.addEventListener("keydown", (event) => {
      const keyboardEvent = event as KeyboardEvent;
      if (keyboardEvent.key === "Enter") {
        keyboardEvent.preventDefault();
        openFileDiff((el as HTMLElement).dataset.path!, (el as HTMLElement).dataset.parent);
        return;
      }
      if (keyboardEvent.key !== "ArrowDown" && keyboardEvent.key !== "ArrowUp") return;
      keyboardEvent.preventDefault();
      const nodes = Array.from(container.querySelectorAll<HTMLElement>(".file-node"));
      const index = nodes.indexOf(el as HTMLElement);
      const next = Math.max(0, Math.min(nodes.length - 1, index + (keyboardEvent.key === "ArrowDown" ? 1 : -1)));
      nodes[next]?.click();
    });
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (!commit) return;
      const filePath = (el as HTMLElement).dataset.path!;
      if (!selectedDetailPaths().includes(filePath)) {
        detailFileSelection.clear();
        detailFileSelection.add(filePath);
        state.selectedDetailFilePath = filePath;
        showDetailSelection();
      }
      const file = files.find((candidate) => candidate.path === filePath);
      const hash = multi ? (file as MergedChange | undefined)?.rightRef ?? commit.hash : commit.hash;
      const paths = selectedDetailPaths().filter((path) => files.some((candidate) => candidate.path === path));
      showFileContextMenu(e as MouseEvent, hash, filePath, file?.oldPath, file?.status, {
        paths: multi ? [filePath] : paths,
        total: (state.selectedFiles ?? []).length,
        singleCommit: !multi && !state.fileHistoryMode && !_isComparePanel,
      });
    });
  });

  const detailFileTree = document.getElementById("file-tree");
  const detailFileNodes = Array.from(
    container.querySelectorAll<HTMLElement>(".file-node"),
  );
  const initialDetailFile =
    detailFileNodes.find((node) => node.dataset.path === state.selectedDetailFilePath) ||
    detailFileNodes[0];
  if (initialDetailFile) initialDetailFile.tabIndex = 0;
  detailFileTree?.addEventListener("keydown", (event) => {
    if (event.target !== detailFileTree) return;
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Enter") return;
    const target = initialDetailFile || detailFileNodes[0];
    if (!target) return;
    target.focus();
    if (event.key === "Enter") target.click();
    event.preventDefault();
  });

  // Render branches containing if available
  if (!multi) renderBranchesContaining();
}

/**
 * Vcs.Log.ChangesBrowser.PresentationSettings: ChangesView.GroupBy (Directory,
 * Module), then Vcs.Log.LayoutConfiguration (Show Details, Show Diff Preview).
 */
function showChangesViewOptionsMenu(anchor: HTMLElement): void {
  anchor.setAttribute("aria-expanded", "true");
  const rect = anchor.getBoundingClientRect();
  const toggle = (label: string, checked: boolean, apply: () => void): MenuItem => ({
    label,
    checked,
    action: () => {
      apply();
      persistUiState();
      renderCommitDetail();
    },
  });
  showContextMenu(rect.left, rect.bottom, [
    { kind: "group", label: "Group By" },
    toggle("Directory", state.fileViewMode === "tree", () => {
      state.fileViewMode = state.fileViewMode === "tree" ? "flat" : "tree";
    }),
    toggle("Module", state.changesGroupByModule, () => {
      state.changesGroupByModule = !state.changesGroupByModule;
    }),
    { kind: "group", label: "Layout" },
    toggle("Show Details", state.fileHistoryMode ? state.historyDetailsVisible : state.detailsVisible, () => {
      if (state.fileHistoryMode) state.historyDetailsVisible = !state.historyDetailsVisible;
      else state.detailsVisible = !state.detailsVisible;
    }),
    toggle("Show Diff Preview", isDiffPreviewShown(), () => {
      setDiffPreviewShown(!isDiffPreviewShown());
    }),
  ], { caption: "View Options" });
}

function openDetailFileDiff(
  hash: string,
  filePath: string,
  files: FileChange[],
  preview = false,
): void {
  const file = files.find((candidate) => candidate.path === filePath);
  vscode.postMessage({
    type: "open-diff",
    hash,
    filePath,
    leftFilePath: file?.oldPath || filePath,
    rightFilePath: filePath,
    ...(preview ? { preview: true } : {}),
  });
}

/** Vcs.Log.ShowDiffPreview of the shown Log or File History tab. */
function isDiffPreviewShown(): boolean {
  return state.fileHistoryMode ? state.historyDiffPreview : state.logDiffPreview;
}

function setDiffPreviewShown(shown: boolean): void {
  if (state.fileHistoryMode) state.historyDiffPreview = shown;
  else state.logDiffPreview = shown;
  if (shown) showDiffPreview();
}

/**
 * The diff preview of the selection (VcsLogChangeProcessor / FileHistoryDiffProcessor).
 * VS Code has no diff component for a webview, so the preview is an editor
 * preview tab that keeps the focus in the Log (EditorTabDiffPreview).
 */
function showDiffPreview(filePath = state.selectedDetailFilePath): void {
  const commit = state.selectedCommit;
  if (!isDiffPreviewShown() || !commit || state.detailLoading || state.selectedCommits.size > 1) return;
  const file = (filePath && state.selectedFiles.find((candidate) => candidate.path === filePath)) ||
    (state.fileHistoryMode && getHistoryFileChange(state.selectedFiles)) || state.selectedFiles[0];
  if (file) openDetailFileDiff(commit.hash, file.path, state.selectedFiles, true);
}

interface FileTreeNode {
  name: string;
  path: string;
  isDir: boolean;
  /** The Module grouping node (repository root). */
  isModule?: boolean;
  children: FileTreeNode[];
  file?: FileChange;
  fileCount: number;
}

function buildFileTree(files: FileChange[]): FileTreeNode[] {
  const root: FileTreeNode = {
    name: "",
    path: "",
    isDir: true,
    children: [],
    fileCount: 0,
  };

  for (const file of files) {
    const parts = file.path.split("/");
    let current = root;
    let pathSoFar = "";

    for (let i = 0; i < parts.length; i++) {
      pathSoFar += (i > 0 ? "/" : "") + parts[i];
      const isLast = i === parts.length - 1;

      if (isLast) {
        current.children.push({
          name: parts[i],
          path: file.path,
          isDir: false,
          children: [],
          file,
          fileCount: 0,
        });
      } else {
        let existing = current.children.find(
          (c) => c.name === parts[i] && c.isDir,
        );
        if (!existing) {
          existing = {
            name: parts[i],
            path: pathSoFar,
            isDir: true,
            children: [],
            fileCount: 0,
          };
          current.children.push(existing);
        }
        current = existing;
      }
    }
  }

  // Compute file counts
  function countFiles(node: FileTreeNode): number {
    if (!node.isDir) return 1;
    node.fileCount = node.children.reduce((sum, c) => sum + countFiles(c), 0);
    return node.fileCount;
  }
  countFiles(root);

  // Collapse single-child directories
  function collapse(nodes: FileTreeNode[]): FileTreeNode[] {
    return nodes.map((node) => {
      if (node.isDir && node.children.length === 1 && node.children[0].isDir) {
        const child = node.children[0];
        return collapse([
          {
            ...child,
            name: `${node.name}/${child.name}`,
            fileCount: child.fileCount,
          },
        ])[0];
      }
      if (node.isDir) {
        node.children = collapse(node.children);
      }
      return node;
    });
  }

  // ChangesBrowserNode ordering: directories before files, each by name.
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  const sortNodes = (nodes: FileTreeNode[]): FileTreeNode[] => {
    for (const node of nodes) if (node.isDir) node.children = sortNodes(node.children);
    return nodes.sort((a, b) => (a.isDir === b.isDir ? collator.compare(a.name, b.name) : a.isDir ? -1 : 1));
  };
  return sortNodes(collapse(root.children));
}

/**
 * ChangesView.GroupBy "Module": the changes under their module, here the
 * repository root ("repo 4 files").
 */
function wrapInModuleNode(nodes: FileTreeNode[], files: FileChange[], moduleName: string): FileTreeNode[] {
  if (!state.changesGroupByModule || !moduleName || files.length === 0) return nodes;
  return [{ name: moduleName, path: "", isDir: true, isModule: true, children: nodes, fileCount: files.length }];
}

/** The changes browser content: the Directory / Module grouping of the files. */
function renderChangesTree(files: FileChange[], moduleName: string, depth = 0, parent?: string): string {
  const nodes = state.fileViewMode === "tree"
    ? buildFileTree(files)
    : files.map((file): FileTreeNode => ({ name: file.path, path: file.path, isDir: false, children: [], file, fileCount: 0 }));
  return renderFileTree(wrapInModuleNode(nodes, files, moduleName), depth, parent);
}

/**
 * VcsLogAsyncChangesTreeModel.buildTreeModelSync of a merge: the merged
 * conflicts (or a "No merged conflicts" node), then with Show Changes to
 * Parents one "Changes to <hash> <subject>" node per parent.
 */
function renderMergeChangesTree(
  files: FileChange[],
  parents: Array<{ parent: string; subject: string; files: FileChange[] }>,
  moduleName: string,
): string {
  let html = files.length > 0
    ? renderChangesTree(files, moduleName)
    : '<div class="tree-tag-node">No merged conflicts</div>';
  if (!state.showChangesFromParents) return html;
  for (const entry of parents) {
    if (entry.files.length === 0) continue;
    const subject = entry.subject ? ` ${shortenTextWithEllipsis(entry.subject, 50)}` : "";
    html += `
        <div class="tree-dir tree-parent-node">
          <span class="tree-toggle codicon codicon-chevron-down"></span>
          <span class="dir-name">${escapeHtml(`Changes to ${entry.parent.slice(0, 8)}${subject}`)}</span>
        </div>
        <div class="tree-children">${renderChangesTree(entry.files, moduleName, 1, entry.parent)}</div>`;
  }
  return html;
}

/** Change.getOriginText: "- renamed from a.txt" in the same directory, else "- moved from ../a/b.txt". */
function changeOriginText(file: FileChange | undefined): string {
  if (!file?.oldPath || file.oldPath === file.path) return "";
  const dirOf = (path: string) => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  const oldDir = dirOf(file.oldPath);
  const newDir = dirOf(file.path);
  const oldName = file.oldPath.slice(oldDir ? oldDir.length + 1 : 0);
  if (oldDir === newDir) return `- renamed from ${oldName}`;
  // VcsPathPresenter.getPresentableRelativePath: the old file relative to the new directory.
  const from = newDir ? newDir.split("/") : [];
  const to = file.oldPath.split("/");
  let common = 0;
  while (common < from.length && common < to.length - 1 && from[common] === to[common]) common++;
  const relative = [...from.slice(common).map(() => ".."), ...to.slice(common)].join("/");
  return `- moved from ${relative}`;
}

function renderFileTree(nodes: FileTreeNode[], depth: number, parent?: string): string {
  return nodes
    .map((node) => {
      const indent = depth * 16;
      if (node.isDir) {
        return `
        <div class="tree-dir${node.isModule ? " tree-module" : ""}" style="padding-left: ${indent}px;">
          <span class="tree-toggle codicon codicon-chevron-down"></span>
          <span class="dir-icon codicon ${node.isModule ? "codicon-root-folder" : "codicon-folder-opened"}"></span>
          <span class="dir-name">${escapeHtml(node.name)}</span>
          <span class="file-count">${node.fileCount} file${node.fileCount > 1 ? "s" : ""}</span>
        </div>
        <div class="tree-children">${renderFileTree(node.children, depth + 1, parent)}</div>
      `;
      }
      const statusClass = `file-status-${node.file?.status || "modified"}`;
      const selectedClass = state.selectedDetailFilePath === node.path ? " selected" : "";
      // Without Directory grouping: the file name, then its directory in gray.
      const slash = node.name.lastIndexOf("/");
      const fileName = slash >= 0 ? node.name.slice(slash + 1) : node.name;
      const dirHint = slash >= 0 ? node.name.slice(0, slash) : "";
      const origin = changeOriginText(node.file);
      return `
      <div class="file-node ${statusClass}${selectedClass}" style="padding-left: ${indent}px;"
        data-path="${escapeHtml(node.path)}"${parent ? ` data-parent="${escapeHtml(parent)}"` : ""} tabindex="-1" role="treeitem" aria-selected="${selectedClass ? "true" : "false"}">
        <span class="file-icon">${getFileIcon(fileName)}</span>
        <span class="file-name">${escapeHtml(fileName)}</span>
        ${dirHint ? `<span class="file-dir-hint">${escapeHtml(dirHint)}</span>` : ""}
        ${origin ? `<span class="file-origin">${escapeHtml(origin)}</span>` : ""}
      </div>
    `;
    })
    .join("");
}

// ── Context Menus ──

function showCompareCommitContextMenuAt(x: number, y: number, hash: string, root?: string): void {
  showCompareCommitContextMenu(
    { clientX: x, clientY: y } as MouseEvent,
    hash,
    root,
  );
}

/**
 * CompareBranchesPanel has a deliberately small message surface. Keep this
 * menu limited to commit inspection actions that its host routes; branch,
 * history-rewrite, reset, apply and browser actions belong to the main Log.
 */
/** @param root the row's repository with several repositories. */
function showCompareCommitContextMenu(e: MouseEvent, hash: string, root?: string): void {
  removeContextMenu();
  const commit = findCommitByHash(hash, root);
  if (!commit) return;

  const items: MenuItem[] = [
    { kind: "group", label: "Copy" },
    {
      label: "Copy Commit Hash",
      icon: "⧉",
      action: () =>
        vscode.postMessage({ type: "copy-to-clipboard", text: hash }),
    },
    {
      label: "Copy Revision Number",
      icon: "⧉",
      action: () =>
        vscode.postMessage({
          type: "copy-to-clipboard",
          text: commit.shortHash,
        }),
    },
    {
      label: "Copy Commit Message",
      icon: "⌶",
      action: () =>
        vscode.postMessage({
          type: "copy-to-clipboard",
          text: commit.subject,
        }),
    },
    { kind: "separator" },
    { kind: "group", label: "Inspect" },
    {
      label: "Show Commit Details",
      icon: "⌶",
      action: () => selectCommitRow(hash, commit.root ?? ""),
    },
    {
      label: "Show Diff",
      icon: "⇆",
      action: () => openCommitFirstDiff(hash, commit.root ?? ""),
    },
    {
      label: "Compare with Local",
      icon: "⇆",
      action: () => vscode.postMessage({ type: "compare-with-local", hash, ...inRepository(commit.root) }),
    },
  ];

  showContextMenu(e.clientX, e.clientY, items, {
    hash: commit.shortHash,
    subject: commit.subject,
  });
}

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || "");

/** CopyRevisionNumberAction: the selected hashes from old to new, separated by spaces. */
function copySelectedRevisionNumbers(): void {
  const hashes = state.commits
    .filter((commit) => isRowMultiSelected(commit) || isSameCommitRow(commit, state.selectedCommit))
    .map((commit) => commit.hash)
    .reverse();
  if (hashes.length > 0) vscode.postMessage({ type: "copy-to-clipboard", text: hashes.join(" ") });
}

function showCommitContextMenuAt(x: number, y: number, hash: string, root?: string): void {
  showCommitContextMenu({ clientX: x, clientY: y } as MouseEvent, hash, root);
}

/** @param root the clicked row's repository (one hash can be a row of several roots). */
function showCommitContextMenu(e: MouseEvent, hash: string, root?: string): void {
  removeContextMenu();
  const commit = findCommitByHash(hash, root);
  if (!commit) return;

  const isHead = commit.refs.some((r) => r.type === "head");
  const multiSelected =
    state.selectedCommits.size > 1 && isRowMultiSelected(commit);
  // Oldest first, as IntelliJ applies multi-commit operations.
  const selected = multiSelected ? multiSelectedRows().reverse() : [commit];
  const selectedHashes = selected.map((c) => c.hash);
  // A selection of several roots: actions on several commits run per repository
  // (VcsLogUtil.groupByRoot); the ones that need one repository are disabled.
  const crossRoot = selectionRoots(selected).size > 1 ? "Selected commits are from different repositories" : undefined;
  const perRoot = (post: (hashes: string[], root?: string) => void) => {
    for (const root of selectionRoots(selected)) {
      post(selected.filter((c) => (c.root ?? "") === root).map((c) => c.hash), root || undefined);
    }
  };
  const child = state.commits.find((candidate) => candidate.parents.includes(hash) && (candidate.root ?? "") === (commit.root ?? ""));
  const parent = commit.parents[0];
  const hasMerge = selected.some((c) => c.parents.length > 1);
  // GitCommitEditingActionBase: why the history of the selection cannot be edited.
  const editingProblem = commitEditingProblem(selected);
  const nothingToCommit = !state.logActions.hasLocalChanges ? "Nothing to commit" : undefined;
  const items: MenuItem[] = [];

  // ── Vcs.Log.ContextMenu + Dvcs.Log.ContextMenu (IntelliJ order) ──
  items.push(
    {
      label: "Copy Revision Number",
      icon: "copy",
      kbd: "⌥⇧⌘C",
      action: () =>
        // CopyRevisionNumberAction: "we want hashes from old to new".
        vscode.postMessage({ type: "copy-to-clipboard", text: selectedHashes.join(" ") }),
    },
    {
      label: "Create Patch…",
      icon: "diff-single",
      disabled: !!crossRoot,
      description: crossRoot,
      action: () =>
        multiSelected
          ? vscode.postMessage({ type: "create-patch-from-commits", hashes: selectedHashes })
          : vscode.postMessage({ type: "create-patch-from-commit", hash }),
    },
    {
      label: "Cherry-Pick",
      icon: "cherry-pick",
      action: () => {
        if (multiSelected) {
          perRoot((hashes, root) => vscode.postMessage({ type: "cherry-pick-multiple", hashes, ...(root ? { repositoryRoot: root } : {}) }));
          state.selectedCommits.clear();
        } else {
          vscode.postMessage({ type: "cherry-pick", hash });
        }
      },
    },
    { kind: "separator" },
  );
  if (!multiSelected) {
    // Git.Log.ContextMenu.CheckoutBrowse: GitCheckoutActionGroup turns into a
    // "Checkout" popup when local branches (other than the current) point here.
    const checkoutBranches = commit.refs
      .filter((ref) => ref.type === "local" && ref.name !== state.currentBranch)
      .map((ref) => ref.name);
    // The row's repository (several roots): the revision and the branches pointing here are its.
    const checkoutRevision = (label: string): MenuItem => ({
      label,
      action: () => vscode.postMessage({ type: "checkout-branch", name: hash, ...inRepository(commit.root) }),
    });
    if (checkoutBranches.length > 0) {
      items.push({
        kind: "submenu",
        label: "Checkout",
        items: [
          ...checkoutBranches.map((name): MenuItem => ({
            label: name,
            action: () => vscode.postMessage({ type: "checkout-branch", name, ...inRepository(commit.root) }),
          })),
          checkoutRevision(`Revision '${commit.shortHash}'`),
        ],
      });
    } else {
      items.push(checkoutRevision(`Checkout Revision '${commit.shortHash}'`));
    }
  }
  // Shown but disabled for several commits.
  items.push({
    label: "Show Repository at Revision",
    disabled: multiSelected,
    action: () => vscode.postMessage({ type: "browse-repo-at-revision", hash }),
  });
  if (selected.length === 2) {
    items.push({
      // CompareRevisionsFromLogAction: AllIcons.Actions.Diff
      label: "Compare Versions",
      icon: "compare-changes",
      disabled: !!crossRoot,
      description: crossRoot,
      action: () =>
        vscode.postMessage({
          type: "compare-two-commits",
          hash1: selectedHashes[0],
          hash2: selectedHashes[1],
        }),
    });
  }
  if (!multiSelected) {
    items.push({
      label: "Compare with Local",
      action: () => vscode.postMessage({ type: "compare-with-local", hash }),
    });
  }
  items.push({ kind: "separator" });

  // ── Git.Log.ContextMenu ──
  items.push(
    {
      label: "Reset Current Branch to Here…",
      icon: "discard",
      disabled: multiSelected,
      action: () => showResetDialog(commit),
    },
    {
      // GitRevertAction: "Revert {0,choice,1#Commit|2#Commits}", merges excluded.
      label: selected.length > 1 ? "Revert Commits" : "Revert Commit",
      disabled: hasMerge,
      description: hasMerge ? "Reverting merge commits is not allowed" : undefined,
      action: () =>
        multiSelected
          ? perRoot((hashes, root) => vscode.postMessage({ type: "revert-commits", hashes: hashes.slice().reverse(), ...(root ? { repositoryRoot: root } : {}) }))
          : vscode.postMessage({ type: "revert-commit", hash }),
    },
  );
  // Single-commit editing actions are hidden for several commits.
  if (!multiSelected) {
    items.push(
      {
        label: "Undo Commit…",
        disabled: !!editingProblem || !isHead,
        description: editingProblem ?? (!isHead ? "The selected commit is not the last in the current branch" : undefined),
        action: () => vscode.postMessage({ type: "uncommit", hash }),
      },
      { kind: "separator" },
      {
        label: "Edit Commit Message…",
        kbd: "F2",
        disabled: !!editingProblem,
        description: editingProblem,
        action: () => vscode.postMessage({ type: "reword-commit", hash }),
      },
      {
        label: "Fixup…",
        disabled: !!(editingProblem ?? nothingToCommit),
        description: editingProblem ?? nothingToCommit,
        action: () => vscode.postMessage({ type: "fixup-commit", hash }),
      },
      {
        label: "Squash Into…",
        disabled: !!(editingProblem ?? nothingToCommit),
        description: editingProblem ?? nothingToCommit,
        action: () => vscode.postMessage({ type: "squash-commit", hash }),
      },
    );
  } else {
    items.push({ kind: "separator" });
  }
  items.push({
    // GitDropLogAction: "Drop Commit" only once the single commit can be edited.
    label: selected.length > 1 || editingProblem ? "Drop Commits" : "Drop Commit",
    danger: true,
    disabled: !!editingProblem,
    description: editingProblem,
    action: () => {
      if (selected.length > 1) {
        vscode.postMessage({ type: "drop-commits", hashes: selectedHashes });
      } else {
        vscode.postMessage({ type: "drop-commit", hash });
      }
    },
  });
  // GitSquashLogAction hides itself for one editable commit.
  if (multiSelected || editingProblem) {
    items.push({
      label: "Squash Commits…",
      disabled: !!editingProblem || selected.length < 2,
      description: editingProblem,
      action: () => vscode.postMessage({ type: "squash-commits", hashes: selectedHashes }),
    });
  }
  if (!multiSelected) {
    items.push({
      label: "Interactively Rebase from Here…",
      disabled: !!editingProblem,
      description: editingProblem,
      action: () => vscode.postMessage({ type: "fetch-interactive-rebase", hash }),
    });
  }
  items.push(
    {
      label: "Push All up to Here…",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "push-up-to-commit", hash }),
    },
    { kind: "separator" },
  );
  // The row's refs act in the row's repository (several roots), as the branches pane's do.
  if (!multiSelected) {
    const refItems = buildCommitRefOperationItems(commit);
    items.push(...(commit.root ? refItems.map((item) => withBranchActionRoot(item, commit.root!)) : refItems));
  }
  items.push(
    {
      label: "New Branch…",
      kbd: "⌥⌘N",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "new-branch-from-commit", from: hash }),
    },
    {
      label: "New Tag…",
      disabled: multiSelected,
      action: () => vscode.postMessage({ type: "new-tag-at-commit", hash }),
    },
    { kind: "separator" },
    {
      label: "Go to Child Commit",
      kbd: "←",
      disabled: multiSelected || !child,
      action: () => goToAdjacentCommit(false, { x: e.clientX, y: e.clientY }),
    },
    {
      label: "Go to Parent Commit",
      kbd: "→",
      disabled: multiSelected || !parent,
      action: () => goToAdjacentCommit(true, { x: e.clientX, y: e.clientY }),
    },
  );
  // Git.Hosting.Open.In.Browser.Group: only for a recognized hosting remote.
  if (state.logActions.webHosting) {
    items.push(
      { kind: "separator" },
      {
        label: "Open in Browser",
        icon: "globe",
        disabled: multiSelected,
        action: () => vscode.postMessage({ type: "open-in-browser", hash }),
      },
      {
        label: "Copy Web Link",
        disabled: multiSelected,
        action: () => vscode.postMessage({ type: "copy-web-link", hash }),
      },
    );
  }

  showContextMenu(e.clientX, e.clientY, items, {
    caption: multiSelected ? `${selected.length} commits` : `Commit ${commit.shortHash}`,
  });
}

/**
 * GitCommitEditingActionBase.checkCommitsEditingAvailability: a merge commit,
 * or a first/last selected commit outside HEAD or pushed to a protected
 * branch. A filtered log cannot tell reachability; the action checks again.
 */
function commitEditingProblem(selected: CommitInfo[]): string | undefined {
  // rebase.log.multiple.commit.editing.action.disabled.multiple.repository.description
  if (selectionRoots(selected).size > 1) return `Selected ${selected.length === 1 ? "commit is" : "commits are"} from different repositories`;
  const merge = selected.find((commit) => commit.parents.length > 1);
  if (merge) return `Selected commit has ${merge.parents.length} parents`;
  if (hasActiveLogFilter() || state.fileHistoryMode || selected.length === 0) return undefined;
  for (const commit of [selected[0], selected[selected.length - 1]]) {
    if (state.inCurrentBranchHashes.size > 0 && !state.inCurrentBranchHashes.has(commit.hash)) {
      return "The commit is not in the current branch";
    }
    const protectedBranch = protectedRemoteBranchContaining(commit.hash);
    if (protectedBranch) return `The commit is already pushed to protected branch '${protectedBranch}'`;
  }
  return undefined;
}

/** findProtectedRemoteBranch over the loaded log: a protected remote branch that reaches `hash`. */
function protectedRemoteBranchContaining(hash: string): string | undefined {
  const patterns = state.logActions.protectedBranches.flatMap((pattern) => {
    try {
      return [new RegExp(`^(?:${pattern})$`)];
    } catch {
      return [];
    }
  });
  const byHash = new Map(state.commits.map((commit) => [commit.hash, commit]));
  for (const commit of state.commits) {
    for (const ref of commit.refs) {
      if (ref.type !== "remote") continue;
      const branch = ref.remote && ref.name.startsWith(`${ref.remote}/`) ? ref.name.slice(ref.remote.length + 1) : ref.name.slice(ref.name.indexOf("/") + 1);
      if (branch === "HEAD" || !patterns.some((regex) => regex.test(branch))) continue;
      const seen = new Set<string>();
      const stack = [commit.hash];
      while (stack.length > 0) {
        const current = stack.pop()!;
        if (current === hash) return ref.name;
        if (seen.has(current)) continue;
        seen.add(current);
        stack.push(...(byHash.get(current)?.parents ?? []));
      }
    }
  }
  return undefined;
}

/**
 * GitLogBranchOperationsActionGroup: "Branch 'x' ▸" / "Tag 'y' ▸" popups with
 * the Refs-panel actions for the refs on this commit (popup "Branches ▸" when
 * more than 2 branches, "Tags ▸" when more than 1 tag). Without branches,
 * GitRebaseOntoCommitAction offers rebasing the current branch onto it.
 */
function buildCommitRefOperationItems(commit: CommitInfo): MenuItem[] {
  // GitRefManager labelsOrderComparator: main/master, origin/main|master, local, remote, then by name.
  const labelOrder = (ref: CommitInfo["refs"][number]) =>
    ref.type === "local"
      ? (ref.name === "main" || ref.name === "master" ? 0 : 2)
      : ref.type === "remote"
        ? (ref.name === "origin/main" || ref.name === "origin/master" ? 1 : 3)
        : 4;
  const byLabelOrder = (a: CommitInfo["refs"][number], b: CommitInfo["refs"][number]) =>
    labelOrder(a) - labelOrder(b) || a.name.localeCompare(b.name, undefined, { numeric: true });
  const branchRefs = commit.refs.filter(
    (ref) => (ref.type === "local" && ref.name !== state.currentBranch) || ref.type === "remote",
  ).sort(byLabelOrder);
  const tagRefs = commit.refs.filter((ref) => ref.type === "tag").sort(byLabelOrder);
  const result: MenuItem[] = [];

  if (branchRefs.length > 0) {
    const grouped = branchRefs.length > 2;
    const branchMenus = branchRefs
      .map((ref): MenuItem | null => {
        const branchItems = buildBranchMenuItems(ref.name);
        if (branchItems.length === 0) return null;
        return { kind: "submenu", label: grouped ? ref.name : `Branch '${ref.name}'`, items: branchItems };
      })
      .filter((item): item is MenuItem => item !== null);
    if (grouped) result.push({ kind: "submenu", label: "Branches", items: branchMenus });
    else result.push(...branchMenus);
  } else if (state.currentBranch && !state.inCurrentBranchHashes.has(commit.hash)) {
    result.push({
      label: `Rebase '${state.currentBranch}' onto Selected Commit`,
      description: `Rebase '${state.currentBranch}' onto ${commit.shortHash} "${commit.subject}"`,
      action: () => vscode.postMessage({ type: "rebase-onto", name: commit.hash }),
    });
  }

  if (tagRefs.length > 0) {
    const grouped = tagRefs.length > 1;
    const tagMenus = tagRefs
      .map((ref): MenuItem | null => {
        // GitBranchPopupActions.TagActions: Merge '<tag>' into '<current>' and Delete only.
        const quoted = (name: string) => `'${truncateBranchNameForMenu(name)}'`;
        const current = getCurrentBranchMenuName();
        const tagItems: MenuItem[] = [
          {
            label: `Merge ${quoted(ref.name)} into ${quoted(current)}`,
            description: `Merge '${ref.name}' into '${current}'`,
            action: () => vscode.postMessage({ type: "merge-branch", name: ref.name }),
          },
          { label: "Delete", action: () => deleteTagLikeIntelliJ(ref.name) },
        ];
        return { kind: "submenu", label: grouped ? ref.name : `Tag '${ref.name}'`, items: tagItems };
      })
      .filter((item): item is MenuItem => item !== null);
    if (grouped) result.push({ kind: "submenu", label: "Tags", items: tagMenus });
    else result.push(...tagMenus);
  }
  return result;
}

/** VcsLogGraphTable.performCopy: one line per selected row with the visible columns. */
function copySelectedCommitRows(): void {
  const rows = state.selectedCommits.size > 1
    ? multiSelectedRows()
    : state.selectedCommit ? [state.selectedCommit] : [];
  if (rows.length === 0) return;
  const text = rows
    .slice(0, 1000)
    .map((commit) => [
      commit.subject,
      ...(state.showAuthorColumn ? [getAuthorPresentation(commit)] : []),
      ...(state.showDateColumn ? [formatDate(getDisplayTimestamp(commit))] : []),
      ...(state.showHashColumn ? [commit.shortHash] : []),
    ].join(" "))
    .join("\n");
  vscode.postMessage({ type: "copy-to-clipboard", text });
}

/**
 * GoToParentOrChildAction: with one target jump to it, with several show the
 * "Select Parent/Child to Navigate" popup.
 */
function goToAdjacentCommit(parent: boolean, anchor?: { x: number; y: number }): void {
  if (state.selectedCommits.size > 1 || !state.selectedCommit) return;
  const commit = state.selectedCommit;
  const targets = parent
    ? commit.parents
    : state.commits.filter((candidate) => candidate.parents.includes(commit.hash) && (candidate.root ?? "") === (commit.root ?? ""))
      .map((candidate) => candidate.hash);
  if (targets.length === 0) return;
  // Parents and children of a row are commits of its own repository.
  if (targets.length === 1) {
    goToCommit(targets[0], commit.root);
    return;
  }
  const row = _contentEl?.querySelector<HTMLElement>(`.commit-row[data-hash="${CSS.escape(commit.hash)}"]`);
  const rect = row?.getBoundingClientRect();
  const items: MenuItem[] = [
    { kind: "group", label: parent ? "Select Parent to Navigate" : "Select Child to Navigate" },
    ...targets.map((hash, index): MenuItem => {
      const target = state.commits.find((candidate) => candidate.hash === hash && (candidate.root ?? "") === (commit.root ?? ""));
      const subject = target ? `"${target.subject.length > 40 ? `${target.subject.slice(0, 37)}...` : target.subject}"` : "";
      const label = target
        ? `${target.shortHash} ${subject} by ${getAuthorPresentation(target)} on ${formatDetailDate(target.authorTimestamp)} at ${formatDetailTime(target.authorTimestamp)}`
        : hash.slice(0, 8);
      return { label: `${index + 1}. ${label}`, action: () => goToCommit(hash, commit.root) };
    }),
  ];
  showContextMenu(anchor?.x ?? rect?.left ?? 16, anchor?.y ?? rect?.bottom ?? 36, items, {
    caption: parent ? "Select Parent to Navigate" : "Select Child to Navigate",
  });
}

/** Vcs.Log.GoToParent / GoToChild: select a commit, loading it if needed. */
/** @param root the commit's repository in a log of several roots. */
function goToCommit(hash: string, root?: string): void {
  state.selectedCommits.clear();
  selectCommit(hash, root);
  if (state.selectedIndex >= 0) ensureRowVisible(state.selectedIndex);
}

/** IntelliJ GitNewResetDialog: "<branch> -> <commit>", the description and the four modes. */
function showResetDialog(commit: CommitInfo): void {
  removeContextMenu();
  document.getElementById("reset-dialog")?.remove();
  // git.reset.mode.* (GitResetMode order).
  const modes: Array<{ value: "soft" | "mixed" | "hard" | "keep"; label: string; description: string }> = [
    { value: "soft", label: "Soft", description: "Files won't change, differences will be staged for commit." },
    { value: "mixed", label: "Mixed", description: "Files won't change, differences won't be staged." },
    { value: "hard", label: "Hard", description: "Files will be reverted to the state of the selected commit.<br>Warning: any local changes will be lost." },
    { value: "keep", label: "Keep", description: "Files will be reverted to the state of the selected commit,<br>but local changes will be kept intact." },
  ];
  const ellipsize = (text: string) => (text.length > 40 ? `${text.slice(0, 39)}…` : text);
  const source = state.currentBranch && state.currentBranch !== "HEAD" ? state.currentBranch : "HEAD";
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "reset-dialog";
  overlay.innerHTML = `
    <div class="modal-dialog" style="width:500px;max-width:calc(100vw - 24px)" role="dialog" aria-labelledby="reset-title">
      <div class="modal-header"><span id="reset-title">Git Reset</span><button class="modal-close" id="reset-close" aria-label="Close">×</button></div>
      <div class="modal-body"><div class="dialog-stack">
        <div class="reset-target"><b>${escapeHtml(source)}</b> -&gt; <b>${escapeHtml(commit.hash.substring(0, 8))}</b> "${escapeHtml(ellipsize(commit.subject))}" by <span class="reset-author">${escapeHtml(ellipsize(commit.authorName))}</span></div>
        <div class="reset-description">This will reset the current branch head to the selected commit,<br>and update the working tree and the index according to the selected mode:</div>
        <div class="reset-modes" role="radiogroup" aria-label="Reset mode">
          ${modes.map((mode) => `
            <label class="reset-mode">
              <input type="radio" name="reset-mode" value="${mode.value}" ${mode.value === lastResetMode ? "checked" : ""}>
              <span class="reset-mode-label">${mode.label}</span>
              <span class="reset-mode-description">${mode.description}</span>
            </label>`).join("")}
        </div>
      </div></div>
      <div class="modal-footer"><span class="ij-footer-spacer"></span><button class="btn" id="reset-cancel">Cancel</button><button class="btn btn-primary" id="reset-confirm">Reset</button></div>
    </div>`;
  document.body.appendChild(overlay);
  const confirm = overlay.querySelector<HTMLButtonElement>("#reset-confirm")!;
  const selectedMode = () =>
    (overlay.querySelector<HTMLInputElement>('input[name="reset-mode"]:checked')?.value ?? "mixed") as
      "soft" | "mixed" | "hard" | "keep";
  const close = () => overlay.remove();
  overlay.addEventListener("keydown", (event) => {
    if (event.key === "Escape") close();
    if (event.key === "Enter" && !(event.target instanceof HTMLButtonElement)) {
      event.preventDefault();
      confirm.click();
    }
  });
  confirm.addEventListener("click", () => {
    lastResetMode = selectedMode();
    persistUiState();
    // The row's repository: a log of several roots can list this hash in more than one.
    vscode.postMessage({ type: "reset-to-commit-with-mode", hash: commit.hash, mode: lastResetMode, ...(commit.root ? { repositoryRoot: commit.root } : {}) });
    close();
  });
  overlay.querySelector("#reset-cancel")?.addEventListener("click", close);
  overlay.querySelector("#reset-close")?.addEventListener("click", close);
  ijFocus(overlay.querySelector<HTMLInputElement>('input[name="reset-mode"]:checked'));
}

/** GitBranchPopupActions.truncateBranchName (MAX_BRANCH_NAME_LENGTH = 40). */
function truncateBranchNameForMenu(name: string): string {
  return name.length <= 40 ? name : `${name.slice(0, 19)}…${name.slice(-20)}`;
}

/** GitBranchPopupActions.getCurrentBranchPresentation: the branch, or the short hash when detached. */
function getCurrentBranchMenuName(): string {
  if (state.currentBranch && state.currentBranch !== "HEAD") return state.currentBranch;
  const head = state.commits.find((commit) => commit.refs.some((ref) => ref.type === "head"));
  return head?.shortHash || "HEAD";
}

function getKnownRemoteNames(): string[] {
  const names = new Set<string>();
  for (const remote of state.remotes) names.add(remote.name);
  for (const branch of state.branches) {
    if (branch.remote) names.add(branch.remote);
    const upstreamRemote = getUpstreamRemote(branch.upstream);
    if (upstreamRemote) names.add(upstreamRemote);
  }
  return Array.from(names).sort((a, b) => branchNameCollator.compare(a, b));
}

/** GitSingleRefAction.findCheckedOutWorkingTrees (skipping the current worktree). */
function getOtherWorktreesFor(branchName: string): WorktreeInfo[] {
  return branchesPane.worktrees.filter((worktree) => worktree.branch === branchName && !worktree.prunable);
}

function deleteBranchLikeIntelliJ(branchName: string): void {
  const info = state.branches.find((branch) => branch.name === branchName);
  if (info?.remote) {
    // GitDeleteRemoteBranchOperation asks once (in the extension host).
    vscode.postMessage({ type: "delete-remote-branch", name: branchName.slice(info.remote.length + 1), remote: info.remote });
  } else {
    // GitDeleteBranchOperation: no confirmation, the notification offers Restore.
    vscode.postMessage({ type: "delete-branch", name: branchName, force: false });
  }
}

/** GitDeleteTagOperation: no confirmation, the notification offers Restore. */
function deleteTagLikeIntelliJ(tagName: string): void {
  vscode.postMessage({ type: "delete-tag", name: tagName });
}

/**
 * The `Git.Branch` action group for one branch (GitSingleRefActions), as the
 * Branches pane, the Git Branches popup and the log commit menu show it.
 */
function buildBranchMenuItems(branchName: string, includeTracked = true): MenuItem[] {
  const branchInfo = state.branches.find((b) => b.name === branchName);
  const isRemote = !!branchInfo?.remote;
  const isCurrent = !isRemote && branchName === state.currentBranch;
  const detached = !state.currentBranch || state.currentBranch === "HEAD";
  const quoted = (name: string) => `'${truncateBranchNameForMenu(name)}'`;
  const current = getCurrentBranchMenuName();
  const otherWorktrees = isRemote ? [] : getOtherWorktreesFor(branchName);
  const hasRemotes = hasAnyRemote();
  const pushRemote = getUpstreamRemote(branchInfo?.upstream) || "origin";
  const items: MenuItem[] = [];

  // Git.Branch.Backend.Checkout + Git.Checkout.Update
  if (!isCurrent) {
    items.push({
      label: "Checkout",
      action: () => vscode.postMessage({ type: "checkout-branch", name: branchName }),
    });
  }
  if (otherWorktrees.length > 0) {
    items.push({
      label: "Open Worktree…",
      action: () => vscode.postMessage({ type: "open-worktree", path: otherWorktrees[0].path }),
    });
  }
  items.push({
    label: `New Branch from ${quoted(branchName)}…`,
    icon: "+",
    description: `Create new branch from '${branchName}'`,
    action: () => vscode.postMessage({ type: "new-branch-from-branch", from: branchName }),
  });
  if (!isCurrent && otherWorktrees.length === 0) {
    items.push({
      label: `Checkout and Rebase onto ${quoted(current)}`,
      description: `Checkout '${branchName}', and rebase it onto '${current}' in one step (like \`git rebase HEAD ${branchName}\`)`,
      action: () => vscode.postMessage({ type: "checkout-and-rebase", name: branchName }),
    });
  }
  if (!isRemote && !isCurrent && hasRemotes) {
    items.push({
      label: "Checkout and Update",
      disabled: !branchInfo?.upstream,
      description: branchInfo?.upstream
        ? `Checkout '${branchName}', fetch its tracked branch '${branchInfo.upstream}', and update it in one step`
        : `Tracking branch doesn't configured for '${branchName}'`,
      action: () => vscode.postMessage({ type: "checkout-and-update", name: branchName }),
    });
  }

  // Git.Branch.Backend
  items.push({ kind: "separator" });
  if (!isCurrent) {
    items.push({
      label: `Compare with ${quoted(current)}`,
      icon: "diff",
      description: `Show commits in '${branchName}' that are missing in '${current}'`,
      action: () => vscode.postMessage({ type: "compare-with-current", name: branchName }),
    });
  }
  items.push({
    label: "Show Diff with Working Tree",
    icon: "diff",
    description: `Compare the current working tree with the tree in '${branchName}'`,
    action: () => vscode.postMessage({ type: "show-diff-with-working-tree", ref: branchName }),
  });
  items.push({ kind: "separator" });
  if (!isCurrent) {
    items.push(
      {
        label: `Rebase ${quoted(current)} onto ${quoted(branchName)}`,
        disabled: detached,
        description: detached
          ? "Rebase is not possible in the detached HEAD state"
          : `Rebase '${current}' onto '${branchName}'`,
        action: () => vscode.postMessage({ type: "rebase-onto", name: branchName }),
      },
      {
        label: `Merge ${quoted(branchName)} into ${quoted(current)}`,
        description: `Merge '${branchName}' into '${current}'`,
        action: () => vscode.postMessage({ type: "merge-branch", name: branchName }),
      },
    );
  }
  if (!isRemote) {
    items.push(
      { kind: "separator" },
      {
        label: `New Worktree from ${quoted(branchName)}…`,
        description: `Create a new Git worktree from the '${branchName}' branch of the current repository`,
        action: () => vscode.postMessage({ type: "new-worktree-from-ref", ref: branchName }),
      },
    );
  }

  items.push({ kind: "separator" });
  if (isRemote) {
    if (!detached) {
      const remote = branchInfo!.remote!;
      const pull = (strategy: "rebase" | "merge") =>
        vscode.postMessage({
          type: "pull-with-options",
          remote,
          branch: branchName.slice(remote.length + 1),
          strategy,
          // The branch the menu names: pulled into only while it is still checked out.
          ...(state.branches.some((branch) => !branch.remote && branch.name === current) && dialogCurrentBranch(undefined) === current ? { into: current } : {}),
        });
      items.push(
        { label: `Pull into ${quoted(current)} Using Rebase`, description: `Pull into '${current}' Using Rebase`, action: () => pull("rebase") },
        { label: `Pull into ${quoted(current)} Using Merge`, description: `Pull into '${current}' Using Merge`, action: () => pull("merge") },
      );
    }
  } else {
    if (hasRemotes) {
      items.push({
        label: "Update",
        disabled: !branchInfo?.upstream,
        description: branchInfo?.upstream
          ? otherWorktrees.length > 0
            ? `Branch is checked out in the worktree at ${otherWorktrees[0].path} and will be fast-forwarded there`
            : "Fetch and fast-forward the selected branch"
          : `Tracking branch doesn't configured for '${branchName}'`,
        action: () => vscode.postMessage({ type: "update-branch", name: branchName, strategy: "merge" }),
      });
    }
    items.push({
      label: "Push…",
      kbd: "⇧⌘K",
      action: () =>
        vscode.postMessage({
          type: "fetch-push-preview",
          remote: pushRemote,
          branch: branchName,
          upstream: branchInfo?.upstream,
        }),
    });
    // GitTrackedBranchActionGroup: the same actions for the tracked branch.
    const tracked = branchInfo?.upstream;
    if (includeTracked && tracked && state.branches.some((branch) => branch.remote && branch.name === tracked)) {
      items.push({
        kind: "submenu",
        label: `Tracked Branch '${tracked}'`,
        items: buildBranchMenuItems(tracked, false),
      });
    }
    items.push(
      { kind: "separator" },
      {
        label: "Rename…",
        kbd: "F2",
        action: () => vscode.postMessage({ type: "rename-branch-dialog", name: branchName }),
      },
    );
  }

  if (!isCurrent) {
    items.push({
      label: "Delete",
      danger: true,
      action: () => deleteBranchLikeIntelliJ(branchName),
    });
  }
  return items;
}

function showBranchContextMenu(e: MouseEvent, branchName: string): void {
  removeContextMenu();
  const branchInfo = state.branches.find((b) => b.name === branchName);
  showContextMenu(e.clientX, e.clientY, buildBranchMenuItems(branchName), {
    caption: branchInfo?.remote ? "Remote Branch" : "Local Branch",
    branch: branchName,
  });
}

/** The `Git.Branch` group for a tag: tag-capable actions plus Push Tag. */
function buildTagMenuItems(tagName: string): MenuItem[] {
  const quoted = (name: string) => `'${truncateBranchNameForMenu(name)}'`;
  const current = getCurrentBranchMenuName();
  const isCurrent = isCurrentRef("tag", tagName);
  const items: MenuItem[] = [];
  if (!isCurrent) {
    items.push({
      label: "Checkout",
      action: () => vscode.postMessage({ type: "checkout-branch", name: tagName }),
    });
  }
  items.push(
    { kind: "separator" },
    {
      label: "Show Diff with Working Tree",
      icon: "diff",
      description: `Compare the current working tree with the tree in '${tagName}'`,
      action: () => vscode.postMessage({ type: "show-diff-with-working-tree", ref: tagName }),
    },
    { kind: "separator" },
  );
  if (!isCurrent) {
    items.push({
      label: `Merge ${quoted(tagName)} into ${quoted(current)}`,
      description: `Merge '${tagName}' into '${current}'`,
      action: () => vscode.postMessage({ type: "merge-branch", name: tagName }),
    });
  }
  items.push(
    { kind: "separator" },
    {
      label: `New Worktree from ${quoted(tagName)}…`,
      description: `Create a new Git worktree from the '${tagName}' tag of the current repository`,
      action: () => vscode.postMessage({ type: "new-worktree-from-ref", ref: tagName }),
    },
    { kind: "separator" },
  );
  // GitPushTagsActionGroup: one "Push to <remote>" per remote, a popup from 6.
  const pushItems: MenuItem[] = getKnownRemoteNames().map((remote) => ({
    label: `Push to ${remote}`,
    action: () => vscode.postMessage({ type: "push-tag", name: tagName, remote }),
  }));
  if (pushItems.length >= 6) items.push({ kind: "submenu", label: "Push Tag", items: pushItems });
  else items.push(...pushItems);
  if (!isCurrent) {
    items.push(
      { kind: "separator" },
      { label: "Delete", danger: true, action: () => deleteTagLikeIntelliJ(tagName) },
    );
  }
  return items;
}

function showTagContextMenu(e: MouseEvent, tagName: string): void {
  removeContextMenu();
  showContextMenu(e.clientX, e.clientY, buildTagMenuItems(tagName), {
    caption: "Tag",
    branch: tagName,
  });
}

/**
 * Popup menu model shared by every Git Log menu (IntelliJ ActionPopupMenu).
 * - `icon`: a glyph from GLYPH_TO_CODICON or a codicon name ("diff"). IntelliJ
 *   shows icons only for actions that declare one, so most items have none.
 * - `checked`: toggle action state; rendered as a check mark in the icon slot.
 * - `danger`: kept for semantics only. IntelliJ never colors menu items red.
 * - `kind: "submenu"`: nested popup ("Checkout ▸", "Branch 'main' ▸").
 * - `kind: "group"`: titled separator (IntelliJ `<separator key=…>`).
 * Leading, trailing and repeated separators are dropped like IntelliJ does.
 */
type MenuActionItem = {
  kind?: "item";
  label: string;
  icon?: string;
  kbd?: string;
  danger?: boolean;
  disabled?: boolean;
  checked?: boolean;
  description?: string;
  submenuArrow?: boolean;
  action: () => void;
};

type MenuSubmenuItem = {
  kind: "submenu";
  label: string;
  icon?: string;
  disabled?: boolean;
  description?: string;
  items: MenuItem[];
};

type MenuItem =
  | MenuActionItem
  | MenuSubmenuItem
  | { kind: "separator" }
  | { kind: "group"; label: string };

type MenuHeader = {
  hash?: string;
  subject?: string;
  branch?: string;
  caption?: string;
};

type LegacyMenuItem = { label: string; action: () => void };

// Map menu/dialog unicode glyphs onto VS Code codicons. Falls back to the
// raw glyph if no mapping exists.
const GLYPH_TO_CODICON: Record<string, string> = {
  "↧": "arrow-circle-down", // checkout
  "↥": "arrow-circle-up",
  "↑": "arrow-up", // push
  "+": "add",
  "✎": "edit",
  "✕": "trash",
  "⤳": "git-merge",
  "↻": "sync",
  "⇆": "git-compare",
  "⌘": "repo-pull", // cherry-pick: "pull a single commit over"
  "⧉": "copy",
  "⌶": "comment",
  "↶": "discard",
  "→": "arrow-right",
  "⌖": "target",
  "⎇": "git-branch",
  "⇡": "cloud",
  "▷": "tag",
};

function iconToHtml(icon: string | undefined): string {
  if (!icon) return "";
  // CheckboxIcon.createAndScaleCheckbox: a check box in a root's color.
  const rootCheck = /^root-check:(\d+):([01])$/.exec(icon);
  if (rootCheck) {
    return `<span class="root-check repo-color-bg-${rootCheck[1]}${rootCheck[2] === "1" ? " checked" : ""}">${rootCheck[2] === "1" ? '<span class="codicon codicon-check"></span>' : ""}</span>`;
  }
  // AllIcons.Nodes.Favorite in the branch filter popup.
  if (icon === "favorite-star") return '<span class="codicon codicon-star-full favorite-ref-icon"></span>';
  if (INLINE_ICONS[icon]) return INLINE_ICONS[icon];
  const codicon = GLYPH_TO_CODICON[icon] ?? (/^[a-z][a-z0-9-]+$/.test(icon) ? icon : undefined);
  if (codicon) return `<span class="codicon codicon-${codicon}"></span>`;
  return escapeHtml(icon);
}

function showContextMenu(
  x: number,
  y: number,
  items: (MenuItem | LegacyMenuItem)[],
  header?: MenuHeader,
): void {
  if (!document.querySelector(".context-menu")) {
    _contextMenuReturnFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
  } else {
    closeContextMenuLevels(0);
  }
  // IntelliJ popup menus have no header; `header` only names the menu for
  // assistive technology.
  const menu = buildContextMenuElement(
    items,
    0,
    header?.caption || header?.branch || header?.subject || "Actions",
  );
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  document.body.appendChild(menu);
  clampContextMenuToViewport(menu, x, y);
  // The event being handled: a popup opened with the mouse has no selected item
  // until the mouse or a key moves (keyboard-opened popups select the first one).
  const trigger = (globalThis as { event?: Event }).event;
  if (typeof MouseEvent !== "undefined" && trigger instanceof MouseEvent) {
    menu.tabIndex = -1;
    menu.focus();
  } else {
    menu.querySelector<HTMLElement>(".context-menu-item:not(.disabled)")?.focus();
  }
  // Use mousedown (not click) so dismissal works even if DOM is rebuilt during the event
  document.addEventListener("mousedown", removeContextMenu, { once: true });
  document.addEventListener("keydown", _onContextMenuKeyDown);
}

let _submenuHoverTimer: number | null = null;
const _submenuAnchors = new WeakMap<HTMLElement, HTMLElement>();

function isMenuSeparatorLike(item: MenuItem | LegacyMenuItem): boolean {
  return ("kind" in item && (item.kind === "separator" || item.kind === "group")) ||
    (!("kind" in item) && (item as LegacyMenuItem).label === "─");
}

/** Drops leading/trailing/repeated separators; a titled group replaces a plain separator. */
function normalizeMenuItems(items: (MenuItem | LegacyMenuItem)[]): (MenuItem | LegacyMenuItem)[] {
  const result: (MenuItem | LegacyMenuItem)[] = [];
  for (const item of items) {
    if (isMenuSeparatorLike(item)) {
      const isGroup = "kind" in item && item.kind === "group";
      const previous = result[result.length - 1];
      if (!previous) {
        if (isGroup) result.push(item);
        continue;
      }
      if (isMenuSeparatorLike(previous)) {
        if (isGroup) result[result.length - 1] = item;
        continue;
      }
      result.push(item);
      continue;
    }
    result.push(item);
  }
  while (result.length > 0 && isMenuSeparatorLike(result[result.length - 1])) result.pop();
  return result;
}

function menuLevelOf(menu: Element | null): number {
  return Number((menu as HTMLElement | null)?.dataset.level ?? 0);
}

function closeContextMenuLevels(fromLevel: number): void {
  document.querySelectorAll<HTMLElement>(".context-menu").forEach((menu) => {
    if (menuLevelOf(menu) < fromLevel) return;
    _submenuAnchors.get(menu)?.setAttribute("aria-expanded", "false");
    menu.remove();
  });
}

function scheduleSubmenuHover(run: () => void): void {
  if (_submenuHoverTimer !== null) window.clearTimeout(_submenuHoverTimer);
  _submenuHoverTimer = window.setTimeout(() => {
    _submenuHoverTimer = null;
    run();
  }, 120);
}

function cancelSubmenuHover(): void {
  if (_submenuHoverTimer === null) return;
  window.clearTimeout(_submenuHoverTimer);
  _submenuHoverTimer = null;
}

function openContextSubmenu(anchor: HTMLElement, submenu: MenuSubmenuItem, level: number, focusFirst: boolean): void {
  cancelSubmenuHover();
  const open = document.querySelector<HTMLElement>(`.context-menu[data-level="${level}"]`);
  if (open && _submenuAnchors.get(open) === anchor) {
    if (focusFirst) open.querySelector<HTMLElement>(".context-menu-item:not(.disabled)")?.focus();
    return;
  }
  closeContextMenuLevels(level);
  const menu = buildContextMenuElement(submenu.items, level, submenu.label);
  _submenuAnchors.set(menu, anchor);
  document.body.appendChild(menu);
  const margin = 4;
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  const anchorRect = anchor.getBoundingClientRect();
  const rect = menu.getBoundingClientRect();
  let left = anchorRect.right - 2;
  if (left + rect.width + margin > vw) left = Math.max(margin, anchorRect.left - rect.width + 2);
  let top = anchorRect.top - 4;
  if (top + rect.height + margin > vh) top = Math.max(margin, vh - rect.height - margin);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  anchor.setAttribute("aria-expanded", "true");
  if (focusFirst) menu.querySelector<HTMLElement>(".context-menu-item:not(.disabled)")?.focus();
}

function buildContextMenuElement(
  items: (MenuItem | LegacyMenuItem)[],
  level: number,
  ariaLabel: string,
): HTMLElement {
  const menu = document.createElement("div");
  menu.className = level === 0 ? "context-menu" : "context-menu context-submenu";
  menu.dataset.level = String(level);
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", ariaLabel);
  // Clicks on padding/separators must not reach the document dismiss handler.
  menu.addEventListener("mousedown", (e) => e.stopPropagation());
  menu.addEventListener("mouseenter", () => {
    // Moving into a submenu keeps it (and its anchor) open.
    if (level > 0) cancelSubmenuHover();
  });

  for (const item of normalizeMenuItems(items)) {
    if (isMenuSeparatorLike(item)) {
      if ("kind" in item && item.kind === "group") {
        const g = document.createElement("div");
        g.className = "context-menu-group-title";
        g.setAttribute("role", "presentation");
        g.textContent = item.label;
        menu.appendChild(g);
      } else {
        const sep = document.createElement("div");
        sep.className = "context-menu-separator";
        sep.setAttribute("role", "separator");
        menu.appendChild(sep);
      }
      continue;
    }

    const isSubmenu = "kind" in item && item.kind === "submenu";
    const it = item as MenuActionItem | MenuSubmenuItem | LegacyMenuItem;
    const disabled = (it as { disabled?: boolean }).disabled === true;
    const checked = (it as { checked?: boolean }).checked;
    const icon = (it as { icon?: string }).icon;
    const kbd = (it as { kbd?: string }).kbd;
    const description = (it as { description?: string }).description;
    const danger = (it as { danger?: boolean }).danger === true;
    const showArrow = isSubmenu || (it as { submenuArrow?: boolean }).submenuArrow === true;

    const el = document.createElement("div");
    el.className = "context-menu-item" + (danger ? " danger" : "") + (disabled ? " disabled" : "") +
      (isSubmenu ? " has-submenu" : "");
    el.setAttribute("role", checked === undefined ? "menuitem" : "menuitemcheckbox");
    if (checked !== undefined) el.setAttribute("aria-checked", String(checked));
    el.setAttribute("tabindex", "-1");
    if (disabled) el.setAttribute("aria-disabled", "true");
    if (description) el.title = description;
    if (isSubmenu) {
      el.setAttribute("aria-haspopup", "menu");
      el.setAttribute("aria-expanded", "false");
    }

    const iconSpan = document.createElement("span");
    iconSpan.className = "menu-icon";
    iconSpan.innerHTML = checked ? '<span class="codicon codicon-check"></span>' : iconToHtml(icon);
    el.appendChild(iconSpan);

    const labelSpan = document.createElement("span");
    labelSpan.className = "menu-label";
    labelSpan.textContent = it.label;
    el.appendChild(labelSpan);

    if (kbd) {
      const kbdSpan = document.createElement("span");
      kbdSpan.className = "menu-kbd";
      kbdSpan.textContent = kbd;
      el.appendChild(kbdSpan);
    }

    if (showArrow) {
      const arrow = document.createElement("span");
      arrow.className = "menu-arrow codicon codicon-chevron-right";
      arrow.setAttribute("aria-hidden", "true");
      el.appendChild(arrow);
    }

    el.addEventListener("mouseenter", () => {
      if (!el.isConnected) return;
      el.focus({ preventScroll: true });
      if (isSubmenu && !disabled) {
        scheduleSubmenuHover(() => openContextSubmenu(el, it as MenuSubmenuItem, level + 1, false));
      } else {
        scheduleSubmenuHover(() => closeContextMenuLevels(level + 1));
      }
    });

    el.addEventListener("mousedown", (e) => {
      e.stopPropagation(); // prevent document mousedown from removing menu before action runs
      if (disabled) return;
      if (isSubmenu) {
        openContextSubmenu(el, it as MenuSubmenuItem, level + 1, true);
        return;
      }
      removeContextMenu();
      (it as MenuActionItem | LegacyMenuItem).action();
    });
    menu.appendChild(el);
  }
  return menu;
}

// Reposition the menu so it stays inside the viewport. If it would overflow
// the bottom, flip upward (anchor bottom at click). If it would overflow the
// right, flip left. Mirrors how IntelliJ keeps menus on screen.
function clampContextMenuToViewport(
  menu: HTMLElement,
  clickX: number,
  clickY: number,
): void {
  const margin = 4;
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  const r = menu.getBoundingClientRect();
  let nx = clickX;
  let ny = clickY;
  if (nx + r.width + margin > vw) {
    nx = Math.max(margin, clickX - r.width);
  }
  if (ny + r.height + margin > vh) {
    // Prefer flipping above the click point; fall back to bottom-clamped.
    if (clickY - r.height >= margin) {
      ny = clickY - r.height;
    } else {
      ny = Math.max(margin, vh - r.height - margin);
    }
  }
  menu.style.left = `${nx}px`;
  menu.style.top = `${ny}px`;
}

function _onContextMenuKeyDown(e: KeyboardEvent): void {
  const menus = Array.from(document.querySelectorAll<HTMLElement>(".context-menu"));
  if (menus.length === 0) return;
  const focused = document.activeElement instanceof HTMLElement
    ? document.activeElement.closest<HTMLElement>(".context-menu")
    : null;
  const menu = focused ?? menus.reduce((a, b) => (menuLevelOf(b) > menuLevelOf(a) ? b : a));
  const level = menuLevelOf(menu);
  if (e.key === "Escape" || (e.key === "ArrowLeft" && level > 0)) {
    e.preventDefault();
    e.stopPropagation();
    if (level > 0) {
      const anchor = _submenuAnchors.get(menu);
      closeContextMenuLevels(level);
      anchor?.focus();
    } else if (e.key === "Escape") {
      removeContextMenu();
    }
    return;
  }
  const items = Array.from(menu.querySelectorAll<HTMLElement>(".context-menu-item:not(.disabled)"));
  if (items.length === 0) return;
  const current = items.indexOf(document.activeElement as HTMLElement);
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    const delta = e.key === "ArrowDown" ? 1 : -1;
    const start = current < 0 ? (delta > 0 ? -1 : 0) : current;
    items[(start + delta + items.length) % items.length].focus();
    e.preventDefault();
  } else if (e.key === "Home" || e.key === "End") {
    items[e.key === "Home" ? 0 : items.length - 1].focus();
    e.preventDefault();
  } else if (e.key === "ArrowRight") {
    const target = current >= 0 ? items[current] : null;
    if (target?.classList.contains("has-submenu")) {
      target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      e.preventDefault();
    }
  } else if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    if (current < 0) return;
    items[current].dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  } else if (e.key === "Tab") {
    removeContextMenu();
  }
}

function removeContextMenu(): void {
  cancelSubmenuHover();
  document.querySelectorAll(".context-menu").forEach((menu) => menu.remove());
  document.removeEventListener("keydown", _onContextMenuKeyDown);
  document.removeEventListener("mousedown", removeContextMenu);
  document
    .querySelectorAll<HTMLElement>("[aria-expanded='true']")
    .forEach((trigger) => trigger.setAttribute("aria-expanded", "false"));
  const target = _contextMenuReturnFocus;
  _contextMenuReturnFocus = null;
  if (target?.isConnected) target.focus();
}

// ── Filter Handlers ──

// Text typed but not applied yet (vcs.log.filter.text.on.the.fly = false):
// render() rebuilds the field from it instead of the applied filter.
let _textFilterDraft: string | null = null;
/** SearchTextField history size. */
const TEXT_FILTER_HISTORY_SIZE = 5;

/** VcsLogClassicFilterUi.TextFilterField.applyFilter: Enter applies and records the text. */
function applyTextFilter(text: string, addToHistory: boolean): void {
  _textFilterDraft = null;
  const value = text.trim() ? text : undefined;
  if (addToHistory && value) {
    state.textFilterHistory = [value, ...state.textFilterHistory.filter((item) => item !== value)].slice(0, TEXT_FILTER_HISTORY_SIZE);
    persistUiState();
  }
  if (value === state.filter.text) {
    render();
    return;
  }
  applyLogFilter({ text: value });
}

function setupFilterHandlers(): void {
  const textInput = document.getElementById("text-filter") as HTMLInputElement | null;
  const clearButton = document.getElementById("btn-text-filter-clear");
  textInput?.addEventListener("input", () => {
    _textFilterDraft = textInput.value;
    if (clearButton) clearButton.hidden = textInput.value === "";
  });
  textInput?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    applyTextFilter(textInput.value, true);
  });
  // TextFilterField.onFocusLost
  textInput?.addEventListener("blur", () => {
    if (!textInput.isConnected || _textFilterDraft === null) return;
    if ((textInput.value.trim() ? textInput.value : "") !== (state.filter.text ?? "")) applyTextFilter(textInput.value, false);
    else _textFilterDraft = null;
  });
  // The field's buttons keep the focus in the text editor.
  document.querySelectorAll<HTMLElement>(".text-filter-control button").forEach((button) => {
    button.addEventListener("mousedown", (event) => event.preventDefault());
  });
  // SearchTextField.onFieldCleared
  clearButton?.addEventListener("click", () => {
    _textFilterDraft = null;
    applyLogFilter({ text: undefined });
  });
  document.getElementById("btn-text-filter-history")?.addEventListener("click", (event) => {
    const anchor = event.currentTarget as HTMLElement;
    if (state.textFilterHistory.length === 0) return;
    anchor.setAttribute("aria-expanded", "true");
    const rect = anchor.getBoundingClientRect();
    showContextMenu(rect.left, rect.bottom + 2, state.textFilterHistory.map((item): MenuItem => ({
      label: item,
      action: () => applyTextFilter(item, true),
    })), { caption: "Recent Search" });
  });

  document.getElementById("btn-regex")?.addEventListener("click", () => {
    state.filter.textRegex = !state.filter.textRegex;
    vscode.postMessage({ type: "fetch-log", filter: state.filter });
    render();
  });

  document.getElementById("btn-case")?.addEventListener("click", () => {
    state.filter.textCaseSensitive = !state.filter.textCaseSensitive;
    vscode.postMessage({ type: "fetch-log", filter: state.filter });
    render();
  });

  document.getElementById("btn-filter-overflow")?.addEventListener("click", (event) => {
    showFilterOverflowMenu(event.currentTarget as HTMLElement);
  });
  layoutFilterStrip();

  // FilterComponent: click opens the popup, × (or Delete) resets the filter.
  document.querySelectorAll<HTMLElement>(".filter-chip").forEach((chip) => {
    const kind = chip.dataset.filter as LogFilterKind;
    chip.addEventListener("click", (event) => {
      if ((event.target as HTMLElement).closest("[data-clear-filter]")) {
        event.stopPropagation();
        clearLogFilter(kind);
        return;
      }
      showLogFilterPopup(kind, chip);
    });
    chip.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === "ArrowDown" || event.key === " ") {
        event.preventDefault();
        showLogFilterPopup(kind, chip);
      } else if ((event.key === "Delete" || event.key === "Backspace") && chip.classList.contains("active")) {
        event.preventDefault();
        clearLogFilter(kind);
      }
    });
  });

  document.getElementById("btn-graph-options")?.addEventListener("click", (e) => {
    showGraphOptionsMenu(e.currentTarget as HTMLElement);
  });

  document.getElementById("btn-view-options")?.addEventListener("click", (e) => {
    showViewOptionsMenu(e.currentTarget as HTMLElement);
  });

  document.getElementById("btn-toolbar-cherry-pick")?.addEventListener("click", () => {
    if (!canCherryPickSelection()) return;
    const rows = state.selectedCommits.size > 1
      ? multiSelectedRows().reverse()
      : state.selectedCommit ? [state.selectedCommit] : [];
    // VcsLogUtil.groupByRoot: one cherry-pick per repository of the selected rows.
    for (const root of selectionRoots(rows)) {
      const hashes = rows.filter((commit) => (commit.root ?? "") === root).map((commit) => commit.hash);
      const repositoryRoot = root ? { repositoryRoot: root } : {};
      if (hashes.length > 1) vscode.postMessage({ type: "cherry-pick-multiple", hashes, ...repositoryRoot });
      else if (hashes.length === 1) vscode.postMessage({ type: "cherry-pick", hash: hashes[0], ...repositoryRoot });
    }
  });

  document.getElementById("btn-refresh")?.addEventListener("click", () => {
    if (state.fileHistoryMode) refreshFileHistoryView();
    else vscode.postMessage({ type: "refresh" });
  });

  document.getElementById("btn-go-to-hash")?.addEventListener("click", () => {
    state.pendingAction = null;
    vscode.postMessage({ type: "go-to-hash-dialog" });
  });

  // ── Save / Load Filter ──
  document.getElementById("btn-save-filter")?.addEventListener("click", () => {
    vscode.postMessage({ type: "save-filter-dialog", filter: state.filter });
  });

  document.getElementById("btn-load-filter")?.addEventListener("click", () => {
    const list = document.getElementById("saved-filters-list");
    if (!list) return;
    if (list.style.display === "none") {
      list.style.display = "block";
      vscode.postMessage({ type: "fetch-saved-filters" });
    } else {
      list.style.display = "none";
    }
  });

  setupFileHistoryToolbarHandlers();

  // Cherry-pick highlight button
  document.getElementById("btn-cherry-highlight")?.addEventListener("click", () => {
    if (state.cherryHighlightEnabled) {
      // Toggle off
      state.cherryHighlightEnabled = false;
      state.cherryHighlightBranch = "";
      state.cherryPickedHashes = new Set();
      renderCommitList();
      render(); // re-render toolbar to update active state
      return;
    }
    // Pick comparison branch
    const branches = state.branches.filter(
      (b) => b.name !== state.currentBranch
    );
    if (branches.length === 0) {
      return;
    }
    // Show a quick picker via a small inline dropdown modal
    showCherryBranchPicker(branches.map((b) => b.name));
  });
}


/** Vcs.Log.PresentationSettings ("View Options"): Show, Columns, Highlight. */
function showViewOptionsMenu(anchor: HTMLElement): void {
  anchor.setAttribute("aria-expanded", "true");
  const rect = anchor.getBoundingClientRect();
  const toggle = (label: string, checked: boolean, apply: () => void): MenuItem => ({
    label,
    checked,
    action: () => {
      apply();
      persistUiState();
      renderCommitList();
    },
  });
  showContextMenu(rect.right, rect.bottom + 2, [
    { kind: "group", label: "Show" },
    toggle("Compact References View", state.compactRefs, () => (state.compactRefs = !state.compactRefs)),
    toggle("Tag Names", state.showTagNames, () => (state.showTagNames = !state.showTagNames)),
    toggle("Long Edges", state.showLongEdges, () => {
      state.showLongEdges = !state.showLongEdges;
      layoutCommitGraph();
    }),
    toggle("Commit Timestamp", state.preferCommitDate, () => (state.preferCommitDate = !state.preferCommitDate)),
    toggle("References on the Left", state.labelsLeftAligned, () => (state.labelsLeftAligned = !state.labelsLeftAligned)),
    {
      kind: "submenu",
      label: "Columns",
      items: [
        toggle("Author", state.showAuthorColumn, () => (state.showAuthorColumn = !state.showAuthorColumn)),
        toggle("Hash", state.showHashColumn, () => (state.showHashColumn = !state.showHashColumn)),
        toggle("Date", state.showDateColumn, () => (state.showDateColumn = !state.showDateColumn)),
      ],
    },
    { kind: "separator" },
    { kind: "group", label: "Highlight" },
    toggle("My Commits", state.highlightMyCommits, () => (state.highlightMyCommits = !state.highlightMyCommits)),
    toggle("Merge Commits", state.highlightMergeCommits, () => (state.highlightMergeCommits = !state.highlightMergeCommits)),
    toggle("Current Branch", state.highlightCurrentBranch, () => (state.highlightCurrentBranch = !state.highlightCurrentBranch)),
    {
      label: "Not Cherry-Picked Commits",
      description: "Highlights commits which have not been cherry-picked to the current branch",
      checked: state.cherryHighlightEnabled,
      action: () => toggleCherryHighlight(),
    },
  ], { caption: "View Options" });
}

/**
 * HighlightCherryPickedCommitsAction: compare the single filtered branch with
 * the current one; without such a filter pick the source branch and filter by it.
 */
function toggleCherryHighlight(): void {
  if (state.cherryHighlightEnabled) {
    state.cherryHighlightEnabled = false;
    state.cherryHighlightBranch = "";
    state.cherryPickedHashes = new Set();
    render();
    return;
  }
  const start = (branch: string) => {
    state.cherryHighlightEnabled = true;
    state.cherryHighlightBranch = branch;
    vscode.postMessage({ type: "fetch-cherry-picked", compareBranch: branch });
  };
  const filtered = state.filter.branch ?? [];
  if (filtered.length === 1 && filtered[0] !== "HEAD" && filtered[0] !== state.currentBranch) {
    start(filtered[0]);
    render();
    return;
  }
  const branches = state.branches
    .filter((branch) => branch.name !== state.currentBranch)
    .map((branch) => branch.name);
  if (branches.length === 0) return;
  const rect = document.getElementById("btn-view-options")?.getBoundingClientRect();
  showContextMenu(rect?.right ?? 200, (rect?.bottom ?? 30) + 2, [
    { kind: "group", label: "Select Source Branch" },
    ...branches.map((branch): MenuItem => ({
      label: branch,
      action: () => {
        start(branch);
        applyLogFilter({ branch: [branch] });
      },
    })),
  ], { caption: "Select Source Branch" });
}

/**
 * Actions of the former "More Actions" popup, now in the Log view's "⋯" menu
 * (package.json view/title, intellijGit.log.* commands). Fetch, Pull…, Push…,
 * Merge…, Update Project…, Clean Up Merged Branches and the Console tab use
 * their own commands; Go to Hash and Filter by Path are on the toolbar.
 */
function runLogMenuAction(action: GitLogMenuAction): void {
  switch (action) {
    case "manageRemotes":
      state.remotesDialogOpen = true;
      vscode.postMessage({ type: "fetch-remotes" });
      break;
    case "newBranch":
      vscode.postMessage({ type: "create-branch-dialog" });
      break;
    case "saveFilter":
      vscode.postMessage({ type: "save-filter-dialog", filter: state.filter });
      break;
    case "loadFilter": {
      if (state.activeTab !== "log") {
        state.activeTab = "log";
        render();
      }
      const list = document.getElementById("saved-filters-list");
      if (!list) return;
      list.style.display = "block";
      vscode.postMessage({ type: "fetch-saved-filters" });
      break;
    }
    case "clearFilters":
      _textFilterDraft = null;
      state.filter = { sortOrder: state.filter.sortOrder || "date" };
      vscode.postMessage({ type: "fetch-log", filter: state.filter });
      render();
      break;
    case "stashes":
      showStashManagerDialog();
      break;
    case "worktrees":
      vscode.postMessage({ type: "fetch-worktrees" });
      break;
    case "submodules":
      vscode.postMessage({ type: "fetch-submodules" });
      break;
    case "gpgSigning":
      vscode.postMessage({ type: "fetch-gpg-config" });
      break;
  }
}

function showStashManagerDialog(): void {
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal-dialog stash-manager-dialog" style="width:560px;max-height:70vh">
      <div class="modal-header">
        <span>Stashes</span>
        <button class="modal-close" id="btn-close-stashes">×</button>
      </div>
      <div class="modal-body"><div id="stash-section" class="stash-manager-content"></div></div>
      <div class="modal-footer"><button class="btn" id="btn-done-stashes">Close</button></div>
    </div>
  `;
  document.body.appendChild(overlay);
  renderStashSection();
  const close = () => overlay.remove();
  overlay.querySelector("#btn-close-stashes")?.addEventListener("click", close);
  overlay.querySelector("#btn-done-stashes")?.addEventListener("click", close);
}

function setupBranchSearch(): void {
  const input = document.getElementById("branch-search") as HTMLInputElement | null;
  input?.addEventListener("input", (e) => {
    state.branchSearchText = (e.target as HTMLInputElement).value;
    renderBranchTree();
  });
  input?.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && state.branchSearchText) {
      state.branchSearchText = "";
      input.value = "";
      renderBranchTree();
      event.preventDefault();
    } else if (event.key === "Escape" || event.key === "ArrowDown" || event.key === "ArrowUp") {
      // BranchesTreeSearchField: Up/Down (and Esc on an empty field) go to the tree.
      event.preventDefault();
      const tree = document.getElementById("branch-tree");
      if (!tree) return;
      const labels = getVisibleBranchTreeLabels(tree);
      const selected = labels.find((label) => label.classList.contains("selected"));
      if (event.key === "Escape" || !selected) {
        if (selected) focusBranchTreeLabel(selected);
        else if (labels[0]) selectBranchTreeLabel(labels[0]);
        return;
      }
      const next = labels[Math.max(0, Math.min(labels.length - 1, labels.indexOf(selected) + (event.key === "ArrowDown" ? 1 : -1)))];
      selectBranchTreeLabel(next);
      next.scrollIntoView({ block: "nearest" });
    }
  });
}

// ── Resize Handles ──

function setupResizeHandles(): void {
  const leftHandle = document.getElementById("resize-left");
  const rightHandle = document.getElementById("resize-right");
  const detailsHandle = document.getElementById("resize-details");
  const branchPanel = document.getElementById("branch-panel");
  const detailPanel = document.getElementById("detail-panel");

  if (leftHandle && branchPanel) {
    setupProportionSplitter(
      leftHandle,
      () => document.querySelector<HTMLElement>(".main-log-layout"),
      false,
      getRefsSplitBounds,
      applyRefsSplit,
      getActualRefsSplitProportion,
      { start: BRANCHES_TOOLBAR_WIDTH, end: REFS_HANDLE_WIDTH },
    );
  }
  if (rightHandle && detailPanel) {
    setupHorizontalResize(rightHandle, detailPanel, 200, 600, true, (width) => {
      if (_isComparePanel) {
        state.compareDetailsWidth = width;
        persistUiState();
      }
    });
  }
  if (detailsHandle && detailPanel && !_isComparePanel) {
    setupProportionSplitter(
      detailsHandle,
      () => document.querySelector<HTMLElement>(".log-split"),
      false,
      getChangesSplitBounds,
      applyChangesSplit,
      getChangesSplitProportion,
    );
  }
}

function setupResponsiveLayout(): void {
  _layoutResizeObserver?.disconnect();
  const main = document.querySelector<HTMLElement>(".log-main");
  if (!main || typeof ResizeObserver === "undefined") return;
  // The log toolbar spans only the table pane (MainFrame toolbarsAndTable).
  const tablePane = main.querySelector<HTMLElement>(".log-table-pane") ?? main;
  const apply = () => {
    const width = tablePane.getBoundingClientRect().width;
    main.classList.toggle("toolbar-compact", width < 600);
    main.classList.toggle("toolbar-very-compact", width < 460);
    layoutFilterStrip();
    syncRefsSplitAria();
    if (_scrollEl) renderVisible();
  };
  apply();
  _layoutResizeObserver = new ResizeObserver(apply);
  _layoutResizeObserver.observe(tablePane);
  // A Log held at its minimum keeps the table's width while the branches pane shrinks.
  const branchPanel = document.getElementById("branch-panel");
  if (branchPanel) _layoutResizeObserver.observe(branchPanel);
}

function setupHorizontalResize(
  handle: HTMLElement,
  panel: HTMLElement,
  min: number,
  max: number,
  reverse = false,
  onComplete?: (width: number) => void,
): void {
  let startX: number;
  let startWidth: number;
  const applyWidth = (width: number) => {
    const nextWidth = Math.max(min, Math.min(max, width));
    panel.style.width = `${nextWidth}px`;
    panel.style.minWidth = `${nextWidth}px`;
    panel.style.maxWidth = `${nextWidth}px`;
    handle.setAttribute("aria-valuenow", String(Math.round(nextWidth)));
    return nextWidth;
  };

  handle.addEventListener("mousedown", (e: MouseEvent) => {
    startX = e.clientX;
    startWidth = panel.getBoundingClientRect().width;
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    document.body.style.cursor = "col-resize";
    e.preventDefault();
  });

  function onMouseMove(e: MouseEvent) {
    const delta = reverse ? startX - e.clientX : e.clientX - startX;
    applyWidth(startWidth + delta);
  }

  function onMouseUp() {
    document.removeEventListener("mousemove", onMouseMove);
    document.removeEventListener("mouseup", onMouseUp);
    document.body.style.cursor = "";
    onComplete?.(Math.round(panel.getBoundingClientRect().width));
  }

  handle.addEventListener("keydown", (event) => {
    const current = panel.getBoundingClientRect().width;
    let next: number | null = null;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const physicalDelta = event.key === "ArrowRight" ? 8 : -8;
      next = current + (reverse ? -physicalDelta : physicalDelta);
    } else if (event.key === "Home") {
      next = reverse ? max : min;
    } else if (event.key === "End") {
      next = reverse ? min : max;
    }
    if (next === null) return;
    const width = applyWidth(next);
    onComplete?.(Math.round(width));
    event.preventDefault();
  });
}

/**
 * BranchesInGitLogUiFactoryProvider: OnePixelSplitter("vcs.branch.view.splitter.proportion", 0.3) between
 * the branches tree and the Log. The pane's toolbar (ExpandablePanelController) sits left of the split.
 */
const BRANCHES_TOOLBAR_WIDTH = 28;
const REFS_HANDLE_WIDTH = 3;
const REFS_PANEL_MIN_WIDTH = 148;
const LOG_MIN_WIDTH = 300;

function getRefsSplitProportion(): number {
  return Math.max(0, Math.min(1, state.refsSplitProportion || 0.3));
}

/**
 * A percentage of the layout, so the split keeps its proportion when the Log is resized. The
 * minimums (branches pane 148px, Log 300px) are CSS bounds of the width: they hold on the first
 * render, a restored proportion and a resized Log, not only while dragging. A Log too narrow for
 * both keeps the branches pane's minimum.
 */
function refsPanelStyle(proportion: number): string {
  const width = `calc(${BRANCHES_TOOLBAR_WIDTH}px + (100% - ${BRANCHES_TOOLBAR_WIDTH + REFS_HANDLE_WIDTH}px) * ${proportion.toFixed(4)})`;
  const max = `max(${REFS_PANEL_MIN_WIDTH}px, calc(100% - ${LOG_MIN_WIDTH + REFS_HANDLE_WIDTH}px))`;
  return `flex:0 0 auto;width:${width};min-width:${REFS_PANEL_MIN_WIDTH}px;max-width:${max}`;
}

/**
 * The branches pane's actual share of the split: the CSS bounds may hold it off the preferred
 * proportion, which is kept for a wider Log. The arrow keys and the ARIA value start from here.
 */
function getActualRefsSplitProportion(): number {
  const layout = document.querySelector<HTMLElement>(".main-log-layout")?.getBoundingClientRect().width ?? 0;
  const panel = document.getElementById("branch-panel")?.getBoundingClientRect().width ?? 0;
  const width = layout - BRANCHES_TOOLBAR_WIDTH - REFS_HANDLE_WIDTH;
  if (width <= 0 || panel <= 0) return getRefsSplitProportion();
  return Math.max(0, Math.min(1, (panel - BRANCHES_TOOLBAR_WIDTH) / width));
}

function syncRefsSplitAria(): void {
  document.getElementById("resize-left")?.setAttribute("aria-valuenow", String(Math.round(getActualRefsSplitProportion() * 100)));
}

/** The same minimums as proportions of the split, at the current width. */
function getRefsSplitBounds(): { min: number; max: number } {
  const layout = document.querySelector<HTMLElement>(".main-log-layout")?.getBoundingClientRect().width || window.innerWidth;
  const width = Math.max(layout - BRANCHES_TOOLBAR_WIDTH - REFS_HANDLE_WIDTH, 1);
  const min = Math.min(1, (REFS_PANEL_MIN_WIDTH - BRANCHES_TOOLBAR_WIDTH) / width);
  return { min, max: Math.max(min, 1 - LOG_MIN_WIDTH / width) };
}

function applyRefsSplit(proportion: number): void {
  state.refsSplitProportion = proportion;
  const panel = document.getElementById("branch-panel");
  if (panel) panel.setAttribute("style", refsPanelStyle(proportion));
}

/** MainFrame CHANGES_SPLITTER_PROPORTION: the table's share of the width (default 0.7). */
function getChangesSplitProportion(): number {
  return Math.max(0.2, Math.min(0.85, state.changesSplitProportion || 0.7));
}

/** MainFrame DETAILS_SPLITTER_PROPORTION: the changes tree's share of the right pane (default 0.7). */
function getDetailsSplitProportion(): number {
  return Math.max(0.1, Math.min(0.9, state.detailsSplitProportion || 0.7));
}

/**
 * OnePixelSplitter between two flex panes. `container` spans both panes, less
 * `inset` pixels outside the split at its start and end; `apply` receives the
 * first pane's proportion and lays the panes out.
 */
function setupProportionSplitter(
  handle: HTMLElement,
  container: () => HTMLElement | null,
  vertical: boolean,
  bounds: () => { min: number; max: number },
  apply: (proportion: number) => void,
  current: () => number,
  inset: { start: number; end: number } = { start: 0, end: 0 },
): void {
  const clamp = (value: number) => {
    const { min, max } = bounds();
    return Math.max(min, Math.min(max, value));
  };
  const update = (proportion: number) => {
    const next = clamp(proportion);
    apply(next);
    handle.setAttribute("aria-valuenow", String(Math.round(next * 100)));
  };
  const onMouseMove = (event: MouseEvent) => {
    const box = container()?.getBoundingClientRect();
    const size = (box ? (vertical ? box.height : box.width) : 0) - inset.start - inset.end;
    if (!box || size <= 0) return;
    update(((vertical ? event.clientY - box.top : event.clientX - box.left) - inset.start) / size);
  };
  const onMouseUp = () => {
    document.removeEventListener("mousemove", onMouseMove);
    document.removeEventListener("mouseup", onMouseUp);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    persistUiState();
  };
  handle.addEventListener("mousedown", (event: MouseEvent) => {
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    document.body.style.cursor = vertical ? "row-resize" : "col-resize";
    document.body.style.userSelect = "none";
    event.preventDefault();
  });
  handle.addEventListener("keydown", (event) => {
    const step = 0.02;
    const back = vertical ? "ArrowUp" : "ArrowLeft";
    const forward = vertical ? "ArrowDown" : "ArrowRight";
    let next: number | null = null;
    if (event.key === back) next = current() - step;
    else if (event.key === forward) next = current() + step;
    else if (event.key === "Home") next = bounds().min;
    else if (event.key === "End") next = bounds().max;
    if (next === null) return;
    update(next);
    persistUiState();
    event.preventDefault();
  });
}

/** Pixel minimums (table 280px, right pane 200px) as proportions of the split. */
function getChangesSplitBounds(): { min: number; max: number } {
  const width = document.querySelector<HTMLElement>(".log-split")?.getBoundingClientRect().width || window.innerWidth;
  return {
    min: Math.max(0.2, Math.min(0.85, 280 / Math.max(width, 1))),
    max: Math.min(0.85, Math.max(0.2, 1 - 200 / Math.max(width, 1))),
  };
}

function applyChangesSplit(proportion: number): void {
  state.changesSplitProportion = proportion;
  const table = document.querySelector<HTMLElement>(".log-table-pane");
  const details = document.getElementById("detail-panel");
  if (table) table.style.flex = `${(proportion * 100).toFixed(2)} 1 0`;
  if (details) details.style.flex = `${((1 - proportion) * 100).toFixed(2)} 1 0`;
  if (_scrollEl) renderVisible();
}

function applyDetailsSplit(proportion: number): void {
  state.detailsSplitProportion = proportion;
  const files = document.querySelector<HTMLElement>(".main-detail .detail-files");
  const meta = document.querySelector<HTMLElement>(".main-detail .detail-meta");
  if (files) files.style.flex = `${(proportion * 100).toFixed(2)} 1 0`;
  if (meta) meta.style.flex = `${((1 - proportion) * 100).toFixed(2)} 1 0`;
}


// ── Helpers ──

function syncSelectionWithCommitList(preserveClickAnchor = false): void {
  if (!preserveClickAnchor) _lastClickedIndex = -1;
  _isDragSelecting = false;
  const visibleRows = new Set(state.commits.map(commitRowKey));
  state.selectedCommits = new Set(
    Array.from(state.selectedCommits).filter((key) => visibleRows.has(key)),
  );

  if (!state.selectedCommit) {
    state.selectedIndex = -1;
    state.selectedFiles = [];
    return;
  }

  // The same row (repository and hash); by hash alone only for a selection that names no
  // repository — never another repository's row of the hash.
  const updatedSelected = state.commits.find((commit) => isSameCommitRow(commit, state.selectedCommit)) ??
    (state.selectedCommit.root ? undefined : state.commits.find((commit) => commit.hash === state.selectedCommit?.hash));
  if (updatedSelected) {
    state.selectedCommit = updatedSelected;
    state.selectedIndex = state.commits.indexOf(updatedSelected);
    return;
  }

  state.selectedCommit = null;
  state.selectedFiles = [];
  state.selectedIndex = -1;
  state.requestedCommitDetailHash = null;
}

function getUpstreamRemote(upstream?: string): string | null {
  if (!upstream) {
    return null;
  }
  const slashIndex = upstream.indexOf("/");
  if (slashIndex <= 0) {
    return null;
  }
  return upstream.slice(0, slashIndex);
}

function getRepositoryName(workspaceRoot?: string): string {
  if (!workspaceRoot) {
    return "";
  }
  const normalized = workspaceRoot.replace(/[\\/]+$/, "");
  const parts = normalized.split(/[\\/]/);
  return parts[parts.length - 1] || normalized;
}

function getPanelSubtitle(): string {
  const branch = state.currentBranch || "All";
  return state.currentRepositoryName
    ? `${branch} • ${state.currentRepositoryName}`
    : branch;
}

/** Paths filter requests sent per compare pane (see compare-pane-commits-failed). */
const comparePathRequests = { top: 0, bottom: 0 };

/**
 * The commits a message names (git/commitMessageHashes.ts, which the extension routes and refuses
 * messages by — kept in step by d20Compare.test): keys holding a commit, a revision expression
 * ("<hash>^", "<hash>~2") as its hash, an interactive rebase's entries, a multi-file diff's sides
 * and a full hash given as a name (Checkout Revision, Rebase onto a commit).
 */
const COMMIT_MESSAGE_KEYS = ["hash", "hashes", "hash1", "hash2", "targetHash", "upToHash", "from", "commit", "revision", "ref", "leftRef", "rightRef", "onto"];

function messageCommitHashes(message: object): string[] {
  const record = message as Record<string, unknown>;
  const values: unknown[] = [];
  for (const key of COMMIT_MESSAGE_KEYS) {
    const value = record[key];
    values.push(...(Array.isArray(value) ? value : [value]));
  }
  if (Array.isArray(record.entries)) for (const entry of record.entries) values.push((entry as { hash?: unknown } | null)?.hash);
  if (Array.isArray(record.diffs)) {
    for (const diff of record.diffs) values.push((diff as { leftRef?: unknown } | null)?.leftRef, (diff as { rightRef?: unknown } | null)?.rightRef);
  }
  if (typeof record.name === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(record.name)) values.push(record.name);
  const hashes = values.flatMap((value) => {
    if (typeof value !== "string") return [];
    const match = /^([0-9a-f]{7,64})(?:[~^][0-9]*)*$/i.exec(value);
    return match ? [match[1].toLowerCase()] : [];
  });
  return [...new Set(hashes)];
}

/**
 * Actions on a file of the shown commit's changes that name no commit (Edit Source, Copy Path,
 * Ignore…): they act in the shown commit's repository.
 */
const DETAIL_FILE_MESSAGE_TYPES = new Set<string>(["edit-source", "copy-file-path", "ignore-file", "show-file-history"]);

/**
 * The repository of the commit rows a message names, in a log (or Compare panel) of several
 * roots: the selected row when it is one of them, else the rows of those hashes (of the selection
 * when several rows are selected). Undefined when the rows are in several repositories: the
 * extension then refuses a commit of several roots rather than guess.
 */
function commitRepositoryRoot(message: WebviewToExtensionMessage): string | undefined {
  try {
    // The Compare panel of several repositories: its commits carry their root (logRoots is the Log's).
    if (state.logRoots.length < 2 && !(_isComparePanel && (state.compare?.roots?.length ?? 0) > 1)) return undefined;
  } catch {
    return undefined; // a message posted while the module initializes
  }
  const hashes = messageCommitHashes(message);
  const selected = state.selectedCommit;
  if (hashes.length === 0) return DETAIL_FILE_MESSAGE_TYPES.has(message.type) ? selected?.root : undefined;
  if (selected?.root && hashes.every((hash) => selected.hash.startsWith(hash))) return selected.root;
  // Otherwise the rows of those hashes (of the selection when several rows are selected).
  const listed = _isComparePanel && state.compare ? [...state.compare.onlyInBranch, ...state.compare.onlyInOther] : state.commits;
  const rows = listed.filter((commit) => hashes.some((hash) => commit.hash.startsWith(hash)) &&
    (_isComparePanel || state.selectedCommits.size < 2 || isRowMultiSelected(commit)));
  const roots = new Set(rows.map((commit) => commit.root ?? ""));
  return roots.size === 1 ? [...roots][0] || undefined : undefined;
}

/** `repositoryRoot` of a message for a repository (a dialog's, a row's), with several roots only. */
function inRepository(root: string | undefined | null): { repositoryRoot?: string } {
  return root ? { repositoryRoot: root } : {};
}

/** A row's identity: its repository and hash (a hash alone can name rows of several roots). */
function isSameCommitRow(a: CommitInfo | null | undefined, b: CommitInfo | null | undefined): boolean {
  return !!a && !!b && a.hash === b.hash && (a.root ?? "") === (b.root ?? "");
}

/**
 * The commit a graph key names (GraphBuilder.graphCommitKey: "<hash>@<URI-encoded root>" in a
 * log of several roots, the hash with one): the target of a graph arrow.
 */
function graphKeyTarget(key: string): { hash: string; root?: string } {
  const at = key.indexOf("@");
  return at < 0 ? { hash: key } : { hash: key.slice(0, at), root: decodeURIComponent(key.slice(at + 1)) };
}

/** A row's key in state.selectedCommits: its repository ("" with one repository) and hash. */
function commitRowKey(commit: { hash: string; root?: string }): string {
  return `${commit.root ?? ""}\u0000${commit.hash}`;
}

function isRowMultiSelected(commit: { hash: string; root?: string }): boolean {
  return state.selectedCommits.has(commitRowKey(commit));
}

/** The multi-selected rows, in table order. */
function multiSelectedRows(): CommitInfo[] {
  return state.commits.filter(isRowMultiSelected);
}

/** The repositories of the selected rows: commit editing works in one repository only. */
function selectionRoots(selected: CommitInfo[]): Set<string> {
  return new Set(selected.map((commit) => commit.root ?? ""));
}

/**
 * The commit of `hash`: the row in `root` when given ("" for rows of one repository), never
 * another repository's row of the hash; else the selected row when it has that hash (a log of
 * several roots can list one hash in several repositories), else the first row.
 */
function findCommitByHash(hash: string, root?: string): CommitInfo | undefined {
  if (root !== undefined) {
    const inRoot = (commit: CommitInfo) => commit.hash === hash && (commit.root ?? "") === root;
    return state.commits.find(inRoot) || state.compare?.onlyInBranch.find(inRoot) || state.compare?.onlyInOther.find(inRoot);
  }
  const selected = state.selectedCommit;
  if (selected?.hash === hash) {
    // The selected row (by repository and hash: a reload replaces the row objects).
    const same = state.commits.find((commit) => isSameCommitRow(commit, selected));
    if (same) return same;
  }
  return (
    state.commits.find((commit) => commit.hash === hash) ||
    state.compare?.onlyInBranch.find((commit) => commit.hash === hash) ||
    state.compare?.onlyInOther.find((commit) => commit.hash === hash)
  );
}

function selectCommit(hash: string, root?: string): void {
  if (state.pendingAction && (state.pendingAction.hash !== hash || (root !== undefined && (state.pendingAction.root ?? "") !== root))) state.pendingAction = null;
  // In compare-panel mode `state.commits` is empty — the diverged commits live
  // on `state.compare`. Look there too so things like clicking a parent hash
  // in the detail panel don't blow away the current selection.
  const commit = findCommitByHash(hash, root);
  if (state.selectedCommit?.hash !== hash) state.branchesContainingExpanded = false;
  if (commit) {
    state.showingConflicts = false;
    state.selectedCommit = commit;
    state.selectedFiles = [];
    state.selectedDetailFilePath = "";
    state.detailLoading = true;
    state.selectedIndex = state.commits.indexOf(commit);
    state.requestedCommitDetailHash = hash;
  } else {
    state.selectedIndex = -1;
    state.selectedCommit = null;
    state.selectedFiles = [];
    state.selectedDetailFilePath = "";
    state.detailLoading = true;
    state.requestedCommitDetailHash = hash;
  }
  // The row's repository, also for a commit not loaded yet (Show in Git Log of another root):
  // the request and its answer keep it, whatever else is selected meanwhile.
  const detailRoot = commit ? commit.root ?? null : root || null;
  state.requestedCommitDetailRoot = detailRoot;
  state.requestedCommitDetailId = ++commitDetailRequestSequence;
  vscode.postMessage({ type: "fetch-commit-detail", hash, requestId: state.requestedCommitDetailId, ...inRepository(detailRoot) });
  // An unresolved name is fetched by full hash once the detail arrives.
  if (commit) vscode.postMessage({ type: "fetch-branches-containing", hash: commit.hash, ...inRepository(detailRoot) });
  renderVisible();
  renderCommitDetail();
}

/** intellijGit.dateFormat (DateTimeFormatManager), sent by the host. */
let logDateFormat: GitLogDateFormat = "relative";
const _dateFormatters = new Map<string, Intl.DateTimeFormat>();

function localeFormat(timestamp: number, options: Intl.DateTimeFormatOptions): string {
  const key = JSON.stringify(options);
  let formatter = _dateFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(undefined, options);
    _dateFormatters.set(key, formatter);
  }
  return formatter.format(new Date(timestamp * 1000));
}

const pad2 = (value: number) => value.toString().padStart(2, "0");

/** DateFormatUtil.formatDate: the locale's short date ("10/9/26" in en-US), or yyyy-MM-dd. */
function formatShortDate(timestamp: number): string {
  if (logDateFormat === "iso") {
    const date = new Date(timestamp * 1000);
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  }
  return localeFormat(timestamp, { dateStyle: "short" });
}

/** DateFormatUtil.formatTime: the locale's short time ("2:00 PM" in en-US), or HH:mm. */
function formatShortTime(timestamp: number): string {
  if (logDateFormat === "iso") {
    const date = new Date(timestamp * 1000);
    return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  }
  return localeFormat(timestamp, { timeStyle: "short" });
}

/** DateFormatUtil.formatDateTime: "10/9/26, 2:00 PM" in en-US. */
function formatShortDateTime(timestamp: number): string {
  if (logDateFormat === "iso") return `${formatShortDate(timestamp)} ${formatShortTime(timestamp)}`;
  return localeFormat(timestamp, { dateStyle: "short", timeStyle: "short" });
}

/**
 * DateFormatUtil.formatPrettyDateTime: "N minutes ago" within the last hour,
 * then "Today"/"Yesterday" by calendar day, otherwise the full date and time.
 * Without pretty formatting (dateFormat absolute/iso) always the date and time.
 */
function formatDate(timestamp: number): string {
  if (logDateFormat !== "relative") return formatShortDateTime(timestamp);
  const date = new Date(timestamp * 1000);
  const now = new Date();
  const delta = now.getTime() - date.getTime();
  if (delta >= 0 && delta <= 3660000) {
    const minutes = Math.round(delta / 60000);
    // UtilBundle date.format.minutes.ago: {0,choice,0#Moments|1#A minute|2#{0} minutes|60#1 hour} ago
    const amount = minutes >= 60 ? "1 hour" : minutes >= 2 ? `${minutes} minutes` : minutes === 1 ? "A minute" : "Moments";
    return `${amount} ago`;
  }
  const time = formatShortTime(timestamp);
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(date, now)) return `Today ${time}`;
  if (sameDay(date, yesterday)) return `Yesterday ${time}`;
  return formatShortDateTime(timestamp);
}

/** CommitPresentationUtil.getAuthorPresentation: "*" when someone else committed it. */
function getAuthorPresentation(commit: CommitInfo): string {
  return commit.authorName +
    (isSameVcsUser(commit.authorName, commit.authorEmail, commit.committerName, commit.committerEmail) ? "" : "*");
}

function formatDateFull(timestamp: number): string {
  return `${formatShortDate(timestamp)} at ${formatShortTime(timestamp)}`;
}

function getFileIcon(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "ts":
    case "tsx":
      return '<span class="codicon codicon-symbol-class"></span>';
    case "js":
    case "jsx":
      return '<span class="codicon codicon-symbol-method"></span>';
    case "dart":
      return '<span class="codicon codicon-symbol-color dart-file-icon"></span>';
    case "json":
      return '<span class="codicon codicon-symbol-key"></span>';
    case "md":
      return '<span class="codicon codicon-markdown"></span>';
    case "css":
    case "scss":
      return '<span class="codicon codicon-symbol-color"></span>';
    case "html":
      return '<span class="codicon codicon-code"></span>';
    case "svg":
      return '<span class="codicon codicon-symbol-file"></span>';
    case "yaml":
    case "yml":
      return '<span class="codicon codicon-settings-gear"></span>';
    default:
      return '<span class="codicon codicon-file"></span>';
  }
}

function escapeHtml(text: string): string {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML.replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function showError(message: string): void {
  const root = document.getElementById("root");
  if (root) {
    const errEl = document.createElement("div");
    errEl.className = "error-toast";
    errEl.setAttribute("role", "alert");
    errEl.setAttribute("aria-live", "assertive");
    errEl.textContent = message;
    root.appendChild(errEl);
    setTimeout(() => errEl.remove(), 5000);
  }
}

function renderLoading(): void {
  const existing = document.querySelector(".loading-bar");
  if (state.loading && !existing) {
    const bar = document.createElement("div");
    bar.className = "loading-bar";
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-label", "Loading Git history");
    document.getElementById("root")?.prepend(bar);
  } else if (!state.loading && existing) {
    existing.remove();
  }
}

function debounce<T extends (...args: any[]) => void>(fn: T, ms: number): T {
  let timer: ReturnType<typeof setTimeout>;
  return ((...args: any[]) => {
    clearTimeout(timer);
    const identity = repositoryIdentity;
    timer = setTimeout(() => {
      if (repositoryIdentity !== identity) return;
      const target = args[0] instanceof Event ? args[0].target : undefined;
      if (target instanceof HTMLElement && !target.isConnected) return;
      fn(...args);
    }, ms);
  }) as unknown as T;
}

// ── Operation State Banner ──

/**
 * IntelliJ GitMergeRebaseWidget (GitMergeRebaseWidgetGroup) with the
 * git.status.bar.widget.text.* state: resolve/continue actions in green,
 * abort actions in red.
 */
function renderOperationBanner(): void {
  const container = document.getElementById("operation-banner");
  if (!container) return;

  if (state.operationState.type === "none") {
    container.innerHTML = "";
    return;
  }

  const opType = state.operationState.type;
  const branch = state.operationState.branch || "HEAD";
  const labels: Record<string, string> = {
    merge: `Merging ${branch}`,
    rebase: `Rebasing ${branch}`,
    "cherry-pick": `Cherry-picking in ${branch}`,
    revert: `Reverting in ${branch}`,
  };
  const hasConflicts = state.conflictFiles.length > 0;
  type BannerAction = { id: string; label: string; kind: "resolve" | "abort" | "plain"; run: () => void };
  const post = (type: string) => () => vscode.postMessage({ type } as WebviewToExtensionMessage);
  const resolve: BannerAction = {
    id: "op-resolve", label: "Resolve Conflicts…", kind: "resolve",
    run: () => vscode.postMessage({ type: "resolve-conflicts" }),
  };
  const actions: BannerAction[] = [];
  if (opType === "merge") {
    actions.push(hasConflicts ? resolve : { id: "op-complete", label: "Commit merge", kind: "resolve", run: post("complete-merge") });
    actions.push({ id: "op-abort", label: "Abort Merge", kind: "abort", run: post("merge-abort") });
  } else if (opType === "rebase") {
    // Continue Rebase resolves conflicts first, so the widget hides Resolve.
    actions.push(
      { id: "op-continue", label: "Continue Rebase", kind: "resolve", run: post("rebase-continue") },
      { id: "op-skip", label: "Skip Commit", kind: "plain", run: post("rebase-skip") },
      { id: "op-abort", label: "Abort Rebase", kind: "abort", run: post("rebase-abort") },
    );
  } else if (opType === "cherry-pick") {
    if (hasConflicts) actions.push(resolve);
    actions.push(
      { id: "op-continue", label: "Continue Cherry-Pick", kind: hasConflicts ? "plain" : "resolve", run: post("cherry-pick-continue") },
      { id: "op-abort", label: "Abort Cherry-Pick", kind: "abort", run: post("cherry-pick-abort") },
    );
  } else if (opType === "revert") {
    if (hasConflicts) actions.push(resolve);
    actions.push({ id: "op-abort", label: "Abort Revert", kind: "abort", run: post("revert-abort") });
  }

  container.innerHTML = `
    <div class="operation-banner op-${opType}" role="status" aria-live="polite">
      <span class="op-label">${escapeHtml(labels[opType] || opType)}</span>
      <div class="op-actions">${actions
        .map((action) => `<button class="op-btn${action.kind === "abort" ? " op-btn-danger" : action.kind === "resolve" ? " op-btn-resolve" : ""}" id="${action.id}">${escapeHtml(action.label)}</button>`)
        .join("")}</div>
    </div>
  `;
  for (const action of actions) {
    document.getElementById(action.id)?.addEventListener("click", action.run);
  }
}

// ── Stash Section (in branch panel) ──

function renderStashSection(): void {
  const container = document.getElementById("stash-section");
  if (!container) return;

  if (state.stashes.length === 0) {
    container.innerHTML = `
      <div class="stash-section">
        <div class="section-header">
          <span class="section-title">Stashes (0)</span>
          <button class="icon-btn" id="btn-stash-push" title="Stash Changes"><span class="codicon codicon-add"></span></button>
        </div>
      </div>
    `;
  } else {
    container.innerHTML = `
      <div class="stash-section">
        <div class="section-header">
          <span class="section-title">Stashes (${state.stashes.length})</span>
          <div class="section-actions">
            <button class="icon-btn" id="btn-stash-push" title="Stash Changes"><span class="codicon codicon-add"></span></button>
            <button class="icon-btn" id="btn-stash-clear" title="Clear All Stashes"><span class="codicon codicon-clear-all"></span></button>
          </div>
        </div>
        <div class="stash-list">
          ${state.stashes
            .map(
              (s) => `
            <div class="stash-entry" data-index="${s.index}" data-hash="${escapeHtml(s.hash)}" tabindex="0" role="group" aria-label="Stash ${s.index}: ${escapeHtml(s.message || `stash@{${s.index}}`)}">
              <span class="stash-name" title="${escapeHtml(s.message)}">${escapeHtml(s.message || `stash@{${s.index}}`)}</span>
              <div class="stash-actions">
                <button class="icon-btn stash-apply-btn" data-index="${s.index}" data-hash="${escapeHtml(s.hash)}" title="Apply" aria-label="Apply stash ${s.index}"><span class="codicon codicon-run"></span></button>
                <button class="icon-btn stash-pop-btn" data-index="${s.index}" data-hash="${escapeHtml(s.hash)}" title="Pop" aria-label="Pop stash ${s.index}"><span class="codicon codicon-reply"></span></button>
                <button class="icon-btn stash-drop-btn" data-index="${s.index}" data-hash="${escapeHtml(s.hash)}" title="Drop" aria-label="Drop stash ${s.index}"><span class="codicon codicon-close"></span></button>
              </div>
            </div>
          `,
            )
            .join("")}
        </div>
      </div>
    `;
  }

  // Git.Stash: GitStashDialog.
  document.getElementById("btn-stash-push")?.addEventListener("click", () => {
    showStashDialog();
  });

  // Stash clear
  // GitClearStashesAction: the extension asks "Remove All Stashes?".
  document.getElementById("btn-stash-clear")?.addEventListener("click", () => {
    vscode.postMessage({ type: "stash-clear" });
  });

  // Individual stash actions
  container.querySelectorAll(".stash-apply-btn").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const index = parseInt((el as HTMLElement).dataset.index!, 10);
      const hash = (el as HTMLElement).dataset.hash;
      vscode.postMessage({ type: "stash-apply", index, hash });
    });
  });

  container.querySelectorAll(".stash-pop-btn").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const index = parseInt((el as HTMLElement).dataset.index!, 10);
      const hash = (el as HTMLElement).dataset.hash;
      vscode.postMessage({ type: "stash-pop", index, hash });
    });
  });

  // GitDropStashAction: the extension asks "Remove Stash stash@{n}?".
  container.querySelectorAll(".stash-drop-btn").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const index = parseInt((el as HTMLElement).dataset.index!, 10);
      const hash = (el as HTMLElement).dataset.hash;
      vscode.postMessage({ type: "stash-drop", index, hash });
    });
  });

  // Stash entry context menu
  container.querySelectorAll(".stash-entry").forEach((el) => {
    el.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      const index = parseInt((el as HTMLElement).dataset.index!, 10);
      showStashContextMenu(ev as MouseEvent, index);
    });
    el.addEventListener("keydown", (event) => {
      const keyboardEvent = event as KeyboardEvent;
      const entry = el as HTMLElement;
      // Let the focused Apply / Pop / Drop button handle Enter and Space.
      // The parent row must not intercept and move focus back to Apply.
      if ((event.target as HTMLElement | null)?.closest("button")) return;
      if (keyboardEvent.key === "Enter" || keyboardEvent.key === "ArrowRight") {
        entry.querySelector<HTMLElement>(".stash-apply-btn")?.focus();
        keyboardEvent.preventDefault();
      } else if (
        keyboardEvent.key === "ContextMenu" ||
        (keyboardEvent.shiftKey && keyboardEvent.key === "F10")
      ) {
        const rect = entry.getBoundingClientRect();
        showStashContextMenu(
          new MouseEvent("contextmenu", {
            clientX: rect.left,
            clientY: rect.bottom,
          }),
          parseInt(entry.dataset.index!, 10),
        );
        keyboardEvent.preventDefault();
      }
    });
  });
}

/** Git.Stash.Operations.ContextMenu: Pop, Apply, Unstash…, Drop, Clear. */
function showStashContextMenu(e: MouseEvent, index: number): void {
  removeContextMenu();
  const hash = state.stashes.find((stash) => stash.index === index)?.hash;
  const items: MenuItem[] = [
    { label: "Pop", action: () => vscode.postMessage({ type: "stash-pop", index, hash }) },
    { label: "Apply", action: () => vscode.postMessage({ type: "stash-apply", index, hash }) },
    { label: "Unstash…", action: () => showUnstashDialog(index, hash) },
    { label: "Drop", action: () => vscode.postMessage({ type: "stash-drop", index, hash }) },
    { label: "Clear", action: () => vscode.postMessage({ type: "stash-clear" }) },
  ];
  showContextMenu(e.clientX, e.clientY, items);
}

// ── Tag Context Menu ──

// ── Compare Result ──

/**
 * GitLogDiffHandler.showDiffForPaths / CompareWithLocalDialog: a modal
 * "Changes Between <a> and <b>" ("local version" for the working tree) with
 * the changes tree and Close; double-click or Enter shows a file's diff,
 * the menu has Show Diff and Get from Revision (Vcs.GetVersion).
 */
function showCompareResult(
  hash1: string,
  hash2: string,
  files: FileChange[],
): void {
  // The commits' repository (several roots): "local version" is its working tree.
  const repository = inRepository(dialogRepositoryRoot);
  removeContextMenu();
  document.getElementById("changes-between-dialog")?.remove();
  const leftLabel = formatRefLabel(hash1);
  const rightLabel = hash2 === "__working__" ? "local version" : formatRefLabel(hash2);
  const title = `Changes Between ${leftLabel} and ${rightLabel}`;
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "changes-between-dialog";
  overlay.innerHTML = `
    <div class="modal-dialog ij-dialog changes-between-dialog" role="dialog" aria-modal="true" aria-labelledby="changes-between-title">
      <div class="modal-header"><span id="changes-between-title">${escapeHtml(title)}</span><button class="modal-close" data-cb-close aria-label="Close">×</button></div>
      <div class="modal-body changes-between-body">
        <div class="files-header" role="toolbar" aria-label="Changes toolbar">
          <button class="icon-btn" id="cb-show-diff" title="Show Diff (⌘D)" ${files.length === 0 ? "disabled" : ""}><span class="codicon codicon-diff"></span></button>
          <button class="icon-btn" id="cb-get" title="Get from Revision" ${files.length === 0 ? "disabled" : ""}><span class="codicon codicon-cloud-download"></span></button>
        </div>
        <div class="file-tree" id="cb-tree" role="tree" tabindex="0" aria-label="Compared files">
          ${files.length === 0 ? '<div class="detail-empty-status">No differences</div>' : renderChangesTree(files, state.currentRepositoryName)}
        </div>
      </div>
      <div class="modal-footer"><span class="ij-footer-spacer"></span><button class="btn btn-primary" data-cb-close>Close</button></div>
    </div>`;
  document.body.appendChild(overlay);
  const close = () => {
    removeContextMenu();
    overlay.remove();
  };
  const nodes = Array.from(overlay.querySelectorAll<HTMLElement>(".file-node"));
  let selected = "";
  const select = (node: HTMLElement) => {
    nodes.forEach((other) => {
      other.classList.toggle("selected", other === node);
      other.setAttribute("aria-selected", other === node ? "true" : "false");
      other.tabIndex = other === node ? 0 : -1;
    });
    selected = node.dataset.path ?? "";
    node.focus();
  };
  const openDiff = (filePath = selected) => {
    const file = files.find((candidate) => candidate.path === filePath);
    if (!file) return;
    const missingLocally = hash2 === "__working__" && file.status === "deleted";
    vscode.postMessage({
      type: "open-diff",
      leftRef: file.status === "added" ? "__empty__" : hash1,
      rightRef: missingLocally ? "__empty__" : hash2,
      title: `${filePath} (${formatRefLabel(hash1)} ↔ ${hash2 === "__working__" ? "Local" : formatRefLabel(hash2)})`,
      filePath,
      leftFilePath: file.oldPath || filePath,
      rightFilePath: filePath,
      ...repository,
    });
  };
  // CompareWithLocalDialog.GetVersionActionProvider: the revision that is not local.
  const getFromRevision = (filePath = selected) => {
    if (!filePath) return;
    vscode.postMessage({ type: "extract-changes-from-commit", hash: hash2 === "__working__" ? hash1 : hash2, filePaths: [filePath], ...repository });
  };
  nodes.forEach((node, index) => {
    node.addEventListener("click", () => select(node));
    node.addEventListener("dblclick", () => openDiff(node.dataset.path));
    node.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "d")) {
        event.preventDefault();
        openDiff(node.dataset.path);
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const next = nodes[Math.max(0, Math.min(nodes.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)))];
        if (next) select(next);
      }
    });
    node.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      select(node);
      showContextMenu(event.clientX, event.clientY, [
        { label: "Show Diff", icon: "diff", kbd: "⌘D", action: () => openDiff(node.dataset.path) },
        { label: "Get from Revision", icon: "cloud-download", action: () => getFromRevision(node.dataset.path) },
      ]);
    });
  });
  overlay.querySelectorAll(".tree-dir .tree-toggle").forEach((toggle) => {
    toggle.addEventListener("click", () => {
      const children = toggle.closest(".tree-dir")?.nextElementSibling;
      if (!children?.classList.contains("tree-children")) return;
      children.classList.toggle("hidden");
      const collapsed = children.classList.contains("hidden");
      toggle.classList.toggle("codicon-chevron-right", collapsed);
      toggle.classList.toggle("codicon-chevron-down", !collapsed);
    });
  });
  overlay.querySelector("#cb-show-diff")?.addEventListener("click", () => openDiff(selected || nodes[0]?.dataset.path));
  overlay.querySelector("#cb-get")?.addEventListener("click", () => getFromRevision(selected || nodes[0]?.dataset.path));
  overlay.querySelectorAll("[data-cb-close]").forEach((button) => button.addEventListener("click", close));
  overlay.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !document.querySelector(".context-menu")) close();
  });
  overlay.querySelector<HTMLElement>("#cb-tree")?.addEventListener("keydown", (event) => {
    if (event.target !== event.currentTarget || !nodes[0]) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      select(nodes[0]);
    }
  });
  ijFocus(overlay.querySelector<HTMLElement>("#cb-tree"));
}

// IntelliJ-style "Compare with 'X'" — full tab with split-pane log views.
// Mirrors GitCompareBranchesUi.kt: top pane = otherBranch..branch, bottom pane
// = branch..otherBranch. Each pane has its own filter toolbar so the user can
// search inside one side without affecting the other.
// Render the compare-only chrome used when this bundle is hosted by
// CompareBranchesPanel (an editor-area webview). GitCompareBranchesUi: two
// MainVcsLogUi panes, each with its own toolbar (no Branch filter) and its own
// changes + commit details on the right (ij/c12-ij-compare.png).
function renderCompareOnly(root: HTMLElement): void {
  const cmp = state.compare;
  if (!cmp) {
    // Pre-data state: render an empty shell so the layout doesn't flash.
    root.innerHTML = `
      <div class="toolwindow-shell">
        <div class="git-log-container compare-layout">
          <div class="commit-list-panel cmp-panel">
            <div class="cmp-summary">${state.errorMessage ? "Comparison failed" : "Loading comparison"}${_compareInit ? ` <span class="cmp-branch-current">${escapeHtml(_compareInit.branch)}</span> ↔ <span class="cmp-branch-other">${escapeHtml(_compareInit.otherBranch)}</span>` : ""}</div>
            ${state.errorMessage ? `<div class="log-state-view log-error-state" role="alert"><span class="codicon codicon-error"></span><strong>Could not compare branches</strong><span>${escapeHtml(state.errorMessage)}</span><button class="btn" id="btn-retry-compare">Retry</button></div>` : '<div class="log-state-view" role="status"><span class="state-spinner"></span><span>Loading diverging commits…</span></div>'}
          </div>
        </div>
      </div>
    `;
    document.getElementById("btn-retry-compare")?.addEventListener("click", () => {
      if (!_compareInit) return;
      state.errorMessage = "";
      vscode.postMessage({ type: "compare-with-current", name: _compareInit.otherBranch });
      renderCompareOnly(root);
    });
    return;
  }
  root.innerHTML = `
    <div class="toolwindow-shell">
      <div class="git-log-container compare-layout">
        ${renderComparePanel(cmp)}
      </div>
    </div>
  `;
  setupCompareHandlers();
  compareStripObserver?.disconnect();
  compareStripObserver = new ResizeObserver(() => layoutCompareStrips());
  document.querySelectorAll(".cmp-pane-row").forEach((row) => compareStripObserver!.observe(row));
  // Each pane draws its own details: the inactive one first, then the active one keeps the shared state.
  const active = cmp.activePane;
  for (const pane of [active === "top" ? "bottom" : "top", active] as const) {
    activateComparePane(pane);
    renderComparePaneDetail(pane);
  }
}

type ComparePaneId = "top" | "bottom";
let compareStripObserver: ResizeObserver | undefined;

/** The detail state of a pane while the other pane is active (both panes share one detail renderer). */
interface ComparePaneDetail {
  selectedCommit: CommitInfo | null;
  selectedFiles: FileChange[];
  selectedDetailFilePath: string;
  detailLoading: boolean;
  requestedCommitDetailHash: string | null;
  requestedCommitDetailId: number | null;
  requestedCommitDetailRoot: string | null;
}

/** One pane's MainVcsLogUi state: selection, text / User / Date / Paths filters and graph options. */
interface ComparePaneState {
  selectedHash: string | null;
  /** The selected row's repository with several repositories (the same hash can be a commit of each). */
  selectedRoot: string;
  text: string;
  regex: boolean;
  matchCase: boolean;
  /** UserFilterPopupComponent values ("me" is the current user). */
  users: string[];
  /** DateFilterPopupComponent: seconds; undefined = no bound. */
  dateFrom?: number;
  dateTo?: number;
  /** Paths filter, applied by the host (`git log range -- path`). */
  path: string;
  /** The last Paths filter requested (its answer may be pending). */
  requestedPath?: string;
  truncated: boolean;
  /** Graph Options ▸ Sort: "By Commit Date" (default) or "Topologically". */
  topological: boolean;
  noMerges: boolean;
  detail: ComparePaneDetail;
}

function newComparePane(path = ""): ComparePaneState {
  return {
    selectedHash: null,
    selectedRoot: "",
    text: "",
    regex: false,
    matchCase: false,
    users: [],
    path,
    truncated: false,
    topological: false,
    noMerges: false,
    detail: { selectedCommit: null, selectedFiles: [], selectedDetailFilePath: "", detailLoading: false, requestedCommitDetailHash: null, requestedCommitDetailId: null, requestedCommitDetailRoot: null },
  };
}

function comparePaneCommits(pane: ComparePaneId): CommitInfo[] {
  const cmp = state.compare!;
  return pane === "top" ? cmp.onlyInBranch : cmp.onlyInOther;
}

/**
 * The detail renderer draws into the active pane's container: its elements
 * carry the shared ids, and the global detail state is the pane's.
 */
function activateComparePane(pane: ComparePaneId): void {
  const cmp = state.compare;
  if (!cmp) return;
  if (cmp.activePane !== pane) {
    cmp.panes[cmp.activePane].detail = {
      selectedCommit: state.selectedCommit,
      selectedFiles: state.selectedFiles,
      selectedDetailFilePath: state.selectedDetailFilePath,
      detailLoading: state.detailLoading,
      requestedCommitDetailHash: state.requestedCommitDetailHash,
      requestedCommitDetailId: state.requestedCommitDetailId,
      requestedCommitDetailRoot: state.requestedCommitDetailRoot,
    };
    const detail = cmp.panes[pane].detail;
    state.selectedCommit = detail.selectedCommit;
    state.selectedFiles = detail.selectedFiles;
    state.selectedDetailFilePath = detail.selectedDetailFilePath;
    state.detailLoading = detail.detailLoading;
    state.requestedCommitDetailHash = detail.requestedCommitDetailHash;
    state.requestedCommitDetailId = detail.requestedCommitDetailId;
    state.requestedCommitDetailRoot = detail.requestedCommitDetailRoot;
    cmp.activePane = pane;
  }
  // Only the active pane's elements have ids: the detail renderer looks its buttons up by id.
  document.querySelectorAll<HTMLElement>(".cmp-detail-panel[data-cmp-detail]").forEach((panel) => {
    const mine = panel.dataset.cmpDetail === pane;
    if (mine) {
      panel.querySelectorAll<HTMLElement>("[data-cmp-id]").forEach((element) => {
        element.id = element.dataset.cmpId!;
        delete element.dataset.cmpId;
      });
    } else {
      panel.querySelectorAll<HTMLElement>("[id]").forEach((element) => {
        element.dataset.cmpId = element.id;
        element.removeAttribute("id");
      });
    }
    if (mine) panel.id = "detail-panel";
    else panel.removeAttribute("id");
    const container = panel.querySelector<HTMLElement>(".commit-detail[data-cmp-detail]");
    if (container && mine) container.id = "commit-detail";
    else container?.removeAttribute("id");
  });
}

/** "Select commit to view changes" above "Commit details" (VcsLogChangesBrowser / CommitDetailsListPanel empty texts). */
function renderComparePaneDetail(pane: ComparePaneId): void {
  const cmp = state.compare;
  if (!cmp) return;
  if (cmp.activePane !== pane) return;
  if (state.selectedCommit) {
    renderCommitDetail();
    return;
  }
  const container = document.getElementById("commit-detail");
  if (container) {
    container.innerHTML = `
      <div class="commit-detail-layout">
        <section class="detail-files"><div class="detail-empty-status">Select commit to view changes</div></section>
        <section class="detail-meta"><div class="detail-empty-status">Commit details</div></section>
      </div>`;
  }
}

/**
 * GitCompareBranchesUi: two log panes, the upper one `otherBranch..branch`
 * ("Commits that exist in branch but don't exist in otherBranch"), the lower
 * one reversed.
 */
function renderComparePanel(cmp: NonNullable<typeof state.compare>): string {
  return `
    <div class="commit-list-panel cmp-panel">
      <div class="cmp-split">
        ${renderComparePaneRow("top", cmp.branch, cmp.otherBranch)}
        <div class="cmp-pane-resize" id="resize-compare-panes" role="separator" tabindex="0" aria-orientation="horizontal" aria-label="Resize comparison panes" aria-valuemin="25" aria-valuemax="75" aria-valuenow="${Math.round(state.compareSplitPercent)}"></div>
        ${renderComparePaneRow("bottom", cmp.otherBranch, cmp.branch)}
      </div>
    </div>
  `;
}

function renderComparePaneRow(pane: ComparePaneId, existIn: string, dontExist: string): string {
  const width = state.compareDetailsWidth;
  return `
    <div class="cmp-pane-row" data-pane-row="${pane}" style="${pane === "top" ? `flex:0 0 ${state.compareSplitPercent}%` : "flex:1 1 auto"}">
      ${renderComparePane(pane, existIn, dontExist)}
      <div class="resize-handle cmp-detail-resize" data-cmp-resize="${pane}" role="separator" tabindex="0" aria-orientation="vertical" aria-label="Resize comparison details" aria-valuemin="200" aria-valuemax="600" aria-valuenow="${Math.round(width)}"></div>
      <div class="detail-panel cmp-detail-panel" data-cmp-detail="${pane}" style="width:${width}px;min-width:${width}px;max-width:${width}px">
        <div class="commit-detail" data-cmp-detail="${pane}"></div>
      </div>
    </div>`;
}

/** VcsLogClassicFilterUi on the pane's commits (compareFilter.ts) with "me" = the current user. */
function filterCompareCommits(commits: CommitInfo[], pane: ComparePaneState): CommitInfo[] {
  const user = state.currentUser;
  return filterComparePaneCommits(commits, pane, (commit) => !!user && isSameVcsUser(commit.authorName, commit.authorEmail, user.name, user.email));
}

/** "User ▾" / "User: me ×" chips of the pane (FilterComponent new UI). */
function compareChip(pane: ComparePaneId, kind: "user" | "date" | "paths", label: string, value: string, alwaysValue = false): string {
  const selected = value !== "";
  const shown = selected ? value : alwaysValue ? "All" : "";
  return `<div class="filter-chip ${selected ? "active" : ""}" data-cmp-chip="${kind}" data-cmp-overflow="${kind}" data-pane="${pane}" role="button" tabindex="0" aria-haspopup="menu" aria-expanded="false" title="${escapeHtml(`Filter by ${label}`)}">
      <span class="chip-name">${label}${shown ? ":" : ""}</span>${shown ? `<span class="chip-value">${escapeHtml(shown)}</span>` : ""}
      <span class="chip-action codicon ${selected || alwaysValue ? "codicon-close" : "codicon-chevron-down"}" ${selected || alwaysValue ? `data-cmp-clear="${kind}" title="Clear" role="button" aria-label="Clear ${label} filter"` : 'aria-hidden="true"'}></span>
    </div>`;
}

function compareDateText(pane: ComparePaneState): string {
  const format = (seconds: number) => new Date(seconds * 1000).toLocaleDateString();
  if (pane.dateFrom !== undefined && pane.dateTo !== undefined) return `${format(pane.dateFrom)}-${format(pane.dateTo)}`;
  if (pane.dateFrom !== undefined) return `Since ${format(pane.dateFrom)}`;
  if (pane.dateTo !== undefined) return `Until ${format(pane.dateTo)}`;
  return "";
}

function renderComparePane(paneId: ComparePaneId, existIn: string, dontExist: string): string {
  const pane = state.compare!.panes[paneId];
  const commits = comparePaneCommits(paneId);
  const filtered = filterCompareCommits(commits, pane);
  const hasFilter = Boolean(pane.text || pane.users.length || pane.dateFrom !== undefined || pane.dateTo !== undefined || pane.path || pane.noMerges);
  const isPaneSelection = (commit: CommitInfo) => commit.hash === pane.selectedHash && (commit.root ?? "") === pane.selectedRoot;
  const paneHasSelection = filtered.some(isPaneSelection);
  // MyFilterUi.setCustomEmptyText: "{start} contains all commits from {end}".
  const emptyText = hasFilter
    ? "No commits matching filters"
    : `${escapeHtml(dontExist)} contains all commits from ${escapeHtml(existIn)}`;
  const selected = commits.find(isPaneSelection);
  // Several repositories: the root color column (VcsLogColorManager, RepositoryColors by the sorted roots).
  const roots = state.compare!.roots ?? [];
  // The pane's commits are already in the current branch when they exist in it.
  const canCherryPick = !!selected && existIn !== state.compare!.currentBranch;
  return `
    <div class="cmp-pane" data-pane="${paneId}">
      <div class="cmp-pane-toolbar" role="toolbar" aria-label="${paneId === "top" ? "Upper" : "Lower"} comparison filters">
        <div class="text-filter-control cmp-text-filter" title="Filter by Commit Message or Hashes">
          <span class="codicon codicon-search cmp-text-icon" aria-hidden="true"></span>
          <input type="text" class="text-filter-input cmp-filter-input" data-pane="${paneId}"
            aria-label="Filter ${paneId === "top" ? "upper" : "lower"} comparison by text or hash" placeholder="Text or hash" value="${escapeHtml(pane.text)}">
          <button class="text-option-btn ${pane.regex ? "active" : ""}" data-cmp-option="regex" data-pane="${paneId}" title="Regex" aria-pressed="${pane.regex}">.*</button>
          <button class="text-option-btn ${pane.matchCase ? "active" : ""}" data-cmp-option="case" data-pane="${paneId}" title="Match Case" aria-pressed="${pane.matchCase}">Cc</button>
        </div>
        <div class="filter-popup-strip cmp-chip-strip">
          ${compareChip(paneId, "user", "User", pane.users.length ? displayableFilterText(pane.users) : "")}
          ${compareChip(paneId, "date", "Date", compareDateText(pane))}
          ${compareChip(paneId, "paths", "Paths", pane.path, true)}
          <button class="icon-btn graph-options-btn" data-cmp-action="graph" data-cmp-overflow="graph" data-pane="${paneId}" title="Graph Options" aria-haspopup="menu" aria-expanded="false">${INLINE_ICONS.intellisort}${pane.topological || pane.noMerges ? '<span class="icon-badge" aria-hidden="true"></span>' : ""}</button>
        </div>
        <button class="icon-btn filter-overflow-btn" data-cmp-action="more" data-pane="${paneId}" title="Show More" aria-label="Show More" aria-haspopup="menu" hidden><span class="codicon codicon-chevron-right"></span></button>
        <button class="icon-btn" data-cmp-action="refresh" data-pane="${paneId}" title="Refresh"><span class="codicon codicon-refresh"></span></button>
        <button class="icon-btn" data-cmp-action="cherry-pick" data-pane="${paneId}" title="Cherry-Pick" ${canCherryPick ? "" : "disabled"}>${INLINE_ICONS["cherry-pick"]}</button>
        <button class="icon-btn" data-cmp-action="view" data-pane="${paneId}" title="View Options" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-eye"></span></button>
        <button class="icon-btn" data-cmp-action="goto" data-pane="${paneId}" title="Go To Hash/Branch/Tag"><span class="codicon codicon-search"></span></button>
      </div>
      <div class="cmp-pane-header">
        <span class="codicon codicon-warning cmp-pane-warning" aria-hidden="true"></span>
        <span class="cmp-pane-title">Commits that exist in <code><strong>${escapeHtml(existIn)}</strong></code> but don&#39;t exist in <code><strong>${escapeHtml(dontExist)}</strong></code></span>
        ${pane.truncated ? `<span class="cmp-pane-count" title="Narrow the filters to see the rest">Showing the first ${commits.length} commits</span>` : ""}
      </div>
      ${
        filtered.length === 0
          ? `<div class="cmp-pane-empty">${emptyText}</div>`
          : (() => {
              // GitCompareBranchesUi panes are VcsLogGraphTables: the commit graph of the
              // pane's commits, references after the subject, an invisible header.
              // The filtered graph links a commit to its parents among the pane's commits.
              const shown = new Set(filtered.map((commit) => commit.hash));
              const rows = GraphBuilder.buildGraph(
                filtered.map((commit) => ({ ...commit, parents: commit.parents.filter((parent) => shown.has(parent)) })),
                { showLongEdges: state.showLongEdges },
              );
              return `
        <div class="cmp-pane-body" data-pane-body="${paneId}" role="listbox" aria-label="Diverging commits">
          ${rows
            .map((c, i) => {
              const date = formatDate(state.preferCommitDate ? c.commitTimestamp : c.authorTimestamp);
              const isSel = isPaneSelection(c);
              const refTags = c.refs?.length ? renderRefTags(c.refs) : "";
              const graph = c.graphRow
                ? `<span class="cmp-col-graph" style="width:${graphPixelWidth(c.graphRow)}px">${renderGraphSvg(c.graphRow, c.refs.some((ref) => ref.type === "head"))}</span>`
                : "";
              return `
                <div class="cmp-commit-row${isSel ? " selected" : ""}${state.highlightMyCommits && isMyCommit(c) ? " my-commit-row" : ""}" data-hash="${escapeHtml(c.hash)}" data-root="${escapeHtml(c.root ?? "")}" data-pane="${paneId}" title="${escapeHtml(c.subject)}" role="option" aria-selected="${isSel}" tabindex="${isSel || (!paneHasSelection && i === 0) ? "0" : "-1"}">
                  ${roots.length > 1 && c.root ? `<span class="cmp-col-root repo-color-bg-${roots.indexOf(c.root) % 14}" title="${escapeHtml(getRepositoryName(c.root))}"></span>` : ""}
                  ${graph}
                  <span class="cmp-col-subject">${state.labelsLeftAligned ? refTags : ""}<span class="cmp-subject-text">${escapeHtml(c.subject)}</span>${state.labelsLeftAligned ? "" : refTags}</span>
                  ${state.showAuthorColumn ? `<span class="cmp-col-author${isMyCommit(c) ? " my-commit" : ""}">${escapeHtml(getAuthorPresentation(c))}</span>` : ""}
                  ${state.showHashColumn ? `<span class="cmp-col-hash">${escapeHtml(c.shortHash)}</span>` : ""}
                  ${state.showDateColumn ? `<span class="cmp-col-date">${escapeHtml(date)}</span>` : ""}
                </div>
              `;
            })
            .join("")}
        </div>
      `;
            })()
      }
    </div>
  `;
}

/** A pane row was selected: its details load into the pane's own detail area. */
/** @param root the row's repository with several repositories (undefined: the first row of the hash). */
function selectCompareCommit(paneId: ComparePaneId, hash: string, row?: HTMLElement, root?: string): void {
  const cmp = state.compare;
  if (!cmp) return;
  const commits = comparePaneCommits(paneId);
  const commit = (root !== undefined ? commits.find((candidate) => candidate.hash === hash && (candidate.root ?? "") === root) : undefined)
    ?? commits.find((candidate) => candidate.hash === hash);
  if (!commit) return;
  activateComparePane(paneId);
  cmp.panes[paneId].selectedHash = hash;
  cmp.panes[paneId].selectedRoot = commit.root ?? "";
  state.selectedCommit = commit;
  state.selectedFiles = [];
  state.selectedDetailFilePath = "";
  state.detailLoading = true;
  state.requestedCommitDetailHash = hash;
  state.requestedCommitDetailRoot = commit.root ?? null;
  state.requestedCommitDetailId = ++commitDetailRequestSequence;
  vscode.postMessage({ type: "fetch-commit-detail", hash, requestId: state.requestedCommitDetailId, ...inRepository(commit.root) });
  vscode.postMessage({ type: "fetch-branches-containing", hash, ...inRepository(commit.root) });
  // Each pane keeps its own selection.
  const body = document.querySelector<HTMLElement>(`.cmp-pane-body[data-pane-body="${paneId}"]`);
  const rows = Array.from(body?.querySelectorAll<HTMLElement>(".cmp-commit-row") ?? []);
  const selectedRow = rows.find((candidate) => candidate.dataset.hash === hash && (candidate.dataset.root ?? "") === (commit.root ?? ""));
  rows.forEach((candidate, index) => {
    const isSelected = candidate === selectedRow;
    candidate.classList.toggle("selected", isSelected);
    candidate.setAttribute("aria-selected", isSelected ? "true" : "false");
    candidate.tabIndex = isSelected || (!selectedRow && index === 0) ? 0 : -1;
  });
  const cherryPick = document.querySelector<HTMLButtonElement>(`[data-cmp-action="cherry-pick"][data-pane="${paneId}"]`);
  const existIn = paneId === "top" ? cmp.branch : cmp.otherBranch;
  if (cherryPick) cherryPick.disabled = existIn === cmp.currentBranch;
  (row ?? selectedRow)?.focus();
  renderCommitDetail();
}

function showCompareFilterPopup(paneId: ComparePaneId, kind: "user" | "date" | "paths", anchor: HTMLElement): void {
  const pane = state.compare?.panes[paneId];
  if (!pane) return;
  const apply = () => rerenderComparePane(paneId);
  const rect = anchor.getBoundingClientRect();
  anchor.setAttribute("aria-expanded", "true");
  if (kind === "user") {
    const setUsers = (values: string[]) => {
      pane.users = values;
      apply();
    };
    showContextMenu(rect.left, rect.bottom + 2, [
      {
        label: "Select…",
        action: async () => {
          const values = await selectFilterValues("Filter by User", pane.users, "me, Alice");
          if (values) setUsers(values);
        },
      },
      ...(state.currentUser ? [{ label: "me", checked: pane.users.length === 1 && pane.users[0] === "me" ? true : undefined, action: () => setUsers(["me"]) } as MenuItem] : []),
    ], { caption: "Filter by user" });
  } else if (kind === "date") {
    const since = (days: number) => {
      pane.dateFrom = Math.floor(Date.now() / 1000) - days * 86400;
      pane.dateTo = undefined;
      apply();
    };
    showContextMenu(rect.left, rect.bottom + 2, [
      {
        label: "Select…",
        action: async () => {
          const values = await showInputDialog({
            title: "Select Period",
            primaryLabel: "OK",
            fields: [{ key: "after", label: "After (YYYY-MM-DD)", value: pane.dateFrom !== undefined ? new Date(pane.dateFrom * 1000).toISOString().slice(0, 10) : "", placeholder: "2026-01-01" }],
          });
          const after = values?.after ? Date.parse(`${values.after}T00:00:00`) : NaN;
          if (!Number.isNaN(after)) {
            pane.dateFrom = Math.floor(after / 1000);
            pane.dateTo = undefined;
            apply();
          }
        },
      },
      { label: "Last 24 hours", action: () => since(1) },
      { label: "Last 7 days", action: () => since(7) },
    ], { caption: "Filter by date" });
  } else {
    const setPath = (value: string) => requestComparePanePath(paneId, value);
    showContextMenu(rect.left, rect.bottom + 2, [
      {
        label: "Select…",
        action: async () => {
          const values = await selectFilterValues("Filter by Paths", pane.path ? [pane.path] : [], "src/feature");
          if (values) setPath(values[0] ?? "");
        },
      },
    ], { caption: "Filter by paths" });
  }
}

/** The host re-runs `git log <range> -- <path>` for the pane. */
function requestComparePanePath(paneId: ComparePaneId, value: string): void {
  const pane = state.compare?.panes[paneId];
  if (!pane) return;
  // Compared with the last request, not the shown path: going back to the
  // shown path while another one loads is a new request.
  if (value === (pane.requestedPath ?? pane.path)) return;
  pane.requestedPath = value;
  vscode.postMessage({ type: "compare-pane-path-filter", pane: paneId, path: value, requestId: ++comparePathRequests[paneId] });
}

/** VcsLogGraphOptionsChooserGroup of a pane: Sort and the No Merges option. */
function showCompareGraphOptions(paneId: ComparePaneId, anchor: HTMLElement): void {
  const pane = state.compare?.panes[paneId];
  if (!pane) return;
  const rect = anchor.getBoundingClientRect();
  const set = (patch: Partial<ComparePaneState>) => {
    Object.assign(pane, patch);
    rerenderComparePane(paneId);
  };
  showContextMenu(rect.left, rect.bottom + 2, [
    { kind: "group", label: "Sort" },
    { label: "By Commit Date", description: "Sort commits topologically and by commit date", checked: !pane.topological, action: () => set({ topological: false }) },
    { label: "Topologically", description: "In case of merge, show incoming commits first, directly below merge commit", checked: pane.topological, action: () => set({ topological: true }) },
    { kind: "group", label: "Options" },
    { label: "No Merges", checked: pane.noMerges, action: () => set({ noMerges: !pane.noMerges }) },
  ], { caption: "Graph Options" });
}

/** VcsLogToolbarPopupActionGroup of a pane: the Log's view options, applied to both panes. */
function showCompareViewOptions(anchor: HTMLElement): void {
  const rect = anchor.getBoundingClientRect();
  const toggle = (label: string, checked: boolean, apply: () => void): MenuItem => ({
    label,
    checked,
    action: () => {
      apply();
      persistUiState();
      rerenderComparePane("top");
      rerenderComparePane("bottom");
    },
  });
  showContextMenu(rect.right, rect.bottom + 2, [
    { kind: "group", label: "Show" },
    toggle("Compact References View", state.compactRefs, () => (state.compactRefs = !state.compactRefs)),
    toggle("Tag Names", state.showTagNames, () => (state.showTagNames = !state.showTagNames)),
    toggle("Long Edges", state.showLongEdges, () => (state.showLongEdges = !state.showLongEdges)),
    toggle("Commit Timestamp", state.preferCommitDate, () => (state.preferCommitDate = !state.preferCommitDate)),
    toggle("References on the Left", state.labelsLeftAligned, () => (state.labelsLeftAligned = !state.labelsLeftAligned)),
    {
      kind: "submenu",
      label: "Columns",
      items: [
        toggle("Author", state.showAuthorColumn, () => (state.showAuthorColumn = !state.showAuthorColumn)),
        toggle("Hash", state.showHashColumn, () => (state.showHashColumn = !state.showHashColumn)),
        toggle("Date", state.showDateColumn, () => (state.showDateColumn = !state.showDateColumn)),
      ],
    },
    { kind: "separator" },
    { kind: "group", label: "Highlight" },
    toggle("My Commits", state.highlightMyCommits, () => (state.highlightMyCommits = !state.highlightMyCommits)),
  ], { caption: "View Options" });
}

/** GoToHashOrRefAction in a pane: a hash prefix or a reference of the pane's commits. */
async function compareGoTo(paneId: ComparePaneId): Promise<void> {
  const values = await showInputDialog({ title: "Go To Hash/Branch/Tag", primaryLabel: "OK", fields: [{ key: "target", label: "Enter hash or branch/tag name", placeholder: "Hash or reference" }] });
  const target = values?.target?.trim();
  if (!target) return;
  const commits = comparePaneCommits(paneId);
  const commit = commits.find((candidate) => candidate.hash.startsWith(target.toLowerCase()))
    ?? commits.find((candidate) => candidate.refs?.some((ref) => ref.name === target));
  if (!commit) {
    showError(`Commit or reference '${target}' not found`);
    return;
  }
  const pane = state.compare!.panes[paneId];
  // A filtered-out commit comes back with the filters cleared.
  if (!filterCompareCommits(commits, pane).some((candidate) => candidate.hash === commit.hash)) {
    Object.assign(pane, { text: "", users: [], dateFrom: undefined, dateTo: undefined, noMerges: false });
    rerenderComparePane(paneId);
  }
  const row = document.querySelector<HTMLElement>(`.cmp-commit-row[data-pane="${paneId}"][data-hash="${CSS.escape(commit.hash)}"][data-root="${CSS.escape(commit.root ?? "")}"]`);
  row?.scrollIntoView({ block: "center" });
  selectCompareCommit(paneId, commit.hash, row ?? undefined, commit.root ?? "");
}

// `scope` defaults to the whole document for full re-renders. When called from
// `rerenderComparePane` we pass just the replaced pane element so we don't
// double-bind listeners on the un-replaced pane's surviving DOM nodes — every
// keystroke would otherwise stack one more click handler per commit row.
function setupCompareHandlers(scope: ParentNode = document): void {
  const paneOf = (element: HTMLElement): ComparePaneId => (element.dataset.pane === "bottom" ? "bottom" : "top");
  /** Whether the row (repository and hash) is its pane's selection. */
  const isSelectedRow = (element: HTMLElement): boolean => {
    const pane = state.compare?.panes[paneOf(element)];
    return !!pane && pane.selectedHash === element.dataset.hash && pane.selectedRoot === (element.dataset.root ?? "");
  };
  // Click a commit row → select & populate the pane's detail panel.
  scope.querySelectorAll<HTMLElement>(".cmp-commit-row").forEach((el) => {
    el.addEventListener("click", () => {
      const hash = el.dataset.hash;
      if (hash) selectCompareCommit(paneOf(el), hash, el, el.dataset.root ?? "");
    });
    el.addEventListener("dblclick", () => {
      const hash = el.dataset.hash;
      if (hash) openCommitFirstDiff(hash, el.dataset.root ?? "");
    });
    el.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      const hash = el.dataset.hash;
      if (hash) {
        if (!isSelectedRow(el) || state.compare?.activePane !== paneOf(el)) el.click();
        showCompareCommitContextMenu(event as MouseEvent, hash, el.dataset.root ?? "");
      }
    });
    el.addEventListener("keydown", (event) => {
      const keyboardEvent = event as KeyboardEvent;
      const hash = el.dataset.hash;
      if (!hash) return;
      const selected = isSelectedRow(el);
      if (keyboardEvent.key === "Enter") {
        keyboardEvent.preventDefault();
        if (selected) openCommitFirstDiff(hash, el.dataset.root ?? "");
        else el.click();
      } else if (keyboardEvent.key === "ContextMenu" || (keyboardEvent.shiftKey && keyboardEvent.key === "F10")) {
        keyboardEvent.preventDefault();
        if (!selected) el.click();
        const rect = el.getBoundingClientRect();
        showCompareCommitContextMenuAt(rect.left, rect.bottom, hash, el.dataset.root ?? "");
      } else if (keyboardEvent.key === "ArrowDown" || keyboardEvent.key === "ArrowUp") {
        keyboardEvent.preventDefault();
        const rows = Array.from(el.closest(".cmp-pane")?.querySelectorAll<HTMLElement>(".cmp-commit-row") || []);
        const index = rows.indexOf(el);
        rows[Math.max(0, Math.min(rows.length - 1, index + (keyboardEvent.key === "ArrowDown" ? 1 : -1)))]?.click();
      }
    });
  });

  scope.querySelectorAll<HTMLElement>(".cmp-pane-body").forEach((body) => {
    body.addEventListener("keydown", (event) => {
      if (event.target !== body) return;
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Enter") return;
      const row = body.querySelector<HTMLElement>(".cmp-commit-row");
      if (!row) return;
      row.focus();
      if (event.key === "Enter") row.click();
      event.preventDefault();
    });
  });

  // Per-pane text/hash filter input — re-render just that pane on each keystroke.
  scope.querySelectorAll<HTMLInputElement>(".cmp-filter-input").forEach((input) => {
    input.addEventListener("input", () => {
      const pane = state.compare?.panes[paneOf(input)];
      if (!pane) return;
      pane.text = input.value;
      rerenderComparePane(paneOf(input));
    });
  });
  scope.querySelectorAll<HTMLElement>("[data-cmp-option]").forEach((button) => {
    button.addEventListener("click", () => {
      const pane = state.compare?.panes[paneOf(button)];
      if (!pane) return;
      if (button.dataset.cmpOption === "regex") pane.regex = !pane.regex;
      else pane.matchCase = !pane.matchCase;
      rerenderComparePane(paneOf(button));
    });
  });
  scope.querySelectorAll<HTMLElement>("[data-cmp-chip]").forEach((chip) => {
    const kind = chip.dataset.cmpChip as "user" | "date" | "paths";
    chip.addEventListener("click", (event) => {
      const pane = state.compare?.panes[paneOf(chip)];
      if (!pane) return;
      if ((event.target as HTMLElement).closest("[data-cmp-clear]")) {
        event.stopPropagation();
        if (kind === "user") pane.users = [];
        else if (kind === "date") Object.assign(pane, { dateFrom: undefined, dateTo: undefined });
        else {
          requestComparePanePath(paneOf(chip), "");
          return;
        }
        rerenderComparePane(paneOf(chip));
        return;
      }
      showCompareFilterPopup(paneOf(chip), kind, chip);
    });
    chip.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " " || event.key === "ArrowDown") {
        event.preventDefault();
        showCompareFilterPopup(paneOf(chip), kind, chip);
      }
    });
  });
  scope.querySelectorAll<HTMLButtonElement>("[data-cmp-action]").forEach((button) => {
    button.addEventListener("click", () => {
      const paneId = paneOf(button);
      const pane = state.compare?.panes[paneId];
      if (!pane || button.disabled) return;
      switch (button.dataset.cmpAction) {
        case "graph":
          showCompareGraphOptions(paneId, button);
          break;
        case "refresh":
          // Re-runs the same compare against the same branches.
          vscode.postMessage({ type: "compare-with-current", name: state.compare!.otherBranch });
          break;
        case "cherry-pick":
          if (pane.selectedHash) {
            vscode.postMessage({ type: "cherry-pick", hash: pane.selectedHash, ...(pane.selectedRoot ? { repositoryRoot: pane.selectedRoot } : {}) });
          }
          break;
        case "view":
          showCompareViewOptions(button);
          break;
        case "goto":
          void compareGoTo(paneId);
          break;
        case "more":
          showCompareOverflowMenu(paneId, button);
          break;
      }
    });
  });

  // The inactive pane's details come back to the shared state before they are used.
  scope.querySelectorAll<HTMLElement>(".cmp-detail-panel").forEach((panel) => {
    panel.addEventListener("mousedown", () => {
      const paneId = panel.dataset.cmpDetail === "bottom" ? "bottom" : "top";
      if (state.compare && state.compare.activePane !== paneId) activateComparePane(paneId);
    }, true);
    panel.addEventListener("focusin", () => {
      const paneId = panel.dataset.cmpDetail === "bottom" ? "bottom" : "top";
      if (state.compare && state.compare.activePane !== paneId) activateComparePane(paneId);
    }, true);
  });
  scope.querySelectorAll<HTMLElement>(".cmp-detail-resize").forEach((handle) => {
    const paneId = handle.dataset.cmpResize === "bottom" ? "bottom" : "top";
    const panel = document.querySelector<HTMLElement>(`.cmp-detail-panel[data-cmp-detail="${paneId}"]`);
    if (!panel) return;
    setupHorizontalResize(handle, panel, 200, 600, true, (width) => {
      state.compareDetailsWidth = width;
      // Both panes keep one width.
      document.querySelectorAll<HTMLElement>(".cmp-detail-panel").forEach((other) => {
        other.style.width = other.style.minWidth = other.style.maxWidth = `${width}px`;
      });
      persistUiState();
    });
  });

  const compareResize = scope.querySelector<HTMLElement>("#resize-compare-panes");
  if (compareResize) setupComparePaneResize(compareResize);
  layoutCompareStrips();
}

/** ActionToolbar overflow of a pane: the components that do not fit go into ">" (ij/c12-ij-compare.png). */
function layoutCompareStrips(): void {
  document.querySelectorAll<HTMLElement>(".cmp-pane").forEach((pane) => {
    const strip = pane.querySelector<HTMLElement>(".cmp-chip-strip");
    const more = pane.querySelector<HTMLElement>('[data-cmp-action="more"]');
    if (!strip || !more) return;
    const items = Array.from(strip.querySelectorAll<HTMLElement>("[data-cmp-overflow]"));
    items.forEach((item) => (item.hidden = false));
    more.hidden = true;
    if (strip.scrollWidth <= strip.clientWidth + 1) return;
    more.hidden = false;
    for (let i = items.length - 1; i >= 0 && strip.scrollWidth > strip.clientWidth + 1; i--) items[i].hidden = true;
  });
}

function showCompareOverflowMenu(paneId: ComparePaneId, anchor: HTMLElement): void {
  const pane = state.compare?.panes[paneId];
  if (!pane) return;
  const rect = anchor.getBoundingClientRect();
  const values = { user: pane.users.length ? displayableFilterText(pane.users) : "", date: compareDateText(pane), paths: pane.path || "All" };
  const labels = { user: "User", date: "Date", paths: "Paths" };
  const items: MenuItem[] = Array.from(anchor.closest(".cmp-pane")!.querySelectorAll<HTMLElement>("[data-cmp-overflow]"))
    .filter((item) => item.hidden)
    .map((item): MenuItem => {
      const kind = item.dataset.cmpOverflow as "user" | "date" | "paths" | "graph";
      if (kind === "graph") return { label: "Graph Options", icon: "intellisort", submenuArrow: true, action: () => showCompareGraphOptions(paneId, anchor) };
      return { label: values[kind] ? `${labels[kind]}: ${values[kind]}` : labels[kind], submenuArrow: true, action: () => showCompareFilterPopup(paneId, kind, anchor) };
    });
  showContextMenu(rect.left, rect.bottom + 2, items, { caption: "Show More" });
}

function setupComparePaneResize(handle: HTMLElement): void {
  const split = handle.closest<HTMLElement>(".cmp-split");
  if (!split) return;
  const applyPercent = (percent: number) => {
    state.compareSplitPercent = Math.max(25, Math.min(75, percent));
    const topPane = split.querySelector<HTMLElement>('.cmp-pane-row[data-pane-row="top"]');
    if (topPane) topPane.style.flex = `0 0 ${state.compareSplitPercent}%`;
    handle.setAttribute("aria-valuenow", String(Math.round(state.compareSplitPercent)));
  };
  let startY = 0;
  let startPercent = state.compareSplitPercent;
  const onMove = (event: MouseEvent) => {
    const height = Math.max(1, split.getBoundingClientRect().height);
    applyPercent(startPercent + ((event.clientY - startY) / height) * 100);
  };
  const onUp = () => {
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    persistUiState();
  };
  handle.addEventListener("mousedown", (event) => {
    startY = event.clientY;
    startPercent = state.compareSplitPercent;
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
    event.preventDefault();
  });
  handle.addEventListener("keydown", (event) => {
    let next: number | null = null;
    if (event.key === "ArrowUp") next = state.compareSplitPercent - 2;
    else if (event.key === "ArrowDown") next = state.compareSplitPercent + 2;
    else if (event.key === "Home") next = 25;
    else if (event.key === "End") next = 75;
    if (next === null) return;
    applyPercent(next);
    persistUiState();
    event.preventDefault();
  });
}

function rerenderComparePane(which: "top" | "bottom"): void {
  if (!state.compare) return;
  const cmp = state.compare;
  const paneEl = document.querySelector(`.cmp-pane[data-pane="${which}"]`);
  if (!paneEl) return;
  const html =
    which === "top"
      ? renderComparePane("top", cmp.branch, cmp.otherBranch)
      : renderComparePane("bottom", cmp.otherBranch, cmp.branch);
  // Replace just this pane and re-bind handlers; preserve the other pane's
  // input focus + caret state by leaving its DOM untouched.
  const tmp = document.createElement("div");
  tmp.innerHTML = html;
  const replacement = tmp.firstElementChild as HTMLElement | null;
  if (replacement) {
    paneEl.replaceWith(replacement);
    setupCompareHandlers(replacement);
    layoutCompareStrips();
    // Restore focus & caret to the just-edited input.
    const input = document.querySelector<HTMLInputElement>(
      `.cmp-filter-input[data-pane="${which}"]`,
    );
    if (input) {
      input.focus();
      const len = input.value.length;
      input.setSelectionRange(len, len);
    }
  }
}

// ── Conflict Files ──

function clearConflictPresentation(): void {
  state.conflictFiles = [];
  state.showingConflicts = false;
  // Restore the previously selected commit detail when one exists; otherwise
  // renderCommitDetail clears the stale Conflict Files / Accept controls and
  // collapses the now-empty detail panel.
  renderCommitDetail();
}

// ── New Helper Functions ──

function updateAuthorDropdown(): void {
  const select = document.getElementById("user-filter") as HTMLSelectElement;
  if (!select) return;
  const current = state.filter.author || "";
  select.innerHTML =
    `<option value="">All Users</option>` +
    state.authors
      .map(
        (a) =>
          `<option value="${escapeHtml(a)}" ${current === a ? "selected" : ""}>${escapeHtml(a)}</option>`,
      )
      .join("");
}

/** CommitDetailsPanel.ContainingBranchesPanel / CommitPresentationUtil.getBranchesLinkText. */
function renderBranchesContaining(): void {
  const el = document.getElementById("branches-containing");
  if (!el || !state.selectedCommit) return;
  const branches = state.branchesContaining[commitRowKey(state.selectedCommit)];
  if (!branches) {
    el.textContent = "In branches: loading…";
    return;
  }
  if (branches.length === 0) {
    el.textContent = "Not in any branch";
    return;
  }
  const head = `In ${branches.length} ${branches.length === 1 ? "branch" : "branches"}:`;
  if (state.branchesContainingExpanded) {
    el.innerHTML = `<div class="containing-line">${head} <a href="#" class="detail-link" data-toggle-branches>Hide</a></div>
      <div class="containing-list">${branches.map((branch) => escapeHtml(branch)).join("<br>")}</div>`;
  } else {
    el.innerHTML = `<div class="containing-line"><span class="containing-head">${head}&nbsp;</span><span class="containing-names">${escapeHtml(branches.join(", "))}</span><span class="containing-more" hidden>…&nbsp;<a href="#" class="detail-link" data-toggle-branches>Show all</a></span></div>`;
    const names = el.querySelector<HTMLElement>(".containing-names");
    const more = el.querySelector<HTMLElement>(".containing-more");
    // scrollWidth and clientWidth round a fractional text width differently.
    if (names && more && names.scrollWidth - names.clientWidth > 1) more.hidden = false;
  }
  el.querySelector("[data-toggle-branches]")?.addEventListener("click", (event) => {
    event.preventDefault();
    state.branchesContainingExpanded = !state.branchesContainingExpanded;
    renderBranchesContaining();
  });
}

function renderFlatFileList(files: FileChange[]): string {
  return files
    .map((file) => {
      const statusClass = `file-status-${file.status || "modified"}`;
      const fileName = file.path.split("/").pop() || file.path;
      const dirPath = file.path.substring(
        0,
        file.path.length - fileName.length,
      );
      const selectedClass = state.selectedDetailFilePath === file.path ? " selected" : "";
      return `
      <div class="file-node ${statusClass}${selectedClass}" data-path="${escapeHtml(file.path)}" tabindex="-1" role="treeitem" aria-selected="${selectedClass ? "true" : "false"}">
        <span class="file-icon">${getFileIcon(fileName)}</span>
        <span class="file-name">${escapeHtml(fileName)}</span>
        ${dirPath ? `<span class="file-dir-hint">${escapeHtml(dirPath)}</span>` : ""}
      </div>
    `;
    })
    .join("");
}

/** Show Only Affected Changes: the changes of files under the Paths filter (repository-relative). */
function affectedChanges(files: FileChange[], filterPaths: string[]): FileChange[] {
  const roots = filterPaths.map((filterPath) => filterPath.replace(/\/+$/, ""));
  const affected = (filePath?: string) =>
    !!filePath && roots.some((root) => !root || filePath === root || filePath.startsWith(`${root}/`));
  return files.filter((file) => affected(file.path) || affected(file.oldPath));
}

/** Files selected in the details changes tree besides the lead (state.selectedDetailFilePath). */
const detailFileSelection = new Set<string>();

/** The selected changes: the set while it holds the lead, else the lead alone. */
function selectedDetailPaths(): string[] {
  const lead = state.selectedDetailFilePath;
  if (!lead) return [];
  return detailFileSelection.has(lead) ? [...detailFileSelection] : [lead];
}

/**
 * Vcs.Log.ChangesBrowser.Popup: ChangesBrowserBase's Show Diff / Show Diff in
 * a New Tab, then Vcs.RepositoryChangesBrowserMenu (Show Changes to Parents
 * is added by the main Log). The actions take every selected file; the
 * single-file ones act on the clicked file. Extract / Drop Selected Changes
 * (GitSingleCommitEditingAction) need one commit and not all of its files.
 */
function showFileContextMenu(
  e: MouseEvent,
  hash: string,
  filePath: string,
  oldPath?: string,
  status?: FileChange["status"],
  selection: { paths: string[]; total: number; singleCommit: boolean } = { paths: [filePath], total: 0, singleCommit: false },
): void {
  removeContextMenu();
  const deleted = status === "deleted";
  const added = status === "added";
  const filePaths = selection.paths.length > 0 ? selection.paths : [filePath];
  const several = filePaths.length > 1;
  const items: MenuItem[] = [
    {
      label: "Show Diff",
      icon: "diff",
      kbd: "⌘D",
      action: () =>
        vscode.postMessage({
          type: "open-diff",
          hash,
          filePath,
          leftFilePath: oldPath || filePath,
          rightFilePath: filePath,
        }),
    },
    {
      label: "Show Diff in a New Tab",
      icon: "diff",
      action: () => vscode.postMessage({ type: "open-diff-in-new-tab", hash, filePath, leftFilePath: oldPath || filePath }),
    },
    {
      // ShowDiffAfterWithLocalAction
      label: "Compare with Local",
      disabled: deleted,
      action: () => vscode.postMessage({ type: "diff-with-local", hash, filePath }),
    },
    {
      // ShowDiffBeforeWithLocalAction
      label: "Compare Before with Local",
      disabled: added,
      action: () => vscode.postMessage({ type: "diff-before-with-local", hash, filePath: oldPath || filePath, localPath: filePath }),
    },
    {
      label: "Edit Source",
      icon: "edit",
      kbd: "⌘↓",
      disabled: deleted,
      action: () => vscode.postMessage({ type: "edit-source", filePath }),
    },
    {
      label: "Open Repository Version",
      disabled: deleted,
      action: () => vscode.postMessage({ type: "open-file-readonly", hash, filePath }),
    },
    { kind: "separator" },
    {
      label: "Revert Selected Changes",
      icon: "discard",
      action: () => vscode.postMessage({ type: "apply-selected-changes", hash, filePaths, reverse: true }),
    },
    {
      label: "Cherry-Pick Selected Changes",
      action: () => vscode.postMessage({ type: "apply-selected-changes", hash, filePaths, reverse: false }),
    },
  ];
  if (selection.singleCommit) {
    const commit = state.commits.find((candidate) => candidate.hash === hash) ?? state.selectedCommit;
    const allSelected = selection.total > 0 && filePaths.length >= selection.total;
    const problem = commit ? commitEditingProblem([commit]) : undefined;
    items.push(
      {
        // GitExtractSelectedChangesAction
        label: "Extract Selected Changes to Separate Commit…",
        disabled: !!problem || allSelected,
        description: problem ?? (allSelected ? "Unable to extract all changes from the commit" : undefined),
        action: () => vscode.postMessage({ type: "extract-selected-changes", hash, filePaths }),
      },
      {
        // GitDropSelectedChangesAction
        label: "Drop Selected Changes",
        disabled: !!problem || allSelected,
        description: problem ?? (allSelected ? "Unable to drop all changes from the commit" : undefined),
        action: () => vscode.postMessage({ type: "drop-selected-changes", hash, filePaths }),
      },
    );
  }
  items.push(
    {
      label: "Create Patch…",
      icon: "diff-single",
      action: () => vscode.postMessage({ type: "create-patch-dialog", hashes: [hash], filePaths }),
    },
    {
      // VcsBundle "Get from Revision": take the files' versions into the working tree.
      label: "Get from Revision",
      icon: "cloud-download",
      action: () =>
        vscode.postMessage({ type: "extract-changes-from-commit", hash, filePaths }),
    },
    {
      label: "History Up to Here",
      icon: "history",
      disabled: deleted || several,
      action: () => vscode.postMessage({ type: "show-file-history-up-to", hash, filePath }),
    },
  );
  // Vcs.Log.ShowChangesFromParents: BooleanPropertyToggleAction, shown wherever the Log UI has the
  // property (the main Log), whatever the selection; it only changes how merge commits are shown.
  if (!state.fileHistoryMode) {
    items.push({
      label: "Show Changes to Parents",
      checked: state.showChangesFromParents,
      action: () => {
        state.showChangesFromParents = !state.showChangesFromParents;
        persistUiState();
        renderCommitDetail();
      },
    });
  }
  showContextMenu(e.clientX, e.clientY, items, {
    caption: "File",
    branch: filePath,
  });
}

function setupFocusTracking(): void {
  const postFocus = (focused: boolean) => {
    vscode.postMessage({ type: "webview-focus", focused });
  };
  window.addEventListener("focus", () => postFocus(true));
  window.addEventListener("blur", () => postFocus(false));
  document.addEventListener("pointerdown", () => postFocus(true));
}

function formatRefLabel(ref: string): string {
  if (ref === "__working__") return "Local";
  return /^[a-f0-9]{8,64}$/i.test(ref) ? ref.substring(0, 8) : ref;
}

// ── Git Console ──

/** GitVcsConsoleWriter.showCommandLine: "HH:mm:ss.SSS: git …" */
function formatConsoleTime(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number, length = 2) => String(value).padStart(length, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

/** The Git tool window's contents: "Log", and "Console" once the console has output. */
/**
 * The Git tool window contents: the Log tabs and History tabs in the order
 * they opened, the Console, then Vcs.Log.ToolWindow.TabActions ("+").
 */
function renderToolWindowTabs(): string {
  const viewButtons = viewTabs.map((tab) => {
    const active = state.activeTab === "log" && tab.id === activeViewId;
    const title = tab.title ?? (tab.kind === "log" ? logTabTitle(viewFilter(tab)) : historyTabTitle(tab));
    const closable = tab.id !== "log";
    return `<button class="header-tab view-tab ${active ? "active" : ""}" data-view-tab="${escapeHtml(tab.id)}" role="tab" aria-selected="${active}" title="${escapeHtml(title)}"><span class="view-tab-title">${escapeHtml(title)}</span>${closable ? `<span class="codicon codicon-close tw-tab-close" data-view-tab-close="${escapeHtml(tab.id)}" title="Close Tab" role="button" aria-label="Close ${escapeHtml(title)}"></span>` : ""}</button>`;
  }).join("");
  return `
    <div class="toolwindow-header" role="tablist" aria-label="Git">
      <div class="toolwindow-tabs">
        ${viewButtons}
        ${state.worktreesTabOpen ? `<button class="header-tab worktrees-tab ${state.activeTab === "worktrees" ? "active" : ""}" id="tw-tab-worktrees" role="tab" aria-selected="${state.activeTab === "worktrees"}">Worktrees<span class="codicon codicon-close tw-tab-close" id="tw-tab-worktrees-close" title="Close Tab" role="button" aria-label="Close Worktrees"></span></button>` : ""}
        ${state.consoleTabOpen ? `<button class="header-tab console-tab ${state.activeTab === "console" ? "active" : ""}" id="tw-tab-console" role="tab" aria-selected="${state.activeTab === "console"}">Console<span class="codicon codicon-close tw-tab-close" id="tw-tab-console-close" title="Close Tab" role="button" aria-label="Close Console"></span></button>` : ""}
        <button class="icon-btn tw-tab-action" id="tw-new-log-tab" title="Open New Git Log Tab" aria-label="Open New Git Log Tab"><span class="codicon codicon-add"></span></button>
        <button class="icon-btn tw-tab-action" id="tw-tab-actions-dropdown" title="More" aria-label="More" aria-haspopup="menu"><span class="codicon codicon-chevron-down"></span></button>
      </div>
    </div>
  `;
}

function setupToolWindowTabs(): void {
  document.querySelectorAll<HTMLElement>("[data-view-tab]").forEach((button) => {
    button.addEventListener("click", (event) => {
      if ((event.target as HTMLElement).closest("[data-view-tab-close]")) return;
      const id = button.dataset.viewTab!;
      if (state.activeTab === "log" && id === activeViewId) return;
      activateView(id);
    });
    // Middle click closes a content tab.
    button.addEventListener("auxclick", (event) => {
      if (event.button === 1 && button.dataset.viewTab !== "log") closeView(button.dataset.viewTab!);
    });
  });
  document.querySelectorAll<HTMLElement>("[data-view-tab-close]").forEach((close) => {
    close.addEventListener("click", (event) => {
      event.stopPropagation();
      closeView(close.dataset.viewTabClose!);
    });
  });
  document.getElementById("tw-new-log-tab")?.addEventListener("click", () => openNewLogTab());
  // Vcs.Log.ToolWindow.TabActions.DropDown: Open New Git Log Editor Tab, Show History for <file>,
  // Show VCS Console Tab | Settings (Vcs.Log.ShowSettingsAction); the file comes from the extension.
  document.getElementById("tw-tab-actions-dropdown")?.addEventListener("click", (event) => {
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    tabActionsAnchor = { x: rect.left, y: rect.bottom + 2 };
    vscode.postMessage({ type: "fetch-log-tab-actions" });
  });
  document.getElementById("tw-tab-console")?.addEventListener("click", (event) => {
    if ((event.target as HTMLElement).closest("#tw-tab-console-close")) return;
    if (state.activeTab === "console") return;
    state.activeTab = "console";
    vscode.postMessage({ type: "fetch-console-log" });
    render();
  });
  document.getElementById("tw-tab-worktrees")?.addEventListener("click", (event) => {
    if ((event.target as HTMLElement).closest("#tw-tab-worktrees-close")) return;
    if (state.activeTab === "worktrees") return;
    state.activeTab = "worktrees";
    vscode.postMessage({ type: "fetch-worktrees" });
    render();
  });
  document.getElementById("tw-tab-worktrees-close")?.addEventListener("click", (event) => {
    event.stopPropagation();
    // workingTreesTabClosedByUser
    state.worktreesTabOpen = false;
    state.worktreesTabClosed = true;
    if (state.activeTab === "worktrees") state.activeTab = "log";
    render();
  });
  document.getElementById("tw-tab-console-close")?.addEventListener("click", (event) => {
    event.stopPropagation();
    state.consoleTabOpen = false;
    state.activeTab = "log";
    render();
  });
}

/**
 * VcsConsoleView: "HH:mm:ss.SSS: [root] git …" (system output), then the
 * command's output lines (stderr as error output), with the ConsoleView
 * toolbar on the left: Soft-Wrap, Scroll to the End, Clear All.
 */
function renderConsoleTab(): void {
  const container = document.getElementById("console-panel");
  if (!container || state.activeTab !== "console") return;
  const previous = document.getElementById("console-output");
  const keepScroll = previous && !state.consoleScrollToEnd ? previous.scrollTop : undefined;
  const lines = state.consoleEntries.map((entry) => `
          <div class="console-line console-system">${escapeHtml(`${formatConsoleTime(entry.timestamp)}: [${entry.root}] ${entry.command}`)}</div>${
            entry.lines.map((line) => `
          <div class="console-line ${line.error ? "console-stderr" : ""}">${escapeHtml(line.text)}</div>`).join("")}`).join("");

  container.innerHTML = `
      <div class="console-toolbar" role="toolbar" aria-orientation="vertical" aria-label="Console">
        <button class="icon-btn ${state.consoleSoftWrap ? "selected" : ""}" id="btn-console-wrap" title="Soft-Wrap" aria-pressed="${state.consoleSoftWrap}"><span class="codicon codicon-word-wrap"></span></button>
        <button class="icon-btn ${state.consoleScrollToEnd ? "selected" : ""}" id="btn-console-scroll-end" title="Scroll to the End" aria-pressed="${state.consoleScrollToEnd}"><span class="codicon codicon-fold-down"></span></button>
        <button class="icon-btn" id="btn-console-clear" title="Clear All"><span class="codicon codicon-trash"></span></button>
      </div>
      <div class="console-output ${state.consoleSoftWrap ? "soft-wrap" : ""}" id="console-output" role="log" aria-live="polite" tabindex="0">${lines}
      </div>
  `;

  document.getElementById("btn-console-wrap")?.addEventListener("click", () => {
    state.consoleSoftWrap = !state.consoleSoftWrap;
    persistUiState();
    renderConsoleTab();
  });
  document.getElementById("btn-console-scroll-end")?.addEventListener("click", () => {
    state.consoleScrollToEnd = !state.consoleScrollToEnd;
    persistUiState();
    renderConsoleTab();
  });
  document.getElementById("btn-console-clear")?.addEventListener("click", () => {
    state.consoleEntries = [];
    vscode.postMessage({ type: "clear-console-log" });
    renderConsoleTab();
  });

  const output = document.getElementById("console-output");
  if (!output) return;
  if (state.consoleScrollToEnd) output.scrollTop = output.scrollHeight;
  else if (keepScroll !== undefined) output.scrollTop = keepScroll;
}

// ── Feature 3: Column Resize ──

function setupColumnResize(): void {
  const header = document.querySelector(".commit-list-header");
  if (!header) return;

  const resizers = header.querySelectorAll(".col-resizer");
  resizers.forEach((resizer) => {
    let startX = 0;
    let startWidth = 0;
    const col = (resizer as HTMLElement).dataset.col!;

    const onMouseMove = (e: MouseEvent) => {
      const diff = e.clientX - startX;
      const newWidth = Math.max(40, startWidth + diff);
      (state.columnWidths as any)[col] = newWidth;
      applyColumnWidths();
    };

    const onMouseUp = () => {
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      persistUiState();
    };

    resizer.addEventListener("mousedown", (e: Event) => {
      const me = e as MouseEvent;
      startX = me.clientX;
      const colEl = (resizer as HTMLElement)
        .previousElementSibling as HTMLElement;
      startWidth = colEl?.offsetWidth || 120;
      document.addEventListener("mousemove", onMouseMove);
      document.addEventListener("mouseup", onMouseUp);
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
      me.preventDefault();
    });
  });
}

function applyColumnWidths(): void {
  document.querySelectorAll(".col-hash").forEach((el) => {
    (el as HTMLElement).style.width = `${state.columnWidths.hash}px`;
    (el as HTMLElement).style.minWidth = `${state.columnWidths.hash}px`;
  });
  document.querySelectorAll(".col-author").forEach((el) => {
    (el as HTMLElement).style.width = `${state.columnWidths.author}px`;
    (el as HTMLElement).style.minWidth = `${state.columnWidths.author}px`;
  });
  document.querySelectorAll(".col-date").forEach((el) => {
    (el as HTMLElement).style.width = `${state.columnWidths.date}px`;
    (el as HTMLElement).style.minWidth = `${state.columnWidths.date}px`;
  });
}

// ── Feature 10: Search Highlight ──

/**
 * Text filter match highlighting (VcsLogTextFilterWithMatches): follows the
 * Regex / Match Case toggles; ranges are found on the raw text before escaping.
 */
function highlightText(text: string, query: string): string {
  if (!query) return escapeHtml(text);
  let pattern: RegExp;
  try {
    const source = state.filter.textRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    pattern = new RegExp(source, state.filter.textCaseSensitive ? "g" : "gi");
  } catch {
    return escapeHtml(text);
  }
  let result = "";
  let offset = 0;
  for (const match of text.matchAll(pattern)) {
    if (!match[0]) continue;
    const index = match.index ?? 0;
    result += `${escapeHtml(text.slice(offset, index))}<mark class="search-highlight">${escapeHtml(match[0])}</mark>`;
    offset = index + match[0].length;
  }
  return result + escapeHtml(text.slice(offset));
}

// ── Feature 12: GPG Signature Icons ──

function renderSignatureBadge(commit: CommitInfo): string {
  if (!commit.signatureStatus || commit.signatureStatus === "none") return "";
  let icon = "";
  let cls = "";
  let title = "";
  switch (commit.signatureStatus) {
    case "good":
      icon = "codicon-verified-filled";
      cls = "sig-good";
      title =
        "Verified signature" +
        (commit.signatureKey ? ` (${commit.signatureKey})` : "");
      break;
    case "bad":
      icon = "codicon-unverified";
      cls = "sig-bad";
      title = "Bad signature";
      break;
    case "unknown":
      icon = "codicon-question";
      cls = "sig-unknown";
      title = "Unknown signature status";
      break;
  }
  return `<span class="sig-badge ${cls}" title="${escapeHtml(title)}"><span class="codicon ${icon}"></span></span>`;
}

// ── Reusable danger-confirm modal ──

interface DangerConfirmOptions {
  title: string;
  primaryLabel: string;
  message: string;
  hash?: string;
  ref?: string;
  /** Override the default secondary line. */
  secondary?: string;
  /**
   * "danger" (default) styles the primary button red and shows a "!" icon.
   * "info" reuses the dialog chrome for non-destructive confirms (e.g.
   * Reset Soft/Mixed/Keep) so the entire confirm flow stays in the webview
   * instead of falling back to VS Code's native warning modal.
   */
  severity?: "danger" | "info";
}

let closeDangerConfirm: (() => void) | undefined;

function showDangerConfirmDialog(
  opts: DangerConfirmOptions,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    removeContextMenu();
    closeDangerConfirm?.();

    const shortHash = opts.hash ? opts.hash.substring(0, 8) : "";
    const hashHtml = shortHash
      ? `<span class="hash">${escapeHtml(shortHash)}</span>`
      : "";
    const refHtml = opts.ref
      ? `<span class="quote">"${escapeHtml(opts.ref)}"</span>`
      : "";
    const severity = opts.severity ?? "danger";
    const isDanger = severity === "danger";
    const secondaryText =
      opts.secondary ??
      (isDanger
        ? "This action cannot be undone if the change has been pushed."
        : "");
    const iconHtml = isDanger ? `<div class="dialog-danger-icon">!</div>` : "";
    const primaryClass = isDanger
      ? "btn btn-primary modal-btn-primary danger"
      : "btn btn-primary modal-btn-primary";

    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.id = "danger-confirm-dialog";
    overlay.innerHTML = `
      <div class="modal-dialog danger-confirm-dialog">
        <div class="modal-header">
          <span>${escapeHtml(opts.title)}</span>
          <button class="icon-btn modal-close" id="btn-close-danger"><span class="codicon codicon-close"></span></button>
        </div>
        <div class="modal-body">
          <div class="dialog-row">
            ${iconHtml}
            <div class="dialog-danger-text">
              ${escapeHtml(opts.message)}${hashHtml}${refHtml}
              ${secondaryText ? `<span class="secondary">${escapeHtml(secondaryText)}</span>` : ""}
            </div>
          </div>
        </div>
        <div class="modal-footer">
          <button class="btn modal-btn-secondary" id="btn-cancel-danger">Cancel</button>
          <button class="${primaryClass}" id="btn-confirm-danger">${escapeHtml(opts.primaryLabel)}</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    let settled = false;
    const cleanup = (result: boolean) => {
      if (settled) return;
      settled = true;
      closeDangerConfirm = undefined;
      document.removeEventListener("keydown", onKey, true);
      overlay.remove();
      resolve(result);
    };

    closeDangerConfirm = () => cleanup(false);

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        cleanup(false);
      }
    };
    document.addEventListener("keydown", onKey, true);

    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) cleanup(false);
    });
    document
      .getElementById("btn-close-danger")
      ?.addEventListener("click", () => cleanup(false));
    document
      .getElementById("btn-cancel-danger")
      ?.addEventListener("click", () => cleanup(false));
    const confirmBtn = document.getElementById(
      "btn-confirm-danger",
    ) as HTMLButtonElement | null;
    confirmBtn?.addEventListener("click", () => cleanup(true));
    confirmBtn?.focus();
  });
}

// ── Interactive Rebase Dialog (GitInteractiveRebaseDialog) ──

/** IntelliJ GitSquashedCommitsMessage.trimAutosquashSubject */
function trimAutosquashSubject(message: string): string {
  const newline = message.indexOf("\n");
  return newline < 0 ? "" : message.slice(newline + 1).trim();
}

function isRebaseChainHead(entry: RebaseEntry): boolean {
  return entry.action === "pick" || entry.action === "reword" || entry.action === "edit";
}

/**
 * Index of the chain head each squash/fixup folds into, and whether the head
 * needs a message (reword, or at least one squash in its chain).
 */
function rebaseMessageTargets(
  entries: RebaseEntry[],
): Map<number, { defaultMessage: string; squashed: boolean }> {
  const targets = new Map<number, { defaultMessage: string; squashed: boolean }>();
  for (let i = 0; i < entries.length; i++) {
    const head = entries[i];
    if (!isRebaseChainHead(head)) continue;
    const folded: RebaseEntry[] = [];
    let j = i + 1;
    while (j < entries.length && !isRebaseChainHead(entries[j])) {
      if (entries[j].action === "squash" || entries[j].action === "fixup") folded.push(entries[j]);
      j++;
    }
    const squashed = folded.filter((entry) => entry.action === "squash");
    if (head.action !== "reword" && squashed.length === 0) continue;
    // Git's default for a squash chain: every squashed message, plain fixups
    // omitted; `fixup -C` (amend!) replaces everything collected before it.
    let messages = [head.message];
    for (const entry of folded) {
      if (entry.action === "squash") messages.push(entry.message);
      else if (entry.overrideMessage) messages = [trimAutosquashSubject(entry.message)];
    }
    targets.set(i, { defaultMessage: messages.join("\n\n"), squashed: squashed.length > 0 });
  }
  return targets;
}

/** First row of the unite group (squash/fixup chain) that row `index` belongs to. */
function rebaseChainRoot(entries: RebaseEntry[], index: number): number {
  let root = index;
  while (root > 0 && (entries[root].action === "squash" || entries[root].action === "fixup")) root--;
  return root;
}

/** IntelliJ GitRebaseCommitsTableView: icon column glyph for an entry. */
function rebaseEntryIcon(entry: RebaseEntry): string {
  switch (entry.action) {
    case "edit":
      return '<span class="codicon codicon-debug-pause"></span>';
    case "reword":
      return '<span class="codicon codicon-edit"></span>';
    case "drop":
      return '<span class="ir-node ir-node-dropped"></span>';
    case "squash":
    case "fixup":
      return '<span class="ir-node ir-node-child"></span>';
    default:
      return '<span class="ir-node"></span>';
  }
}

function renderRebaseEntriesHtml(selected: Set<number> = new Set(), editing = -1): string {
  return state.rebaseEntries
    .map((entry, index) => {
      const child = entry.action === "squash" || entry.action === "fixup";
      const subject = (entry.newMessage ?? entry.message ?? entry.subject).split("\n")[0] || entry.subject;
      const isSelected = selected.has(index);
      return `
        <div class="ir-row${isSelected ? " selected" : ""}${entry.action === "drop" ? " dropped" : ""}${child ? " child" : ""}" role="row" aria-selected="${isSelected}" data-index="${index}" title="${escapeHtml(`${entry.hash.substring(0, 8)} ${entry.action}`)}">
          <span class="ir-icon" role="gridcell">${rebaseEntryIcon(entry)}</span>
          ${editing === index
            ? `<span class="ir-subject ir-editing" role="gridcell"><textarea class="ij-input ir-reword" id="ir-reword-editor" rows="5" aria-label="Commit message">${escapeHtml(entry.newMessage ?? entry.message)}</textarea><span class="ij-hint">Press ${/Mac/i.test(navigator.platform) ? "⌘Enter" : "Ctrl+Enter"} to apply changes</span></span>`
            : `<span class="ir-subject" role="gridcell">${escapeHtml(subject)}</span>`}
        </div>`;
    })
    .join("");
}

/**
 * GitInteractiveRebaseDialog: commits in todo order with an icon and subject
 * column; a toolbar with Move Up/Down, Pick, Stop to Edit, Reword,
 * Squash (Fixup) and Drop; Reset; and the selected commit's details.
 */
function showInteractiveRebaseDialog(): void {
  const repository = inRepository(dialogRepositoryRoot);
  removeContextMenu();
  document.getElementById("rebase-dialog")?.remove();
  const original = state.rebaseEntries.map((entry) => ({ ...entry }));
  // GitInteractiveRebaseDialog opens without a selected commit.
  const selected = new Set<number>();
  let anchor = 0;
  let editing = -1;
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "rebase-dialog";
  overlay.innerHTML = `
    <div class="modal-dialog rebase-dialog ij-dialog" role="dialog" aria-modal="true" aria-labelledby="rebase-dialog-title">
      <div class="modal-header">
        <span id="rebase-dialog-title">Rebasing Commits</span>
        <button class="modal-close" id="btn-close-rebase" aria-label="Close">×</button>
      </div>
      <div class="modal-body ir-body">
        <div class="ir-table-panel">
          <div class="ir-toolbar" role="toolbar" aria-label="Rebase actions">
            <button class="icon-btn" id="ir-move-up" title="Move Up (Alt+Up)"><span class="codicon codicon-arrow-up"></span></button>
            <button class="icon-btn" id="ir-move-down" title="Move Down (Alt+Down)"><span class="codicon codicon-arrow-down"></span></button>
            <span class="ir-toolbar-separator"></span>
            <button class="icon-btn" id="ir-pick" title="Pick"><span class="codicon codicon-discard"></span></button>
            <button class="icon-btn" id="ir-edit" title="Stop to Edit"><span class="codicon codicon-debug-pause"></span></button>
            <span class="ir-toolbar-separator"></span>
            <button class="btn ir-button" id="ir-reword" title="Reword (F2)">Reword</button>
            <span class="ir-option-button"><button class="btn ir-button" id="ir-squash">Squash</button><button class="btn ir-button ir-option-arrow" id="ir-squash-more" aria-label="More unite actions" aria-haspopup="menu"><span class="codicon codicon-chevron-down"></span></button></span>
            <button class="btn ir-button" id="ir-drop" title="Drop (Delete)">Drop</button>
            <span class="ij-footer-spacer"></span>
            <button class="dialog-link ir-reset" id="btn-reset-rebase" type="button" hidden>Reset</button>
          </div>
          <div class="ir-table" id="rebase-entries" role="grid" tabindex="0" aria-label="Commits to rebase" aria-multiselectable="true"></div>
          <div class="ij-validation" id="rebase-validation" role="alert"></div>
        </div>
        <div class="ir-right">
          <div class="ir-changes">
            <div class="files-header" role="toolbar" aria-label="Changes toolbar">
              <button class="icon-btn" id="ir-show-diff" title="Show Diff (⌘D)" disabled><span class="codicon codicon-diff"></span></button>
              <span class="toolbar-separator"></span>
              <button class="icon-btn" id="ir-changes-options" title="View Options" aria-haspopup="menu"><span class="codicon codicon-eye"></span></button>
              <span class="files-toolbar-spacer"></span>
              <button class="icon-btn" id="ir-changes-expand" title="Expand All"><span class="codicon codicon-expand-all"></span></button>
              <button class="icon-btn" id="ir-changes-collapse" title="Collapse All"><span class="codicon codicon-collapse-all"></span></button>
            </div>
            <div class="file-tree ir-changes-tree" id="rebase-changes" role="tree" aria-label="Changes"></div>
          </div>
          <div class="ir-details" id="rebase-details"></div>
        </div>
      </div>
      <div class="modal-footer">
        <span class="ij-footer-spacer"></span>
        <button class="btn" id="btn-cancel-rebase">Cancel</button>
        <button class="btn btn-primary" id="btn-exec-rebase">Start Rebasing</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;

  const modified = () =>
    state.rebaseEntries.length !== original.length ||
    state.rebaseEntries.some((entry, index) =>
      entry.hash !== original[index].hash || entry.action !== original[index].action || entry.newMessage !== original[index].newMessage);

  const validate = (): string | null => {
    const first = state.rebaseEntries.find((entry) => entry.action !== "drop");
    if (first && (first.action === "squash" || first.action === "fixup")) {
      return `Cannot ${first.action} the first commit: there is no previous commit to fold it into.`;
    }
    for (const [index] of rebaseMessageTargets(state.rebaseEntries)) {
      const entry = state.rebaseEntries[index];
      if (entry.newMessage !== undefined && !entry.newMessage.trim()) {
        return `Commit message for ${entry.hash.substring(0, 8)} must not be empty.`;
      }
    }
    return null;
  };

  const sortedSelection = () => [...selected].sort((x, y) => x - y);
  const canUnite = () => {
    const indices = sortedSelection();
    return indices.length > 1 || (indices.length === 1 && indices[0] > 0);
  };
  const canReword = () => {
    const indices = sortedSelection();
    if (indices.length !== 1) return false;
    const entry = state.rebaseEntries[indices[0]];
    return entry.action !== "squash" && entry.action !== "fixup" && entry.action !== "drop";
  };

  // GitInteractiveRebaseDialog: the selected commit's changes (top right, "No differences"
  // without one) and its details (bottom right, "Commit details" without one).
  const loadedChanges = new Map<string, { commit: CommitInfo; files: FileChange[] }>();
  let changesFile = "";
  rebaseCommitChangesLoaded = (hash, commit, files) => {
    loadedChanges.set(hash, { commit, files });
    if (document.body.contains(overlay)) renderDetails();
  };
  const openRebaseDiff = (hash: string, filePath: string) => {
    const file = loadedChanges.get(hash)?.files.find((candidate) => candidate.path === filePath);
    vscode.postMessage({ type: "open-diff", hash, filePath, leftFilePath: file?.oldPath || filePath, rightFilePath: filePath, ...repository });
  };
  const renderDetails = () => {
    const details = byId<HTMLElement>("rebase-details");
    const changes = byId<HTMLElement>("rebase-changes");
    const showDiff = byId<HTMLButtonElement>("ir-show-diff");
    if (!details || !changes) return;
    const indices = sortedSelection();
    const entry = indices.length === 1 ? state.rebaseEntries[indices[0]] : undefined;
    const loaded = entry ? loadedChanges.get(entry.hash) : undefined;
    if (entry && !loaded) vscode.postMessage({ type: "fetch-rebase-commit-changes", hash: entry.hash, ...repository });
    if (showDiff) showDiff.disabled = !loaded || loaded.files.length === 0;
    changes.innerHTML = loaded && loaded.files.length > 0
      ? renderChangesTree(loaded.files, state.currentRepositoryName)
      : `<div class="ir-details-empty">${entry && !loaded ? "Loading…" : "No differences"}</div>`;
    changes.querySelectorAll<HTMLElement>(".file-node").forEach((node) => {
      node.classList.toggle("selected", node.dataset.path === changesFile);
      node.addEventListener("click", () => {
        changesFile = node.dataset.path ?? "";
        changes.querySelectorAll<HTMLElement>(".file-node").forEach((other) => other.classList.toggle("selected", other === node));
      });
      node.addEventListener("dblclick", () => entry && openRebaseDiff(entry.hash, node.dataset.path ?? ""));
    });
    if (entry && loaded) {
      const commit = loaded.commit;
      details.innerHTML = `
        <div class="ir-details-subject">${escapeHtml(entry.newMessage ?? entry.message)}</div>
        <div class="ir-details-info">${escapeHtml(commit.hash.substring(0, 8))} ${escapeHtml(commit.authorName)} &lt;${escapeHtml(commit.authorEmail)}&gt;<br>on ${escapeHtml(formatDetailDate(commit.authorTimestamp))} at ${escapeHtml(formatDetailTime(commit.authorTimestamp))}</div>`;
    } else {
      details.innerHTML = '<div class="ir-details-empty">Commit details</div>';
    }
  };
  // SimpleAsyncChangesBrowser toolbar: View Options (Group By ▸ Directory), Expand / Collapse All.
  byId("ir-changes-options")?.addEventListener("click", (event) => {
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    showContextMenu(rect.left, rect.bottom, [
      { kind: "group", label: "Group By" },
      {
        label: "Directory",
        checked: state.fileViewMode === "tree",
        action: () => {
          state.fileViewMode = state.fileViewMode === "tree" ? "flat" : "tree";
          persistUiState();
          renderDetails();
        },
      },
    ], { caption: "View Options" });
  });
  const setChangesExpanded = (expanded: boolean) => byId<HTMLElement>("rebase-changes")?.querySelectorAll<HTMLElement>(".tree-dir").forEach((dir) => {
    const children = dir.nextElementSibling;
    if (!children?.classList.contains("tree-children")) return;
    children.classList.toggle("hidden", !expanded);
    dir.querySelector(".tree-toggle")?.classList.toggle("codicon-chevron-right", !expanded);
    dir.querySelector(".tree-toggle")?.classList.toggle("codicon-chevron-down", expanded);
  });
  byId("ir-changes-expand")?.addEventListener("click", () => setChangesExpanded(true));
  byId("ir-changes-collapse")?.addEventListener("click", () => setChangesExpanded(false));
  byId("ir-show-diff")?.addEventListener("click", () => {
    const [index] = sortedSelection();
    const entry = state.rebaseEntries[index];
    const files = entry ? loadedChanges.get(entry.hash)?.files ?? [] : [];
    const target = files.find((file) => file.path === changesFile) ?? files[0];
    if (entry && target) openRebaseDiff(entry.hash, target.path);
  });

  const update = () => {
    const error = validate();
    const validation = byId<HTMLElement>("rebase-validation");
    if (validation) validation.textContent = error ?? "";
    const start = byId<HTMLButtonElement>("btn-exec-rebase");
    if (start) start.disabled = !!error || editing >= 0;
    const reset = byId<HTMLButtonElement>("btn-reset-rebase");
    if (reset) reset.hidden = !modified();
    const has = selected.size > 0;
    const setDisabled = (id: string, disabled: boolean) => {
      const button = byId<HTMLButtonElement>(id);
      if (button) button.disabled = disabled;
    };
    const indices = sortedSelection();
    setDisabled("ir-move-up", !has || indices[0] === 0);
    setDisabled("ir-move-down", !has || indices[indices.length - 1] === state.rebaseEntries.length - 1);
    setDisabled("ir-pick", !has);
    setDisabled("ir-edit", !has);
    setDisabled("ir-drop", !has);
    setDisabled("ir-reword", !canReword());
    setDisabled("ir-squash", !canUnite());
    setDisabled("ir-squash-more", !canUnite());
    renderDetails();
  };

  const rerender = () => {
    const table = byId<HTMLElement>("rebase-entries");
    if (!table) return;
    table.innerHTML = renderRebaseEntriesHtml(selected, editing);
    table.querySelectorAll<HTMLElement>(".ir-row").forEach((row) => {
      const index = Number(row.dataset.index);
      row.addEventListener("mousedown", (event) => {
        if ((event.target as HTMLElement).closest("textarea")) return;
        if (event.shiftKey) {
          selected.clear();
          for (let i = Math.min(anchor, index); i <= Math.max(anchor, index); i++) selected.add(i);
        } else if (event.metaKey || event.ctrlKey) {
          if (selected.has(index)) selected.delete(index);
          else selected.add(index);
          anchor = index;
        } else {
          selected.clear();
          selected.add(index);
          anchor = index;
        }
        rerender();
        byId<HTMLElement>("rebase-entries")?.focus();
      });
      row.addEventListener("dblclick", () => {
        if (canReword()) startReword(index);
      });
    });
    const textarea = byId<HTMLTextAreaElement>("ir-reword-editor");
    if (textarea) {
      textarea.focus();
      textarea.setSelectionRange(0, textarea.value.split("\n")[0].length);
      textarea.addEventListener("keydown", (event) => {
        event.stopPropagation();
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          applyReword(textarea.value);
        } else if (event.key === "Escape") {
          event.preventDefault();
          editing = -1;
          rerender();
          byId<HTMLElement>("rebase-entries")?.focus();
        }
      });
    }
    update();
  };

  // GitRebaseTodoModel.reword / pick
  const startReword = (index: number) => {
    selected.clear();
    selected.add(index);
    anchor = index;
    editing = index;
    rerender();
  };
  const applyReword = (message: string) => {
    const entry = state.rebaseEntries[editing];
    const root = editing;
    editing = -1;
    if (entry) {
      const hasChildren = state.rebaseEntries[root + 1] && ["squash", "fixup"].includes(state.rebaseEntries[root + 1].action);
      if (message === entry.message && !hasChildren) {
        if (entry.action === "reword") entry.action = "pick";
        delete entry.newMessage;
      } else {
        entry.newMessage = message;
        if (!hasChildren && entry.action === "pick") entry.action = "reword";
      }
    }
    rerender();
    byId<HTMLElement>("rebase-entries")?.focus();
  };
  const setAction = (action: RebaseEntry["action"]) => {
    for (const index of sortedSelection()) {
      const entry = state.rebaseEntries[index];
      entry.action = action;
      if (action !== "reword") delete entry.newMessage;
    }
    rerender();
  };
  // GitRebaseTodoModel.unite: the selection (or the row and the one above)
  // joins the first row's group; Squash then rewords the united message.
  const unite = (kind: "squash" | "fixup") => {
    if (!canUnite()) return;
    const indices = sortedSelection();
    const unitedIndices = indices.length === 1 ? [indices[0] - 1, indices[0]] : indices;
    const rootIndex = rebaseChainRoot(state.rebaseEntries, unitedIndices[0]);
    const root = state.rebaseEntries[rootIndex];
    const children = unitedIndices.filter((index) => index !== rootIndex).map((index) => state.rebaseEntries[index]);
    state.rebaseEntries = state.rebaseEntries.filter((entry) => !children.includes(entry));
    let insertAt = state.rebaseEntries.indexOf(root) + 1;
    while (insertAt < state.rebaseEntries.length && ["squash", "fixup"].includes(state.rebaseEntries[insertAt].action)) insertAt++;
    for (const child of children) {
      child.action = kind;
      delete child.newMessage;
    }
    state.rebaseEntries.splice(insertAt, 0, ...children);
    if (root.action === "drop" || root.action === "reword") root.action = root.action === "reword" ? "pick" : root.action;
    const newRootIndex = state.rebaseEntries.indexOf(root);
    if (kind === "squash") {
      // GitSquashedCommitsMessage.prettySquash of the group's messages.
      const group = [root];
      for (let i = newRootIndex + 1; i < state.rebaseEntries.length && ["squash", "fixup"].includes(state.rebaseEntries[i].action); i++) {
        if (state.rebaseEntries[i].action === "squash") group.push(state.rebaseEntries[i]);
      }
      root.newMessage = group.map((entry, i) => (i === 0 ? entry.newMessage ?? entry.message : entry.message)).join("\n\n");
      startReword(newRootIndex);
    } else {
      selected.clear();
      selected.add(newRootIndex);
      anchor = newRootIndex;
      rerender();
    }
  };
  const move = (delta: -1 | 1) => {
    const indices = sortedSelection();
    if (indices.length === 0) return;
    if (delta < 0 && indices[0] === 0) return;
    if (delta > 0 && indices[indices.length - 1] === state.rebaseEntries.length - 1) return;
    const moving = indices.map((index) => state.rebaseEntries[index]);
    const rest = state.rebaseEntries.filter((entry) => !moving.includes(entry));
    const insertAt = Math.max(0, Math.min(rest.length, indices[0] + delta));
    rest.splice(insertAt, 0, ...moving);
    state.rebaseEntries = rest;
    selected.clear();
    moving.forEach((entry) => selected.add(state.rebaseEntries.indexOf(entry)));
    anchor = state.rebaseEntries.indexOf(moving[0]);
    rerender();
  };

  const close = () => overlay.remove();
  const cancel = () => {
    if (!modified()) {
      close();
      return;
    }
    // GitInteractiveRebaseDialog.doCancelAction
    const confirmDialog = openIjDialog({
      id: "rebase-discard-dialog",
      title: "Cancel Rebase",
      width: 380,
      okLabel: "Discard",
      body: '<div class="ij-form-value">Discard changes and cancel rebase?</div>',
      onOk: () => {
        state.rebaseEntries = original.map((entry) => ({ ...entry }));
        close();
      },
    });
    const keep = confirmDialog.overlay.querySelector<HTMLButtonElement>(".modal-footer [data-ij-close]");
    if (keep) keep.textContent = "Continue Rebasing";
  };

  byId("ir-move-up")?.addEventListener("click", () => move(-1));
  byId("ir-move-down")?.addEventListener("click", () => move(1));
  byId("ir-pick")?.addEventListener("click", () => setAction("pick"));
  byId("ir-edit")?.addEventListener("click", () => setAction("edit"));
  byId("ir-drop")?.addEventListener("click", () => setAction("drop"));
  byId("ir-reword")?.addEventListener("click", () => {
    const [index] = sortedSelection();
    if (canReword()) startReword(index);
  });
  byId("ir-squash")?.addEventListener("click", () => unite("squash"));
  byId("ir-squash-more")?.addEventListener("click", (event) => {
    event.stopPropagation();
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    showContextMenu(rect.left, rect.bottom, [
      { label: "Squash", action: () => unite("squash") },
      { label: "Fixup", action: () => unite("fixup") },
    ]);
  });
  byId("btn-reset-rebase")?.addEventListener("click", () => {
    state.rebaseEntries = original.map((entry) => ({ ...entry }));
    editing = -1;
    rerender();
  });
  byId("rebase-entries")?.addEventListener("keydown", (event) => {
    const keyboard = event as KeyboardEvent;
    if ((keyboard.target as HTMLElement).closest("textarea")) return;
    const indices = sortedSelection();
    if ((keyboard.key === "ArrowUp" || keyboard.key === "ArrowDown") && (keyboard.altKey || keyboard.metaKey || keyboard.ctrlKey)) {
      keyboard.preventDefault();
      move(keyboard.key === "ArrowUp" ? -1 : 1);
    } else if (keyboard.key === "ArrowUp" || keyboard.key === "ArrowDown") {
      keyboard.preventDefault();
      const current = keyboard.key === "ArrowUp" ? indices[0] ?? 0 : indices[indices.length - 1] ?? -1;
      const next = Math.max(0, Math.min(state.rebaseEntries.length - 1, current + (keyboard.key === "ArrowUp" ? -1 : 1)));
      if (!keyboard.shiftKey) selected.clear();
      selected.add(next);
      if (!keyboard.shiftKey) anchor = next;
      rerender();
    } else if (keyboard.key === "Delete" || keyboard.key === "Backspace") {
      keyboard.preventDefault();
      setAction("drop");
    } else if (keyboard.key === "F2" || keyboard.key === "Enter") {
      keyboard.preventDefault();
      if (canReword()) startReword(indices[0]);
    }
  });
  overlay.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && editing < 0 && !document.getElementById("rebase-discard-dialog")) cancel();
  });
  byId("btn-exec-rebase")?.addEventListener("click", () => {
    if (validate() || editing >= 0) return;
    const targets = rebaseMessageTargets(state.rebaseEntries);
    vscode.postMessage({
      type: "execute-interactive-rebase",
      onto: state.rebaseOnto || null,
      ...(state.rebaseUpdateRefs ? { updateRefs: true } : {}),
      entries: state.rebaseEntries.map((entry, index) => ({
        action: entry.action,
        hash: entry.hash,
        message: targets.has(index) ? entry.newMessage ?? targets.get(index)!.defaultMessage : undefined,
        ...(entry.action === "fixup" && entry.overrideMessage ? { overrideMessage: true } : {}),
      })),
      ...repository,
    });
    close();
  });
  byId("btn-cancel-rebase")?.addEventListener("click", cancel);
  byId("btn-close-rebase")?.addEventListener("click", cancel);
  rerender();
  ijFocus(byId<HTMLElement>("rebase-entries"));
}

// ── Push Dialog (VcsPushDialog + GitPushTargetPanel + GitPushOptionsPanel) ──

let pushTagsMode: "--tags" | "--follow-tags" | null = null;
let pushRunHooks = true;

function showPushDialog(): void {
  if (!state.pushPreview) return;
  // The repository pushed (several roots): the dialog's messages name it.
  const pushRoot = dialogRepositoryRoot;
  removeContextMenu();
  document.getElementById("push-dialog")?.remove();
  const { branch, upstream, commits, upToHash } = state.pushPreview;
  const protectedPatterns = state.pushPreview.protectedBranches ?? ["master", "main"];
  let remote = state.pushPreview.remote;
  let target = state.pushPreview.remoteBranch || branch;
  const branchInfo = state.branches.find((b) => b.name === branch && !b.remote);
  const remoteNames = [...new Set([
    remote,
    ...state.remotes.map((entry) => entry.name),
    ...state.branches.map((entry) => entry.remote).filter((name): name is string => !!name),
  ])];
  const remoteBranchNames = (name: string) =>
    state.branches.filter((entry) => entry.remote === name).map((entry) => entry.name.slice(name.length + 1));
  const isProtected = (name: string) =>
    protectedPatterns.some((pattern) => {
      try {
        return new RegExp(`^(?:${pattern})$`).test(name);
      } catch {
        return false;
      }
    });
  // GitPushTargetPanel: "Set upstream" exists only while the target differs
  // from an existing tracking branch; a new branch without one is tracked.
  let setUpstream = !branchInfo?.upstream && !upToHash;
  const repository = state.currentRepositoryName;
  const noRemote = state.pushPreview.noRemote === true;
  // GitPushTargetPanel: push.dialog.target.panel.empty.repository; GitPushSupport.canBePushed is false.
  const emptyRepository = state.pushPreview.emptyRepository === true;
  const detached = state.pushPreview.detached === true;
  const cannotPush = noRemote || emptyRepository;

  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "push-dialog";
  overlay.innerHTML = `
    <div class="modal-dialog push-dialog ij-dialog" role="dialog" aria-modal="true" aria-labelledby="push-dialog-title">
      <div class="modal-header">
        <span id="push-dialog-title">${repository ? `Push Commits to ${escapeHtml(repository)}` : "Push Commits"}</span>
        <button class="modal-close" id="btn-close-push" aria-label="Close">×</button>
      </div>
      <div class="modal-body">
        <div class="push-body">
        <div class="push-log" role="tree" aria-label="Commits to push">
          <div class="push-branch-row" role="treeitem" aria-expanded="true" id="push-branch-row" data-push-repo="0"></div>
          <div class="push-commits" role="group">
            ${cannotPush
              ? ""
              : commits.length === 0
              ? '<div class="push-commit-row push-empty">No commits to push</div>'
              : commits
                  .map((commit) => `<div class="push-commit-row" role="treeitem" tabindex="-1" data-push-commit="${escapeHtml(commit.hash)}" title="${escapeHtml(`${commit.shortHash}  ${commit.authorDate.slice(0, 10)}  by ${commit.authorName}\n\n${commit.subject}`)}">${escapeHtml(commit.subject)}</div>`)
                  .join("")}
          </div>
        </div>
        ${PUSH_CHANGES_COLUMN}
        </div>
      </div>
      <div class="modal-footer push-footer">
        <div class="push-options">
          <label class="dialog-checkbox"><input type="checkbox" id="push-tags" ${pushTagsMode ? "checked" : ""}> Push tags:</label>
          <select class="ij-input ij-select push-tags-mode" id="push-tags-mode" ${pushTagsMode ? "" : "disabled"}>
            <option value="--tags" ${pushTagsMode !== "--follow-tags" ? "selected" : ""}>All</option>
            <option value="--follow-tags" ${pushTagsMode === "--follow-tags" ? "selected" : ""}>Current Branch</option>
          </select>
          ${state.pushPreview.prePushHook ? `<label class="dialog-checkbox"><input type="checkbox" id="push-run-hooks" ${pushRunHooks ? "checked" : ""}> Run Git hooks</label>` : ""}
        </div>
        <span class="ij-footer-spacer"></span>
        <button class="btn" id="btn-cancel-push">Cancel</button>
        <div class="push-split-button">
          <button class="btn btn-primary push-main-button" id="btn-exec-push"${cannotPush ? " disabled" : ""}>Push</button>
          <button class="btn btn-primary push-more-button" aria-haspopup="menu" aria-label="More push actions" id="btn-push-more"${cannotPush ? " disabled" : ""}><span class="codicon codicon-chevron-down"></span></button>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  const row = document.getElementById("push-branch-row") as HTMLElement;
  const close = () => overlay.remove();

  const renderTarget = (editing = false) => {
    if (emptyRepository) {
      row.innerHTML = `
        <span class="push-source">${escapeHtml(branch)}</span>
        <span class="push-arrow">→</span>
        <span class="push-error">Empty repository</span>`;
      return;
    }
    if (noRemote) {
      // push.dialog.target.panel.define.remote
      row.innerHTML = `
        <span class="push-source">${escapeHtml(branch)}</span>
        <span class="push-arrow">→</span>
        <button type="button" class="push-remote-link" id="push-define-remote">Define remote</button>`;
      row.querySelector("#push-define-remote")?.addEventListener("click", () => showDefineRemoteDialog(branch, upToHash, undefined, pushRoot));
      return;
    }
    const exists = remoteBranchNames(remote).includes(target);
    const upstreamTarget = branchInfo?.upstream ? `${remote}/${target}` !== branchInfo.upstream : false;
    const showUpstreamBox = !!branchInfo?.upstream && upstreamTarget && !upToHash;
    if (!showUpstreamBox && branchInfo?.upstream) setUpstream = false;
    const label = !exists && setUpstream && branchInfo?.upstream ? "New & Upstream" : !exists ? "New" : setUpstream && branchInfo?.upstream ? "Upstream" : "";
    row.innerHTML = `
      <span class="push-source">${escapeHtml(branch)}${upToHash && !detached ? ` <span class="push-muted">(${escapeHtml(upToHash.substring(0, 8))})</span>` : ""}</span>
      <span class="push-arrow">→</span>
      <button type="button" class="push-remote-link" id="push-remote-link" title="Select remote">${escapeHtml(remote)}</button>
      <span class="push-sep">:</span>
      ${editing
        ? `<input class="ij-input push-target-input" id="push-target-input" value="${escapeHtml(target)}" list="push-target-branches" autocomplete="off" spellcheck="false">
           <datalist id="push-target-branches">${remoteBranchNames(remote).map((name) => `<option value="${escapeHtml(name)}"></option>`).join("")}</datalist>
           ${showUpstreamBox ? `<label class="dialog-checkbox push-upstream-box"><input type="checkbox" id="push-set-upstream" ${setUpstream ? "checked" : ""}> Set upstream</label>` : ""}`
        : `<span class="push-target" id="push-target" tabindex="0" role="button" title="Edit target branch">${escapeHtml(target)}</span>`}
      ${label ? `<span class="push-new-badge">${label}</span>` : ""}`;
    row.querySelector("#push-remote-link")?.addEventListener("click", (event) => {
      event.stopPropagation();
      if (remoteNames.length < 2) return;
      const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
      showContextMenu(rect.left, rect.bottom, remoteNames.map((name): MenuItem => ({
        label: name,
        action: () => {
          remote = name;
          renderTarget();
          updateForce();
        },
      })));
    });
    const startEdit = () => {
      renderTarget(true);
      const input = row.querySelector<HTMLInputElement>("#push-target-input")!;
      input.focus();
      input.select();
      const commit = () => {
        const value = input.value.trim();
        if (value) target = value;
        updateForce();
      };
      input.addEventListener("input", () => {
        commit();
      });
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          commit();
          renderTarget();
        }
      });
      input.addEventListener("blur", (event) => {
        if ((event.relatedTarget as HTMLElement | null)?.closest(".push-upstream-box")) return;
        commit();
        setTimeout(() => {
          if (!row.contains(document.activeElement)) renderTarget();
        }, 0);
      });
      row.querySelector<HTMLInputElement>("#push-set-upstream")?.addEventListener("change", (event) => {
        setUpstream = (event.target as HTMLInputElement).checked;
      });
    };
    row.querySelector("#push-target")?.addEventListener("click", startEdit);
    row.querySelector("#push-target")?.addEventListener("keydown", (event) => {
      if ((event as KeyboardEvent).key === "Enter" || (event as KeyboardEvent).key === "F2") {
        event.preventDefault();
        startEdit();
      }
    });
  };

  const moreButton = document.getElementById("btn-push-more") as HTMLButtonElement;
  const forceProhibited = () => isProtected(target);
  const updateForce = () => {
    moreButton.title = forceProhibited() ? `Force push to ${remote}/${target} is prohibited` : "";
  };

  const execute = async (force: boolean) => {
    if (cannotPush) return;
    if (force) {
      if (forceProhibited()) return;
      const confirmed = await showDangerConfirmDialog({
        title: "Force Push",
        primaryLabel: "Force Push",
        message: "You're going to force push to",
        ref: `${remote}/${target}`,
        secondary: "It may overwrite commits at the remote. Are you sure you want to proceed?",
      });
      if (!confirmed) return;
    }
    const tagsBox = document.getElementById("push-tags") as HTMLInputElement | null;
    const tagsSelect = document.getElementById("push-tags-mode") as HTMLSelectElement | null;
    pushTagsMode = tagsBox?.checked ? ((tagsSelect?.value ?? "--tags") as "--tags" | "--follow-tags") : null;
    pushRunHooks = (document.getElementById("push-run-hooks") as HTMLInputElement | null)?.checked ?? pushRunHooks;
    vscode.postMessage({
      type: "execute-push",
      remote,
      branch,
      force,
      setUpstream,
      upstream,
      upToHash,
      targetBranch: target,
      tags: pushTagsMode ?? undefined,
      noVerify: !pushRunHooks,
      ...inRepository(pushRoot),
    });
    close();
  };

  document.getElementById("push-tags")?.addEventListener("change", (event) => {
    const select = document.getElementById("push-tags-mode") as HTMLSelectElement | null;
    if (select) select.disabled = !(event.target as HTMLInputElement).checked;
  });
  document.getElementById("btn-exec-push")?.addEventListener("click", () => void execute(false));
  moreButton.addEventListener("click", (event) => {
    event.stopPropagation();
    const rect = moreButton.getBoundingClientRect();
    showContextMenu(rect.left, rect.bottom, [
      { label: "Push", action: () => void execute(false) },
      {
        label: "Force Push",
        disabled: forceProhibited(),
        action: () => void execute(true),
      },
    ]);
  });
  document.getElementById("btn-cancel-push")?.addEventListener("click", close);
  document.getElementById("btn-close-push")?.addEventListener("click", close);
  overlay.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !(event.target as HTMLElement).closest("#push-branch-row")) close();
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void execute(false);
    }
  });
  renderTarget();
  updateForce();
  if (!cannotPush) {
    setupPushChangesPane(overlay, () => [{ name: repository || "", commits, root: pushRoot }]);
  }
  ijFocus(document.getElementById(emptyRepository ? "btn-cancel-push" : noRemote ? "push-define-remote" : "btn-exec-push"));
}

/**
 * PushLog's changes side: PushLogChangesBrowser (Show Diff | View Options, Edit Source | Show
 * Details, Expand/Collapse All) above the changes, the commit details below (DETAILS_SPLITTER).
 */
const PUSH_CHANGES_COLUMN = `
          <div class="push-changes-column">
            <div class="files-header push-changes-toolbar" role="toolbar" aria-label="Changes toolbar">
              <button class="icon-btn" data-push-tool="diff" title="Show Diff (${IS_MAC ? "⌘D" : "Ctrl+D"})"><span class="codicon codicon-diff"></span></button>
              <span class="toolbar-separator"></span>
              <button class="icon-btn" data-push-tool="options" title="View Options" aria-haspopup="menu"><span class="codicon codicon-eye"></span></button>
              <button class="icon-btn" data-push-tool="edit" title="Edit Source (${IS_MAC ? "⌘↓" : "F4"})"><span class="codicon codicon-edit"></span></button>
              <span class="toolbar-separator"></span>
              <button class="icon-btn" data-push-tool="details" title="Show Details" disabled><span class="codicon codicon-layout-panel"></span></button>
              <span class="files-toolbar-spacer"></span>
              <button class="icon-btn" data-push-tool="expand" title="Expand All"><span class="codicon codicon-expand-all"></span></button>
              <button class="icon-btn" data-push-tool="collapse" title="Collapse All"><span class="codicon codicon-collapse-all"></span></button>
            </div>
            <div class="push-changes" id="push-changes" role="tree" aria-label="Changes"></div>
            <div class="push-details" hidden></div>
          </div>`;

let pushChangesRequest: { id: number; resolve: (changes: { hash: string; files: FileChange[] }[]) => void } | undefined;
let pushChangesSequence = 0;

/** The changes of the outgoing commits (fetch-commits-changes; ids below 0 are the Push dialog's). */
/** @param roots the repository of each commit, with several roots. */
function loadPushChanges(hashes: string[], roots?: string[]): Promise<{ hash: string; files: FileChange[] }[]> {
  if (hashes.length === 0) return Promise.resolve([]);
  return new Promise((resolve) => {
    pushChangesRequest = { id: -(++pushChangesSequence), resolve };
    vscode.postMessage({ type: "fetch-commits-changes", hashes, requestId: pushChangesRequest.id, ...(roots ? { roots } : {}) });
  });
}

/**
 * VcsPushDialog's right side (PushLog changesBrowser): the files the selected commits change; a
 * repository (branch) node, or no selection, shows every outgoing commit of it. Double click opens
 * the diff of the file.
 */
/** `root` of a group: its repository with several roots (the pane's messages name it). */
function setupPushChangesPane(overlay: HTMLElement, groups: () => Array<{ name: string; commits: CommitInfo[]; root?: string }>): void {
  const pane = overlay.querySelector<HTMLElement>(".push-changes");
  const log = overlay.querySelector<HTMLElement>(".push-log");
  if (!pane || !log) return;
  const files = new Map<string, FileChange[]>();
  // PushController.selectIfNothingSelected: the first repository node starts selected.
  let selection: { repo?: number; commit?: string } = { repo: 0 };
  let selectedFile: string | undefined;
  let loaded = false;
  const details = overlay.querySelector<HTMLElement>(".push-details");
  const tool = (name: string) => overlay.querySelector<HTMLButtonElement>(`[data-push-tool="${name}"]`);
  const merged = (commits: CommitInfo[]): FileChange[] => {
    // Oldest first: the newest change of a path wins.
    const byPath = new Map<string, FileChange>();
    for (const commit of [...commits].reverse()) {
      for (const file of files.get(commit.hash) ?? []) {
        if (file.oldPath) byPath.delete(file.oldPath);
        byPath.set(file.path, file);
      }
    }
    return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  };
  const shown = () => {
    const all = groups();
    if (selection.commit) {
      const group = all.find((candidate) => candidate.commits.some((commit) => commit.hash === selection.commit));
      const commit = group?.commits.find((candidate) => candidate.hash === selection.commit);
      return group && commit ? [{ name: group.name, commits: [commit], root: group.root }] : [];
    }
    return selection.repo !== undefined && all[selection.repo] ? [all[selection.repo]] : all;
  };
  const render = () => {
    log.querySelectorAll<HTMLElement>("[data-push-commit], [data-push-repo]").forEach((row) => {
      row.classList.toggle("selected", row.dataset.pushCommit
        ? row.dataset.pushCommit === selection.commit
        : !selection.commit && Number(row.dataset.pushRepo) === (selection.repo ?? -1));
    });
    if (!loaded) {
      pane.innerHTML = '<div class="push-changes-empty">Loading…</div>';
      return;
    }
    const html = shown()
      .map((group) => ({ group, changes: merged(group.commits) }))
      .filter(({ changes }) => changes.length > 0)
      .map(({ group, changes }) => renderChangesTree(changes, group.name))
      .join("");
    pane.innerHTML = html || `<div class="push-changes-empty">${shown().length === 0 ? "No commits selected" : "No differences"}</div>`;
    if (selectedFile) pane.querySelector<HTMLElement>(`.file-node[data-path="${CSS.escape(selectedFile)}"]`)?.classList.add("selected");
    // PushLog.updateDetailsPanel: details of a single selected commit, while Show Details is on.
    const commit = selection.commit ? shown()[0]?.commits[0] : undefined;
    const detailsButton = tool("details");
    if (detailsButton) {
      detailsButton.disabled = !commit;
      detailsButton.classList.toggle("active", state.pushShowDetails);
      detailsButton.setAttribute("aria-pressed", String(state.pushShowDetails));
    }
    if (details) {
      details.hidden = !commit || !state.pushShowDetails;
      details.innerHTML = commit && state.pushShowDetails ? renderCommitDetailsPanel(commit, false) : "";
    }
    const anyFile = !!pane.querySelector(".file-node");
    const diffButton = tool("diff");
    if (diffButton) diffButton.disabled = !anyFile;
    const editButton = tool("edit");
    if (editButton) editButton.disabled = !selectedFile;
  };
  /** The diff of one file over the shown commits (single commit, or oldest^ ↔ newest). */
  const openFileDiff = (filePath: string) => {
    const [group] = shown().filter((candidate) => merged(candidate.commits).some((file) => file.path === filePath));
    if (!group) return;
    const touching = group.commits.filter((commit) => (files.get(commit.hash) ?? []).some((file) => file.path === filePath || file.oldPath === filePath));
    if (touching.length === 1) {
      vscode.postMessage({ type: "open-diff", hash: touching[0].hash, filePath, ...inRepository(group.root) });
    } else if (touching.length > 1) {
      const newest = touching[0];
      const oldest = touching[touching.length - 1];
      vscode.postMessage({
        type: "open-diff",
        filePath,
        leftRef: `${oldest.hash}^`,
        rightRef: newest.hash,
        title: `${filePath} (${oldest.shortHash}^ ↔ ${newest.shortHash})`,
        ...inRepository(group.root),
      });
    }
  };
  overlay.querySelector(".push-changes-toolbar")?.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-push-tool]");
    if (!button || button.disabled) return;
    const setExpanded = (expanded: boolean) => pane.querySelectorAll<HTMLElement>(".tree-dir").forEach((dir) => {
      const children = dir.nextElementSibling;
      if (!children?.classList.contains("tree-children")) return;
      children.classList.toggle("hidden", !expanded);
      dir.querySelector(".tree-toggle")?.classList.toggle("codicon-chevron-right", !expanded);
      dir.querySelector(".tree-toggle")?.classList.toggle("codicon-chevron-down", expanded);
    });
    switch (button.dataset.pushTool) {
      case "diff": {
        // ShowDiffAction: the selected file, else the first one.
        const filePath = selectedFile ?? pane.querySelector<HTMLElement>(".file-node")?.dataset.path;
        if (filePath) openFileDiff(filePath);
        break;
      }
      case "edit":
        if (selectedFile) {
          // The file of the shown repository that has it (several roots).
          const group = shown().find((candidate) => merged(candidate.commits).some((file) => file.path === selectedFile));
          vscode.postMessage({ type: "edit-source", filePath: selectedFile, ...inRepository(group?.root) });
        }
        break;
      case "options": {
        const rect = button.getBoundingClientRect();
        showContextMenu(rect.left, rect.bottom, [
          { kind: "group", label: "Group By" },
          {
            label: "Directory",
            checked: state.fileViewMode === "tree",
            action: () => {
              state.fileViewMode = state.fileViewMode === "tree" ? "flat" : "tree";
              persistUiState();
              render();
            },
          },
        ], { caption: "View Options" });
        break;
      }
      case "details":
        state.pushShowDetails = !state.pushShowDetails;
        persistUiState();
        render();
        break;
      case "expand":
        setExpanded(true);
        break;
      case "collapse":
        setExpanded(false);
        break;
    }
  });
  log.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    if (target.closest("button, input, .push-target, .push-expander")) return;
    const commitRow = target.closest<HTMLElement>("[data-push-commit]");
    const repoRow = target.closest<HTMLElement>("[data-push-repo]");
    if (commitRow) selection = { commit: commitRow.dataset.pushCommit };
    else if (repoRow) selection = { repo: Number(repoRow.dataset.pushRepo) };
    else return;
    selectedFile = undefined;
    render();
  });
  pane.addEventListener("click", (event) => {
    const fileNode = (event.target as HTMLElement).closest<HTMLElement>(".file-node");
    if (fileNode?.dataset.path) {
      selectedFile = fileNode.dataset.path;
      pane.querySelectorAll(".file-node.selected").forEach((node) => node.classList.remove("selected"));
      fileNode.classList.add("selected");
      const editButton = tool("edit");
      if (editButton) editButton.disabled = false;
      return;
    }
    const dir = (event.target as HTMLElement).closest<HTMLElement>(".tree-dir");
    const children = dir?.nextElementSibling;
    if (!dir || !children?.classList.contains("tree-children")) return;
    children.classList.toggle("hidden");
    dir.querySelector(".tree-toggle")?.classList.toggle("codicon-chevron-right", children.classList.contains("hidden"));
    dir.querySelector(".tree-toggle")?.classList.toggle("codicon-chevron-down", !children.classList.contains("hidden"));
  });
  pane.addEventListener("dblclick", (event) => {
    const filePath = (event.target as HTMLElement).closest<HTMLElement>(".file-node")?.dataset.path;
    if (filePath) openFileDiff(filePath);
  });
  render();
  const outgoing = groups().flatMap((group) => group.commits.map((commit) => ({ hash: commit.hash, root: group.root ?? "" })));
  void loadPushChanges(outgoing.map((commit) => commit.hash), outgoing.some((commit) => commit.root) ? outgoing.map((commit) => commit.root) : undefined).then((changes) => {
    for (const change of changes) files.set(change.hash, change.files);
    loaded = true;
    if (overlay.isConnected) render();
  });
}

/**
 * VcsPushDialog of a project with several repositories (PushController,
 * PushLog): one checkable node per repository with "branch → remote : target"
 * and its outgoing commits below; Push pushes the checked repositories.
 */
function showProjectPushDialog(repositories: PushRepositoryPreview[], protectedPatterns: string[], prePushHook = false): void {
  removeContextMenu();
  document.getElementById("push-dialog")?.remove();
  const repos = repositories.map((repo) => ({
    ...repo,
    target: repo.remoteBranch,
    // GitPushTargetPanel: a branch without a tracking branch is tracked when pushed.
    setUpstream: !repo.upstream && !repo.detached,
    expanded: true,
  }));
  const canPush = (repo: (typeof repos)[number]) => !repo.noRemote && !repo.emptyRepository && !repo.error;
  const isProtected = (name: string) =>
    protectedPatterns.some((pattern) => {
      try {
        return new RegExp(`^(?:${pattern})$`).test(name);
      } catch {
        return false;
      }
    });
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "push-dialog";
  // push.dialog.push.commits.title
  overlay.innerHTML = `
    <div class="modal-dialog push-dialog ij-dialog" role="dialog" aria-modal="true" aria-labelledby="push-dialog-title">
      <div class="modal-header">
        <span id="push-dialog-title">Push Commits</span>
        <button class="modal-close" id="btn-close-push" aria-label="Close">×</button>
      </div>
      <div class="modal-body">
        <div class="push-body">
          <div class="push-log-column">
            <div class="push-log project-push-log" role="tree" aria-label="Repositories to push" id="project-push-log"></div>
            <div class="push-strategy-panel"><button type="button" class="push-edit-all-targets" id="push-edit-all-targets" title="Edit all targets (⌥F2)">Edit all targets</button></div>
          </div>
          ${PUSH_CHANGES_COLUMN}
        </div>
      </div>
      <div class="modal-footer push-footer">
        <div class="push-options">
          <label class="dialog-checkbox"><input type="checkbox" id="push-tags" ${pushTagsMode ? "checked" : ""}> Push tags:</label>
          <select class="ij-input ij-select push-tags-mode" id="push-tags-mode" ${pushTagsMode ? "" : "disabled"}>
            <option value="--tags" ${pushTagsMode !== "--follow-tags" ? "selected" : ""}>All</option>
            <option value="--follow-tags" ${pushTagsMode === "--follow-tags" ? "selected" : ""}>Current Branch</option>
          </select>
          ${prePushHook ? `<label class="dialog-checkbox"><input type="checkbox" id="push-run-hooks" ${pushRunHooks ? "checked" : ""}> Run Git hooks</label>` : ""}
        </div>
        <span class="ij-footer-spacer"></span>
        <button class="btn" id="btn-cancel-push">Cancel</button>
        <div class="push-split-button">
          <button class="btn btn-primary push-main-button" id="btn-exec-push">Push</button>
          <button class="btn btn-primary push-more-button" aria-haspopup="menu" aria-label="More push actions" id="btn-push-more"><span class="codicon codicon-chevron-down"></span></button>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  const log = overlay.querySelector<HTMLElement>("#project-push-log")!;
  const pushButton = overlay.querySelector<HTMLButtonElement>("#btn-exec-push")!;
  const moreButton = overlay.querySelector<HTMLButtonElement>("#btn-push-more")!;
  const close = () => overlay.remove();
  const checkedRepos = () => repos.filter((repo) => repo.checked && canPush(repo));
  const forceProhibited = () => checkedRepos().some((repo) => isProtected(repo.target));
  const updateButtons = () => {
    pushButton.disabled = checkedRepos().length === 0;
    moreButton.disabled = pushButton.disabled;
    const prohibited = checkedRepos().find((repo) => isProtected(repo.target));
    moreButton.title = prohibited ? `Force push to ${prohibited.remote}/${prohibited.target} is prohibited` : "";
  };
  const targetHtml = (repo: (typeof repos)[number], index: number, editing: boolean) => {
    if (repo.error) return `<span class="push-error">${escapeHtml(repo.error)}</span>`;
    const source = `<span class="push-source">${escapeHtml(repo.branch)}</span><span class="push-arrow">→</span>`;
    if (repo.emptyRepository) return `${source}<span class="push-error">Empty repository</span>`;
    // push.dialog.target.panel.define.remote: GitDefineRemoteDialog for this repository.
    if (repo.noRemote) return `${source}<button type="button" class="push-remote-link" data-define-remote="${index}">Define remote</button>`;
    const exists = (repo.remoteBranches[repo.remote] ?? []).includes(repo.target);
    const label = !exists ? "New" : "";
    return `${source}
      <button type="button" class="push-remote-link" data-remote="${index}" title="Select remote">${escapeHtml(repo.remote)}</button>
      <span class="push-sep">:</span>
      ${editing
        ? `<input class="ij-input push-target-input" data-target-input="${index}" value="${escapeHtml(repo.target)}" autocomplete="off" spellcheck="false">`
        : `<span class="push-target" data-target="${index}" tabindex="0" role="button" title="Edit target branch">${escapeHtml(repo.target)}</span>`}
      ${label ? `<span class="push-new-badge">${label}</span>` : ""}`;
  };
  let editingIndex = -1;
  let startEdit: (index: number, sync?: boolean) => void = () => undefined;
  const editAllLink = overlay.querySelector<HTMLButtonElement>("#push-edit-all-targets")!;
  const editAll = () => {
    const index = repos.findIndex(canPush);
    if (index >= 0 && !editAllLink.disabled) startEdit(index, true);
  };
  editAllLink.addEventListener("click", editAll);
  const render = () => {
    log.innerHTML = repos.map((repo, index) => `
      <div class="push-branch-row push-repo-row" role="treeitem" aria-expanded="${repo.expanded}" data-repo="${index}" data-push-repo="${index}">
        <span class="codicon codicon-chevron-${repo.expanded ? "down" : "right"} push-expander" data-toggle="${index}"></span>
        <input type="checkbox" class="push-repo-check" data-check="${index}" aria-label="${escapeHtml(repo.name)}" ${repo.checked && canPush(repo) ? "checked" : ""} ${canPush(repo) ? "" : "disabled"}>
        <span class="push-repo-name">${escapeHtml(repo.name)}</span>
        <span class="push-repo-target">${targetHtml(repo, index, editingIndex === index)}</span>
      </div>
      ${repo.expanded && canPush(repo)
        ? `<div class="push-commits" role="group">${repo.commits
            .map((commit) => `<div class="push-commit-row" role="treeitem" tabindex="-1" data-push-commit="${escapeHtml(commit.hash)}" title="${escapeHtml(`${commit.shortHash}  ${commit.authorDate.slice(0, 10)}  by ${commit.authorName}\n\n${commit.subject}`)}">${escapeHtml(commit.subject)}</div>`)
            .join("")}</div>`
        : ""}`).join("");
    log.querySelectorAll<HTMLElement>("[data-define-remote]").forEach((button) => button.addEventListener("click", (event) => {
      event.stopPropagation();
      const repo = repos[Number(button.dataset.defineRemote)];
      showDefineRemoteDialog(repo.branch, repo.upToHash, {
        root: repo.root,
        checkedRoots: repos.filter((candidate) => candidate.checked && canPush(candidate)).map((candidate) => candidate.root),
      });
    }));
    log.querySelectorAll<HTMLElement>("[data-toggle]").forEach((element) => element.addEventListener("click", () => {
      const repo = repos[Number(element.dataset.toggle)];
      repo.expanded = !repo.expanded;
      render();
    }));
    log.querySelectorAll<HTMLInputElement>("[data-check]").forEach((box) => box.addEventListener("change", () => {
      repos[Number(box.dataset.check)].checked = box.checked;
      updateButtons();
    }));
    log.querySelectorAll<HTMLElement>("[data-remote]").forEach((button) => button.addEventListener("click", (event) => {
      event.stopPropagation();
      const repo = repos[Number(button.dataset.remote)];
      if (repo.remotes.length < 2) return;
      const rect = button.getBoundingClientRect();
      showContextMenu(rect.left, rect.bottom, repo.remotes.map((name): MenuItem => ({
        label: name,
        action: () => {
          repo.remote = name;
          render();
          updateButtons();
        },
      })));
    }));
    startEdit = (index: number, sync = false) => {
      editingIndex = index;
      render();
      editAllLink.disabled = true;
      const input = log.querySelector<HTMLInputElement>(`[data-target-input="${index}"]`);
      if (!input) return;
      input.focus();
      input.select();
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        const value = input.value.trim();
        // PushLog mySyncStrategy: "Edit all targets" gives every repository the edited target.
        if (value) {
          for (const repo of sync ? repos.filter(canPush) : [repos[index]]) repo.target = value;
        }
        editingIndex = -1;
        editAllLink.disabled = false;
        render();
        updateButtons();
      };
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          finish();
        }
      });
      input.addEventListener("blur", finish);
    };
    log.querySelectorAll<HTMLElement>("[data-target]").forEach((element) => {
      element.addEventListener("click", () => startEdit(Number(element.dataset.target)));
      element.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === "F2") {
          event.preventDefault();
          startEdit(Number(element.dataset.target));
        }
      });
    });
  };
  const execute = async (force: boolean) => {
    const selected = checkedRepos();
    if (selected.length === 0) return;
    if (force) {
      if (forceProhibited()) return;
      const confirmed = await showDangerConfirmDialog({
        title: "Force Push",
        primaryLabel: "Force Push",
        message: "You're going to force push to",
        ref: selected.map((repo) => `${repo.name}: ${repo.remote}/${repo.target}`).join(", "),
        secondary: "It may overwrite commits at the remote. Are you sure you want to proceed?",
      });
      if (!confirmed) return;
    }
    const tagsBox = overlay.querySelector<HTMLInputElement>("#push-tags");
    const tagsSelect = overlay.querySelector<HTMLSelectElement>("#push-tags-mode");
    pushTagsMode = tagsBox?.checked ? ((tagsSelect?.value ?? "--tags") as "--tags" | "--follow-tags") : null;
    pushRunHooks = overlay.querySelector<HTMLInputElement>("#push-run-hooks")?.checked ?? pushRunHooks;
    vscode.postMessage({
      type: "execute-project-push",
      pushes: selected.map((repo) => ({
        root: repo.root,
        remote: repo.remote,
        branch: repo.branch,
        targetBranch: repo.target,
        setUpstream: repo.setUpstream,
        upToHash: repo.upToHash,
      })),
      force,
      tags: pushTagsMode ?? undefined,
      noVerify: !pushRunHooks,
    });
    close();
  };
  overlay.querySelector("#push-tags")?.addEventListener("change", (event) => {
    const select = overlay.querySelector<HTMLSelectElement>("#push-tags-mode");
    if (select) select.disabled = !(event.target as HTMLInputElement).checked;
  });
  pushButton.addEventListener("click", () => void execute(false));
  moreButton.addEventListener("click", (event) => {
    event.stopPropagation();
    const rect = moreButton.getBoundingClientRect();
    showContextMenu(rect.left, rect.bottom, [
      { label: "Push", action: () => void execute(false) },
      { label: "Force Push", disabled: forceProhibited(), action: () => void execute(true) },
    ]);
  });
  overlay.querySelector("#btn-cancel-push")?.addEventListener("click", close);
  overlay.querySelector("#btn-close-push")?.addEventListener("click", close);
  overlay.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !(event.target as HTMLElement).closest(".push-target-input")) close();
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void execute(false);
    }
    // PushLog.processKeyBinding: ⌥F2 starts the sync editing.
    if (event.key === "F2" && event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
      event.preventDefault();
      editAll();
    }
  });
  render();
  updateButtons();
  setupPushChangesPane(overlay, () => repos.map((repo) => ({ name: repo.name, commits: canPush(repo) ? repo.commits : [], root: repo.root })));
  ijFocus(pushButton.disabled ? overlay.querySelector<HTMLElement>("#btn-cancel-push") : pushButton);
}

/** GitDefineRemoteDialog from the Push dialog's "Define remote" link. */
/** @param root the single Push dialog's repository with several roots. */
function showDefineRemoteDialog(branch: string, upToHash?: string, project?: { root: string; checkedRoots: string[] }, root?: string): void {
  const dialog = openIjDialog({
    id: "ij-define-remote-dialog",
    title: "Define Remote",
    width: 460,
    okLabel: "OK",
    body: `
      <div class="ij-form">
        <label class="ij-form-label" for="ij-define-remote-name">Name:</label>
        <input class="ij-input" id="ij-define-remote-name" value="origin" autocomplete="off" spellcheck="false">
        <label class="ij-form-label" for="ij-define-remote-url">URL:</label>
        <input class="ij-input" id="ij-define-remote-url" autocomplete="off" spellcheck="false">
      </div>`,
    onOk: () => {
      const name = nameInput.value.trim();
      const url = urlInput.value.trim();
      const error = !name ? "Remote name cannot be empty"
        : !isValidBranchName(name) ? "Remote name contains illegal characters"
          : !project && state.remotes.some((remote) => remote.name === name) ? `Remote name '${name}' is already used`
            : !url ? "Remote URL cannot be empty"
              : "";
      if (error) {
        dialog.setError(error);
        return false;
      }
      vscode.postMessage({ type: "push-define-remote", name, url, branch, upToHash, ...project, ...inRepository(project?.root ?? root) });
    },
  });
  const nameInput = dialog.overlay.querySelector<HTMLInputElement>("#ij-define-remote-name")!;
  const urlInput = dialog.overlay.querySelector<HTMLInputElement>("#ij-define-remote-url")!;
  [nameInput, urlInput].forEach((input) => input.addEventListener("input", () => dialog.setError("")));
  ijFocus(urlInput);
}

function closeRemotesDialog(): void {
  state.remotesDialogOpen = false;
  document.getElementById("remote-dialog")?.remove();
}

/** IntelliJ "Edit Commit Message" (GitNewCommitMessageActionDialog). */
function showRewordDialog(hash: string, message: string, author: string, squashHashes?: string[]): void {
  const repository = inRepository(dialogRepositoryRoot);
  removeContextMenu();
  document.getElementById("reword-dialog")?.remove();
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "reword-dialog";
  overlay.innerHTML = `
    <div class="modal-dialog" style="width:520px;max-width:calc(100vw - 24px)" role="dialog" aria-labelledby="reword-title">
      <div class="modal-header"><span id="reword-title">${squashHashes ? "Squashed Commit Message" : "Edit Commit Message"}</span><button class="modal-close" id="reword-close" aria-label="Close">×</button></div>
      <div class="modal-body"><div class="dialog-stack">
        <div class="dialog-hint">${squashHashes
          ? "Edit message for squashed commit"
          : `Edit message for commit <code>${escapeHtml(hash.substring(0, 8))}</code> by ${escapeHtml(author)}`}</div>
        <textarea class="dialog-textarea" id="reword-message" rows="8" aria-label="Commit message">${escapeHtml(message)}</textarea>
      </div></div>
      <div class="modal-footer"><button class="btn" id="reword-cancel">Cancel</button><button class="btn btn-primary" id="reword-confirm">OK</button></div>
    </div>`;
  document.body.appendChild(overlay);
  const textarea = overlay.querySelector<HTMLTextAreaElement>("#reword-message")!;
  const confirm = overlay.querySelector<HTMLButtonElement>("#reword-confirm")!;
  const close = () => overlay.remove();
  const update = () => {
    confirm.disabled = !textarea.value.trim() || (!squashHashes && textarea.value === message);
  };
  const submit = () => {
    if (confirm.disabled) return;
    if (squashHashes) {
      vscode.postMessage({ type: "squash-commits", hashes: squashHashes, message: textarea.value, ...repository });
    } else {
      vscode.postMessage({ type: "reword-commit", hash, message: textarea.value, ...repository });
    }
    close();
  };
  textarea.addEventListener("input", update);
  textarea.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      submit();
    } else if (event.key === "Escape") {
      close();
    }
  });
  confirm.addEventListener("click", submit);
  overlay.querySelector("#reword-cancel")?.addEventListener("click", close);
  overlay.querySelector("#reword-close")?.addEventListener("click", close);
  update();
  textarea.focus();
  textarea.setSelectionRange(0, textarea.value.split("\n")[0].length);
}


/**
 * GitExtractSelectedChangesAction: GitNewCommitMessageActionDialog titled
 * "New Commit Message" with the commit's message; OK needs a message.
 */
function showExtractChangesDialog(hash: string, shortHash: string, author: string, message: string, filePaths: string[]): void {
  const repository = inRepository(dialogRepositoryRoot);
  const dialog = openIjDialog({
    id: "ij-extract-changes-dialog",
    title: "New Commit Message",
    width: 520,
    okLabel: "OK",
    body: `<div class="dialog-stack">
        <div class="dialog-hint">Changes extracted from commit ${escapeHtml(shortHash)} by ${escapeHtml(author)}</div>
        <textarea class="dialog-textarea" id="ij-extract-message" rows="8" aria-label="Commit message">${escapeHtml(message)}</textarea>
      </div>`,
    onOk: () => {
      const value = textarea.value;
      if (!value.trim()) return false;
      vscode.postMessage({ type: "extract-selected-changes", hash, filePaths, message: value, ...repository });
    },
  });
  const textarea = dialog.overlay.querySelector<HTMLTextAreaElement>("#ij-extract-message")!;
  const update = () => {
    dialog.ok.disabled = !textarea.value.trim();
  };
  textarea.addEventListener("input", update);
  update();
  textarea.focus();
  textarea.setSelectionRange(0, textarea.value.split("\n")[0].length);
}

/**
 * GitDropLogAction.askForConfirmation: MessageDialogBuilder.okCancel as a
 * warning with "Don't ask again" (GitVcsApplicationSettings.isShowDropCommitDialog).
 */
function showDropConfirmDialog(count: number, branch?: string): void {
  let answered = false;
  const commits = count === 1 ? "1 commit" : `${count} commits`;
  const title = count === 1 ? "Drop Commit" : "Drop Commits";
  // rebase.log.drop.action.confirmation.message(.detached.head)
  const text = branch
    ? `Do you want to drop ${commits} from the <b>'${escapeHtml(truncateBranchNameForMenu(branch))}'</b> branch?`
    : `The repository is in the detached HEAD state. Do you want to drop ${commits}?`;
  const dialog = openIjDialog({
    id: "ij-drop-confirm-dialog",
    title,
    width: 400,
    okLabel: "OK",
    body: `<div class="ij-message-dialog">
        <span class="codicon codicon-warning ij-message-icon" aria-hidden="true"></span>
        <div class="ij-message-content">
          <div class="ij-message-title">${title}</div>
          <div class="ij-message-text">${text}</div>
          <label class="dialog-checkbox"><input type="checkbox" id="ij-drop-dont-ask"> Don't ask again</label>
        </div>
      </div>`,
    onOk: () => answer(true),
  });
  const answer = (ok: boolean) => {
    if (answered) return;
    answered = true;
    const dontAskAgain = dialog.overlay.querySelector<HTMLInputElement>("#ij-drop-dont-ask")?.checked === true;
    vscode.postMessage({ type: "drop-confirm-answer", ok, dontAskAgain: ok && dontAskAgain });
  };
  dialog.overlay.querySelectorAll("[data-ij-close]").forEach((button) => button.addEventListener("click", () => answer(false)));
  dialog.overlay.addEventListener("keydown", (event) => {
    if (event.key === "Escape") answer(false);
  });
  ijFocus(dialog.ok);
}

/**
 * GitAutoSquashCommitAction (Fixup… / Squash Into…): CommitChangeListDialog
 * "Commit Changes" with the local changes checked, the "fixup!/squash!"
 * message, and the Commit option button with "Commit and Push…" and, when a
 * rebase may start, GitRebaseAfterCommitExecutor's "Commit and Rebase…".
 */
let autosquashDiffLoaded: ((msg: Extract<ExtensionToWebviewMessage, { type: "autosquash-diff" }>) => void) | undefined;
let autosquashDiffRequest = 0;
function showAutosquashCommitDialog(
  hash: string,
  message: string,
  changes: FileChange[],
  canRebase: boolean,
  repositoryName: string,
  info: { hasCommitHooks?: boolean; currentUser?: string; messageHistory?: string[] } = {},
): void {
  // The repository committed to (several roots): every message of the dialog names it.
  const repository = inRepository(dialogRepositoryRoot);
  removeContextMenu();
  document.getElementById("ij-autosquash-commit-dialog")?.remove();
  const checked = new Set(changes.map((change) => change.path));
  const messageHistory = info.messageHistory ?? [];
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "ij-autosquash-commit-dialog";
  overlay.innerHTML = `
    <div class="modal-dialog ij-dialog ac-dialog" role="dialog" aria-modal="true" aria-labelledby="ac-title">
      <div class="modal-header"><span id="ac-title">Commit Changes</span><button class="modal-close" data-ac-cancel aria-label="Close">×</button></div>
      <div class="modal-body ac-body">
        <div class="ac-top">
        <div class="ac-left">
        <div class="ac-tree-toolbar" role="toolbar"><button class="icon-btn" id="ac-show-diff" title="Show Diff"><span class="codicon codicon-diff"></span></button><button class="icon-btn" id="ac-rollback" title="Rollback..."><span class="codicon codicon-discard"></span></button><button class="icon-btn" id="ac-refresh" title="Refresh"><span class="codicon codicon-refresh"></span></button><span class="toolbar-separator"></span><button class="icon-btn" id="ac-group-by" title="Group By" aria-haspopup="menu"><span class="codicon codicon-eye"></span></button><span class="files-toolbar-spacer"></span><button class="icon-btn" id="ac-expand-all" title="Expand All"><span class="codicon codicon-expand-all"></span></button><button class="icon-btn" id="ac-collapse-all" title="Collapse All"><span class="codicon codicon-collapse-all"></span></button></div>
        <div class="file-tree ac-tree" id="ac-tree" role="tree" aria-label="Changes"></div>
        <div class="ac-summary" id="ac-summary"></div>
        <div class="ac-message-header"><div class="ij-titled-separator"><span>Commit Message</span></div><button class="icon-btn" id="ac-message-history" title="Commit Message History" aria-haspopup="listbox" ${messageHistory.length === 0 ? "disabled" : ""}><span class="codicon codicon-history"></span></button></div>
        <textarea class="dialog-textarea ac-message" id="ac-message" rows="6" aria-label="Commit message">${escapeHtml(message)}</textarea>
        </div>
        <div class="ac-options">
          <div class="ij-titled-separator"><span>Git</span></div>
          <label class="ac-option-row ac-author-row"><span>Author:</span><input type="text" class="dialog-input" id="ac-author" spellcheck="false" placeholder="Name &lt;email&gt;"></label>
          <label class="ac-option-row"><input type="checkbox" id="ac-amend"><span>Amend commit</span></label>
          <label class="ac-option-row" title="Adds the following line at the end of the commit message:&#10;Signed-off by: ${escapeHtml(info.currentUser || "<you>")}"><input type="checkbox" id="ac-signoff"><span>Sign-off commit</span></label>
          ${info.hasCommitHooks ? `
          <div class="ij-titled-separator ac-checks-title"><span>Commit Checks</span></div>
          <label class="ac-option-row" title="If unchecked, Git hooks will be skipped with the '--no-verify' option for the upcoming commit"><input type="checkbox" id="ac-run-hooks" checked><span>Run Git hooks</span></label>` : ""}
        </div>
        </div>
        <div class="ac-diff-section">
          <button class="ac-diff-toggle" id="ac-diff-toggle" aria-expanded="true"><span class="codicon codicon-chevron-down"></span><span class="ij-titled-separator"><span>Diff</span></span></button>
          <div class="sh-diff ac-diff" id="ac-diff"></div>
        </div>
      </div>
      <div class="modal-footer">
        <span class="ij-footer-spacer"></span>
        <button class="btn" data-ac-cancel>Cancel</button>
        <span class="ir-option-button ac-commit-button"><button class="btn btn-primary" id="ac-commit">Commit</button><button class="btn btn-primary ir-option-arrow" id="ac-commit-more" aria-label="Show drop-down menu" aria-haspopup="menu"><span class="codicon codicon-chevron-down"></span></button></span>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const textarea = overlay.querySelector<HTMLTextAreaElement>("#ac-message")!;
  const commitButton = overlay.querySelector<HTMLButtonElement>("#ac-commit")!;
  const moreButton = overlay.querySelector<HTMLButtonElement>("#ac-commit-more")!;
  const tree = overlay.querySelector<HTMLElement>("#ac-tree")!;
  const close = () => {
    removeContextMenu();
    overlay.remove();
  };
  const update = () => {
    const disabled = checked.size === 0 || !textarea.value.trim();
    commitButton.disabled = disabled;
    moreButton.disabled = disabled;
    updateInclusionTree(tree, checked);
    overlay.querySelector("#ac-summary")!.innerHTML = commitLegendHtml(changes, checked);
  };
  // CommitChangeListDialog's diff preview: the selected change, HEAD on the left, "Current version" on the right.
  let selectedPath: string | undefined = changes[0]?.path;
  let currentChange = -1;
  const diffContainer = overlay.querySelector<HTMLElement>("#ac-diff")!;
  const renderDiff = (msg?: Extract<ExtensionToWebviewMessage, { type: "autosquash-diff" }>) => {
    const fragments = msg?.fragments ?? [];
    // DiffBundle diff.count.differences.status.text.
    const count = msg?.left && msg.right ? (fragments.length === 0 ? "No differences" : fragments.length === 1 ? "1 difference" : `${fragments.length} differences`) : "";
    const toolbar = `<div class="sh-diff-toolbar" role="toolbar">
        <button class="icon-btn" data-ac-diff-step="-1" title="Previous Difference" ${fragments.length ? "" : "disabled"}><span class="codicon codicon-arrow-up"></span></button>
        <button class="icon-btn" data-ac-diff-step="1" title="Next Difference" ${fragments.length ? "" : "disabled"}><span class="codicon codicon-arrow-down"></span></button>
        <span class="ij-footer-spacer"></span>
        <span class="sh-diff-count">${count}</span>
      </div>`;
    if (!msg?.left || !msg.right) {
      diffContainer.innerHTML = toolbar + `<div class="sh-diff-message">${escapeHtml(msg?.message ?? (selectedPath ? "Loading…" : "No file selected"))}</div>`;
      return;
    }
    // ij/b6-ij-dlg-fixup.png: "🔒 0c784726 README.md" | "Current version".
    const leftTitle = `<div class="sh-diff-title"><span class="codicon codicon-lock"></span>${escapeHtml(msg.left.title ?? "")}${msg.leftPath ? `<span class="ac-diff-path">${escapeHtml(msg.leftPath)}</span>` : ""}</div>`;
    const rightTitle = `<div class="sh-diff-title">${escapeHtml(msg.right.title ?? "")}</div>`;
    diffContainer.innerHTML = toolbar + blockDiffHtml(msg.left, msg.right, fragments, [leftTitle, rightTitle]);
    currentChange = -1;
    diffContainer.querySelectorAll<HTMLButtonElement>("[data-ac-diff-step]").forEach((button) => button.addEventListener("click", () => {
      if (fragments.length === 0) return;
      currentChange = (currentChange + Number(button.dataset.acDiffStep) + fragments.length) % fragments.length;
      diffContainer.querySelector(`.sh-diff-row[data-change="${currentChange}"]`)?.scrollIntoView({ block: "center" });
    }));
  };
  const loadDiff = () => {
    tree.querySelectorAll<HTMLElement>(".ac-file").forEach((row) => row.classList.toggle("selected", row.dataset.path === selectedPath));
    const change = changes.find((candidate) => candidate.path === selectedPath);
    renderDiff();
    if (!change) return;
    const requestId = ++autosquashDiffRequest;
    autosquashDiffLoaded = (msg) => {
      if (msg.requestId === requestId && document.body.contains(overlay)) renderDiff(msg);
    };
    vscode.postMessage({ type: "fetch-autosquash-diff", requestId, filePath: change.path, ...(change.oldPath ? { oldPath: change.oldPath } : {}), ...repository });
  };
  /**
   * CommitDialogChangesBrowser's tree with the dialog's ChangesGroupingSupport: Module (the
   * repository root, "repo 4 files") and Directory, both on by default; flat files show their
   * directory in gray.
   */
  const renderTree = () => {
    renderInclusionTree(tree, changes, checked, repositoryName, {
      selectedPath,
      onInclusion: update,
      onSelectFile: (filePath) => {
        selectedPath = filePath;
        loadDiff();
      },
      onSelectGroup: () => {
        selectedPath = undefined;
      },
    });
    update();
  };
  // CommitDialogChangesBrowser toolbar: TreeActionsToolbarPanel's Expand All / Collapse All.
  overlay.querySelector("#ac-expand-all")?.addEventListener("click", () => tree.querySelectorAll(".ac-group").forEach((group) => setInclusionGroupExpanded(group, true)));
  overlay.querySelector("#ac-collapse-all")?.addEventListener("click", () => tree.querySelectorAll(".ac-group").forEach((group) => setInclusionGroupExpanded(group, false)));
  // ChangesView.GroupBy ("Group By"): Directory ⌃P / Module ⌃M.
  overlay.querySelector("#ac-group-by")?.addEventListener("click", (event) => showChangesGroupByMenu(event.currentTarget as HTMLElement, renderTree));
  // ChangesView.Refresh: the local changes again.
  overlay.querySelector("#ac-refresh")?.addEventListener("click", () => vscode.postMessage({ type: "autosquash-refresh", ...repository }));
  // RollbackDialogAction: RollbackChangesDialog with every local change, the selected ones included.
  overlay.querySelector("#ac-rollback")?.addEventListener("click", () => {
    const selected = selectedPath ? [selectedPath] : changes.map((change) => change.path);
    showAutosquashRollbackDialog(changes, new Set(selected), repositoryName, repository);
  });
  autosquashChangesLoaded = (next) => {
    if (!document.body.contains(overlay)) return;
    const known = new Set(changes.map((change) => change.path));
    changes = next;
    // CommitChangeListDialog keeps the inclusion; a new change comes in included.
    for (const filePath of [...checked]) if (!changes.some((change) => change.path === filePath)) checked.delete(filePath);
    for (const change of changes) if (!known.has(change.path)) checked.add(change.path);
    if (selectedPath && !changes.some((change) => change.path === selectedPath)) selectedPath = changes[0]?.path;
    renderTree();
    loadDiff();
  };
  // Vcs.ShowMessageHistory: the recent messages, newest first; the chosen one replaces the message.
  overlay.querySelector("#ac-message-history")?.addEventListener("click", (event) => {
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    showContextMenu(rect.left, rect.bottom, messageHistory.map((entry) => ({
      label: entry.replace(/\r\n|\r|\n/g, "⏎").slice(0, 72),
      action: () => {
        textarea.value = entry;
        update();
        textarea.focus();
      },
    })));
  });
  // ChangesBrowserBase.MyShowDiffAction: the selected change in a diff editor.
  overlay.querySelector("#ac-show-diff")?.addEventListener("click", () => {
    if (selectedPath) vscode.postMessage({ type: "diff-with-local", hash: "HEAD", filePath: changes.find((change) => change.path === selectedPath)?.oldPath ?? selectedPath, localPath: selectedPath, ...repository });
  });
  const diffToggle = overlay.querySelector<HTMLButtonElement>("#ac-diff-toggle")!;
  diffToggle.addEventListener("click", () => {
    const expanded = diffToggle.getAttribute("aria-expanded") !== "true";
    diffToggle.setAttribute("aria-expanded", String(expanded));
    diffToggle.querySelector(".codicon")!.className = `codicon codicon-chevron-${expanded ? "down" : "right"}`;
    diffContainer.hidden = !expanded;
  });
  const submit = (then?: "push" | "rebase") => {
    if (commitButton.disabled) return;
    const filePaths = changes
      .filter((change) => checked.has(change.path))
      .flatMap((change) => (change.oldPath ? [change.oldPath, change.path] : [change.path]));
    const author = overlay.querySelector<HTMLInputElement>("#ac-author")!.value.trim();
    const options = {
      ...(author ? { author } : {}),
      ...(overlay.querySelector<HTMLInputElement>("#ac-amend")!.checked ? { amend: true } : {}),
      ...(overlay.querySelector<HTMLInputElement>("#ac-signoff")!.checked ? { signOff: true } : {}),
      ...(overlay.querySelector<HTMLInputElement>("#ac-run-hooks")?.checked === false ? { noVerify: true } : {}),
    };
    vscode.postMessage({ type: "autosquash-commit", hash, message: textarea.value, filePaths, ...(then ? { then } : {}), ...(Object.keys(options).length ? { options } : {}), ...repository });
    close();
  };
  textarea.addEventListener("input", update);
  commitButton.addEventListener("click", () => submit());
  moreButton.addEventListener("click", (event) => {
    event.stopPropagation();
    const rect = moreButton.getBoundingClientRect();
    const items: MenuItem[] = [{ label: "Commit and Push…", kbd: "⌥⌘K", action: () => submit("push") }];
    // commit.action.commit.and.rebase.text
    if (canRebase) items.push({ label: "Commit and Rebase…", action: () => submit("rebase") });
    showContextMenu(rect.left, rect.bottom, items);
  });
  overlay.querySelectorAll("[data-ac-cancel]").forEach((button) => button.addEventListener("click", close));
  overlay.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !document.querySelector(".context-menu")) close();
    else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      submit();
    }
  });
  renderTree();
  loadDiff();
  textarea.focus();
  textarea.select();
}

let autosquashChangesLoaded: ((changes: FileChange[]) => void) | undefined;

/** ChangesGroupingSupport's Directory / Module toggles ("ChangesTree.GroupingKeys", shared by the commit dialogs' trees). */
function showChangesGroupByMenu(anchor: HTMLElement, rerender: () => void): void {
  const rect = anchor.getBoundingClientRect();
  const toggle = (label: string, key: "directory" | "module", kbd: string): MenuItem => ({
    label,
    kbd,
    checked: commitDialogGrouping[key],
    action: () => {
      commitDialogGrouping[key] = !commitDialogGrouping[key];
      persistUiState();
      rerender();
    },
  });
  showContextMenu(rect.left, rect.bottom, [
    { kind: "group", label: "Group By" },
    toggle("Directory", "directory", IS_MAC ? "⌃P" : "Ctrl+Alt+P"),
    toggle("Module", "module", IS_MAC ? "⌃M" : "Ctrl+Alt+M"),
  ]);
}

function setInclusionGroupExpanded(group: Element, expanded: boolean): void {
  group.nextElementSibling?.classList.toggle("hidden", !expanded);
  group.querySelector(".tree-toggle")?.classList.toggle("codicon-chevron-right", !expanded);
  group.querySelector(".tree-toggle")?.classList.toggle("codicon-chevron-down", expanded);
}

/** ChangesTree inclusion: a group node is checked, unchecked or partially checked by its files. */
function updateInclusionTree(tree: HTMLElement, checked: Set<string>): void {
  tree.querySelectorAll<HTMLInputElement>(".ac-check").forEach((box) => { box.checked = checked.has(box.dataset.path!); });
  tree.querySelectorAll<HTMLInputElement>(".ac-check-group").forEach((box) => {
    const paths: string[] = JSON.parse(box.dataset.paths ?? "[]");
    const included = paths.filter((filePath) => checked.has(filePath)).length;
    box.checked = paths.length > 0 && included === paths.length;
    box.indeterminate = included > 0 && included < paths.length;
  });
}

/**
 * CommitLegendComponent: "N added   N modified   N deleted" for the included changes, each in its
 * FileStatus color (new and unversioned as "new+unversioned added").
 */
function commitLegendHtml(changes: FileChange[], checked: Set<string>): string {
  let added = 0;
  let unversioned = 0;
  let modified = 0;
  let deleted = 0;
  for (const change of changes) {
    if (!checked.has(change.path)) continue;
    if (change.status === "added") added++;
    else if (change.status === "untracked") unversioned++;
    else if (change.status === "deleted") deleted++;
    else modified++;
  }
  const chunks: string[] = [];
  if (added > 0 || unversioned > 0) chunks.push(`<span class="ac-legend-added">${added > 0 && unversioned > 0 ? `${added}+${unversioned}` : Math.max(added, unversioned)} added</span>`);
  if (modified > 0) chunks.push(`<span class="ac-legend-modified">${modified} modified</span>`);
  if (deleted > 0) chunks.push(`<span class="ac-legend-deleted">${deleted} deleted</span>`);
  return chunks.join(" ");
}

/**
 * The commit dialogs' ChangesTree with inclusion checkboxes and ChangesGroupingSupport (Module:
 * the repository root, "repo 4 files"; Directory), as in CommitDialogChangesBrowser and the
 * RollbackChangesDialog's LocalChangesBrowser. Flat files show their directory in gray.
 */
function renderInclusionTree(
  tree: HTMLElement,
  changes: FileChange[],
  checked: Set<string>,
  repositoryName: string,
  options: {
    selectedPath?: string;
    onInclusion: () => void;
    onSelectFile?: (filePath: string) => void;
    onSelectGroup?: () => void;
  },
): void {
  const groupRow = (node: FileTreeNode, depth: number, paths: string[]) => `
      <div class="tree-dir ac-group${node.isModule ? " tree-module ac-module" : ""}" style="padding-left:${depth * 16}px" data-group="${escapeHtml(node.path)}">
        <span class="tree-toggle codicon codicon-chevron-down"></span>
        <input type="checkbox" class="ac-check-group" data-paths="${escapeHtml(JSON.stringify(paths))}">
        <span class="dir-icon codicon ${node.isModule ? "codicon-root-folder" : "codicon-folder"}"></span>
        <span class="dir-name">${escapeHtml(node.name)}</span>
        <span class="file-count">${node.fileCount} file${node.fileCount === 1 ? "" : "s"}</span>
      </div>`;
  const filesOf = (node: FileTreeNode): string[] => (node.isDir ? node.children.flatMap(filesOf) : [node.path]);
  const rows = (nodes: FileTreeNode[], depth: number): string => nodes.map((node) => {
    if (node.isDir) return `${groupRow(node, depth, filesOf(node))}<div class="tree-children ac-files">${rows(node.children, depth + 1)}</div>`;
    const change = node.file!;
    const slash = node.name.lastIndexOf("/");
    const name = slash >= 0 ? node.name.slice(slash + 1) : node.name;
    const dir = slash >= 0 ? node.name.slice(0, slash) : "";
    return `<label class="file-node file-status-${change.status} ac-file" style="padding-left:${depth * 16 + 22}px" data-path="${escapeHtml(change.path)}">
        <input type="checkbox" class="ac-check" data-path="${escapeHtml(change.path)}"${checked.has(change.path) ? " checked" : ""}>
        <span class="file-icon">${getFileIcon(name)}</span>
        <span class="file-name">${escapeHtml(name)}</span>
        ${dir ? `<span class="file-dir-hint">${escapeHtml(dir)}</span>` : ""}
      </label>`;
  }).join("");
  let nodes = commitDialogGrouping.directory
    ? buildFileTree(changes)
    : changes.map((file): FileTreeNode => ({ name: file.path, path: file.path, isDir: false, children: [], file, fileCount: 0 }));
  if (commitDialogGrouping.module && changes.length > 0) {
    nodes = [{ name: repositoryName, path: "", isDir: true, isModule: true, children: nodes, fileCount: changes.length }];
  }
  tree.innerHTML = rows(nodes, 0);
  const select = (row: Element | null) => {
    tree.querySelectorAll(".ac-file.selected, .ac-group.selected").forEach((selected) => selected.classList.remove("selected"));
    row?.classList.add("selected");
  };
  tree.querySelectorAll<HTMLElement>(".ac-file").forEach((row) => row.addEventListener("click", (event) => {
    if ((event.target as HTMLElement).closest("input")) return;
    event.preventDefault();
    select(row);
    options.onSelectFile?.(row.dataset.path!);
  }));
  tree.querySelectorAll<HTMLElement>(".ac-group").forEach((group) => group.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    if (target.closest("input")) return;
    if (target.classList.contains("tree-toggle")) {
      setInclusionGroupExpanded(group, group.nextElementSibling?.classList.contains("hidden") === true);
      return;
    }
    // A group node selects its changes (VcsDataKeys.CHANGES of the selected node).
    select(group);
    options.onSelectGroup?.();
  }));
  tree.querySelectorAll<HTMLInputElement>(".ac-check").forEach((box) => {
    box.addEventListener("change", () => {
      if (box.checked) checked.add(box.dataset.path!);
      else checked.delete(box.dataset.path!);
      updateInclusionTree(tree, checked);
      options.onInclusion();
    });
  });
  tree.querySelectorAll<HTMLInputElement>(".ac-check-group").forEach((box) => {
    box.addEventListener("change", () => {
      for (const filePath of JSON.parse(box.dataset.paths ?? "[]") as string[]) {
        if (box.checked) checked.add(filePath);
        else checked.delete(filePath);
      }
      updateInclusionTree(tree, checked);
      options.onInclusion();
    });
  });
  tree.querySelectorAll<HTMLElement>(".ac-file").forEach((row) => row.classList.toggle("selected", row.dataset.path === options.selectedPath));
  updateInclusionTree(tree, checked);
}

/**
 * RollbackChangesDialog over the Commit Changes dialog (RollbackDialogAction): a LocalChangesBrowser
 * of every local change (toolbar Show Diff | Group By … Expand All / Collapse All), the selected
 * changes included; CommitLegendComponent under the tree; "Delete local copies of added files"
 * enabled with an added file included; Close / Rollback (enabled with something included).
 */
/** @param repository the Commit Changes dialog's repository (several roots). */
function showAutosquashRollbackDialog(changes: FileChange[], included: Set<string>, repositoryName: string, repository: { repositoryRoot?: string } = {}): void {
  const checked = new Set([...included].filter((filePath) => changes.some((change) => change.path === filePath)));
  const dialog = openIjDialog({
    id: "ij-autosquash-rollback-dialog",
    title: "Rollback Changes",
    width: 380,
    okLabel: "Rollback",
    cancelLabel: "Close",
    body: `<div class="ac-tree-toolbar" role="toolbar"><button class="icon-btn" id="ac-rollback-show-diff" title="Show Diff"><span class="codicon codicon-diff"></span></button><span class="toolbar-separator"></span><button class="icon-btn" id="ac-rollback-group-by" title="Group By" aria-haspopup="menu"><span class="codicon codicon-eye"></span></button><span class="files-toolbar-spacer"></span><button class="icon-btn" id="ac-rollback-expand-all" title="Expand All"><span class="codicon codicon-expand-all"></span></button><button class="icon-btn" id="ac-rollback-collapse-all" title="Collapse All"><span class="codicon codicon-collapse-all"></span></button></div>
      <div class="file-tree ac-tree ac-rollback-tree" id="ac-rollback-tree" role="tree" tabindex="0" aria-label="Changes"></div>
      <div class="ac-summary ac-rollback-legend" id="ac-rollback-legend"></div>
      <label class="dialog-checkbox"><input type="checkbox" id="ac-rollback-delete-added"> Delete local copies of added files</label>`,
    onOk: () => {
      const paths = changes.filter((change) => checked.has(change.path)).map((change) => change.path);
      if (paths.length === 0) return false;
      vscode.postMessage({ type: "autosquash-rollback", paths, deleteAdded: dialog.overlay.querySelector<HTMLInputElement>("#ac-rollback-delete-added")!.checked, ...repository });
    },
  });
  dialog.overlay.querySelector(".modal-dialog")?.classList.add("ac-rollback-dialog");
  const tree = dialog.overlay.querySelector<HTMLElement>("#ac-rollback-tree")!;
  const deleteAdded = dialog.overlay.querySelector<HTMLInputElement>("#ac-rollback-delete-added")!;
  // RollbackChangesDialog.inclusionListener: legend, "Delete local copies…" and the OK action.
  const update = () => {
    dialog.ok.disabled = checked.size === 0;
    deleteAdded.disabled = !changes.some((change) => change.status === "added" && checked.has(change.path));
    const legend = dialog.overlay.querySelector<HTMLElement>("#ac-rollback-legend")!;
    legend.innerHTML = commitLegendHtml(changes, checked);
    legend.hidden = legend.innerHTML === "";
  };
  let selectedPath: string | undefined;
  const render = () => {
    renderInclusionTree(tree, changes, checked, repositoryName, {
      selectedPath,
      onInclusion: update,
      onSelectFile: (filePath) => { selectedPath = filePath; },
      onSelectGroup: () => { selectedPath = undefined; },
    });
    update();
  };
  render();
  // ChangesTree.resetTreeState: with something included, nodes with nothing included are
  // collapsed and the first included file is selected.
  if (checked.size > 0) {
    tree.querySelectorAll<HTMLElement>(".ac-group").forEach((group) => {
      const box = group.querySelector<HTMLInputElement>(".ac-check-group");
      if (box && !box.checked && !box.indeterminate) setInclusionGroupExpanded(group, false);
    });
    selectedPath = changes.find((change) => checked.has(change.path))?.path;
    tree.querySelectorAll<HTMLElement>(".ac-file").forEach((row) => row.classList.toggle("selected", row.dataset.path === selectedPath));
  }
  dialog.overlay.querySelector("#ac-rollback-expand-all")?.addEventListener("click", () => tree.querySelectorAll(".ac-group").forEach((group) => setInclusionGroupExpanded(group, true)));
  dialog.overlay.querySelector("#ac-rollback-collapse-all")?.addEventListener("click", () => tree.querySelectorAll(".ac-group").forEach((group) => setInclusionGroupExpanded(group, false)));
  dialog.overlay.querySelector("#ac-rollback-group-by")?.addEventListener("click", (event) => showChangesGroupByMenu(event.currentTarget as HTMLElement, render));
  // ChangesBrowserBase.MyShowDiffAction: the selected change against HEAD.
  dialog.overlay.querySelector("#ac-rollback-show-diff")?.addEventListener("click", () => {
    const change = changes.find((candidate) => candidate.path === selectedPath);
    if (change) vscode.postMessage({ type: "diff-with-local", hash: "HEAD", filePath: change.oldPath ?? change.path, localPath: change.path, ...repository });
  });
  ijFocus(dialog.ok.disabled ? tree : dialog.ok);
}

/** Receives the interactive rebase dialog's selected commit changes. */
let rebaseCommitChangesLoaded: ((hash: string, commit: CommitInfo, files: FileChange[]) => void) | undefined;
function showInputDialog(options: {
  title: string;
  primaryLabel: string;
  fields: Array<{
    key: string;
    label: string;
    value?: string;
    placeholder?: string;
  }>;
}): Promise<Record<string, string> | null> {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.innerHTML = `
      <div class="modal-dialog" style="width:440px;max-width:calc(100vw - 24px)">
        <div class="modal-header"><span>${escapeHtml(options.title)}</span><button class="modal-close" id="generic-input-close">×</button></div>
        <div class="modal-body"><div class="dialog-stack">
          ${options.fields.map((field) => `<div><label class="dialog-label" for="generic-input-${escapeHtml(field.key)}">${escapeHtml(field.label)}</label><input class="dialog-input generic-dialog-input" id="generic-input-${escapeHtml(field.key)}" data-key="${escapeHtml(field.key)}" value="${escapeHtml(field.value || "")}" placeholder="${escapeHtml(field.placeholder || "")}"></div>`).join("")}
        </div></div>
        <div class="modal-footer"><button class="btn" id="generic-input-cancel">Cancel</button><button class="btn btn-primary" id="generic-input-confirm">${escapeHtml(options.primaryLabel)}</button></div>
      </div>`;
    document.body.appendChild(overlay);
    let settled = false;
    const finish = (value: Record<string, string> | null) => {
      if (settled) return;
      settled = true;
      overlay.remove();
      resolve(value);
    };
    overlay.querySelector("#generic-input-close")?.addEventListener("click", () => finish(null));
    overlay.querySelector("#generic-input-cancel")?.addEventListener("click", () => finish(null));
    overlay.querySelector("#generic-input-confirm")?.addEventListener("click", () => {
      const result: Record<string, string> = {};
      overlay.querySelectorAll<HTMLInputElement>(".generic-dialog-input").forEach((input) => {
        result[input.dataset.key || ""] = input.value.trim();
      });
      if (options.fields.some((field) => !result[field.key])) {
        const missing = options.fields.find((field) => !result[field.key]);
        overlay.querySelector<HTMLInputElement>(`[data-key="${CSS.escape(missing?.key || "")}"]`)?.focus();
        return;
      }
      finish(result);
    });
  });
}

/**
 * GitConfigureRemotesDialog ("Git Remotes"): the Name / URL table with the + − ✎ toolbar
 * (ToolbarDecorator) and OK. Add and Edit use GitDefineRemoteDialog; Remove asks
 * remotes.dialog.remove.remote.title / message.
 */
let selectedRemoteName = "";
function showRemotesDialog(): void {
  removeContextMenu();
  document.getElementById("remote-dialog")?.remove();
  if (!state.remotes.some((remote) => remote.name === selectedRemoteName)) selectedRemoteName = state.remotes[0]?.name ?? "";
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "remote-dialog";
  overlay.innerHTML = `
    <div class="modal-dialog ij-dialog" style="width:640px;max-width:calc(100vw - 24px)" role="dialog" aria-modal="true" aria-labelledby="remote-dialog-title">
      <div class="modal-header"><span id="remote-dialog-title">Git Remotes</span><button class="modal-close" id="btn-close-remotes" aria-label="Close">×</button></div>
      <div class="modal-body">
        <div class="ij-table-panel">
          <div class="ij-table-toolbar" role="toolbar">
            <button class="icon-btn" id="btn-add-remote" title="Add"><span class="codicon codicon-add"></span></button>
            <button class="icon-btn" id="btn-remove-remote" title="Remove" ${selectedRemoteName ? "" : "disabled"}><span class="codicon codicon-remove"></span></button>
            <button class="icon-btn" id="btn-edit-remote" title="Edit" ${selectedRemoteName ? "" : "disabled"}><span class="codicon codicon-edit"></span></button>
          </div>
          <table class="ij-table" role="grid">
            <thead><tr><th>Name</th><th>URL</th></tr></thead>
            <tbody>
              ${state.remotes.map((remote) => `
                <tr class="${remote.name === selectedRemoteName ? "selected" : ""}" data-remote-name="${escapeHtml(remote.name)}" tabindex="-1">
                  <td>${escapeHtml(remote.name)}</td>
                  <td title="${escapeHtml(remote.pushUrl && remote.pushUrl !== remote.fetchUrl ? `${remote.fetchUrl}\n${remote.pushUrl}` : remote.fetchUrl)}">${escapeHtml(remote.fetchUrl)}</td>
                </tr>`).join("")}
            </tbody>
          </table>
        </div>
      </div>
      <div class="modal-footer"><span class="ij-footer-spacer"></span><button class="btn btn-primary" id="btn-ok-remotes">OK</button></div>
    </div>
  `;
  document.body.appendChild(overlay);
  const close = () => closeRemotesDialog();
  overlay.querySelector("#btn-close-remotes")?.addEventListener("click", close);
  overlay.querySelector("#btn-ok-remotes")?.addEventListener("click", close);
  overlay.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !document.getElementById("generic-input-dialog")) close();
  });
  overlay.querySelectorAll<HTMLElement>("tr[data-remote-name]").forEach((row) => {
    row.addEventListener("click", () => {
      selectedRemoteName = row.dataset.remoteName || "";
      showRemotesDialog();
    });
    row.addEventListener("dblclick", () => openEditRemoteDialog(row.dataset.remoteName || ""));
  });
  overlay.querySelector("#btn-add-remote")?.addEventListener("click", async () => {
    // GitDefineRemoteDialog: remotes.define.remote, "Name:", "URL:".
    const values = await showInputDialog({
      title: "Define Remote",
      primaryLabel: "OK",
      fields: [
        { key: "name", label: "Name:", value: state.remotes.some((remote) => remote.name === "origin") ? "" : "origin" },
        { key: "url", label: "URL:" },
      ],
    });
    if (!values) return;
    const name = values.name.trim();
    const url = values.url.trim();
    if (name && url && !state.remotes.some((remote) => remote.name === name)) vscode.postMessage({ type: "add-remote", name, url });
  });
  overlay.querySelector("#btn-edit-remote")?.addEventListener("click", () => {
    if (selectedRemoteName) openEditRemoteDialog(selectedRemoteName);
  });
  overlay.querySelector("#btn-remove-remote")?.addEventListener("click", () => {
    const name = selectedRemoteName;
    if (!name) return;
    openIjDialog({
      id: "ij-remove-remote-dialog",
      title: "Remove Remote",
      width: 380,
      okLabel: "Remove",
      body: `<div class="ij-message-text">Remove remote ${escapeHtml(name)}?</div>`,
      onOk: () => {
        vscode.postMessage({ type: "remove-remote", name });
      },
    });
  });
}

// ── Feature 13: Branch Tracking Progress ──

/**
 * GitIncomingOutgoingUi: incoming (blue) and outgoing (green) counters right
 * after the branch name, shrunk to "99+".
 */
function renderTrackingProgress(branch: BranchInfo): string {
  if (!branch.upstream) return "";
  const incoming = branch.behind || 0;
  const outgoing = branch.ahead || 0;
  if (incoming === 0 && outgoing === 0) return "";
  const shrink = (count: number) => (count > 99 ? "99+" : String(count));
  return `<span class="branch-inout">${
    incoming ? `<span class="inout-incoming"><span class="codicon codicon-call-incoming" aria-hidden="true"></span>${shrink(incoming)}</span>` : ""
  }${
    outgoing ? `<span class="inout-outgoing"><span class="codicon codicon-call-outgoing" aria-hidden="true"></span>${shrink(outgoing)}</span>` : ""
  }</span>`;
}

/** GitInOutCountersInProject.calcTooltip (single repository). */
function getTrackingTooltip(branch: BranchInfo): string {
  if (!branch.upstream) return "";
  const incoming = branch.behind || 0;
  const outgoing = branch.ahead || 0;
  const commits = (count: number) => (count === 1 ? "commit" : "commits");
  if (incoming && outgoing) return `${incoming} incoming and ${outgoing} outgoing commits`;
  if (incoming) return `${incoming} incoming ${commits(incoming)}`;
  if (outgoing) return `${outgoing} outgoing ${commits(outgoing)}`;
  return "";
}

/** Where the tab actions dropdown opens once its items are known. */
let tabActionsAnchor: { x: number; y: number } | null = null;

function showLogTabActions(anchor: { x: number; y: number }, historyFile?: string): void {
  showContextMenu(anchor.x, anchor.y, [
    { label: "Open New Git Log Editor Tab", icon: "window", action: () => vscode.postMessage({ type: "open-log-editor-tab" }) },
    ...(historyFile ? [{ label: `Show History for ${historyFile}`, icon: "history", action: () => vscode.postMessage({ type: "show-active-file-history" }) }] : []),
    // VcsShowConsoleTabAction: only while the Console tab is closed.
    ...(state.consoleTabOpen ? [] : [{
      label: "Show VCS Console Tab",
      action: () => {
        // VcsConsoleTabService.showConsoleTabAndScrollToTheEnd
        state.consoleTabOpen = true;
        state.activeTab = "console";
        vscode.postMessage({ type: "fetch-console-log" });
        render();
      },
    }]),
    { kind: "separator" as const },
    { label: "Settings", action: () => showLogSettingsDialog() },
  ]);
}

// ── GPG Config Info Dialog ──

/**
 * GitGpgConfigDialog ("Configure GPG Key"): "Sign commits with GPG key:" and, indented, the
 * signing keys; an error row when GPG cannot run or has no key; "Synced with gitconfig" in the
 * south panel; OK writes the repository config (writeGitGpgConfig).
 */
function showGpgConfigInfo(
  signCommits: boolean,
  signingKey: string,
  keys: Array<{ id: string; description?: string }> = [],
  keysError?: string,
): void {
  document.getElementById("ij-gpg-dialog")?.remove();
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "ij-gpg-dialog";
  const options = keys.map((key) => `<option value="${escapeHtml(key.id)}"${key.id === signingKey ? " selected" : ""}>${escapeHtml(key.id)}${key.description ? ` ${escapeHtml(key.description)}` : ""}</option>`);
  // RepoConfig.key: a configured key that is not listed stays selectable.
  if (signingKey && !keys.some((key) => key.id === signingKey)) options.unshift(`<option value="${escapeHtml(signingKey)}" selected>${escapeHtml(signingKey)}</option>`);
  overlay.innerHTML = `
    <div class="modal-dialog ij-dialog gpg-dialog" role="dialog" aria-modal="true" aria-labelledby="gpg-title">
      <div class="modal-header">
        <span id="gpg-title">Configure GPG Key</span>
        <button class="modal-close" id="btn-close-gpg" aria-label="Close">×</button>
      </div>
      <div class="modal-body">
        <div class="dialog-stack">
          <label class="dialog-checkbox"><input type="checkbox" id="gpg-sign-commits" ${signCommits && (signingKey || keys.length) ? "checked" : ""}> Sign commits with GPG key:</label>
          <div class="gpg-key-row"><select id="gpg-signing-key" class="ij-input ij-select">${options.join("")}</select></div>
          <div class="ij-validation" id="gpg-error" role="alert"${keysError ? "" : " hidden"}>${escapeHtml(keysError ?? "")}</div>
        </div>
      </div>
      <div class="modal-footer">
        <span class="gpg-synced">Synced with gitconfig</span>
        <span class="ij-footer-spacer"></span>
        <button class="btn" id="btn-cancel-gpg">Cancel</button>
        <button class="btn btn-primary" id="btn-save-gpg">OK</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  const checkBox = overlay.querySelector<HTMLInputElement>("#gpg-sign-commits")!;
  const select = overlay.querySelector<HTMLSelectElement>("#gpg-signing-key")!;
  const ok = overlay.querySelector<HTMLButtonElement>("#btn-save-gpg")!;
  // updatePresentation: the key list follows the checkbox; OK needs a key when signing.
  const update = () => {
    select.disabled = !checkBox.checked;
    ok.disabled = checkBox.checked && !select.value;
  };
  checkBox.addEventListener("change", update);
  update();
  const close = () => overlay.remove();
  ok.addEventListener("click", () => {
    if (ok.disabled) return;
    vscode.postMessage({ type: "write-gpg-config", key: checkBox.checked ? select.value : null });
    close();
  });
  overlay.querySelector("#btn-cancel-gpg")?.addEventListener("click", close);
  overlay.querySelector("#btn-close-gpg")?.addEventListener("click", close);
  checkBox.focus();
}

// Preserve form drafts when background repository refreshes update a manager.
function preserveManagerDraft(id: string): () => void {
  const previous = document.getElementById(id);
  const inputs = previous
    ? Array.from(previous.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select"))
        .map((input) => ({ id: input.id, value: input.value }))
    : [];
  return () => {
    const next = document.getElementById(id);
    for (const input of inputs) {
      const target = next?.querySelector<HTMLInputElement | HTMLSelectElement>(`#${CSS.escape(input.id)}`);
      if (target) target.value = input.value;
    }
  };
}

// ── Submodules Info Dialog ──

function showSubmodulesInfo(
  submodules: { path: string; hash: string; name: string }[],
): void {
  const restoreDraft = preserveManagerDraft("submodules-dialog");
  document.getElementById("submodules-dialog")?.remove();
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = "submodules-dialog";
  overlay.innerHTML = `
    <div class="modal-dialog" style="width:500px;max-height:400px">
      <div class="modal-header">
        <span>Submodules (${submodules.length})</span>
        <button class="modal-close" id="btn-close-submodules">×</button>
      </div>
      <div class="modal-body">
        <div class="dialog-stack">
          <div>
            <div class="dialog-section-title"><span>Add Submodule</span></div>
            <div class="dialog-cols">
              <div class="dialog-col"><label class="dialog-label" for="submodule-url">Repository URL</label><input class="dialog-input" id="submodule-url" placeholder="https://… or git@…"></div>
              <div class="dialog-col"><label class="dialog-label" for="submodule-path">Path (optional)</label><input class="dialog-input" id="submodule-path" placeholder="vendor/module"></div>
            </div>
            <button class="btn" id="btn-add-submodule" style="margin-top:8px">Add Submodule</button>
          </div>
          <div>
            <div class="dialog-section-title">
              <span>Submodules</span>
              <span class="accent-count">${submodules.length}</span>
            </div>
            ${
              submodules.length === 0
                ? '<div class="empty-state" style="padding:14px;border:1px solid var(--ig-border-soft);border-radius:4px">No submodules found</div>'
                : `<div class="dialog-list">
                    ${submodules
                      .map(
                        (s) => `
                      <div class="dialog-list-row">
                        <span class="dialog-list-text">${escapeHtml(s.name)}</span>
                        <span class="dialog-list-hash">${s.hash.substring(0, 8)}</span>
                      </div>
                    `,
                      )
                      .join("")}
                  </div>`
            }
          </div>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-primary" id="btn-update-submodules">Update All</button>
        <button class="btn" id="btn-sync-submodules">Sync</button>
        <button class="btn" id="btn-close-submodules2">Close</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  restoreDraft();

  document
    .getElementById("btn-add-submodule")
    ?.addEventListener("click", () => {
      const url = (document.getElementById("submodule-url") as HTMLInputElement)?.value.trim();
      const path = (document.getElementById("submodule-path") as HTMLInputElement)?.value.trim();
      if (!url) {
        (document.getElementById("submodule-url") as HTMLInputElement)?.focus();
        return;
      }
      vscode.postMessage({ type: "submodule-add", url, path: path || undefined });
      overlay.remove();
    });
  document
    .getElementById("btn-update-submodules")
    ?.addEventListener("click", () => {
      vscode.postMessage({ type: "submodule-update", init: true });
      overlay.remove();
    });
  document
    .getElementById("btn-sync-submodules")
    ?.addEventListener("click", () => {
      vscode.postMessage({ type: "submodule-sync" });
      overlay.remove();
    });
  document
    .getElementById("btn-close-submodules")
    ?.addEventListener("click", () => overlay.remove());
  document
    .getElementById("btn-close-submodules2")
    ?.addEventListener("click", () => overlay.remove());
}

// ── Worktrees tab (GitWorktreesTabPanel) ──

/**
 * GitWorktreesTabPanel: Git.WorkingTrees.ToolwindowGroup.Toolbar on the left (New Worktree…,
 * Refresh, Delete…, Prune) and the list (GitWorkingTreeRowComponent: a check for the current
 * worktree, the folder name — bold for the main one — with Locked / Prunable, then the branch).
 * Double click opens a worktree; the context menu is Git.WorkingTrees.ToolwindowGroup.Popup.
 */
function renderWorktreesTab(): void {
  const container = document.getElementById("worktrees-panel");
  if (!container || state.activeTab !== "worktrees") return;
  const worktrees = state.worktreesList;
  if (!worktrees.some((worktree) => worktree.path === state.selectedWorktree)) {
    state.selectedWorktree = worktrees.find((worktree) => !worktree.current)?.path ?? worktrees[0]?.path ?? "";
  }
  const selected = worktrees.find((worktree) => worktree.path === state.selectedWorktree);
  const name = (worktree: WorktreeInfo) => worktree.path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || worktree.path;
  // RemoveWorkingTreeAction: neither the current nor the main worktree.
  const canDelete = (worktree?: WorktreeInfo) => !!worktree && !worktree.current && !worktree.isMain;
  const linked = worktrees.filter((worktree) => !worktree.isMain);
  container.innerHTML = `
    <div class="worktrees-toolbar" role="toolbar" aria-orientation="vertical" aria-label="Worktrees actions">
      <button class="icon-btn" data-wt-action="new" title="New Worktree…"><span class="codicon codicon-add"></span></button>
      <button class="icon-btn" data-wt-action="refresh" title="Refresh"><span class="codicon codicon-refresh"></span></button>
      <button class="icon-btn" data-wt-action="delete" title="Delete…" ${canDelete(selected) ? "" : "disabled"}><span class="codicon codicon-trash"></span></button>
      <button class="icon-btn" data-wt-action="prune" title="Prune&#10;Remove Git records for worktrees whose directories no longer exist" ${worktrees.some((worktree) => worktree.prunable) ? "" : "disabled"}><span class="codicon codicon-clear-all"></span></button>
    </div>
    <div class="worktrees-list" role="listbox" tabindex="0" aria-label="Worktrees">
      ${worktrees.map((worktree) => `
        <div class="worktree-row${worktree.path === state.selectedWorktree ? " selected" : ""}${worktree.prunable ? " prunable" : ""}" role="option" aria-selected="${worktree.path === state.selectedWorktree}" data-worktree="${escapeHtml(worktree.path)}" title="${escapeHtml(worktree.path)}">
          <span class="worktree-current codicon ${worktree.current ? "codicon-check" : "codicon-blank"}"></span>
          <span class="worktree-lines">
            <span class="worktree-name-line"><span class="worktree-name${worktree.isMain ? " main" : ""}">${escapeHtml(name(worktree))}</span>${worktree.locked ? '<span class="codicon codicon-lock worktree-status" title="Locked"></span>' : ""}${worktree.prunable ? '<span class="worktree-status-text">Prunable</span>' : ""}</span>
            <span class="worktree-branch-line"><span class="codicon codicon-git-branch"></span>${escapeHtml(worktree.branch || (worktree.detached ? "<detached>" : ""))}</span>
          </span>
        </div>`).join("")}
      ${linked.length === 0 ? `
        <div class="worktrees-empty">
          <div>No linked worktrees</div>
          <button type="button" class="link-button" data-wt-action="new">Create worktree…</button>
        </div>` : ""}
    </div>`;
  const run = (action: string, worktree = selected) => {
    switch (action) {
      case "new":
        vscode.postMessage({ type: "new-worktree-from-ref", ref: "" });
        break;
      case "refresh":
        vscode.postMessage({ type: "fetch-worktrees" });
        break;
      case "delete":
        if (canDelete(worktree)) vscode.postMessage({ type: "worktree-remove", path: worktree!.path });
        break;
      case "prune":
        vscode.postMessage({ type: "worktree-prune" });
        break;
      case "open":
        // OpenWorkingTreeAction: not for the current worktree.
        if (worktree && !worktree.current) vscode.postMessage({ type: "open-worktree", path: worktree.path });
        break;
    }
  };
  container.querySelectorAll<HTMLElement>("[data-wt-action]").forEach((button) => {
    button.addEventListener("click", () => run(button.dataset.wtAction!));
  });
  const list = container.querySelector<HTMLElement>(".worktrees-list")!;
  const worktreeOf = (element: HTMLElement | null) => {
    const row = element?.closest<HTMLElement>("[data-worktree]");
    return row ? worktrees.find((worktree) => worktree.path === row.dataset.worktree) : undefined;
  };
  const select = (worktree: WorktreeInfo | undefined) => {
    if (!worktree || worktree.path === state.selectedWorktree) return;
    state.selectedWorktree = worktree.path;
    renderWorktreesTab();
    container.querySelector<HTMLElement>(".worktrees-list")?.focus();
  };
  list.addEventListener("click", (event) => select(worktreeOf(event.target as HTMLElement)));
  list.addEventListener("dblclick", (event) => run("open", worktreeOf(event.target as HTMLElement)));
  list.addEventListener("contextmenu", (event) => {
    const worktree = worktreeOf(event.target as HTMLElement);
    if (!worktree) return;
    event.preventDefault();
    select(worktree);
    // GitToggleLockWorkingTreeAction: Lock / Unlock (the main worktree cannot be locked).
    showContextMenu(event.clientX, event.clientY, [
      { label: "Open Worktree", disabled: !!worktree.current, action: () => run("open", worktree) },
      {
        label: worktree.locked ? "Unlock" : "Lock",
        disabled: !!worktree.isMain,
        action: () => vscode.postMessage({ type: "worktree-lock", path: worktree.path, lock: !worktree.locked }),
      },
      { kind: "separator" },
      { label: "Delete…", disabled: !canDelete(worktree), action: () => run("delete", worktree) },
    ]);
  });
  list.addEventListener("keydown", (event) => {
    const index = worktrees.findIndex((worktree) => worktree.path === state.selectedWorktree);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      select(worktrees[Math.max(0, Math.min(worktrees.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)))]);
    } else if (event.key === "Enter") {
      run("open");
    } else if (event.key === "Delete" || event.key === "Backspace") {
      run("delete");
    }
  });
}

// ── Saved Filters ──

function renderSavedFilters(
  filters: { name: string; filter: LogFilter }[],
): void {
  const container = document.getElementById("saved-filters-list");
  if (!container) return;
  container.innerHTML = filters
    .map(
      (f) => `
    <div class="saved-filter-item" style="display:flex;justify-content:space-between;align-items:center;padding:2px 4px">
      <span class="saved-filter-name" data-filter="${escapeHtml(encodeURIComponent(JSON.stringify(f.filter)))}" role="button" tabindex="0">${escapeHtml(f.name)}</span>
      <button class="btn-delete-filter" data-name="${escapeHtml(f.name)}" aria-label="Delete saved filter ${escapeHtml(f.name)}" style="opacity:0.5;cursor:pointer;border:none;background:none;color:inherit">×</button>
    </div>
  `,
    )
    .join("");

  container.querySelectorAll(".saved-filter-name").forEach((el) => {
    el.addEventListener("click", () => {
      const encoded = (el as HTMLElement).dataset.filter || "";
      const filterData = JSON.parse(decodeURIComponent(encoded || "%7B%7D"));
      state.filter = normalizeLogFilter({ ...state.filter, ...filterData });
      vscode.postMessage({ type: "fetch-log", filter: state.filter });
      render();
    });
    el.addEventListener("keydown", (rawEvent) => {
      const event = rawEvent as KeyboardEvent;
      if (event.key !== "Enter" && event.key !== " ") return;
      (el as HTMLElement).click();
      event.preventDefault();
    });
  });
  container.querySelectorAll(".btn-delete-filter").forEach((el) => {
    el.addEventListener("click", () => {
      const name = (el as HTMLElement).dataset.name!;
      vscode.postMessage({ type: "delete-saved-filter", name });
    });
  });
}

// ── Cherry-Pick Highlight ──

function showCherryBranchPicker(branchNames: string[]): void {
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal-dialog" style="width:360px">
      <div class="modal-header">
        <span>Highlight Cherry-Picked Commits</span>
        <button class="modal-close" id="btn-close-cherry-picker">×</button>
      </div>
      <div class="modal-body">
        <div class="dialog-stack">
          <div>
            <label class="dialog-label" for="cherry-branch-select">Compare current branch against</label>
            <select id="cherry-branch-select" class="dialog-input">
              ${branchNames.map((b) => `<option value="${escapeHtml(b)}">${escapeHtml(b)}</option>`).join("")}
            </select>
            <div class="dialog-hint">Commits already cherry-picked from the selected branch will be highlighted in the log.</div>
          </div>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn" id="btn-cancel-cherry">Cancel</button>
        <button class="btn btn-primary" id="btn-apply-cherry">Highlight</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  document.getElementById("btn-close-cherry-picker")?.addEventListener("click", close);
  document.getElementById("btn-cancel-cherry")?.addEventListener("click", close);
  document.getElementById("btn-apply-cherry")?.addEventListener("click", () => {
    const branch = (document.getElementById("cherry-branch-select") as HTMLSelectElement).value;
    state.cherryHighlightEnabled = true;
    state.cherryHighlightBranch = branch;
    vscode.postMessage({ type: "fetch-cherry-picked", compareBranch: branch });
    close();
    render(); // re-render toolbar to show active state
  });
}

// ── IntelliJ Git dialogs (GitTagDialog, GitResetDialog, GitNewBranchDialog,
//    GitMergeDialog, GitPullDialog, GitRebaseDialog) ──

/**
 * Initial focus of a DialogWrapper's preferred component. Runs after the
 * global modal handler, which focuses the first focusable control.
 */
function ijFocus(element: HTMLElement | null, select = false): void {
  setTimeout(() => {
    element?.focus();
    if (select && element instanceof HTMLInputElement) element.select();
  }, 0);
}

type IjDialog = {
  overlay: HTMLElement;
  ok: HTMLButtonElement;
  close: () => void;
  /** DialogWrapper validation text under the form; empty clears it. */
  setError: (message: string) => void;
};

/** A DialogWrapper: title, center panel, [OK] [Cancel], Enter = OK, Esc = Cancel. */
function openIjDialog(options: {
  id: string;
  title: string;
  width?: number;
  body: string;
  okLabel: string;
  /** The cancel button's text ("Close" in RollbackChangesDialog). */
  cancelLabel?: string;
  /** Extra south-panel component, e.g. GitMergeDialog's "Modify options" link. */
  footerExtra?: string;
  /** Return false to keep the dialog open (validation failed). */
  onOk: () => boolean | void;
}): IjDialog {
  removeContextMenu();
  document.getElementById(options.id)?.remove();
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.id = options.id;
  overlay.innerHTML = `
    <div class="modal-dialog ij-dialog" style="width:${options.width ?? 460}px;max-width:calc(100vw - 24px)" role="dialog" aria-modal="true" aria-labelledby="${options.id}-title">
      <div class="modal-header"><span id="${options.id}-title">${escapeHtml(options.title)}</span><button class="modal-close" data-ij-close aria-label="Close">×</button></div>
      <div class="modal-body">${options.body}<div class="ij-validation" data-ij-validation role="alert"></div></div>
      <div class="modal-footer">${options.footerExtra ?? ""}<span class="ij-footer-spacer"></span><button class="btn" data-ij-close>${escapeHtml(options.cancelLabel ?? "Cancel")}</button><button class="btn btn-primary" data-ij-ok>${escapeHtml(options.okLabel)}</button></div>
    </div>`;
  document.body.appendChild(overlay);
  const ok = overlay.querySelector<HTMLButtonElement>("[data-ij-ok]")!;
  const validation = overlay.querySelector<HTMLElement>("[data-ij-validation]")!;
  const close = () => overlay.remove();
  overlay.querySelectorAll("[data-ij-close]").forEach((button) => button.addEventListener("click", close));
  overlay.addEventListener("keydown", (event) => {
    const target = event.target as HTMLElement;
    if (event.key === "Escape") {
      if (overlay.querySelector(".ij-options-popup")) {
        overlay.querySelector(".ij-options-popup")?.remove();
      } else {
        close();
      }
      event.stopPropagation();
    } else if (
      event.key === "Enter" &&
      !(target instanceof HTMLTextAreaElement && !(event.metaKey || event.ctrlKey)) &&
      !(target instanceof HTMLButtonElement) &&
      !target.closest(".ij-options-popup")
    ) {
      event.preventDefault();
      ok.click();
    }
  });
  ok.addEventListener("click", () => {
    if (ok.disabled) return;
    if (options.onOk() !== false) close();
  });
  return {
    overlay,
    ok,
    close,
    setError: (message: string) => {
      validation.textContent = message;
    },
  };
}

/**
 * "Update Project" (UpdateOptionsDialog with GitUpdateOptionsPanel): the
 * update method, remembered as GitVcsSettings.updateMethod, and
 * "Don't show again" (VcsConfiguration.StandardOption.UPDATE).
 */
function showUpdateProjectDialog(method: "merge" | "rebase"): void {
  let answered = false;
  const answer = (msg: WebviewToExtensionMessage) => {
    if (answered) return;
    answered = true;
    vscode.postMessage(msg);
  };
  // settings.git.update.method.merge.description / .rebase.description
  const dialog = openIjDialog({
    id: "ij-update-project-dialog",
    title: "Update Project",
    width: 420,
    okLabel: "OK",
    body: `
      <div class="ij-update-methods" role="radiogroup" aria-label="Update method">
        <label class="dialog-checkbox"><input type="radio" name="ij-update-method" value="merge" ${method === "merge" ? "checked" : ""}> Merge incoming changes into the current branch</label>
        <label class="dialog-checkbox"><input type="radio" name="ij-update-method" value="rebase" ${method === "rebase" ? "checked" : ""}> Rebase the current branch on top of incoming changes</label>
      </div>`,
    // update.checkbox.don.t.show.again
    footerExtra: '<label class="dialog-checkbox"><input type="checkbox" id="ij-update-dont-show"> Don\'t show again</label>',
    onOk: () => {
      const picked = dialog.overlay.querySelector<HTMLInputElement>('input[name="ij-update-method"]:checked')?.value === "rebase" ? "rebase" : "merge";
      answer({
        type: "update-project-options",
        method: picked,
        dontShowAgain: dialog.overlay.querySelector<HTMLInputElement>("#ij-update-dont-show")?.checked === true,
      });
    },
  });
  const cancel = () => answer({ type: "update-project-options" });
  dialog.overlay.querySelectorAll("[data-ij-close]").forEach((button) => button.addEventListener("click", cancel));
  dialog.overlay.addEventListener("keydown", (event) => {
    if (event.key === "Escape") cancel();
  });
  ijFocus(dialog.ok);
}

/**
 * VcsLogConfigurable (Settings ▸ Version Control ▸ Log): View Options with the presentation
 * check boxes, the diff preview and Visible Columns; File History with the details panel and
 * its diff preview. Indexing and the diff preview location have no counterpart here (the
 * preview is an editor tab), so they are not shown.
 */
function showLogSettingsDialog(): void {
  const box = (id: string, label: string, checked: boolean) =>
    `<label class="dialog-checkbox"><input type="checkbox" id="${id}" ${checked ? "checked" : ""}> ${escapeHtml(label)}</label>`;
  const dialog = openIjDialog({
    id: "ij-log-settings-dialog",
    title: "Settings",
    width: 560,
    okLabel: "OK",
    body: `
      <div class="log-settings-breadcrumb">Version Control <span class="codicon codicon-chevron-right"></span> Log</div>
      <div class="log-settings-group">
        <div class="ij-titled-separator">View Options</div>
        ${box("ls-compact-refs", "Show only the first reference for a commit in the table", state.compactRefs)}
        ${box("ls-tag-names", "Show tag names in the table", state.showTagNames)}
        ${box("ls-commit-date", "Show the time when the change was committed rather than authored", state.preferCommitDate)}
        ${box("ls-labels-left", "Show references on the left of commit message", state.labelsLeftAligned)}
        ${box("ls-changes-parents", "Display changes to each merged commit separately", state.showChangesFromParents)}
        ${box("ls-diff-preview", "Show the diff preview panel", state.logDiffPreview)}
        <div class="ij-titled-separator log-settings-subgroup">Visible Columns</div>
        <div class="log-settings-indent">
          ${box("ls-col-author", "Author", state.showAuthorColumn)}
          ${box("ls-col-hash", "Hash", state.showHashColumn)}
          ${box("ls-col-date", "Date", state.showDateColumn)}
        </div>
      </div>
      <div class="log-settings-group">
        <div class="ij-titled-separator">File History</div>
        ${box("ls-history-details", "Display details panel", state.historyDetailsVisible)}
        ${box("ls-history-diff-preview", "Show the diff preview panel", state.historyDiffPreview)}
      </div>`,
    onOk: () => apply(),
  });
  const checked = (id: string) => dialog.overlay.querySelector<HTMLInputElement>(`#${id}`)?.checked === true;
  const values = () => ({
    compactRefs: checked("ls-compact-refs"),
    showTagNames: checked("ls-tag-names"),
    preferCommitDate: checked("ls-commit-date"),
    labelsLeftAligned: checked("ls-labels-left"),
    showChangesFromParents: checked("ls-changes-parents"),
    logDiffPreview: checked("ls-diff-preview"),
    showAuthorColumn: checked("ls-col-author"),
    showHashColumn: checked("ls-col-hash"),
    showDateColumn: checked("ls-col-date"),
    historyDetailsVisible: checked("ls-history-details"),
    historyDiffPreview: checked("ls-history-diff-preview"),
  });
  const modified = () => Object.entries(values()).some(([key, value]) => (state as Record<string, unknown>)[key] !== value);
  // BoundConfigurable: Apply is enabled while the page differs from the settings.
  const applyButton = document.createElement("button");
  applyButton.className = "btn";
  applyButton.textContent = "Apply";
  applyButton.disabled = true;
  dialog.ok.before(applyButton);
  const apply = () => {
    const next = values();
    const previewShown = isDiffPreviewShown();
    Object.assign(state, next);
    persistUiState();
    render();
    if (!previewShown && isDiffPreviewShown()) showDiffPreview();
    applyButton.disabled = true;
  };
  applyButton.addEventListener("click", () => {
    apply();
    dialog.ok.focus();
  });
  dialog.overlay.addEventListener("change", () => (applyButton.disabled = !modified()));
  ijFocus(dialog.overlay.querySelector<HTMLElement>("#ls-compact-refs"));
}

/** A <datalist> for ComboBoxWithAutoCompletion-like reference fields. */
function ijDatalist(id: string, values: string[]): string {
  return `<datalist id="${id}">${[...new Set(values)].map((value) => `<option value="${escapeHtml(value)}"></option>`).join("")}</datalist>`;
}

type IjOption = { flag: string; description: string };

/**
 * GitOptionsPanel + GitOptionsPopupBuilder: selected flags as removable
 * chips and a "Modify options" link listing every option; options that are
 * incompatible with the selection are disabled.
 */
function setupIjOptions(
  dialog: IjDialog,
  config: {
    popupTitle: string;
    options: IjOption[];
    selected: Set<string>;
    isEnabled: (flag: string) => boolean;
    /** Flags shown as chips (GitRebaseDialog hides --onto and the branch switch). */
    isChip?: (flag: string) => boolean;
    onChange: () => void;
  },
): void {
  const chips = dialog.overlay.querySelector<HTMLElement>("[data-ij-options]");
  const link = dialog.overlay.querySelector<HTMLButtonElement>("[data-ij-modify]");
  const renderChips = () => {
    if (!chips) return;
    const shown = config.options.filter((option) => config.selected.has(option.flag) && (config.isChip?.(option.flag) ?? true));
    chips.hidden = shown.length === 0;
    chips.innerHTML = shown
      .map((option) => `<span class="ij-option-chip" title="${escapeHtml(option.description)}">${escapeHtml(option.flag)}<button type="button" class="ij-option-remove" data-flag="${escapeHtml(option.flag)}" aria-label="Remove ${escapeHtml(option.flag)}"><span class="codicon codicon-close"></span></button></span>`)
      .join("");
    chips.querySelectorAll<HTMLButtonElement>(".ij-option-remove").forEach((button) => {
      button.addEventListener("click", () => {
        config.selected.delete(button.dataset.flag!);
        renderChips();
        config.onChange();
      });
    });
  };
  const closePopup = () => dialog.overlay.querySelector(".ij-options-popup")?.remove();
  link?.addEventListener("click", (event) => {
    event.stopPropagation();
    if (dialog.overlay.querySelector(".ij-options-popup")) {
      closePopup();
      return;
    }
    const popup = document.createElement("div");
    popup.className = "ij-options-popup";
    popup.setAttribute("role", "menu");
    popup.innerHTML = `
      <div class="ij-options-popup-title">${escapeHtml(config.popupTitle)}</div>
      ${config.options
        .map((option) => {
          const checked = config.selected.has(option.flag);
          const enabled = checked || config.isEnabled(option.flag);
          return `<button type="button" class="ij-options-item${checked ? " checked" : ""}" role="menuitemcheckbox" aria-checked="${checked}" data-flag="${escapeHtml(option.flag)}" ${enabled ? "" : "disabled"}>
            <span class="codicon ${checked ? "codicon-check" : "codicon-blank"}"></span>
            <span class="ij-options-flag">${escapeHtml(option.flag)}</span>
            <span class="ij-options-description">${escapeHtml(option.description)}</span>
          </button>`;
        })
        .join("")}`;
    dialog.overlay.querySelector(".modal-dialog")!.appendChild(popup);
    const linkRect = link.getBoundingClientRect();
    const dialogRect = dialog.overlay.querySelector(".modal-dialog")!.getBoundingClientRect();
    // GitOptionsPopupBuilder shows the list under the link.
    popup.style.left = `${Math.max(0, linkRect.left - dialogRect.left)}px`;
    popup.style.top = `${linkRect.bottom - dialogRect.top + 4}px`;
    popup.querySelectorAll<HTMLButtonElement>(".ij-options-item").forEach((item) => {
      item.addEventListener("click", () => {
        const flag = item.dataset.flag!;
        if (config.selected.has(flag)) config.selected.delete(flag);
        else config.selected.add(flag);
        closePopup();
        renderChips();
        config.onChange();
      });
      item.addEventListener("keydown", (keyEvent) => {
        const items = [...popup.querySelectorAll<HTMLButtonElement>(".ij-options-item:not([disabled])")];
        const index = items.indexOf(item);
        if (keyEvent.key === "ArrowDown" || keyEvent.key === "ArrowUp") {
          keyEvent.preventDefault();
          items[(index + (keyEvent.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
        }
      });
    });
    popup.querySelector<HTMLButtonElement>(".ij-options-item:not([disabled])")?.focus();
  });
  dialog.overlay.addEventListener("mousedown", (event) => {
    if (!(event.target as HTMLElement).closest(".ij-options-popup, [data-ij-modify]")) closePopup();
  });
  renderChips();
}

const IJ_MODIFY_OPTIONS_LINK = `<button type="button" class="ij-dropdown-link" data-ij-modify aria-haspopup="menu">Modify options<span class="codicon codicon-chevron-down"></span></button>`;

let revisionValidationSequence = 0;
const revisionValidations = new Map<number, (result: { ok: boolean; text: string }) => void>();

/** GitReferenceValidator: the "Validate" button next to a commit field. */
function bindRevisionValidate(dialog: IjDialog, inputSelector: string, buttonSelector: string, hintSelector: string): void {
  // The dialog's repository (bound while the dialog opens): the revision is looked up there.
  const repository = inRepository(dialogRepositoryRoot);
  const input = dialog.overlay.querySelector<HTMLInputElement>(inputSelector)!;
  const button = dialog.overlay.querySelector<HTMLButtonElement>(buttonSelector)!;
  const hint = dialog.overlay.querySelector<HTMLElement>(hintSelector)!;
  input.addEventListener("input", () => {
    hint.textContent = "";
    hint.classList.remove("error");
  });
  button.addEventListener("click", () => {
    const requestId = ++revisionValidationSequence;
    revisionValidations.set(requestId, (result) => {
      hint.textContent = result.text;
      hint.classList.toggle("error", !result.ok);
    });
    vscode.postMessage({ type: "validate-revision", requestId, revision: input.value.trim() || "HEAD", ...repository });
  });
}

function handleRevisionValidated(requestId: number, ok: boolean, text: string): void {
  const callback = revisionValidations.get(requestId);
  revisionValidations.delete(requestId);
  callback?.({ ok, text });
}

function currentBranchLabel(): string {
  return state.currentBranch && state.currentBranch !== "HEAD" ? state.currentBranch : "";
}

/**
 * The current branch of the repository a dialog acts in, as the dialog shows it ("Merge into
 * <branch>", "Pull to <branch>"): sent with its answer, so that the extension acts only while it is
 * still the branch checked out (I3). Undefined when it is not known for that repository.
 */
function dialogCurrentBranch(root: string | undefined = dialogRepositoryRoot): string | undefined {
  const repositories = branchesPane.repositories ?? [];
  if (root && repositories.length > 1) {
    const current = repositories.find((repository) => repository.root === root)?.current;
    return current && current !== "HEAD" ? current : undefined;
  }
  return repositories.length > 1 ? undefined : currentBranchLabel() || undefined;
}

/** CreatePatchConfigurationPanel: the "Patch File Settings" dialog. */
function showPatchSettingsDialog(hashes: string[], filePaths: string[] | undefined, file: string, basePath: string, toClipboard: boolean): void {
  const repository = inRepository(dialogRepositoryRoot);
  const dialog = openIjDialog({
    id: "ij-patch-dialog",
    title: "Patch File Settings",
    width: 560,
    okLabel: "OK",
    body: `
      <div class="ij-form">
        <label class="dialog-checkbox ij-form-label"><input type="radio" name="ij-patch-target" value="file" ${toClipboard ? "" : "checked"}> To file:</label>
        <div class="ij-form-field"><input class="ij-input" id="ij-patch-file" value="${escapeHtml(file)}" spellcheck="false"><button type="button" class="icon-btn" data-patch-browse="file" title="Browse"><span class="codicon codicon-folder"></span></button></div>
        <label class="dialog-checkbox ij-form-label"><input type="radio" name="ij-patch-target" value="clipboard" ${toClipboard ? "checked" : ""}> To clipboard</label>
        <span></span>
        <label class="ij-form-label" for="ij-patch-base">Base path:</label>
        <div class="ij-form-field"><input class="ij-input" id="ij-patch-base" value="${escapeHtml(basePath)}" spellcheck="false"><button type="button" class="icon-btn" data-patch-browse="base" title="Browse"><span class="codicon codicon-folder"></span></button></div>
        <label class="dialog-checkbox ij-form-label"><input type="checkbox" id="ij-patch-reverse"> Reverse patch</label>
        <span></span>
        <label class="ij-form-label" for="ij-patch-encoding">Encoding:</label>
        <div class="ij-form-field"><select class="ij-input ij-select" id="ij-patch-encoding"><option>UTF-8</option><option>UTF-16LE</option><option>ISO-8859-1</option></select></div>
      </div>`,
    onOk: () => {
      const fileInput = dialog.overlay.querySelector<HTMLInputElement>("#ij-patch-file")!;
      const clipboard = dialog.overlay.querySelector<HTMLInputElement>('input[name="ij-patch-target"][value="clipboard"]')!.checked;
      const base = dialog.overlay.querySelector<HTMLInputElement>("#ij-patch-base")!.value.trim();
      if (!clipboard && !fileInput.value.trim()) {
        dialog.setError("File name cannot be empty");
        return false;
      }
      if (!base) {
        // VcsBundle patch.creation.empty.base.path.error
        dialog.setError("Base path cannot be empty!");
        return false;
      }
      vscode.postMessage({
        type: "create-patch-with-options",
        hashes,
        filePaths,
        toClipboard: clipboard,
        file: fileInput.value.trim(),
        basePath: base,
        reverse: dialog.overlay.querySelector<HTMLInputElement>("#ij-patch-reverse")!.checked,
        encoding: dialog.overlay.querySelector<HTMLSelectElement>("#ij-patch-encoding")!.value,
        ...repository,
      });
    },
  });
  const fileInput = dialog.overlay.querySelector<HTMLInputElement>("#ij-patch-file")!;
  const browseFile = dialog.overlay.querySelector<HTMLButtonElement>('[data-patch-browse="file"]')!;
  const update = () => {
    const clipboard = dialog.overlay.querySelector<HTMLInputElement>('input[name="ij-patch-target"][value="clipboard"]')!.checked;
    fileInput.disabled = clipboard;
    browseFile.disabled = clipboard;
    dialog.setError("");
  };
  dialog.overlay.querySelectorAll('input[name="ij-patch-target"]').forEach((radio) => radio.addEventListener("change", update));
  dialog.overlay.querySelectorAll<HTMLButtonElement>("[data-patch-browse]").forEach((button) => {
    button.addEventListener("click", () => {
      const kind = button.dataset.patchBrowse === "file" ? "file" : "base";
      const current = dialog.overlay.querySelector<HTMLInputElement>(kind === "file" ? "#ij-patch-file" : "#ij-patch-base")!.value;
      vscode.postMessage({ type: "pick-patch-path", kind, current, ...repository });
    });
  });
  update();
  ijFocus(toClipboard ? dialog.ok : fileInput);
}

/** GitTagDialog (Git | New Tag…). */
function showNewTagDialog(): void {
  // The repository the dialog was opened for (several roots): its answer acts there.
  const repository = inRepository(dialogRepositoryRoot);
  const current = currentBranchLabel();
  const dialog = openIjDialog({
    id: "ij-tag-dialog",
    title: "Tag",
    width: 480,
    okLabel: "Create Tag",
    body: `
      <div class="ij-form">
        <label class="ij-form-label">Git Root:</label>
        <select class="ij-input" title="Select Git VCS root"><option>${escapeHtml(repositoryIdentity?.workspaceRoot || state.currentRepositoryName || "")}</option></select>
        <span class="ij-form-label">Current Branch:</span><span class="ij-form-value">${escapeHtml(current || "HEAD")}</span>
        <label class="ij-form-label" for="ij-tag-name">Tag Name:</label>
        <input class="ij-input" id="ij-tag-name" title="Enter the new tag name here." autocomplete="off">
        <span></span>
        <div class="ij-checkbox-row"><label class="dialog-checkbox" title="Force creation of the tag even if another tag with such name already exists."><input type="checkbox" id="ij-tag-force"> Force</label></div>
        <label class="ij-form-label" for="ij-tag-commit">Commit:</label>
        <div class="ij-form-stack"><div class="ij-form-field"><input class="ij-input" id="ij-tag-commit" title="Enter name of commit or object to tag or leave blank to use HEAD." autocomplete="off" list="ij-tag-refs"><button type="button" class="btn" id="ij-tag-validate" title="Click this button to validate the commit to be tagged">Validate</button></div><div class="ij-hint" id="ij-tag-commit-hint"></div></div>
        <label class="ij-form-label ij-form-top" for="ij-tag-message">Message:</label>
        <textarea class="ij-input" id="ij-tag-message" rows="5" title="If the message is not empty, an annotated tag is created."></textarea>
      </div>
      ${ijDatalist("ij-tag-refs", [...state.branches.map((branch) => branch.name), ...state.tags.map((tag) => tag.name)])}`,
    onOk: () => {
      const name = dialog.overlay.querySelector<HTMLInputElement>("#ij-tag-name")!.value.trim();
      const force = dialog.overlay.querySelector<HTMLInputElement>("#ij-tag-force")!.checked;
      if (!name) {
        dialog.setError("Enter the new tag name");
        return false;
      }
      if (!force && state.tags.some((tag) => tag.name === name)) {
        dialog.setError("The tag with the same name exists.");
        return false;
      }
      vscode.postMessage({
        type: "create-tag-with-options",
        name,
        force,
        commit: dialog.overlay.querySelector<HTMLInputElement>("#ij-tag-commit")!.value.trim() || undefined,
        message: dialog.overlay.querySelector<HTMLTextAreaElement>("#ij-tag-message")!.value || undefined,
        ...repository,
      });
    },
  });
  const nameInput = dialog.overlay.querySelector<HTMLInputElement>("#ij-tag-name")!;
  const update = () => {
    dialog.setError("");
    dialog.ok.disabled = !nameInput.value.trim();
  };
  nameInput.addEventListener("input", update);
  dialog.overlay.querySelector("#ij-tag-force")?.addEventListener("change", update);
  bindRevisionValidate(dialog, "#ij-tag-commit", "#ij-tag-validate", "#ij-tag-commit-hint");
  update();
  ijFocus(nameInput);
}

/** GitResetDialog (Git | Reset HEAD…). */
function showResetHeadDialog(): void {
  // The repository the dialog was opened for (several roots): its answer acts there.
  const repository = inRepository(dialogRepositoryRoot);
  const dialog = openIjDialog({
    id: "ij-reset-head-dialog",
    title: "Reset Head",
    width: 460,
    okLabel: "Reset",
    body: `
      <div class="ij-form">
        <label class="ij-form-label">Git Root:</label>
        <select class="ij-input" title="Select Git VCS root"><option>${escapeHtml(repositoryIdentity?.workspaceRoot || state.currentRepositoryName || "")}</option></select>
        <span class="ij-form-label">Current Branch:</span><span class="ij-form-value">${escapeHtml(currentBranchLabel() || "HEAD")}</span>
        <label class="ij-form-label" for="ij-reset-type">Reset Type:</label>
        <div class="ij-form-field"><select class="ij-input ij-select ij-select-compact" id="ij-reset-type" title="The reset type (see also git reset man page): Mixed resets index but not working tree; Soft leaves index and working tree, just moves head pointer; Hard resets index and working tree. Changes in the working tree will be lost">
          <option value="mixed">Mixed</option>
          <option value="soft">Soft</option>
          <option value="hard">Hard</option>
        </select></div>
        <label class="ij-form-label" for="ij-reset-commit">To Commit:</label>
        <div class="ij-form-stack"><div class="ij-form-field"><input class="ij-input" id="ij-reset-commit" value="HEAD" autocomplete="off" list="ij-reset-refs"><button type="button" class="btn" id="ij-reset-validate">Validate</button></div><div class="ij-hint" id="ij-reset-commit-hint"></div></div>
      </div>
      ${ijDatalist("ij-reset-refs", ["HEAD", "HEAD~1", ...state.branches.map((branch) => branch.name), ...state.tags.map((tag) => tag.name)])}`,
    onOk: () => {
      const revision = dialog.overlay.querySelector<HTMLInputElement>("#ij-reset-commit")!.value.trim() || "HEAD";
      const mode = dialog.overlay.querySelector<HTMLSelectElement>("#ij-reset-type")!.value as "mixed" | "soft" | "hard";
      vscode.postMessage({ type: "reset-head-with-mode", revision, mode, ...repository });
    },
  });
  bindRevisionValidate(dialog, "#ij-reset-commit", "#ij-reset-validate", "#ij-reset-commit-hint");
  ijFocus(dialog.overlay.querySelector<HTMLSelectElement>("#ij-reset-type"));
}

/** GitRefNameValidator.cleanUpBranchNameOnTyping: illegal characters become "_". */
function cleanUpBranchName(name: string): string {
  return name.replace(/[\s~^:?*[\\\x00-\x1f\x7f]+/g, "_").replace(/\.{2,}/g, "_").replace(/@\{/g, "_");
}

/** GitRefNameValidator, the subset Git's check-ref-format would reject. */
function isValidBranchName(name: string): boolean {
  return (
    !!name &&
    !/^[-/.]|[/.]$|\/\/|\.\.|@\{|\/\.|\.lock$/.test(name) &&
    !/[\s~^:?*[\\\x00-\x1f\x7f]/.test(name) &&
    name !== "@"
  );
}

/**
 * GitNewBranchDialog: "Branch name:", "Checkout branch", "Overwrite existing
 * branch" (enabled only on a name clash) and "Set tracking branch" for a
 * remote start point.
 */
function showNewBranchDialog(from?: string, roots?: string[]): void {
  // The repository the dialog was opened for (several roots): its answer acts there.
  const repository = inRepository(dialogRepositoryRoot);
  const isHash = !!from && /^[0-9a-f]{7,64}$/i.test(from) && !state.branches.some((branch) => branch.name === from);
  const fromBranch = from ? state.branches.find((branch) => branch.name === from) : undefined;
  const remoteFrom = !!fromBranch?.remote;
  const title = !from
    ? "Create New Branch"
    : `Create Branch from ${isHash ? from.substring(0, 8) : from}`;
  // GitBranchActionsUtil.calculateNewBranchInitialName
  const initialName = !from
    ? currentBranchLabel()
    : isHash
      ? (state.branches.find((branch) => !branch.remote && branch.lastCommitHash && from.startsWith(branch.lastCommitHash))?.name ?? "")
      : remoteFrom && from.includes("/")
        ? from.slice(from.indexOf("/") + 1)
        : from;
  const localNames = new Set(state.branches.filter((branch) => !branch.remote).map((branch) => branch.name));
  const dialog = openIjDialog({
    id: "ij-new-branch-dialog",
    title,
    width: 440,
    okLabel: "Create",
    body: `
      <div class="ij-form">
        <label class="ij-form-label" for="ij-branch-name">Branch Name:</label>
        <input class="ij-input" id="ij-branch-name" value="${escapeHtml(initialName)}" autocomplete="off" spellcheck="false">
        <span></span>
        <div class="ij-checkbox-row">
          <label class="dialog-checkbox"><input type="checkbox" id="ij-branch-checkout" checked> Checkout branch</label>
          <label class="dialog-checkbox"><input type="checkbox" id="ij-branch-overwrite"> Overwrite existing branch</label>
          ${remoteFrom ? '<label class="dialog-checkbox"><input type="checkbox" id="ij-branch-track" checked> Set tracking branch</label>' : ""}
        </div>
      </div>`,
    onOk: () => {
      const name = nameInput.value.trim();
      const error = validate(name);
      if (error) {
        dialog.setError(error);
        return false;
      }
      const track = dialog.overlay.querySelector<HTMLInputElement>("#ij-branch-track")?.checked ?? false;
      vscode.postMessage({
        type: "create-branch-with-options",
        name,
        // Dashboard and log actions start from "<ref>^0": no implicit tracking.
        from: from ? (remoteFrom && track ? from : isHash ? from : `${from}^0`) : undefined,
        checkout: dialog.overlay.querySelector<HTMLInputElement>("#ij-branch-checkout")!.checked,
        overwrite: overwrite.checked && !overwrite.disabled,
        track,
        roots,
        ...repository,
      });
    },
  });
  const nameInput = dialog.overlay.querySelector<HTMLInputElement>("#ij-branch-name")!;
  const overwrite = dialog.overlay.querySelector<HTMLInputElement>("#ij-branch-overwrite")!;
  const validate = (name: string): string => {
    if (!name) return "Specify name for the new branch";
    if (name === "HEAD") return "HEAD is a reserved keyword";
    if (!isValidBranchName(name)) return `Branch name ${name} is not valid`;
    // new.branch.dialog.error.branch.already.exists + new.branch.dialog.overwrite.existing.branch.warning
    if (localNames.has(name) && !overwrite.checked) return `Branch name ${name} already exists. Change the name or overwrite existing branch`;
    return "";
  };
  // GitNewBranchDialog validates on typing and on Create (validationOnApply): the initial name
  // (often an existing branch) shows no error and leaves Create enabled (branches-ij-dlg-newbranch.png).
  let touched = false;
  const update = () => {
    const clash = localNames.has(nameInput.value.trim());
    overwrite.disabled = !clash;
    overwrite.closest("label")?.classList.toggle("disabled", !clash);
    if (!touched) return;
    const error = validate(nameInput.value.trim());
    dialog.setError(nameInput.value.trim() ? error : "");
    dialog.ok.disabled = !!error;
  };
  nameInput.addEventListener("input", () => {
    touched = true;
    const caret = nameInput.selectionStart ?? nameInput.value.length;
    const cleaned = cleanUpBranchName(nameInput.value);
    if (cleaned !== nameInput.value) {
      const before = cleanUpBranchName(nameInput.value.slice(0, caret)).length;
      nameInput.value = cleaned;
      nameInput.setSelectionRange(before, before);
    }
    update();
  });
  overwrite.addEventListener("change", () => {
    touched = true;
    update();
  });
  update();
  ijFocus(nameInput, true);
}

/** GitMergeOption with GitMergeOption.isOptionSuitable. */
const MERGE_OPTIONS: IjOption[] = [
  { flag: "--no-ff", description: "Create a merge commit even if it can be fast-forwarded" },
  { flag: "--ff-only", description: "Merge only if it can be fast-forwarded" },
  { flag: "--squash", description: "Create a single commit for all merged changes" },
  { flag: "-m", description: "Specify a message for the merge commit" },
  { flag: "--no-commit", description: "Do not commit the merge result" },
  { flag: "--no-verify", description: "Bypass the pre-merge and commit message hooks" },
  { flag: "--allow-unrelated-histories", description: "Allow merging histories that do not share a common ancestor." },
];
const MERGE_INCOMPATIBLE: Record<string, string[]> = {
  "--no-ff": ["--ff-only", "--squash"],
  "--ff-only": ["--no-ff", "--squash", "-m"],
  "--squash": ["--no-ff", "--ff-only", "-m"],
  "-m": ["--ff-only", "--squash", "--no-commit"],
  "--no-commit": ["-m"],
};

function isOptionCompatible(selected: Set<string>, flag: string, table: Record<string, string[]>): boolean {
  return [...selected].every((chosen) => !(table[chosen] ?? []).includes(flag) && !(table[flag] ?? []).includes(chosen));
}

/** GitMergeDialog: "git merge <branch>" with Modify options and an optional commit message. */
function showMergeDialog(defaultBranch?: string): void {
  // The repository the dialog was opened for (several roots): its answer acts there.
  const repository = inRepository(dialogRepositoryRoot);
  const current = currentBranchLabel();
  const intoBranch = dialogCurrentBranch();
  const branches = state.branches.filter((branch) => branch.name !== current).map((branch) => branch.name);
  const selected = new Set<string>();
  const dialog = openIjDialog({
    id: "ij-merge-dialog",
    title: current ? `Merge into ${current}` : "Merge Changes",
    width: 520,
    okLabel: "Merge",
    footerExtra: IJ_MODIFY_OPTIONS_LINK,
    body: `
      <div class="ij-cmd-row">
        <span class="ij-cmd-label">git merge</span>
        <input class="ij-input ij-cmd-field" id="ij-merge-branch" placeholder="Specify branch" value="${escapeHtml(defaultBranch ?? "")}" list="ij-merge-branches" autocomplete="off" spellcheck="false">
      </div>
      <div class="ij-options" data-ij-options hidden></div>
      <div class="ij-commit-message" id="ij-merge-message-panel" hidden>
        <label class="ij-form-label" for="ij-merge-message">Commit message:</label>
        <textarea class="ij-input" id="ij-merge-message" rows="4"></textarea>
      </div>
      ${ijDatalist("ij-merge-branches", branches)}`,
    onOk: () => {
      const branch = branchInput.value.trim();
      if (!branch) {
        dialog.setError("The merge branch should be selected.");
        return false;
      }
      if (!branches.includes(branch)) {
        dialog.setError("There is no matching branch.");
        return false;
      }
      vscode.postMessage({
        type: "merge-branch-with-strategy",
        name: branch,
        strategy: selected.has("--no-ff") ? "no-ff" : selected.has("--ff-only") ? "ff-only" : selected.has("--squash") ? "squash" : "default",
        message: selected.has("-m") ? dialog.overlay.querySelector<HTMLTextAreaElement>("#ij-merge-message")!.value : undefined,
        noCommit: selected.has("--no-commit"),
        noVerify: selected.has("--no-verify"),
        allowUnrelatedHistories: selected.has("--allow-unrelated-histories"),
        ...(intoBranch ? { into: intoBranch } : {}),
        ...repository,
      });
    },
  });
  const branchInput = dialog.overlay.querySelector<HTMLInputElement>("#ij-merge-branch")!;
  branchInput.addEventListener("input", () => dialog.setError(""));
  setupIjOptions(dialog, {
    popupTitle: "Add Merge Options",
    options: MERGE_OPTIONS,
    selected,
    isEnabled: (flag) => isOptionCompatible(selected, flag, MERGE_INCOMPATIBLE),
    onChange: () => {
      const panel = dialog.overlay.querySelector<HTMLElement>("#ij-merge-message-panel")!;
      panel.hidden = !selected.has("-m");
      if (panel.hidden) dialog.overlay.querySelector<HTMLTextAreaElement>("#ij-merge-message")!.value = "";
    },
  });
  ijFocus(branchInput, true);
}

/** GitPullOption with isOptionSuitable. */
const PULL_OPTIONS: Array<IjOption & { flag: GitPullOptionFlag }> = [
  { flag: "--rebase", description: "Rebase the current branch on top of incoming changes" },
  { flag: "--ff-only", description: "Merge only if it can be fast-forwarded" },
  { flag: "--no-ff", description: "Create a merge commit even if it can be fast-forwarded" },
  { flag: "--squash", description: "Create a single commit for all pulled changes" },
  { flag: "--no-commit", description: "Merge, but do not commit the result" },
  { flag: "--no-verify", description: "Bypass the pre-merge and commit message hooks" },
];
const PULL_INCOMPATIBLE: Record<string, string[]> = {
  "--rebase": ["--ff-only", "--no-ff", "--squash", "--no-commit"],
  "--ff-only": ["--no-ff", "--squash", "--rebase"],
  "--no-ff": ["--ff-only", "--squash", "--rebase"],
  "--squash": ["--no-ff", "--ff-only", "--rebase"],
  "--no-commit": ["--rebase"],
};

/** GitPullDialog: "git pull <remote> <branch>" with Modify options. */
function showPullDialog(): void {
  const current = currentBranchLabel();
  const pulledInto = dialogCurrentBranch();
  const local = state.branches.find((branch) => !branch.remote && branch.name === current);
  const remoteNames = [...new Set([
    ...state.branches.map((branch) => branch.remote).filter((remote): remote is string => !!remote),
    ...state.remotes.map((remote) => remote.name),
  ])];
  const upstreamRemote = getUpstreamRemote(local?.upstream) ?? undefined;
  const defaultRemote = upstreamRemote && remoteNames.includes(upstreamRemote) ? upstreamRemote : remoteNames.includes("origin") ? "origin" : remoteNames[0];
  const branchesOf = (remote: string) =>
    state.branches
      .filter((branch) => branch.remote === remote && !branch.name.endsWith("/HEAD"))
      .map((branch) => branch.name.slice(remote.length + 1));
  const defaultBranch = local?.upstream && upstreamRemote === defaultRemote
    ? local.upstream.slice(upstreamRemote.length + 1)
    : defaultRemote && branchesOf(defaultRemote).includes(current) ? current : "";
  const selected = new Set<string>();
  const dialog = openIjDialog({
    id: "ij-pull-dialog",
    title: current ? `Pull to ${current}` : "Pull",
    width: 540,
    okLabel: "Pull",
    footerExtra: IJ_MODIFY_OPTIONS_LINK,
    body: `
      <div class="ij-cmd-row">
        <span class="ij-cmd-label">git pull</span>
        <select class="ij-input ij-select ij-cmd-remote" id="ij-pull-remote" aria-label="Remote">
          ${remoteNames.length ? remoteNames.map((remote) => `<option value="${escapeHtml(remote)}" ${remote === defaultRemote ? "selected" : ""}>${escapeHtml(remote)}</option>`).join("") : '<option value="">No remotes</option>'}
        </select>
        <input class="ij-input ij-cmd-field" id="ij-pull-branch" placeholder="Specify branch" value="${escapeHtml(defaultBranch)}" list="ij-pull-branches" autocomplete="off" spellcheck="false" aria-label="Branch">
      </div>
      <div class="ij-options" data-ij-options hidden></div>
      <datalist id="ij-pull-branches"></datalist>`,
    onOk: () => {
      const remote = remoteSelect.value;
      const branch = branchInput.value.trim();
      if (!remote) {
        dialog.setError("Select the remote to pull from");
        return false;
      }
      if (!branch) {
        dialog.setError("The branch to pull from should be selected.");
        return false;
      }
      if (!branchesOf(remote).includes(branch)) {
        dialog.setError("There is no matching branch.");
        return false;
      }
      vscode.postMessage({
        type: "pull-with-options",
        remote,
        branch,
        options: PULL_OPTIONS.map((option) => option.flag).filter((flag) => selected.has(flag)),
        // "Pull to <current>": pulled into only while it is still the branch checked out.
        ...(local && pulledInto === local.name ? { into: pulledInto } : {}),
      });
    },
  });
  const remoteSelect = dialog.overlay.querySelector<HTMLSelectElement>("#ij-pull-remote")!;
  const branchInput = dialog.overlay.querySelector<HTMLInputElement>("#ij-pull-branch")!;
  const fillBranches = () => {
    dialog.overlay.querySelector("#ij-pull-branches")!.innerHTML = branchesOf(remoteSelect.value)
      .map((branch) => `<option value="${escapeHtml(branch)}"></option>`)
      .join("");
  };
  remoteSelect.addEventListener("change", () => {
    fillBranches();
    dialog.setError("");
  });
  branchInput.addEventListener("input", () => dialog.setError(""));
  fillBranches();
  setupIjOptions(dialog, {
    popupTitle: "Add Pull Options",
    options: PULL_OPTIONS,
    selected,
    isEnabled: (flag) => isOptionCompatible(selected, flag, PULL_INCOMPATIBLE),
    onChange: () => undefined,
  });
  ijFocus(branchInput, true);
}

/** GitRebaseOption (git version permitting) and its compatibility rule. */
const REBASE_OPTIONS: IjOption[] = [
  { flag: "switch-branch", description: "Select another branch to rebase" },
  { flag: "--onto", description: "Specify a new base for the rebased commits" },
  { flag: "--rebase-merges", description: "Recreate commits topology" },
  { flag: "--keep-empty", description: "Do not remove empty commits during rebase" },
  { flag: "--root", description: "Rebase all commits in the branch" },
  { flag: "--interactive", description: "Edit commits before rebasing" },
  { flag: "--update-refs", description: "Auto-update branches pointing to rebased commits" },
  { flag: "--autosquash", description: "Auto-squash commits marked for fixup or squash" },
];
const REBASE_INCOMPATIBLE: Record<string, string[]> = {
  "--rebase-merges": ["--interactive"],
  "--interactive": ["--rebase-merges"],
};

/** GitRebaseDialog: "git rebase [--onto <new base>] <upstream> [<branch>]" with Modify options. */
function showRebaseDialog(defaultUpstream?: string): void {
  // The repository the dialog was opened for (several roots): its answer acts there.
  const repository = inRepository(dialogRepositoryRoot);
  const current = currentBranchLabel();
  const rebasedCurrent = dialogCurrentBranch();
  const refs = [...state.branches.map((branch) => branch.name), ...state.tags.map((tag) => tag.name)];
  const localBranches = state.branches.filter((branch) => !branch.remote).map((branch) => branch.name);
  const selected = new Set<string>();
  const dialog = openIjDialog({
    id: "ij-rebase-dialog",
    title: "Rebase",
    width: 600,
    okLabel: "Rebase",
    footerExtra: IJ_MODIFY_OPTIONS_LINK,
    body: `
      <div class="ij-cmd-row">
        <span class="ij-cmd-label">git rebase</span>
        <span class="ij-cmd-label" id="ij-rebase-onto-label" hidden>--onto</span>
        <input class="ij-input ij-cmd-field" id="ij-rebase-onto" placeholder="new base (branch or hash)" list="ij-rebase-refs" autocomplete="off" spellcheck="false" hidden>
        <input class="ij-input ij-cmd-field" id="ij-rebase-upstream" placeholder="branch or hash" value="${escapeHtml(defaultUpstream ?? "")}" list="ij-rebase-refs" autocomplete="off" spellcheck="false">
        <input class="ij-input ij-cmd-field" id="ij-rebase-branch" placeholder="source branch" value="${escapeHtml(current)}" list="ij-rebase-locals" autocomplete="off" spellcheck="false" hidden>
      </div>
      <div class="ij-options" data-ij-options hidden></div>
      ${ijDatalist("ij-rebase-refs", refs)}${ijDatalist("ij-rebase-locals", localBranches)}`,
    onOk: () => {
      const onto = selected.has("--onto") ? ontoInput.value.trim() : "";
      const upstream = selected.has("--root") ? "" : upstreamInput.value.trim();
      const branch = selected.has("switch-branch") ? branchInput.value.trim() : "";
      if (selected.has("--onto") && !onto) {
        dialog.setError("Select a new base");
        return false;
      }
      if (!selected.has("--root") && !upstream) {
        dialog.setError("Select an upstream");
        return false;
      }
      if (selected.has("switch-branch") && !branch) {
        dialog.setError("Select a branch to switch to");
        return false;
      }
      if (branch && !localBranches.includes(branch)) {
        dialog.setError(`Branch '${branch}' does not exist`);
        return false;
      }
      if (state.operationState.type === "rebase" && selected.has("--interactive")) {
        dialog.setError("Interactive rebase is already in progress for this Git root");
        return false;
      }
      vscode.postMessage({
        type: "rebase-with-options",
        upstream: upstream || undefined,
        onto: onto || undefined,
        branch: branch && branch !== current ? branch : undefined,
        options: REBASE_OPTIONS.map((option) => option.flag).filter(
          (flag): flag is GitRebaseOptionFlag => flag.startsWith("--") && flag !== "--onto" && selected.has(flag),
        ),
        // The current branch rebased (no other branch chosen): only while it is still checked out.
        ...(!(branch && branch !== current) && rebasedCurrent ? { current: rebasedCurrent } : {}),
        ...repository,
      });
    },
  });
  const ontoInput = dialog.overlay.querySelector<HTMLInputElement>("#ij-rebase-onto")!;
  const upstreamInput = dialog.overlay.querySelector<HTMLInputElement>("#ij-rebase-upstream")!;
  const branchInput = dialog.overlay.querySelector<HTMLInputElement>("#ij-rebase-branch")!;
  let ontoShown = false;
  const updateFields = () => {
    const onto = selected.has("--onto");
    // GitRebaseDialog.moveNewBaseValue: the base typed so far becomes the new base.
    if (onto !== ontoShown) {
      if (onto) {
        ontoInput.value = upstreamInput.value;
        upstreamInput.value = "";
      } else {
        upstreamInput.value = ontoInput.value;
        ontoInput.value = "";
      }
      ontoShown = onto;
    }
    dialog.overlay.querySelector<HTMLElement>("#ij-rebase-onto-label")!.hidden = !onto;
    ontoInput.hidden = !onto;
    upstreamInput.placeholder = onto ? "old base (branch or hash)" : "branch or hash";
    upstreamInput.disabled = selected.has("--root");
    branchInput.hidden = !selected.has("switch-branch");
    dialog.setError("");
    updateOk();
  };
  // GitRebaseDialog.updateOkActionEnabled: validateUpstream / validateOnto (an empty base).
  const updateOk = () => {
    dialog.ok.disabled = (!selected.has("--root") && !upstreamInput.value.trim())
      || (selected.has("--onto") && !selected.has("--root") && !ontoInput.value.trim());
  };
  [ontoInput, upstreamInput, branchInput].forEach((input) => input.addEventListener("input", () => {
    dialog.setError("");
    updateOk();
  }));
  setupIjOptions(dialog, {
    popupTitle: "Add Rebase Options",
    options: REBASE_OPTIONS,
    selected,
    isEnabled: (flag) => isOptionCompatible(selected, flag, REBASE_INCOMPATIBLE),
    isChip: (flag) => flag.startsWith("--") && flag !== "--onto",
    onChange: updateFields,
  });
  updateFields();
  ijFocus(upstreamInput);
}

/** GitStashDialog (Git | Stash Changes…). */
function showStashDialog(): void {
  const dialog = openIjDialog({
    id: "ij-stash-dialog",
    title: "Stash",
    width: 460,
    okLabel: "Create Stash",
    body: `
      <div class="ij-form">
        <label class="ij-form-label" for="ij-stash-root">Git Root:</label>
        <select class="ij-input" id="ij-stash-root" title="Select Git VCS root"><option>${escapeHtml(repositoryIdentity?.workspaceRoot || state.currentRepositoryName || "")}</option></select>
        <span class="ij-form-label">Current Branch:</span><span class="ij-form-value" title="The currently checked-out branch.">${escapeHtml(currentBranchLabel() || "HEAD")}</span>
        <label class="ij-form-label ij-form-span" for="ij-stash-message">Message:</label>
        <textarea class="ij-input ij-form-span" id="ij-stash-message" rows="3" title="Enter stash message here"></textarea>
        <div class="ij-checkbox-row ij-form-span">
          <label class="dialog-checkbox" title="If this checkbox is selected, all changes already added to the index are left intact"><input type="checkbox" id="ij-stash-keep-index"> Keep index</label>
          <label class="dialog-checkbox" title="If this checkbox is selected, all untracked files are also stashed"><input type="checkbox" id="ij-stash-untracked"> Include untracked</label>
        </div>
      </div>`,
    onOk: () => {
      vscode.postMessage({
        type: "stash-with-options",
        message: dialog.overlay.querySelector<HTMLTextAreaElement>("#ij-stash-message")!.value || undefined,
        keepIndex: dialog.overlay.querySelector<HTMLInputElement>("#ij-stash-keep-index")!.checked,
        includeUntracked: dialog.overlay.querySelector<HTMLInputElement>("#ij-stash-untracked")!.checked,
      });
    },
  });
  ijFocus(dialog.overlay.querySelector<HTMLTextAreaElement>("#ij-stash-message"));
}

/** GitUnstashAsDialog: "As new branch", "Pop stash", "Reinstate index"; the OK text follows them. */
function showUnstashDialog(index: number, hash?: string): void {
  const localNames = new Set(state.branches.filter((branch) => !branch.remote).map((branch) => branch.name));
  const dialog = openIjDialog({
    id: "ij-unstash-dialog",
    title: `Unstash Changes in ${state.currentRepositoryName || "Repository"}`,
    width: 440,
    okLabel: "Apply Stash",
    body: `
      <div class="ij-form">
        <span class="ij-form-label">Current branch:</span><span class="ij-form-value">${escapeHtml(currentBranchLabel())}</span>
        <label class="ij-form-label" for="ij-unstash-branch">As new branch:</label>
        <input class="ij-input" id="ij-unstash-branch" title="If non-empty name is entered, the stash is checked out as a new branch" autocomplete="off" spellcheck="false">
        <span></span>
        <label class="dialog-checkbox" title="If selected the stash is dropped after it is applied"><input type="checkbox" id="ij-unstash-pop"> Pop stash</label>
        <span></span>
        <label class="dialog-checkbox" title="Attempt to reinstate index as well as working tree changes"><input type="checkbox" id="ij-unstash-index"> Reinstate index</label>
      </div>`,
    onOk: () => {
      const branch = branchInput.value.trim();
      if (branch && (!isValidBranchName(branch) || localNames.has(branch))) {
        dialog.setError(localNames.has(branch) ? `Branch name ${branch} already exists` : `Branch name ${branch} is not valid`);
        return false;
      }
      vscode.postMessage({
        type: "unstash-with-options",
        index,
        hash,
        branch: branch || undefined,
        pop: popBox.checked,
        keepIndex: indexBox.checked,
      });
    },
  });
  const branchInput = dialog.overlay.querySelector<HTMLInputElement>("#ij-unstash-branch")!;
  const popBox = dialog.overlay.querySelector<HTMLInputElement>("#ij-unstash-pop")!;
  const indexBox = dialog.overlay.querySelector<HTMLInputElement>("#ij-unstash-index")!;
  const update = () => {
    const hasBranch = !!branchInput.value.trim();
    popBox.disabled = hasBranch;
    indexBox.disabled = hasBranch;
    dialog.ok.textContent = hasBranch ? "Branch" : popBox.checked ? "Pop Stash" : "Apply Stash";
    dialog.setError("");
  };
  branchInput.addEventListener("input", update);
  popBox.addEventListener("change", update);
  update();
  ijFocus(branchInput);
}

function showGitDialog(dialog: GitDialogRequest): void {
  switch (dialog.kind) {
    case "new-tag":
      showNewTagDialog();
      break;
    case "reset-head":
      showResetHeadDialog();
      break;
    case "new-branch":
      showNewBranchDialog(dialog.from, dialog.roots);
      break;
    case "merge":
      showMergeDialog(dialog.branch);
      break;
    case "pull":
      showPullDialog();
      break;
    case "update-project":
      showUpdateProjectDialog(dialog.method);
      break;
    case "rebase":
      showRebaseDialog(dialog.upstream);
      break;
    case "stash":
      showStashDialog();
      break;
    case "unstash":
      showUnstashDialog(dialog.index, dialog.hash);
      break;
    case "push-rejected":
      showPushRejectedDialog(dialog.description, dialog.method);
      break;
    case "rename-branch":
      showRenameBranchDialog(dialog.name, dialog.hasUpstream, dialog.roots);
      break;
    case "new-tag-at-commit":
      showNewTagAtCommitDialog(dialog.hash);
      break;
    case "new-worktree":
      showNewWorktreeDialog(dialog.ref, dialog.parentPath, dialog.projectBase);
      break;
    case "log-settings":
      showLogSettingsDialog();
      break;
  }
}

/**
 * GitRejectedPushUpdateDialog: a warning titled "Push Rejected" with Merge, Rebase and Cancel (the
 * update method is the default button) and "Remember the update method and update silently in the
 * future…" (push.rejected.remember.checkbox).
 */
function showPushRejectedDialog(description: string, method: "merge" | "rebase"): void {
  let answered = false;
  const answer = (msg: WebviewToExtensionMessage) => {
    if (answered) return;
    answered = true;
    vscode.postMessage(msg);
  };
  const remembered = () => dialog.overlay.querySelector<HTMLInputElement>("#ij-push-rejected-remember")?.checked === true;
  const dialog = openIjDialog({
    id: "ij-push-rejected-dialog",
    title: "Push Rejected",
    width: 480,
    okLabel: method === "rebase" ? "Rebase" : "Merge",
    body: `
      <div class="ij-message-dialog">
        <span class="codicon codicon-warning ij-message-icon ij-message-warning"></span>
        <div class="ij-message-content">
          <div class="ij-message-text">${escapeHtml(description)}</div>
          <label class="dialog-checkbox"><input type="checkbox" id="ij-push-rejected-remember"> Remember the update method and update silently in the future. Change this later in Settings | Version Control.</label>
        </div>
      </div>`,
    onOk: () => answer({ type: "update-project-options", method, dontShowAgain: remembered() }),
  });
  // macOS order: Cancel, then the other method, then the default one.
  const other = document.createElement("button");
  other.className = "btn";
  other.textContent = method === "rebase" ? "Merge" : "Rebase";
  dialog.ok.before(other);
  other.addEventListener("click", () => {
    answer({ type: "update-project-options", method: method === "rebase" ? "merge" : "rebase", dontShowAgain: remembered() });
    dialog.close();
  });
  const cancel = () => answer({ type: "update-project-options" });
  dialog.overlay.querySelectorAll("[data-ij-close]").forEach((button) => button.addEventListener("click", cancel));
  dialog.overlay.addEventListener("keydown", (event) => {
    if (event.key === "Escape") cancel();
  });
  ijFocus(dialog.ok);
}

/**
 * GitRenameBranchAction: GitNewBranchDialog (RENAME) — "Rename Branch <name>", "Branch Name:",
 * "Unset upstream branch" when the branch tracks one, and the Rename button. Validated on typing
 * and on Rename (new.branch.dialog.error.*).
 */
function showRenameBranchDialog(name: string, hasUpstream: boolean, roots?: string[]): void {
  const localNames = new Set(state.branches.filter((branch) => !branch.remote).map((branch) => branch.name));
  const remoteNames = new Set(state.branches.filter((branch) => branch.remote && branch.remote !== undefined)
    .map((branch) => branch.name.slice((branch.remote as string).length + 1)));
  const validate = (value: string): string => {
    if (!value) return "Specify name for the new branch";
    if (value === "HEAD") return "HEAD is a reserved keyword";
    if (!isValidBranchName(value)) return `Branch name ${value} is not valid`;
    if (remoteNames.has(value) && !localNames.has(value)) return `Branch name ${value} conflicts with remote branch with the same name`;
    if (localNames.has(value)) return `Branch name ${value} already exists`;
    return "";
  };
  const dialog = openIjDialog({
    id: "ij-rename-branch-dialog",
    title: `Rename Branch ${name}`,
    width: 440,
    okLabel: "Rename",
    body: `
      <div class="ij-form">
        <label class="ij-form-label" for="ij-rename-branch-name">Branch Name:</label>
        <input class="ij-input" id="ij-rename-branch-name" value="${escapeHtml(name)}" autocomplete="off" spellcheck="false">
        ${hasUpstream ? '<span></span><div class="ij-checkbox-row"><label class="dialog-checkbox"><input type="checkbox" id="ij-rename-unset-upstream"> Unset upstream branch</label></div>' : ""}
      </div>`,
    onOk: () => {
      const newName = nameInput.value.trim();
      const error = validate(newName);
      if (error) {
        dialog.setError(error);
        dialog.ok.disabled = true;
        return false;
      }
      vscode.postMessage({
        type: "rename-branch",
        oldName: name,
        newName,
        unsetUpstream: dialog.overlay.querySelector<HTMLInputElement>("#ij-rename-unset-upstream")?.checked || undefined,
        roots,
      });
    },
  });
  const nameInput = dialog.overlay.querySelector<HTMLInputElement>("#ij-rename-branch-name")!;
  nameInput.addEventListener("input", () => {
    const caret = nameInput.selectionStart ?? nameInput.value.length;
    const cleaned = cleanUpBranchName(nameInput.value);
    if (cleaned !== nameInput.value) {
      const before = cleanUpBranchName(nameInput.value.slice(0, caret)).length;
      nameInput.value = cleaned;
      nameInput.setSelectionRange(before, before);
    }
    // validationOnInput leaves out the empty name (only checked on apply).
    const value = nameInput.value.trim();
    const error = value ? validate(value) : "";
    dialog.setError(error);
    dialog.ok.disabled = !!error;
  });
  ijFocus(nameInput, true);
}

/**
 * GitCreateTagAction: Messages.showInputDialog with the question icon — "Create New Tag On
 * <hash>" (git.new.tag.dialog.title), "Enter the name of new tag"; OK only for a name without
 * whitespace (InputValidator.checkInput).
 */
function showNewTagAtCommitDialog(hash: string): void {
  // The repository the dialog was opened for (several roots): its answer acts there.
  const repository = inRepository(dialogRepositoryRoot);
  const dialog = openIjDialog({
    id: "ij-new-tag-at-commit-dialog",
    title: `Create New Tag On ${hash}`,
    width: 460,
    okLabel: "OK",
    body: `
      <div class="ij-message-dialog">
        <span class="codicon codicon-question ij-message-icon"></span>
        <div class="ij-message-content">
          <label class="ij-message-label" for="ij-new-tag-name">Enter the name of new tag</label>
          <input class="ij-input" id="ij-new-tag-name" autocomplete="off" spellcheck="false">
        </div>
      </div>`,
    onOk: () => {
      const name = input.value;
      if (!name || /\s/.test(name)) return false;
      vscode.postMessage({ type: "create-tag", name, hash, ...repository });
    },
  });
  const input = dialog.overlay.querySelector<HTMLInputElement>("#ij-new-tag-name")!;
  const update = () => {
    dialog.ok.disabled = !input.value || /\s/.test(input.value);
  };
  input.addEventListener("input", update);
  update();
  ijFocus(input);
}

/**
 * GitWorkingTreeDialog ("New Worktree"): "From branch:" (the local branches, a branch checked out
 * in another worktree marked), "New branch:" with its name, "Project name:" (suggestProjectName:
 * `<repository>-<ref>`), "Location:" with "The worktree will be created in: <path>", and the
 * "Create and Open Worktree" button. (The IDE's "Copy local project setup" has no counterpart.)
 */
function showNewWorktreeDialog(ref: string | undefined, parentPath: string, projectBase: string): void {
  // The repository the dialog was opened for (several roots): its answer acts there.
  const repository = inRepository(dialogRepositoryRoot);
  const locals = state.branches.filter((branch) => !branch.remote).map((branch) => branch.name).sort((a, b) => a.localeCompare(b));
  const refs = ref && !locals.includes(ref) ? [ref, ...locals] : locals;
  // branchToWorkingTreeMap: every worktree's branch, the current one included.
  const checkedOut = new Map(branchesPane.worktrees.filter((worktree) => worktree.branch).map((worktree) => [worktree.branch, worktree.path]));
  if (state.currentBranch && !checkedOut.has(state.currentBranch)) checkedOut.set(state.currentBranch, repositoryIdentity?.workspaceRoot ?? "");
  const separator = parentPath.includes("\\") && !parentPath.includes("/") ? "\\" : "/";
  const dialog = openIjDialog({
    id: "ij-new-worktree-dialog",
    title: "New Worktree",
    width: 560,
    okLabel: "Create and Open Worktree",
    body: `
      <div class="ij-form">
        <label class="ij-form-label ij-form-top" for="ij-worktree-ref">From branch:</label>
        <div class="ij-form-stack">
          <select class="ij-input ij-select" id="ij-worktree-ref">
            ${ref ? "" : '<option value="" selected>Select branch</option>'}
            ${refs.map((name) => `<option value="${escapeHtml(name)}" ${name === ref ? "selected" : ""}>${escapeHtml(name)}</option>`).join("")}
          </select>
          <div class="ij-hint" id="ij-worktree-ref-hint"></div>
        </div>
        <label class="dialog-checkbox ij-form-label"><input type="checkbox" id="ij-worktree-new-branch"> New branch:</label>
        <input class="ij-input" id="ij-worktree-branch-name" autocomplete="off" spellcheck="false">
        <label class="ij-form-label" for="ij-worktree-name">Project name:</label>
        <input class="ij-input" id="ij-worktree-name" autocomplete="off" spellcheck="false">
        <label class="ij-form-label ij-form-top" for="ij-worktree-location">Location:</label>
        <div class="ij-form-stack">
          <input class="ij-input" id="ij-worktree-location" value="${escapeHtml(parentPath)}" autocomplete="off" spellcheck="false">
          <div class="ij-hint" id="ij-worktree-location-hint"></div>
        </div>
      </div>`,
    onOk: () => {
      const error = validate(true);
      if (error) {
        dialog.setError(error);
        return false;
      }
      vscode.postMessage({
        type: "worktree-create",
        ref: refSelect.value,
        newBranch: newBranch.checked ? branchInput.value.trim() : undefined,
        path: target(),
        ...repository,
      });
    },
  });
  const byId = <T extends HTMLElement>(id: string) => dialog.overlay.querySelector<T>(`#${id}`)!;
  const refSelect = byId<HTMLSelectElement>("ij-worktree-ref");
  const newBranch = byId<HTMLInputElement>("ij-worktree-new-branch");
  const branchInput = byId<HTMLInputElement>("ij-worktree-branch-name");
  const nameInput = byId<HTMLInputElement>("ij-worktree-name");
  const locationInput = byId<HTMLInputElement>("ij-worktree-location");
  let nameEdited = false;
  const target = () => {
    const parent = locationInput.value.trim().replace(/[\\/]+$/, "");
    const child = nameInput.value.trim();
    return child ? `${parent}${separator}${child}` : parent;
  };
  // suggestProjectName: the new branch, else the selected ref, after its last "/".
  const suggest = () => {
    const source = newBranch.checked && branchInput.value.trim() ? branchInput.value.trim() : refSelect.value;
    return source ? `${projectBase}-${source.slice(source.lastIndexOf("/") + 1)}` : "";
  };
  const validate = (apply: boolean): string => {
    if (!refSelect.value) return apply ? "Select a branch to create the worktree" : "";
    if (!newBranch.checked && checkedOut.has(refSelect.value)) return "Selected branch is already checked out in another worktree";
    if (newBranch.checked) {
      const name = branchInput.value.trim();
      if (!name) return apply ? "Specify name for the new branch" : "";
      if (!isValidBranchName(name)) return `Branch name ${name} is not valid`;
      if (locals.includes(name)) return `Local branch ${name} already exists`;
    }
    if (!/^[\p{L}\p{N} _.-]*$/u.test(nameInput.value.trim())) return "Name should contain only letters, digits, spaces, '_', '-', '.' characters";
    if (!locationInput.value.trim()) return "Provide a location for the worktree";
    return "";
  };
  const update = () => {
    if (!nameEdited) nameInput.value = suggest();
    const path = target();
    byId("ij-worktree-location-hint").textContent = locationInput.value.trim() ? `The worktree will be created in: ${path}` : "";
    const holder = !newBranch.checked ? checkedOut.get(refSelect.value) : undefined;
    byId("ij-worktree-ref-hint").textContent = holder ? `Checked out in ${holder}` : "";
    const error = validate(false);
    dialog.setError(error);
    dialog.ok.disabled = !!error;
  };
  refSelect.addEventListener("change", update);
  newBranch.addEventListener("change", update);
  branchInput.addEventListener("input", () => {
    // The name field checks the box as soon as it has text.
    newBranch.checked = branchInput.value.trim() !== "";
    update();
  });
  nameInput.addEventListener("input", () => {
    nameEdited = true;
    update();
  });
  locationInput.addEventListener("input", update);
  update();
  ijFocus(refSelect);
}
