import * as vscode from "vscode";
import { GitServiceManager } from "../git/GitServiceManager";
import { BlameInfo } from "../types";

const BLAME_DECORATION_TYPE = vscode.window.createTextEditorDecorationType({
  after: {
    margin: "0 0 0 2em",
    color: new vscode.ThemeColor("editorCodeLens.foreground"),
  },
  rangeBehavior: vscode.DecorationRangeBehavior.ClosedOpen,
});

const BLAME_AGE_COLORS = [
  "rgba(255, 140, 0, 0.15)", // newest
  "rgba(255, 140, 0, 0.12)",
  "rgba(255, 140, 0, 0.09)",
  "rgba(255, 140, 0, 0.06)",
  "rgba(255, 140, 0, 0.03)",
  "rgba(128, 128, 128, 0.03)", // oldest
];

export class BlameDecorationProvider {
  private _enabled = false;
  private _disposables: vscode.Disposable[] = [];
  private _cachedBlames = new Map<string, BlameInfo[]>();
  private _requestGeneration = 0;

  constructor(private readonly _gitServiceManager: GitServiceManager) {}

  get enabled(): boolean {
    return this._enabled;
  }

  toggle(): void {
    if (this._enabled) {
      this.disable();
    } else {
      this.enable();
    }
  }

  enable(): void {
    if (this._enabled) return;
    this._enabled = true;
    this._requestGeneration += 1;
    // Apply blame to current editor
    const editor = vscode.window.activeTextEditor;
    if (editor) {
      this._applyBlame(editor);
    }
    // Listen to editor changes
    this._disposables.push(
      vscode.window.onDidChangeActiveTextEditor((e) => {
        if (e && this._enabled) {
          this._applyBlame(e);
        }
      }),
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (!this._enabled || event.document.uri.scheme !== "file") {
          return;
        }
        this._cachedBlames.delete(event.document.uri.fsPath);
        const editor = vscode.window.activeTextEditor;
        if (editor && editor.document === event.document) {
          void this._applyBlame(editor);
        }
      }),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (this._enabled) {
          this._cachedBlames.delete(doc.uri.fsPath);
          const editor = vscode.window.activeTextEditor;
          if (editor && editor.document === doc) {
            this._applyBlame(editor);
          }
        }
      }),
    );
  }

  disable(): void {
    this._enabled = false;
    this._requestGeneration += 1;
    this._cachedBlames.clear();
    // Clear decorations from all visible editors
    for (const editor of vscode.window.visibleTextEditors) {
      editor.setDecorations(BLAME_DECORATION_TYPE, []);
    }
    for (const d of this._disposables) {
      d.dispose();
    }
    this._disposables = [];
  }

  refresh(): void {
    this._cachedBlames.clear();
    this._requestGeneration += 1;
    const editor = vscode.window.activeTextEditor;
    if (this._enabled && editor) void this._applyBlame(editor);
  }

  private async _applyBlame(editor: vscode.TextEditor): Promise<void> {
    if (!this._enabled) {
      return;
    }
    const fsPath = editor.document.uri.fsPath;
    if (editor.document.uri.scheme !== "file") {
      return;
    }

    const requestGeneration = ++this._requestGeneration;
    const documentVersion = editor.document.version;
    // Git blame reads the working tree on disk. Unsaved edits have different
    // line numbers, so do not attach disk annotations to the dirty buffer.
    if (editor.document.isDirty) {
      this._cachedBlames.delete(fsPath);
      editor.setDecorations(BLAME_DECORATION_TYPE, []);
      return;
    }
    try {
      let blames = this._cachedBlames.get(fsPath);
      if (!blames) {
        const gitService = this._gitServiceManager.getGitService(
          editor.document.uri,
        );
        blames = await gitService.getBlame(fsPath);
        if (
          !this._enabled ||
          requestGeneration !== this._requestGeneration ||
          editor.document.version !== documentVersion
        ) {
          return;
        }
        this._cachedBlames.set(fsPath, blames);
      }

      if (
        !this._enabled ||
        requestGeneration !== this._requestGeneration ||
        editor.document.version !== documentVersion
      ) {
        return;
      }

      // Calculate age range for coloring
      const now = Date.now() / 1000;
      const timestamps = blames
        .filter((b) => !b.isUncommitted)
        .map((b) => b.authorTimestamp);
      const minTime = timestamps.reduce((min, time) => Math.min(min, time), timestamps[0] ?? now);
      const maxTime = timestamps.reduce((max, time) => Math.max(max, time), timestamps[0] ?? now);
      const timeRange = maxTime - minTime || 1;

      const decorations: vscode.DecorationOptions[] = [];
      // Group by same commit for adjacent lines
      const seen = new Map<number, BlameInfo>();
      for (const blame of blames) {
        seen.set(blame.lineNumber - 1, blame);
      }

      for (const [lineIdx, blame] of seen) {
        if (lineIdx >= editor.document.lineCount) {
          continue;
        }

        const ageRatio = blame.isUncommitted
          ? 0
          : (blame.authorTimestamp - minTime) / timeRange;
        const colorIdx = Math.min(
          Math.floor((1 - ageRatio) * (BLAME_AGE_COLORS.length - 1)),
          BLAME_AGE_COLORS.length - 1,
        );

        const date = this._formatDate(blame.authorTimestamp);
        const text = blame.isUncommitted
          ? "  Not Committed Yet"
          : `  ${blame.authorName}, ${date} • ${blame.summary}`;

        const range = new vscode.Range(lineIdx, 0, lineIdx, 0);
        decorations.push({
          range,
          renderOptions: {
            after: {
              contentText: text,
              backgroundColor: BLAME_AGE_COLORS[colorIdx],
            },
          },
          hoverMessage: this._buildHoverMessage(blame, editor.document.uri),
        });
      }

      editor.setDecorations(BLAME_DECORATION_TYPE, decorations);
    } catch (error) {
      console.warn("[IntelliJ Git] Failed to load blame annotations:", error);
      // File might not be tracked
      if (
        this._enabled &&
        requestGeneration === this._requestGeneration &&
        editor.document.version === documentVersion
      ) {
        editor.setDecorations(BLAME_DECORATION_TYPE, []);
      }
    }
  }

  private _formatDate(timestamp: number): string {
    const date = new Date(timestamp * 1000);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

    if (diffDays === 0) {
      return `Today ${date.getHours().toString().padStart(2, "0")}:${date.getMinutes().toString().padStart(2, "0")}`;
    }
    if (diffDays === 1) {
      return `Yesterday ${date.getHours().toString().padStart(2, "0")}:${date.getMinutes().toString().padStart(2, "0")}`;
    }
    return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
  }

  private _buildHoverMessage(blame: BlameInfo, uri: vscode.Uri): vscode.MarkdownString {
    if (blame.isUncommitted) {
      return new vscode.MarkdownString("*Not Committed Yet*");
    }
    const md = new vscode.MarkdownString();
    md.isTrusted = { enabledCommands: ["intellijGit.openCommitInLog"] };
    md.appendMarkdown(`**${this._escapeMarkdown(blame.summary)}**\n\n`);
    md.appendMarkdown(
      `\`${blame.shortHash}\` by ${this._escapeMarkdown(blame.authorName)}\n\n`,
    );
    md.appendMarkdown(
      `${new Date(blame.authorTimestamp * 1000).toLocaleString()}\n\n`,
    );
    const workspaceRoot = this._gitServiceManager.getGitService(uri).workspaceRoot;
    const args = encodeURIComponent(JSON.stringify([{ hash: blame.hash, workspaceRoot }]));
    md.appendMarkdown(
      `[在 Git Log 中查看](command:intellijGit.openCommitInLog?${args})`,
    );
    return md;
  }

  private _escapeMarkdown(text: string): string {
    return text.replace(/[\\*_`[\]<>]/g, "\\$&");
  }

  dispose(): void {
    this.disable();
  }
}
