import * as path from "path";
import * as vscode from "vscode";
import { GitServiceManager } from "../git/GitServiceManager";
import type { GitService } from "../git/GitService";
import { BlameInfo } from "../types";
import { GitFileContentProvider } from "./GitFileContentProvider";
import {
  AnnotationColorMode,
  AnnotationThemeKind,
  buildAnnotationModel,
  buildTooltipMarkdown,
  ShortNameType,
} from "./blamePresentation";

/**
 * The annotation column sits before the code, like IntelliJ's gutter
 * annotation (Date and Author aspects). Each line's text, width and colors
 * come from {@link buildAnnotationModel}.
 */
const BLAME_DECORATION_TYPE = vscode.window.createTextEditorDecorationType({
  before: { margin: "0 1ch 0 0" },
  rangeBehavior: vscode.DecorationRangeBehavior.ClosedOpen,
});

/** Active editor has annotations ("Annotate with Git Blame" ↔ "Close Annotations"). */
export const BLAME_ACTIVE_CONTEXT = "intellijGit.blameActive";
/** 1-based lines of the active editor without annotation (not committed yet). */
export const BLAME_UNANNOTATED_LINES_CONTEXT = "intellijGit.blameUnannotatedLines";

/** Re-annotates an edited document after typing pauses. */
const EDIT_DEBOUNCE_MS = 400;

interface AnnotationSource {
  service: GitService;
  workspaceRoot: string;
  /** Repository-relative path of the annotated file. */
  relativePath: string;
  /** Set for a document of a past revision ("Annotate Revision"). */
  revision?: string;
}

interface AnnotationState {
  uri: vscode.Uri;
  source: AnnotationSource;
  blames?: BlameInfo[];
  byLine: Map<number, BlameInfo>;
  /** File revisions, newest first. */
  revisions: string[];
  messages: Map<string, string>;
  generation: number;
  editTimer?: ReturnType<typeof setTimeout>;
}

export class BlameDecorationProvider {
  private readonly _annotations = new Map<string, AnnotationState>();
  private readonly _disposables: vscode.Disposable[] = [];

  constructor(private readonly _gitServiceManager: GitServiceManager) {
    const window = vscode.window as Partial<typeof vscode.window>;
    const workspace = vscode.workspace as Partial<typeof vscode.workspace>;
    const listen = <T>(event: vscode.Event<T> | undefined, handler: (value: T) => void) => {
      if (event) this._disposables.push(event(handler));
    };
    listen(window.onDidChangeActiveTextEditor, () => this._updateContext());
    listen(window.onDidChangeVisibleTextEditors, (editors) => {
      for (const editor of editors) {
        const state = this._annotations.get(editor.document.uri.toString());
        if (state) this._render(state, [editor]);
      }
    });
    listen(window.onDidChangeActiveColorTheme, () => {
      for (const state of this._annotations.values()) this._render(state);
    });
    // View ▸ Names / Colors apply to every annotated editor, as in IntelliJ.
    listen(workspace.onDidChangeConfiguration, (event) => {
      if (!event.affectsConfiguration("intellijGit.annotate")) return;
      for (const state of this._annotations.values()) this._render(state);
    });
    listen(workspace.onDidChangeTextDocument, (event) => {
      const state = this._annotations.get(event.document.uri.toString());
      if (!state || event.contentChanges.length === 0) return;
      // Line numbers shift with the edit: until the reload maps them again,
      // line actions (Show Diff, Copy Revision…) must not hit another commit.
      state.byLine = new Map();
      if (state.editTimer) clearTimeout(state.editTimer);
      state.editTimer = setTimeout(() => {
        state.editTimer = undefined;
        void this._load(state);
      }, EDIT_DEBOUNCE_MS);
    });
    // IntelliJ closes annotations together with the editor.
    listen(workspace.onDidCloseTextDocument, (document) => this.close(document.uri));
  }

  isAnnotated(uri: vscode.Uri): boolean {
    return this._annotations.has(uri.toString());
  }

  /** "Annotate with Git Blame" is a toggle of the given editor. */
  async toggle(editor: vscode.TextEditor | undefined = vscode.window.activeTextEditor): Promise<void> {
    if (!editor) return;
    if (this.isAnnotated(editor.document.uri)) this.close(editor.document.uri);
    else await this.annotate(editor);
  }

  async annotate(editor: vscode.TextEditor): Promise<void> {
    const uri = editor.document.uri;
    const existing = this._annotations.get(uri.toString());
    if (existing) {
      this._render(existing, [editor]);
      return;
    }
    let source: AnnotationSource | undefined;
    try {
      source = this._resolveSource(uri);
    } catch (error: any) {
      vscode.window.showErrorMessage(`Annotate: ${error?.message ?? error}`);
      return;
    }
    if (!source) {
      vscode.window.showErrorMessage("Annotate: the file is not under Git");
      return;
    }
    const state: AnnotationState = {
      uri,
      source,
      byLine: new Map(),
      revisions: [],
      messages: new Map(),
      generation: 0,
    };
    this._annotations.set(uri.toString(), state);
    this._updateContext();
    await this._load(state, true);
  }

  close(uri: vscode.Uri): void {
    const key = uri.toString();
    const state = this._annotations.get(key);
    if (!state) return;
    if (state.editTimer) clearTimeout(state.editTimer);
    state.generation += 1;
    this._annotations.delete(key);
    for (const editor of this._editorsFor(key)) editor.setDecorations(BLAME_DECORATION_TYPE, []);
    this._updateContext();
  }

  /** Repository changed (commit, checkout, …): annotate open documents again. */
  refresh(): void {
    for (const state of this._annotations.values()) void this._load(state);
  }

  /** Annotation of a 0-based line, if the document is annotated and the line committed. */
  getLineBlame(uri: vscode.Uri, line: number): BlameInfo | undefined {
    return this._annotations.get(uri.toString())?.byLine.get(line);
  }

  getSource(uri: vscode.Uri): { service: GitService; workspaceRoot: string; relativePath: string; revision?: string } | undefined {
    return this._annotations.get(uri.toString())?.source;
  }

  private _resolveSource(uri: vscode.Uri): AnnotationSource | undefined {
    if (uri.scheme === GitFileContentProvider.scheme) {
      const query = new URLSearchParams(uri.query);
      const revision = query.get("ref") || "";
      // __index__, __stage2__, __empty__: not a revision Git can blame.
      if (!revision || revision.startsWith("__") || revision.startsWith("-")) return undefined;
      const root = query.get("root") || undefined;
      const service = root
        ? this._gitServiceManager.getGitServiceByRoot(root)
        : this._gitServiceManager.getGitService();
      return {
        service,
        workspaceRoot: service.workspaceRoot,
        relativePath: uri.path.replace(/^\/+/, ""),
        revision,
      };
    }
    if (uri.scheme !== "file") return undefined;
    const service = this._gitServiceManager.getGitService(uri);
    const relativePath = path.relative(service.workspaceRoot, uri.fsPath).split(path.sep).join("/");
    if (!relativePath || relativePath.startsWith("..")) return undefined;
    return { service, workspaceRoot: service.workspaceRoot, relativePath };
  }

  private async _load(state: AnnotationState, initial = false): Promise<void> {
    const key = state.uri.toString();
    const document = this._documentFor(key);
    if (!document) return;
    const generation = ++state.generation;
    const version = document.version;
    const { service, workspaceRoot, relativePath, revision } = state.source;
    const absolutePath = path.join(workspaceRoot, relativePath);
    const current = () =>
      this._annotations.get(key) === state && state.generation === generation && document.version === version;
    try {
      const [blames, revisions] = await Promise.all([
        revision
          ? service.getBlame(absolutePath, { revision })
          : service.getBlame(absolutePath, { contents: document.getText() }),
        service.getFileRevisions(relativePath, revision).catch(() => []),
      ]);
      if (!current()) return;
      state.blames = blames;
      state.byLine = new Map(
        blames.filter((blame) => !blame.isUncommitted).map((blame) => [blame.lineNumber - 1, blame]),
      );
      state.revisions = revisions.map((entry) => entry.hash);
      state.messages = new Map(revisions.map((entry) => [entry.hash, entry.message]));
      this._render(state);
      this._updateContext();
    } catch (error: any) {
      if (!current()) return;
      console.warn("[IntelliJ Git] Failed to load annotations:", error);
      if (initial) {
        this.close(state.uri);
        vscode.window.showErrorMessage(`Annotate: ${error?.message ?? error}`);
      }
    }
  }

  private _render(state: AnnotationState, editors = this._editorsFor(state.uri.toString())): void {
    if (!state.blames || editors.length === 0) return;
    const document = editors[0].document;
    const config = (vscode.workspace as Partial<typeof vscode.workspace>).getConfiguration?.("intellijGit");
    const model = buildAnnotationModel(state.blames, {
      lineCount: document.lineCount,
      kind: this._themeKind(),
      revisions: state.revisions,
      nameType: config?.get<ShortNameType>("annotate.names", "lastname"),
      colorMode: config?.get<AnnotationColorMode>("annotate.colors", "order"),
    });
    const hovers = new Map<string, vscode.MarkdownString>();
    const decorations: vscode.DecorationOptions[] = model.lines.map((line) => {
      const blame = line.blame;
      let hoverMessage: vscode.MarkdownString | undefined;
      if (blame) {
        const hoverKey = `${blame.hash}\0${blame.filename ?? ""}`;
        hoverMessage = hovers.get(hoverKey);
        if (!hoverMessage) {
          hoverMessage = this._buildHoverMessage(blame, state);
          hovers.set(hoverKey, hoverMessage);
        }
      }
      return {
        range: new vscode.Range(line.line, 0, line.line, 0),
        renderOptions: {
          before: {
            contentText: line.text,
            width: `${model.width}ch`,
            color: line.color,
            backgroundColor: line.backgroundColor,
            fontWeight: line.bold ? "bold" : "normal",
          },
        },
        hoverMessage,
      };
    });
    for (const editor of editors) editor.setDecorations(BLAME_DECORATION_TYPE, decorations);
  }

  private _buildHoverMessage(blame: BlameInfo, state: AnnotationState): vscode.MarkdownString {
    const args = encodeURIComponent(
      JSON.stringify([{ hash: blame.hash, workspaceRoot: state.source.workspaceRoot }]),
    );
    const md = new vscode.MarkdownString(
      buildTooltipMarkdown(blame, {
        commitLink: `command:intellijGit.openCommitInLog?${args}`,
        annotatedPath: state.source.relativePath,
        message: state.messages.get(blame.hash),
      }),
    );
    md.isTrusted = { enabledCommands: ["intellijGit.openCommitInLog"] };
    return md;
  }

  private _updateContext(): void {
    const editor = vscode.window.activeTextEditor;
    const state = editor ? this._annotations.get(editor.document.uri.toString()) : undefined;
    void vscode.commands?.executeCommand("setContext", BLAME_ACTIVE_CONTEXT, !!state);
    const unannotated: number[] = [];
    if (state && editor) {
      for (let line = 0; line < editor.document.lineCount; line++) {
        if (!state.byLine.has(line)) unannotated.push(line + 1);
      }
    }
    void vscode.commands?.executeCommand("setContext", BLAME_UNANNOTATED_LINES_CONTEXT, unannotated);
  }

  private _themeKind(): AnnotationThemeKind {
    const kind = vscode.window.activeColorTheme?.kind;
    // ColorThemeKind.Light = 1, HighContrastLight = 4
    return kind === 1 || kind === 4 ? "light" : "dark";
  }

  private _editorsFor(key: string): vscode.TextEditor[] {
    return (vscode.window.visibleTextEditors ?? []).filter((editor) => editor.document.uri.toString() === key);
  }

  private _documentFor(key: string): vscode.TextDocument | undefined {
    return (
      this._editorsFor(key)[0]?.document ??
      (vscode.workspace.textDocuments ?? []).find((document) => document.uri.toString() === key)
    );
  }

  dispose(): void {
    for (const state of [...this._annotations.values()]) this.close(state.uri);
    for (const disposable of this._disposables) disposable.dispose();
    this._disposables.length = 0;
  }
}
