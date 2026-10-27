/**
 * Messages between the extension and the merge webview (the Conflicts dialog
 * and the Merge Revisions window share one bundle).
 */
import type { FileConflictType, MergeModelSnapshot } from "./MergeModel";
import type { ComparisonPolicy } from "./mergeDiffAdapter";

// ── Conflicts dialog (MultipleFileMergeDialog, iterative flow) ──

export interface ConflictsDialogFile {
  path: string;
  /** GitMergeProvider status columns: "Modified" / "Deleted". */
  yours: string;
  theirs: string;
  /** Every change of the model is resolved: the file is in the Resolved group. */
  resolved: boolean;
  reviewed: boolean;
  /** The "resolved/all" badge, when the file has a model. */
  resolvedChanges?: number;
  totalChanges?: number;
  autoResolvable: boolean;
  binary: boolean;
}

export interface ConflictsDialogState {
  description: string;
  yoursColumn: string;
  theirsColumn: string;
  files: ConflictsDialogFile[];
  groupByDirectory: boolean;
  /** A merge window or an operation runs: the table is disabled. */
  busy: boolean;
  /** "Resolve All Simple Conflicts" is running. */
  resolvingConflicts: boolean;
  wasResolveAutomaticallyPressedOnce: boolean;
  isResolveAutomaticallyPressed: boolean;
  /** The status label after Resolve All Simple Conflicts ("" hides it). */
  resolveStatus: string;
  canAcceptAndFinish: boolean;
  allFilesResolvedAndReviewed: boolean;
}

/** An IntelliJ MessageDialogBuilder dialog the webview shows for the extension. */
export interface ConfirmRequest {
  id: number;
  title: string;
  message: string;
  yesText: string;
  noText: string;
  icon: "question" | "warning";
}

// ── Merge Revisions window (MergeThreesideViewer) ──

export interface MergeViewerSettings {
  ignorePolicy: ComparisonPolicy;
  /** HighlightPolicy.BY_WORD (true) or BY_LINE. */
  highlightWords: boolean;
  syncScroll: boolean;
  autoApplyNonConflicted: boolean;
  /** TextDiffSettings.isExpandByDefault off ("Collapse Unchanged Fragments", ToggleExpandByDefaultAction). */
  collapseUnchanged?: boolean;
}

export interface MergeViewerInit {
  /** Changes on every (re)initialization of the window. */
  sessionId: number;
  path: string;
  windowTitle: string;
  /** Pane titles: left (yours), center (result), right (theirs). */
  titles: [string, string, string];
  /** null: binary content (BinaryMergeTool). */
  texts: [string, string, string] | null;
  conflictType: FileConflictType;
  /** The model state to continue from (iterative flow). */
  snapshot: MergeModelSnapshot | null;
  /** Opened from the Conflicts dialog: Cancel is "Save and Close". */
  iterative: boolean;
  settings: MergeViewerSettings;
  /**
   * Git.Stage.Compare.Three.Versions: a read-only HEAD | Staged | Local diff
   * (SimpleThreesideDiffViewer) instead of a merge; no result is saved.
   */
  compare?: boolean;
  /** Left / right pane: has a "Show Details" link (GitDefaultMergeDialogCustomizer.getTitleWithShowDetailsAction). */
  details?: [boolean, boolean];
}

export type MergeResultKind = "CANCEL" | "LEFT" | "RIGHT" | "RESOLVED";

export type CompareContentsMode = "LEFT_MIDDLE" | "RIGHT_MIDDLE" | "LEFT_RIGHT" | "BASE_LEFT" | "BASE_RESULT" | "BASE_RIGHT";

export type MergeExtensionMessage =
  | { type: "conflicts-state"; state: ConflictsDialogState }
  | { type: "confirm"; request: ConfirmRequest }
  | { type: "viewer-init"; init: MergeViewerInit }
  /** Applying the result failed: the window stays open. */
  | { type: "viewer-finish-failed"; sessionId: number }
  /**
   * HEAD | Staged | Local: the staged (1) or local (2) version changed outside the window. `revision`
   * names this version: an edit made from it says so (viewer-compare-edit `base`), so that its write
   * can check the version still is what the edit was made from. A side with edits not saved keeps
   * them — unless `force` (Load File System Changes after a memory / disk conflict): then the side
   * becomes this version and what was typed there since is dropped.
   */
  | { type: "viewer-compare-update"; sessionId: number; side: 1 | 2; text: string; revision: number; force?: boolean }
  /**
   * HEAD | Staged | Local: the window is open but its versions are not read yet (LoadingDiffRequest,
   * "Loading..."): it waits for earlier writes of the file or for an operation on the repository.
   */
  | { type: "viewer-loading"; sessionId: number; message: string; detail: string }
  /**
   * HEAD | Staged | Local: the versions cannot be shown (ErrorDiffRequest), e.g. the staged content
   * of a file with unresolved conflicts; the window offers Close.
   */
  | { type: "viewer-error"; sessionId: number; message: string; detail: string }
  /**
   * HEAD | Staged | Local: writing these sides as sent in edit `version` failed; they stay modified,
   * and the window sends them again unless it sent a newer version of them since.
   */
  | { type: "viewer-compare-save-failed"; sessionId: number; version: number; sides: Array<1 | 2> }
  /**
   * HEAD | Staged | Local: the text these sides had in edit `version` is written (the index) and
   * saved (the file). Until the version that carried a side's last edit is confirmed, the side
   * stays modified in the window and no outside change replaces it.
   */
  | { type: "viewer-compare-saved"; sessionId: number; version: number; sides: Array<1 | 2> };

/**
 * HEAD | Staged | Local: for each side an edit carries, the version its text was made from — the
 * `revision` of the last outside version the window took (viewer-compare-update), 0 for the version
 * the window opened with. Since then the side only holds what was typed in the window.
 */
export interface CompareEditBase {
  1?: number;
  2?: number;
}

export type MergeWebviewMessage =
  | { type: "ready" }
  | { type: "confirm-result"; id: number; ok: boolean }
  // Conflicts dialog
  | { type: "accept"; paths: string[]; side: "yours" | "theirs" }
  | { type: "resolve-automatically"; order: string[] }
  | { type: "revert"; paths: string[] }
  | { type: "open-merge"; selected: string[]; order: string[] }
  | { type: "group-by-directory"; value: boolean }
  | { type: "close" }
  | { type: "accept-and-finish" }
  | { type: "clear-resolve-status" }
  // Merge window
  | { type: "viewer-state"; sessionId: number; snapshot: MergeModelSnapshot }
  | { type: "viewer-finish"; sessionId: number; result: MergeResultKind; snapshot: MergeModelSnapshot | null }
  | { type: "viewer-settings"; settings: MergeViewerSettings }
  | { type: "viewer-compare"; mode: CompareContentsMode; result: string }
  /**
   * HEAD | Staged | Local: the staged / local text was edited (written to the index / the file).
   * `version` grows with every message of the window; the extension confirms it (viewer-compare-saved).
   */
  | { type: "viewer-compare-edit"; sessionId: number; version: number; staged?: string; local?: string; base?: CompareEditBase }
  /** HEAD | Staged | Local while it is loading, or showing why it cannot: Cancel / Close (closes the window). */
  | { type: "viewer-cancel"; sessionId: number }
  /** "Show Details" of the left (0) or right (2) pane title. */
  | { type: "viewer-show-details"; side: 0 | 2 }
  /** HEAD | Staged | Local: Compare Contents of two sides (0 HEAD, 1 Staged, 2 Local). */
  | { type: "viewer-compare-sides"; sides: [number, number]; texts: [string, string, string] };
