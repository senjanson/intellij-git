import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import type { GitService } from "../git/GitService";
import { resolveGitDir } from "../git/GitPaths";
import { isFavoriteRef } from "../git/BranchFavorites";
import type { BranchInfo, TagInfo, WebviewToExtensionMessage, WorktreeInfo } from "../types";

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
}

type RefKind = "local" | "remote" | "tag";

type PopupItem = vscode.QuickPickItem & {
  run?: () => unknown;
  ref?: { kind: RefKind; name: string };
};

type RepositorySnapshot = {
  service: GitService;
  branches: BranchInfo[];
  tags: TagInfo[];
  current: string;
  detached: boolean;
  currentLabel: string;
  recent: string[];
  remotes: string[];
  otherWorktrees: WorktreeInfo[];
  operation: ReturnType<GitService["getOperationState"]>["type"];
};

const SHOW_RECENT_KEY = "intellijGit.branchesPopup.showRecent";
const SHOW_TAGS_KEY = "intellijGit.branchesPopup.showTags";

const isMac = process.platform === "darwin";
const shortcut = (mac: string, other: string) => (isMac ? mac : other);

/** GitBranchPopupActions.truncateBranchName (MAX_BRANCH_NAME_LENGTH = 40). */
function truncate(name: string): string {
  return name.length <= 40 ? name : `${name.slice(0, 19)}…${name.slice(-20)}`;
}

const quoted = (name: string) => `'${truncate(name)}'`;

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

  /** GitBranchUtil.getDisplayableBranchText + BranchIconUtil.getBranchIcon. */
  async refreshStatus(): Promise<void> {
    const generation = ++this._statusGeneration;
    let service: GitService;
    try {
      service = this._host.getGitService();
      if (!(await service.isGitRepo())) {
        if (generation === this._statusGeneration && !this._disposed) this._statusItem.hide();
        return;
      }
      const snapshot = await this._snapshot(service, false);
      if (generation !== this._statusGeneration || this._disposed) return;
      const branch = snapshot.branches.find((candidate) => !candidate.remote && candidate.name === snapshot.current);
      const incoming = branch?.upstream ? branch.behind : 0;
      const outgoing = branch?.upstream ? branch.ahead : 0;
      const operationText: Record<string, string> = {
        rebase: `Rebasing ${this._rebasingBranch(service) ?? snapshot.currentLabel}`,
        merge: `Merging ${snapshot.currentLabel}`,
        "cherry-pick": `Cherry-picking in ${snapshot.currentLabel}`,
        revert: `Reverting in ${snapshot.currentLabel}`,
      };
      const inProgress = snapshot.operation !== "none";
      const arrows = !inProgress && !snapshot.detached
        ? `${incoming ? " $(call-incoming)" : ""}${outgoing ? " $(call-outgoing)" : ""}`
        : "";
      this._statusItem.text = inProgress
        ? `$(warning) ${operationText[snapshot.operation]}`
        : `$(git-branch) ${truncate(snapshot.currentLabel)}${arrows}`;
      const tooltip: string[] = [];
      if (snapshot.detached) tooltip.push("Git: Detached HEAD doesn't point to any branch");
      else if (snapshot.operation === "rebase") tooltip.push("Git: Rebase in progress");
      else tooltip.push(`Git Branch: ${snapshot.current}`);
      const inOut = this._inOutTooltip(incoming, outgoing);
      if (inOut) tooltip.push(inOut);
      this._statusItem.tooltip = tooltip.join("\n");
      this._statusItem.show();
    } catch {
      if (generation === this._statusGeneration && !this._disposed) this._statusItem.hide();
    }
  }

  // ── Git Branches popup ──

  async show(): Promise<void> {
    const service = this._host.getGitService();
    let snapshot: RepositorySnapshot;
    try {
      snapshot = await this._snapshot(service, true);
    } catch (error: any) {
      vscode.window.showErrorMessage(`Git Branches: ${error?.message ?? error}`);
      return;
    }

    const quickPick = vscode.window.createQuickPick<PopupItem>();
    const fetchButton: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon("repo-fetch"), tooltip: "Fetch" };
    const settingsButton: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon("gear"), tooltip: "Settings" };
    quickPick.title = "Git Branches";
    // git.branches.popup.search.field.empty.text
    quickPick.placeholder = "Search for branches and actions";
    quickPick.buttons = [fetchButton, settingsButton];
    quickPick.matchOnDescription = false;
    const render = () => {
      quickPick.items = this._topLevelItems(snapshot);
    };
    render();

    quickPick.onDidTriggerButton(async (button) => {
      if (button === fetchButton) {
        quickPick.busy = true;
        try {
          await this._host.runBranchAction({ type: "quick-fetch" }, service);
          snapshot = await this._snapshot(service, true);
          render();
        } finally {
          quickPick.busy = false;
        }
      } else if (button === settingsButton) {
        quickPick.hide();
        await this._showSettings();
        void this.show();
      }
    });
    quickPick.onDidTriggerItemButton(async ({ item }) => {
      // GitBranchesTreeRenderer: click on the star toggles the favorite.
      if (!item.ref) return;
      await this._host.runBranchAction({ type: "toggle-branch-favorite", refType: item.ref.kind, name: item.ref.name }, service);
      const active = item.ref;
      render();
      const again = quickPick.items.find((candidate) =>
        candidate.ref?.kind === active.kind && candidate.ref.name === active.name);
      if (again) quickPick.activeItems = [again];
    });
    quickPick.onDidAccept(() => {
      const [item] = quickPick.selectedItems;
      if (!item) return;
      quickPick.hide();
      if (item.ref) void this._showRefActions(snapshot, item.ref, () => void this.show());
      else void this._run(item.run);
    });
    quickPick.onDidHide(() => quickPick.dispose());
    quickPick.show();
  }

  private _topLevelItems(snapshot: RepositorySnapshot): PopupItem[] {
    const items: PopupItem[] = [];
    // Git.Experimental.Branch.Popup.Actions (New UI)
    items.push(
      {
        // Vcs.UpdateProject (this extension binds ⌘T to Fetch, so no shortcut is shown).
        label: "$(call-incoming) Update Project…",
        run: () => vscode.commands.executeCommand("intellijGit.updateProject"),
      },
      {
        label: "$(git-commit) Commit…",
        description: shortcut("⌘K", "Ctrl+K"),
        run: () => vscode.commands.executeCommand("intellijGit.commit"),
      },
      {
        label: "$(call-outgoing) Push…",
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
    for (const [label, message] of ongoing[snapshot.operation] ?? []) {
      items.push({ label, run: () => this._host.runBranchAction(message, snapshot.service) });
    }
    items.push(
      {
        label: "$(add) New Branch…",
        run: () => this._host.runBranchAction({ type: "create-branch-dialog" }, snapshot.service),
      },
      {
        label: "New Worktree…",
        run: () => this._pickWorktreeSource(snapshot),
      },
      {
        label: "Checkout Tag or Revision…",
        run: () => vscode.commands.executeCommand("intellijGit.checkoutRevision"),
      },
    );

    const showRecent = this._state.get<boolean>(SHOW_RECENT_KEY, true);
    const showTags = this._state.get<boolean>(SHOW_TAGS_KEY, true);
    const root = snapshot.service.workspaceRoot;
    const locals = snapshot.branches.filter((branch) => !branch.remote);
    const recent = showRecent ? snapshot.recent.filter((name) => locals.some((branch) => branch.name === name)) : [];
    const section = (label: string, refs: PopupItem[]) => {
      if (refs.length === 0) return;
      items.push({ label, kind: vscode.QuickPickItemKind.Separator }, ...refs);
    };
    const byRefComparator = (kind: RefKind) => (a: string, b: string) =>
      Number(this._isCurrent(snapshot, kind, b)) - Number(this._isCurrent(snapshot, kind, a)) ||
      Number(isFavoriteRef(root, kind, b)) - Number(isFavoriteRef(root, kind, a)) ||
      a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

    section("Recent", recent.map((name) => this._refItem(snapshot, "local", name)));
    section("Local", locals
      .map((branch) => branch.name)
      .filter((name) => !recent.includes(name))
      .sort(byRefComparator("local"))
      .map((name) => this._refItem(snapshot, "local", name)));
    section("Remote", snapshot.branches
      .filter((branch) => branch.remote)
      .map((branch) => branch.name)
      .sort(byRefComparator("remote"))
      .map((name) => this._refItem(snapshot, "remote", name)));
    if (showTags) {
      section("Tags", snapshot.tags
        .map((tag) => tag.name)
        .sort(byRefComparator("tag"))
        .map((name) => this._refItem(snapshot, "tag", name)));
    }
    return items;
  }

  /** GitDefaultBranchesTreeRenderer: icon, name, in/out, tracked branch, star. */
  private _refItem(snapshot: RepositorySnapshot, kind: RefKind, name: string): PopupItem {
    const root = snapshot.service.workspaceRoot;
    const current = this._isCurrent(snapshot, kind, name);
    const favorite = isFavoriteRef(root, kind, name);
    const icon = current ? "tag" : favorite ? "star-full" : kind === "tag" ? "tag" : "git-branch";
    const branch = kind === "local" ? snapshot.branches.find((candidate) => !candidate.remote && candidate.name === name) : undefined;
    const description: string[] = [];
    if (branch?.upstream) {
      const shrink = (count: number) => (count > 99 ? "99+" : String(count));
      if (branch.behind) description.push(`$(call-incoming)${shrink(branch.behind)}`);
      if (branch.ahead) description.push(`$(call-outgoing)${shrink(branch.ahead)}`);
      description.push(branch.upstream);
    }
    return {
      label: `$(${icon}) ${name}`,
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
    quickPick.onDidTriggerButton((button) => {
      if (button !== vscode.QuickInputButtons.Back) return;
      quickPick.hide();
      back();
    });
    quickPick.onDidAccept(() => {
      const [item] = quickPick.selectedItems;
      if (!item) return;
      quickPick.hide();
      if (item.ref) {
        void this._showRefActions(snapshot, item.ref, () => void this._showRefActions(snapshot, ref, back));
      } else {
        void this._run(item.run);
      }
    });
    quickPick.onDidHide(() => quickPick.dispose());
    quickPick.show();
  }

  private _branchActions(snapshot: RepositorySnapshot, name: string, includeTracked: boolean): PopupItem[] {
    const run = (message: WebviewToExtensionMessage) => () => this._host.runBranchAction(message, snapshot.service);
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
    items.push({ label: `$(add) New Branch from ${quoted(name)}…`, run: run({ type: "new-branch-from-branch", from: name }) });
    if (!isCurrent && !otherWorktree) {
      items.push({ label: `Checkout and Rebase onto ${quoted(current)}`, run: run({ type: "checkout-and-rebase", name }) });
    }
    if (!isRemote && !isCurrent && hasRemotes && info?.upstream) {
      items.push({ label: "Checkout and Update", run: run({ type: "checkout-and-update", name }) });
    }
    separator();
    if (!isCurrent) items.push({ label: `$(diff) Compare with ${quoted(current)}`, run: run({ type: "compare-with-current", name }) });
    items.push({ label: "$(diff) Show Diff with Working Tree", run: run({ type: "show-diff-with-working-tree", ref: name }) });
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
      if (hasRemotes && info?.upstream) {
        items.push({ label: "Update", run: run({ type: "update-branch", name, strategy: "merge" }) });
      }
      const pushRemote = info?.upstream?.split("/")[0] || snapshot.remotes[0] || "origin";
      items.push({
        label: "Push…",
        description: shortcut("⇧⌘K", "Ctrl+Shift+K"),
        run: async () => {
          await vscode.commands.executeCommand("intellijGit.gitLog.focus");
          await this._host.runBranchAction({ type: "fetch-push-preview", remote: pushRemote, branch: name, upstream: info?.upstream }, snapshot.service);
        },
      });
      // GitTrackedBranchActionGroup
      const tracked = info?.upstream;
      if (includeTracked && tracked && snapshot.branches.some((branch) => branch.remote && branch.name === tracked)) {
        items.push({ label: `Tracked Branch '${tracked}'`, description: "›", ref: { kind: "remote", name: tracked } });
      }
      separator();
      items.push({ label: "Rename…", run: run({ type: "rename-branch-dialog", name }) });
    }
    if (!isCurrent) {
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
    const run = (message: WebviewToExtensionMessage) => () => this._host.runBranchAction(message, snapshot.service);
    const isCurrent = this._isCurrent(snapshot, "tag", name);
    const items: PopupItem[] = [];
    if (!isCurrent) items.push({ label: "Checkout", run: run({ type: "checkout-branch", name }) });
    items.push(
      { label: "", kind: vscode.QuickPickItemKind.Separator },
      { label: "$(diff) Show Diff with Working Tree", run: run({ type: "show-diff-with-working-tree", ref: name }) },
    );
    if (!isCurrent) {
      items.push({ label: `Merge ${quoted(name)} into ${quoted(snapshot.currentLabel)}`, run: run({ type: "merge-branch", name }) });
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

  /** GitCreateWorkingTreeAction from the popup: choose the source branch first. */
  private async _pickWorktreeSource(snapshot: RepositorySnapshot): Promise<void> {
    const picked = await vscode.window.showQuickPick(
      [
        ...snapshot.branches.filter((branch) => !branch.remote).map((branch) => ({ label: `$(git-branch) ${branch.name}`, ref: branch.name })),
        ...snapshot.tags.map((tag) => ({ label: `$(tag) ${tag.name}`, ref: tag.name })),
      ],
      { title: "New Worktree", placeHolder: "From branch:" },
    );
    if (picked) await this._host.runBranchAction({ type: "new-worktree-from-ref", ref: picked.ref }, snapshot.service);
  }

  /** Git.Branches.Popup.Settings: Show Recent Branches, Show Tags. */
  private async _showSettings(): Promise<void> {
    const showRecent = this._state.get<boolean>(SHOW_RECENT_KEY, true);
    const showTags = this._state.get<boolean>(SHOW_TAGS_KEY, true);
    const picked = await vscode.window.showQuickPick(
      [
        { label: "Show Recent Branches", picked: showRecent, key: SHOW_RECENT_KEY },
        { label: "Show Tags", picked: showTags, key: SHOW_TAGS_KEY },
      ],
      { title: "Settings", canPickMany: true },
    );
    if (!picked) return;
    const selected = new Set(picked.map((item) => item.key));
    await this._state.update(SHOW_RECENT_KEY, selected.has(SHOW_RECENT_KEY));
    await this._state.update(SHOW_TAGS_KEY, selected.has(SHOW_TAGS_KEY));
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
      currentLabel,
      recent,
      remotes,
      otherWorktrees: worktrees.filter((worktree) => !worktree.prunable && realPath(worktree.path) !== ownRoot),
      operation: service.getOperationState().type,
    };
  }
}
