import * as fs from "node:fs";
import { vi } from "vitest";

/**
 * D22-B: a VS Code for the content-fidelity tests — documents with an encoding, workspace.decode /
 * encode as VS Code has them (a byte order mark decides; UTF-8 with BOM, UTF-16 are written with
 * their mark; a character the encoding has no bytes for is written as "?", as iconv-lite does;
 * binary content cannot be decoded), files.encoding, applyEdit, the active diff editor.
 */

const GBK = new TextDecoder("gbk");
const W1252 = new TextDecoder("windows-1252");
let gbkTable: Map<string, Buffer> | undefined;
let w1252Table: Map<string, number> | undefined;

function gbkBytes(): Map<string, Buffer> {
  if (gbkTable) return gbkTable;
  gbkTable = new Map();
  for (let lead = 0x81; lead <= 0xfe; lead++) {
    for (let trail = 0x40; trail <= 0xfe; trail++) {
      if (trail === 0x7f) continue;
      const char = GBK.decode(Uint8Array.from([lead, trail]));
      if (char.length >= 1 && char !== "�" && !gbkTable.has(char)) gbkTable.set(char, Buffer.from([lead, trail]));
    }
  }
  return gbkTable;
}

function w1252Bytes(): Map<string, number> {
  if (w1252Table) return w1252Table;
  w1252Table = new Map();
  for (let byte = 0x80; byte <= 0xff; byte++) {
    const char = W1252.decode(Uint8Array.from([byte]));
    if (char !== "�" && !w1252Table.has(char)) w1252Table.set(char, byte);
  }
  return w1252Table;
}

const BOM: Record<string, number[]> = { utf8bom: [0xef, 0xbb, 0xbf], utf16le: [0xff, 0xfe], utf16be: [0xfe, 0xff] };

/** The bytes VS Code writes for `text` in `encoding` (iconv-lite: "?" for a character it has no bytes for). */
export function encodeAs(text: string, encoding: string): Buffer {
  const chars = [...text];
  switch (encoding) {
    case "utf8": return Buffer.from(text, "utf8");
    case "utf8bom": return Buffer.concat([Buffer.from(BOM.utf8bom), Buffer.from(text, "utf8")]);
    case "utf16le": return Buffer.concat([Buffer.from(BOM.utf16le), Buffer.from(text, "utf16le")]);
    case "utf16be": return Buffer.concat([Buffer.from(BOM.utf16be), Buffer.from(text, "utf16le").swap16()]);
    case "iso88591": return Buffer.from(chars.map((char) => (char.codePointAt(0)! <= 0xff ? char : "?")).join(""), "latin1");
    case "windows1252": return Buffer.from(chars.map((char) => (char.codePointAt(0)! < 0x80 ? char.charCodeAt(0) : w1252Bytes().get(char) ?? 0x3f)));
    case "gbk": return Buffer.concat(chars.map((char) => (char.codePointAt(0)! < 0x80 ? Buffer.from(char) : gbkBytes().get(char) ?? Buffer.from("?"))));
  }
  throw new Error(`unknown encoding ${encoding}`);
}

/** The text VS Code reads from the bytes in `encoding` (its mark removed). */
export function decodeAs(bytes: Uint8Array, encoding: string): string {
  const buffer = Buffer.from(bytes);
  const strip = (mark: number[]) => (mark.every((byte, index) => buffer[index] === byte) ? buffer.subarray(mark.length) : buffer);
  switch (encoding) {
    case "utf8": case "utf8bom": return new TextDecoder("utf-8", { ignoreBOM: true }).decode(strip(BOM.utf8bom));
    case "utf16le": return new TextDecoder("utf-16le", { ignoreBOM: true }).decode(strip(BOM.utf16le));
    case "utf16be": return new TextDecoder("utf-16be", { ignoreBOM: true }).decode(strip(BOM.utf16be));
    case "iso88591": return buffer.toString("latin1");
    case "windows1252": return W1252.decode(buffer);
    case "gbk": return GBK.decode(buffer);
  }
  throw new Error(`unknown encoding ${encoding}`);
}

function bomOf(bytes: Uint8Array): string | undefined {
  return Object.entries(BOM).find(([, mark]) => mark.every((byte, index) => bytes[index] === byte))?.[0];
}

export const state = {
  /** files.encoding */
  configuredEncoding: "utf8",
  documents: [] as FakeDocument[],
  errors: [] as string[],
  warnings: [] as string[],
  infos: [] as string[],
  activeTab: undefined as unknown,
  activeEditor: undefined as unknown,
  tabs: [] as unknown[],
  /** VS Code before 1.100: no workspace.decode / encode, no TextDocument.encoding. */
  noEncodingApi: false,
};

export interface FakeDocument {
  uri: any;
  text: string;
  dirty: boolean;
  encoding: string;
  eol: number;
  getText(): string;
  readonly isDirty: boolean;
  readonly lineCount: number;
  lineAt(line: number): { text: string };
  positionAt(offset: number): number;
  offsetAt(position: { line: number; character: number }): number;
  save(): Promise<boolean>;
  version: number;
}

const uri = (parts: { scheme: string; path: string; query?: string; fsPath?: string }) => ({
  ...parts,
  query: parts.query ?? "",
  fsPath: parts.fsPath ?? parts.path,
  toString: () => `${parts.scheme}:${parts.path}${parts.query ? `?${parts.query}` : ""}`,
});
export const fileUri = (fsPath: string) => uri({ scheme: "file", path: fsPath, fsPath });

/**
 * A document of the file as VS Code opens it: the file decoded with `encoding` (its mark decides),
 * line separators made one (VS Code's text model normalizes them).
 */
export function openDocument(fsPath: string, encoding: string, options: { text?: string; dirty?: boolean } = {}): FakeDocument {
  let loaded: Buffer = fs.readFileSync(fsPath);
  const used = bomOf(loaded) ?? encoding;
  const load = (bytes: Buffer) => {
    const decoded = decodeAs(bytes, used);
    const crlf = /\r\n/.test(decoded);
    return { text: decoded.replace(/\r\n|\r|\n/g, crlf ? "\r\n" : "\n"), eol: crlf ? 2 : 1 };
  };
  const first = load(loaded);
  const document: FakeDocument = {
    uri: fileUri(fsPath),
    text: options.text ?? first.text,
    dirty: !!options.dirty,
    encoding: used,
    eol: first.eol,
    version: 1,
    getText() {
      // An unmodified document follows its file (VS Code reloads it when the file changes).
      if (!this.dirty && fs.existsSync(fsPath)) {
        const bytes = fs.readFileSync(fsPath);
        if (!bytes.equals(loaded)) {
          loaded = bytes;
          Object.assign(this, load(bytes));
          this.version++;
        }
      }
      return this.text;
    },
    get isDirty() { return this.dirty; },
    get lineCount() { return this.text.split(/\r\n|\n/).length; },
    lineAt(line: number) { return { text: this.text.split(/\r\n|\n/)[line] ?? "" }; },
    positionAt: (offset: number) => offset,
    offsetAt(position: { line: number; character: number }) {
      const lines = this.text.split("\n");
      return lines.slice(0, position.line).reduce((sum, line) => sum + line.length + 1, 0) + position.character;
    },
    async save() {
      loaded = encodeAs(this.text, this.encoding);
      fs.writeFileSync(fsPath, loaded);
      this.dirty = false;
      return true;
    },
  };
  if (state.noEncodingApi) delete (document as Partial<FakeDocument>).encoding;
  state.documents = [...state.documents.filter((other) => other.uri.fsPath !== fsPath), document];
  return document;
}

export function resetState(): void {
  Object.assign(state, {
    configuredEncoding: "utf8", documents: [], errors: [], warnings: [], infos: [],
    activeTab: undefined, activeEditor: undefined, tabs: [], noEncodingApi: false,
  });
}

class Position {
  constructor(readonly line: number, readonly character: number) {}
}
class Selection {
  constructor(readonly start: Position, readonly end: Position) {}
  get active() { return this.end; }
  get isEmpty() { return this.start.line === this.end.line && this.start.character === this.end.character; }
}

const workspace: any = {
  getConfiguration: (section?: string) => ({
    get: (key: string, fallback?: unknown) => {
      if (section === "files" && key === "encoding") return state.configuredEncoding;
      if (key === "enableStagingArea") return false;
      return fallback;
    },
  }),
  get textDocuments() { return state.documents; },
  openTextDocument: async (target: { fsPath: string }) => state.documents.find((document) => document.uri.fsPath === target.fsPath)
    ?? openDocument(target.fsPath, state.configuredEncoding),
  fs: { readFile: async (target: { fsPath: string }) => new Uint8Array(fs.readFileSync(target.fsPath)) },
  applyEdit: async (edit: { edits: Array<{ uri: any; range: { start: number; end: number }; text: string }> }) => {
    for (const change of [...edit.edits].sort((a, b) => b.range.start - a.range.start)) {
      const document = state.documents.find((candidate) => candidate.uri.fsPath === change.uri.fsPath)!;
      document.text = document.text.slice(0, change.range.start) + change.text + document.text.slice(change.range.end);
      document.dirty = true;
      document.version++;
    }
    return true;
  },
  onDidChangeTextDocument: () => ({ dispose() {} }),
  onDidSaveTextDocument: () => ({ dispose() {} }),
};
const decode = async (bytes: Uint8Array, options: { encoding?: string; uri?: unknown }) => {
  const mark = bomOf(bytes);
  let encoding = options.encoding ?? mark ?? state.configuredEncoding;
  if (encoding === "utf8" && mark === "utf8bom") encoding = "utf8bom";
  if (!encoding.startsWith("utf16") && Buffer.from(bytes).subarray(0, 8000).includes(0)) throw new Error("binary");
  return decodeAs(bytes, encoding);
};
const encode = async (text: string, options: { encoding?: string; uri?: unknown }) => new Uint8Array(encodeAs(text, options.encoding ?? state.configuredEncoding));
Object.defineProperty(workspace, "decode", { get: () => (state.noEncodingApi ? undefined : decode), configurable: true });
Object.defineProperty(workspace, "encode", { get: () => (state.noEncodingApi ? undefined : encode), configurable: true });

class TabInputTextDiff {
  constructor(readonly original: unknown, readonly modified: unknown) {}
}
class TabInputText {
  constructor(readonly uri: unknown) {}
}

export const vscodeMock: any = {
  window: {
    showErrorMessage: vi.fn(async (message: string) => { state.errors.push(message); return undefined; }),
    showWarningMessage: vi.fn(async (message: string) => { state.warnings.push(message); return undefined; }),
    showInformationMessage: vi.fn(async (message: string) => { state.infos.push(message); return undefined; }),
    setStatusBarMessage: vi.fn(),
    withProgress: async (_options: unknown, task: (progress: unknown) => Promise<unknown>) => task({ report() {} }),
    get activeTextEditor() { return state.activeEditor; },
    tabGroups: {
      get activeTabGroup() { return { activeTab: state.activeTab }; },
      get all() { return [{ tabs: state.tabs }]; },
      onDidChangeTabs: () => ({ dispose() {} }),
      onDidChangeTabGroups: () => ({ dispose() {} }),
    },
    onDidChangeActiveTextEditor: () => ({ dispose() {} }),
  },
  commands: { registerCommand: () => ({ dispose() {} }), executeCommand: vi.fn(async () => undefined) },
  workspace,
  env: { clipboard: { writeText: vi.fn(), readText: vi.fn(async () => "") } },
  WorkspaceEdit: class {
    edits: Array<{ uri: unknown; range: unknown; text: string }> = [];
    replace(target: unknown, range: unknown, text: string) { this.edits.push({ uri: target, range, text }); }
  },
  Range: class {
    constructor(readonly start: number, readonly end: number) {}
  },
  Position,
  Selection,
  TabInputText,
  TabInputTextDiff,
  EndOfLine: { LF: 1, CRLF: 2 },
  EventEmitter: class {
    event = () => ({ dispose() {} });
    fire() {}
    dispose() {}
  },
  ThemeIcon: class {},
  ProgressLocation: { Notification: 15, Window: 10, SourceControl: 1 },
  ViewColumn: { Beside: -2, Active: -1 },
  Uri: {
    file: fileUri,
    from: (parts: { scheme: string; path: string; query?: string }) => uri(parts),
    joinPath: (...parts: Array<{ fsPath?: string } | string>) => fileUri(parts.map((part) => (typeof part === "string" ? part : (part.fsPath ?? ""))).join("/")),
  },
};
