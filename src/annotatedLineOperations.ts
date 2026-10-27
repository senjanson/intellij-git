import * as vscode from "vscode";
import {
  ANNOTATION_COLOR_ITEMS,
  ANNOTATION_DIFF_ON_HOVER_ITEM,
  ANNOTATION_NAME_ITEMS,
  ANNOTATION_OPTION_ITEMS,
  ANNOTATION_VIEW_ITEMS,
  AnnotationMenuItem,
} from "./annotationMenu";

/**
 * Vcs.Operations.Popup.Annotate ("Annotated Line Operations", ShowAnnotateOperationsPopup):
 * the annotation gutter actions of the caret line (AnnotationPresentation.getActions) with
 * "Show Affected Files" first, in a numbered popup (ActionSelectionAid.NUMBERING).
 */
export interface AnnotatedLineOperation {
  label: string;
  /** Run with the annotated line ({ uri, lineNumber }). */
  command?: string;
  /** View ▸ / Options ▸ / Colors ▸ / Names ▸ open a nested popup. */
  submenu?: AnnotatedLineMenuEntry[];
  icon?: string;
  disabled?: boolean;
  /** A toggle of the View / Options groups. */
  checked?: boolean;
  toggle?: AnnotationMenuItem;
}

export type AnnotatedLineMenuEntry = AnnotatedLineOperation | { separator: true };

export interface AnnotatedLineContext {
  /** The line has a revision (FileAnnotation.getLineRevisionNumber != null). */
  committed: boolean;
  /** intellijGit.* settings for the check marks. */
  setting(key: string): unknown;
}

/** The check mark of a View / Options item (the `when` clauses of package.json). */
export function isAnnotationItemChecked(item: AnnotationMenuItem, setting: (key: string) => unknown): boolean {
  const value = setting(item.key);
  if (item.key === "annotate.detectMovements") return item.set === "outer" ? value === "outer" : value !== "none";
  if (typeof item.set === "boolean") return value === true;
  return value === item.set;
}

const toggleEntry = (item: AnnotationMenuItem, context: AnnotatedLineContext): AnnotatedLineOperation => ({
  label: item.title,
  toggle: item,
  checked: isAnnotationItemChecked(item, context.setting),
});

/** AnnotateActionGroup ("View"): the columns, Colors, Names, Show Diff On Hover. */
function viewEntries(context: AnnotatedLineContext): AnnotatedLineMenuEntry[] {
  return [
    ...ANNOTATION_VIEW_ITEMS.map((item) => toggleEntry(item, context)),
    { separator: true },
    { label: "Colors", submenu: ANNOTATION_COLOR_ITEMS.map((item) => toggleEntry(item, context)) },
    { label: "Names", submenu: ANNOTATION_NAME_ITEMS.map((item) => toggleEntry(item, context)) },
    { separator: true },
    toggleEntry(ANNOTATION_DIFF_ON_HOVER_ITEM, context),
  ];
}

/** GitToggleAnnotationOptionsActionProvider ("Options"). */
function optionEntries(context: AnnotatedLineContext): AnnotatedLineMenuEntry[] {
  const ignore: AnnotationMenuItem = {
    command: "intellijGit.annotate.ignoreWhitespaces.enable",
    title: "Ignore Whitespaces",
    key: "annotate.ignoreWhitespaces",
    set: true,
    unset: false,
    checkedWhen: "config.intellijGit.annotate.ignoreWhitespaces",
  };
  return [toggleEntry(ignore, context), ...ANNOTATION_OPTION_ITEMS.map((item) => toggleEntry(item, context))];
}

/**
 * ShowAnnotateOperationsPopup.getActions: ShowAffectedFilesAction, then
 * ShowDiffFromAnnotation, AnnotateActionGroup (View), CopyRevisionNumberFromAnnotateAction |
 * AnnotateCurrentRevisionAction, AnnotatePreviousRevisionAction | the Git gutter actions
 * (Show in File History, Options).
 */
export function buildAnnotatedLineOperations(context: AnnotatedLineContext): AnnotatedLineMenuEntry[] {
  return [
    { label: "Show Affected Files", command: "intellijGit.showAffectedFilesFromAnnotation", icon: "list-flat", disabled: !context.committed },
    { label: "Show Diff", command: "intellijGit.showDiffFromAnnotation", icon: "diff", disabled: !context.committed },
    { label: "View", submenu: viewEntries(context) },
    { label: "Copy Revision Number", command: "intellijGit.copyRevisionNumber", icon: "copy", disabled: !context.committed },
    { separator: true },
    { label: "Annotate Revision", command: "intellijGit.annotateRevision", icon: "file", disabled: !context.committed },
    { label: "Annotate Previous Revision", command: "intellijGit.annotatePreviousRevision", icon: "file" },
    { separator: true },
    { label: "Show in File History", command: "intellijGit.showInFileHistory", disabled: !context.committed },
    { label: "Options", submenu: optionEntries(context) },
  ];
}

type Item = vscode.QuickPickItem & { entry?: AnnotatedLineOperation };

/** createActionGroupPopup with NUMBERING: 1–9, then 0; a sub-menu shows "›". */
export function annotatedLineItems(entries: AnnotatedLineMenuEntry[], numbered = true): Item[] {
  let number = 0;
  return entries.map((entry) => {
    if ("separator" in entry) return { label: "", kind: vscode.QuickPickItemKind.Separator };
    number += 1;
    const mnemonic = numbered ? `${number <= 9 ? number : number === 10 ? 0 : " "} ` : "";
    const icon = entry.checked ? "$(check)" : entry.icon ? `$(${entry.icon})` : "$(blank)";
    return {
      label: `${icon} ${mnemonic}${entry.label}`,
      // A disabled action is listed without extra text (it cannot be grayed out) and does nothing.
      description: entry.submenu ? "›" : undefined,
      entry,
    };
  });
}

async function pick(title: string, entries: AnnotatedLineMenuEntry[], numbered: boolean): Promise<AnnotatedLineOperation | undefined> {
  const quickPick = vscode.window.createQuickPick<Item>();
  quickPick.title = title;
  quickPick.items = annotatedLineItems(entries, numbered);
  return new Promise((resolve) => {
    quickPick.onDidAccept(() => {
      const entry = quickPick.selectedItems[0]?.entry;
      if (!entry || entry.disabled) return;
      resolve(entry);
      quickPick.hide();
    });
    quickPick.onDidHide(() => {
      resolve(undefined);
      quickPick.dispose();
    });
    quickPick.show();
  });
}

/** Shows the popup for the annotated line and runs the chosen action on it. */
export async function showAnnotatedLineOperations(
  line: { uri: vscode.Uri; lineNumber: number },
  context: AnnotatedLineContext,
): Promise<void> {
  let title = "Annotated Line Operations";
  let entries = buildAnnotatedLineOperations(context);
  let numbered = true;
  for (;;) {
    const chosen = await pick(title, entries, numbered);
    if (!chosen) return;
    if (chosen.submenu) {
      title = chosen.label;
      entries = chosen.submenu;
      numbered = false;
      continue;
    }
    if (chosen.toggle) {
      const item = chosen.toggle;
      const value = chosen.checked ? item.unset : item.set;
      if (value !== undefined) {
        await vscode.workspace.getConfiguration("intellijGit").update(item.key, value, vscode.ConfigurationTarget.Global);
      }
      return;
    }
    if (chosen.command) await vscode.commands.executeCommand(chosen.command, line);
    return;
  }
}
