import * as vscode from "vscode";
import { GitService } from "../git/GitService";
import { BlameInfo } from "../types";

export class BlameDecorationProvider implements vscode.Disposable {
  private _enabled = false;
  private _decorationType: vscode.TextEditorDecorationType;
  private _disposables: vscode.Disposable[] = [];
  private _blameCache: Map<string, BlameInfo[]> = new Map();

  constructor(private readonly _gitService: GitService) {
    this._decorationType = vscode.window.createTextEditorDecorationType({
      before: {
        color: new vscode.ThemeColor("editorCodeLens.foreground"),
        margin: "0 1.5em 0 0",
      },
    });

    this._disposables.push(
      vscode.window.onDidChangeActiveTextEditor(() => this._update()),
      vscode.workspace.onDidSaveTextDocument(() => {
        this._blameCache.clear();
        this._update();
      }),
      this._gitService.onDidChange(() => {
        this._blameCache.clear();
        this._update();
      }),
    );
  }

  toggle(): void {
    this._enabled = !this._enabled;
    if (this._enabled) {
      this._update();
    } else {
      this._clearDecorations();
    }
  }

  get isEnabled(): boolean {
    return this._enabled;
  }

  private async _update(): Promise<void> {
    if (!this._enabled) {
      return;
    }

    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      return;
    }

    const document = editor.document;
    if (document.uri.scheme !== "file") {
      return;
    }

    const filePath = vscode.workspace.asRelativePath(document.uri);
    let blames = this._blameCache.get(filePath);

    if (!blames) {
      try {
        blames = await this._gitService.getBlame(filePath);
        this._blameCache.set(filePath, blames);
      } catch {
        return;
      }
    }

    const decorations: vscode.DecorationOptions[] = [];
    const now = Date.now();

    for (const blame of blames) {
      if (blame.lineNumber < 1 || blame.lineNumber > document.lineCount) {
        continue;
      }

      const line = blame.lineNumber - 1;
      const range = new vscode.Range(line, 0, line, 0);

      // Calculate age-based opacity (newer = more opaque)
      const ageMs = now - blame.authorDateTimestamp * 1000;
      const ageDays = ageMs / (1000 * 60 * 60 * 24);
      const opacity = Math.max(0.4, 1 - ageDays / 365);

      const dateStr = this._formatDate(blame.authorDateTimestamp);

      decorations.push({
        range,
        renderOptions: {
          before: {
            contentText: `${blame.authorName.padEnd(12).substring(0, 12)} ${dateStr} ${blame.shortHash}`,
            color: `rgba(153, 153, 153, ${opacity})`,
          },
        },
        hoverMessage: new vscode.MarkdownString(
          `**${blame.summary}**\n\n` +
            `Author: ${blame.authorName}\n\n` +
            `Date: ${blame.authorDate}\n\n` +
            `Commit: \`${blame.hash}\``,
        ),
      });
    }

    editor.setDecorations(this._decorationType, decorations);
  }

  private _clearDecorations(): void {
    const editor = vscode.window.activeTextEditor;
    if (editor) {
      editor.setDecorations(this._decorationType, []);
    }
  }

  private _formatDate(timestamp: number): string {
    const date = new Date(timestamp * 1000);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

    if (diffDays === 0) {
      return `Today ${date.getHours().toString().padStart(2, "0")}:${date.getMinutes().toString().padStart(2, "0")}`;
    } else if (diffDays === 1) {
      return `Yesterday`;
    } else if (diffDays < 7) {
      return `${diffDays}d ago`;
    } else {
      return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
    }
  }

  dispose(): void {
    this._decorationType.dispose();
    for (const d of this._disposables) {
      d.dispose();
    }
  }
}
