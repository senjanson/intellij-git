import * as vscode from "vscode";
import * as path from "path";
import {
  bomBytesOf, bomEncoding, decodeLossless, encodingLabel, hasMixedLineSeparators, LosslessContentError, nodeCodec,
  type DecodedContent, type TextCodec,
} from "../git/contentFidelity";

/**
 * Text of a file's versions as VS Code has the file (IntelliJ: the file's charset, LoadTextUtil):
 * the working file, its index and HEAD versions are decoded with the encoding of the file — so the
 * lines the extension works on are the lines the editor and its change markers show — and written
 * back with it (contentFidelity checks that nothing else changes).
 */

/** workspace.decode / workspace.encode (VS Code 1.100+; the extension's engine allows older VS Code). */
interface EncodingApi {
  decode?: (content: Uint8Array, options: { encoding: string } | { uri: vscode.Uri }) => Thenable<string>;
  encode?: (content: string, options: { encoding: string } | { uri: vscode.Uri }) => Thenable<Uint8Array>;
}
const encodingApi = () => vscode.workspace as unknown as EncodingApi;

/** The file's open document, if any. */
export function openDocumentOf(uri: vscode.Uri): vscode.TextDocument | undefined {
  return (vscode.workspace.textDocuments ?? []).find((document) => document.uri.scheme === "file" && document.uri.fsPath === uri.fsPath);
}

/**
 * The encoding VS Code reads the file with: its open document's (TextDocument.encoding, VS Code
 * 1.100+); else files.encoding for it — with files.autoGuessEncoding the document VS Code opens for
 * it says what it guessed. Undefined when nothing says (UTF-8).
 */
export async function fileEncoding(uri: vscode.Uri, document = openDocumentOf(uri)): Promise<string | undefined> {
  const opened = (document as { encoding?: unknown } | undefined)?.encoding;
  if (typeof opened === "string" && opened) return opened;
  const files = vscode.workspace.getConfiguration?.("files", uri);
  const configured = files?.get<string>("encoding") || undefined;
  if (typeof encodingApi().decode === "function" && files?.get<boolean>("autoGuessEncoding")) {
    try {
      const guessed = ((await vscode.workspace.openTextDocument(uri)) as { encoding?: unknown }).encoding;
      if (typeof guessed === "string" && guessed) return guessed;
    } catch {
      // No such file (a deleted one): what is configured.
    }
  }
  return configured;
}

const startsWith = (bytes: Uint8Array, prefix: Uint8Array) => prefix.every((byte, index) => bytes[index] === byte);

/** Node's names for the encodings it has itself (without workspace.decode / encode). */
const NODE_ENCODINGS: Record<string, "utf8" | "utf16le" | "utf16be" | "latin1"> = {
  utf8: "utf8", utf8bom: "utf8", utf16le: "utf16le", utf16be: "utf16be", iso88591: "latin1",
};

/**
 * The codec of `encoding` (VS Code's name), with or without its byte order mark: workspace.decode /
 * encode; without them (VS Code before 1.100) Node's UTF-8, UTF-16 and ISO 8859-1, and none other.
 */
export function codecOf(encoding: string, withBom: boolean): TextCodec {
  const api = encodingApi();
  const own = bomBytesOf(encoding === "utf8" ? "utf8bom" : encoding);
  const mark = withBom ? own : new Uint8Array(0);
  if (typeof api.decode === "function" && typeof api.encode === "function") {
    const decode = api.decode.bind(api);
    const encode = api.encode.bind(api);
    return {
      encoding,
      bomBytes: mark,
      async decode(bytes) {
        const text = await decode(bytes, { encoding });
        return withBom && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
      },
      async encode(text) {
        // VS Code writes UTF-16 and "UTF-8 with BOM" with their mark: the version decides.
        let bytes = Buffer.from(await encode(text, { encoding }));
        const marked = own.length > 0 && startsWith(bytes, own);
        if (marked && !withBom) bytes = bytes.subarray(own.length);
        else if (!marked && withBom) bytes = Buffer.concat([Buffer.from(mark), bytes]);
        return bytes;
      },
    };
  }
  const node = NODE_ENCODINGS[encoding];
  if (node) return nodeCodec(node, withBom);
  const unsupported = () => Promise.reject(new LosslessContentError(`${encodingLabel(encoding)} needs VS Code 1.100 or later`));
  return { encoding, bomBytes: mark, decode: unsupported, encode: unsupported };
}

/**
 * The codec of one version of the file (its working file, its index or HEAD blob): a byte order
 * mark at its start decides, and is kept; else the file's encoding (`encoding`), without a mark.
 */
export function versionCodec(bytes: Uint8Array, encoding: string | undefined): TextCodec {
  const bom = bomEncoding(bytes);
  if (bom) return codecOf(bom, true);
  return codecOf(!encoding || encoding === "utf8bom" ? "utf8" : encoding, false);
}

/** A version decoded with the file's encoding, checked to give its bytes back (decodeLossless). */
export function decodeVersion(bytes: Uint8Array, encoding: string | undefined, what: string): Promise<DecodedContent> {
  return decodeLossless(bytes, versionCodec(bytes, encoding), what);
}

/**
 * A version's text as the file is decoded: with `decoded` when encoding it gives the bytes back,
 * else only for showing, with the `problem` (nothing may be written from it).
 */
export async function versionText(bytes: Buffer, encoding: string | undefined, what: string): Promise<{ text: string; decoded?: DecodedContent; problem?: string }> {
  try {
    const decoded = await decodeVersion(bytes, encoding, what);
    return { text: decoded.text, decoded };
  } catch (error) {
    if (!(error instanceof LosslessContentError)) throw error;
    let text: string;
    try {
      text = await decodeForDisplay(bytes, encoding);
    } catch {
      text = bytes.toString("utf8");
    }
    return { text, problem: error.message };
  }
}

/**
 * A version's text for showing it (a diff side, the editor's change markers): decoded as the file
 * is. Throws for content VS Code takes as binary.
 */
export function decodeForDisplay(bytes: Uint8Array, encoding: string | undefined): Promise<string> {
  return versionCodec(bytes, encoding).decode(bytes);
}

/**
 * The bytes of a version are binary content, not text (DiffContentFactoryImpl.isBinaryContent →
 * guessCharsetFromContent, CharsetToolkit): a byte order mark (UTF-8, UTF-16 — the encodings VS
 * Code reads by their mark) says the content is text in that encoding, and so does a UTF-16
 * encoding set for the file
 * (files.encoding, its document's); otherwise Git's buffer_is_binary — a NUL among the first 8000
 * bytes. UTF-16 text has NUL bytes in every ASCII character: they do not make it binary.
 */
export function isBinaryContent(bytes: Uint8Array, encoding: string | undefined): boolean {
  if (bomEncoding(bytes)) return false;
  if (encoding === "utf16le" || encoding === "utf16be") return false;
  return Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 8000)).includes(0);
}

/** The codec cannot work here (VS Code before 1.100 has no other encodings than Node's): nothing can be checked. */
const unavailable = (error: unknown) => error instanceof LosslessContentError && /needs VS Code/.test(error.message);

/**
 * A document the extension edits and then saves because it was not modified: saving writes all of
 * its text again, in its encoding and with one line separator. Refused (LosslessContentError) when
 * that would change bytes of the file the edit does not touch — lines separated both ways (the
 * document has one separator), the file read with an encoding that does not give its bytes back,
 * a document that has not followed its file yet. Without workspace.encode only the separators can
 * be checked (VS Code saves in the document's encoding).
 */
export async function assertSavingKeepsBytes(document: vscode.TextDocument, what: string): Promise<void> {
  let bytes: Uint8Array;
  try {
    bytes = await vscode.workspace.fs.readFile(document.uri);
  } catch {
    // No file (deleted): saving creates it, nothing of it can change.
    return;
  }
  const name = path.basename(document.uri.fsPath);
  const codec = versionCodec(bytes, await fileEncoding(document.uri, document));
  let again: Uint8Array | undefined;
  try {
    again = await codec.encode(document.getText());
  } catch (error) {
    if (unavailable(error)) {
      if (!hasMixedLineSeparators(Buffer.from(bytes).toString("latin1"))) return;
    }
    again = undefined;
  }
  if (again && Buffer.from(again).equals(Buffer.from(bytes))) return;
  let text: string | undefined;
  try {
    text = await codec.decode(bytes);
  } catch {
    text = Buffer.from(bytes).toString("latin1");
  }
  const reason = hasMixedLineSeparators(text)
    ? "its lines are separated in more than one way, and saving it would make them all the same"
    : `saving it in ${encodingLabel(codec.encoding)} would not give back the bytes it has (reopen it with its encoding)`;
  throw new LosslessContentError(`${what}: ${name} was not changed, because ${reason}`);
}

/**
 * The file as it is on disk can be written back from its text (a window that replaces the whole
 * text of its document and saves it): decoding it with the file's encoding gives its bytes back,
 * and its lines are separated one way. Without workspace.decode only the separators are checked.
 */
export async function assertFileRoundTrips(uri: vscode.Uri, document: vscode.TextDocument | undefined, what: string): Promise<void> {
  let bytes: Uint8Array;
  try {
    bytes = await vscode.workspace.fs.readFile(uri);
  } catch {
    return;
  }
  const codec = versionCodec(bytes, await fileEncoding(uri, document));
  let text: string;
  try {
    text = (await decodeLossless(bytes, codec, path.basename(uri.fsPath))).text;
  } catch (error) {
    if (!(error instanceof LosslessContentError)) throw error;
    if (!/needs VS Code/.test(error.message)) throw new LosslessContentError(`${what}: ${error.message}`);
    text = Buffer.from(bytes).toString("latin1");
  }
  if (hasMixedLineSeparators(text)) {
    throw new LosslessContentError(`${what}: ${path.basename(uri.fsPath)} separates its lines in more than one way, and saving it would make them all the same`);
  }
}
