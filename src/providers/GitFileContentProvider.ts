import * as vscode from "vscode";
import { GitServiceManager } from "../git/GitServiceManager";

/**
 * Provides file content at a specific git revision for diff viewing.
 */
export class GitFileContentProvider implements vscode.TextDocumentContentProvider {
  static readonly scheme = "intellij-git";

  static createUri(
    filePath: string,
    ref: string,
    workspaceRoot?: string,
  ): vscode.Uri {
    const query = new URLSearchParams({ ref });
    if (workspaceRoot) {
      query.set("root", workspaceRoot);
    }
    return vscode.Uri.from({
      scheme: GitFileContentProvider.scheme,
      path: filePath.startsWith("/") ? filePath : `/${filePath}`,
      query: query.toString(),
    });
  }

  constructor(private readonly _gitServiceManager: GitServiceManager) {}

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const filePath = uri.path.replace(/^\/+/, "");
    const params = new URLSearchParams(uri.query);
    const ref = params.get("ref") || "HEAD";
    const workspaceRoot = params.get("root") || undefined;
    const gitService = workspaceRoot
      ? this._gitServiceManager.getGitServiceByRoot(workspaceRoot)
      : this._gitServiceManager.getGitService();

    try {
      if (ref === "__empty__") {
        return "";
      }
      if (ref === "__index__") {
        return await gitService.getFileFromIndex(filePath);
      }
      return await gitService.getFileAtRevision(ref, filePath);
    } catch (error: any) {
      const reason = error?.message ?? "Unknown git error";
      return [
        `Unable to load '${filePath}' at '${ref}'.`,
        "",
        `Reason: ${reason}`,
      ].join("\n");
    }
  }
}
