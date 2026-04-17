import * as vscode from 'vscode';
import { GitService } from '../git/GitService';

/**
 * Provides file content at a specific git revision for diff viewing.
 */
export class GitFileContentProvider implements vscode.TextDocumentContentProvider {
  static readonly scheme = 'intellij-git';

  static createUri(filePath: string, ref: string): vscode.Uri {
    return vscode.Uri.from({
      scheme: GitFileContentProvider.scheme,
      path: filePath.startsWith("/") ? filePath : `/${filePath}`,
      query: `ref=${encodeURIComponent(ref)}`,
    });
  }

  constructor(private readonly _gitService: GitService) {}

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const filePath = uri.path.replace(/^\/+/, "");
    const params = new URLSearchParams(uri.query);
    const ref = params.get('ref') || 'HEAD';

    try {
      if (ref === "__empty__") {
        return "";
      }
      if (ref === "__index__") {
        return await this._gitService.getFileFromIndex(filePath);
      }
      return await this._gitService.getFileAtRevision(ref, filePath);
    } catch {
      return '';
    }
  }
}
