import type { BlameInfo } from "../types";

/**
 * Presentation of "Annotate with Git Blame", kept free of the VS Code API so it
 * can be unit tested. References are IntelliJ's platform/vcs-impl annotate
 * classes and the new UI editor schemes (expUI_lightScheme.xml /
 * expUI_darkScheme.xml).
 */

export type AnnotationThemeKind = "light" | "dark";

/** ShortNameType (View ▸ Names). IntelliJ's default is LASTNAME. */
export type ShortNameType = "initials" | "lastname" | "firstname" | "full" | "email";

/** VCS_ANNOTATIONS_COLOR_1..5, newest first. */
const ANCHOR_COLORS: Record<AnnotationThemeKind, string[]> = {
  light: ["#a1bef7", "#c9dafb", "#dee8fc", "#edf2fa", "#f7f8fa"],
  dark: ["#2f5194", "#2d416b", "#283754", "#242d42", "#22252e"],
};

/** ANNOTATIONS_COLOR / ANNOTATIONS_LAST_COMMIT_COLOR. */
export const ANNOTATION_FOREGROUND: Record<AnnotationThemeKind, { normal: string; lastCommit: string }> = {
  light: { normal: "#5a5d6b", lastCommit: "#000000" },
  dark: { normal: "#8d9199", lastCommit: "#ced0d6" },
};

/** AnnotationsSettings.COLORS_BETWEEN_ANCHORS */
const COLORS_BETWEEN_ANCHORS = 4;

const NBSP = " ";

function parseHex(color: string): [number, number, number] {
  const value = parseInt(color.slice(1), 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

function toHex([r, g, b]: [number, number, number]): string {
  return `#${[r, g, b].map((part) => part.toString(16).padStart(2, "0")).join("")}`;
}

/** ColorGenerator.generateLinearColorSequence (integer truncation like Java's (int) cast). */
export function generateLinearColorSequence(anchors: string[], colorsBetweenAnchors: number): string[] {
  if (anchors.length <= 1) return [...anchors];
  const result = [anchors[0]];
  for (let i = 0; i < anchors.length - 1; i++) {
    const from = parseHex(anchors[i]);
    const to = parseHex(anchors[i + 1]);
    for (let step = 1; step <= colorsBetweenAnchors; step++) {
      const ratio = Math.fround(step / (colorsBetweenAnchors + 1));
      result.push(toHex([0, 1, 2].map((channel) =>
        Math.min(255, Math.max(0, Math.trunc(from[channel] + (to[channel] - from[channel]) * ratio))),
      ) as [number, number, number]));
    }
    result.push(anchors[i + 1]);
  }
  return result;
}

/** AnnotationsSettings.getOrderedColors: 5 anchors with 4 colors between each, newest first. */
export function annotationPalette(kind: AnnotationThemeKind): string[] {
  return generateLinearColorSequence(ANCHOR_COLORS[kind], COLORS_BETWEEN_ANCHORS);
}

/**
 * AnnotateToggleAction.computeBgColors, "Order" mode: the file's revisions,
 * newest first, are spread over the palette. Fewer than two colored
 * revisions means no background at all.
 */
export function computeOrderColors(revisions: string[], palette: string[]): Map<string, string> | undefined {
  const colors = new Map<string, string>();
  revisions.forEach((hash, index) => {
    colors.set(hash, palette[Math.floor((palette.length * index) / revisions.length)]);
  });
  return colors.size > 1 ? colors : undefined;
}

/** View ▸ Colors (ColorMode). IntelliJ's default is ORDER. */
export type AnnotationColorMode = "order" | "author" | "none";

/** AnnotationsSettings.SHUFFLE_STEP */
const SHUFFLE_STEP = 4;

/** AnnotationsSettings.getAuthorsColors: the ordered palette, shuffled so neighbours differ. */
export function authorPalette(palette: string[]): string[] {
  const colors: string[] = [];
  for (let i = 0; i < SHUFFLE_STEP; i++) {
    for (let k = 0; k <= Math.floor(palette.length / SHUFFLE_STEP); k++) {
      const index = k * SHUFFLE_STEP + i;
      if (index < palette.length) colors.push(palette[index]);
    }
  }
  return colors;
}

/** AnnotateToggleAction.computeBgColors, "Author" mode: sorted authors take the shuffled palette in turn. */
export function computeAuthorColors(
  revisionAuthors: Map<string, string>,
  palette: string[],
): Map<string, string> | undefined {
  const colors = authorPalette(palette);
  const byAuthor = new Map<string, string>();
  for (const author of [...new Set(revisionAuthors.values())].sort()) {
    byAuthor.set(author, colors[byAuthor.size % colors.length]);
  }
  const result = new Map<string, string>();
  for (const [hash, author] of revisionAuthors) result.set(hash, byAuthor.get(author)!);
  return result.size > 1 ? result : undefined;
}

function sameCalendarDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** DateFormatUtil.formatPrettyDate: "Today", "Yesterday", else the short date. */
export function formatPrettyDate(timestampSeconds: number, now: Date = new Date(), locale?: string): string {
  const date = new Date(timestampSeconds * 1000);
  if (sameCalendarDay(date, now)) return "Today";
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (sameCalendarDay(date, yesterday)) return "Yesterday";
  return new Intl.DateTimeFormat(locale, { dateStyle: "short" }).format(date);
}

/** DateFormatUtil.formatDateTime: short date and short time. */
export function formatDateTime(timestampSeconds: number, locale?: string): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(
    new Date(timestampSeconds * 1000),
  );
}

const NAME_DELIMITERS = /[.,<>()":_-]/g;

/** ShortNameType.shorten for the AUTHOR aspect value ("Name <email>"). */
export function shortenName(input: string, type: ShortNameType = "lastname"): string {
  const rawName = input.replace(/\s+/g, " ").trim();
  let name = rawName;
  let nameFromEmail = false;

  const emailStart = name.indexOf("<");
  const emailEnd = name.indexOf(">");
  const atSign = name.indexOf("@");
  if (0 <= emailStart && emailStart < atSign && atSign < emailEnd) {
    const email = name.substring(emailStart + 1, emailEnd).trim();
    if (type === "email") return email;
    const prefix = name.substring(0, emailStart).trim();
    const suffix = name.substring(emailEnd + 1).trim();
    if (prefix && suffix) name = `${prefix} ${suffix}`;
    else if (prefix) name = prefix;
    else if (suffix) name = suffix;
    else {
      nameFromEmail = true;
      name = email;
    }
  }

  if (type === "full") return name;
  if (type === "email") {
    const atIndex = name.indexOf("@");
    if (atIndex === -1) return name;
    let start = name.lastIndexOf(" ", atIndex);
    if (start === -1) start = 0;
    let end = name.indexOf(" ", atIndex);
    if (end === -1) end = name.length;
    return name.substring(start, end);
  }

  const atIndex = name.indexOf("@");
  if (atIndex > 0 && !name.includes(" ")) {
    nameFromEmail = true;
    name = name.substring(0, atIndex).replace(NAME_DELIMITERS, " ");
  }

  const parts = name.split(" ").filter((part) => part.trim());
  if (parts.length === 0) return rawName;

  if (type === "initials") {
    return parts
      .flatMap((part) => part.split(NAME_DELIMITERS))
      .filter((part) => part.trim())
      .map((part) => part[0].toUpperCase())
      .join("");
  }

  let result = type === "firstname" ? parts[0] : parts[parts.length - 1];
  const first = result.charAt(0);
  if (nameFromEmail && first && first === first.toLowerCase() && first !== first.toUpperCase()) {
    result = first.toUpperCase() + result.slice(1);
  }
  return result;
}

/** VcsUserUtil.toExactString */
export function exactAuthor(blame: Pick<BlameInfo, "authorName" | "authorEmail">): string {
  const name = blame.authorName ?? "";
  const email = blame.authorEmail ?? "";
  if (!name) return email;
  if (!email) return name;
  return `${name} <${email}>`;
}

/**
 * The gutter columns of AnnotateToggleAction.doAnnotate in their order:
 * GitFileAnnotation's REVISION / DATE / AUTHOR aspects, then HistoryIdColumn
 * ("Commit number"). View ▸ toggles each (ShowHideAspectAction); Revision and
 * Commit number are hidden by default.
 */
export type AnnotationColumnId = "revision" | "date" | "author" | "commitNumber";
export const ANNOTATION_COLUMNS: readonly AnnotationColumnId[] = ["revision", "date", "author", "commitNumber"];
export const DEFAULT_VISIBLE_COLUMNS: Record<AnnotationColumnId, boolean> = {
  revision: false,
  date: true,
  author: true,
  commitNumber: false,
};

export interface AnnotationColumn {
  id: AnnotationColumnId;
  /** Width in characters (the longest value). */
  width: number;
}

export interface AnnotationLine {
  /** 0-based document line. */
  line: number;
  text: string;
  /** Values of {@link AnnotationModel.columns}, in that order (empty for a blank line). */
  cells: string[];
  /** Undefined for lines that are not part of any commit (left blank). */
  blame?: BlameInfo;
  bold: boolean;
  color?: string;
  backgroundColor?: string;
}

export interface AnnotationModel {
  lines: AnnotationLine[];
  /** Width of the annotation column in characters. */
  width: number;
  /** The visible columns. */
  columns: AnnotationColumn[];
}

export interface AnnotationModelOptions {
  lineCount: number;
  kind: AnnotationThemeKind;
  /** The file's revisions, newest first (file history). Drives Order colors and Commit number. */
  revisions?: string[];
  /**
   * FileAnnotation.getCurrentRevision: the annotated revision ("Annotate
   * Revision") whose lines get the last-commit color; revisions[0] otherwise.
   */
  currentRevision?: string;
  now?: Date;
  locale?: string;
  nameType?: ShortNameType;
  colorMode?: AnnotationColorMode;
  /** View ▸ Revision / Date / Author / Commit number. */
  columns?: Partial<Record<AnnotationColumnId, boolean>>;
  /** Options ▸ Show Commit Timestamp (GitFileAnnotation.getDate: PREFER_COMMIT_DATE). */
  preferCommitDate?: boolean;
}

/** GitFileAnnotation.getDate */
export function annotationTimestamp(blame: BlameInfo, preferCommitDate?: boolean): number {
  return preferCommitDate && blame.committerTimestamp ? blame.committerTimestamp : blame.authorTimestamp;
}

/** AnnotateToggleAction.computeLineNumbers: oldest revision is 1; none for fewer than two revisions. */
export function computeCommitNumbers(revisions: string[]): Map<string, number> | undefined {
  if (revisions.length < 2) return undefined;
  return new Map(revisions.map((hash, index) => [hash, revisions.length - index]));
}

/**
 * The visible columns, each padded to its longest value so the code after
 * the annotation stays aligned. The new UI paints the last commit's lines in
 * ANNOTATIONS_LAST_COMMIT_COLOR with the regular font weight.
 */
export function buildAnnotationModel(blames: BlameInfo[], options: AnnotationModelOptions): AnnotationModel {
  const byLine = new Map<number, BlameInfo>();
  for (const blame of blames) {
    if (!blame.isUncommitted) byLine.set(blame.lineNumber - 1, blame);
  }
  if (byLine.size === 0) return { lines: [], width: 0, columns: [] };

  const revisions = options.revisions ?? [];
  const commitNumbers = computeCommitNumbers(revisions);
  const visible = { ...DEFAULT_VISIBLE_COLUMNS, ...options.columns };
  const columnIds = ANNOTATION_COLUMNS.filter((id) => visible[id] && (id !== "commitNumber" || commitNumbers));
  const numberWidth = String(revisions.length).length;
  const value = (id: AnnotationColumnId, blame: BlameInfo): string => {
    switch (id) {
      case "revision": return blame.hash.substring(0, 8);
      case "date": return formatPrettyDate(annotationTimestamp(blame, options.preferCommitDate), options.now, options.locale);
      case "author": return shortenName(exactAuthor(blame), options.nameType);
      case "commitNumber": {
        const number = commitNumbers?.get(blame.hash);
        return number === undefined ? "" : String(number).padStart(numberWidth);
      }
    }
  };
  const cellsByLine = new Map<number, string[]>();
  const widths = columnIds.map(() => 0);
  for (const [line, blame] of byLine) {
    const cells = columnIds.map((id) => value(id, blame));
    cells.forEach((cell, index) => (widths[index] = Math.max(widths[index], cell.length)));
    cellsByLine.set(line, cells);
  }
  const columns = columnIds.map((id, index) => ({ id, width: widths[index] }));
  const width = widths.reduce((sum, columnWidth) => sum + columnWidth + 1, 0);

  const lastCommit = options.currentRevision ?? revisions[0];
  const palette = annotationPalette(options.kind);
  let background: Map<string, string> | undefined;
  if (options.colorMode === "author") {
    background = computeAuthorColors(new Map([...byLine.values()].map((line) => [line.hash, line.authorName])), palette);
  } else if (options.colorMode !== "none") {
    background = computeOrderColors(revisions, palette);
  }
  const foreground = ANNOTATION_FOREGROUND[options.kind];

  const lines: AnnotationLine[] = [];
  for (let line = 0; line < options.lineCount; line++) {
    const blame = byLine.get(line);
    if (!blame) {
      lines.push({ line, text: NBSP.repeat(width), cells: [], bold: false });
      continue;
    }
    const isLastCommit = blame.hash === lastCommit;
    const cells = cellsByLine.get(line)!;
    const text = cells.map((cell, index) => `${cell.padEnd(widths[index])} `).join("").replace(/ /g, NBSP);
    lines.push({
      line,
      text,
      cells,
      blame,
      bold: false,
      color: isLastCommit ? foreground.lastCommit : foreground.normal,
      backgroundColor: background?.get(blame.hash),
    });
  }
  return { lines, width, columns };
}

/** A text edit as {@link vscode.TextDocumentContentChangeEvent} reports it (0-based). */
export interface AnnotationEdit {
  startLine: number;
  startCharacter: number;
  endLine: number;
  endCharacter: number;
  text: string;
}

/**
 * UpToDateLineNumberProvider while the document is edited: annotations keep
 * following their lines, and edited or inserted lines are blank (not
 * committed) until the next blame, so the code next to the column does not
 * jump while typing. Edits are applied in the given order.
 */
export function shiftAnnotations(blames: BlameInfo[], edits: AnnotationEdit[]): BlameInfo[] {
  let current = blames;
  for (const edit of edits) {
    const inserted = edit.text.split("\n").length - 1;
    const delta = inserted - (edit.endLine - edit.startLine);
    const wholeLines = edit.startCharacter === 0 && edit.endCharacter === 0 && (edit.text === "" || edit.text.endsWith("\n"));
    const splitsAfter = !wholeLines && edit.startLine === edit.endLine && edit.startCharacter === edit.endCharacter &&
      edit.text.startsWith("\n");
    // First old line that survives unchanged after the edit, and the edited line (if any).
    const firstKept = wholeLines ? edit.endLine : edit.endLine + 1;
    const changedLine = wholeLines || splitsAfter ? -1 : edit.startLine;
    const next: BlameInfo[] = [];
    for (const blame of current) {
      const line = blame.lineNumber - 1;
      if (line < edit.startLine || (splitsAfter && line === edit.startLine)) next.push(blame);
      else if (line >= firstKept) next.push({ ...blame, lineNumber: blame.lineNumber + delta });
      else if (line === changedLine) next.push({ ...blame, isUncommitted: true });
    }
    current = next;
  }
  return current;
}

function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!<>|~]/g, "\\$&");
}

/**
 * GitFileAnnotation.getHtmlToolTip + AnnotationTooltipBuilder:
 * "commit <hash>", "Author: …", "Date: …", "Path: …" when renamed, then the
 * full commit message (subject followed by "..." while it is not loaded).
 */
export function buildTooltipMarkdown(
  blame: BlameInfo,
  options: {
    commitLink: string;
    annotatedPath?: string;
    message?: string;
    locale?: string;
    preferCommitDate?: boolean;
  },
): string {
  const lines = [
    `commit [${blame.hash}](${options.commitLink})`,
    `Author: ${escapeMarkdown(exactAuthor(blame))}`,
    `Date: ${escapeMarkdown(formatDateTime(annotationTimestamp(blame, options.preferCommitDate), options.locale))}`,
  ];
  if (blame.filename && options.annotatedPath && blame.filename !== options.annotatedPath) {
    lines.push(`Path: ${escapeMarkdown(blame.filename)}`);
  }
  const message = (options.message ?? `${blame.summary}\n...`).replace(/\s+$/, "");
  const body = message.split(/\r?\n/).map((line) => escapeMarkdown(line)).join("  \n");
  return `${lines.join("  \n")}\n\n${body}`;
}
