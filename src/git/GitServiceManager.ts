import * as vscode from "vscode";
import { GitService } from "./GitService";

export class GitServiceManager {
  private readonly _services = new Map<string, GitService>();
  private _preferredWorkspaceRoot?: string;

  setPreferredWorkspaceRoot(root?: string): void {
    this._preferredWorkspaceRoot = root;
  }

  setPreferredWorkspaceRootForUri(uri?: vscode.Uri): void {
    this._preferredWorkspaceRoot = this.resolveWorkspaceRoot(uri);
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
    if (this._preferredWorkspaceRoot) {
      return this._preferredWorkspaceRoot;
    }
    const activeUri = vscode.window.activeTextEditor?.document.uri;
    if (activeUri) {
      return vscode.workspace.getWorkspaceFolder(activeUri)?.uri.fsPath;
    }
    return this.getAllWorkspaceRoots()[0];
  }

  getGitService(uri?: vscode.Uri): GitService {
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
}

export function createGitServiceProxy(
  manager: GitServiceManager,
): GitService {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        const service = manager.getGitService();
        const value = (service as any)[prop];
        return typeof value === "function" ? value.bind(service) : value;
      },
    },
  ) as GitService;
}
