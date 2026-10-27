/**
 * The Conflicts dialog in IntelliJ's iterative flow
 * (MultipleFileMergeDialog + IterativeMergeFlowDelegate).
 */
import { fileTypeCodicon } from "../shared/fileIcons";
import type { ConflictsDialogFile, ConflictsDialogState } from "../../merge/protocol";
import { closePopup, escapeHtml, post, showPopup } from "./common";
import { descriptionHtml } from "./titles";

let state: ConflictsDialogState | null = null;
let selected = new Set<string>();
let anchor: string | null = null;
let hovered: string | null = null;
let root: HTMLElement;

/** ChangesComparator.getVirtualFileComparator: by name when flat, by path when grouped. */
function fileOrder(files: ConflictsDialogFile[], grouped: boolean): string[] {
  const name = (path: string) => path.slice(path.lastIndexOf("/") + 1);
  return files
    .map((file) => file.path)
    .sort((a, b) => (grouped ? a.localeCompare(b) : name(a).localeCompare(name(b)) || a.localeCompare(b)));
}

interface Row {
  kind: "group" | "dir" | "file";
  key: string;
  depth: number;
  label: string;
  file?: ConflictsDialogFile;
  count?: number;
  resolvedGroup?: boolean;
}

/** IterativeMergeFlowDelegate.buildTreeModel: Unresolved and Resolved groups. */
function buildRows(current: ConflictsDialogState): Row[] {
  const rows: Row[] = [];
  const unresolved = current.files.filter((file) => !file.resolved);
  const resolved = current.files.filter((file) => file.resolved);
  const addGroup = (files: ConflictsDialogFile[], isResolved: boolean) => {
    rows.push({ kind: "group", key: `group:${isResolved}`, depth: 0, label: isResolved ? "Resolved" : "Unresolved", count: files.length, resolvedGroup: isResolved });
    const order = fileOrder(files, current.groupByDirectory);
    const byPath = new Map(files.map((file) => [file.path, file]));
    if (!current.groupByDirectory) {
      for (const path of order) rows.push({ kind: "file", key: path, depth: 1, label: path, file: byPath.get(path) });
      return;
    }
    const byDir = new Map<string, string[]>();
    for (const path of order) {
      const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
      byDir.set(dir, [...(byDir.get(dir) ?? []), path]);
    }
    for (const dir of [...byDir.keys()].sort((a, b) => a.localeCompare(b))) {
      let depth = 1;
      if (dir) {
        rows.push({ kind: "dir", key: `dir:${isResolved}:${dir}`, depth, label: dir });
        depth = 2;
      }
      for (const path of byDir.get(dir)!) rows.push({ kind: "file", key: path, depth, label: path, file: byPath.get(path) });
    }
  };
  if (unresolved.length > 0) addGroup(unresolved, false);
  if (resolved.length > 0 || current.wasResolveAutomaticallyPressedOnce) addGroup(resolved, true);
  return rows;
}

function visibleFiles(): string[] {
  if (!state) return [];
  return buildRows(state).filter((row) => row.kind === "file").map((row) => row.key);
}

function selectedFiles(): ConflictsDialogFile[] {
  return state ? state.files.filter((file) => selected.has(file.path)) : [];
}

/** multiple.file.iterative.merge.tooltip */
function changesTooltip(file: ConflictsDialogFile): string {
  if (file.totalChanges === undefined || file.resolvedChanges === undefined) return file.path;
  const merged = file.resolvedChanges;
  if (merged === 0) return file.totalChanges === 1 ? "1 change" : `${file.totalChanges} changes`;
  return merged === 1 ? "1 change has been merged" : `${merged} changes have been merged`;
}

function render(): void {
  if (!state) return;
  const current = state;
  const files = visibleFiles();
  for (const path of [...selected]) if (!files.includes(path)) selected.delete(path);
  if (selected.size === 0 && files.length > 0) {
    selected.add(files[0]);
    anchor = files[0];
  }
  const enabled = !current.busy;
  const autoResolvable = current.files.some((file) => file.autoResolvable);
  const allFilesResolved = current.files.length > 0 && current.files.every((file) => file.resolved);
  const resolveEnabled = autoResolvable ? true
    : allFilesResolved ? false
      : !current.wasResolveAutomaticallyPressedOnce ? true
        : current.isResolveAutomaticallyPressed ? false
          : !current.resolvingConflicts;
  const reviewed = current.allFilesResolvedAndReviewed;
  const hadFocus = root.contains(document.activeElement) && document.activeElement?.classList.contains("cd-table");
  const scrollTop = root.querySelector(".cd-rows")?.scrollTop ?? 0;

  root.innerHTML = `
    <div class="cd-dialog">
      <div class="cd-description${reviewed ? " cd-description-success" : ""}">${reviewed ? '<span class="codicon codicon-pass-filled"></span>All conflicts have been resolved' : `<span>${descriptionHtml(current.description)}</span>`}</div>
      <div class="cd-toolbar">
        <button class="ig-button cd-resolve-auto" type="button" ${resolveEnabled && !current.resolvingConflicts ? "" : "disabled"}
          title="${current.resolvingConflicts ? "" : resolveEnabled ? "Apply all non-conflicting changes and resolve simple conflicts (ones that can be resolved through static analysis) across all files" : "There are no simple conflicts to resolve"}">
          <span class="codicon ${current.resolvingConflicts ? "codicon-loading codicon-modifier-spin" : "codicon-wand"}"></span>${current.resolvingConflicts ? "Resolving Conflicts…" : "Resolve All Simple Conflicts"}
        </button>
        <span class="cd-status${current.resolveStatus ? "" : " hidden"}">${escapeHtml(current.resolveStatus)}</span>
        <span class="cd-spacer"></span>
        <button class="ig-icon-button cd-view-options" type="button" title="View Options" aria-label="View Options"><span class="codicon codicon-eye"></span></button>
      </div>
      <div class="cd-table${enabled ? "" : " disabled"}" role="treegrid" aria-multiselectable="true" tabindex="0">
        <div class="cd-header" role="row">
          <span class="cd-col-name"></span>
          <span class="cd-col-side">${escapeHtml(current.yoursColumn)}</span>
          <span class="cd-col-side">${escapeHtml(current.theirsColumn)}</span>
        </div>
        <div class="cd-rows">
          ${buildRows(current).map(renderRow).join("")}
        </div>
      </div>
      <div class="cd-buttons">
        <span class="cd-spacer"></span>
        <button class="ig-button cd-close" type="button">Close</button>
        <button class="ig-button cd-finish${reviewed ? " ig-button-default" : ""}" type="button" ${enabled && current.canAcceptAndFinish ? "" : "disabled"}>Accept and Finish</button>
        <button class="ig-button cd-review ig-button-default${reviewed ? " hidden" : ""}" type="button" ${enabled ? "" : "disabled"}>Resolve Manually</button>
      </div>
    </div>`;
  const rows = root.querySelector<HTMLElement>(".cd-rows");
  if (rows) rows.scrollTop = scrollTop;
  updateInteractive();
  // Only a dialog that has the focus takes it: a hidden one would take it from the merge window.
  if (hadFocus || (document.activeElement === document.body && document.hasFocus())) root.querySelector<HTMLElement>(".cd-table")?.focus();
}

/** Selection, hover and the buttons that follow them, without rebuilding the rows. */
function updateInteractive(): void {
  if (!state) return;
  const enabled = !state.busy;
  root.querySelectorAll<HTMLElement>(".cd-file").forEach((element) => {
    const path = element.dataset.path!;
    const file = state!.files.find((candidate) => candidate.path === path);
    const isSelected = selected.has(path);
    element.classList.toggle("selected", isSelected);
    element.setAttribute("aria-selected", String(isSelected));
    // InlineButtonRenderer: the hovered row, or the only selected row when none is hovered.
    const inline = !!file && !file.resolved && enabled && (hovered !== null ? hovered === path : selected.size === 1 && isSelected);
    element.classList.toggle("inline-visible", inline);
  });
  const selection = selectedFiles();
  const review = root.querySelector<HTMLButtonElement>(".cd-review");
  if (review) review.textContent = selection.length > 0 && selection.every((file) => file.resolved) ? "Review Changes" : "Resolve Manually";
}

function renderRow(row: Row): string {
  const indent = `style="padding-left:${6 + row.depth * 18}px"`;
  if (row.kind === "group") {
    const icon = row.resolvedGroup ? "pass-filled cd-icon-resolved" : "remove cd-icon-unresolved";
    const count = row.count === 1 ? "1 file" : `${row.count} files`;
    return `<div class="cd-row cd-group" role="row" ${indent}><span class="cd-col-name"><span class="codicon codicon-${icon}"></span><span class="cd-group-label">${row.label}</span><span class="cd-count">${count}</span></span></div>`;
  }
  if (row.kind === "dir") {
    return `<div class="cd-row cd-dir" role="row" ${indent}><span class="cd-col-name"><span class="codicon codicon-folder"></span><span>${escapeHtml(row.label)}</span></span></div>`;
  }
  const file = row.file!;
  const name = file.path.slice(file.path.lastIndexOf("/") + 1);
  const dir = file.path.slice(0, file.path.length - name.length).replace(/\/$/, "");
  const grouped = state!.groupByDirectory;
  const modified = (file.resolvedChanges ?? 0) > 0;
  const badge = file.totalChanges !== undefined
    ? `<span class="cd-badge${modified ? " cd-badge-modified" : ""}">${file.resolvedChanges}/${file.totalChanges}</span>`
    : "";
  const side = (column: "yours" | "theirs", value: string) =>
    `<span class="cd-col-side"><span class="cd-side-label">${escapeHtml(value)}</span>${file.resolved ? "" : `<button class="cd-inline-accept" data-side="${column}" type="button" tabindex="-1">Accept</button>`}</span>`;
  return `<div class="cd-row cd-file" role="row" data-path="${escapeHtml(file.path)}" title="${escapeHtml(changesTooltip(file))}" ${indent}>
      <span class="cd-col-name"><span class="codicon codicon-${file.binary ? "file-binary" : fileTypeCodicon(name)}"></span><span class="cd-name">${escapeHtml(name)}</span>${badge}${dir && !grouped ? `<span class="cd-dir-hint">${escapeHtml(dir)}</span>` : ""}</span>
      ${side("yours", file.yours)}${side("theirs", file.theirs)}
    </div>`;
}

function order(): string[] {
  return visibleFiles();
}

function accept(side: "yours" | "theirs"): void {
  post({ type: "accept", paths: order().filter((path) => selected.has(path)), side });
}

function openMerge(): void {
  post({ type: "open-merge", selected: order().filter((path) => selected.has(path)), order: order() });
}

/** Event delegation on the root: rows are rebuilt on every state. */
function wire(): void {
  const fileRow = (event: Event) => (event.target as HTMLElement).closest<HTMLElement>(".cd-file");
  const usable = () => !!state && !state.busy;
  root.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    if (!state) return;
    const current = state;
    if (target.closest(".cd-resolve-auto")) post({ type: "resolve-automatically", order: order() });
    else if (target.closest(".cd-view-options")) {
      const rect = target.closest(".cd-view-options")!.getBoundingClientRect();
      showPopup(rect.left, rect.bottom + 2, [
        { label: "Group by directory", checked: current.groupByDirectory, action: () => post({ type: "group-by-directory", value: !current.groupByDirectory }) },
      ]);
    } else if (target.closest(".cd-close")) post({ type: "close" });
    else if (target.closest(".cd-finish")) post({ type: "accept-and-finish" });
    else if (target.closest(".cd-review")) {
      post({ type: "clear-resolve-status" });
      openMerge();
    } else if (target.closest(".cd-inline-accept") && usable()) {
      accept((target.closest<HTMLElement>(".cd-inline-accept")!.dataset.side) as "yours" | "theirs");
    }
  });
  root.addEventListener("mousedown", (event) => {
    const row = fileRow(event);
    if (!row || !usable()) return;
    const path = row.dataset.path!;
    const files = visibleFiles();
    if (event.button === 2 && selected.has(path)) return;
    if ((event.target as HTMLElement).closest(".cd-inline-accept")) {
      selected = new Set([path]);
      anchor = path;
    } else if (event.shiftKey && anchor) {
      const from = files.indexOf(anchor);
      const to = files.indexOf(path);
      selected = new Set(files.slice(Math.min(from, to), Math.max(from, to) + 1));
    } else if (event.metaKey || event.ctrlKey) {
      if (selected.has(path)) selected.delete(path);
      else selected.add(path);
      anchor = path;
    } else {
      selected = new Set([path]);
      anchor = path;
    }
    updateInteractive();
    root.querySelector<HTMLElement>(".cd-table")?.focus();
    event.preventDefault();
  });
  root.addEventListener("dblclick", (event) => {
    if (!fileRow(event) || !usable() || (event.target as HTMLElement).closest(".cd-inline-accept")) return;
    post({ type: "clear-resolve-status" });
    openMerge();
  });
  root.addEventListener("mouseover", (event) => {
    const path = fileRow(event)?.dataset.path ?? null;
    if (path === hovered) return;
    hovered = path;
    updateInteractive();
  });
  root.addEventListener("mouseleave", () => {
    hovered = null;
    updateInteractive();
  });
  root.addEventListener("contextmenu", (event) => {
    const row = fileRow(event);
    event.preventDefault();
    if (!row || !usable()) return;
    showContextMenu(event.clientX, event.clientY);
  });
  root.addEventListener("keydown", (event) => {
    if (!(event.target as HTMLElement).classList?.contains("cd-table") || !state) return;
    const files = visibleFiles();
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!usable()) return;
      const currentIndex = files.indexOf(anchor ?? files[0]);
      const next = files[Math.max(0, Math.min(files.length - 1, currentIndex + (event.key === "ArrowDown" ? 1 : -1)))];
      if (!next) return;
      if (event.shiftKey) selected.add(next);
      else selected = new Set([next]);
      anchor = next;
      updateInteractive();
      root.querySelector(`.cd-file[data-path="${CSS.escape(next)}"]`)?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter") {
      event.preventDefault();
      // The default button: Resolve Manually / Review Changes, or Accept and Finish once everything is reviewed.
      const button = root.querySelector<HTMLButtonElement>(state.allFilesResolvedAndReviewed ? ".cd-finish" : ".cd-review");
      if (button && !button.disabled) button.click();
    } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a") {
      event.preventDefault();
      selected = new Set(files);
      updateInteractive();
    } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      const row = root.querySelector<HTMLElement>(".cd-file.selected");
      if (row && usable()) {
        const rect = row.getBoundingClientRect();
        showContextMenu(rect.left + 24, rect.bottom);
      }
    }
  });
}

/** IterativeMergeFlowDelegate.installTableContextMenu. */
function showContextMenu(x: number, y: number): void {
  const current = state!;
  const selection = selectedFiles();
  const resolvedSelected = selection.some((file) => file.resolved);
  const revertable = selection.length > 0 && selection.every((file) => (file.resolvedChanges ?? 0) > 0);
  showPopup(x, y, [
    { label: `Accept ‘${current.yoursColumn}’`, disabled: resolvedSelected, action: () => accept("yours") },
    { label: `Accept ‘${current.theirsColumn}’`, disabled: resolvedSelected, action: () => accept("theirs") },
    { label: "", separator: true },
    { label: "Revert Conflict Resolution", icon: "discard", disabled: !revertable, action: () => post({ type: "revert", paths: selection.map((file) => file.path) }) },
  ]);
}

export function initConflictsDialog(container: HTMLElement): void {
  root = container;
  root.classList.add("cd-root");
  wire();
  // The table takes the focus once the dialog gets it (a first render without the focus skipped it).
  window.addEventListener("focus", () => {
    if (document.activeElement === document.body) root.querySelector<HTMLElement>(".cd-table")?.focus();
  });
  window.addEventListener("message", (event) => {
    const message = event.data;
    if (message?.type === "conflicts-state") {
      state = message.state;
      closePopup();
      render();
    }
  });
  render();
}

