import * as vscode from "vscode";
import { GitService } from "../git/GitService";

/**
 * Content provider for `intellij-git://` URIs.
 * Allows viewing files at specific git revisions.
 *
 * URI format: intellij-git://show/{hash}/{filePath}
 *             intellij-git://index/{filePath}      (staged version)
 */
export class GitContentProvider implements vscode.TextDocumentContentProvider {
  private _onDidChange = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this._onDidChange.event;

  constructor(private readonly _gitService: GitService) {}

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    // URI formats:
    //   intellij-git://show/{hash}/{filePath}
    //   intellij-git://index/{filePath}      (HEAD version)
    //   intellij-git://staged/{filePath}     (staged version, :0)
    const authority = uri.authority;
    const pathParts = uri.path.substring(1); // remove leading /

    if (authority === "show") {
      const slashIdx = pathParts.indexOf("/");
      if (slashIdx === -1) {
        return "";
      }
      const hash = pathParts.substring(0, slashIdx);
      const filePath = pathParts.substring(slashIdx + 1);
      return this._gitService.showFileAtCommit(hash, filePath);
    }

    if (authority === "index") {
      return this._gitService.showFileAtCommit("HEAD", pathParts);
    }

    if (authority === "staged") {
      return this._gitService.showFileAtCommit(":0", pathParts);
    }

    return "";
  }

  dispose(): void {
    this._onDidChange.dispose();
  }
}
