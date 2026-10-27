import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import type { GitService } from "../git/GitService";
import { resolveGitDir } from "../git/GitPaths";
import { isFavoriteRef } from "../git/BranchFavorites";
import type { BranchInfo, TagInfo, WebviewToExtensionMessage, WorktreeInfo } from "../types";
import { commonCurrentBranch, getRootSync, setRootSync, shouldExecuteOnAllRoots, type ProjectRoots } from "../git/projectRoots";
import { shortRootNames } from "./CommitPanelProvider";

/**
 * IntelliJ Git branch widget (GitBranchWidget / GitCurrentBranchPresenter)
 * and the Git Branches popup (GitDefaultBranchesPopupStep) as a status bar
 * item and nested Quick Picks:
 *   top-level actions | Recent | Local | Remote | Tags, each ref opening the
 *   `Git.Branch` actions (GitSingleRefActions).
 */
export interface BranchesPopupHost {
  getGitService(): GitService;
  /** Runs a Git.Branch action through the Git Log provider (queue, notifications). */
  /** Runs a branch action in `service`, the repository the popup was opened for. */
  runBranchAction(message: WebviewToExtensionMessage, service: GitService): Promise<void>;
  /** Git repositories of the workspace; the widget names the root when there are several. */
  repositoryCount?(): number;
  /** The project's Git roots: with several, the popup lists them (GitBranchesTreeMultiRepoModel). */
  project?(): ProjectRoots | undefined;
  /** Runs a Git.Branch action in several repositories ("Execute Branch Operations on All Roots"). */
  runBranchActionInRoots?(message: WebviewToExtensionMessage, services: GitService[]): Promise<void>;
  /** VcsRepositoryIconsProvider: the repository's color square (ij/c12-ij-mr-popup-settings.png). */
  repositoryIcon?(root: string): { light: vscode.Uri; dark: vscode.Uri } | undefined;
}

type RefKind = "local" | "remote" | "tag";

type PopupKeys = { toggleFavorite(): void; right(): void; left(): void; back(): void };

type PopupItem = vscode.QuickPickItem & {
  run?: () => unknown;
  ref?: { kind: RefKind; name: string };
  /** Shown but not runnable (a disabled action in IntelliJ's popup). */
  disabled?: boolean;
  /** A collapsed group node (Local, Remote, Tags…): accepting it expands the group. */
  group?: string;
  /** A repository node of a project with several roots: accepting it opens its popup. */
  repository?: GitService;
  /** A BranchesPrefixGroup ("Group by Directory"): accepting it collapses or expands it. */
  folder?: string;
};

type RepositorySnapshot = {
  service: GitService;
  /** Common branches of several repositories: actions run in all of them. */
  services?: GitService[];
  branches: BranchInfo[];
  tags: TagInfo[];
  current: string;
  detached: boolean;
  /** Repository.isFresh: no commit yet. */
  fresh: boolean;
  currentLabel: string;
  recent: string[];
  remotes: string[];
  otherWorktrees: WorktreeInfo[];
  operation: ReturnType<GitService["getOperationState"]>["type"];
};

const SHOW_RECENT_KEY = "intellijGit.branchesPopup.showRecent";
/** DvcsBundle branch.popup.warning.branches.have.diverged(.description) */
const BRANCHES_DIVERGED = "Branches have diverged";
const BRANCHES_DIVERGED_DESCRIPTION =
  "The root projects are on different branches. To execute branch operations on all repositories simultaneously, check out the same branch on all roots.";
const SHOW_TAGS_KEY = "intellijGit.branchesPopup.showTags";
/** git.branches.group.by.directory (GroupingKey.GROUPING_BY_DIRECTORY, on by default). */
const GROUP_BY_DIRECTORY_KEY = "intellijGit.branchesPopup.groupByDirectory";
/** GitVcsOptions.filterByActionInPopup / filterByRepositoryInPopup (both on by default). */
const FILTER_BY_ACTION_KEY = "intellijGit.branchesPopup.filterByAction";
const FILTER_BY_REPOSITORY_KEY = "intellijGit.branchesPopup.filterByRepository";
/** Tree indentation of the popup rows (a Quick Pick has no tree). */
const INDENT = "\u2003";

const isMac = process.platform === "darwin";
const shortcut = (mac: string, other: string) => (isMac ? mac : other);

/** GitBranchPopupActions.truncateBranchName (MAX_BRANCH_NAME_LENGTH = 40). */
function truncate(name: string): string {
  return name.length <= 40 ? name : `${name.slice(0, 19)}…${name.slice(-20)}`;
}

const quoted = (name: string) => `'${truncate(name)}'`;

/** GitSharedSettings.isBranchProtected: patterns hold branch names without the remote. */
export function isProtectedBranch(branch: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => {
    try {
      return new RegExp(`^(?:${pattern})$`).test(branch);
    } catch {
      return false;
    }
  });
}

function protectedBranchPatterns(): string[] {
  const patterns = vscode.workspace.getConfiguration("intellijGit").get<string[]>("protectedBranches", ["master", "main"]);
  return Array.isArray(patterns) ? patterns : ["master", "main"];
}

export class BranchesPopup implements vscode.Disposable {
  private readonly _statusItem: vscode.StatusBarItem;
  private _statusGeneration = 0;
  private _disposed = false;

  constructor(
    private readonly _host: BranchesPopupHost,
    private readonly _state: vscode.Memento,
  ) {
    this._statusItem = vscode.window.createStatusBarItem(
      "intellijGit.branchWidget",
      vscode.StatusBarAlignment.Left,
      100,
    );
    // git.status.bar.widget.name
    this._statusItem.name = "Git Branch";
    this._statusItem.command = "intellijGit.showBranches";
  }

  dispose(): void {
    this._disposed = true;
    this._statusItem.dispose();
  }

  // ── Status bar widget ──

  /**
   * GitBranchUtil.getDisplayableBranchText + GitCurrentBranchPresenter (icon, tooltip) and
   * GitBranchSyncStatus (the incoming ↙ / outgoing ↗ arrows).
   */
  async refreshStatus(): Promise<void> {
    const generation = ++this._statusGeneration;
    let service: GitService;
    try {
      service = this._host.getGitService();
      if (!(await service.isGitRepo())) {
        if (generation !== this._statusGeneration || this._disposed) return;
        // GitToolbarWidgetAction.updateNoVcs: git.toolbar.widget.no.repo(.tooltip); the widget's
        // popup offers Create Git Repository….
        this._statusItem.text = "Version Control";
        this._statusItem.tooltip = "Configure a version control for the project";
        this._statusItem.command = "intellijGit.initRepository";
        this._statusItem.show();
        return;
      }
      const snapshot = await this._snapshot(service, false);
      // GitRepositoryReader.readRepositoryState: merge and rebase come before a detached HEAD,
      // which hides cherry-pick and revert.
      const state = snapshot.operation === "merge" || snapshot.operation === "rebase"
        ? snapshot.operation
        : snapshot.detached ? "detached" : snapshot.operation;
      const branchName = state === "rebase"
        ? this._rebasingBranch(service) ?? (snapshot.detached ? undefined : snapshot.current)
        : snapshot.detached ? undefined : snapshot.current;
      const detached = state === "detached" ? await this._detachedPresentation(service) : undefined;
      if (generation !== this._statusGeneration || this._disposed) return;
      const branch = branchName
        ? snapshot.branches.find((candidate) => !candidate.remote && candidate.name === branchName)
        : undefined;
      const incoming = branch?.upstream ? branch.behind : 0;
      const outgoing = branch?.upstream ? branch.ahead : 0;
      const name = truncate(branchName ?? snapshot.currentLabel);
      const operationText: Record<string, string> = {
        rebase: `Rebasing ${name}`,
        merge: branchName ? `Merging ${name}` : "Merging",
        "cherry-pick": `Cherry-picking in ${name}`,
        revert: `Reverting in ${name}`,
      };
      const arrows = `${incoming ? " $(arrow-small-down)" : ""}${outgoing ? " $(arrow-small-up)" : ""}`;
      this._statusItem.text = detached
        ? `$(${detached.tag ? "tag" : "warning"}) ${detached.text}`
        : state === "none"
          ? `$(git-branch) ${name}${arrows}`
          : `$(warning) ${operationText[state]}${arrows}`;
      const tooltip: string[] = [];
      if (state === "detached") tooltip.push("Git: Detached HEAD doesn't point to any branch");
      else if (state === "rebase") tooltip.push("Git: Rebase in progress");
      else {
        tooltip.push(`Git Branch: ${snapshot.current}`);
        // DvcsBundle tooltip.branch.widget.root.name.text, unless GitUtil.justOneGitRepository.
        if ((this._host.repositoryCount?.() ?? 1) > 1) tooltip.push(`Root: ${path.basename(service.workspaceRoot)}`);
        const inOut = this._inOutTooltip(incoming, outgoing);
        if (inOut) tooltip.push(inOut);
      }
      this._statusItem.tooltip = tooltip.join("\n");
      this._statusItem.command = "intellijGit.showBranches";
      this._statusItem.show();
    } catch {
      if (generation === this._statusGeneration && !this._disposed) this._statusItem.hide();
    }
  }

  /**
   * GitBranchUtil.getDetachedStatePresentableText: the tag HEAD is on (GitRefUtil.getCurrentReference,
   * with DvcsImplIcons.BranchLabel), else DvcsUtil.getShortHash (8 characters).
   */
  private async _detachedPresentation(service: GitService): Promise<{ text: string; tag: boolean }> {
    const [tags, head] = await Promise.all([
      service.gitAllowNonZero(["tag", "--points-at", "HEAD"]).catch(() => ""),
      service.gitAllowNonZero(["rev-parse", "HEAD"]).catch(() => ""),
    ]);
    const tag = tags.split("\n").map((line) => line.trim()).find(Boolean);
    if (tag) return { text: truncate(tag), tag: true };
    return { text: head.trim().slice(0, 8) || "<unknown>", tag: false };
  }

  // ── Git Branches popup ──

  async show(): Promise<void> {
    // GitDefaultBranchesPopupStep.createTreeModel: several roots list their repositories.
    const project = this._host.project?.();
    if (project && project.roots.length > 1 && this._host.runBranchActionInRoots) {
      await this._showProject(project);
      return;
    }
    const service = this._host.getGitService();
    await this._showPopup(() => this._snapshot(service, true), {});
  }

  /**
   * The popup of a project with several roots. With "Execute Branch Operations
   * on All Roots" (GitBranchesTreeMultiRepoModel): the repositories, then the
   * branches all of them have, whose actions run in every root; otherwise
   * (GitBranchesTreeSelectedRepoModel) the current repository's popup with the
   * repositories listed after the actions. A repository opens its own popup.
   */
  private async _showProject(project: ProjectRoots): Promise<void> {
    const services = project.roots.map((root) => project.service(root));
    const names = shortRootNames(project.roots);
    let snapshots: RepositorySnapshot[];
    try {
      snapshots = await Promise.all(services.map((service) => this._snapshot(service, true)));
    } catch (error: any) {
      vscode.window.showErrorMessage(`Git Branches: ${error?.message ?? error}`);
      return;
    }
    this._initSyncPolicy(snapshots);
    const repositories = (loaded: RepositorySnapshot[]): PopupItem[] => loaded.map((snapshot) => ({
      // GitBranchesTreeRenderer: the repository (its color square) and its current branch (getDisplayableBranchText).
      ...(this._host.repositoryIcon?.(snapshot.service.workspaceRoot) ? { iconPath: this._host.repositoryIcon(snapshot.service.workspaceRoot) } : {}),
      label: `${this._host.repositoryIcon?.(snapshot.service.workspaceRoot) ? "" : "$(repo) "}${names.get(snapshot.service.workspaceRoot) ?? path.basename(snapshot.service.workspaceRoot)}`,
      description: `${snapshot.detached ? snapshot.currentLabel : snapshot.current} ›`,
      repository: snapshot.service,
    }));
    const openRepository = (service: GitService) =>
      void this._showPopup(() => this._snapshot(service, true), { back: () => void this.show(), multiRoot: true });
    if (!shouldExecuteOnAllRoots(this._state)) {
      const selected = this._host.getGitService();
      const current = snapshots.find((snapshot) => snapshot.service.workspaceRoot === selected.workspaceRoot);
      await this._showPopup(async () => current ?? this._snapshot(selected, true), {
        repositories: () => repositories(snapshots),
        openRepository,
        multiRoot: true,
      });
      return;
    }
    const diverged = commonCurrentBranch(snapshots.map((snapshot) => snapshot.detached ? undefined : snapshot.current)) === undefined;
    let first = true;
    await this._showPopup(async () => {
      if (!first) snapshots = await Promise.all(services.map((service) => this._snapshot(service, true)));
      first = false;
      return this._commonSnapshot(snapshots);
    }, { repositories: () => repositories(snapshots), openRepository, multiRoot: true, common: true, diverged });
  }

  /**
   * DvcsBranchSyncPolicyUpdateNotifier.initBranchSyncPolicyIfNotInitialized: the first popup of
   * several roots turns "Execute Branch Operations on All Roots" on when they are on one branch
   * and none has submodules (GitRepositoryManager.shouldProposeSyncControl), and says so.
   */
  private _initSyncPolicy(snapshots: RepositorySnapshot[]): void {
    if (getRootSync(this._state) !== "NOT_DECIDED") return;
    const submodules = snapshots.some((snapshot) => fs.existsSync(path.join(snapshot.service.workspaceRoot, ".gitmodules")));
    const diverged = commonCurrentBranch(snapshots.map((snapshot) => snapshot.detached ? undefined : snapshot.current)) === undefined;
    if (submodules || diverged) {
      void setRootSync(this._state, "DONT_SYNC");
      return;
    }
    void setRootSync(this._state, "SYNC");
    // notification.message.branch.operations.are.executed.on.all.roots, action.NotificationAction.DvcsBranchPopup.text.disable
    void vscode.window.showInformationMessage("Branch Operations Are Executed on All Roots", "Disable…").then(async (choice) => {
      if (choice) await this._showSettings(true);
    });
  }

  /** GitRefUtil.getCommonLocalBranches / getCommonRemoteBranches / getCommonTags of several repositories. */
  private _commonSnapshot(snapshots: RepositorySnapshot[]): RepositorySnapshot {
    const [first] = snapshots;
    const inAll = <T>(items: (snapshot: RepositorySnapshot) => T[], key: (item: T) => string) => items(first).filter((item) =>
      snapshots.every((snapshot) => items(snapshot).some((other) => key(other) === key(item))));
    const branchKey = (branch: BranchInfo) => `${branch.remote ? "r" : "l"}:${branch.name}`;
    const branches = inAll((snapshot) => snapshot.branches, branchKey).map((branch) => {
      const all = snapshots.map((snapshot) => snapshot.branches.find((other) => branchKey(other) === branchKey(branch))!);
      // GitDefaultBranchesTreeRenderer.getCommonTrackedBranch: shown only when every repository tracks the same branch.
      const upstreams = new Set(all.map((other) => other.upstream));
      return {
        ...branch,
        upstream: upstreams.size === 1 ? branch.upstream : undefined,
        ahead: all.reduce((sum, other) => sum + (other.ahead ?? 0), 0),
        behind: all.reduce((sum, other) => sum + (other.behind ?? 0), 0),
      };
    });
    const current = commonCurrentBranch(snapshots.map((snapshot) => snapshot.detached ? undefined : snapshot.current));
    return {
      service: first.service,
      services: snapshots.map((snapshot) => snapshot.service),
      branches,
      tags: inAll((snapshot) => snapshot.tags, (tag) => tag.name),
      current: current ?? "",
      detached: snapshots.some((snapshot) => snapshot.detached),
      fresh: snapshots.some((snapshot) => snapshot.fresh),
      currentLabel: current ?? first.currentLabel,
      recent: [],
      remotes: first.remotes.filter((remote) => snapshots.every((snapshot) => snapshot.remotes.includes(remote))),
      otherWorktrees: [],
      operation: snapshots.find((snapshot) => snapshot.operation !== "none")?.operation ?? "none",
    };
  }

  private async _showPopup(
    load: () => Promise<RepositorySnapshot>,
    options: {
      repositories?: () => PopupItem[];
      openRepository?: (service: GitService) => void;
      back?: () => void;
      multiRoot?: boolean;
      common?: boolean;
      diverged?: boolean;
    },
  ): Promise<void> {
    let snapshot: RepositorySnapshot;
    try {
      snapshot = await load();
    } catch (error: any) {
      vscode.window.showErrorMessage(`Git Branches: ${error?.message ?? error}`);
      return;
    }
    const service = snapshot.service;
    const run = (message: WebviewToExtensionMessage) => snapshot.services
      ? this._host.runBranchActionInRoots!(message, snapshot.services)
      : this._host.runBranchAction(message, service);

    const quickPick = vscode.window.createQuickPick<PopupItem>();
    const fetchButton: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon("repo-fetch"), tooltip: "Fetch" };
    const settingsButton: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon("gear"), tooltip: "Settings" };
    quickPick.title = "Git Branches";
    // git.branches.popup.search.field.empty.text (with repositories when there are several)
    quickPick.placeholder = options.repositories ? "Search for branches, actions, repositories" : "Search for branches and actions";
    quickPick.buttons = options.back ? [vscode.QuickInputButtons.Back, fetchButton, settingsButton] : [fetchButton, settingsButton];
    quickPick.matchOnDescription = false;
    // GitBranchesPopupBase.traverseNodesAndExpand: only the groups holding the current branch or a
    // recent branch start expanded; a search shows the matches of every group.
    const expanded = new Set<string>();
    // Collapsed BranchesPrefixGroup nodes (folders start expanded, as in branches-ij-popup-full).
    const collapsedFolders = new Set<string>();
    let searching = false;
    const render = () => {
      quickPick.items = this._topLevelItems(snapshot, expanded, searching, {
        repositories: options.repositories?.(),
        common: options.common,
        diverged: options.diverged,
      }, collapsedFolders);
    };
    render();
    quickPick.onDidChangeValue((value) => {
      this._setQueryEmpty(value === "");
      if (searching === (value.trim() !== "")) return;
      searching = !searching;
      render();
    });

    quickPick.onDidTriggerButton(async (button) => {
      if (button === vscode.QuickInputButtons.Back) {
        quickPick.hide();
        options.back?.();
      } else if (button === fetchButton) {
        quickPick.busy = true;
        try {
          await run({ type: "quick-fetch" });
          snapshot = await load();
          render();
        } finally {
          quickPick.busy = false;
        }
      } else if (button === settingsButton) {
        quickPick.hide();
        await this._showSettings(options.multiRoot === true);
        void this.show();
      }
    });
    // GitBranchesTreeRenderer: click on the star toggles the favorite; so does Space
    // (GitDefaultBranchesPopup.installGeneralShortcutActions "toggle_favorite").
    const toggleFavorite = async (item: PopupItem | undefined) => {
      if (!item?.ref) return;
      await run({ type: "toggle-branch-favorite", refType: item.ref.kind, name: item.ref.name });
      const active = item.ref;
      render();
      const again = quickPick.items.find((candidate) =>
        candidate.ref?.kind === active.kind && candidate.ref.name === active.name);
      if (again) quickPick.activeItems = [again];
    };
    quickPick.onDidTriggerItemButton(({ item }) => toggleFavorite(item));
    const accept = (item: PopupItem | undefined) => {
      if (!item || item.disabled) return;
      if (item.folder) {
        if (collapsedFolders.has(item.folder)) collapsedFolders.delete(item.folder);
        else collapsedFolders.add(item.folder);
        const key = item.folder;
        render();
        const again = quickPick.items.find((candidate) => candidate.folder === key);
        if (again) quickPick.activeItems = [again];
        return;
      }
      if (item.group) {
        expanded.add(item.group);
        render();
        const index = quickPick.items.findIndex((candidate) => candidate.kind === vscode.QuickPickItemKind.Separator && candidate.label === item.group);
        const first = quickPick.items[index + 1];
        if (first) quickPick.activeItems = [first];
        return;
      }
      quickPick.hide();
      if (item.repository) options.openRepository?.(item.repository);
      else if (item.ref) void this._showRefActions(snapshot, item.ref, () => void this._showPopup(load, options));
      else void this._run(item.run);
    };
    quickPick.onDidAccept(() => accept(quickPick.selectedItems[0]));
    const keys: PopupKeys = {
      toggleFavorite: () => void toggleFavorite(quickPick.activeItems[0]),
      // WizardPopup: → opens the step of a ref; a folder or group expands.
      right: () => {
        const [item] = quickPick.activeItems;
        if (item?.ref || item?.repository) accept(item);
        else if (item?.folder && collapsedFolders.has(item.folder)) accept(item);
        else if (item?.group) accept(item);
      },
      left: () => {
        const [item] = quickPick.activeItems;
        if (item?.folder && !collapsedFolders.has(item.folder)) accept(item);
      },
      back: () => quickPick.hide(),
    };
    this._activate(keys, false);
    quickPick.onDidHide(() => {
      this._deactivate(keys);
      quickPick.dispose();
    });
    quickPick.show();
  }

  // ── Popup keyboard (GitDefaultBranchesPopup / WizardPopup), through context keys ──

  private _keys: PopupKeys | undefined;

  private _activate(keys: PopupKeys, submenu: boolean): void {
    this._keys = keys;
    void vscode.commands.executeCommand("setContext", "intellijGit.branchesPopup", submenu ? "submenu" : "popup");
    this._setQueryEmpty(true);
  }

  private _deactivate(keys: PopupKeys): void {
    if (this._keys !== keys) return;
    this._keys = undefined;
    void vscode.commands.executeCommand("setContext", "intellijGit.branchesPopup", "");
  }

  private _setQueryEmpty(empty: boolean): void {
    void vscode.commands.executeCommand("setContext", "intellijGit.branchesPopupQueryEmpty", empty);
  }

  /** Space: Mark/Unmark As Favorite. */
  toggleFavoriteInPopup(): void {
    this._keys?.toggleFavorite();
  }

  /** →: open the actions of the selected ref (or expand a node). */
  rightInPopup(): void {
    this._keys?.right();
  }

  /** ←: collapse a folder, or in a ref's actions go back to the branches. */
  leftInPopup(): void {
    this._keys?.left();
  }

  /** Back from a ref's actions to the branches (WizardPopup goBack; the Quick Pick's Esc hides it). */
  backInPopup(): void {
    this._keys?.back();
  }

  private _topLevelItems(
    snapshot: RepositorySnapshot,
    expanded = new Set<string>(),
    searching = false,
    project: { repositories?: PopupItem[]; common?: boolean; diverged?: boolean } = {},
    collapsedFolders = new Set<string>(),
  ): PopupItem[] {
    const items: PopupItem[] = [];
    // GitDefaultBranchesPopup.warnThatBranchesDivergedIfNeeded
    if (project.diverged) {
      items.push({ label: `$(warning) ${BRANCHES_DIVERGED}`, detail: BRANCHES_DIVERGED_DESCRIPTION, disabled: true });
    }
    const runAction = (message: WebviewToExtensionMessage) => () => snapshot.services
      ? this._host.runBranchActionInRoots!(message, snapshot.services)
      : this._host.runBranchAction(message, snapshot.service);
    // Git.Experimental.Branch.Popup.Actions (New UI)
    items.push(
      {
        // Vcs.UpdateProject (⌘T / Ctrl+T).
        label: "$(arrow-down) Update Project…",
        description: shortcut("⌘T", "Ctrl+T"),
        run: () => vscode.commands.executeCommand("intellijGit.updateProject"),
      },
      {
        label: "$(git-commit) Commit…",
        description: shortcut("⌘K", "Ctrl+K"),
        run: () => vscode.commands.executeCommand("intellijGit.commit"),
      },
      {
        label: "$(arrow-up) Push…",
        description: shortcut("⇧⌘K", "Ctrl+Shift+K"),
        run: () => vscode.commands.executeCommand("intellijGit.push"),
      },
      { label: "", kind: vscode.QuickPickItemKind.Separator },
    );
    // Git.Branches.List: Git.Ongoing.Rebase.Actions, New Branch, New Worktree, Checkout Tag or Revision
    const ongoing: Record<string, Array<[string, WebviewToExtensionMessage]>> = {
      rebase: [
        ["Abort Rebase", { type: "rebase-abort" }],
        ["Continue Rebase", { type: "rebase-continue" }],
        ["Skip Commit", { type: "rebase-skip" }],
      ],
      merge: [["Abort Merge", { type: "merge-abort" }]],
      "cherry-pick": [
        ["Abort Cherry-Pick", { type: "cherry-pick-abort" }],
        ["Continue Cherry-Pick", { type: "cherry-pick-continue" }],
      ],
      revert: [["Abort Revert", { type: "revert-abort" }]],
    };
    for (const [label, message] of project.common ? [] : ongoing[snapshot.operation] ?? []) {
      items.push({ label, run: () => this._host.runBranchAction(message, snapshot.service) });
    }
    // GitCreateNewBranchAction / GitCheckoutFromInputAction: disabled in a fresh repository
    // (DvcsUtil.disableActionIfAnyRepositoryIsFresh, action.not.possible.in.fresh.repo.description).
    const fresh = (operation: string) => (snapshot.fresh
      ? { disabled: true, description: `${operation} is not possible before the first commit.` }
      : {});
    items.push(
      {
        label: "$(add) New Branch…",
        // Git.CreateNewBranch (⌥⌘N).
        description: shortcut("⌥⌘N", "Ctrl+Alt+N"),
        run: runAction({ type: "create-branch-dialog" }),
        ...fresh("Creating new branch"),
      },
      // GitCreateWorkingTreeAction works in one repository.
      ...(project.common ? [] : [{
        label: "New Worktree…",
        // GitWorkingTreeDialog chooses the branch ("From branch:" starts at "Select branch").
        run: runAction({ type: "new-worktree-from-ref", ref: "" }),
      }]),
      {
        label: "Checkout Tag or Revision…",
        // Several roots: the revision is checked out in every repository (GitCheckoutRevisionAction).
        run: () => snapshot.services
          ? vscode.commands.executeCommand("intellijGit.checkoutRevision", snapshot.services.map((service) => service.workspaceRoot))
          : vscode.commands.executeCommand("intellijGit.checkoutRevision"),
        ...fresh("Checkout"),
      },
    );
    // GitBranchesTreeFilters.byActions: unchecked, a search lists only branches (and repositories).
    if (searching && !this._state.get<boolean>(FILTER_BY_ACTION_KEY, true)) items.length = 0;
    if (project.repositories?.length && !(searching && !this._state.get<boolean>(FILTER_BY_REPOSITORY_KEY, true))) {
      items.push({ label: "", kind: vscode.QuickPickItemKind.Separator }, ...project.repositories);
    }

    const showRecent = this._state.get<boolean>(SHOW_RECENT_KEY, true);
    const showTags = this._state.get<boolean>(SHOW_TAGS_KEY, true);
    // A search lists the matches by full name, without folders.
    const grouping = this._state.get<boolean>(GROUP_BY_DIRECTORY_KEY, true) && !searching;
    const root = snapshot.service.workspaceRoot;
    const locals = snapshot.branches.filter((branch) => !branch.remote);
    const recent = showRecent ? snapshot.recent.filter((name) => locals.some((branch) => branch.name === name)) : [];
    const section = (label: string, refs: PopupItem[], expandedByDefault: boolean) => {
      if (refs.length === 0) return;
      if (searching || expandedByDefault || expanded.has(label)) {
        items.push({ label, kind: vscode.QuickPickItemKind.Separator }, ...refs);
      } else {
        items.push({ label: "", kind: vscode.QuickPickItemKind.Separator }, { label: `$(chevron-right) ${label}`, group: label });
      }
    };
    // GitBranchesTreeModel.getRefComparator: current, favorites, then (grouped by directory)
    // the names with a "/", then GitReference.REFS_NAMES_COMPARATOR.
    const byRefComparator = (kind: RefKind) => (a: string, b: string) =>
      Number(this._isCurrent(snapshot, kind, b)) - Number(this._isCurrent(snapshot, kind, a)) ||
      Number(isFavoriteRef(root, kind, b)) - Number(isFavoriteRef(root, kind, a)) ||
      (grouping ? Number(b.includes("/")) - Number(a.includes("/")) : 0) ||
      a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
    const rows = (kind: RefKind, section: string, names: string[]) => grouping
      ? this._groupedRefItems(snapshot, kind, names, section, collapsedFolders)
      : names.map((name) => this._refItem(snapshot, kind, name));

    // GitBranchesTreeSingleRepoModel: Local lists every local branch; only the matches of a
    // search leave out the ones Recent shows.
    const localNames = locals.map((branch) => branch.name).filter((name) => !(searching && recent.includes(name)));
    // GitRefTypeExt: common.local.branches / common.remote.branches / common.tags
    const groupLabel = (label: string) => (project.common ? `Common ${label === "Local" || label === "Remote" ? `${label} Branches` : label}` : label);
    // The recent tree keeps the checkout order (emptyBranchComparator).
    section("Recent", rows("local", "Recent", recent), true);
    // createTreePathFor puts a local branch under Recent whenever that node exists, so Local
    // only starts expanded without it.
    section(groupLabel("Local"), rows("local", "Local", localNames.sort(byRefComparator("local"))),
      !snapshot.detached && localNames.includes(snapshot.current) && recent.length === 0);
    section(groupLabel("Remote"), rows("remote", "Remote", snapshot.branches
      .filter((branch) => branch.remote)
      .map((branch) => branch.name)
      .sort(byRefComparator("remote"))), false);
    if (showTags) {
      section(groupLabel("Tags"), rows("tag", "Tags", snapshot.tags
        .map((tag) => tag.name)
        .sort(byRefComparator("tag"))), false);
    }
    return items;
  }

  /**
   * "Group by Directory": the refs under BranchesPrefixGroup folder nodes ("feature/login" under
   * "feature", remote branches under their remote). GitBranchesTreeModel.getSubTreeComparator puts
   * the current and favorite refs of a folder first, then its folders, then the other refs; the
   * sorted `names` decide the order otherwise.
   */
  private _groupedRefItems(
    snapshot: RepositorySnapshot,
    kind: RefKind,
    names: string[],
    section: string,
    collapsedFolders: Set<string>,
  ): PopupItem[] {
    type Folder = { name: string; path: string; refs: string[]; folders: Map<string, Folder> };
    const tree: Folder = { name: "", path: "", refs: [], folders: new Map() };
    for (const name of names) {
      const parts = name.split("/");
      let node = tree;
      for (const part of parts.slice(0, -1)) {
        let child = node.folders.get(part);
        if (!child) {
          child = { name: part, path: node.path ? `${node.path}/${part}` : part, refs: [], folders: new Map() };
          node.folders.set(part, child);
        }
        node = child;
      }
      node.refs.push(name);
    }
    const root = snapshot.service.workspaceRoot;
    const pinned = (name: string) => this._isCurrent(snapshot, kind, name) || isFavoriteRef(root, kind, name);
    const items: PopupItem[] = [];
    const visit = (node: Folder, depth: number) => {
      const indent = INDENT.repeat(depth);
      const ref = (name: string) => {
        const item = this._refItem(snapshot, kind, name, name.slice(name.lastIndexOf("/") + 1));
        items.push({ ...item, label: `${indent}${item.label}` });
      };
      // The recent tree is not sorted: its folders stay where their first branch is.
      if (section === "Recent") {
        const seen = new Set<string>();
        for (const name of names.filter((candidate) => candidate.startsWith(node.path ? `${node.path}/` : ""))) {
          const rest = node.path ? name.slice(node.path.length + 1) : name;
          const head = rest.split("/")[0];
          if (!rest.includes("/")) ref(name);
          else if (!seen.has(head)) {
            seen.add(head);
            folder(node.folders.get(head)!, depth);
          }
        }
        return;
      }
      node.refs.filter(pinned).forEach(ref);
      for (const child of node.folders.values()) folder(child, depth);
      node.refs.filter((name) => !pinned(name)).forEach(ref);
    };
    const folder = (node: Folder, depth: number) => {
      const key = `${section}:${node.path}`;
      const collapsed = collapsedFolders.has(key);
      items.push({ label: `${INDENT.repeat(depth)}$(chevron-${collapsed ? "right" : "down"}) $(folder) ${node.name}`, folder: key });
      if (!collapsed) visit(node, depth + 1);
    };
    visit(tree, 0);
    return items;
  }

  /** GitDefaultBranchesTreeRenderer: icon, name, in/out, tracked branch, star. */
  private _refItem(snapshot: RepositorySnapshot, kind: RefKind, name: string, displayName = name): PopupItem {
    const root = snapshot.service.workspaceRoot;
    const current = this._isCurrent(snapshot, kind, name);
    const favorite = isFavoriteRef(root, kind, name);
    // DvcsImplIcons.CurrentBranchLabel is a colored marker a Quick Pick cannot color: a check
    // keeps it apart from the tags.
    const icon = current ? "check" : favorite ? "star-full" : kind === "tag" ? "tag" : "git-branch";
    const branch = kind === "local" ? snapshot.branches.find((candidate) => !candidate.remote && candidate.name === name) : undefined;
    const description: string[] = [];
    if (branch?.upstream) {
      const shrink = (count: number) => (count > 99 ? "99+" : String(count));
      // DvcsImplIcons.Incoming / Outgoing arrows.
      if (branch.behind) description.push(`$(arrow-down)${shrink(branch.behind)}`);
      if (branch.ahead) description.push(`$(arrow-up)${shrink(branch.ahead)}`);
      description.push(branch.upstream);
    }
    return {
      label: `$(${icon}) ${displayName}`,
      description: description.join(" ") || undefined,
      ref: { kind, name },
      buttons: [{
        iconPath: new vscode.ThemeIcon(favorite ? "star-full" : "star-empty"),
        tooltip: "Mark/Unmark As Favorite",
      }],
    };
  }

  /** The Git.Branch actions of one ref (GitSingleRefActions). */
  private async _showRefActions(
    snapshot: RepositorySnapshot,
    ref: { kind: RefKind; name: string },
    back: () => void,
  ): Promise<void> {
    const quickPick = vscode.window.createQuickPick<PopupItem>();
    quickPick.title = ref.kind === "tag" ? `Tag '${ref.name}'` : `Branch '${ref.name}'`;
    quickPick.placeholder = "Select an action";
    quickPick.buttons = [vscode.QuickInputButtons.Back];
    quickPick.items = ref.kind === "tag"
      ? this._tagActions(snapshot, ref.name)
      : this._branchActions(snapshot, ref.name, true);
    if (snapshot.fresh) {
      // GitSingleRefAction.update: disableActionIfAnyRepositoryIsFresh (action.not.possible.in.fresh.repo.generic).
      quickPick.placeholder = "Action is not possible before the first commit.";
      quickPick.items = quickPick.items.map((item) => (item.kind === vscode.QuickPickItemKind.Separator ? item : { ...item, disabled: true }));
    }
    // Leaving the step another way than by an action (Esc) returns to the parent step
    // (WizardPopup goBack); the Quick Pick handles Esc itself, so this is its hide.
    let leaving = false;
    const goBack = () => {
      if (leaving) return;
      leaving = true;
      quickPick.hide();
      back();
    };
    quickPick.onDidTriggerButton((button) => {
      if (button === vscode.QuickInputButtons.Back) goBack();
    });
    const accept = (item: PopupItem | undefined) => {
      if (!item || item.disabled || item.kind === vscode.QuickPickItemKind.Separator) return;
      leaving = true;
      quickPick.hide();
      if (item.ref) {
        void this._showRefActions(snapshot, item.ref, () => void this._showRefActions(snapshot, ref, back));
      } else {
        void this._run(item.run);
      }
    };
    quickPick.onDidAccept(() => accept(quickPick.selectedItems[0]));
    // WizardPopup: Esc and ← return to the parent step, → opens a nested step (Tracked Branch).
    const keys: PopupKeys = {
      toggleFavorite: () => undefined,
      right: () => {
        const [item] = quickPick.activeItems;
        if (item?.ref) accept(item);
      },
      left: goBack,
      back: goBack,
    };
    this._activate(keys, true);
    quickPick.onDidChangeValue((value) => this._setQueryEmpty(value === ""));
    quickPick.onDidHide(() => {
      this._deactivate(keys);
      quickPick.dispose();
      goBack();
    });
    quickPick.show();
  }

  private _branchActions(snapshot: RepositorySnapshot, name: string, includeTracked: boolean): PopupItem[] {
    const run = (message: WebviewToExtensionMessage) => () => snapshot.services
      ? this._host.runBranchActionInRoots!(message, snapshot.services)
      : this._host.runBranchAction(message, snapshot.service);
    const info = snapshot.branches.find((branch) => branch.name === name);
    const isRemote = Boolean(info?.remote);
    const isCurrent = !isRemote && name === snapshot.current;
    const current = snapshot.currentLabel;
    const otherWorktree = isRemote ? undefined : snapshot.otherWorktrees.find((worktree) => worktree.branch === name);
    const hasRemotes = snapshot.remotes.length > 0;
    const items: PopupItem[] = [];
    const separator = () => {
      if (items.length > 0 && items[items.length - 1].kind !== vscode.QuickPickItemKind.Separator) {
        items.push({ label: "", kind: vscode.QuickPickItemKind.Separator });
      }
    };

    if (!isCurrent) items.push({ label: "Checkout", run: run({ type: "checkout-branch", name }) });
    if (otherWorktree) items.push({ label: "Open Worktree…", run: run({ type: "open-worktree", path: otherWorktree.path }) });
    // The Git.Branch submenu has no icons (branches-ij-sub-login.png).
    items.push({ label: `New Branch from ${quoted(name)}…`, run: run({ type: "new-branch-from-branch", from: name }) });
    if (!isCurrent && !otherWorktree) {
      items.push({ label: `Checkout and Rebase onto ${quoted(current)}`, run: run({ type: "checkout-and-rebase", name }) });
    }
    // GitCheckoutWithUpdateAction: disabled without a tracked branch
    // (branches.tracking.branch.doesn.t.configured.for.s).
    if (!isRemote && !isCurrent && hasRemotes) {
      items.push(info?.upstream
        ? { label: "Checkout and Update", run: run({ type: "checkout-and-update", name }) }
        : { label: "Checkout and Update", description: `Tracked branch is not configured for ${quoted(name)}`, disabled: true });
    }
    separator();
    if (!isCurrent) items.push({ label: `Compare with ${quoted(current)}`, run: run({ type: "compare-with-current", name }) });
    items.push({ label: "Show Diff with Working Tree", run: run({ type: "show-diff-with-working-tree", ref: name }) });
    separator();
    if (!isCurrent) {
      if (!snapshot.detached) {
        items.push({ label: `Rebase ${quoted(current)} onto ${quoted(name)}`, run: run({ type: "rebase-onto", name }) });
      }
      items.push({ label: `Merge ${quoted(name)} into ${quoted(current)}`, run: run({ type: "merge-branch", name }) });
    }
    if (!isRemote) {
      separator();
      items.push({ label: `New Worktree from ${quoted(name)}…`, run: run({ type: "new-worktree-from-ref", ref: name }) });
    }
    separator();
    if (isRemote) {
      if (!snapshot.detached) {
        const remote = info!.remote!;
        const branch = name.slice(remote.length + 1);
        items.push(
          { label: `Pull into ${quoted(current)} Using Rebase`, run: run({ type: "pull-with-options", remote, branch, strategy: "rebase" }) },
          { label: `Pull into ${quoted(current)} Using Merge`, run: run({ type: "pull-with-options", remote, branch, strategy: "merge" }) },
        );
      }
    } else {
      // GitUpdateSelectedBranchAction: shown with remotes, disabled without a tracked branch.
      if (hasRemotes) {
        items.push(info?.upstream
          ? { label: "Update", run: run({ type: "update-branch", name, strategy: "merge" }) }
          : { label: "Update", description: `Tracked branch is not configured for ${quoted(name)}`, disabled: true });
      }
      const pushRemote = info?.upstream?.split("/")[0] || snapshot.remotes[0] || "origin";
      // Only Rename… shows its shortcut in this submenu (branches-ij-sub-login.png).
      items.push({
        label: "Push…",
        run: async () => {
          await vscode.commands.executeCommand("intellijGit.gitLog.focus");
          await run({ type: "fetch-push-preview", remote: pushRemote, branch: name, upstream: info?.upstream })();
        },
      });
      // GitTrackedBranchActionGroup
      const tracked = info?.upstream;
      if (includeTracked && tracked && snapshot.branches.some((branch) => branch.remote && branch.name === tracked)) {
        items.push({ label: `Tracked Branch '${tracked}'`, description: "›", ref: { kind: "remote", name: tracked } });
      }
      separator();
      items.push({ label: "Rename…", description: "F2", run: run({ type: "rename-branch-dialog", name }) });
    }
    // GitDeleteRefAction: disabled for a protected remote branch (isRemoteBranchProtected).
    if (isRemote && isProtectedBranch(name.slice(info!.remote!.length + 1), protectedBranchPatterns())) {
      items.push({ label: "Delete", description: "(protected)", disabled: true });
    } else if (!isCurrent) {
      items.push({
        label: "Delete",
        run: run(isRemote
          ? { type: "delete-remote-branch", name: name.slice(info!.remote!.length + 1), remote: info!.remote! }
          : { type: "delete-branch", name, force: false }),
      });
    }
    while (items.length > 0 && items[items.length - 1].kind === vscode.QuickPickItemKind.Separator) items.pop();
    return items;
  }

  private _tagActions(snapshot: RepositorySnapshot, name: string): PopupItem[] {
    const run = (message: WebviewToExtensionMessage) => () => snapshot.services
      ? this._host.runBranchActionInRoots!(message, snapshot.services)
      : this._host.runBranchAction(message, snapshot.service);
    const isCurrent = this._isCurrent(snapshot, "tag", name);
    const items: PopupItem[] = [];
    if (!isCurrent) items.push({ label: "Checkout", run: run({ type: "checkout-branch", name }) });
    items.push(
      { label: "", kind: vscode.QuickPickItemKind.Separator },
      { label: "Show Diff with Working Tree", run: run({ type: "show-diff-with-working-tree", ref: name }) },
    );
    if (!isCurrent) {
      // branches-ij-sub-tag.png: Merge is in its own group.
      items.push(
        { label: "", kind: vscode.QuickPickItemKind.Separator },
        { label: `Merge ${quoted(name)} into ${quoted(snapshot.currentLabel)}`, run: run({ type: "merge-branch", name }) },
      );
    }
    items.push(
      { label: "", kind: vscode.QuickPickItemKind.Separator },
      { label: `New Worktree from ${quoted(name)}…`, run: run({ type: "new-worktree-from-ref", ref: name }) },
    );
    if (snapshot.remotes.length > 0) {
      items.push({ label: "", kind: vscode.QuickPickItemKind.Separator });
      for (const remote of snapshot.remotes) {
        items.push({ label: `Push to ${remote}`, run: run({ type: "push-tag", name, remote }) });
      }
    }
    if (!isCurrent) {
      items.push(
        { label: "", kind: vscode.QuickPickItemKind.Separator },
        { label: "Delete", run: run({ type: "delete-tag", name }) },
      );
    }
    return items;
  }

  /**
   * Git.Branches.Popup.Settings: "Filter by" Actions / Repositories (one root: "Show Actions in
   * Search Results"), Group by Directory, Execute Branch Operations on All Roots, Show Recent
   * Branches, Show Tags. ("Restore Popup Size" has no counterpart: a Quick Pick is not resizable.)
   */
  /** @param multiRoot GitBranchesTreePopupTrackReposSynchronouslyAction (requireMultiRoot): sync.setting. */
  private async _showSettings(multiRoot = false): Promise<void> {
    const SYNC_KEY = "rootSync";
    type SettingItem = vscode.QuickPickItem & { key?: string };
    const toggle = (label: string, key: string, fallback = true): SettingItem =>
      ({ label, picked: this._state.get<boolean>(key, fallback), key });
    const items: SettingItem[] = [
      // GitBranchesTreePopupFilterSeparatorWithText / action.git.branches.popup.filter.by.*
      ...(multiRoot
        ? [
            // separator.git.branches.popup.filter.by (ij/c12-ij-mr-popup-settings.png)
            { label: "Add in Search Results", kind: vscode.QuickPickItemKind.Separator },
            toggle("Actions", FILTER_BY_ACTION_KEY),
            toggle("Repositories", FILTER_BY_REPOSITORY_KEY),
            { label: "", kind: vscode.QuickPickItemKind.Separator },
          ]
        : [toggle("Show Actions in Search Results", FILTER_BY_ACTION_KEY)]),
      // action.git.branches.group.by.prefix.text of the installed IDE (the source checkout still says "Group by Directory").
      toggle("Group by Prefix", GROUP_BY_DIRECTORY_KEY),
      ...(multiRoot
        ? [{ label: "Execute Branch Operations on All Roots", picked: shouldExecuteOnAllRoots(this._state), key: SYNC_KEY }]
        : []),
      toggle("Show Recent Branches", SHOW_RECENT_KEY),
      toggle("Show Tags", SHOW_TAGS_KEY),
    ];
    const picked = await vscode.window.showQuickPick(items, { title: "Settings", canPickMany: true });
    if (!picked) return;
    const selected = new Set(picked.map((item) => item.key));
    if (multiRoot) await setRootSync(this._state, selected.has(SYNC_KEY) ? "SYNC" : "DONT_SYNC");
    for (const item of items) {
      if (item.key && item.key !== SYNC_KEY) await this._state.update(item.key, selected.has(item.key));
    }
  }

  private async _run(run: (() => unknown) | undefined): Promise<void> {
    if (!run) return;
    try {
      await run();
    } catch (error: any) {
      vscode.window.showErrorMessage(`Operation failed: ${error?.message ?? error}`);
    }
    void this.refreshStatus();
  }

  private _isCurrent(snapshot: RepositorySnapshot, kind: RefKind, name: string): boolean {
    if (kind === "local") return name === snapshot.current;
    if (kind === "tag" && snapshot.detached) {
      const tag = snapshot.tags.find((candidate) => candidate.name === name);
      return Boolean(tag && snapshot.currentLabel && tag.hash.startsWith(snapshot.currentLabel));
    }
    return false;
  }

  private _inOutTooltip(incoming: number, outgoing: number): string {
    const commits = (count: number) => (count === 1 ? "commit" : "commits");
    if (incoming && outgoing) return `${incoming} incoming and ${outgoing} outgoing commits`;
    if (incoming) return `${incoming} incoming ${commits(incoming)}`;
    if (outgoing) return `${outgoing} outgoing ${commits(outgoing)}`;
    return "";
  }

  private _rebasingBranch(service: GitService): string | undefined {
    try {
      const gitDir = resolveGitDir(service.workspaceRoot);
      for (const dir of ["rebase-merge", "rebase-apply"]) {
        const file = path.join(gitDir, dir, "head-name");
        if (fs.existsSync(file)) return fs.readFileSync(file, "utf-8").trim().replace(/^refs\/heads\//, "");
      }
    } catch {
      // Fall back to the current branch text.
    }
    return undefined;
  }

  private async _snapshot(service: GitService, full: boolean): Promise<RepositorySnapshot> {
    const { branches, tags, current } = await service.getBranches();
    const detached = !current || current === "HEAD";
    // GitService.getBranches lists the unborn branch of a fresh repository without a commit hash.
    const fresh = branches.some((branch) => branch.current && !branch.remote && branch.lastCommitHash === "");
    const currentLabel = detached
      ? (await service.gitAllowNonZero(["rev-parse", "--short", "HEAD"])).trim() || "HEAD"
      : current;
    const [recent, remotes, worktrees] = full
      ? await Promise.all([
          service.getRecentCheckoutBranches().catch(() => [] as string[]),
          service.getRemotes().catch(() => [] as string[]),
          service.worktreeList().catch(() => [] as WorktreeInfo[]),
        ])
      : [[], [], []];
    const realPath = (value: string) => {
      try {
        return fs.realpathSync(value);
      } catch {
        return path.resolve(value);
      }
    };
    const ownRoot = realPath(service.workspaceRoot);
    return {
      service,
      branches,
      tags,
      current,
      detached,
      fresh,
      currentLabel,
      recent,
      remotes,
      otherWorktrees: worktrees.filter((worktree) => !worktree.prunable && realPath(worktree.path) !== ownRoot),
      operation: service.getOperationState().type,
    };
  }
}
