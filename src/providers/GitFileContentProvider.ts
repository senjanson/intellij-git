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

  private readonly _onDidChange = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this._onDidChange.event;

  constructor(private readonly _gitServiceManager: GitServiceManager) {}

  refresh(): void {
    for (const document of vscode.workspace.textDocuments) {
      if (document.uri.scheme !== GitFileContentProvider.scheme) continue;
      const ref = new URLSearchParams(document.uri.query).get("ref") || "HEAD";
      if (ref !== "__empty__" && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(ref)) {
        this._onDidChange.fire(document.uri);
      }
    }
  }

  dispose(): void {
    this._onDidChange.dispose();
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const filePath = uri.path.replace(/^\/+/, "");
    const params = new URLSearchParams(uri.query);
    const ref = params.get("ref") || "HEAD";
    if (ref === "__empty__") return "";
    const workspaceRoot = params.get("root") || undefined;
    const gitService = workspaceRoot
      ? this._gitServiceManager.getGitServiceByRoot(workspaceRoot)
      : this._gitServiceManager.getGitService();

    try {
      if (ref === "__index__") {
        return await gitService.getFileFromIndex(filePath);
      }
      const conflictStage = /^__stage([123])__$/.exec(ref);
      if (conflictStage) {
        return await gitService.getFileFromIndex(filePath, Number(conflictStage[1]) as 1 | 2 | 3);
      }
      return await gitService.getFileAtRevision(ref, filePath);
    } catch (error) {
      // A missing side is normal for additions/deletions, and a conflicted
      // file has no stage-0 index entry. Other Git failures (invalid revision,
      // permissions, timeout) must not look like an empty file in the diff
      // editor. GitService runs these reads untranslated so this text matches.
      const message = error instanceof Error ? error.message : String(error);
      if (/fatal: path [\s\S]+(?:does not exist|exists on disk, but not in|is in the index, but not at stage)/i.test(message)) return "";
      throw error;
    }
  }
}
