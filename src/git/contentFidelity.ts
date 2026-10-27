import * as crypto from "crypto";

/**
 * Content keeps its bytes (invariant I4). Whatever the extension writes into the index, a blob or
 * a file of the working tree is FaithfulBytes (a whole version) or a FaithfulPatch: bytes read as
 * they are, or text encoded back with the encoding it was decoded with and checked that every byte
 * the user did not select — its encoding, byte order mark, line terminators, the end of the file —
 * is the same as before. When that cannot be done the operation is refused (LosslessContentError).
 *
 * Both types are brands only this module makes (the writers take nothing else, so text cannot reach
 * them), and at run time a registry: a writer given anything else refuses (assertFaithful).
 */
declare const FAITHFUL: unique symbol;
export type FaithfulBytes = Buffer & { readonly [FAITHFUL]: "bytes" };
export type FaithfulPatch = Buffer & { readonly [FAITHFUL]: "patch" };

const blessed = new WeakSet<object>();

function bless<T extends FaithfulBytes | FaithfulPatch>(bytes: Uint8Array): T {
  // A copy: nothing else holds (and could change) the bytes that were checked.
  const copy = Buffer.from(bytes);
  blessed.add(copy);
  return copy as T;
}

/** Content the operation cannot handle without changing bytes that were not selected: nothing is written. */
export class LosslessContentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LosslessContentError";
  }
}

/** The writers' check: only bytes made by this module (verbatim, decoded and encoded back losslessly). */
export function assertFaithful(value: unknown, what: string): asserts value is FaithfulBytes | FaithfulPatch {
  if (typeof value !== "object" || value === null || !blessed.has(value)) {
    throw new LosslessContentError(`${what}: the content was not checked to keep its bytes (I4), so it is not written`);
  }
}

export function isFaithful(value: unknown): boolean {
  return typeof value === "object" && value !== null && blessed.has(value);
}

/** Bytes as Git or the file system gave them: nothing was decoded. */
export function verbatim(bytes: Uint8Array): FaithfulBytes {
  return bless<FaithfulBytes>(bytes);
}

/**
 * A patch made of bytes: Git's own output, a patch built on Git's bytes (one character per byte,
 * patchFiles.byteString) or a patch file the user gave. Never one built from decoded text.
 */
export function verbatimPatch(bytes: Uint8Array): FaithfulPatch {
  return bless<FaithfulPatch>(bytes);
}

/** A text encoding: VS Code's name for it, and the byte order mark the bytes start with (empty: none). */
export interface TextCodec {
  readonly encoding: string;
  readonly bomBytes: Uint8Array;
  /** The text of the bytes, without the byte order mark. */
  decode(bytes: Uint8Array): Promise<string>;
  /** The bytes of the text, starting with `bomBytes`. */
  encode(text: string): Promise<Uint8Array>;
}

/** Byte order marks, by the name VS Code gives the encoding that has one. */
export const BYTE_ORDER_MARKS: ReadonlyArray<[string, readonly number[]]> = [
  ["utf8bom", [0xef, 0xbb, 0xbf]],
  ["utf16le", [0xff, 0xfe]],
  ["utf16be", [0xfe, 0xff]],
];

/** The encoding a byte order mark at the start of the bytes names. */
export function bomEncoding(bytes: Uint8Array): string | undefined {
  return BYTE_ORDER_MARKS.find(([, mark]) => mark.every((byte, index) => bytes[index] === byte))?.[0];
}

export function bomBytesOf(encoding: string): Uint8Array {
  return Uint8Array.from(BYTE_ORDER_MARKS.find(([name]) => name === encoding)?.[1] ?? []);
}

/** An encoding as VS Code's status bar names it. */
export function encodingLabel(encoding: string): string {
  return ({
    utf8: "UTF-8", utf8bom: "UTF-8 with BOM", utf16le: "UTF-16 LE", utf16be: "UTF-16 BE",
    iso88591: "Western (ISO 8859-1)", windows1252: "Western (Windows 1252)", gbk: "Simplified Chinese (GBK)",
    gb18030: "Simplified Chinese (GB 18030)", latin1: "ISO 8859-1",
  } as Record<string, string>)[encoding] ?? encoding;
}

const startsWith = (bytes: Uint8Array, prefix: Uint8Array) => prefix.every((byte, index) => bytes[index] === byte);

/**
 * The encodings Node itself has (VS Code before 1.100 has no workspace.decode / encode): UTF-8 and
 * UTF-16 with or without their byte order mark, and Latin-1 (one byte per character: any bytes).
 * A character the encoding has no bytes for becomes "?", as VS Code (iconv-lite) writes it.
 */
export function nodeCodec(encoding: "utf8" | "utf8bom" | "utf16le" | "utf16be" | "latin1", withBom = encoding === "utf8bom"): TextCodec {
  const mark = withBom ? bomBytesOf(encoding === "utf8" ? "utf8bom" : encoding) : new Uint8Array(0);
  const family = encoding === "utf8bom" ? "utf8" : encoding;
  return {
    encoding: withBom && family === "utf8" ? "utf8bom" : family,
    bomBytes: mark,
    async decode(bytes) {
      const body = mark.length > 0 && startsWith(bytes, mark) ? bytes.subarray(mark.length) : bytes;
      if (family === "latin1") return Buffer.from(body).toString("latin1");
      return new TextDecoder(family === "utf8" ? "utf-8" : family === "utf16le" ? "utf-16le" : "utf-16be", { ignoreBOM: true }).decode(body);
    },
    async encode(text) {
      let body: Buffer;
      if (family === "latin1") body = Buffer.from(text.replace(/[^\u0000-ÿ]/gu, "?"), "latin1");
      else if (family === "utf8") body = Buffer.from(text, "utf8");
      else {
        body = Buffer.from(text, "utf16le");
        if (family === "utf16be") body.swap16();
      }
      return Buffer.concat([Buffer.from(mark), body]);
    },
  };
}

/** A version of a file decoded with a codec that gives its bytes back: encode(text) equals `bytes`. */
export interface DecodedContent {
  readonly bytes: Buffer;
  readonly text: string;
  readonly codec: TextCodec;
}

/**
 * The text of a version, checked that encoding it again gives back exactly its bytes (an invalid
 * byte decoded to a replacement character, a decoder that drops or changes bytes: refused).
 */
export async function decodeLossless(bytes: Uint8Array, codec: TextCodec, what: string): Promise<DecodedContent> {
  const label = encodingLabel(codec.encoding);
  let text: string;
  try {
    text = await codec.decode(bytes);
  } catch (error) {
    if (error instanceof LosslessContentError) throw new LosslessContentError(`${what}: ${error.message}`);
    throw new LosslessContentError(`${what} cannot be read as ${label} text`);
  }
  let again: Uint8Array | undefined;
  try {
    again = await codec.encode(text);
  } catch {
    again = undefined;
  }
  if (!again || !Buffer.from(again).equals(Buffer.from(bytes))) {
    throw new LosslessContentError(`${what} is not valid ${label} text (decoding and encoding it again would change its bytes)`);
  }
  return { bytes: Buffer.from(bytes), text, codec };
}

/** A whole text in the codec, checked that every character has its bytes there (decoding gives the text back). */
export async function encodeLossless(text: string, codec: TextCodec, what: string): Promise<FaithfulBytes> {
  const bytes = await encodeChecked(text, codec, what);
  return bless<FaithfulBytes>(bytes);
}

async function encodeChecked(text: string, codec: TextCodec, what: string): Promise<Buffer> {
  const label = encodingLabel(codec.encoding);
  let bytes: Buffer;
  try {
    bytes = Buffer.from(await codec.encode(text));
  } catch {
    throw new LosslessContentError(`${what} cannot be written in ${label}`);
  }
  let back: string | undefined;
  try {
    back = await codec.decode(bytes);
  } catch {
    back = undefined;
  }
  if (back !== text) throw new LosslessContentError(`${what} has characters that ${label} cannot hold`);
  return bytes;
}

/**
 * Bytes encoded from `text` by a writer with its own encoding logic (the HEAD | Staged | Local
 * window, encodeVersion), checked like encodeLossless: decoding them (the same way) gives the text.
 */
export async function checkedEncoding(text: string, bytes: Uint8Array, decode: (bytes: Uint8Array) => Promise<string>, what: string): Promise<FaithfulBytes> {
  let back: string | undefined;
  try {
    back = await decode(bytes);
  } catch {
    back = undefined;
  }
  if (back !== text) throw new LosslessContentError(`${what} has characters that its encoding cannot hold`);
  return bless<FaithfulBytes>(bytes);
}

/**
 * The merge window's result (IterativeMergeSession.encodeMergeResult) in Node's UTF-8 or latin1 (the
 * byte-for-byte reading of content that is not UTF-8), after a byte order mark: checked that decoding
 * the bytes gives the text back (a character latin1 has no byte for is refused, not written as "?").
 */
export function encodeTextSync(text: string, encoding: "utf8" | "latin1", bomBytes: Uint8Array, what: string): FaithfulBytes {
  const body = Buffer.from(text, encoding);
  if (body.toString(encoding) !== text) throw new LosslessContentError(`${what} has characters that cannot be saved in the file's original encoding`);
  return bless<FaithfulBytes>(Buffer.concat([Buffer.from(bomBytes), body]));
}

/** Lines [vcsLine1, vcsLine2) of a version became lines [line1, line2) of another one (LineStatusRange). */
export interface LineEdit {
  readonly vcsLine1: number;
  readonly vcsLine2: number;
  readonly line1: number;
  readonly line2: number;
}

/** A line of bytes: [start, end) with its terminator, and where its text ends (before the terminator). */
interface ByteLine {
  start: number;
  contentEnd: number;
  end: number;
}

/** The line feed and carriage return of the codec (without the byte order mark). */
async function lineBreakBytes(codec: TextCodec): Promise<{ lf: Buffer; cr: Buffer }> {
  const strip = (bytes: Uint8Array) => Buffer.from(startsWith(bytes, codec.bomBytes) ? bytes.subarray(codec.bomBytes.length) : bytes);
  return { lf: strip(await codec.encode("\n")), cr: strip(await codec.encode("\r")) };
}

/**
 * The lines of the bytes as the text's lines ("\n" ends a line, "\r\n" too): split after each line
 * feed at a character boundary of the encoding (its unit is the line feed's size: two bytes in
 * UTF-16). The last line is the bytes after the last line feed (empty after a final one).
 */
function byteLines(bytes: Buffer, from: number, lf: Buffer, cr: Buffer): ByteLine[] {
  const lines: ByteLine[] = [];
  const unit = lf.length;
  let start = from;
  for (let at = from; at + unit <= bytes.length; at += unit) {
    if (!bytes.subarray(at, at + unit).equals(lf)) continue;
    const before = at - cr.length;
    const contentEnd = before >= start && bytes.subarray(before, at).equals(cr) ? before : at;
    lines.push({ start, contentEnd, end: at + unit });
    start = at + unit;
  }
  lines.push({ start, contentEnd: bytes.length, end: bytes.length });
  return lines;
}

const lineCount = (text: string) => text.split("\n").length;

/**
 * The bytes of `resultText`, a version made from `base` by replacing some of its lines (`edits`, by
 * lines of the base and of `from`, the version they came from), in the base's encoding. Checked:
 *  - every character of the result has its bytes in that encoding (decoding them gives the text);
 *  - the base's byte order mark is kept;
 *  - every line of the base outside the edits keeps its bytes, its terminator included (only the
 *    line just before an edit that ends the text may gain or lose its terminator: the end of the
 *    file moves with the edit);
 *  - with `from` given (a version read from bytes), the lines the edits put in are its lines' bytes.
 * Otherwise LosslessContentError, and nothing is to be written.
 */
export async function encodeEditedLines(
  base: DecodedContent,
  resultText: string,
  edits: readonly LineEdit[],
  what: string,
  from?: DecodedContent,
): Promise<FaithfulBytes> {
  const changed = (detail: string) => new LosslessContentError(`${what}: ${detail}`);
  const bytes = await encodeChecked(resultText, base.codec, what);
  const mark = Buffer.from(base.codec.bomBytes);
  if (!startsWith(base.bytes, mark) || !startsWith(bytes, mark)) throw changed("its byte order mark would change");
  const { lf, cr } = await lineBreakBytes(base.codec);
  if (lf.length === 0) throw changed(`${encodingLabel(base.codec.encoding)} has no line feed`);
  const baseLines = byteLines(base.bytes, mark.length, lf, cr);
  const resultLines = byteLines(bytes, mark.length, lf, cr);
  if (baseLines.length !== lineCount(base.text) || resultLines.length !== lineCount(resultText)) {
    throw changed("its lines cannot be found in its bytes");
  }
  const sorted = [...edits].sort((a, b) => a.vcsLine1 - b.vcsLine1 || a.vcsLine2 - b.vcsLine2);
  for (let index = 1; index < sorted.length; index++) {
    if (sorted[index].vcsLine1 < sorted[index - 1].vcsLine2) throw changed("its changes overlap");
  }
  const delta = (edit: LineEdit) => (edit.line2 - edit.line1) - (edit.vcsLine2 - edit.vcsLine1);
  if (resultLines.length !== baseLines.length + sorted.reduce((sum, edit) => sum + delta(edit), 0)) {
    throw changed("lines that were not selected would be added or removed");
  }
  const segment = (data: Buffer, line: ByteLine, withTerminator: boolean) => data.subarray(line.start, withTerminator ? line.end : line.contentEnd);
  // The line just before an edit that reaches the end of the text: the end of the file moves with the edit.
  const relaxed = new Set(sorted.filter((edit) => edit.vcsLine2 >= baseLines.length).map((edit) => edit.vcsLine1 - 1));
  let next = 0;
  let shift = 0;
  for (let line = 0; line < baseLines.length; line++) {
    while (next < sorted.length && sorted[next].vcsLine2 <= line && !(sorted[next].vcsLine1 === sorted[next].vcsLine2 && sorted[next].vcsLine1 > line)) {
      shift += delta(sorted[next]);
      next++;
    }
    if (next < sorted.length && sorted[next].vcsLine1 <= line && line < sorted[next].vcsLine2) continue;
    const target = resultLines[line + shift];
    const whole = !relaxed.has(line);
    if (!target || !segment(base.bytes, baseLines[line], whole).equals(segment(bytes, target, whole))) {
      throw changed(`line ${line + 1}, which was not selected, would change`);
    }
  }
  if (from) {
    if (!startsWith(from.bytes, Buffer.from(from.codec.bomBytes))) throw changed("its lines cannot be found in its bytes");
    const fromLines = byteLines(from.bytes, from.codec.bomBytes.length, lf, cr);
    if (fromLines.length !== lineCount(from.text)) throw changed("its lines cannot be found in its bytes");
    let before = 0;
    for (const edit of sorted) {
      for (let offset = 0; offset < edit.line2 - edit.line1; offset++) {
        const source = fromLines[edit.line1 + offset];
        const target = resultLines[edit.vcsLine1 + before + offset];
        if (!source || !target || !segment(from.bytes, source, false).equals(segment(bytes, target, false))) {
          throw changed(`a selected line would not keep the bytes it has (line ${edit.line1 + offset + 1})`);
        }
      }
      before += delta(edit);
    }
  }
  return bless<FaithfulBytes>(bytes);
}

/** A carriage return not followed by a line feed: VS Code ends a line there, Git and this extension do not. */
export function hasLoneCarriageReturn(text: string): boolean {
  return /\r(?!\n)/.test(text);
}

/** Lines ended both by "\r\n" and by "\n" alone (or a lone "\r"): one separator for the whole text would change bytes. */
export function hasMixedLineSeparators(text: string): boolean {
  if (hasLoneCarriageReturn(text)) return true;
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/\n/g) ?? []).length;
  return crlf > 0 && crlf < lf;
}

/**
 * The Git blob id of these bytes (`git hash-object --no-filters`): SHA-1, or SHA-256 in a
 * repository of that object format.
 */
export function gitBlobId(bytes: Uint8Array, format: "sha1" | "sha256" = "sha1"): string {
  return crypto.createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}
