/**
 * IntelliJ's merge model, UI-free: MergeModelBase + TextMergeChange +
 * MergeConflictModel (com.intellij.diff.merge). The extension uses it for the
 * Conflicts dialog (accept a side, resolve simple conflicts) and the merge
 * viewer webview drives the same model from its editor.
 */
import {
  MergeDocument,
  applyModification,
  countLinesShift,
  getAffectedLineRange,
  getLines,
  getLinesContent,
  updateRangeOnModification,
  type DocumentEvent,
} from "./MergeDocument";
import {
  computeMergeFragments,
  tryResolveConflictText,
  type ComparisonPolicy,
  type MergeChangeType,
  type MergeConflictTypeInfo,
  type MergeFragment,
} from "./mergeDiffAdapter";

/** ThreeSide: LEFT (yours), BASE (the result), RIGHT (theirs). */
export type ThreeSide = 0 | 1 | 2;
export const LEFT: ThreeSide = 0;
export const BASE: ThreeSide = 1;
export const RIGHT: ThreeSide = 2;

/** Side: LEFT (0) or RIGHT (1). */
export type Side = 0 | 1;
export const SIDE_LEFT: Side = 0;
export const SIDE_RIGHT: Side = 1;

export function sideToThreeSide(side: Side): ThreeSide {
  return side === SIDE_LEFT ? LEFT : RIGHT;
}

/** com.intellij.diff.merge.ConflictType: the kind of file conflict. */
export type FileConflictType = "DEFAULT" | "ADDED_ADDED" | "MODIFIED_DELETED" | "DELETED_MODIFIED";

/** TextMergeChange.State (MergeModelBase.State + the resolution flags). */
export interface ChangeState {
  index: number;
  startLine: number;
  endLine: number;
  resolved1: boolean;
  resolved2: boolean;
  onesideAppliedConflict: boolean;
}

/** Everything a merge viewer needs to continue where the model stands. */
export interface MergeModelSnapshot {
  result: string;
  states: ChangeState[];
  contentModified: boolean;
  wasReviewed: boolean;
  chosenSide: Side | null;
  /** The comparison policy the changes were computed with. */
  policy: ComparisonPolicy;
}

export class TextMergeChange {
  private readonly _resolved: [boolean, boolean] = [false, false];
  private _onesideAppliedConflict = false;

  constructor(
    readonly index: number,
    readonly fragment: MergeFragment,
    readonly conflictType: MergeConflictTypeInfo,
    private readonly _model: MergeConflictModel,
  ) {}

  get isConflict(): boolean {
    return this.conflictType.type === "CONFLICT";
  }

  /** DiffUtil.getDiffType(conflictType). */
  get diffType(): MergeChangeType {
    return this.conflictType.type;
  }

  isChange(side: ThreeSide): boolean {
    return this.conflictType.isChange(side);
  }

  isSideChange(side: Side): boolean {
    return this.conflictType.isChange(sideToThreeSide(side));
  }

  setResolved(side: Side, value: boolean): void {
    this._resolved[side] = value;
  }

  get isResolved(): boolean {
    return this._resolved[0] && this._resolved[1];
  }

  isSideResolved(side: Side): boolean {
    return this._resolved[side];
  }

  /** ThreesideDiffChangeBase.isResolved(ThreeSide). */
  isResolvedOn(side: ThreeSide): boolean {
    if (side === LEFT) return this._resolved[0];
    if (side === RIGHT) return this._resolved[1];
    return this.isResolved;
  }

  get isOnesideAppliedConflict(): boolean {
    return this._onesideAppliedConflict;
  }

  markOnesideAppliedConflict(): void {
    this._onesideAppliedConflict = true;
  }

  get resultStartLine(): number {
    return this._model.getLineStart(this.index);
  }

  get resultEndLine(): number {
    return this._model.getLineEnd(this.index);
  }

  getStartLine(side: ThreeSide): number {
    return side === BASE ? this.resultStartLine : this.fragment.start[side];
  }

  getEndLine(side: ThreeSide): number {
    return side === BASE ? this.resultEndLine : this.fragment.end[side];
  }

  storeState(): ChangeState {
    return {
      index: this.index,
      startLine: this.resultStartLine,
      endLine: this.resultEndLine,
      resolved1: this._resolved[0],
      resolved2: this._resolved[1],
      onesideAppliedConflict: this._onesideAppliedConflict,
    };
  }

  restoreState(state: ChangeState): void {
    this._resolved[0] = state.resolved1;
    this._resolved[1] = state.resolved2;
    this._onesideAppliedConflict = state.onesideAppliedConflict;
  }

  resetState(): void {
    this._resolved[0] = false;
    this._resolved[1] = false;
    this._onesideAppliedConflict = false;
  }
}

export interface MergeModelListener {
  /** A change's state or range changed (MergeModelBase.onChangeUpdated). */
  onChangeUpdated?(index: number): void;
  /** A command or document modification finished. */
  onBulkUpdateFinished?(): void;
}

/** LineTokenizer.tokenize(text, false): lines without the trailing empty one. */
function tokenizeLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split(/\r\n|\r|\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * MergeConflictModel over the three versions (left = yours, base, right =
 * theirs) with the result in `output`. Call {@link rediff} before use.
 */
export class MergeConflictModel {
  readonly output: MergeDocument;
  private readonly _sides: [MergeDocument, MergeDocument, MergeDocument];
  private _changes: TextMergeChange[] = [];
  private _startLines: number[] = [];
  private _endLines: number[] = [];
  private readonly _changesToUpdate = new Set<number>();
  private _bulkDepth = 0;
  private _insideCommand = false;
  private _trackingSuspended = false;
  /** Whole lines that the next deletion removes (set by the model's own line edits). */
  private _deletedLines: [number, number] | null = null;
  private readonly _listeners = new Set<MergeModelListener>();
  private readonly _removeDocumentListener: () => void;

  contentModified = false;
  wasReviewed = false;
  /**
   * The side last accepted as a whole ("Accept Left / Right"). It stays when
   * the result is edited; {@link resolvedSide} tells whether the result is
   * still exactly that side, so undoing an edit brings the choice back.
   */
  chosenSide: Side | null = null;
  /** The ignore policy of the last {@link rediff}. */
  policy: ComparisonPolicy = "DEFAULT";
  /** A HEAD | Staged | Local diff (ThreeSideDiffColors.LEFT_TO_RIGHT): chunks are never conflicts. */
  leftToRight = false;
  /** Set by a host replaying its undo history (MergeModelBase skips manual-edit handling then). */
  undoOrRedoInProgress = false;

  constructor(
    readonly contents: [string, string, string],
    readonly fileConflictType: FileConflictType = "DEFAULT",
    output?: MergeDocument,
  ) {
    this._sides = [new MergeDocument(contents[0]), new MergeDocument(contents[1]), new MergeDocument(contents[2])];
    this.output = output ?? new MergeDocument(contents[1]);
    this._removeDocumentListener = this.output.addListener({
      beforeDocumentChange: (event) => this._beforeDocumentChange(event),
      documentChanged: () => this._documentChanged(),
    });
  }

  dispose(): void {
    this._removeDocumentListener();
    this._listeners.clear();
    this._changes = [];
    this._startLines = [];
    this._endLines = [];
  }

  addListener(listener: MergeModelListener): () => void {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  /** MergeConflictModel.rediff: diff the versions and reset the result to the base. */
  rediff(policy: ComparisonPolicy = "DEFAULT"): void {
    const fragments = computeMergeFragments(this.contents, policy, this.leftToRight);
    this.policy = policy;
    this._setChanges([]);
    this._trackingSuspended = true;
    try {
      this.output.setText(this.contents[1]);
    } finally {
      this._trackingSuspended = false;
    }
    this.contentModified = false;
    this.chosenSide = null;
    this._setChanges(fragments.map(({ fragment }) => [fragment.start[BASE], fragment.end[BASE]]));
    this._changes = fragments.map(({ fragment, conflictType }, index) => new TextMergeChange(index, fragment, conflictType, this));
  }

  /** The model state a merge viewer continues from. */
  snapshot(): MergeModelSnapshot {
    return {
      result: this.output.text,
      states: this.storeStates(),
      contentModified: this.contentModified,
      wasReviewed: this.wasReviewed,
      chosenSide: this.chosenSide,
      policy: this.policy,
    };
  }

  /**
   * Continues from a snapshot of a model over the same versions. A snapshot
   * of another ignore policy rediffs first; one whose changes do not match
   * is rejected before anything changes.
   */
  restoreSnapshot(snapshot: MergeModelSnapshot): void {
    const policy = snapshot.policy ?? "DEFAULT";
    const changeCount = policy === this.policy ? this._changes.length : computeMergeFragments(this.contents, policy, this.leftToRight).length;
    if (snapshot.states.length !== changeCount || snapshot.states.some((state, index) => state.index !== index)) {
      throw new Error("The merge result does not match the conflicts of the file");
    }
    if (policy !== this.policy) this.rediff(policy);
    this._trackingSuspended = true;
    try {
      this.output.setText(snapshot.result);
    } finally {
      this._trackingSuspended = false;
    }
    this.restoreStates(snapshot.states);
    this.contentModified = snapshot.contentModified;
    this.wasReviewed = snapshot.wasReviewed;
    this.chosenSide = snapshot.chosenSide;
  }

  storeStates(): ChangeState[] {
    return this._changes.map((change) => change.storeState());
  }

  /** MergeModelBase.UndoableAction.restoreStates. */
  restoreStates(states: ChangeState[]): void {
    if (this._changes.length === 0) return;
    this._enterBulk();
    try {
      for (const state of states) {
        this._startLines[state.index] = state.startLine;
        this._endLines[state.index] = state.endLine;
        this._changes[state.index].restoreState(state);
        this.invalidateChange(state.index);
      }
    } finally {
      this._exitBulk();
    }
  }

  // ── MergeModelBase ──

  getLineStart(index: number): number {
    return this._startLines[index];
  }

  getLineEnd(index: number): number {
    return this._endLines[index];
  }

  private _setChanges(ranges: Array<[number, number]>): void {
    this._startLines = ranges.map(([start]) => start);
    this._endLines = ranges.map(([, end]) => end);
  }

  invalidateChange(index: number): void {
    if (this._bulkDepth > 0) this._changesToUpdate.add(index);
    else this._fireChangeUpdated(index);
  }

  private _enterBulk(): void {
    this._bulkDepth++;
  }

  private _exitBulk(): void {
    this._bulkDepth--;
    if (this._bulkDepth === 0) {
      const indexes = [...this._changesToUpdate];
      this._changesToUpdate.clear();
      indexes.forEach((index) => this._fireChangeUpdated(index));
      for (const listener of this._listeners) listener.onBulkUpdateFinished?.();
    }
  }

  private _fireChangeUpdated(index: number): void {
    for (const listener of this._listeners) listener.onChangeUpdated?.(index);
  }

  private _beforeDocumentChange(event: DocumentEvent): void {
    this._enterBulk();
    if (this._trackingSuspended || this._startLines.length === 0) return;
    const [line1, line2] = this._affectedLineRange(event);
    const shift = countLinesShift(event);
    for (let index = 0; index < this._startLines.length; index++) {
      if (this._processDocumentChange(index, line1, line2, shift)) this.invalidateChange(index);
    }
  }

  /**
   * DiffUtil.getAffectedLineRange. When the model itself removes whole lines
   * (DiffUtil.deleteLines takes a neighbouring separator with them), only
   * those lines are affected: IntelliJ's RangeMarkers keep the neighbouring
   * line, which the event alone cannot tell apart (e.g. among blank lines).
   */
  private _affectedLineRange(event: DocumentEvent): [number, number] {
    const deleted = this._deletedLines;
    this._deletedLines = null;
    if (deleted && event.newFragment.length === 0 && event.oldFragment.split("\n").length - 1 === deleted[1] - deleted[0]) {
      return deleted;
    }
    return getAffectedLineRange(this.output, event);
  }

  private _documentChanged(): void {
    if (!this._insideCommand && !this._trackingSuspended && !this.undoOrRedoInProgress) this.contentModified = true;
    this._exitBulk();
  }

  /** The accepted side, while the result is still exactly that side (null: a merged result). */
  get resolvedSide(): Side | null {
    const side = this.chosenSide;
    return side !== null && this.output.text === this.contents[sideToThreeSide(side)] ? side : null;
  }

  /** MergeModelBase.processDocumentChange + MergeConflictModel.MergeModelImpl override; true when the range was affected. */
  private _processDocumentChange(index: number, oldLine1: number, oldLine2: number, shift: number): boolean {
    const line1 = this._startLines[index];
    const line2 = this._endLines[index];
    const newRange = updateRangeOnModification(line1, line2, oldLine1, oldLine2, shift);
    const rangeAffected = newRange.damaged || (oldLine2 >= line1 && oldLine1 <= line2);
    this._startLines[index] = newRange.startLine;
    this._endLines[index] = newRange.endLine;

    const change = this._changes[index];
    if (change && change.resultStartLine === change.resultEndLine && change.conflictType.type === "DELETED" && !change.isResolved) {
      this.markChangeResolved(index);
    }
    return rangeAffected;
  }

  /**
   * MergeModelBase.executeMergeCommand. Returns whether the task ran; the
   * host records the states before and after for its undo history.
   */
  executeMergeCommand(task: () => void): boolean {
    if (this._insideCommand) throw new Error("Nested merge command");
    this._insideCommand = true;
    this._enterBulk();
    try {
      task();
    } finally {
      this._exitBulk();
      this._insideCommand = false;
    }
    this.contentModified = true;
    return true;
  }

  /** MergeModelBase.replaceChange. */
  private _replaceChangeLines(index: number, newContent: string[]): void {
    const outputStartLine = this.getLineStart(index);
    const outputEndLine = this.getLineEnd(index);
    if (newContent.length === 0 && outputStartLine < outputEndLine) this._deletedLines = [outputStartLine, outputEndLine];
    try {
      applyModification(this.output, outputStartLine, outputEndLine, newContent);
    } finally {
      this._deletedLines = null;
    }
    if (outputStartLine === outputEndLine) {
      this._moveChangesAfterInsertion(index, outputStartLine, outputStartLine + newContent.length);
    }
  }

  /** MergeModelBase.appendChange. */
  private _appendChangeLines(index: number, newContent: string[]): void {
    const outputStartLine = this.getLineStart(index);
    const outputEndLine = this.getLineEnd(index);
    applyModification(this.output, outputEndLine, outputEndLine, newContent);
    this._moveChangesAfterInsertion(index, outputStartLine, outputEndLine + newContent.length);
  }

  /** MergeModelBase.moveChangesAfterInsertion. */
  private _moveChangesAfterInsertion(index: number, newOutputStartLine: number, newOutputEndLine: number): void {
    if (this.getLineStart(index) !== newOutputStartLine || this.getLineEnd(index) !== newOutputEndLine) {
      this._startLines[index] = newOutputStartLine;
      this._endLines[index] = newOutputEndLine;
      this.invalidateChange(index);
    }
    let beforeChange = true;
    for (let otherIndex = 0; otherIndex < this._startLines.length; otherIndex++) {
      const startLine = this.getLineStart(otherIndex);
      const endLine = this.getLineEnd(otherIndex);
      if (endLine < newOutputStartLine) continue;
      if (startLine > newOutputEndLine) break;
      if (index === otherIndex) {
        beforeChange = false;
        continue;
      }
      const newStartLine = beforeChange ? Math.min(startLine, newOutputStartLine) : newOutputEndLine;
      const newEndLine = beforeChange ? Math.min(endLine, newOutputStartLine) : Math.max(endLine, newOutputEndLine);
      if (startLine !== newStartLine || endLine !== newEndLine) {
        this._startLines[otherIndex] = newStartLine;
        this._endLines[otherIndex] = newEndLine;
        this.invalidateChange(otherIndex);
      }
    }
  }

  // ── MergeConflictModel ──

  getAllChanges(): TextMergeChange[] {
    return [...this._changes];
  }

  getUnresolvedChanges(): TextMergeChange[] {
    return this._changes.filter((change) => !change.isResolved);
  }

  getResolvedChanges(): TextMergeChange[] {
    return this._changes.filter((change) => change.isResolved);
  }

  getAutoResolvableChanges(): TextMergeChange[] {
    return this._changes.filter((change) => this.canResolveChangeAutomatically(change.index, BASE));
  }

  hasNonConflictedChanges(side: ThreeSide): boolean {
    return this._changes.some((change) => !change.isConflict && this.canResolveChangeAutomatically(change.index, side));
  }

  hasAutoResolvableConflictedChanges(): boolean {
    return this._changes.some((change) => this.canResolveChangeAutomatically(change.index, BASE));
  }

  /** ThreesideTextDiffViewerEx counters: unresolved non-conflicting changes / conflicts. */
  getChangesCount(): number {
    return this._changes.filter((change) => !change.isResolved && !change.isConflict).length;
  }

  getConflictsCount(): number {
    return this._changes.filter((change) => !change.isResolved && change.isConflict).length;
  }

  ignoreChange(index: number, side: Side, resolveChange: boolean): void {
    const change = this._changes[index];
    if (!change.isConflict || resolveChange) this.markChangeResolved(change.index);
    else this._markChangeSideResolved(change, side);
  }

  /** Applies every auto-resolvable change; false when there was nothing to resolve. */
  resolveAllChangesAutomatically(): boolean {
    const autoResolvable = this.getAutoResolvableChanges();
    if (autoResolvable.length === 0) return false;
    const success = this.executeMergeCommand(() => {
      autoResolvable.forEach((change) => this.resolveChangeAutomatically(change.index, BASE));
    });
    if (success) this.wasReviewed = false;
    return success;
  }

  acceptRevisionForSide(side: Side): void {
    this.executeMergeCommand(() => {
      this.replaceWithSide(side);
      this.markReviewed();
    });
  }

  /**
   * "Accept Left / Right" inside a merge command: every change takes that
   * side, and the result becomes exactly that version (changes an ignore
   * policy hid, such as whitespace, included).
   */
  replaceWithSide(side: Side): void {
    this.resetAllChanges();
    this._replaceAllChanges(side);
    this.output.setText(this.contents[sideToThreeSide(side)]);
  }

  markReviewed(): void {
    this.wasReviewed = true;
  }

  /** Returns the new result line range, or null when nothing was applied. */
  resolveChangeAutomatically(index: number, side: ThreeSide): [number, number] | null {
    const change = this._changes[index];
    if (!this.canResolveChangeAutomatically(change.index, side)) return null;
    if (change.isConflict) {
      if (change.conflictType.resolutionStrategy !== "TEXT") return null;
      const newContent = this._resolveText(change);
      if (newContent === null) return null;
      return this._replaceWithNewContent(change.index, newContent);
    }
    const masterSide: Side = side === LEFT ? SIDE_LEFT : side === RIGHT ? SIDE_RIGHT : change.isChange(LEFT) ? SIDE_LEFT : SIDE_RIGHT;
    return this.replaceChange(change.index, masterSide, false);
  }

  /** TextAutoResolver.resolve: left / current result / right of a TEXT conflict. */
  private _resolveText(change: TextMergeChange): string | null {
    const text = (side: ThreeSide) =>
      getLinesContent(side === BASE ? this.output : this._sides[side], change.getStartLine(side), change.getEndLine(side));
    return tryResolveConflictText(text(LEFT), text(BASE), text(RIGHT));
  }

  /** Restores a change's base content and marks it unresolved. */
  resetResolvedChange(index: number, force = false): void {
    const change = this._changes[index];
    if (!force && !change.isResolved) return;
    const baseContent = getLines(this._sides[BASE], change.fragment.start[BASE], change.fragment.end[BASE]);
    this._replaceChangeLines(change.index, baseContent);
    change.resetState();
    this.invalidateChange(change.index);
  }

  private _replaceWithNewContent(index: number, newContent: string): [number, number] {
    this._replaceChangeLines(index, tokenizeLines(newContent));
    this.markChangeResolved(index);
    return [this.getLineStart(index), this.getLineEnd(index)];
  }

  /** Applies a side of a change to the result; returns the inserted line range. */
  replaceChange(index: number, side: Side, resolveChange: boolean): [number, number] | null {
    const change = this._changes[index];
    if (change.isSideResolved(side)) return null;
    if (!change.isSideChange(side)) {
      this.markChangeResolved(change.index);
      return null;
    }
    const sourceSide = sideToThreeSide(side);
    const oppositeSide = side === SIDE_LEFT ? RIGHT : LEFT;
    const newContent = getLines(this._sides[sourceSide], change.getStartLine(sourceSide), change.getEndLine(sourceSide));

    let newLineStart: number;
    if (change.isConflict) {
      if (change.isOnesideAppliedConflict) {
        newLineStart = this.getLineEnd(change.index);
        this._appendChangeLines(change.index, newContent);
      } else {
        this._replaceChangeLines(change.index, newContent);
        newLineStart = this.getLineStart(change.index);
      }
      if (resolveChange || change.getStartLine(oppositeSide) === change.getEndLine(oppositeSide)) {
        this.markChangeResolved(change.index);
      } else {
        change.markOnesideAppliedConflict();
        this._markChangeSideResolved(change, side);
      }
    } else {
      this._replaceChangeLines(change.index, newContent);
      newLineStart = this.getLineStart(change.index);
      this.markChangeResolved(change.index);
    }
    return [newLineStart, this.getLineEnd(change.index)];
  }

  resetAllChanges(): void {
    this._changes.forEach((change) => this.resetResolvedChange(change.index, true));
    this.output.setText(this.contents[1]);
  }

  private _replaceAllChanges(side: Side): void {
    this._changes.forEach((change) => this.replaceChange(change.index, side, true));
    this.chosenSide = side;
  }

  markAllChangesResolved(): void {
    this._changes.forEach((change) => this.markChangeResolved(change.index));
  }

  private _markChangeSideResolved(change: TextMergeChange, side: Side): void {
    if (change.isResolved) return;
    change.setResolved(side, true);
    this.invalidateChange(change.index);
  }

  markChangeResolved(index: number): void {
    const change = this._changes[index];
    if (change.isResolved) return;
    change.setResolved(SIDE_LEFT, true);
    change.setResolved(SIDE_RIGHT, true);
    this.invalidateChange(change.index);
  }

  canResolveChangeAutomatically(index: number, side: ThreeSide): boolean {
    if (this.fileConflictType === "MODIFIED_DELETED" || this.fileConflictType === "DELETED_MODIFIED") return false;
    const change = this._changes[index];
    if (change.isConflict) {
      return (
        side === BASE &&
        change.conflictType.canBeResolved() &&
        !change.isSideResolved(SIDE_LEFT) &&
        !change.isSideResolved(SIDE_RIGHT) &&
        (change.conflictType.resolutionStrategy !== "TEXT" || !this._isChangeRangeModified(change))
      );
    }
    return !change.isResolved && change.isChange(side) && !this._isChangeRangeModified(change);
  }

  private _isChangeRangeModified(change: TextMergeChange): boolean {
    const baseContent = getLinesContent(this._sides[BASE], change.fragment.start[BASE], change.fragment.end[BASE]);
    const resultContent = getLinesContent(this.output, change.resultStartLine, change.resultEndLine);
    return baseContent !== resultContent;
  }
}
