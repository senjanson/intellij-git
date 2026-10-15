import * as path from "path";
import * as vscode from "vscode";
import type { GitService } from "../git/GitService";

/**
 * VcsBundle "Get from Revision" (GetVersionAction): locally modified files,
 * unsaved editors included, are only overwritten after the
 * ReplaceFileConfirmationDialog question; unsaved editors then reload the
 * written content. Returns true when the files were written.
 */
export async function getFromRevision(
  service: GitService,
  hash: string,
  filePaths: string[],
  options: {
    /** Confirmation title (ReplaceFileConfirmationDialog action name). */
    title?: string;
    errorTitle?: string;
    /** Writes the files instead of extractChangesFromCommit(hash, filePaths). */
    apply?: () => Promise<void>;
  } = {},
): Promise<boolean> {
  try {
    const modified = new Set(await service.getLocallyModifiedPaths(filePaths));
    const unsaved: vscode.TextDocument[] = [];
    for (const document of vscode.workspace.textDocuments ?? []) {
      if (!document.isDirty || document.uri.scheme !== "file") continue;
      const relative = path.relative(service.workspaceRoot, document.uri.fsPath).split(path.sep).join("/");
      if (!filePaths.includes(relative)) continue;
      modified.add(relative);
      unsaved.push(document);
    }
    if (modified.size > 0) {
      const button = modified.size > 1 ? "Overwrite Modified Files" : "Overwrite Modified File";
      const detail = modified.size > 1
        ? "Some files were locally modified."
        : `File ${[...modified][0]} has been locally modified.`;
      const choice = await vscode.window.showWarningMessage(options.title ?? "Get Revision", { modal: true, detail }, button);
      if (choice !== button) return false;
    }
    if (options.apply) await options.apply();
    else await service.extractChangesFromCommit(hash, filePaths);
    // A dirty editor keeps its buffer over a disk change; saving it would
    // undo the Get. IntelliJ reloads the documents (FileDocumentManager).
    for (const document of unsaved) {
      if (document.isClosed || !document.isDirty) continue;
      await vscode.window.showTextDocument(document, { preview: false });
      await vscode.commands.executeCommand("workbench.action.files.revert");
    }
    return true;
  } catch (e: any) {
    vscode.window.showErrorMessage(`${options.errorTitle ?? "Get from Revision failed"}: ${e?.message ?? e}`);
    return false;
  }
}
