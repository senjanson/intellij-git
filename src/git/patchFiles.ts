import type { FileStatus } from "../types";

/**
 * A patch as bytes: a patch file, Git's output. Text (the clipboard) is UTF-8. A patch keeps
 * the files' own bytes (Latin-1 text, CRLF lines, …), so it is never decoded as a whole: it is
 * handled as a "byte string" (latin1, one character per byte), where only the header lines
 * are parsed or rewritten and every other byte stays as it is.
 */
export type PatchContent = Buffer | string;

/** The bytes of a patch; text (the clipboard) is UTF-8. */
export function patchBytes(content: PatchContent): Buffer {
  return typeof content === "string" ? Buffer.from(content, "utf8") : content;
}

/** The patch as a byte string: one character (U+0000–U+00FF) per byte. */
export function byteString(content: PatchContent): string {
  return patchBytes(content).toString("latin1");
}

/** A byte string's bytes. */
export function fromByteString(text: string): Buffer {
  return Buffer.from(text, "latin1");
}

/** A path's bytes (byte string) as the path: Git paths are UTF-8. */
export function decodePath(bytes: string): string {
  return Buffer.from(bytes, "latin1").toString("utf8");
}

/** A path as a byte string of its UTF-8 bytes. */
export function encodePath(filePath: string): string {
  return Buffer.from(filePath, "utf8").toString("latin1");
}

const NAMED_ESCAPES: Record<number, string> = { 7: "a", 8: "b", 9: "t", 10: "n", 11: "v", 12: "f", 13: "r", 0x22: '"', 0x5c: "\\" };

/**
 * Git's quote_c_style (quote.c, cq_lookup): a name with a control character, `"`, `\` or DEL —
 * and, with core.quotePath (`quoteFully`), a byte ≥ 0x80 — is written in double quotes, with
 * \a \b \t \n \v \f \r \" \\ and octal \ooo for the other bytes; any other name as it is.
 * `quoteFully` needs a byte string; without it only ASCII characters are escaped, so a byte
 * string and text (non-ASCII characters left as they are) are quoted alike.
 */
export function quoteCStyle(value: string, quoteFully = false): string {
  const mustQuote = (code: number) => code < 0x20 || code === 0x22 || code === 0x5c || code === 0x7f || (quoteFully && code >= 0x80 && code <= 0xff);
  let needed = false;
  for (let index = 0; index < value.length && !needed; index++) needed = mustQuote(value.charCodeAt(index));
  if (!needed) return value;
  let out = '"';
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (!mustQuote(code)) out += value[index];
    else if (NAMED_ESCAPES[code]) out += `\\${NAMED_ESCAPES[code]}`;
    else out += `\\${code.toString(8).padStart(3, "0")}`;
  }
  return `${out}"`;
}

/** A path for a header of a patch kept as a byte string: its UTF-8 bytes, quoted as Git does (core.quotePath=false). */
export function quotePathBytes(filePath: string): string {
  return quoteCStyle(encodePath(filePath));
}

/**
 * A single-file Git patch (byte string) with its header naming `name` (Base path, a shelved
 * file) instead of the path Git wrote: quoted as Git quotes it, and a name with a space ended
 * by a tab on its "---" / "+++" lines (diff.c). Only the header lines change.
 */
export function renamePatchHeader(diff: string, name: string): string {
  const lines = diff.split("\n");
  const tab = name.includes(" ") ? "\t" : "";
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (line.startsWith("@@") || line.startsWith("GIT binary patch") || line.startsWith("Binary files ")) break;
    if (line.startsWith("diff --git ")) lines[index] = `diff --git ${quotePathBytes(`a/${name}`)} ${quotePathBytes(`b/${name}`)}`;
    else if (line.startsWith("--- ") && line !== "--- /dev/null") lines[index] = `--- ${quotePathBytes(`a/${name}`)}${tab}`;
    else if (line.startsWith("+++ ") && line !== "+++ /dev/null") lines[index] = `+++ ${quotePathBytes(`b/${name}`)}${tab}`;
  }
  return lines.join("\n");
}

/**
 * Git's unquote_c_style (quote.c): `text` (a byte string) has a quoted name at `start`; the
 * name's bytes and the index after its closing quote, or undefined when it is not one
 * (unknown escape, octal above \377, no closing quote).
 */
export function unquoteCStyle(text: string, start = 0): { value: string; end: number } | undefined {
  if (text[start] !== '"') return undefined;
  let value = "";
  for (let index = start + 1; index < text.length;) {
    const char = text[index++];
    if (char === '"') return { value, end: index };
    if (char !== "\\") {
      value += char;
      continue;
    }
    const escape = text[index++];
    const named = Object.entries(NAMED_ESCAPES).find(([, letter]) => letter === escape);
    if (named) {
      value += String.fromCharCode(Number(named[0]));
      continue;
    }
    // Octal: the first digit 0–3 (a higher one would overflow a byte), then two more.
    if (escape === undefined || escape < "0" || escape > "3") return undefined;
    const digits = escape + text.slice(index, index + 2);
    if (!/^[0-3][0-7][0-7]$/.test(digits)) return undefined;
    value += String.fromCharCode(parseInt(digits, 8));
    index += 2;
  }
  return undefined;
}

/** A whole-line name (rename from / copy to …): quoted or as it is. */
function lineName(rest: string): string | undefined {
  if (!rest.startsWith('"')) return rest;
  const quoted = unquoteCStyle(rest);
  return quoted ? quoted.value : undefined;
}

/**
 * The name of a "--- " / "+++ " line (git apply TERM_TAB): quoted, or up to a tab (Git ends a
 * name with a space by a tab; `diff -u` puts a date after it). Null for /dev/null.
 */
function sideName(rest: string): string | null | undefined {
  let name: string;
  if (rest.startsWith('"')) {
    const quoted = unquoteCStyle(rest);
    if (!quoted) return undefined;
    name = quoted.value;
  } else {
    const tab = rest.indexOf("\t");
    name = tab >= 0 ? rest.slice(0, tab) : rest.replace(/\s+$/, "");
  }
  return name === "/dev/null" ? null : name;
}

/** git apply's -p1: the name after its first directory (undefined without one). */
function withoutPrefix(name: string): string | undefined {
  const slash = name.indexOf("/");
  return slash >= 0 ? name.slice(slash + 1) : undefined;
}

/**
 * The two names of a "diff --git " line (apply.c git_header_name): either may be quoted; two
 * unquoted names with spaces are split where both sides name the same path (as Git does —
 * only a rename names different paths, and it has its own "rename from/to" lines).
 */
export function gitHeaderNames(rest: string): { a: string; b: string } | undefined {
  if (rest.startsWith('"')) {
    const first = unquoteCStyle(rest);
    if (!first) return undefined;
    let index = first.end;
    while (index < rest.length && /\s/.test(rest[index])) index++;
    if (index >= rest.length) return undefined;
    if (rest[index] === '"') {
      const second = unquoteCStyle(rest, index);
      return second ? { a: first.value, b: second.value } : undefined;
    }
    return { a: first.value, b: rest.slice(index) };
  }
  // The first name is unquoted: a quote starts the second one.
  const quote = rest.indexOf('"');
  if (quote > 0) {
    const second = unquoteCStyle(rest, quote);
    if (!second || !/\s/.test(rest[quote - 1])) return undefined;
    return { a: rest.slice(0, quote).replace(/\s+$/, ""), b: second.value };
  }
  for (let index = 0; index < rest.length; index++) {
    if (rest[index] !== " " && rest[index] !== "\t") continue;
    const a = rest.slice(0, index);
    const b = rest.slice(index + 1);
    const name = withoutPrefix(a);
    if (name !== undefined && name === withoutPrefix(b)) return { a, b };
  }
  // A rename: the names are on its "rename from/to" lines; this is only a guess.
  const guess = /^(a\/.*) (b\/.*)$/.exec(rest);
  return guess ? { a: guess[1], b: guess[2] } : undefined;
}

/** A header name without its "a/" / "b/" (Git's prefixes, PatchReader). */
function stripSide(name: string): string {
  return name.replace(/^[ab]\//, "");
}

/**
 * What a line of a unified diff is. A hunk's body is exactly as many lines as its header
 * "@@ -a,b +c,d @@" counts — b lines of the old side (" " and "-"), d of the new (" " and "+");
 * "\ No newline at end of file" is not counted, and an empty line is an empty context line
 * (git apply's parse_fragment, PatchReader's hunk reading). Everything outside the bodies is a
 * header line ("diff --git", "---", "+++", "index", binary data, text between files): a body
 * line such as "--- x" (the removed line "-- x") is never one.
 */
export type PatchLineKind = "header" | "hunk" | "context" | "removed" | "added" | "no-newline";

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

export function patchLineKinds(lines: readonly string[]): PatchLineKind[] {
  const kinds: PatchLineKind[] = [];
  let oldLeft = 0;
  let newLeft = 0;
  /** Within a hunk's body, or just after its last line (where its "\ No newline" marker goes). */
  let inBody = false;
  let afterBody = false;
  for (const line of lines) {
    if (inBody) {
      const first = line[0];
      let kind: PatchLineKind | undefined;
      if (first === "\\") kind = "no-newline";
      else if ((first === " " || line === "" || line === "\r") && oldLeft > 0 && newLeft > 0) {
        oldLeft--;
        newLeft--;
        kind = "context";
      } else if (first === "-" && oldLeft > 0) {
        oldLeft--;
        kind = "removed";
      } else if (first === "+" && newLeft > 0) {
        newLeft--;
        kind = "added";
      }
      if (kind) {
        kinds.push(kind);
        if (oldLeft === 0 && newLeft === 0) {
          inBody = false;
          afterBody = true;
        }
        continue;
      }
      // A line that does not fit the counts ends the (malformed) hunk.
      inBody = false;
    }
    if (afterBody && line[0] === "\\") {
      kinds.push("no-newline");
      afterBody = false;
      continue;
    }
    afterBody = false;
    const hunk = HUNK_HEADER.exec(line);
    if (hunk) {
      oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
      newLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      inBody = oldLeft > 0 || newLeft > 0;
      kinds.push("hunk");
      continue;
    }
    kinds.push("header");
  }
  return kinds;
}

/** The header lines of a file's section: the lines outside its hunks (line ends with CR kept). */
export function patchHeaderLines(section: string): string[] {
  const lines = section.split("\n");
  const kinds = patchLineKinds(lines);
  return lines.filter((_, index) => kinds[index] === "header");
}

/** One file of a unified diff (PatchReader's FilePatch): its path, status and own section. */
export interface PatchFile {
  /** Paths as text (decoded as UTF-8), relative to the patch's base. */
  path: string;
  oldPath?: string;
  status: FileStatus;
  /** The file's part of the patch, byte for byte. */
  section: Buffer;
}

/** The header lines of a section: up to its first hunk or binary data (a hunk's body starts after "@@"). */
function headerLines(section: string): string[] {
  const lines: string[] = [];
  for (const raw of section.split("\n")) {
    // A patch whose lines were all converted to CRLF: its header lines still name the paths.
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith("@@") || line.startsWith("GIT binary patch") || line.startsWith("Binary files ")) break;
    lines.push(line);
  }
  return lines;
}

function describe(section: string): Omit<PatchFile, "section"> | null {
  let header: { a: string; b: string } | undefined;
  let minus: string | null | undefined;
  let plus: string | null | undefined;
  let from: string | undefined;
  let to: string | undefined;
  let copy = false;
  let added = false;
  let deleted = false;
  for (const line of headerLines(section)) {
    if (line.startsWith("diff --git ")) header ??= gitHeaderNames(line.slice(11));
    else if (line.startsWith("--- ") && minus === undefined) minus = sideName(line.slice(4));
    else if (line.startsWith("+++ ") && plus === undefined) plus = sideName(line.slice(4));
    else if (line.startsWith("rename from ")) from = lineName(line.slice(12));
    else if (line.startsWith("rename to ")) to = lineName(line.slice(10));
    else if (line.startsWith("copy from ")) { from = lineName(line.slice(10)); copy = true; }
    else if (line.startsWith("copy to ")) { to = lineName(line.slice(8)); copy = true; }
    else if (line.startsWith("new file mode ")) added = true;
    else if (line.startsWith("deleted file mode ")) deleted = true;
  }
  const side = (name: string | null | undefined) => (name ? decodePath(stripSide(name)) : name);
  const before = from !== undefined ? decodePath(from) : minus !== undefined ? side(minus) : side(header?.a);
  const after = to !== undefined ? decodePath(to) : plus !== undefined ? side(plus) : side(header?.b);
  const filePath = after ?? before;
  if (!filePath) return null;
  // A patch that is not Git's names no "new/deleted file mode": one hunk from (or to) nothing
  // creates (deletes) the file — `diff -N` names the missing side with an epoch date, not
  // /dev/null (TextFilePatch.isNewFile / isDeletedFile: PatchHunk.isNewContent / isDeletedContent).
  if (!header) {
    const lines = section.split("\n");
    const kinds = patchLineKinds(lines);
    const hunks = lines.filter((_, index) => kinds[index] === "hunk");
    const only = hunks.length === 1 ? /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(hunks[0]) : null;
    if (only && only[1] === "0" && only[2] === "0") added = true;
    else if (only && only[3] === "0" && only[4] === "0") deleted = true;
  }
  if (added || minus === null) return { path: filePath, status: "added" };
  if (deleted || plus === null) return { path: before ?? filePath, status: "deleted" };
  if (before && after && before !== after) return { path: after, oldPath: before, status: copy ? "copied" : "renamed" };
  return { path: filePath, status: "modified" };
}

/**
 * PatchReader: the files of a patch. Git patches are split at "diff --git";
 * other unified diffs (IntelliJ's "Index:" patches, `diff -u`) at "--- ".
 * Text before the first file is dropped. The sections keep the patch's bytes
 * (CRLF lines and non-UTF-8 text included); a section that is the end of a
 * patch without a final newline gets one.
 */
export function readPatchFiles(content: PatchContent): PatchFile[] {
  const text = byteString(content);
  // A file starts at a header line — never at a line of a hunk's body ("--- x" / "+++ y" there
  // are the lines "-- x" / "++ y" of the file).
  const lines = text.split("\n");
  const kinds = patchLineKinds(lines);
  const git = lines.some((line, index) => kinds[index] === "header" && line.startsWith("diff --git "));
  const starts: number[] = [];
  for (let index = 0; index < lines.length; index++) {
    if (kinds[index] !== "header") continue;
    if (git ? lines[index].startsWith("diff --git ")
      : lines[index].startsWith("--- ") && kinds[index + 1] === "header" && lines[index + 1]?.startsWith("+++ ")) starts.push(index);
  }
  const sections = starts.map((start, index) => {
    const end = index + 1 < starts.length ? starts[index + 1] : lines.length;
    // Each section but the last ends with the newline before the next file.
    return lines.slice(start, end).join("\n") + (end < lines.length ? "\n" : "");
  });
  const files: PatchFile[] = [];
  for (const raw of sections) {
    let section = raw;
    // Every line, header included, ends with CRLF: the whole patch was converted (an editor,
    // a clipboard), which Git cannot apply. Its own line ends are restored; a git patch of a
    // CRLF file keeps LF header lines and is left as it is.
    if (/^[^\n]*\r\n/.test(section) && !/(^|[^\r])\n/.test(section)) section = section.replace(/\r\n/g, "\n");
    if (!section.endsWith("\n")) section += "\n";
    const file = describe(section);
    if (file) files.push({ ...file, section: fromByteString(section) });
  }
  return files;
}

/** Clipboard / file content that is a patch (ApplyPatchFromClipboardAction: "Clipboard content is not a patch"). */
export function isPatch(content: PatchContent): boolean {
  return readPatchFiles(content).some((file) => /^@@ |^Binary files |^GIT binary patch|^(new|deleted) file mode |^(rename|copy) from /m.test(file.section.toString("latin1")));
}

/** Text whose bytes are not UTF-8 is read as Latin-1, line by line. */
function lenientText(bytes: Buffer): string {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    return decoder.decode(bytes);
  } catch {
    const lines: string[] = [];
    let start = 0;
    for (let index = 0; index <= bytes.length; index++) {
      if (index < bytes.length && bytes[index] !== 0x0a) continue;
      const line = bytes.subarray(start, Math.min(index + 1, bytes.length));
      try {
        lines.push(decoder.decode(line));
      } catch {
        lines.push(line.toString("latin1"));
      }
      start = index + 1;
    }
    return lines.join("");
  }
}

/**
 * A patch as clipboard text. The clipboard holds text only: a patch of UTF-8 files is copied
 * exactly, but bytes that are not UTF-8 (a Latin-1 file) cannot be: their lines are copied as
 * Latin-1 text and come back as UTF-8 when pasted, so such a patch should be saved to a file.
 */
export function patchClipboardText(bytes: Buffer): string {
  return lenientText(bytes);
}

/**
 * The bytes of a patch file in the "Encoding" of Patch File Settings (PatchWriter's charset).
 * UTF-8, the default, writes the patch as Git produced it — the files' own bytes, so it applies
 * to them whatever their encoding. Another encoding re-encodes the text (lines that are not
 * UTF-8 are taken as Latin-1; a character ISO-8859-1 cannot write becomes "?", as Java's encoder).
 */
export function encodePatchFile(bytes: Buffer, encoding: string | undefined): Buffer {
  if (encoding === "UTF-16LE") return Buffer.from(lenientText(bytes), "utf16le");
  if (encoding === "ISO-8859-1") return Buffer.from(lenientText(bytes).replace(/[^\u0000-ÿ]/gu, "?"), "latin1");
  return bytes;
}

/** A patch's text for display (Show Diff, previews): UTF-8, as the other Git content is shown. */
export function displayText(bytes: Buffer | string): string {
  return typeof bytes === "string" ? Buffer.from(bytes, "latin1").toString("utf8") : bytes.toString("utf8");
}
