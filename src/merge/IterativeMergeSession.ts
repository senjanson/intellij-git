/**
 * The business side of IntelliJ's Conflicts dialog in the iterative flow
 * (MultipleFileMergeDialog + MergeConflictIterativeDataHolder +
 * IterativeMergeFlowDelegate state). UI-free: the provider renders it and
 * asks the user the confirmations it needs.
 */
import { MergeConflictModel, SIDE_LEFT, SIDE_RIGHT, type FileConflictType, type MergeModelSnapshot, type Side } from "./MergeModel";
import type { ComparisonPolicy } from "./mergeDiffAdapter";
import { encodeTextSync, hasMixedLineSeparators, LosslessContentError, verbatim, type FaithfulBytes } from "../git/contentFidelity";

/** A conflicted file's versions, decoded for the text merge. */
export interface MergeFileContents {
  path: string;
  /** null: binary content, only Accept Yours / Theirs apply (MergeProvider.isBinary). */
  texts: [string, string, string] | null;
  conflictType: FileConflictType;
  /** Which sides deleted the file (GitConflict.Status.DELETED). */
  deleted: [boolean, boolean];
  /** Line separator, BOM and encoding of the file, kept when the result is written. */
  lineSeparator: "\n" | "\r\n";
  bom: boolean;
  /** latin1 for content that is not valid UTF-8: every byte survives the round trip. */
  encoding: "utf8" | "latin1";
  /**
   * A version separates its lines in more than one way ("\r\n" and "\n", a lone "\r"): the merged
   * text has one separator, so it cannot be written without changing lines nobody edited.
   */
  mixedLineSeparators?: boolean;
  /** The original bytes of yours and theirs (null: deleted), written when a side is accepted as a whole. */
  raw: [Buffer | null, Buffer | null];
}

export interface MergeSessionBackend {
  loadContents(path: string): Promise<MergeFileContents>;
  /** MergeSessionEx.acceptFilesRevisions + markFilesProcessed: checkout a side and mark the files resolved. */
  acceptSide(paths: string[], side: Side): Promise<void>;
  /** markConflictResolved with the merged text, or a deletion (null). */
  writeResolved(path: string, content: FaithfulBytes | null): Promise<void>;
}

/** MergeSession.Resolution: how a file was resolved. */
export type Resolution = "AcceptedYours" | "AcceptedTheirs" | "Merged";

/** MergeResult of a merge window. */
export type MergeResult = "CANCEL" | "LEFT" | "RIGHT" | "RESOLVED";

export interface SessionFileState {
  path: string;
  /** The model has every change resolved. */
  resolved: boolean;
  reviewed: boolean;
  /** Resolved / all changes, when a model exists (the "2/5" badge). */
  resolvedChanges?: number;
  totalChanges?: number;
  /** Some changes resolved and some not (Close asks before discarding). */
  partiallyResolved: boolean;
  autoResolvable: boolean;
  binary: boolean;
}

interface FileEntry {
  contents: MergeFileContents;
  model: MergeConflictModel | null;
}

export function encodeMergeResult(
  text: string,
  contents: Pick<MergeFileContents, "lineSeparator" | "bom"> & { encoding?: MergeFileContents["encoding"]; mixedLineSeparators?: boolean },
): FaithfulBytes {
  if (contents.mixedLineSeparators) {
    throw new LosslessContentError(
      "The versions of this file separate their lines in more than one way: writing the merged text would change the line separators of lines nobody edited. " +
        "Accept one side, or resolve the conflict in an editor.",
    );
  }
  const body = contents.lineSeparator === "\r\n" ? text.replace(/\n/g, "\r\n") : text;
  const encoding = contents.encoding ?? "utf8";
  // Content that is not UTF-8 is kept byte for byte (latin1); a character
  // typed into it that has no such byte cannot be written without loss.
  if (encoding === "latin1" && /[^\u0000-\u00ff]/.test(body)) {
    throw new Error(
      "The result contains characters that cannot be saved in the file's original encoding (it is not UTF-8). " +
        "Remove them, or accept one side and edit the file afterwards.",
    );
  }
  return encodeTextSync(body, encoding, contents.bom && encoding === "utf8" ? Uint8Array.from([0xef, 0xbb, 0xbf]) : new Uint8Array(0), "The result");
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function isValidUtf8(buffer: Buffer): boolean {
  try {
    utf8Decoder.decode(buffer);
    return true;
  } catch {
    return false;
  }
}

/**
 * Buffers → text with "\n" separators; null for binary content (a NUL in the
 * first 8000 bytes, like Git) and for symlinks and submodules (`special`),
 * which only Accept Yours / Theirs resolve.
 */
export function decodeMergeContents(
  path: string,
  versions: { base: Buffer | null; yours: Buffer | null; theirs: Buffer | null; special?: boolean },
  conflictType: FileConflictType,
): MergeFileContents {
  const buffers = [versions.yours, versions.base, versions.theirs];
  const deleted: [boolean, boolean] = [versions.yours === null, versions.theirs === null];
  const binary = !!versions.special || buffers.some((buffer) => buffer !== null && buffer.subarray(0, 8000).includes(0));
  const encoding = buffers.every((buffer) => buffer === null || isValidUtf8(buffer)) ? "utf8" : "latin1";
  const sample = (versions.yours ?? versions.theirs ?? versions.base ?? Buffer.alloc(0)).toString(encoding);
  const bom = encoding === "utf8" && sample.charCodeAt(0) === 0xfeff;
  const crlf = (sample.match(/\r\n/g) ?? []).length;
  const lf = (sample.match(/\n/g) ?? []).length;
  const lineSeparator = crlf > 0 && crlf * 2 >= lf ? "\r\n" : "\n";
  const mixedLineSeparators = buffers.some((buffer) => buffer !== null && hasMixedLineSeparators(buffer.toString(encoding)));
  const decode = (buffer: Buffer | null) => {
    let text = (buffer ?? Buffer.alloc(0)).toString(encoding);
    if (encoding === "utf8" && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return text.replace(/\r\n?/g, "\n");
  };
  return {
    path,
    texts: binary ? null : [decode(versions.yours), decode(versions.base), decode(versions.theirs)],
    conflictType,
    deleted,
    lineSeparator,
    bom,
    encoding,
    ...(mixedLineSeparators ? { mixedLineSeparators } : {}),
    raw: [versions.yours, versions.theirs],
  };
}

export class IterativeMergeSession {
  /** All conflicted files the dialog was opened with (`files`). */
  readonly files: string[];
  /** MultipleFileMergeDialog.unresolvedFiles: not processed yet. */
  private readonly _unresolved: string[];
  private readonly _processed: string[] = [];
  private readonly _entries = new Map<string, FileEntry>();
  private readonly _loading = new Map<string, Promise<FileEntry>>();

  /**
   * @param _policy the merge window's ignore policy, which the models are
   *   diffed with (MergeConflictIterativeDataHolder.prepareModelIfSupported).
   */
  constructor(
    files: string[],
    private readonly _backend: MergeSessionBackend,
    private readonly _policy: () => ComparisonPolicy = () => "DEFAULT",
  ) {
    this.files = [...files];
    this._unresolved = [...files];
  }

  get processedFiles(): string[] {
    return [...this._processed];
  }

  /** Files still shown in the dialog. */
  get unresolvedFiles(): string[] {
    return [...this._unresolved];
  }

  /** The dialog closes itself when every file is processed. */
  get isEmpty(): boolean {
    return this._unresolved.length === 0;
  }

  getModel(path: string): MergeConflictModel | null {
    return this._entries.get(path)?.model ?? null;
  }

  getContents(path: string): MergeFileContents | undefined {
    return this._entries.get(path)?.contents;
  }

  /** MergeConflictIterativeDataHolder.prepareModelIfSupported: null for binary files. */
  async prepareModel(path: string): Promise<MergeConflictModel | null> {
    return (await this._load(path)).model;
  }

  private _load(path: string): Promise<FileEntry> {
    const existing = this._entries.get(path);
    if (existing) return Promise.resolve(existing);
    let loading = this._loading.get(path);
    if (!loading) {
      loading = this._backend.loadContents(path).then((contents) => {
        let model: MergeConflictModel | null = null;
        if (contents.texts) {
          model = new MergeConflictModel(contents.texts, contents.conflictType);
          model.rediff(this._policy());
        }
        const entry = { contents, model };
        this._entries.set(path, entry);
        return entry;
      }).finally(() => this._loading.delete(path));
      this._loading.set(path, loading);
    }
    return loading;
  }

  isFileResolved(path: string): boolean {
    const model = this.getModel(path);
    return !!model && model.getAllChanges().every((change) => change.isResolved);
  }

  isFileReviewed(path: string): boolean {
    return this.getModel(path)?.wasReviewed ?? false;
  }

  /** getResolvedFilesAndModels().keys among the shown files. */
  getResolvedFiles(): string[] {
    return this._unresolved.filter((path) => {
      const model = this.getModel(path);
      return !!model && model.getUnresolvedChanges().length === 0;
    });
  }

  getUnresolvedFiles(): string[] {
    const resolved = new Set(this.getResolvedFiles());
    return this._unresolved.filter((path) => !resolved.has(path));
  }

  fileState(path: string): SessionFileState {
    const entry = this._entries.get(path);
    const model = entry?.model ?? null;
    const resolvedChanges = model?.getResolvedChanges().length;
    const totalChanges = model?.getAllChanges().length;
    return {
      path,
      resolved: this.isFileResolved(path),
      reviewed: this.isFileReviewed(path),
      resolvedChanges,
      totalChanges,
      // Unresolved changes plus work that Close would discard: resolved changes or edits typed into the result.
      partiallyResolved: !!model && model.getUnresolvedChanges().length > 0 && (model.getResolvedChanges().length > 0 || model.contentModified),
      autoResolvable: !!model && model.getAutoResolvableChanges().length > 0,
      binary: !!entry && entry.contents.texts === null,
    };
  }

  /** Files of the dialog that can be resolved iteratively (`files - processedFiles`). */
  get iterativeFiles(): string[] {
    const processed = new Set(this._processed);
    return this.files.filter((path) => !processed.has(path));
  }

  /** "Accept and Finish" is enabled when every iterative file is resolved. */
  get canAcceptAndFinish(): boolean {
    return this.iterativeFiles.every((path) => this.isFileResolved(path));
  }

  /** IterativeMergeDialogState.allFilesResolvedAndReviewed. */
  get allFilesResolvedAndReviewed(): boolean {
    return this.iterativeFiles.every((path) => {
      const model = this.getModel(path);
      return !!model && model.wasReviewed && model.getUnresolvedChanges().length === 0;
    });
  }

  get hasPartiallyResolvedFiles(): boolean {
    return this.files.some((path) => this.fileState(path).partiallyResolved);
  }

  /**
   * acceptForResolution: binary files (and files without a model) are
   * accepted in Git right away, text files only in their model. Returns
   * whether the iterative part overwrites merged changes (the caller asks
   * "Overwrite Changes" first and passes `confirmed`).
   */
  async needsAcceptConfirmation(paths: string[]): Promise<boolean> {
    for (const path of paths) {
      const model = await this.prepareModel(path).catch(() => null);
      if (model && model.getResolvedChanges().length > 0) return true;
    }
    return false;
  }

  async acceptForResolution(paths: string[], side: Side): Promise<void> {
    const plain: string[] = [];
    const iterative: MergeConflictModel[] = [];
    for (const path of paths) {
      const model = await this.prepareModel(path).catch(() => null);
      if (model) iterative.push(model);
      else plain.push(path);
    }
    // MultipleFileMergeDialog: binary files first, then the iterative ones.
    // Each file is accepted on its own: one failure leaves the others done.
    const failures: string[] = [];
    for (const path of plain) {
      try {
        await this._backend.acceptSide([path], side);
        this._markProcessed([path]);
      } catch (error: any) {
        failures.push(`${path}: ${error?.message ?? error}`);
      }
    }
    for (const model of iterative) model.acceptRevisionForSide(side);
    if (failures.length > 0) throw new Error(failures.join("\n"));
  }

  /**
   * resolveAutomatically: every unresolved text file in table order. Returns
   * the counts for the status label.
   */
  async resolveAutomatically(order: string[]): Promise<{ resolvedByAutoResolve: number; totalUnresolved: number; filesWithUnresolved: number }> {
    const files = this.getUnresolvedFiles().sort((a, b) => order.indexOf(a) - order.indexOf(b));
    const resolvedCount = () => this.files.reduce((sum, path) => sum + (this.getModel(path)?.getResolvedChanges().length ?? 0), 0);
    const before = resolvedCount();
    for (const path of files) {
      const model = await this.prepareModel(path).catch(() => null);
      model?.resolveAllChangesAutomatically();
    }
    const unresolvedOf = (path: string) => this.getModel(path)?.getUnresolvedChanges().length ?? 0;
    return {
      resolvedByAutoResolve: resolvedCount() - before,
      totalUnresolved: this.files.reduce((sum, path) => sum + unresolvedOf(path), 0),
      filesWithUnresolved: this.files.filter((path) => unresolvedOf(path) > 0).length,
    };
  }

  /** "Revert Conflict Resolution": the files return to their conflicted state (removeFiles). */
  revert(paths: string[]): void {
    for (const path of paths) {
      const entry = this._entries.get(path);
      if (!entry) continue;
      entry.model?.dispose();
      this._entries.delete(path);
    }
  }

  /** getFilesToOpen: the selection, then unresolved, then resolved but not reviewed files. */
  getFilesToOpen(selected: string[], order: string[]): string[] {
    const byOrder = (a: string, b: string) => order.indexOf(a) - order.indexOf(b);
    const unresolved = this.getUnresolvedFiles().sort(byOrder);
    const resolvedNotReviewed = this.getResolvedFiles().filter((path) => !this.isFileReviewed(path)).sort(byOrder);
    return [...new Set([...[...selected].sort(byOrder), ...unresolved, ...resolvedNotReviewed])];
  }

  /**
   * showMergeDialogForFile's callback: the merge window finished with
   * `result`; `snapshot` is the model as the window left it.
   */
  async onMergeWindowFinished(path: string, result: MergeResult, snapshot: MergeModelSnapshot | null, iterative = true): Promise<void> {
    const entry = this._entries.get(path);
    const model = entry?.model;
    if (!entry) return;
    if (!model) {
      // Binary merge window: Accept Left / Right resolve the file in Git.
      if (result === "LEFT" || result === "RIGHT") {
        await this._backend.acceptSide([path], result === "LEFT" ? SIDE_LEFT : SIDE_RIGHT);
        this._markProcessed([path]);
      }
      return;
    }
    if (snapshot) model.restoreSnapshot(snapshot);
    model.markReviewed();
    // Apply keeps the window's choice: a side accepted earlier still counts while the result is that side.
    if (result === "LEFT") model.chosenSide = SIDE_LEFT;
    else if (result === "RIGHT") model.chosenSide = SIDE_RIGHT;
    // Outside the dialog (GitConflictsUtil.showMergeWindow) every applied result resolves the file.
    if (result !== "CANCEL" && (!iterative || !this.isFileResolved(path))) {
      await this._writeResolved(path, entry);
      this._markProcessed([path]);
    }
  }

  /** The window's live state (kept when it is closed without a button). */
  updateFromMergeWindow(path: string, snapshot: MergeModelSnapshot): void {
    this.getModel(path)?.restoreSnapshot(snapshot);
  }

  /**
   * finishResolution (Close and Accept and Finish): every iteratively
   * resolved file is written and marked resolved with its resolution.
   */
  async finishResolution(): Promise<void> {
    for (const path of this.getResolvedFiles()) {
      const entry = this._entries.get(path)!;
      await this._writeResolved(path, entry);
      this._markProcessed([path]);
    }
  }

  private async _writeResolved(path: string, entry: FileEntry): Promise<void> {
    const model = entry.model!;
    const side = model.resolvedSide;
    // A side accepted as a whole (and not edited since) is written as it is in
    // Git; markConflictResolved removes the file when that side deleted it.
    if (side !== null) {
      const raw = entry.contents.raw[side];
      await this._backend.writeResolved(path, raw === null ? null : verbatim(raw));
      return;
    }
    await this._backend.writeResolved(path, encodeMergeResult(model.output.text, entry.contents));
  }

  private _markProcessed(paths: string[]): void {
    for (const path of paths) {
      const index = this._unresolved.indexOf(path);
      if (index >= 0) this._unresolved.splice(index, 1);
      if (!this._processed.includes(path)) this._processed.push(path);
      this._entries.get(path)?.model?.dispose();
      this._entries.delete(path);
    }
  }

  dispose(): void {
    for (const entry of this._entries.values()) entry.model?.dispose();
    this._entries.clear();
  }
}

export type { Side, MergeModelSnapshot };
