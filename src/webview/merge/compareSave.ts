/**
 * HEAD | Staged | Local (GitStageDiffUtil.compareThreeVersions): when the edited staged (1) and
 * local (2) versions are sent to be saved, when they count as saved, and when a version changed
 * outside the window may replace what the window shows. Kept apart from the viewer so it can be
 * tested without a DOM.
 *
 * IntelliJ edits the index document (GitIndexVirtualFile) and the local document directly, and a
 * document with unsaved changes is not reloaded from disk (GitIndexFileSystemRefresher.reloadDocuments
 * skips FileDocumentManager.isDocumentUnsaved). Here the documents are written by the extension:
 * every edit is sent with a new version, and a side is saved only once the extension confirmed the
 * version that carried its last edit. Until then, an outside version does not replace it.
 *
 * Each send also says what the side's text was made from (`base`: the revision of the last outside
 * version the side took, 0 for the one it opened with): the extension writes it only while the
 * version still is that one plus the window's own writes (GitIndexFileSystemRefresher
 * getApplyChangesHandler: a version changed since is a memory / disk conflict, not overwritten).
 */
export type CompareSide = 1 | 2;

export interface CompareEdit {
  version: number;
  staged?: string;
  local?: string;
  /** For each side sent: the revision of the outside version its text was made from. */
  base: { 1?: number; 2?: number };
}

const SIDES: CompareSide[] = [1, 2];

export class CompareSaveState {
  private version = 0;
  /** Edits made to each side (a counter). */
  private readonly edits: Record<CompareSide, number> = { 1: 0, 2: 0 };
  /** The edit count each side had when it was last sent. */
  private readonly sentEdits: Record<CompareSide, number> = { 1: 0, 2: 0 };
  /** The version each side was last sent in. */
  private readonly sentVersion: Record<CompareSide, number> = { 1: 0, 2: 0 };
  /** Sends not confirmed yet: their version and the edit count they carried. */
  private readonly inFlight: Record<CompareSide, Array<{ version: number; edits: number }>> = { 1: [], 2: [] };
  /** The edit count the extension confirmed saved. */
  private readonly savedEdits: Record<CompareSide, number> = { 1: 0, 2: 0 };
  /** Sides whose last send could not be saved: sent again with the next send. */
  private readonly retry = new Set<CompareSide>();
  /** The revision of the outside version each side took last (0: the one the window opened with). */
  private readonly base: Record<CompareSide, number> = { 1: 0, 2: 0 };

  /** The side was edited in the window. */
  edited(side: CompareSide): void {
    this.edits[side]++;
  }

  /** Something is to be sent: an edit not sent yet, or a side whose save failed. */
  hasUnsent(): boolean {
    return SIDES.some((side) => this.unsent(side));
  }

  /** The message for the sides to send (their whole texts), recorded as sent; undefined when there is none. */
  take(text: (side: CompareSide) => string): CompareEdit | undefined {
    const sides = SIDES.filter((side) => this.unsent(side));
    if (sides.length === 0) return undefined;
    const version = ++this.version;
    const edit: CompareEdit = { version, base: {} };
    for (const side of sides) {
      this.sentEdits[side] = this.edits[side];
      this.sentVersion[side] = version;
      this.inFlight[side].push({ version, edits: this.edits[side] });
      this.retry.delete(side);
      edit.base[side] = this.base[side];
      if (side === 1) edit.staged = text(1);
      else edit.local = text(2);
    }
    return edit;
  }

  /** The side took the outside version `revision` (acceptsUpdate was true): its edits are made from it now. */
  updated(side: CompareSide, revision: number): void {
    this.base[side] = Math.max(this.base[side], revision);
  }

  /**
   * The side was replaced by the outside version `revision` whatever it held (Load File System
   * Changes): what was typed there is dropped — nothing is left to send or to wait for.
   */
  reset(side: CompareSide, revision: number): void {
    this.sentEdits[side] = this.edits[side];
    this.savedEdits[side] = this.edits[side];
    this.inFlight[side] = [];
    this.retry.delete(side);
    this.base[side] = Math.max(this.base[side], revision);
  }

  /** The extension saved these sides as sent in `version` (older sends of them are superseded). */
  confirmed(version: number, sides: CompareSide[]): void {
    for (const side of sides) {
      const sent = this.inFlight[side].find((entry) => entry.version === version);
      if (!sent) continue;
      this.savedEdits[side] = Math.max(this.savedEdits[side], sent.edits);
      this.inFlight[side] = this.inFlight[side].filter((entry) => entry.version > version);
      if (this.savedEdits[side] >= this.sentEdits[side]) this.retry.delete(side);
    }
  }

  /**
   * Saving these sides as sent in `version` failed: their text is sent again with the next send —
   * unless a newer send of the side superseded it (its answer decides).
   */
  failed(version: number, sides: CompareSide[]): void {
    for (const side of sides) if (this.sentVersion[side] === version && this.dirty(side)) this.retry.add(side);
  }

  /** The side has edits the extension has not confirmed saved. */
  dirty(side: CompareSide): boolean {
    return this.edits[side] > this.savedEdits[side];
  }

  /** A version read outside the window may replace the side only when all that was typed there is saved. */
  acceptsUpdate(side: CompareSide): boolean {
    return !this.dirty(side);
  }

  private unsent(side: CompareSide): boolean {
    return this.edits[side] > this.sentEdits[side] || this.retry.has(side);
  }
}
