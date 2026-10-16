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
}

export type MergeResultKind = "CANCEL" | "LEFT" | "RIGHT" | "RESOLVED";

export type CompareContentsMode = "LEFT_MIDDLE" | "RIGHT_MIDDLE" | "LEFT_RIGHT" | "BASE_LEFT" | "BASE_RESULT" | "BASE_RIGHT";

export type MergeExtensionMessage =
  | { type: "conflicts-state"; state: ConflictsDialogState }
  | { type: "confirm"; request: ConfirmRequest }
  | { type: "viewer-init"; init: MergeViewerInit }
  /** Applying the result failed: the window stays open. */
  | { type: "viewer-finish-failed"; sessionId: number };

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
  | { type: "viewer-compare"; mode: CompareContentsMode; result: string };
