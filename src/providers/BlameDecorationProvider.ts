import * as path from "path";
import * as vscode from "vscode";
import { GitServiceManager } from "../git/GitServiceManager";
import type { GitService } from "../git/GitService";
import { BlameInfo } from "../types";
import { GitFileContentProvider } from "./GitFileContentProvider";
import {
  adjustChangesToCurrent,
  createDetailsFor,
  isWholeLineChange,
  type InnerChangeType,
  type LineModificationDetails,
} from "./annotationLineDetails";
import {
  ANNOTATION_COLUMNS,
  AnnotationColorMode,
  AnnotationColumnId,
  AnnotationThemeKind,
  buildAnnotationModel,
  buildTooltipMarkdown,
  DEFAULT_VISIBLE_COLUMNS,
  shiftAnnotations,
  ShortNameType,
} from "./blamePresentation";

/**
 * The annotation sits before the code, like IntelliJ's gutter annotation:
 * FillerColumn (left padding), then one decoration per column (REVISION /
 * DATE / AUTHOR aspects, HistoryIdColumn) so View ▸ can toggle each. Line
 * texts, widths and colors come from {@link buildAnnotationModel}. The new UI
 * paints annotations in the UI font.
 */
const BLAME_DECORATION_TYPE = vscode.window.createTextEditorDecorationType({
  before: { width: "8px" },
  rangeBehavior: vscode.DecorationRangeBehavior.ClosedOpen,
});
const COLUMN_DECORATION_TYPES: Record<AnnotationColumnId, vscode.TextEditorDecorationType> = Object.fromEntries(
  ANNOTATION_COLUMNS.map((id) => [id, vscode.window.createTextEditorDecorationType({
    // The API has no font family for attachments: VS Code writes textDecoration into the CSS rule as is.
    // The workbench (unlike webviews) may not define --vscode-font-family: the system UI font then.
    before: { textDecoration: "none; font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, Segoe UI, system-ui, sans-serif)" },
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedOpen,
  })]),
) as Record<AnnotationColumnId, vscode.TextEditorDecorationType>;
const ALL_DECORATION_TYPES = [BLAME_DECORATION_TYPE, ...Object.values(COLUMN_DECORATION_TYPES)];

/**
 * Show Diff On Hover (InlineDiffFromAnnotation): DiffDrawUtil line
 * highlighters (an "ignored" MODIFIED line under inner changes) in the merge
 * viewer's diff colors (--mv-* in webview/merge/index.css).
 */
const HOVER_LINE_TYPES = {
  INSERTED: vscode.window.createTextEditorDecorationType({
    isWholeLine: true, light: { backgroundColor: "#bee6be" }, dark: { backgroundColor: "#294436" },
  }),
  DELETED: vscode.window.createTextEditorDecorationType({
    isWholeLine: true, light: { backgroundColor: "#d6d6d6" }, dark: { backgroundColor: "#484a4a" },
  }),
  MODIFIED: vscode.window.createTextEditorDecorationType({
    isWholeLine: true, light: { backgroundColor: "#c2d8f2" }, dark: { backgroundColor: "#385570" },
  }),
  IGNORED: vscode.window.createTextEditorDecorationType({
    isWholeLine: true, light: { backgroundColor: "#c2d8f266" }, dark: { backgroundColor: "#38557066" },
  }),
};
const HOVER_INNER_TYPES: Record<InnerChangeType, vscode.TextEditorDecorationType> = {
  INSERTED: vscode.window.createTextEditorDecorationType({ light: { backgroundColor: "#92d392" }, dark: { backgroundColor: "#3b6e4c" } }),
  DELETED: vscode.window.createTextEditorDecorationType({
    light: { border: "1px solid #b8b8b8" }, dark: { border: "1px solid #656868" },
  }),
  MODIFIED: vscode.window.createTextEditorDecorationType({ light: { backgroundColor: "#9cbde6" }, dark: { backgroundColor: "#43698d" } }),
};
const HOVER_DECORATION_TYPES = [...Object.values(HOVER_LINE_TYPES), ...Object.values(HOVER_INNER_TYPES)];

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
  /** Revision contents loaded for Show Diff On Hover ("hash:path"). */
  contents: Map<string, Promise<string | undefined>>;
}

export class BlameDecorationProvider {
  private readonly _annotations = new Map<string, AnnotationState>();
  private readonly _disposables: vscode.Disposable[] = [];
  /** Editor and line currently highlighted by Show Diff On Hover. */
  private _hover?: { editor: vscode.TextEditor; line: number; generation: number };
  private _hoverGeneration = 0;

  constructor(private readonly _gitServiceManager: GitServiceManager) {
    const window = vscode.window as Partial<typeof vscode.window>;
    const workspace = vscode.workspace as Partial<typeof vscode.workspace>;
    const listen = <T>(event: vscode.Event<T> | undefined, handler: (value: T) => void) => {
      if (event) this._disposables.push(event(handler));
    };
    listen(window.onDidChangeActiveTextEditor, () => {
      this._clearHoverDiff();
      this._updateContext();
    });
    // InlineDiffFromAnnotation removes the highlight when the mouse leaves the annotation.
    listen(window.onDidChangeTextEditorSelection, () => this._clearHoverDiff());
    listen(window.onDidChangeTextEditorVisibleRanges, () => this._clearHoverDiff());
    const languages = vscode.languages as Partial<typeof vscode.languages> | undefined;
    if (languages?.registerHoverProvider) {
      this._disposables.push(languages.registerHoverProvider(
        [{ scheme: "file" }, { scheme: GitFileContentProvider.scheme }],
        { provideHover: (document, position) => this._onHover(document, position) },
      ));
    }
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
      // Options ▸ Ignore Whitespaces / Detect Movements annotate again (resetAllAnnotations).
      if (
        event.affectsConfiguration("intellijGit.annotate.ignoreWhitespaces") ||
        event.affectsConfiguration("intellijGit.annotate.detectMovements")
      ) {
        this.refresh();
        return;
      }
      for (const state of this._annotations.values()) this._render(state);
    });
    listen(workspace.onDidChangeTextDocument, (event) => {
      const state = this._annotations.get(event.document.uri.toString());
      if (!state || event.contentChanges.length === 0) return;
      // Line numbers shift with the edit: until the reload maps them again,
      // line actions (Show Diff, Copy Revision…) must not hit another commit.
      state.byLine = new Map();
      this._clearHoverDiff();
      // Annotations follow their lines and edited lines turn blank right away.
      if (state.blames && event.contentChanges.every((change) => change.range)) {
        state.blames = shiftAnnotations(state.blames, event.contentChanges.map((change) => ({
          startLine: change.range.start.line,
          startCharacter: change.range.start.character,
          endLine: change.range.end.line,
          endCharacter: change.range.end.character,
          text: change.text,
        })));
        this._render(state);
      }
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
      contents: new Map(),
    };
    this._annotations.set(uri.toString(), state);
    this._updateContext();
    // AnnotateLocalFileAction.isEnabled: the action is disabled for UNKNOWN, ADDED and IGNORED
    // files (a shortcut does nothing), instead of failing with "no such ref: HEAD".
    if (!source.revision && !(await this._isAnnotatable(source))) {
      if (this._annotations.get(uri.toString()) === state) this.close(uri);
      return;
    }
    if (this._annotations.get(uri.toString()) !== state) return;
    await this._load(state, true);
  }

  close(uri: vscode.Uri): void {
    const key = uri.toString();
    const state = this._annotations.get(key);
    if (!state) return;
    if (state.editTimer) clearTimeout(state.editTimer);
    state.generation += 1;
    this._annotations.delete(key);
    if (this._hover?.editor.document.uri.toString() === key) this._clearHoverDiff();
    for (const editor of this._editorsFor(key)) {
      for (const type of ALL_DECORATION_TYPES) editor.setDecorations(type, []);
    }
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

  /** Newest revision of the annotated file (AnnotatePreviousRevisionAction on a line not committed yet). */
  getLastRevision(uri: vscode.Uri): string | undefined {
    const state = this._annotations.get(uri.toString());
    return state?.source.revision ?? state?.revisions[0];
  }

  getSource(uri: vscode.Uri): { service: GitService; workspaceRoot: string; relativePath: string; revision?: string } | undefined {
    return this._annotations.get(uri.toString())?.source;
  }

  private async _isAnnotatable(source: AnnotationSource): Promise<boolean> {
    let output: string;
    try {
      output = await source.service.git([
        "status", "--porcelain=v2", "-z", "--ignored=matching", "--untracked-files=all", "--", `:(literal)${source.relativePath}`,
      ]);
    } catch {
      return true;
    }
    const entry = output.split("\0").find(Boolean);
    // "? path" unversioned, "! path" ignored, "1 A. …" added, "1 .A …" intent to add.
    return !entry || !(entry.startsWith("? ") || entry.startsWith("! ") || /^1 (A.|.A) /.test(entry));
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
        relativePath: GitFileContentProvider.filePath(uri),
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
    const config = (vscode.workspace as Partial<typeof vscode.workspace>).getConfiguration?.("intellijGit");
    const ignoreWhitespace = config?.get<boolean>("annotate.ignoreWhitespaces", true) ?? true;
    const detectMovements = config?.get<"none" | "inner" | "outer">("annotate.detectMovements", "none");
    const blameOptions = detectMovements && detectMovements !== "none" ? { ignoreWhitespace, detectMovements } : { ignoreWhitespace };
    try {
      const [blames, revisions] = await Promise.all([
        revision
          ? service.getBlame(absolutePath, { revision, ...blameOptions })
          : service.getBlame(absolutePath, { contents: document.getText(), ...blameOptions }),
        service.getFileRevisions(relativePath, revision).catch(() => []),
      ]);
      if (!current()) return;
      state.blames = blames;
      state.contents.clear();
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
      currentRevision: state.source.revision,
      nameType: config?.get<ShortNameType>("annotate.names", "lastname"),
      colorMode: config?.get<AnnotationColorMode>("annotate.colors", "order"),
      columns: annotationColumns(config),
      preferCommitDate: config?.get<boolean>("annotate.showCommitTimestamp", false),
    });
    const hovers = new Map<string, vscode.MarkdownString>();
    const range = (line: number) => new vscode.Range(line, 0, line, 0);
    const filler: vscode.DecorationOptions[] = [];
    const columns = new Map<AnnotationColumnId, vscode.DecorationOptions[]>(ANNOTATION_COLUMNS.map((id) => [id, []]));
    for (const line of model.lines) {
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
      // One hover per line: the filler carries it, VS Code shows it for the whole annotation.
      filler.push({
        range: range(line.line),
        renderOptions: { before: { contentText: "\u00a0", width: "8px", backgroundColor: line.backgroundColor } },
        hoverMessage,
      });
      model.columns.forEach((column, index) => {
        columns.get(column.id)!.push({
          range: range(line.line),
          renderOptions: {
            before: {
              contentText: (line.cells[index] ?? "").replace(/ /g, "\u00a0") || "\u00a0",
              width: `${column.width + 1}ch`,
              color: line.color,
              backgroundColor: line.backgroundColor,
              fontWeight: line.bold ? "bold" : "normal",
              // An unpainted gap between the annotation and the code.
              ...(index === model.columns.length - 1 ? { margin: "0 1ch 0 0" } : {}),
            },
          },
        });
      });
    }
    for (const editor of editors) {
      editor.setDecorations(BLAME_DECORATION_TYPE, filler);
      for (const id of ANNOTATION_COLUMNS) editor.setDecorations(COLUMN_DECORATION_TYPES[id], columns.get(id)!);
    }
  }

  /**
   * InlineDiffFromAnnotation.mouseMoved: hovering the annotation of a line
   * (the injected text sits at column 0) highlights what its commit changed.
   */
  private _onHover(document: vscode.TextDocument, position: vscode.Position): undefined {
    const editor = vscode.window.activeTextEditor;
    const state = this._annotations.get(document.uri.toString());
    const config = (vscode.workspace as Partial<typeof vscode.workspace>).getConfiguration?.("intellijGit");
    if (
      !state || !editor || editor.document !== document || position.character !== 0 ||
      !(config?.get<boolean>("annotate.showDiffOnHover", true) ?? true)
    ) {
      this._clearHoverDiff();
      return undefined;
    }
    if (this._hover?.editor === editor && this._hover.line === position.line) return undefined;
    this._clearHoverDiff();
    const blame = state.byLine.get(position.line);
    if (!blame) return undefined;
    const generation = ++this._hoverGeneration;
    this._hover = { editor, line: position.line, generation };
    void this._lineDetails(state, blame).then((details) => {
      if (!details || this._hover?.generation !== generation) return;
      this._showHoverDiff(editor, position.line, details);
    }).catch((error) => console.warn("[IntelliJ Git] Show Diff On Hover:", error));
    return undefined;
  }

  /** GitFileAnnotation.GitLineModificationDetailsProvider.getDetails */
  private async _lineDetails(state: AnnotationState, blame: BlameInfo): Promise<LineModificationDetails | undefined> {
    const load = (hash: string, filePath: string) => {
      const key = `${hash}:${filePath}`;
      let content = state.contents.get(key);
      if (!content) {
        content = state.source.service.getFileAtRevision(hash, filePath)
          .then((text) => text.replace(/\r\n?/g, "\n"))
          .catch(() => undefined);
        state.contents.set(key, content);
      }
      return content;
    };
    const filePath = blame.filename || state.source.relativePath;
    const after = await load(blame.hash, filePath);
    if (after === undefined) return undefined;
    const before = blame.previousHash ? await load(blame.previousHash, blame.previousFilename || filePath) : undefined;
    return createDetailsFor(before, after, (blame.originalLineNumber ?? blame.lineNumber) - 1);
  }

  private _showHoverDiff(editor: vscode.TextEditor, line: number, details: LineModificationDetails): void {
    if (line >= editor.document.lineCount) return;
    const lineRange = new vscode.Range(line, 0, line, 0);
    if (isWholeLineChange(details)) {
      editor.setDecorations(HOVER_LINE_TYPES[details.changes[0].type], [lineRange]);
      return;
    }
    editor.setDecorations(HOVER_LINE_TYPES.IGNORED, [lineRange]);
    const current = editor.document.lineAt(line).text;
    const inner: Record<InnerChangeType, vscode.Range[]> = { INSERTED: [], DELETED: [], MODIFIED: [] };
    for (const change of adjustChangesToCurrent(current, details)) {
      inner[change.type].push(new vscode.Range(line, change.start, line, change.end));
    }
    for (const type of Object.keys(inner) as InnerChangeType[]) editor.setDecorations(HOVER_INNER_TYPES[type], inner[type]);
  }

  private _clearHoverDiff(): void {
    const hover = this._hover;
    if (!hover) return;
    this._hover = undefined;
    for (const type of HOVER_DECORATION_TYPES) hover.editor.setDecorations(type, []);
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
        preferCommitDate: (vscode.workspace as Partial<typeof vscode.workspace>).getConfiguration?.("intellijGit")
          ?.get<boolean>("annotate.showCommitTimestamp", false),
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
    this._clearHoverDiff();
    for (const state of [...this._annotations.values()]) this.close(state.uri);
    for (const disposable of this._disposables) disposable.dispose();
    this._disposables.length = 0;
  }
}

/** View ▸ Revision / Date / Author / Commit number (VcsUtil.isAspectAvailableByDefault). */
export function annotationColumns(config: vscode.WorkspaceConfiguration | undefined): Record<AnnotationColumnId, boolean> {
  const setting: Record<AnnotationColumnId, string> = {
    revision: "annotate.showRevision",
    date: "annotate.showDate",
    author: "annotate.showAuthor",
    commitNumber: "annotate.showCommitNumber",
  };
  return Object.fromEntries(ANNOTATION_COLUMNS.map((id) => [
    id,
    config?.get<boolean>(setting[id], DEFAULT_VISIBLE_COLUMNS[id]) ?? DEFAULT_VISIBLE_COLUMNS[id],
  ])) as Record<AnnotationColumnId, boolean>;
}
