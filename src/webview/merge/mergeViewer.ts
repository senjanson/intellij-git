/**
 * The Merge Revisions window (IntelliJ MergeThreesideViewer / TextMergeViewer):
 * yours | result | theirs with curved dividers, gutter operations, the
 * merge toolbar, the status and the resolve buttons.
 */
import { Annotation, ChangeSet, Compartment, EditorSelection, EditorState, RangeSet, StateEffect, StateField, Transaction, type Extension } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  GutterMarker,
  WidgetType,
  drawSelection,
  gutter,
  gutterLineClass,
  highlightActiveLine,
  highlightSpecialChars,
  keymap,
  type DecorationSet,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab, invertedEffects, isolateHistory, redo, undo } from "@codemirror/commands";
import { HighlightStyle, LanguageDescription, bracketMatching, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { tags } from "@lezer/highlight";
import {
  BASE,
  LEFT,
  MergeConflictModel,
  RIGHT,
  SIDE_LEFT,
  SIDE_RIGHT,
  type ChangeState,
  type Side,
  type TextMergeChange,
  type ThreeSide,
} from "../../merge/MergeModel";
import { compareInner, type MergeChangeType, type MergeInnerDifferences } from "../../merge/mergeDiffAdapter";
import type { CompareContentsMode, MergeResultKind, MergeViewerInit, MergeViewerSettings } from "../../merge/protocol";
import { closeMessageDialogs, closePopup, el, escapeHtml, post, showMessageDialog, showPopup, type PopupItem } from "./common";
import { AsyncInputGate, savingLock } from "./resultGuard";
import { applyModification, compareActionText, compareShortcut, minimalChange } from "./compareSides";
import { CompareSaveState, type CompareSide } from "./compareSave";
import { paneTitlesHtml } from "./titles";

const isMac = navigator.platform.toLowerCase().includes("mac");
/** HEAD | Staged | Local: a version up to this size (chars) is sent with each edit; a larger one at most ~50 ms later. */
const COMPARE_SEND_NOW = 256 * 1024;

// ── Icons (IntelliJ AllIcons.Diff.*) ──

const ICONS = {
  arrowRight: `<svg viewBox="0 0 16 16" width="16" height="16"><path d="M4 4l4 4-4 4M8.5 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  arrowLeft: `<svg viewBox="0 0 16 16" width="16" height="16"><path d="M12 4L8 8l4 4M7.5 4l-4 4 4 4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  arrowRightDown: `<svg viewBox="0 0 16 16" width="16" height="16"><path d="M3.5 4h5.5v7.5M6 9l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  arrowLeftDown: `<svg viewBox="0 0 16 16" width="16" height="16"><path d="M12.5 4H7v7.5M4 9l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  remove: `<svg viewBox="0 0 16 16" width="16" height="16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`,
  magic: `<svg viewBox="0 0 16 16" width="16" height="16"><path d="M2.5 13.5l7-7" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><path d="M11 1.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6zM13.5 7l.4.9.9.4-.9.4-.4.9-.4-.9-.9-.4.9-.4zM6.5 2l.4.9.9.4-.9.4-.4.9-.4-.9-.9-.4.9-.4z" fill="currentColor"/></svg>`,
};

// ── Colors (IntelliJ New UI Light / Dark schemes: DIFF_INSERTED, DIFF_DELETED, DIFF_MODIFIED, DIFF_CONFLICT) ──

const isDark = () => document.body.classList.contains("vscode-dark") || document.body.classList.contains("vscode-high-contrast");
const COLORS: Record<"light" | "dark", Record<MergeChangeType, string>> = {
  light: { INSERTED: "#bee6be", DELETED: "#d6d6d6", MODIFIED: "#c2d8f2", CONFLICT: "#ffd5cc" },
  dark: { INSERTED: "#294436", DELETED: "#484a4a", MODIFIED: "#385570", CONFLICT: "#45302b" },
};
function changeColor(type: MergeChangeType): string {
  return COLORS[isDark() ? "dark" : "light"][type];
}

// ── CodeMirror plumbing ──

/** A transaction that mirrors a model command (the model already holds its result). */
const fromModel = Annotation.define<boolean>();
/** MergeModelBase.UndoableAction: change states to restore after the text of an undo/redo (and the states before a command). */
const modelStates = StateEffect.define<{ before?: ChangeState[]; restore?: ChangeState[] }>();

interface EditorDecorations {
  lines: DecorationSet;
  marks: DecorationSet;
  gutterLines: RangeSet<GutterMarker>;
  ops: RangeSet<GutterMarker>;
  /** FoldingModelSupport: the collapsed unchanged lines. */
  folds: DecorationSet;
}
const emptyDecorations: EditorDecorations = { lines: Decoration.none, marks: Decoration.none, gutterLines: RangeSet.empty, ops: RangeSet.empty, folds: Decoration.none };

/** FoldingModelSupport's folded region: the count of hidden lines; a click expands the region in every editor. */
class UnchangedFoldWidget extends WidgetType {
  constructor(private readonly lines: number, private readonly index: number, private readonly expand: (index: number) => void) {
    super();
  }
  eq(other: WidgetType): boolean {
    return other instanceof UnchangedFoldWidget && other.lines === this.lines && other.index === this.index;
  }
  toDOM(): HTMLElement {
    const element = el("div", "mv-fold");
    element.title = `${this.lines} unchanged lines`;
    element.addEventListener("mousedown", (event) => {
      event.preventDefault();
      this.expand(this.index);
    });
    return element;
  }
  ignoreEvent(): boolean {
    return false;
  }
}
const setDecorations = StateEffect.define<EditorDecorations>();
const decorationsField = StateField.define<EditorDecorations>({
  create: () => emptyDecorations,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setDecorations)) return effect.value;
    if (!tr.docChanged) return value;
    return {
      lines: value.lines.map(tr.changes),
      marks: value.marks.map(tr.changes),
      gutterLines: value.gutterLines.map(tr.changes),
      ops: value.ops.map(tr.changes),
      folds: value.folds.map(tr.changes),
    };
  },
  provide: (field) => [
    EditorView.decorations.from(field, (value) => value.folds),
    EditorView.decorations.from(field, (value) => value.lines),
    EditorView.decorations.from(field, (value) => value.marks),
    gutterLineClass.from(field, (value) => value.gutterLines),
  ],
});

class LineClassMarker extends GutterMarker {
  constructor(readonly elementClass: string) {
    super();
  }
  eq(other: GutterMarker): boolean {
    return other instanceof LineClassMarker && other.elementClass === this.elementClass;
  }
}

class NumberMarker extends GutterMarker {
  constructor(private readonly text: string) {
    super();
  }
  eq(other: GutterMarker): boolean {
    return other instanceof NumberMarker && other.text === this.text;
  }
  toDOM(): Node {
    return document.createTextNode(this.text);
  }
}

interface Operation {
  /** Identifies the operation and the change state it acts on (markers with equal keys keep their DOM). */
  key: string;
  icon: string;
  tooltip: string;
  run: (modifier: boolean) => void;
}

/** DiffGutterOperation icons of one line. */
class OperationsMarker extends GutterMarker {
  constructor(private readonly operations: Operation[], private readonly key: string) {
    super();
  }
  eq(other: GutterMarker): boolean {
    return other instanceof OperationsMarker && other.key === this.key;
  }
  toDOM(): Node {
    const wrapper = el("span", "mv-ops-line");
    for (const operation of this.operations) {
      const button = el("span", "mv-op");
      button.innerHTML = operation.icon;
      button.title = operation.tooltip;
      button.addEventListener("mousedown", (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        operation.run(event.ctrlKey || event.metaKey);
      });
      wrapper.appendChild(button);
    }
    return wrapper;
  }
}

class SpacerMarker extends GutterMarker {
  toDOM(): Node {
    const spacer = el("span", "mv-ops-line");
    spacer.style.width = "36px";
    return spacer;
  }
}

/** A line number gutter that can sit on either side of the text (IntelliJ mirrors the left editor). */
function lineNumberGutter(side: "before" | "after"): Extension {
  return gutter({
    class: "cm-lineNumbers mv-line-numbers",
    side,
    lineMarker: (view, line) => new NumberMarker(String(view.state.doc.lineAt(line.from).number)),
    lineMarkerChange: (update) => update.docChanged,
    initialSpacer: (view) => new NumberMarker(String(Math.max(99, view.state.doc.lines))),
    updateSpacer: (_spacer, update) => new NumberMarker(String(Math.max(99, update.state.doc.lines))),
  });
}

function operationsGutter(side: "before" | "after"): Extension {
  return gutter({
    class: "mv-ops",
    side,
    markers: (view) => view.state.field(decorationsField).ops,
    initialSpacer: () => new SpacerMarker(),
  });
}

const highlightStyles = {
  light: HighlightStyle.define([
    { tag: [tags.keyword, tags.modifier, tags.operatorKeyword, tags.controlKeyword, tags.definitionKeyword, tags.moduleKeyword], color: "#0033b3" },
    { tag: [tags.string, tags.special(tags.string), tags.regexp], color: "#067d17" },
    { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "#1750eb" },
    { tag: [tags.comment, tags.lineComment, tags.blockComment], color: "#8c8c8c", fontStyle: "italic" },
    { tag: [tags.docComment], color: "#8c8c8c", fontStyle: "italic" },
    { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "#00627a" },
    { tag: [tags.typeName, tags.className, tags.namespace], color: "#000000" },
    { tag: [tags.propertyName, tags.attributeName], color: "#871094" },
    { tag: [tags.tagName], color: "#0033b3" },
    { tag: [tags.meta, tags.annotation], color: "#9e880d" },
    { tag: [tags.heading], color: "#0033b3", fontWeight: "bold" },
  ]),
  dark: HighlightStyle.define([
    { tag: [tags.keyword, tags.modifier, tags.operatorKeyword, tags.controlKeyword, tags.definitionKeyword, tags.moduleKeyword], color: "#cf8e6d" },
    { tag: [tags.string, tags.special(tags.string), tags.regexp], color: "#6aab73" },
    { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "#2aacb8" },
    { tag: [tags.comment, tags.lineComment, tags.blockComment], color: "#7a7e85", fontStyle: "italic" },
    { tag: [tags.docComment], color: "#5f826b", fontStyle: "italic" },
    { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "#56a8f5" },
    { tag: [tags.typeName, tags.className, tags.namespace], color: "#bcbec4" },
    { tag: [tags.propertyName, tags.attributeName], color: "#c77dbb" },
    { tag: [tags.tagName], color: "#d5b778" },
    { tag: [tags.meta, tags.annotation], color: "#b3ae60" },
    { tag: [tags.heading], color: "#cf8e6d", fontWeight: "bold" },
  ]),
};

const editorTheme = EditorView.theme({
  "&": { height: "100%", backgroundColor: "var(--mv-editor-bg)", color: "var(--vscode-editor-foreground)" },
  ".cm-scroller": { fontFamily: "var(--vscode-editor-font-family, monospace)", fontSize: "var(--vscode-editor-font-size, 13px)", lineHeight: "1.5" },
  ".cm-content": { caretColor: "var(--vscode-editorCursor-foreground)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--vscode-editorCursor-foreground)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "var(--vscode-editor-selectionBackground) !important" },
  ".cm-gutters": { backgroundColor: "var(--mv-editor-bg)", color: "var(--vscode-editorLineNumber-foreground)", border: "none" },
  ".cm-activeLine": { backgroundColor: "var(--mv-active-line)" },
  "&.cm-focused": { outline: "none" },
});

// ── The viewer ──

interface Highlight {
  changes: TextMergeChange[];
  inner: Map<number, MergeInnerDifferences | null>;
}

let viewer: MergeViewer | null = null;

class MergeViewer {
  private model: MergeConflictModel;
  private readonly views: [EditorView, EditorView, EditorView];
  private readonly dividers: [HTMLCanvasElement, HTMLCanvasElement];
  private readonly languageCompartment = new Compartment();
  private readonly highlightCompartment = new Compartment();
  /** The result is read-only while the extension saves it. */
  private readonly savingCompartment = new Compartment();
  /** HEAD | Staged | Local: the local version too (both edited versions are saved on Finish). */
  private readonly localSavingCompartment = new Compartment();
  /** Input that answers later (Paste): dropped once the result is sent to be saved, or the editor goes away. */
  private readonly inputGate = new AsyncInputGate();
  private readonly inner = new Map<number, MergeInnerDifferences | null>();
  private settings: MergeViewerSettings;
  private refreshScheduled = false;
  private innerTimer: number | undefined;
  private statePosted = true;
  private syncing = false;
  private allProcessedShown = false;
  private finished = false;
  private disposed = false;
  private lastFocused: ThreeSide = BASE;
  /** HEAD | Staged | Local: what of the edited sides is sent and saved, and the pending timers. */
  private readonly compareSave = new CompareSaveState();
  private compareRediffTimer: number | undefined;
  private compareSaveTimer: number | undefined;
  /** A send of the edits is queued for the end of the current task. */
  private compareSendQueued = false;
  /** Outside versions that came while Finish was being saved: shown if the window stays open. */
  private readonly deferredUpdates = new Map<CompareSide, { text: string; revision: number; force: boolean }>();
  /** Changes of every rediff are new objects: gutter markers of older ones must not stay. */
  private compareGeneration = 0;

  constructor(private readonly root: HTMLElement, private readonly init: MergeViewerInit) {
    this.settings = { ...init.settings };
    this.model = new MergeConflictModel(init.texts!, init.conflictType);
    if (init.compare) this.model.leftToRight = true;
    // The result continues with the policy its changes were computed with.
    if (init.snapshot?.policy) this.settings.ignorePolicy = init.snapshot.policy;
    this.model.rediff(this.settings.ignorePolicy);
    if (init.snapshot) this.model.restoreSnapshot(init.snapshot);
    const autoApply = !init.compare && !init.snapshot && this.settings.autoApplyNonConflicted && this.model.hasNonConflictedChanges(BASE);

    root.innerHTML = `
      <div class="mv-root">
        <div class="mv-toolbar"></div>
        ${paneTitlesHtml(init, true, init.compare ? [true, false, false] : undefined)}
        <div class="mv-editors">
          <div class="mv-pane mv-pane-left"></div>
          <canvas class="mv-divider"></canvas>
          <div class="mv-pane mv-pane-center"></div>
          <canvas class="mv-divider"></canvas>
          <div class="mv-pane mv-pane-right"></div>
        </div>
        <div class="mv-buttons"></div>
      </div>`;
    const panes = root.querySelectorAll<HTMLElement>(".mv-pane");
    this.dividers = Array.from(root.querySelectorAll<HTMLCanvasElement>(".mv-divider")) as [HTMLCanvasElement, HTMLCanvasElement];

    const common = (side: ThreeSide): Extension[] => [
      editorTheme,
      decorationsField,
      highlightSpecialChars(),
      drawSelection(),
      highlightActiveLine(),
      bracketMatching(),
      highlightSelectionMatches(),
      this.highlightCompartment.of(syntaxHighlighting(highlightStyles[isDark() ? "dark" : "light"])),
      this.languageCompartment.of([]),
      EditorView.updateListener.of((update) => {
        if (update.geometryChanged || update.viewportChanged || update.heightChanged) this.drawDividers();
        if (update.focusChanged && update.view.hasFocus) this.lastFocused = side;
      }),
      EditorView.domEventHandlers({
        scroll: () => this.onScroll(side),
        contextmenu: (event) => {
          event.preventDefault();
          this.showEditorMenu(side, event.clientX, event.clientY);
          return true;
        },
      }),
      keymap.of(this.viewerKeymap()),
    ];

    const left = new EditorView({
      parent: panes[0],
      state: EditorState.create({
        doc: init.texts![0],
        extensions: [...common(LEFT), EditorState.readOnly.of(true), lineNumberGutter("after"), operationsGutter("after"), keymap.of([...defaultKeymap, ...searchKeymap])],
      }),
    });
    const center = new EditorView({
      parent: panes[1],
      state: EditorState.create({
        doc: this.model.output.text,
        extensions: [
          ...common(BASE),
          // HEAD | Staged | Local: the staged version is editable (GitIndexVirtualFile document).
          this.savingCompartment.of([]),
          lineNumberGutter("before"),
          operationsGutter("before"),
          history(),
          invertedEffects.of((tr) => {
            const own = tr.effects.filter((effect) => effect.is(modelStates)) as StateEffect<{ before?: ChangeState[]; restore?: ChangeState[] }>[];
            if (!tr.docChanged && own.length === 0) return [];
            const before = own.find((effect) => effect.value.before)?.value.before ?? this.model.storeStates();
            return [modelStates.of({ restore: before })];
          }),
          indentOnInput(),
          keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
        ],
      }),
      dispatchTransactions: (trs, view) => {
        for (const tr of trs) {
          view.update([tr]);
          this.onCenterTransaction(tr);
        }
      },
    });
    const right = new EditorView({
      parent: panes[2],
      state: EditorState.create({
        doc: init.texts![2],
        // HEAD | Staged | Local: the local version is the editable file (ij/c12-ij-three.png: "8 «").
        extensions: init.compare
          ? [
            ...common(RIGHT),
            this.localSavingCompartment.of([]),
            lineNumberGutter("before"),
            operationsGutter("before"),
            history(),
            EditorView.updateListener.of((update) => {
              if (update.transactions.some((tr) => tr.docChanged && !tr.annotation(fromModel))) this.onCompareEdited(RIGHT);
            }),
            keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
          ]
          : [...common(RIGHT), EditorState.readOnly.of(true), operationsGutter("before"), lineNumberGutter("before"), keymap.of([...defaultKeymap, ...searchKeymap])],
      }),
    });
    this.views = [left, center, right];

    this.model.addListener({ onBulkUpdateFinished: () => this.scheduleRefresh(), onChangeUpdated: () => this.scheduleRefresh() });
    this.renderToolbar();
    this.renderButtons();
    root.querySelectorAll<HTMLElement>(".mv-title-details").forEach((link) => link.addEventListener("click", (event) => {
      event.preventDefault();
      post({ type: "viewer-show-details", side: link.dataset.details === "2" ? 2 : 0 });
    }));
    void this.loadLanguage();
    new ResizeObserver(() => this.drawDividers()).observe(root.querySelector(".mv-editors")!);
    new MutationObserver(() => this.onThemeChanged()).observe(document.body, { attributes: true, attributeFilter: ["class"] });
    if (autoApply) this.applyNonConflictedChanges(BASE);
    // The extension keeps the latest state (a restarted merge may have another policy).
    this.scheduleState();
    this.refresh();
    this.rebuildInner();
    const first = this.model.getAllChanges().find((change) => !change.isResolved);
    requestAnimationFrame(() => {
      if (first) this.scrollToChange(first, false);
      center.focus();
    });
  }

  dispose(): void {
    this.flushCompareSave();
    this.disposed = true;
    window.clearTimeout(this.compareRediffTimer);
    this.inputGate.cancelPending();
    window.clearTimeout(this.innerTimer);
    this.views.forEach((view) => view.destroy());
    this.model.dispose();
  }

  // ── Model ↔ result editor ──

  /** A transaction of the result editor (typing, undo/redo): replay it on the model. */
  private onCenterTransaction(tr: Transaction): void {
    if (tr.annotation(fromModel)) return;
    if (this.init.compare) {
      if (tr.docChanged) this.onCompareEdited(BASE);
      return;
    }
    if (tr.docChanged) {
      this.model.undoOrRedoInProgress = tr.isUserEvent("undo") || tr.isUserEvent("redo");
      try {
        let delta = 0;
        tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
          this.model.output.replaceString(fromA + delta, toA + delta, inserted.toString());
          delta += toB - fromB - (toA - fromA);
        });
      } finally {
        this.model.undoOrRedoInProgress = false;
      }
      this.model.contentModified = true;
    }
    let restored = false;
    for (const effect of tr.effects) {
      if (effect.is(modelStates) && effect.value.restore) {
        this.model.restoreStates(effect.value.restore);
        restored = true;
      }
    }
    if (tr.docChanged || restored) {
      this.scheduleInner();
      this.scheduleState();
      this.scheduleRefresh();
    }
  }

  /** MergeThreesideViewer.executeMergeCommand: run a model command and mirror its edits into the result editor. */
  private runCommand(task: () => void): void {
    // Nothing changes while the result is being saved: later edits would not be saved.
    if (this.finished) return;
    const center = this.views[BASE];
    const before = this.model.storeStates();
    const events: Array<{ offset: number; oldLength: number; text: string }> = [];
    const stop = this.model.output.addListener({
      beforeDocumentChange: () => undefined,
      documentChanged: (event) => events.push({ offset: event.offset, oldLength: event.oldFragment.length, text: event.newFragment }),
    });
    try {
      this.model.executeMergeCommand(task);
    } finally {
      stop();
    }
    let changes = ChangeSet.empty(center.state.doc.length);
    for (const event of events) {
      changes = changes.compose(ChangeSet.of({ from: event.offset, to: event.offset + event.oldLength, insert: event.text }, changes.newLength));
    }
    center.dispatch({
      changes,
      effects: modelStates.of({ before }),
      annotations: [fromModel.of(true), isolateHistory.of("full"), Transaction.userEvent.of("input.merge")],
    });
    this.scheduleInner();
    this.scheduleState();
    this.refresh();
  }

  // ── HEAD | Staged | Local (SimpleThreesideDiffViewer with GitStageDiffUtil.compareThreeVersions) ──

  /**
   * The staged or local version was edited: rediff (scheduleRediff) and write it back (index / file).
   * IntelliJ edits the documents themselves, so nothing typed can be lost; here the text goes to the
   * extension with the edit (once per task: the transactions of one input event are one send), so
   * that closing the tab right after typing — with the mouse, which takes no focus from the webview —
   * finds it sent. A large text (over COMPARE_SEND_NOW chars) goes at most ~50 ms after the edit (not
   * reset by further typing). The window being hidden or closed sends right away (flushCompareSave
   * from initMergeViewer).
   */
  private onCompareEdited(side: ThreeSide): void {
    this.compareSave.edited(side as CompareSide);
    window.clearTimeout(this.compareRediffTimer);
    this.compareRediffTimer = window.setTimeout(() => this.rediffCompare(), 100);
    if (this.views[side].state.doc.length <= COMPARE_SEND_NOW) {
      if (this.compareSendQueued) return;
      this.compareSendQueued = true;
      queueMicrotask(() => {
        this.compareSendQueued = false;
        this.flushCompareSave();
      });
      return;
    }
    this.compareSaveTimer ??= window.setTimeout(() => this.flushCompareSave(), 50);
  }

  /** Sends the edits not sent yet (and the sides whose save failed) with a new version. */
  flushCompareSave(): void {
    window.clearTimeout(this.compareSaveTimer);
    this.compareSaveTimer = undefined;
    if (!this.init.compare || this.disposed) return;
    const edit = this.compareSave.take((side) => this.views[side].state.doc.toString());
    if (edit) post({ type: "viewer-compare-edit", sessionId: this.init.sessionId, ...edit });
  }

  /** The changes of the current three texts. */
  rediffCompare(): void {
    window.clearTimeout(this.compareRediffTimer);
    if (this.disposed) return;
    const previous = this.model;
    this.model = new MergeConflictModel(this.views.map((view) => view.state.doc.toString()) as [string, string, string], "DEFAULT");
    this.model.leftToRight = true;
    this.model.rediff(this.settings.ignorePolicy);
    this.compareGeneration++;
    previous.dispose();
    this.rebuildInner();
  }

  /** The extension wrote (and saved) these sides as sent in `version`. */
  compareSaved(sessionId: number, version: number, sides: CompareSide[]): void {
    if (sessionId !== this.init.sessionId || this.disposed) return;
    this.compareSave.confirmed(version, sides);
  }

  /** Writing the edited sides failed: they stay modified, and the next send writes them again. */
  compareSaveFailed(sessionId: number, version: number, sides: CompareSide[]): void {
    if (sessionId !== this.init.sessionId || this.disposed) return;
    this.compareSave.failed(version, sides);
  }

  /**
   * The staged or local version changed outside the window (the index or the file). A side with
   * edits not confirmed saved keeps them (GitIndexFileSystemRefresher.reloadDocuments skips unsaved
   * documents): the extension then finds the version changed since what they were made from, and
   * does not write them over it (a memory / disk conflict, resolved by the user). A side that takes
   * the version makes its next edits from `revision`. `force` (Load File System Changes) replaces
   * the side whatever it holds.
   */
  updateCompareSide(sessionId: number, side: CompareSide, text: string, revision = 0, force = false): void {
    if (sessionId !== this.init.sessionId || this.disposed) return;
    text = text.replace(/\r\n?/g, "\n");
    if (this.finished) {
      const deferred = this.deferredUpdates.get(side);
      this.deferredUpdates.set(side, { text, revision, force: force || !!deferred?.force });
      return;
    }
    const view = this.views[side];
    if (force) this.compareSave.reset(side, revision);
    else if (this.compareSave.acceptsUpdate(side)) this.compareSave.updated(side, revision);
    else return;
    if (view.state.doc.toString() === text) return;
    view.dispatch({ changes: minimalChange(view.state.doc.toString(), text), annotations: [fromModel.of(true), Transaction.addToHistory.of(false)] });
    this.rediffCompare();
  }

  /** SimpleThreesideDiffViewer.replaceChange → DiffUtil.applyModification. */
  private replaceCompareChange(change: TextMergeChange, source: ThreeSide, target: ThreeSide): void {
    this.replaceCompareChanges([change], source, target);
  }

  /** ReplaceSelectedChangesAction: the changes of the current diff, bottom-up in one edit. */
  private replaceCompareChanges(changes: TextMergeChange[], source: ThreeSide, target: ThreeSide): void {
    const current = new Set(this.model.getAllChanges());
    const targetView = this.views[target];
    const before = targetView.state.doc.toString();
    const sourceText = this.views[source].state.doc.toString();
    let after = before;
    for (const change of [...changes].filter((candidate) => current.has(candidate)).sort((a, b) => b.getStartLine(target) - a.getStartLine(target))) {
      after = applyModification(after, change.getStartLine(target), change.getEndLine(target), sourceText, change.getStartLine(source), change.getEndLine(source));
    }
    if (after === before) return;
    // message.replace.change.command: one undoable edit of the modified side.
    targetView.dispatch({ changes: minimalChange(before, after), annotations: [isolateHistory.of("full"), Transaction.userEvent.of("input.diff")] });
    if (target === RIGHT) this.onCompareEdited(RIGHT);
    this.rediffCompare();
  }

  /** SimpleDiffViewerHighlighters.installOperations with the VCS_DIFF_ACCEPT_* texts of compareThreeVersions. */
  private compareOperations(change: TextMergeChange, side: ThreeSide): Operation[] {
    const operation = (source: ThreeSide, target: ThreeSide): Operation => ({
      key: `compare:${this.compareGeneration}:${source}>${target}:${change.index}`,
      icon: source === LEFT || target === RIGHT ? ICONS.arrowRight : ICONS.arrowLeft,
      tooltip: compareActionText(source, target),
      run: () => this.replaceCompareChange(change, source, target),
    });
    // HEAD is read-only: BASE → LEFT never shows.
    if (side === LEFT) return change.isChange(LEFT) ? [operation(LEFT, BASE)] : [];
    if (side === RIGHT) return change.isChange(RIGHT) ? [operation(RIGHT, BASE)] : [];
    return change.isChange(RIGHT) ? [operation(BASE, RIGHT)] : [];
  }

  /**
   * The state reaches the extension right after each change (coalesced per
   * task): a tab closed right after an edit must not lose it.
   */
  private scheduleState(): void {
    if (!this.statePosted) return;
    this.statePosted = false;
    queueMicrotask(() => {
      this.statePosted = true;
      if (!this.finished && !this.disposed && !this.init.compare) post({ type: "viewer-state", sessionId: this.init.sessionId, snapshot: this.model.snapshot() });
    });
  }

  /** The extension could not apply the result: the window continues. */
  finishFailed(sessionId: number): void {
    if (sessionId !== this.init.sessionId) return;
    this.finished = false;
    this.setSaving(false);
    const updates = [...this.deferredUpdates];
    this.deferredUpdates.clear();
    for (const [side, { text, revision, force }] of updates) this.updateCompareSide(sessionId, side, text, revision, force);
  }

  private setSaving(saving: boolean): void {
    this.root.classList.toggle("mv-saving", saving);
    this.views[BASE]?.dispatch({ effects: this.savingCompartment.reconfigure(savingLock(saving)) });
    if (this.init.compare) this.views[RIGHT]?.dispatch({ effects: this.localSavingCompartment.reconfigure(savingLock(saving)) });
  }

  // ── Rendering ──

  private scheduleRefresh(): void {
    if (this.refreshScheduled) return;
    this.refreshScheduled = true;
    requestAnimationFrame(() => {
      this.refreshScheduled = false;
      if (!this.disposed) this.refresh();
    });
  }

  private refresh(): void {
    const changes = this.model.getAllChanges();
    const highlight: Highlight = { changes, inner: this.inner };
    ([LEFT, BASE, RIGHT] as ThreeSide[]).forEach((side) => {
      this.views[side].dispatch({ effects: setDecorations.of(this.buildDecorations(side, highlight)) });
    });
    this.drawDividers();
    this.updateToolbar();
    this.checkAllProcessed();
  }

  /** DiffViewerHighlighters: line backgrounds, separators, inner fragments and gutter operations of one editor. */
  private buildDecorations(side: ThreeSide, highlight: Highlight): EditorDecorations {
    const view = this.views[side];
    const doc = view.state.doc;
    const lineCount = doc.lines;
    const lineEntries: Array<{ pos: number; deco: Decoration }> = [];
    const gutterEntries: Array<{ pos: number; marker: GutterMarker }> = [];
    const markEntries: Array<{ from: number; to: number; deco: Decoration }> = [];
    const opsByLine = new Map<number, Operation[]>();
    const lineStart = (line: number) => doc.line(Math.min(line, lineCount - 1) + 1).from;

    for (const change of highlight.changes) {
      if (side !== BASE && !change.isChange(side)) continue;
      const start = change.getStartLine(side);
      const end = change.getEndLine(side);
      const type = change.diffType.toLowerCase();
      const resolved = change.isResolvedOn(side);
      const innerFragments = this.settings.highlightWords ? highlight.inner.get(change.index) : undefined;
      const ignored = !resolved && !!innerFragments;
      const mode = resolved ? "resolved" : ignored ? "ignored" : "default";
      if (start === end) {
        // An empty range: a separator line between lines.
        if (start === 0) {
          lineEntries.push({ pos: lineStart(0), deco: Decoration.line({ class: `mv-sep-top mv-${type}${resolved ? " mv-sep-dotted" : ""}` }) });
        } else {
          const line = Math.min(start - 1, lineCount - 1);
          lineEntries.push({ pos: lineStart(line), deco: Decoration.line({ class: `mv-sep-bottom mv-${type}${resolved ? " mv-sep-dotted" : ""}` }) });
        }
      } else {
        for (let line = start; line < end && line < lineCount; line++) {
          const classes = [`mv-line`, `mv-${type}`, `mv-${mode}`];
          if (resolved && line === start) classes.push("mv-resolved-first");
          if (resolved && line === end - 1) classes.push("mv-resolved-last");
          lineEntries.push({ pos: lineStart(line), deco: Decoration.line({ class: classes.join(" ") }) });
          if (!resolved) gutterEntries.push({ pos: lineStart(line), marker: new LineClassMarker(`mv-gutter-${type}`) });
        }
        if (innerFragments && !resolved) {
          const ranges = side === LEFT ? innerFragments.left : side === RIGHT ? innerFragments.right : innerFragments.base;
          const from = lineStart(start);
          for (const range of ranges ?? []) {
            const a = Math.min(from + range.startOffset, doc.length);
            const b = Math.min(from + range.endOffset, doc.length);
            if (b > a) markEntries.push({ from: a, to: b, deco: Decoration.mark({ class: `mv-inner mv-inner-${type}` }) });
          }
        }
      }
      for (const operation of this.operationsFor(change, side)) {
        const line = Math.min(start, lineCount - 1);
        if (!opsByLine.has(line)) opsByLine.set(line, []);
        opsByLine.get(line)!.push(operation);
      }
    }

    const sortByPos = <T extends { pos: number }>(entries: T[]) => entries.sort((a, b) => a.pos - b.pos);
    const lines = Decoration.set(sortByPos(lineEntries).map((entry) => entry.deco.range(entry.pos)), true);
    const marks = Decoration.set(markEntries.map((entry) => entry.deco.range(entry.from, entry.to)), true);
    const gutterLines = RangeSet.of(sortByPos(gutterEntries).map((entry) => entry.marker.range(entry.pos)), true);
    const ops = RangeSet.of(
      [...opsByLine.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([line, operations]) => new OperationsMarker(operations, `${line}:${operations.map((operation) => operation.key).join("|")}`).range(lineStart(line))),
    );
    return { lines, marks, gutterLines, ops, folds: this.buildFolds(side, highlight.changes) };
  }

  /** Folds of the unchanged lines expanded by an "N unchanged lines" click (until the setting changes). */
  private readonly expandedFolds = new Set<number>();

  /**
   * FoldingModelSupport.install with getContextRange() = 4: the unchanged lines more than four lines
   * away from every change fold. The regions are the same in all editors (counted in order).
   */
  private buildFolds(side: ThreeSide, changes: TextMergeChange[]): DecorationSet {
    if (!this.settings.collapseUnchanged) return Decoration.none;
    const CONTEXT = 4;
    const doc = this.views[side].state.doc;
    const ranges: Array<[number, number]> = [];
    let from = 0;
    const sorted = [...changes].sort((a, b) => a.getStartLine(side) - b.getStartLine(side));
    for (const change of sorted) {
      ranges.push([from, change.getStartLine(side) - CONTEXT]);
      from = Math.max(from, change.getEndLine(side) + CONTEXT);
    }
    ranges.push([from, doc.lines]);
    const folds: Array<ReturnType<Decoration["range"]>> = [];
    ranges.forEach(([start, end], index) => {
      // A region keeps the change's context lines; a too small one stays (DiffDrawUtil folds 2+ lines).
      if (end - start < 2 || this.expandedFolds.has(index)) return;
      const fromPos = doc.line(start + 1).from;
      const toPos = doc.line(Math.min(end, doc.lines)).to;
      folds.push(Decoration.replace({ block: true, widget: new UnchangedFoldWidget(end - start, index, (fold) => {
        this.expandedFolds.add(fold);
        this.refresh();
      }) }).range(fromPos, toPos));
    });
    return Decoration.set(folds, true);
  }

  /** ThreesideMergeHighlighters.installOperations. */
  private operationsFor(change: TextMergeChange, side: ThreeSide): Operation[] {
    if (this.init.compare) return this.compareOperations(change, side);
    const operations: Operation[] = [];
    const ctrlHint = change.isConflict ? `\n${isMac ? "Cmd" : "Ctrl"}+click to resolve conflict` : "";
    if (side === BASE) {
      if (!change.isResolved && change.isConflict && this.model.canResolveChangeAutomatically(change.index, BASE)) {
        operations.push({
          key: `resolve:${change.index}`,
          icon: ICONS.magic,
          tooltip: "Resolve",
          run: () => this.runCommand(() => this.model.resolveChangeAutomatically(change.index, BASE)),
        });
      }
      return operations;
    }
    const versionSide: Side = side === LEFT ? SIDE_LEFT : SIDE_RIGHT;
    if (change.isSideResolved(versionSide) || !change.isSideChange(versionSide)) return operations;
    const state = `${change.index}:${versionSide}:${change.isOnesideAppliedConflict}`;
    const apply: Operation = {
      key: `apply:${state}`,
      icon: change.isOnesideAppliedConflict ? (side === LEFT ? ICONS.arrowRightDown : ICONS.arrowLeftDown) : side === LEFT ? ICONS.arrowRight : ICONS.arrowLeft,
      tooltip: `Accept${ctrlHint}`,
      run: (modifier) => this.runCommand(() => this.model.replaceChange(change.index, versionSide, modifier)),
    };
    const ignore: Operation = {
      key: `ignore:${state}`,
      icon: ICONS.remove,
      tooltip: `Ignore${ctrlHint}`,
      run: (modifier) => this.runCommand(() => this.model.ignoreChange(change.index, versionSide, modifier)),
    };
    // The apply arrow sits next to the result.
    return side === LEFT ? [ignore, apply] : [apply, ignore];
  }

  /** y of a line boundary in viewport pixels relative to `canvas`. */
  private lineY(side: ThreeSide, line: number, canvasTop: number): number {
    const view = this.views[side];
    const doc = view.state.doc;
    const block = line < doc.lines ? view.lineBlockAt(doc.line(line + 1).from) : view.lineBlockAt(doc.length);
    const y = line < doc.lines ? block.top : block.bottom;
    return y + view.documentTop - canvasTop;
  }

  /** DiffDividerDrawUtil with MergeThreesideViewer.MyDividerPaintable. */
  private drawDividers(): void {
    if (this.disposed) return;
    this.dividers.forEach((canvas, index) => {
      const side: Side = index === 0 ? SIDE_LEFT : SIDE_RIGHT;
      const [leftSide, rightSide]: [ThreeSide, ThreeSide] = index === 0 ? [LEFT, BASE] : [BASE, RIGHT];
      const rect = canvas.getBoundingClientRect();
      const ratio = window.devicePixelRatio || 1;
      canvas.width = Math.max(1, Math.round(rect.width * ratio));
      canvas.height = Math.max(1, Math.round(rect.height * ratio));
      const g = canvas.getContext("2d")!;
      g.setTransform(ratio, 0, 0, ratio, 0, 0);
      g.clearRect(0, 0, rect.width, rect.height);
      const width = rect.width;
      for (const change of this.model.getAllChanges()) {
        if (!change.isSideChange(side)) continue;
        const y1 = this.lineY(leftSide, change.getStartLine(leftSide), rect.top);
        const y2 = this.lineY(leftSide, change.getEndLine(leftSide), rect.top);
        const y3 = this.lineY(rightSide, change.getStartLine(rightSide), rect.top);
        const y4 = this.lineY(rightSide, change.getEndLine(rightSide), rect.top);
        if (Math.max(y2, y4) < 0 || Math.min(y1, y3) > rect.height) continue;
        const color = changeColor(change.diffType);
        const resolved = change.isSideResolved(side);
        const curve = (path: Path2D, x1: number, ya: number, x2: number, yb: number, forward: boolean) => {
          // DiffDrawUtil.makeCurve: CTRL_PROXIMITY_X = 0.3
          if (forward) path.bezierCurveTo(x1 + width * 0.3, ya, x1 + width * 0.7, yb, x2, yb);
          else path.bezierCurveTo(x1 - width * 0.3, ya, x2 + width * 0.3, yb, x2, yb);
        };
        if (!resolved) {
          const path = new Path2D();
          path.moveTo(0, y1);
          curve(path, 0, y1, width, y3, true);
          path.lineTo(width, y4 + 1);
          curve(path, width, y4 + 1, 0, y2 + 1, false);
          path.closePath();
          g.fillStyle = color;
          g.fill(path);
        } else {
          g.strokeStyle = color;
          g.lineWidth = 1;
          g.setLineDash([2, 2]);
          for (const [ya, yb] of [[y1, y3], [y2, y4]]) {
            const path = new Path2D();
            path.moveTo(0, ya + 0.5);
            curve(path, 0, ya + 0.5, width, yb + 0.5, true);
            g.stroke(path);
          }
          g.setLineDash([]);
        }
      }
    });
  }

  // ── Inner (by-word) differences ──

  private scheduleInner(): void {
    window.clearTimeout(this.innerTimer);
    this.innerTimer = window.setTimeout(() => this.rebuildInner(), 200);
  }

  /** MyInnerDiffWorker: word fragments of every unresolved change. */
  private rebuildInner(): void {
    if (this.disposed) return;
    this.inner.clear();
    if (this.settings.highlightWords) {
      const texts = this.views.map((view) => view.state.doc);
      for (const change of this.model.getAllChanges()) {
        if (change.isResolved) continue;
        const chunk = (side: ThreeSide): string | null => {
          if (!change.isChange(side) || change.isResolvedOn(side)) return null;
          const start = change.getStartLine(side);
          const end = change.getEndLine(side);
          if (start === end) return null;
          const doc = texts[side];
          return doc.sliceString(doc.line(start + 1).from, doc.line(Math.min(end, doc.lines)).to);
        };
        this.inner.set(change.index, compareInner([chunk(LEFT), chunk(BASE), chunk(RIGHT)], this.settings.ignorePolicy));
      }
    }
    this.refresh();
  }

  // ── Scrolling ──

  /** SyncScrollSupport.transferLine over the change ranges. */
  private transferLine(line: number, from: ThreeSide, to: ThreeSide): number {
    let last: TextMergeChange | null = null;
    for (const change of this.model.getAllChanges()) {
      const s1 = change.getStartLine(from);
      const e1 = change.getEndLine(from);
      const s2 = change.getStartLine(to);
      const e2 = change.getEndLine(to);
      if (line < s1) return s2 - (s1 - line);
      if (line < e1) return s2 + (e2 > s2 ? ((line - s1) * (e2 - s2)) / (e1 - s1) : 0);
      last = change;
    }
    return last ? line - last.getEndLine(from) + last.getEndLine(to) : line;
  }

  private onScroll(source: ThreeSide): void {
    this.drawDividers();
    if (this.syncing || !this.settings.syncScroll) return;
    const view = this.views[source];
    const top = view.scrollDOM.scrollTop;
    const block = view.lineBlockAtHeight(top);
    const lineNumber = view.state.doc.lineAt(block.from).number - 1;
    const fraction = block.height > 0 ? (top - block.top) / block.height : 0;
    const position = lineNumber + fraction;
    const targets: Array<[ThreeSide, number]> = [];
    if (source === BASE) {
      targets.push([LEFT, this.transferLine(position, BASE, LEFT)], [RIGHT, this.transferLine(position, BASE, RIGHT)]);
    } else {
      const base = this.transferLine(position, source, BASE);
      targets.push([BASE, base], [source === LEFT ? RIGHT : LEFT, this.transferLine(base, BASE, source === LEFT ? RIGHT : LEFT)]);
    }
    this.syncing = true;
    for (const [side, target] of targets) {
      const other = this.views[side];
      const doc = other.state.doc;
      const whole = Math.max(0, Math.min(doc.lines - 1, Math.floor(target)));
      const lineBlock = other.lineBlockAt(doc.line(whole + 1).from);
      other.scrollDOM.scrollTop = lineBlock.top + (target - whole) * lineBlock.height;
    }
    requestAnimationFrame(() => {
      this.syncing = false;
      this.drawDividers();
    });
  }

  private scrollToChange(change: TextMergeChange, select: boolean): void {
    const center = this.views[BASE];
    const doc = center.state.doc;
    const line = Math.min(change.getStartLine(BASE), doc.lines - 1);
    const pos = doc.line(line + 1).from;
    center.dispatch({
      selection: select ? EditorSelection.cursor(pos) : undefined,
      effects: EditorView.scrollIntoView(pos, { y: "center" }),
    });
  }

  /** DiffPreviousDifferenceAction / DiffNextDifferenceAction over unresolved changes. */
  private navigate(next: boolean): void {
    const side = this.lastFocused;
    const view = this.views[side];
    const caretLine = view.state.doc.lineAt(view.state.selection.main.head).number - 1;
    const changes = this.model.getUnresolvedChanges();
    const target = next
      ? changes.find((change) => change.getStartLine(side) > caretLine)
      : [...changes].reverse().find((change) => change.getEndLine(side) <= caretLine || change.getStartLine(side) < caretLine);
    if (!target) return;
    const doc = view.state.doc;
    const pos = doc.line(Math.min(target.getStartLine(side), doc.lines - 1) + 1).from;
    view.dispatch({ selection: EditorSelection.cursor(pos), effects: EditorView.scrollIntoView(pos, { y: "center" }) });
    view.focus();
  }

  private viewerKeymap() {
    return [
      { key: "F7", run: () => (this.navigate(true), true) },
      { key: "Shift-F7", run: () => (this.navigate(false), true) },
      { key: "Mod-Alt-ArrowDown", run: () => (this.navigate(true), true) },
      { key: "Mod-Alt-ArrowUp", run: () => (this.navigate(false), true) },
      { key: "Mod-Enter", run: () => (!this.init.compare && void this.finishWith("RESOLVED"), true) },
      // ReplaceSelectedChangesAction copies Diff.ApplyLeftSide / Diff.ApplyRightSide (getReplaceActionId):
      // Unstage (Left → Middle) and Stage (Right → Middle).
      ...([[LEFT, BASE], [RIGHT, BASE]] as Array<[ThreeSide, ThreeSide]>).map(([source, target]) => ({
        key: compareShortcut(source, target, isMac)!.key,
        run: (view: EditorView) => {
          if (!this.init.compare) return false;
          const side = this.views.indexOf(view) as ThreeSide;
          if (source === LEFT ? side === RIGHT : side !== RIGHT) return true;
          const changes = this.selectedChanges(side, (change) => change.isChange(source === LEFT ? LEFT : RIGHT));
          if (changes.length > 0) this.replaceCompareChanges(changes, source, target);
          return true;
        },
      })),
      { key: "Mod-z", run: (view: EditorView) => (this.init.compare && view !== this.views[LEFT] ? undo(view) : undo(this.views[BASE]) || view === this.views[BASE]) },
      { key: "Mod-Shift-z", run: (view: EditorView) => (this.init.compare && view !== this.views[LEFT] ? redo(view) : redo(this.views[BASE]) || view === this.views[BASE]) },
    ];
  }

  // ── Toolbar ──

  private renderToolbar(): void {
    const toolbar = this.root.querySelector<HTMLElement>(".mv-toolbar")!;
    // SimpleThreesideDiffViewer: navigation, the differences status and settings; nothing to apply.
    if (this.init.compare) toolbar.innerHTML = `
      <button class="ig-icon-button" data-action="prev" title="Previous Difference (Shift+F7)"><span class="codicon codicon-arrow-up"></span></button>
      <button class="ig-icon-button" data-action="next" title="Next Difference (F7)"><span class="codicon codicon-arrow-down"></span></button>
      <button class="ig-icon-button mv-dropdown" data-action="compare" title="Compare Contents"><span class="codicon codicon-diff"></span><span class="codicon codicon-chevron-down mv-dropdown-arrow"></span></button>
      <span class="mv-toolbar-separator"></span>
      <button class="ig-icon-button" data-action="collapse" title="Collapse Unchanged Fragments" aria-pressed="false"><span class="codicon codicon-collapse-all"></span></button>
      <button class="ig-icon-button" data-action="sync" title="Synchronize Scrolling" aria-pressed="false"><span class="codicon codicon-arrow-swap mv-sync-icon"></span></button>
      <span class="mv-spacer"></span>
      <span class="mv-status"></span>
      <button class="ig-icon-button" data-action="settings" title="Settings"><span class="codicon codicon-settings-gear"></span></button>`;
    else toolbar.innerHTML = `
      <button class="ig-icon-button" data-action="prev" title="Previous Difference (Shift+F7)"><span class="codicon codicon-arrow-up"></span></button>
      <button class="ig-icon-button" data-action="next" title="Next Difference (F7)"><span class="codicon codicon-arrow-down"></span></button>
      <button class="ig-icon-button mv-dropdown" data-action="compare" title="Compare Contents"><span class="codicon codicon-diff"></span><span class="codicon codicon-chevron-down mv-dropdown-arrow"></span></button>
      <span class="mv-toolbar-separator"></span>
      <span class="mv-toolbar-label">Apply non-conflicting changes:</span>
      <button class="ig-icon-button" data-action="apply-left" title="Apply Non-Conflicting Changes from the Left Side"><span class="mv-tb-icon">${ICONS.arrowRight}</span></button>
      <button class="ig-icon-button" data-action="apply-all" title="Apply All Non-Conflicting Changes"><span class="mv-tb-icon mv-tb-both">${ICONS.arrowRight}${ICONS.arrowLeft}</span></button>
      <button class="ig-icon-button" data-action="apply-right" title="Apply Non-Conflicting Changes from the Right Side"><span class="mv-tb-icon">${ICONS.arrowLeft}</span></button>
      <button class="ig-icon-button" data-action="magic" title="Resolve Simple Conflicts"><span class="mv-tb-icon">${ICONS.magic}</span></button>
      <button class="ig-icon-button" data-action="revert" title="Revert Conflict Resolution"><span class="codicon codicon-discard"></span></button>
      <span class="mv-toolbar-separator"></span>
      <button class="ig-icon-button" data-action="collapse" title="Collapse Unchanged Fragments" aria-pressed="false"><span class="codicon codicon-collapse-all"></span></button>
      <button class="ig-icon-button" data-action="sync" title="Synchronize Scrolling" aria-pressed="false"><span class="codicon codicon-arrow-swap mv-sync-icon"></span></button>
      <span class="mv-spacer"></span>
      <span class="mv-status"></span>
      <button class="ig-icon-button" data-action="settings" title="Settings"><span class="codicon codicon-settings-gear"></span></button>`;
    toolbar.addEventListener("click", (event) => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-action]");
      if (!button || button.disabled) return;
      const rect = button.getBoundingClientRect();
      switch (button.dataset.action) {
        case "prev":
          this.navigate(false);
          break;
        case "next":
          this.navigate(true);
          break;
        case "compare":
          this.showComparePopup(rect.left, rect.bottom + 2);
          break;
        case "apply-left":
          this.applyNonConflictedChanges(LEFT);
          break;
        case "apply-all":
          this.applyNonConflictedChanges(BASE);
          break;
        case "apply-right":
          this.applyNonConflictedChanges(RIGHT);
          break;
        case "magic":
          this.applyResolvableConflictedChanges();
          break;
        case "revert":
          void this.revertResolution();
          break;
        case "settings":
          this.showSettingsPopup(rect.right, rect.bottom + 2);
          break;
        case "sync":
          // MyToggleAutoScrollAction in the toolbar (also in Settings).
          this.updateSettings({ syncScroll: !this.settings.syncScroll });
          this.updateToolbar();
          break;
        case "collapse":
          this.expandedFolds.clear();
          this.updateSettings({ collapseUnchanged: !this.settings.collapseUnchanged });
          this.refresh();
          break;
      }
    });
  }

  private updateToolbar(): void {
    const toolbar = this.root.querySelector<HTMLElement>(".mv-toolbar");
    if (!toolbar) return;
    const enable = (action: string, enabled: boolean) => {
      const button = toolbar.querySelector<HTMLButtonElement>(`button[data-action="${action}"]`);
      if (button) button.disabled = !enabled;
    };
    const sync = toolbar.querySelector<HTMLButtonElement>('button[data-action="sync"]');
    sync?.classList.toggle("mv-toggled", this.settings.syncScroll);
    sync?.setAttribute("aria-pressed", String(this.settings.syncScroll));
    const collapse = toolbar.querySelector<HTMLButtonElement>('button[data-action="collapse"]');
    collapse?.classList.toggle("mv-toggled", !!this.settings.collapseUnchanged);
    collapse?.setAttribute("aria-pressed", String(!!this.settings.collapseUnchanged));
    enable("apply-left", this.model.hasNonConflictedChanges(LEFT));
    enable("apply-all", this.model.hasNonConflictedChanges(BASE));
    enable("apply-right", this.model.hasNonConflictedChanges(RIGHT));
    enable("magic", this.model.hasAutoResolvableConflictedChanges());
    enable("revert", this.model.getAllChanges().some((change) => change.isResolved));
    const unresolved = this.model.getUnresolvedChanges().length > 0;
    enable("prev", unresolved);
    enable("next", unresolved);
    // MyMergeStatusPanel: merge.differences.status.text
    const changes = this.model.getChangesCount();
    const conflicts = this.model.getConflictsCount();
    const status = toolbar.querySelector<HTMLElement>(".mv-status")!;
    const changesText = changes === 0 ? "No changes" : changes === 1 ? "1 change" : `${changes} changes`;
    const conflictsText = conflicts === 0 ? "No conflicts" : conflicts === 1 ? "1 conflict" : `${conflicts} conflicts`;
    // ThreesideTextDiffViewerEx uses the same text, without the "resolved" icon.
    const done = !this.init.compare && changes === 0 && conflicts === 0;
    status.classList.toggle("mv-status-done", done);
    // ij/c12-ij-three.png, ij/c12-ij-merge-window.png: "2 changes. No conflicts." / "No changes. 1 conflict."
    const statusText = `${changesText}. ${conflictsText}.`;
    status.innerHTML = `${done ? '<span class="codicon codicon-pass-filled"></span>' : ""}${escapeHtml(statusText)}`;
  }

  /** TextShowPartialDiffAction / ShowDiffWithBaseAction. */
  private showComparePopup(x: number, y: number): void {
    if (this.init.compare) {
      // SimpleThreesideDiffViewer.createToolbarActions: MIDDLE_LEFT, MIDDLE_RIGHT, LEFT_RIGHT (action.Diff.ComparePartial.Generic).
      const texts = this.views.map((view) => view.state.doc.toString()) as [string, string, string];
      const sides = (first: ThreeSide, second: ThreeSide) => () => post({ type: "viewer-compare-sides", sides: [first, second], texts });
      showPopup(x, y, [
        { label: "Compare Contents", disabled: true },
        { label: "Middle and Left", action: sides(BASE, LEFT) },
        { label: "Middle and Right", action: sides(BASE, RIGHT) },
        { label: "Left and Right", action: sides(LEFT, RIGHT) },
      ]);
      return;
    }
    const compare = (mode: CompareContentsMode) => post({ type: "viewer-compare", mode, result: this.views[BASE].state.doc.toString() });
    // ij/editor-ij-m07-compare-popup.png: the popup is titled "Compare Contents", no separator.
    showPopup(x, y, [
      { label: "Compare Contents", disabled: true },
      { label: "Left and Middle", action: () => compare("LEFT_MIDDLE") },
      { label: "Right and Middle", action: () => compare("RIGHT_MIDDLE") },
      { label: "Left and Right", action: () => compare("LEFT_RIGHT") },
      { label: "Base and Left", action: () => compare("BASE_LEFT") },
      { label: "Base and Middle", action: () => compare("BASE_RESULT") },
      { label: "Base and Right", action: () => compare("BASE_RIGHT") },
    ]);
  }

  private showSettingsPopup(right: number, y: number): void {
    const items: PopupItem[] = [
      { label: "Synchronize Scrolling", checked: this.settings.syncScroll, action: () => this.updateSettings({ syncScroll: !this.settings.syncScroll }) },
      { label: "", separator: true },
      { label: "Ignore Differences", disabled: true },
      ...(["DEFAULT", "TRIM_WHITESPACES", "IGNORE_WHITESPACES"] as const).map((policy) => ({
        label: policy === "DEFAULT" ? "None" : policy === "TRIM_WHITESPACES" ? "Trim whitespaces" : "Ignore whitespaces",
        checked: this.settings.ignorePolicy === policy,
        action: () => void this.changeIgnorePolicy(policy),
      })),
      { label: "", separator: true },
      { label: "Highlighting Differences", disabled: true },
      { label: "Lines", checked: !this.settings.highlightWords, action: () => this.updateSettings({ highlightWords: false }) },
      { label: "Words", checked: this.settings.highlightWords, action: () => this.updateSettings({ highlightWords: true }) },
    ];
    showPopup(right - 220, y, items);
  }

  private updateSettings(patch: Partial<MergeViewerSettings>): void {
    this.settings = { ...this.settings, ...patch };
    post({ type: "viewer-settings", settings: this.settings });
    if ("highlightWords" in patch) this.rebuildInner();
  }

  /** MergeThreesideViewer.onSettingsChanged: a new ignore policy restarts the merge. */
  private async changeIgnorePolicy(policy: MergeViewerSettings["ignorePolicy"]): Promise<void> {
    if (policy === this.settings.ignorePolicy || this.finished) return;
    if (this.model.contentModified) {
      const restart = await this.ask({
        title: "Update Highlighting Settings",
        message: "Changing highlighting requires the file merge restart. Discard unsaved changes and restart merge anyway?",
        yesText: "Discard Changes and Restart Merge",
        noText: "Continue Merge",
        icon: "warning",
      });
      if (!restart) return;
    }
    this.updateSettings({ ignorePolicy: policy });
    restartViewer({ ...this.init, snapshot: null, settings: this.settings });
  }

  // ── Actions ──

  /** MergeThreesideViewer.applyNonConflictedChanges. */
  private applyNonConflictedChanges(side: ThreeSide): void {
    this.runCommand(() => {
      for (const change of this.model.getAllChanges()) {
        if (!change.isConflict) this.model.resolveChangeAutomatically(change.index, side);
      }
    });
    const first = this.model.getAllChanges().find((change) => !change.isResolved);
    if (first) this.scrollToChange(first, true);
  }

  /** applyResolvableConflictedChanges (MagicResolvedConflictsAction). */
  private applyResolvableConflictedChanges(): void {
    this.runCommand(() => {
      for (const change of this.model.getAllChanges()) this.model.resolveChangeAutomatically(change.index, BASE);
    });
    const first = this.model.getAllChanges().find((change) => !change.isResolved);
    if (first) this.scrollToChange(first, true);
  }

  /** A confirmation of this window: "no" once the window was replaced or closed while it was open. */
  private async ask(request: Parameters<typeof showMessageDialog>[0]): Promise<boolean> {
    const ok = await showMessageDialog(request);
    return ok && !this.disposed && !this.finished && viewer === this;
  }

  /** RevertConflictResolutionAction. */
  private async revertResolution(): Promise<void> {
    const confirmed = await this.ask({
      title: "Confirm Revert",
      message: "All changes will be reverted. The file will return to its original conflicted state.",
      yesText: "Revert",
      noText: "Cancel",
      icon: "question",
    });
    if (!confirmed) return;
    this.runCommand(() => {
      for (const change of this.model.getResolvedChanges()) this.model.resetResolvedChange(change.index, false);
    });
  }

  /** DiffUtil.getSelectedLines: lines touched by the selection (plus the virtual last line at the end). */
  private selectedLines(side: ThreeSide): Set<number> {
    const view = this.views[side];
    const doc = view.state.doc;
    const lines = new Set<number>();
    for (const range of view.state.selection.ranges) {
      const line1 = doc.lineAt(range.from).number - 1;
      const line2 = doc.lineAt(range.to).number - 1;
      for (let line = line1; line <= line2; line++) lines.add(line);
      if (range.to === doc.length) lines.add(doc.lines);
    }
    return lines;
  }

  /** ApplySelectedChangesActionBase.getSelectedChanges. */
  private selectedChanges(side: ThreeSide, enabled: (change: TextMergeChange) => boolean): TextMergeChange[] {
    const lines = this.selectedLines(side);
    return this.model.getUnresolvedChanges().filter((change) => {
      if (!enabled(change)) return false;
      const line1 = change.getStartLine(side);
      const line2 = change.getEndLine(side);
      if (line1 === line2) return lines.has(line1);
      for (let line = line1; line < line2; line++) if (lines.has(line)) return true;
      return false;
    });
  }

  /** createEditorPopupActions. */
  private showEditorMenu(side: ThreeSide, x: number, y: number): void {
    const items: PopupItem[] = [];
    if (this.init.compare) {
      const view = this.views[side];
      const selection = view.state.selection.main;
      // SimpleThreesideDiffViewer.createEditorPopupActions: ReplaceSelectedChangesAction(LEFT→BASE, RIGHT→BASE, BASE→RIGHT),
      // shown in the source editor (and in the modified one when the source is read-only).
      const replace = (source: ThreeSide, target: ThreeSide, enabled: (change: TextMergeChange) => boolean): PopupItem => {
        const changes = this.selectedChanges(side, enabled);
        const kbd = compareShortcut(source, target, isMac);
        return {
          label: compareActionText(source, target),
          disabled: changes.length === 0,
          ...(kbd ? { kbd: kbd.label } : {}),
          action: () => this.replaceCompareChanges(changes, source, target),
        };
      };
      const compareItems: PopupItem[] = [];
      if (side === LEFT || side === BASE) compareItems.push(replace(LEFT, BASE, (change) => change.isChange(LEFT)));
      if (side === RIGHT) compareItems.push(replace(RIGHT, BASE, (change) => change.isChange(RIGHT)));
      if (side === BASE) compareItems.push(replace(BASE, RIGHT, (change) => change.isChange(RIGHT)));
      showPopup(x, y, [
        ...compareItems,
        { label: "", separator: true },
        { label: "Copy", disabled: selection.empty, action: () => void navigator.clipboard.writeText(view.state.sliceDoc(selection.from, selection.to)) },
      ]);
      return;
    }
    const add = (label: string, enabled: (change: TextMergeChange) => boolean, apply: (changes: TextMergeChange[]) => void, icon?: string) => {
      const changes = this.selectedChanges(side, enabled);
      items.push({ label, icon, disabled: changes.length === 0, action: () => this.runCommand(() => apply(changes)) });
    };
    const replace = (versionSide: Side, resolve: boolean) => (changes: TextMergeChange[]) =>
      changes.forEach((change) => this.model.replaceChange(change.index, versionSide, resolve));
    if (side === BASE) {
      add("Accept Left", (change) => !change.isSideResolved(SIDE_LEFT), replace(SIDE_LEFT, false));
      add("Accept Right", (change) => !change.isSideResolved(SIDE_RIGHT), replace(SIDE_RIGHT, false));
      add("Resolve using Left", (change) => !change.isSideResolved(SIDE_LEFT), replace(SIDE_LEFT, true));
      add("Resolve using Right", (change) => !change.isSideResolved(SIDE_RIGHT), replace(SIDE_RIGHT, true));
      add("Resolve Automatically", (change) => this.model.canResolveChangeAutomatically(change.index, BASE), (changes) =>
        changes.forEach((change) => this.model.resolveChangeAutomatically(change.index, BASE)));
      add("Ignore", (change) => !change.isResolved, (changes) => changes.forEach((change) => this.model.markChangeResolved(change.index)), "close");
    } else {
      const versionSide: Side = side === LEFT ? SIDE_LEFT : SIDE_RIGHT;
      add("Accept", (change) => !change.isSideResolved(versionSide), replace(versionSide, false));
      add(`Resolve using ${side === LEFT ? "Left" : "Right"}`, (change) => !change.isSideResolved(versionSide), replace(versionSide, true));
      add("Ignore", (change) => !change.isSideResolved(versionSide), (changes) =>
        changes.forEach((change) => this.model.ignoreChange(change.index, versionSide, false)));
    }
    items.push({ label: "", separator: true });
    const view = this.views[side];
    const selection = view.state.selection.main;
    items.push({
      label: "Copy",
      disabled: selection.empty,
      action: () => void navigator.clipboard.writeText(view.state.sliceDoc(selection.from, selection.to)),
    });
    if (side === BASE) {
      items.push({
        label: "Paste",
        action: () => {
          // The clipboard answers later: the text goes only into the result it was asked for.
          const stillTakesInput = this.inputGate.begin();
          void navigator.clipboard.readText().then(
            (text) => {
              if (!stillTakesInput() || this.disposed || this.finished || view !== this.views[BASE]) return;
              view.dispatch(view.state.replaceSelection(text), { userEvent: "input.paste" });
            },
            () => undefined,
          );
        },
      });
    }
    showPopup(x, y, items);
  }

  /** "All changes have been processed" (MergeThreesideViewer.onChangeResolved). */
  private checkAllProcessed(): void {
    const done = this.model.getChangesCount() === 0 && this.model.getConflictsCount() === 0;
    const balloon = this.root.querySelector(".mv-balloon");
    if (!done) {
      this.allProcessedShown = false;
      balloon?.remove();
      return;
    }
    if (this.allProcessedShown || this.model.getAllChanges().length === 0) return;
    this.allProcessedShown = true;
    const pane = this.root.querySelector<HTMLElement>(".mv-pane-center")!;
    const popup = el("div", "mv-balloon");
    popup.innerHTML = `<span class="codicon codicon-pass-filled"></span><div><div class="mv-balloon-title">All changes have been processed</div><a href="#" class="mv-balloon-link">Apply Changes</a></div>`;
    popup.querySelector("a")!.addEventListener("click", (event) => {
      event.preventDefault();
      popup.remove();
      void this.doFinishMerge("RESOLVED");
    });
    pane.appendChild(popup);
    const hide = (event: MouseEvent) => {
      if (popup.contains(event.target as Node)) return;
      popup.remove();
      document.removeEventListener("mousedown", hide, true);
    };
    setTimeout(() => document.addEventListener("mousedown", hide, true), 0);
  }

  // ── Bottom buttons (MergeRequestProcessor.updateBottomActions) ──

  private renderButtons(): void {
    const buttons = this.root.querySelector<HTMLElement>(".mv-buttons")!;
    // A diff window has no bottom buttons.
    if (this.init.compare) {
      buttons.remove();
      return;
    }
    const cancelLabel = this.init.iterative ? "Save and Close" : "Cancel";
    const right = isMac
      ? `<button class="ig-button" data-result="CANCEL">${cancelLabel}</button><button class="ig-button ig-button-default" data-result="RESOLVED">Apply Changes</button>`
      : `<button class="ig-button ig-button-default" data-result="RESOLVED">Apply Changes</button><button class="ig-button" data-result="CANCEL">${cancelLabel}</button>`;
    buttons.innerHTML = `
      <button class="ig-button" data-result="LEFT">Accept Left</button>
      <button class="ig-button" data-result="RIGHT">Accept Right</button>
      <span class="mv-spacer"></span>
      ${right}`;
    buttons.addEventListener("click", (event) => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-result]");
      if (button) void this.finishWith(button.dataset.result as MergeResultKind);
    });
  }

  /** MergeThreesideViewer.getResolveAction(...).actionPerformed. */
  async finishWith(result: MergeResultKind): Promise<void> {
    if (this.finished) return;
    if (result === "LEFT" || result === "RIGHT") {
      const actionName = result === "LEFT" ? "Accept Left" : "Accept Right";
      if (this.model.contentModified) {
        const confirmed = await this.ask({
          title: actionName,
          message: `There are unsaved changes in the result file. Discard changes and ${actionName.toLowerCase()} anyway?`,
          yesText: `Discard Changes and ${actionName}`,
          noText: "Continue Merge",
          icon: "question",
        });
        if (!confirmed) return;
      }
      const side: Side = result === "LEFT" ? SIDE_LEFT : SIDE_RIGHT;
      this.runCommand(() => this.model.replaceWithSide(side));
    } else if (result === "RESOLVED") {
      const changes = this.model.getChangesCount();
      const conflicts = this.model.getConflictsCount();
      if (changes > 0 || conflicts > 0) {
        const confirmed = this.init.iterative
          ? await this.ask({
            title: "Unprocessed Changes",
            message: iterativeUnprocessedMessage(conflicts, changes),
            yesText: "Save Current Result",
            noText: "Back to Resolving",
            icon: "warning",
          })
          : await this.ask({
            title: "Apply Changes",
            message: unprocessedMessage(changes, conflicts),
            yesText: "Apply Changes and Mark Resolved",
            noText: "Continue Merge",
            icon: "question",
          });
        if (!confirmed) return;
        this.runCommand(() => this.model.markAllChangesResolved());
      }
    } else if (!this.init.iterative && this.model.contentModified) {
      // MergeUtil.showExitWithoutApplyingChangesDialog
      const confirmed = await this.ask({
        title: "Cancel Merge",
        message: "There are unsaved changes in the result file. Discard changes and cancel merge anyway?",
        yesText: "Discard Changes and Cancel Merge",
        noText: "Continue Merge",
        icon: "question",
      });
      if (!confirmed) return;
    }
    this.doFinishMerge(result);
  }

  private doFinishMerge(result: MergeResultKind): void {
    if (this.finished) return;
    this.flushCompareSave();
    this.finished = true;
    // What is shown now is what is saved: input still on its way is dropped.
    this.inputGate.cancelPending();
    this.setSaving(true);
    post({ type: "viewer-finish", sessionId: this.init.sessionId, result, snapshot: this.model.snapshot() });
  }

  // ── Language & theme ──

  private async loadLanguage(): Promise<void> {
    const description = LanguageDescription.matchFilename(languages, this.init.path.slice(this.init.path.lastIndexOf("/") + 1));
    if (!description) return;
    try {
      const support = await description.load();
      if (this.disposed) return;
      this.views.forEach((view) => view.dispatch({ effects: this.languageCompartment.reconfigure(support) }));
    } catch {
      // plain text
    }
  }

  private onThemeChanged(): void {
    if (this.disposed) return;
    this.views.forEach((view) =>
      view.dispatch({ effects: this.highlightCompartment.reconfigure(syntaxHighlighting(highlightStyles[isDark() ? "dark" : "light"])) }));
    this.drawDividers();
  }

  focusResult(): void {
    this.views[BASE].focus();
  }
}

/** iterative.merge.dialog.apply.partially.resolved.changes.confirmation.message ({0} conflicts, {1} changes). */
function iterativeUnprocessedMessage(conflicts: number, changes: number): string {
  const conflictsText = conflicts === 0 ? "" : conflicts === 1 ? "1 unresolved conflict" : `${conflicts} unresolved conflicts`;
  const and = conflicts >= 1 && changes >= 1 ? " and " : "";
  const changesText = changes === 0 ? "" : changes === 1 ? "1 unprocessed change" : `${changes} unprocessed changes`;
  const verb = conflicts === 0 ? (changes === 1 ? "remains" : "remain") : changes === 0 ? "remains" : "remain";
  return `${conflictsText}${and}${changesText} still ${verb}. The file will be saved exactly as shown in the Result pane.`;
}

/** merge.dialog.apply.partially.resolved.changes.confirmation.message ({0} changes, {1} conflicts). */
function unprocessedMessage(changes: number, conflicts: number): string {
  const verb = changes === 0 ? (conflicts === 1 ? "is" : "are") : changes === 1 ? "is" : "are";
  const changesText = changes === 0 ? "" : changes === 1 ? "one change" : `${changes} changes`;
  const and = changes >= 1 && conflicts >= 1 ? " and " : "";
  const conflictsText = conflicts === 0 ? "" : conflicts === 1 ? "one conflict" : `${conflicts} conflicts`;
  return `There ${verb} ${changesText}${and}${conflictsText} left unprocessed.\nSave changes and mark the conflict resolved anyway?`;
}

// ── Binary content (BinaryMergeTool) ──

function showBinaryMerge(root: HTMLElement, init: MergeViewerInit): void {
  // ij/editor-ij-m06-img-bin.png: the toolbar stays (Compare Contents, Settings), each side says
  // DiffBundle "error.cant.show.diff.unknown.file.type".
  const label = '<div class="mv-binary-label">Cannot show diff for an unknown file type</div>';
  root.innerHTML = `
    <div class="mv-root">
      <div class="mv-toolbar">
        <button class="ig-icon-button mv-dropdown" title="Compare Contents" disabled><span class="codicon codicon-diff"></span><span class="codicon codicon-chevron-down mv-dropdown-arrow"></span></button>
        <span class="mv-toolbar-separator"></span>
        <button class="ig-icon-button" title="Settings" disabled><span class="codicon codicon-settings-gear"></span></button>
      </div>
      ${paneTitlesHtml(init, false)}
      <div class="mv-editors mv-binary">
        <div class="mv-pane">${label}</div><div class="mv-title-gap"></div>
        <div class="mv-pane">${label}</div><div class="mv-title-gap"></div>
        <div class="mv-pane">${label}</div>
      </div>
      <div class="mv-buttons">
        <button class="ig-button" data-result="LEFT">Accept Left</button>
        <button class="ig-button" data-result="RIGHT">Accept Right</button>
        <span class="mv-spacer"></span>
        <button class="ig-button" data-result="CANCEL">Cancel</button>
      </div>
    </div>`;
  root.querySelector(".mv-buttons")!.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-result]");
    if (button) post({ type: "viewer-finish", sessionId: init.sessionId, result: button.dataset.result as MergeResultKind, snapshot: null });
  });
}

let container: HTMLElement;
/** HEAD | Staged | Local still loading (the window it belongs to), until its viewer-init. */
let loadingSession: number | undefined;

/**
 * CacheDiffRequestProcessor shows LoadingDiffRequest ("Loading...") while the request is loaded;
 * here the window also says what it waits for, and can be cancelled (closing it).
 */
function showLoading(sessionId: number, message: string, detail: string, button = "Cancel", error = false): void {
  if (viewer) return;
  loadingSession = sessionId;
  container.innerHTML = `
    <div class="mv-loading${error ? " mv-loading-error" : ""}" role="${error ? "alert" : "status"}">
      <div class="mv-loading-message">${escapeHtml(message)}</div>
      ${detail ? `<div class="mv-loading-detail">${escapeHtml(detail)}</div>` : ""}
      <button class="ig-button mv-loading-cancel" type="button">${escapeHtml(button)}</button>
    </div>`;
  container.querySelector(".mv-loading-cancel")!.addEventListener("click", cancelLoading);
}

function cancelLoading(): void {
  if (loadingSession === undefined || viewer) return;
  post({ type: "viewer-cancel", sessionId: loadingSession });
}

function restartViewer(init: MergeViewerInit): void {
  loadingSession = undefined;
  closePopup();
  closeMessageDialogs();
  viewer?.dispose();
  viewer = null;
  document.title = init.windowTitle;
  if (!init.texts) {
    showBinaryMerge(container, init);
    return;
  }
  viewer = new MergeViewer(container, init);
}

export function initMergeViewer(root: HTMLElement): void {
  container = root;
  container.classList.add("mv-container");
  window.addEventListener("message", (event) => {
    const message = event.data;
    if (message?.type === "viewer-init") restartViewer(message.init);
    else if (message?.type === "viewer-loading") showLoading(message.sessionId, message.message, message.detail);
    else if (message?.type === "viewer-error") showLoading(message.sessionId, message.message, message.detail, "Close", true);
    else if (message?.type === "viewer-finish-failed") viewer?.finishFailed(message.sessionId);
    else if (message?.type === "viewer-compare-update") viewer?.updateCompareSide(message.sessionId, message.side, message.text, message.revision, message.force);
    else if (message?.type === "viewer-compare-saved") viewer?.compareSaved(message.sessionId, message.version, message.sides);
    else if (message?.type === "viewer-compare-save-failed") viewer?.compareSaveFailed(message.sessionId, message.version, message.sides);
  });
  // HEAD | Staged | Local: edits not sent yet (a large text's, see onCompareEdited) go out right away
  // when the window may be about to close — hidden, unloaded, left for the tab bar, or a shortcut
  // such as ⌘W / Ctrl+F4 pressed in it (the webview sees the key before the workbench closes the tab).
  const flush = () => viewer?.flushCompareSave();
  window.addEventListener("pagehide", flush);
  window.addEventListener("blur", flush);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flush();
  });
  window.addEventListener("keydown", (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) flush();
  }, true);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !document.querySelector(".ig-modal-overlay, .ig-popup") && viewer) {
      event.preventDefault();
      void viewer.finishWith("CANCEL");
    } else if (event.key === "Escape" && !viewer && loadingSession !== undefined) {
      event.preventDefault();
      cancelLoading();
    }
  });
}

