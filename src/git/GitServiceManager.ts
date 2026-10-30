import * as vscode from "vscode";
import { AsyncLocalStorage } from "async_hooks";
import { GitService } from "./GitService";
import * as fs from "fs";
import * as path from "path";
import { findRepositoryRoot, ignoreRuleFiles, innermostRepositoryRoot, isGitRootDirectory, isIgnoredInRepository, scanRepositoryRoots } from "./GitPaths";

export const fixedGitService = Symbol("intellijGit.fixedGitService");

/** How often the ignore rule files outside the workspace are checked for changes. */
const RULE_FILE_POLL_MS = 1000;

/** Resolve a dynamic workspace proxy to the concrete service selected now. */
export function resolveFixedGitService(service: GitService): GitService {
  return ((service as unknown as Record<PropertyKey, unknown>)[
    fixedGitService
  ] as GitService | undefined) ?? service;
}

export class GitServiceManager {
  /** By repository root: workspace folders of one repository share it. */
  private readonly _services = new Map<string, GitService>();
  /** Directory (workspace folder or repository root) -> its repository root. */
  private readonly _repositoryRoots = new Map<string, string>();
  /**
   * What the user works in: a file or directory chosen (the active editor's file, a panel's
   * root). Its root is derived when asked, from the roots of that moment, so no update of the
   * roots, however late or superseded, changes the choice itself.
   */
  private _preferredPath?: string;
  private readonly _serviceContext = new AsyncLocalStorage<GitService>();
  /** Roots VcsRootDetector found below the workspace folders (nested repositories, submodules). */
  private _detectedRoots: string[] = [];
  /** Repositories found below the folders that are no roots: their directory is ignored by the repository above. */
  private _unregisteredRoots = new Set<string>();
  /** The last scan of the folders for repositories, and the folders it scanned. */
  private _scan?: { folders: string; roots: string[] };
  /** The run of the roots update, and the one waiting behind it that later requests join. */
  private _rootsRun: Promise<void> = Promise.resolve();
  private _rootsQueued?: { scan: boolean; done: Promise<void> };
  /** The ignore rule files outside the working trees that are watched, each with its unwatch. */
  private readonly _ruleWatchers = new Map<string, () => void>();
  /** Disposed: no update is queued or published, no file watched again. */
  private _disposed = false;
  /** While an update could not decide everything (Git failed), the next one it scheduled. */
  private _retry?: ReturnType<typeof setTimeout>;
  /** How long after an undecided update the next one runs. */
  static ignoreRulesRetryMs = 5000;
  private readonly _rootsListeners = new Set<() => void>();

  runWithGitService<T>(service: GitService, task: () => T): T {
    return this._serviceContext.run(service, task);
  }

  setPreferredWorkspaceRoot(root?: string): void {
    this._preferredPath = root;
  }

  setPreferredWorkspaceRootForUri(uri?: vscode.Uri): void {
    if (!uri) {
      return;
    }
    // Virtual Git revision documents and files outside the workspace do not
    // identify a repository. Keep the last real workspace selection instead
    // of falling back to the first root and making the panels jump repos.
    if (vscode.workspace.getWorkspaceFolder(uri)) this._preferredPath = uri.fsPath;
  }

  /**
   * The root a file or directory belongs to: the innermost registered root between it and its
   * workspace folder, else the folder. Selecting a file and running a command on it agree.
   */
  private _rootOf(uri: vscode.Uri): string | undefined {
    const workspaceRoot = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath;
    if (!workspaceRoot) return undefined;
    return innermostRepositoryRoot(uri.fsPath, workspaceRoot, this._unregisteredRoots) ?? workspaceRoot;
  }

  /** {@link _rootOf} for a path: its innermost workspace folder is the one VS Code gives a file. */
  private _rootOfPath(fsPath: string): string | undefined {
    const workspaceRoot = this.getAllWorkspaceRoots()
      .filter((root) => isWithin(fsPath, root))
      .sort((x, y) => y.length - x.length)[0];
    if (!workspaceRoot) return undefined;
    return innermostRepositoryRoot(fsPath, workspaceRoot, this._unregisteredRoots) ?? workspaceRoot;
  }

  getAllWorkspaceRoots(): string[] {
    return (
      vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath) ?? []
    );
  }

  resolveWorkspaceRoot(uri?: vscode.Uri): string | undefined {
    if (uri) {
      return vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath;
    }
    const preferred = this._preferredPath;
    if (preferred) {
      const root = this._rootOfPath(preferred);
      if (root) return root;
      // Panels pass the repository root of their service back, which differs
      // from the workspace folder when the folder lies below the root.
      if (this.getAllWorkspaceRoots().some((folder) => this.repositoryRoot(folder) === preferred)) return preferred;
    }
    const activeUri = vscode.window.activeTextEditor?.document.uri;
    if (activeUri) {
      const activeRoot = vscode.workspace.getWorkspaceFolder(activeUri)?.uri.fsPath;
      if (activeRoot) return activeRoot;
    }
    return this.getAllWorkspaceRoots()[0];
  }

  getGitService(uri?: vscode.Uri): GitService {
    if (!uri) {
      const contextualService = this._serviceContext.getStore();
      if (contextualService) {
        return contextualService;
      }
    }
    // A file belongs to the innermost root that holds it (nested repository, submodule).
    const root = uri ? this._rootOf(uri) : this.resolveWorkspaceRoot();
    if (!root) {
      throw new Error("No workspace folder is available for IntelliJ Git.");
    }
    return this.getGitServiceByRoot(root);
  }

  /**
   * The Git root `directory` belongs to (IntelliJ's VCS root); the service
   * runs every command there. Outside a repository the directory stands for
   * itself.
   */
  repositoryRoot(directory: string): string {
    let root = this._repositoryRoots.get(directory);
    if (root === undefined) {
      // A folder outside any repository stands for the first root found below it.
      root = findRepositoryRoot(directory) ??
        this._detectedRoots.find((detected) => isWithin(detected, directory)) ??
        directory;
      this._repositoryRoots.set(directory, root);
    }
    return root;
  }

  /** Workspace folders changed or a repository was created: find the roots again. */
  forgetRepositoryRoots(): void {
    this._repositoryRoots.clear();
  }

  /**
   * VcsRootDetectorImpl.scanForRootsInContentRoots: look for Git roots below
   * every workspace folder. Listeners hear about a changed set of roots.
   */
  detectRepositoryRoots(): Promise<void> {
    return this._queueRootsUpdate(true);
  }

  /**
   * Decide again which repositories found below the folders are roots, without scanning the
   * folders: what a repository ignores changes with its ignore files, its config, its index
   * (a tracked submodule is never ignored) and the global rules. Cheap: one `git check-ignore`
   * per nested repository. Runs after every status load and on changes of the global rules.
   */
  reevaluateRepositoryRoots(): Promise<void> {
    return this._queueRootsUpdate(false);
  }

  /** One update runs at a time; requests made meanwhile share the single one queued behind it. */
  private _queueRootsUpdate(scan: boolean): Promise<void> {
    if (this._disposed) return Promise.resolve();
    const queued = this._rootsQueued;
    if (queued) {
      queued.scan ||= scan;
      return queued.done;
    }
    const next = { scan, done: Promise.resolve() };
    next.done = this._rootsRun.then(() => {
      this._rootsQueued = undefined;
      return this._updateRoots(next.scan);
    }).catch((error) => console.warn("[IntelliJ Git] Repository roots update failed:", error));
    this._rootsQueued = next;
    this._rootsRun = next.done;
    return next.done;
  }

  private async _updateRoots(scan: boolean): Promise<void> {
    if (this._disposed) return;
    const folders = this.getAllWorkspaceRoots();
    const key = folders.join("\n");
    if (scan || this._scan?.folders !== key) {
      const roots = [...new Set((await Promise.all(folders.map((folder) => scanRepositoryRoots(folder)))).flat())].sort();
      if (this._disposed) return;
      this._scan = { folders: key, roots };
    }
    const scanned = this._scan.roots;
    const { registered, holders, undecided } = await this._registeredRoots(folders, scanned);
    // Disposed, or the folders changed meanwhile (the update queued for that change decides).
    if (this._disposed || this.getAllWorkspaceRoots().join("\n") !== key) return;
    const unregistered = scanned.filter((root) => !registered.includes(root));
    const changed = registered.join("\n") !== this._detectedRoots.join("\n") ||
      unregistered.join("\n") !== [...this._unregisteredRoots].join("\n");
    // Published whole: the roots, and with them where a file or the selection is routed. A
    // result superseded by a queued update is published too; that update follows it.
    this._detectedRoots = registered;
    this._unregisteredRoots = new Set(unregistered);
    if (changed) {
      this._repositoryRoots.clear();
      for (const listener of [...this._rootsListeners]) {
        try { listener(); } catch (error) { console.warn("[IntelliJ Git] Roots listener failed:", error); }
      }
    }
    const complete = await this._watchIgnoreRuleFiles(holders);
    this._retryUntilDecided(undecided || !complete);
  }

  /**
   * Git failed (a broken config, its own or an included file's): the update decided from the
   * last answers and may have missed a rule file, so it runs again until Git answers.
   */
  private _retryUntilDecided(undecided: boolean): void {
    if (this._retry) clearTimeout(this._retry);
    this._retry = undefined;
    if (!undecided || this._disposed) return;
    this._retry = setTimeout(() => {
      this._retry = undefined;
      void this.reevaluateRepositoryRoots();
    }, GitServiceManager.ignoreRulesRetryMs);
    (this._retry as { unref?: () => void }).unref?.();
  }

  /**
   * VcsRootErrorsHandler (registry vcs.root.auto.add): a detected root is registered unless the
   * repository holding it ignores its directory (getImportantUnregisteredMappings:
   * isIgnoredOrExcludedPath, ChangeListManager.isIgnoredFile). A workspace folder's own root is
   * the project's, always registered. Outer roots come first, so a repository below an ignored
   * one is checked against the root above both. `holders` are the roots that were asked.
   */
  private async _registeredRoots(
    folders: string[],
    scanned: string[],
  ): Promise<{ registered: string[]; holders: string[]; undecided: boolean }> {
    const folderRoots = folders.map((folder) => findRepositoryRoot(folder)).filter((root): root is string => !!root);
    const registered: string[] = [];
    const holders = new Set<string>();
    let undecided = false;
    for (const root of [...scanned].sort((x, y) => x.length - y.length)) {
      if (folderRoots.includes(root)) {
        registered.push(root);
        continue;
      }
      const holder = [...folderRoots, ...registered]
        .filter((candidate) => candidate !== root && isWithin(root, candidate))
        .sort((x, y) => y.length - x.length)[0];
      if (holder) {
        holders.add(holder);
        // Git could not tell (a broken config): the repository keeps its last decision.
        const verdict = await isIgnoredInRepository(holder, root);
        if (verdict === undefined) undecided = true;
        if (verdict ?? this._unregisteredRoots.has(root)) continue;
      }
      registered.push(root);
    }
    return { registered: registered.sort(), holders: [...holders].sort(), undecided };
  }

  /**
   * The ignore rules outside the working trees (global and system config, the excludes file)
   * change no file a status load follows: they are watched while a nested repository depends on
   * them. Polled (fs.watchFile), which also sees a file being created, without keeping the host alive.
   */
  private async _watchIgnoreRuleFiles(holders: string[]): Promise<boolean> {
    const wanted = new Set<string>();
    let complete = true;
    for (const holder of holders) {
      const rules = await ignoreRuleFiles(holder);
      rules.files.forEach((file) => wanted.add(file));
      if (!rules.complete) complete = false;
    }
    if (this._disposed) return true;
    // A config Git cannot read keeps the files watched so far; a file it hides (a broken
    // include) is not known yet, the retry of the undecided update finds it once repaired.
    for (const [file, unwatch] of this._ruleWatchers) {
      if (wanted.has(file) || !complete) continue;
      unwatch();
      this._ruleWatchers.delete(file);
    }
    for (const file of wanted) {
      if (this._ruleWatchers.has(file)) continue;
      const listener = () => void this.reevaluateRepositoryRoots();
      fs.watchFile(file, { interval: RULE_FILE_POLL_MS, persistent: false }, listener);
      this._ruleWatchers.set(file, () => fs.unwatchFile(file, listener));
    }
    return complete;
  }

  dispose(): void {
    this._disposed = true;
    if (this._retry) clearTimeout(this._retry);
    this._retry = undefined;
    for (const unwatch of this._ruleWatchers.values()) unwatch();
    this._ruleWatchers.clear();
  }

  onDidChangeRepositoryRoots(listener: () => void): vscode.Disposable {
    this._rootsListeners.add(listener);
    return { dispose: () => { this._rootsListeners.delete(listener); } };
  }

  /** Every Git root of the workspace (IntelliJ's VCS roots): the folders' roots and the ones below them. */
  getRepositoryRoots(): string[] {
    const roots = new Set<string>();
    for (const folder of this.getAllWorkspaceRoots()) {
      const root = this.repositoryRoot(folder);
      if (isGitRootDirectory(root)) roots.add(root);
    }
    for (const root of this._detectedRoots) roots.add(root);
    return [...roots].sort();
  }

  /**
   * The Commit view of a project with several roots lists their files together, by path
   * from the deepest directory that holds every root and workspace folder.
   */
  getProjectBase(): string | undefined {
    const directories = [...this.getAllWorkspaceRoots(), ...this.getRepositoryRoots()];
    if (directories.length === 0) return undefined;
    let base = directories[0];
    for (const directory of directories.slice(1)) {
      while (!isWithin(directory, base)) {
        const parent = path.dirname(base);
        if (parent === base) return base;
        base = parent;
      }
    }
    return base;
  }

  /** The service of the repository `root` (a workspace folder or a repository root) belongs to. */
  getGitServiceByRoot(root: string): GitService {
    const repositoryRoot = this.repositoryRoot(root);
    let service = this._services.get(repositoryRoot);
    if (!service) {
      service = new GitService(repositoryRoot);
      this._services.set(repositoryRoot, service);
    }
    return service;
  }

  /** UI refreshes must follow the current workspace, outside a pinned command. */
  getActiveGitService(): GitService {
    const root = this.resolveWorkspaceRoot();
    if (!root) throw new Error("No workspace folder is available for IntelliJ Git.");
    return this.getGitServiceByRoot(root);
  }
}

function isWithin(directory: string, parent: string): boolean {
  const relative = path.relative(parent, directory);
  return !relative.startsWith("..") && !path.isAbsolute(relative);
}

export function createGitServiceProxy(
  manager: GitServiceManager,
): GitService {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        const service = manager.getGitService();
        if (prop === fixedGitService) {
          return service;
        }
        const value = (service as any)[prop];
        return typeof value === "function" ? value.bind(service) : value;
      },
    },
  ) as GitService;
}
