import * as vscode from "vscode";
import { AsyncLocalStorage } from "async_hooks";
import { GitService } from "./GitService";

export const fixedGitService = Symbol("intellijGit.fixedGitService");

/** Resolve a dynamic workspace proxy to the concrete service selected now. */
export function resolveFixedGitService(service: GitService): GitService {
  return ((service as unknown as Record<PropertyKey, unknown>)[
    fixedGitService
  ] as GitService | undefined) ?? service;
}

export class GitServiceManager {
  private readonly _services = new Map<string, GitService>();
  private _preferredWorkspaceRoot?: string;
  private readonly _serviceContext = new AsyncLocalStorage<GitService>();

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
      this._preferredWorkspaceRoot = workspaceRoot;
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
    if (
      this._preferredWorkspaceRoot &&
      this.getAllWorkspaceRoots().includes(this._preferredWorkspaceRoot)
    ) {
      return this._preferredWorkspaceRoot;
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
    return this.getGitServiceByRoot(workspaceRoot);
  }

  getGitServiceByRoot(workspaceRoot: string): GitService {
    let service = this._services.get(workspaceRoot);
    if (!service) {
      service = new GitService(workspaceRoot);
      this._services.set(workspaceRoot, service);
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
