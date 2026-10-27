import * as vscode from "vscode";
import { AsyncLocalStorage } from "async_hooks";
import { GitService } from "./GitService";
import * as path from "path";
import { findRepositoryRoot, innermostRepositoryRoot, isGitRootDirectory, scanRepositoryRoots } from "./GitPaths";

export const fixedGitService = Symbol("intellijGit.fixedGitService");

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
  private _preferredWorkspaceRoot?: string;
  private readonly _serviceContext = new AsyncLocalStorage<GitService>();
  /** Roots VcsRootDetector found below the workspace folders (nested repositories, submodules). */
  private _detectedRoots: string[] = [];
  /** The newest detection; an older one finishing late is dropped. */
  private _detectionToken?: string[];
  private readonly _rootsListeners = new Set<() => void>();

  runWithGitService<T>(service: GitService, task: () => T): T {
    return this._serviceContext.run(service, task);
  }

  setPreferredWorkspaceRoot(root?: string): void {
    this._preferredWorkspaceRoot = root;
  }

  setPreferredWorkspaceRootForUri(uri?: vscode.Uri): void {
    if (!uri) {
      return;
    }
    // Virtual Git revision documents and files outside the workspace do not
    // identify a repository. Keep the last real workspace selection instead
    // of falling back to the first root and making the panels jump repos.
    const workspaceRoot = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath;
    if (workspaceRoot) {
      // The innermost root: a file of a nested repository or submodule selects it.
      this._preferredWorkspaceRoot = innermostRepositoryRoot(uri.fsPath, workspaceRoot) ?? workspaceRoot;
    }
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
    // Panels pass the repository root of their service back, which differs
    // from the workspace folder when the folder lies below the root.
    const preferred = this._preferredWorkspaceRoot;
    if (
      preferred &&
      this.getAllWorkspaceRoots().some((root) =>
        root === preferred || this.repositoryRoot(root) === preferred || isWithin(preferred, root))
    ) {
      return preferred;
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
    const workspaceRoot = this.resolveWorkspaceRoot(uri);
    if (!workspaceRoot) {
      throw new Error("No workspace folder is available for IntelliJ Git.");
    }
    // A file belongs to the innermost root that holds it (nested repository, submodule).
    const innermost = uri ? innermostRepositoryRoot(uri.fsPath, workspaceRoot) : undefined;
    return this.getGitServiceByRoot(innermost ?? workspaceRoot);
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
    const folders = this._detectionToken = this.getAllWorkspaceRoots();
    return (async () => {
      const found = [...new Set((await Promise.all(folders.map((folder) => scanRepositoryRoots(folder)))).flat())].sort();
      if (this._detectionToken !== folders) return;
      const changed = found.join("\n") !== this._detectedRoots.join("\n");
      this._detectedRoots = found;
      if (!changed) return;
      this._repositoryRoots.clear();
      for (const listener of [...this._rootsListeners]) {
        try { listener(); } catch (error) { console.warn("[IntelliJ Git] Roots listener failed:", error); }
      }
    })();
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
