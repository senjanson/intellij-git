import * as path from "path";
import * as vscode from "vscode";
import type { GitServiceManager } from "../git/GitServiceManager";
import { compareLineStatus, compareStaged, type LineStatusRange } from "../git/lineStatusRanges";
import { decodeForDisplay, fileEncoding } from "./fileEncoding";

/**
 * The staged part of IntelliJ's change markers (GitStageLineStatusTracker.paintStageLines): a
 * range staged in the index is drawn as an outline (getIgnoredBorderColor), a staged deletion as a
 * hollow triangle. The unstaged ranges stay VS Code's quick diff bars, so a range staged and changed
 * again shows both. VS Code draws these outlines in the glyph margin, next to the quick diff column.
 */
export interface StagedMarker {
  kind: "added" | "modified" | "deleted";
  /** 0-based editor lines, end exclusive (a deletion: line1 === line2, drawn on line1). */
  line1: number;
  line2: number;
}

/** The staged blocks (HEAD → index) in the coordinates of the document (index → document). */
export function stagedMarkers(headText: string, indexText: string, text: string): StagedMarker[] {
  const blocks = compareStaged(headText, indexText);
  if (blocks.length === 0) return [];
  const unstaged = compareLineStatus(indexText, text);
  // An index line's document line: shifted by the unstaged ranges above it; inside one, its start.
  const toDocument = (indexLine: number): number => {
    let shift = 0;
    for (const range of unstaged) {
      if (indexLine < range.vcsLine1) break;
      if (indexLine < range.vcsLine2) return range.line1 + Math.min(indexLine - range.vcsLine1, Math.max(0, range.line2 - range.line1 - 1));
      shift = (range.line2 - range.vcsLine2);
    }
    return indexLine + shift;
  };
  const markers: StagedMarker[] = [];
  for (const block of blocks) {
    if (block.line1 === block.line2) {
      const line = toDocument(block.line1);
      markers.push({ kind: "deleted", line1: line, line2: line });
      continue;
    }
    const line1 = toDocument(block.line1);
    const line2 = Math.max(line1 + 1, toDocument(block.line2 - 1) + 1);
    markers.push({ kind: block.headLine1 === block.headLine2 ? "added" : "modified", line1, line2 });
  }
  return markers;
}

type Part = "single" | "top" | "middle" | "bottom";

export class StagedLineMarkers implements vscode.Disposable {
  private readonly _types = new Map<string, vscode.TextEditorDecorationType>();
  private readonly _disposables: vscode.Disposable[] = [];
  private _enabled = false;
  private _timer: NodeJS.Timeout | undefined;
  private _generation = 0;

  constructor(private readonly _extensionUri: vscode.Uri, private readonly _manager: GitServiceManager) {
    const icon = (name: string) => vscode.Uri.joinPath(_extensionUri, "resources", "icons", "staged", `${name}.svg`);
    for (const kind of ["added", "modified"] as const) {
      for (const part of ["single", "top", "middle", "bottom"] as Part[]) {
        this._types.set(`${kind}-${part}`, vscode.window.createTextEditorDecorationType({ gutterIconPath: icon(`staged-${kind}-${part}`), gutterIconSize: "contain" }));
      }
    }
    this._types.set("deleted", vscode.window.createTextEditorDecorationType({ gutterIconPath: icon("staged-deleted"), gutterIconSize: "contain" }));
    this._disposables.push(
      vscode.window.onDidChangeVisibleTextEditors(() => this.schedule()),
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (vscode.window.visibleTextEditors.some((editor) => editor.document === event.document)) this.schedule();
      }),
      vscode.workspace.onDidSaveTextDocument(() => this.schedule()),
    );
  }

  setEnabled(enabled: boolean): void {
    this._enabled = enabled;
    this.schedule();
  }

  /** The index or HEAD changed (status reload, Stage / Unstage). */
  schedule(): void {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => void this._refresh(), 250);
  }

  private async _refresh(): Promise<void> {
    const generation = ++this._generation;
    for (const editor of vscode.window.visibleTextEditors) {
      const markers = this._enabled ? await this._markersOf(editor.document).catch(() => []) : [];
      if (generation !== this._generation) return;
      const ranges = new Map<string, vscode.Range[]>([...this._types.keys()].map((key) => [key, []]));
      for (const marker of markers) {
        if (marker.kind === "deleted") {
          ranges.get("deleted")!.push(new vscode.Range(marker.line1, 0, marker.line1, 0));
          continue;
        }
        for (let line = marker.line1; line < marker.line2; line++) {
          const part: Part = marker.line2 - marker.line1 === 1 ? "single" : line === marker.line1 ? "top" : line === marker.line2 - 1 ? "bottom" : "middle";
          ranges.get(`${marker.kind}-${part}`)!.push(new vscode.Range(line, 0, line, 0));
        }
      }
      for (const [key, type] of this._types) editor.setDecorations(type, ranges.get(key) ?? []);
    }
  }

  private async _markersOf(document: vscode.TextDocument): Promise<StagedMarker[]> {
    if (document.uri.scheme !== "file") return [];
    const service = this._manager.getGitService(document.uri);
    const relative = path.relative(service.workspaceRoot, document.uri.fsPath).split(path.sep).join("/");
    if (!relative || relative.startsWith("..")) return [];
    // Both versions decoded with the document's encoding, as the change markers' original is.
    const encoding = await fileEncoding(document.uri, document);
    const text = async (spec: string) => {
      const blob = await service.getBlob(spec);
      return blob ? decodeForDisplay(blob.bytes, encoding).catch(() => blob.bytes.toString("utf8")) : undefined;
    };
    const [head, index] = await Promise.all([
      text(`HEAD:${relative}`).then((value) => value ?? "", () => ""),
      text(`:${relative}`).catch(() => undefined),
    ]);
    // Untracked: no index entry, nothing staged.
    if (index === undefined || index === head) return [];
    return stagedMarkers(head, index, document.getText());
  }

  dispose(): void {
    clearTimeout(this._timer);
    for (const type of this._types.values()) type.dispose();
    this._disposables.forEach((disposable) => disposable.dispose());
  }
}

export type { LineStatusRange };
