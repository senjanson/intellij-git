/**
 * Toggle items of the annotation gutter popup (AnnotateActionGroup "View" and
 * GitToggleAnnotationOptionsActionProvider "Options"). VS Code menus cannot
 * show a check mark, so each item is two commands: the plain title while it
 * is off and "✓ title" while it is on (like "✓ Ignore Whitespaces"); the
 * package.json `when` clauses pick the visible one by the setting value.
 */
export interface AnnotationMenuItem {
  /** The command id of the unchecked item; "<id>.checked" is the checked one. */
  command: string;
  title: string;
  /** Setting under "intellijGit.". */
  key: string;
  /** Value written when the unchecked item is chosen. */
  set: string | boolean;
  /** Value written when the checked item is chosen (undefined: keep, a radio item). */
  unset?: string | boolean;
  /** `when` clause that is true while the item is checked. */
  checkedWhen: string;
}

const toggle = (command: string, title: string, key: string): AnnotationMenuItem => ({
  command, title, key, set: true, unset: false, checkedWhen: `config.intellijGit.${key}`,
});

const choice = (command: string, title: string, key: string, value: string): AnnotationMenuItem => ({
  command, title, key, set: value, checkedWhen: `config.intellijGit.${key} == '${value}'`,
});

/** View ▸ columns (ShowHideAspectAction) in the gutter order, then Show Diff On Hover. */
export const ANNOTATION_VIEW_ITEMS: AnnotationMenuItem[] = [
  toggle("intellijGit.annotate.view.revision", "Revision", "annotate.showRevision"),
  toggle("intellijGit.annotate.view.date", "Date", "annotate.showDate"),
  toggle("intellijGit.annotate.view.author", "Author", "annotate.showAuthor"),
  toggle("intellijGit.annotate.view.commitNumber", "Commit number", "annotate.showCommitNumber"),
];

export const ANNOTATION_DIFF_ON_HOVER_ITEM = toggle("intellijGit.annotate.view.showDiffOnHover", "Show Diff On Hover", "annotate.showDiffOnHover");

/** View ▸ Colors (ShowAnnotationColorsAction, ColorMode). */
export const ANNOTATION_COLOR_ITEMS: AnnotationMenuItem[] = [
  choice("intellijGit.annotate.colors.author", "Author", "annotate.colors", "author"),
  choice("intellijGit.annotate.colors.order", "Order", "annotate.colors", "order"),
  choice("intellijGit.annotate.colors.hide", "Hide", "annotate.colors", "none"),
];

/** View ▸ Names (ShowShortenNames, ShortNameType order). */
export const ANNOTATION_NAME_ITEMS: AnnotationMenuItem[] = [
  choice("intellijGit.annotate.names.initials", "Initials", "annotate.names", "initials"),
  choice("intellijGit.annotate.names.lastname", "Last Name", "annotate.names", "lastname"),
  choice("intellijGit.annotate.names.firstname", "First Name", "annotate.names", "firstname"),
  choice("intellijGit.annotate.names.full", "Full Name", "annotate.names", "full"),
  choice("intellijGit.annotate.names.email", "Email", "annotate.names", "email"),
];

/**
 * Options ▸ after Ignore Whitespaces: ToggleInnerMovementsWhitespaces (on =
 * INNER or OUTER; off = NONE), ToggleOuterMovementsWhitespaces (on = OUTER;
 * off = INNER) and ToggleCommitDate ("Show Commit Timestamp").
 */
export const ANNOTATION_OPTION_ITEMS: AnnotationMenuItem[] = [
  {
    command: "intellijGit.annotate.options.detectWithinFile",
    title: "Detect Movements Within File",
    key: "annotate.detectMovements",
    set: "inner",
    unset: "none",
    checkedWhen: "config.intellijGit.annotate.detectMovements != 'none'",
  },
  {
    command: "intellijGit.annotate.options.detectAcrossFiles",
    title: "Detect Movements Across Files",
    key: "annotate.detectMovements",
    set: "outer",
    unset: "inner",
    checkedWhen: "config.intellijGit.annotate.detectMovements == 'outer'",
  },
  toggle("intellijGit.annotate.options.showCommitTimestamp", "Show Commit Timestamp", "annotate.showCommitTimestamp"),
];

export const ANNOTATION_MENU_ITEMS: AnnotationMenuItem[] = [
  ...ANNOTATION_VIEW_ITEMS,
  ANNOTATION_DIFF_ON_HOVER_ITEM,
  ...ANNOTATION_COLOR_ITEMS,
  ...ANNOTATION_NAME_ITEMS,
  ...ANNOTATION_OPTION_ITEMS,
];
