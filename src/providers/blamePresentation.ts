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

export interface AnnotationLine {
  /** 0-based document line. */
  line: number;
  text: string;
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
}

export interface AnnotationModelOptions {
  lineCount: number;
  kind: AnnotationThemeKind;
  /** The file's revisions, newest first (file history). Drives Order colors and the "last commit" bold. */
  revisions?: string[];
  now?: Date;
  locale?: string;
  nameType?: ShortNameType;
  colorMode?: AnnotationColorMode;
}

/**
 * The Date and Author columns IntelliJ shows by default (Revision is hidden),
 * padded to fixed widths so the code after the annotation stays aligned.
 */
export function buildAnnotationModel(blames: BlameInfo[], options: AnnotationModelOptions): AnnotationModel {
  const byLine = new Map<number, BlameInfo>();
  for (const blame of blames) {
    if (!blame.isUncommitted) byLine.set(blame.lineNumber - 1, blame);
  }
  if (byLine.size === 0) return { lines: [], width: 0 };

  const dates = new Map<number, string>();
  const names = new Map<number, string>();
  let dateWidth = 0;
  let nameWidth = 0;
  for (const [line, blame] of byLine) {
    const date = formatPrettyDate(blame.authorTimestamp, options.now, options.locale);
    const name = shortenName(exactAuthor(blame), options.nameType);
    dates.set(line, date);
    names.set(line, name);
    dateWidth = Math.max(dateWidth, date.length);
    nameWidth = Math.max(nameWidth, name.length);
  }
  const width = dateWidth + 1 + nameWidth + 1;

  const revisions = options.revisions ?? [];
  const lastCommit = revisions[0];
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
      lines.push({ line, text: NBSP.repeat(width), bold: false });
      continue;
    }
    const isLastCommit = blame.hash === lastCommit;
    const text = `${dates.get(line)!.padEnd(dateWidth)} ${names.get(line)!.padEnd(nameWidth)} `
      .replace(/ /g, NBSP);
    lines.push({
      line,
      text,
      blame,
      bold: isLastCommit,
      color: isLastCommit ? foreground.lastCommit : foreground.normal,
      backgroundColor: background?.get(blame.hash),
    });
  }
  return { lines, width };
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
  },
): string {
  const lines = [
    `commit [${blame.hash}](${options.commitLink})`,
    `Author: ${escapeMarkdown(exactAuthor(blame))}`,
    `Date: ${escapeMarkdown(formatDateTime(blame.authorTimestamp, options.locale))}`,
  ];
  if (blame.filename && options.annotatedPath && blame.filename !== options.annotatedPath) {
    lines.push(`Path: ${escapeMarkdown(blame.filename)}`);
  }
  const message = (options.message ?? `${blame.summary}\n...`).replace(/\s+$/, "");
  const body = message.split(/\r?\n/).map((line) => escapeMarkdown(line)).join("  \n");
  return `${lines.join("  \n")}\n\n${body}`;
}
