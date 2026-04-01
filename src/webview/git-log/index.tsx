import {
  CommitInfo,
  BranchInfo,
  TagInfo,
  FileChange,
  LogFilter,
  BranchTreeNode,
} from "../shared/types";

const vscode = acquireVsCodeApi();

// ── State ──
let state = {
  commits: [] as CommitInfo[],
  branches: [] as BranchInfo[],
  tags: [] as TagInfo[],
  currentBranch: "",
  selectedCommit: null as CommitInfo | null,
  selectedFiles: [] as FileChange[],
  filter: { sortOrder: "topo" } as LogFilter,
  loading: false,
  hasMore: false,
  branchSearchText: "",
  // New state fields
  authors: [] as string[],
  selectedIndex: -1,
  branchesContaining: {} as Record<string, string[]>,
  fileViewMode: "tree" as "tree" | "flat",
  fileHistoryMode: false,
  fileHistoryFilePath: "",
};

// Module-level references for virtual scroll
let _scrollEl: HTMLElement | null = null;
let _contentEl: Element | null = null;
const ROW_HEIGHT = 28;

// ── Init ──
document.addEventListener("DOMContentLoaded", () => {
  render();
  vscode.postMessage({ type: "webview-ready" });
  vscode.postMessage({ type: "fetch-authors" });
});

window.addEventListener("message", (event) => {
  const msg = event.data;
  switch (msg.type) {
    case "git-log-loaded":
      state.commits = msg.commits;
      state.hasMore = msg.hasMore;
      render();
      break;
    case "branches-loaded":
      state.branches = msg.branches;
      state.tags = msg.tags;
      state.currentBranch = msg.current;
      renderBranchTree();
      break;
    case "commit-detail-loaded":
      state.selectedCommit = msg.commit;
      state.selectedFiles = msg.files;
      renderCommitDetail();
      break;
    case "loading":
      state.loading = msg.loading;
      renderLoading();
      break;
    case "error":
      showError(msg.message);
      break;
    case "authors-loaded":
      state.authors = msg.authors;
      updateAuthorDropdown();
      break;
    case "branches-containing-loaded":
      state.branchesContaining[msg.hash] = msg.branches;
      renderBranchesContaining();
      break;
    case "file-history-mode":
      state.fileHistoryMode = true;
      state.fileHistoryFilePath = msg.filePath;
      state.commits = msg.commits;
      state.hasMore = false;
      render();
      break;
    case "select-commit":
      selectCommit(msg.hash);
      break;
  }
});

// ── Graph Colors (IntelliJ-style) ──
const GRAPH_COLORS = [
  "#4a90d9", // blue
  "#7fb069", // green
  "#e07046", // orange
  "#c678dd", // purple
  "#e5c07b", // yellow
  "#56b6c2", // cyan
  "#e06c75", // red
  "#61afef", // light blue
];

// ── Render ──
function render(): void {
  const root = document.getElementById("root")!;
  root.innerHTML = `
    <div class="git-log-container">
      <div class="branch-panel" id="branch-panel">
        <div class="panel-header">
          <input type="text" class="search-input" id="branch-search"
            placeholder="Search branches..." value="${escapeHtml(state.branchSearchText)}">
        </div>
        <div class="branch-tree" id="branch-tree"></div>
      </div>
      <div class="resize-handle" id="resize-left"></div>
      <div class="commit-list-panel">
        ${renderFilterToolbar()}
        <div class="commit-list" id="commit-list"></div>
      </div>
      <div class="resize-handle" id="resize-right"></div>
      <div class="detail-panel" id="detail-panel">
        <div id="commit-detail" class="commit-detail">
          <div class="empty-state">Select a commit to view details</div>
        </div>
      </div>
    </div>
  `;

  setupBranchSearch();
  renderBranchTree();
  renderCommitList();
  setupResizeHandles();
}

function renderFilterToolbar(): string {
  if (state.fileHistoryMode) {
    return `
      <div class="filter-toolbar">
        <div class="file-history-banner">
          <span>History for: <strong>${escapeHtml(state.fileHistoryFilePath)}</strong></span>
          <button class="btn-link" id="btn-exit-file-history">× Exit File History</button>
        </div>
      </div>
    `;
  }
  return `
    <div class="filter-toolbar">
      <div class="filter-group">
        <input type="text" class="search-input filter-search" id="text-filter"
          placeholder="Text or hash" value="${escapeHtml(state.filter.text || "")}">
        <button class="filter-btn ${state.filter.textRegex ? "active" : ""}"
          id="btn-regex" title="Regex">.*</button>
        <button class="filter-btn ${state.filter.textCaseSensitive ? "active" : ""}"
          id="btn-case" title="Case Sensitive">Cc</button>
      </div>
      <div class="filter-group">
        <select class="filter-select" id="branch-filter">
          <option value="">All Branches</option>
          ${state.branches
            .filter((b) => !b.remote)
            .map(
              (b) =>
                `<option value="${escapeHtml(b.name)}" ${state.filter.branch === b.name ? "selected" : ""}>${escapeHtml(b.name)}</option>`,
            )
            .join("")}
        </select>
        <select class="filter-select" id="user-filter">
          <option value="">All Users</option>
          ${state.authors
            .map(
              (a) =>
                `<option value="${escapeHtml(a)}" ${state.filter.author === a ? "selected" : ""}>${escapeHtml(a)}</option>`,
            )
            .join("")}
        </select>
        <select class="filter-select" id="date-filter">
          <option value="">All Dates</option>
          <option value="today">Today</option>
          <option value="week">This Week</option>
          <option value="month">This Month</option>
        </select>
      </div>
      <div class="filter-group">
        <input type="text" class="search-input filter-search" id="paths-filter"
          placeholder="File path..." value="${escapeHtml((state.filter.paths && state.filter.paths[0]) || "")}">
      </div>
      <div class="filter-actions">
        <button class="filter-btn ${state.filter.sortOrder === "date" ? "active" : ""}"
          id="btn-sort" title="Toggle sort: ${state.filter.sortOrder === "date" ? "Date Order" : "Topo Order"}">⇅</button>
        <button class="icon-btn" id="btn-go-to-hash" title="Go to Hash">▶</button>
        <button class="icon-btn" id="btn-refresh" title="Refresh">↺</button>
      </div>
    </div>
  `;
}

function renderCommitList(): void {
  const container = document.getElementById("commit-list");
  if (!container) return;

  if (state.commits.length === 0 && !state.loading) {
    container.innerHTML = '<div class="empty-state">No commits found</div>';
    return;
  }

  // Virtual scroll container
  const totalHeight =
    state.commits.length * ROW_HEIGHT + (state.hasMore ? 36 : 0);
  container.innerHTML = `
    <div class="commit-list-header">
      <div class="col-graph">Graph</div>
      <div class="col-message">Message</div>
      <div class="col-author">Author</div>
      <div class="col-date">Date</div>
    </div>
    <div class="virtual-scroll" id="virtual-scroll" tabindex="0" style="height: calc(100% - 28px); overflow-y: auto;">
      <div class="scroll-content" style="height: ${totalHeight}px; position: relative;">
      </div>
    </div>
  `;

  _scrollEl = document.getElementById("virtual-scroll")!;
  _contentEl = _scrollEl.querySelector(".scroll-content")!;

  _scrollEl.addEventListener("scroll", () => renderVisible());

  // Keyboard navigation
  _scrollEl.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      const newIdx = Math.min(
        state.selectedIndex + 1,
        state.commits.length - 1,
      );
      if (newIdx >= 0 && newIdx !== state.selectedIndex) {
        selectCommit(state.commits[newIdx].hash);
        ensureRowVisible(newIdx);
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const newIdx = Math.max(state.selectedIndex - 1, 0);
      if (state.commits.length > 0 && newIdx !== state.selectedIndex) {
        selectCommit(state.commits[newIdx].hash);
        ensureRowVisible(newIdx);
      }
    }
  });

  renderVisible();

  // Setup filter handlers
  setupFilterHandlers();
}

function renderVisible(): void {
  if (!_scrollEl || !_contentEl) return;
  const scrollTop = _scrollEl.scrollTop;
  const viewHeight = _scrollEl.clientHeight;
  const startIdx = Math.floor(scrollTop / ROW_HEIGHT);
  const endIdx = Math.min(
    startIdx + Math.ceil(viewHeight / ROW_HEIGHT) + 5,
    state.commits.length,
  );

  const rows: string[] = [];
  for (let i = startIdx; i < endIdx; i++) {
    const commit = state.commits[i];
    const isSelected = state.selectedCommit?.hash === commit.hash;
    rows.push(renderCommitRow(commit, i, isSelected));
  }

  // Add "Load More" button if there are more commits
  if (state.hasMore) {
    const loadMoreY = state.commits.length * ROW_HEIGHT;
    rows.push(`
      <div class="load-more-row" style="position: absolute; top: ${loadMoreY}px; height: 36px; left: 0; right: 0;">
        <button class="btn-load-more" id="btn-load-more">Load More Commits...</button>
      </div>
    `);
  }

  _contentEl.innerHTML = rows.join("");

  // Load More click handler
  document.getElementById("btn-load-more")?.addEventListener("click", () => {
    vscode.postMessage({
      type: "fetch-more-log",
      offset: state.commits.length,
      filter: state.filter,
    });
  });

  // Attach click handlers
  _contentEl.querySelectorAll(".commit-row").forEach((row) => {
    row.addEventListener("click", () => {
      const hash = (row as HTMLElement).dataset.hash!;
      selectCommit(hash);
    });
    row.addEventListener("dblclick", () => {
      const hash = (row as HTMLElement).dataset.hash!;
      const filePath =
        state.selectedFiles.length > 0 ? state.selectedFiles[0].path : "";
      if (filePath) {
        vscode.postMessage({ type: "open-diff", hash, filePath });
      }
    });
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const hash = (row as HTMLElement).dataset.hash!;
      showCommitContextMenu(e as MouseEvent, hash);
    });
  });
}

function ensureRowVisible(index: number): void {
  if (!_scrollEl) return;
  const rowTop = index * ROW_HEIGHT;
  const rowBottom = rowTop + ROW_HEIGHT;
  const viewTop = _scrollEl.scrollTop;
  const viewBottom = viewTop + _scrollEl.clientHeight;
  if (rowTop < viewTop) {
    _scrollEl.scrollTop = rowTop;
  } else if (rowBottom > viewBottom) {
    _scrollEl.scrollTop = rowBottom - _scrollEl.clientHeight;
  }
}

function renderRefTags(refs: import("../shared/types").RefTag[]): string {
  // Group local and remote refs to detect combined display (e.g. "⑂ origin & branch")
  const localRefs = refs.filter((r) => r.type === "local");
  const remoteRefs = refs.filter((r) => r.type === "remote");
  const otherRefs = refs.filter((r) => r.type === "head" || r.type === "tag");

  const used = new Set<string>();
  const tags: string[] = [];

  // HEAD first
  for (const ref of otherRefs) {
    if (ref.type === "head") {
      tags.push(
        `<span class="ref-tag ref-head">${escapeHtml(ref.name)}</span>`,
      );
    }
  }

  // Combined local + remote
  for (const local of localRefs) {
    const matchingRemote = remoteRefs.find(
      (r) => r.name.endsWith("/" + local.name) && !used.has(r.name),
    );
    if (matchingRemote) {
      used.add(matchingRemote.name);
      const remoteName = matchingRemote.remote || "origin";
      tags.push(
        `<span class="ref-tag ref-combined">⑂ ${escapeHtml(remoteName)} &amp; ${escapeHtml(local.name)}</span>`,
      );
    } else {
      tags.push(
        `<span class="ref-tag ref-local">⑂ ${escapeHtml(local.name)}</span>`,
      );
    }
  }

  // Remaining remotes
  for (const remote of remoteRefs) {
    if (!used.has(remote.name)) {
      tags.push(
        `<span class="ref-tag ref-remote">${escapeHtml(remote.name)}</span>`,
      );
    }
  }

  // Tags
  for (const ref of otherRefs) {
    if (ref.type === "tag") {
      tags.push(
        `<span class="ref-tag ref-tag-label">▷ ${escapeHtml(ref.name)}</span>`,
      );
    }
  }

  return tags.join("");
}

function renderCommitRow(
  commit: CommitInfo,
  _index: number,
  isSelected: boolean,
): string {
  const ROW_HEIGHT = 28;
  const y = _index * ROW_HEIGHT;

  // Render graph columns
  const graphWidth = (commit.graphColumns?.length || 1) * 16;
  let graphSvg = "";
  if (commit.graphColumns) {
    const cols: string[] = [];
    commit.graphColumns.forEach((col, i) => {
      const x = i * 16 + 8;
      const color = GRAPH_COLORS[col.color % GRAPH_COLORS.length];
      switch (col.type) {
        case "commit":
          cols.push(`<circle cx="${x}" cy="14" r="4" fill="${color}" />`);
          cols.push(
            `<line x1="${x}" y1="0" x2="${x}" y2="10" stroke="${color}" stroke-width="2" />`,
          );
          cols.push(
            `<line x1="${x}" y1="18" x2="${x}" y2="28" stroke="${color}" stroke-width="2" />`,
          );
          break;
        case "pass-through":
          cols.push(
            `<line x1="${x}" y1="0" x2="${x}" y2="28" stroke="${color}" stroke-width="2" />`,
          );
          break;
        case "merge-right":
        case "merge-left": {
          const commitX = (commit.graphLane || 0) * 16 + 8;
          cols.push(
            `<line x1="${x}" y1="0" x2="${x}" y2="14" stroke="${color}" stroke-width="2" />`,
          );
          cols.push(
            `<line x1="${x}" y1="14" x2="${commitX}" y2="14" stroke="${color}" stroke-width="2" />`,
          );
          break;
        }
        case "fork-left":
        case "fork-right": {
          const commitX2 = (commit.graphLane || 0) * 16 + 8;
          cols.push(
            `<line x1="${commitX2}" y1="14" x2="${x}" y2="28" stroke="${color}" stroke-width="2" />`,
          );
          cols.push(
            `<line x1="${x}" y1="28" x2="${x}" y2="28" stroke="${color}" stroke-width="2" />`,
          );
          break;
        }
      }
    });
    graphSvg = `<svg class="graph-svg" width="${graphWidth}" height="28">${cols.join("")}</svg>`;
  }

  // Render ref tags with combined remote/local display
  const refTags = renderRefTags(commit.refs);

  const date = formatDate(commit.authorTimestamp);

  return `
    <div class="commit-row ${isSelected ? "selected" : ""}"
      data-hash="${commit.hash}"
      style="position: absolute; top: ${y}px; height: 28px; left: 0; right: 0;">
      <div class="col-graph" style="min-width: ${Math.max(graphWidth, 50)}px">${graphSvg}</div>
      <div class="col-message">
        ${refTags}
        <span class="commit-subject" title="${escapeHtml(commit.subject)}">${escapeHtml(commit.subject)}</span>
      </div>
      <div class="col-author" title="${escapeHtml(commit.authorName)}">${escapeHtml(commit.authorName)}</div>
      <div class="col-date">${date}</div>
    </div>
  `;
}

function renderBranchTree(): void {
  const container = document.getElementById("branch-tree");
  if (!container) return;

  const tree = buildBranchTree();
  container.innerHTML = tree.map((node) => renderTreeNode(node, 0)).join("");

  container.querySelectorAll(".tree-node-label").forEach((el) => {
    el.addEventListener("click", () => {
      const name = (el as HTMLElement).dataset.branch;
      const nodeType = (el as HTMLElement).dataset.nodeType;
      if (name && nodeType !== "group") {
        state.filter.branch = name === "__all__" ? undefined : name;
        vscode.postMessage({ type: "fetch-log", filter: state.filter });
      }
    });
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const name = (el as HTMLElement).dataset.branch;
      const nodeType = (el as HTMLElement).dataset.nodeType;
      if (name && name !== "__all__" && nodeType !== "group") {
        showBranchContextMenu(e as MouseEvent, name);
      }
    });
  });

  container.querySelectorAll(".tree-toggle").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const parent = (el as HTMLElement).closest(".tree-node")!;
      const isNowCollapsed = parent.classList.toggle("collapsed");
      // Update toggle arrow
      el.textContent = isNowCollapsed ? "▶" : "▼";
      // Update folder icon if this is a group node
      const folderIcon = parent.querySelector(".group-icon");
      if (folderIcon) {
        folderIcon.textContent = isNowCollapsed ? "📁" : "📂";
      }
      const children = parent.nextElementSibling;
      if (children?.classList.contains("tree-children")) {
        children.classList.toggle("hidden", isNowCollapsed);
      }
    });
  });
}

function buildBranchTree(): BranchTreeNode[] {
  const tree: BranchTreeNode[] = [];
  const searchText = state.branchSearchText.toLowerCase();

  // HEAD
  tree.push({
    name: `HEAD (${state.currentBranch})`,
    fullPath: "__all__",
    type: "head",
  });

  // Local branches
  const localBranches = state.branches.filter((b) => !b.remote);
  const localFiltered = searchText
    ? localBranches.filter((b) => b.name.toLowerCase().includes(searchText))
    : localBranches;

  const localGroup = buildGroupedNodes(localFiltered, "local");
  tree.push({
    name: "Local",
    fullPath: "local",
    type: "group",
    children: localGroup,
    expanded: true,
  });

  // Remote branches
  const remoteBranches = state.branches.filter((b) => !!b.remote);
  const remoteFiltered = searchText
    ? remoteBranches.filter((b) => b.name.toLowerCase().includes(searchText))
    : remoteBranches;

  const remoteGroup = buildGroupedNodes(remoteFiltered, "remote");
  tree.push({
    name: "Remote",
    fullPath: "remote",
    type: "group",
    children: remoteGroup,
    expanded: false,
  });

  // Tags
  const tagsFiltered = searchText
    ? state.tags.filter((t) => t.name.toLowerCase().includes(searchText))
    : state.tags;

  tree.push({
    name: "Tags",
    fullPath: "tags",
    type: "group",
    children: tagsFiltered.map((t) => ({
      name: t.name,
      fullPath: t.name,
      type: "tag" as const,
      tag: t,
    })),
    expanded: false,
  });

  return tree;
}

function buildGroupedNodes(
  branches: BranchInfo[],
  type: "local" | "remote",
): BranchTreeNode[] {
  // Group by prefix (e.g., feature/xxx → feature group)
  const groups = new Map<string, BranchInfo[]>();
  const ungrouped: BranchInfo[] = [];

  for (const branch of branches) {
    const name =
      type === "remote" ? branch.name.replace(/^[^/]+\//, "") : branch.name;
    const slashIdx = name.indexOf("/");
    if (slashIdx !== -1) {
      const prefix = name.substring(0, slashIdx);
      if (!groups.has(prefix)) {
        groups.set(prefix, []);
      }
      groups.get(prefix)!.push(branch);
    } else {
      ungrouped.push(branch);
    }
  }

  const nodes: BranchTreeNode[] = [];

  // Add ungrouped first
  for (const b of ungrouped) {
    nodes.push({
      name: b.name,
      fullPath: b.name,
      type,
      branch: b,
    });
  }

  // Add groups
  for (const [prefix, groupBranches] of groups) {
    nodes.push({
      name: prefix,
      fullPath: prefix,
      type: "group",
      children: groupBranches.map((b) => ({
        name: b.name.substring(prefix.length + 1),
        fullPath: b.name,
        type,
        branch: b,
      })),
      expanded: false,
    });
  }

  return nodes;
}

function renderTreeNode(node: BranchTreeNode, depth: number): string {
  const indent = depth * 16;
  const hasChildren = node.children && node.children.length > 0;
  const isCollapsed = !node.expanded && hasChildren;
  const isCurrent = node.branch?.current;

  let icon = "";
  switch (node.type) {
    case "head":
      icon = '<span class="tree-icon head-icon">●</span>';
      break;
    case "local":
      icon = '<span class="tree-icon branch-icon">⑂</span>';
      break;
    case "remote":
      icon = '<span class="tree-icon remote-icon">🌐</span>';
      break;
    case "tag":
      icon = '<span class="tree-icon tag-icon">◇</span>';
      break;
    case "group":
      icon = `<span class="tree-icon group-icon">${isCollapsed ? "📁" : "📂"}</span>`;
      break;
  }

  const aheadBadge = node.branch?.ahead
    ? `<span class="ahead-badge">↑ ${node.branch.ahead}</span>`
    : "";
  const behindBadge = node.branch?.behind
    ? `<span class="behind-badge">↓ ${node.branch.behind}</span>`
    : "";

  let html = `
    <div class="tree-node ${isCollapsed ? "collapsed" : ""}" style="padding-left: ${indent}px;">
      ${hasChildren ? `<span class="tree-toggle">${isCollapsed ? "▶" : "▼"}</span>` : '<span class="tree-spacer"></span>'}
      <span class="tree-node-label ${isCurrent ? "current-branch" : ""}"
        data-branch="${escapeHtml(node.fullPath)}"
        data-node-type="${node.type}">
        ${icon}
        <span class="tree-node-name">${escapeHtml(node.name)}</span>
        ${aheadBadge}${behindBadge}
      </span>
    </div>
  `;

  if (hasChildren) {
    html += `<div class="tree-children ${isCollapsed ? "hidden" : ""}">`;
    for (const child of node.children!) {
      html += renderTreeNode(child, depth + 1);
    }
    html += "</div>";
  }

  return html;
}

function renderCommitDetail(): void {
  const container = document.getElementById("commit-detail");
  if (!container || !state.selectedCommit) return;

  const commit = state.selectedCommit;
  const files = state.selectedFiles;

  // Build file tree
  const fileTree = buildFileTree(files);

  container.innerHTML = `
    <div class="detail-meta">
      <div class="detail-subject">${escapeHtml(commit.subject)}</div>
      ${commit.body ? `<div class="detail-body">${escapeHtml(commit.body)}</div>` : ""}
      <div class="detail-info">
        <span class="detail-hash" title="Click to copy" id="copy-hash">${commit.shortHash}</span>
        <span class="detail-author">${escapeHtml(commit.authorName)} &lt;${escapeHtml(commit.authorEmail)}&gt;</span>
        <span class="detail-date">on ${formatDateFull(commit.authorTimestamp)}</span>
        ${
          commit.authorTimestamp !== commit.commitTimestamp
            ? `<div class="detail-commit-date">committed on ${formatDateFull(commit.commitTimestamp)}</div>`
            : ""
        }
      </div>
      <div class="detail-refs">
        ${commit.refs
          .map((ref) => {
            let cls = "ref-tag";
            switch (ref.type) {
              case "head":
                cls += " ref-head";
                break;
              case "local":
                cls += " ref-local";
                break;
              case "remote":
                cls += " ref-remote";
                break;
              case "tag":
                cls += " ref-tag-label";
                break;
            }
            return `<span class="${cls}">${escapeHtml(ref.name)}</span>`;
          })
          .join("")}
      </div>
      ${
        commit.parents.length > 0
          ? `<div class="detail-parents">Parent: ${commit.parents
              .map(
                (p) =>
                  `<span class="parent-link" data-hash="${p}">${p.substring(0, 8)}</span>`,
              )
              .join(", ")}</div>`
          : ""
      }
      <div id="branches-containing"></div>
    </div>
    <div class="detail-files">
      <div class="files-header">
        <span class="files-title">Changed Files (${files.length})</span>
        <div class="files-toolbar">
          <button class="icon-btn ${state.fileViewMode === "tree" ? "active" : ""}" id="btn-tree-view" title="Tree view">🌲</button>
          <button class="icon-btn ${state.fileViewMode === "flat" ? "active" : ""}" id="btn-flat-view" title="Flat view">☰</button>
        </div>
      </div>
      <div class="file-tree" id="file-tree">
        ${state.fileViewMode === "tree" ? renderFileTree(fileTree, 0) : renderFlatFileList(files)}
      </div>
    </div>
  `;

  // Setup handlers
  document.getElementById("copy-hash")?.addEventListener("click", () => {
    vscode.postMessage({ type: "copy-to-clipboard", text: commit.hash });
  });

  container.querySelectorAll(".parent-link").forEach((el) => {
    el.addEventListener("click", () => {
      const hash = (el as HTMLElement).dataset.hash!;
      selectCommit(hash);
    });
  });

  container.querySelectorAll(".tree-dir .tree-toggle").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const dir = (el as HTMLElement).closest(".tree-dir")!;
      const children = dir.nextElementSibling;
      if (children?.classList.contains("tree-children")) {
        children.classList.toggle("hidden");
        el.textContent = children.classList.contains("hidden") ? "▶" : "▼";
      }
    });
  });

  container.querySelectorAll(".file-node").forEach((el) => {
    el.addEventListener("click", () => {
      const filePath = (el as HTMLElement).dataset.path!;
      vscode.postMessage({
        type: "open-diff",
        hash: commit.hash,
        filePath,
      });
    });
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const filePath = (el as HTMLElement).dataset.path!;
      showFileContextMenu(e as MouseEvent, commit.hash, filePath);
    });
  });

  // Tree / Flat toggle
  document.getElementById("btn-tree-view")?.addEventListener("click", () => {
    state.fileViewMode = "tree";
    renderCommitDetail();
  });
  document.getElementById("btn-flat-view")?.addEventListener("click", () => {
    state.fileViewMode = "flat";
    renderCommitDetail();
  });

  // Render branches containing if available
  renderBranchesContaining();
}

interface FileTreeNode {
  name: string;
  path: string;
  isDir: boolean;
  children: FileTreeNode[];
  file?: FileChange;
  fileCount: number;
}

function buildFileTree(files: FileChange[]): FileTreeNode[] {
  const root: FileTreeNode = {
    name: "",
    path: "",
    isDir: true,
    children: [],
    fileCount: 0,
  };

  for (const file of files) {
    const parts = file.path.split("/");
    let current = root;
    let pathSoFar = "";

    for (let i = 0; i < parts.length; i++) {
      pathSoFar += (i > 0 ? "/" : "") + parts[i];
      const isLast = i === parts.length - 1;

      if (isLast) {
        current.children.push({
          name: parts[i],
          path: file.path,
          isDir: false,
          children: [],
          file,
          fileCount: 0,
        });
      } else {
        let existing = current.children.find(
          (c) => c.name === parts[i] && c.isDir,
        );
        if (!existing) {
          existing = {
            name: parts[i],
            path: pathSoFar,
            isDir: true,
            children: [],
            fileCount: 0,
          };
          current.children.push(existing);
        }
        current = existing;
      }
    }
  }

  // Compute file counts
  function countFiles(node: FileTreeNode): number {
    if (!node.isDir) return 1;
    node.fileCount = node.children.reduce((sum, c) => sum + countFiles(c), 0);
    return node.fileCount;
  }
  countFiles(root);

  // Collapse single-child directories
  function collapse(nodes: FileTreeNode[]): FileTreeNode[] {
    return nodes.map((node) => {
      if (node.isDir && node.children.length === 1 && node.children[0].isDir) {
        const child = node.children[0];
        return collapse([
          {
            ...child,
            name: `${node.name}/${child.name}`,
            fileCount: child.fileCount,
          },
        ])[0];
      }
      if (node.isDir) {
        node.children = collapse(node.children);
      }
      return node;
    });
  }

  return collapse(root.children);
}

function renderFileTree(nodes: FileTreeNode[], depth: number): string {
  return nodes
    .map((node) => {
      const indent = depth * 16;
      if (node.isDir) {
        return `
        <div class="tree-dir" style="padding-left: ${indent}px;">
          <span class="tree-toggle">▼</span>
          <span class="dir-icon">📁</span>
          <span class="dir-name">${escapeHtml(node.name)}</span>
          <span class="file-count">${node.fileCount} file${node.fileCount > 1 ? "s" : ""}</span>
        </div>
        <div class="tree-children">${renderFileTree(node.children, depth + 1)}</div>
      `;
      }
      const statusClass = `file-status-${node.file?.status || "modified"}`;
      return `
      <div class="file-node ${statusClass}" style="padding-left: ${indent}px;"
        data-path="${escapeHtml(node.path)}">
        <span class="file-icon">${getFileIcon(node.name)}</span>
        <span class="file-name">${escapeHtml(node.name)}</span>
      </div>
    `;
    })
    .join("");
}

// ── Context Menus ──

function showCommitContextMenu(e: MouseEvent, hash: string): void {
  removeContextMenu();
  const commit = state.commits.find((c) => c.hash === hash);
  if (!commit) return;

  const items = [
    {
      label: "Copy Commit Hash",
      action: () =>
        vscode.postMessage({ type: "copy-to-clipboard", text: hash }),
    },
    {
      label: "Copy Revision Number",
      action: () =>
        vscode.postMessage({
          type: "copy-to-clipboard",
          text: commit.shortHash,
        }),
    },
    {
      label: "Copy Commit Message",
      action: () =>
        vscode.postMessage({ type: "copy-to-clipboard", text: commit.subject }),
    },
    { label: "─", action: () => {} },
    {
      label: "Compare with Local",
      action: () => {
        if (state.selectedFiles.length > 0) {
          vscode.postMessage({
            type: "diff-with-local",
            hash,
            filePath: state.selectedFiles[0].path,
          });
        } else {
          alert("Please select a file first");
        }
      },
    },
    { label: "─", action: () => {} },
    {
      label: "Create Branch from Here...",
      action: () =>
        vscode.postMessage({ type: "new-branch-from-commit", from: hash }),
    },
    {
      label: "Checkout This Commit",
      action: () => vscode.postMessage({ type: "checkout-branch", name: hash }),
    },
    { label: "─", action: () => {} },
    {
      label: "Cherry-Pick",
      action: () => vscode.postMessage({ type: "cherry-pick", hash }),
    },
    {
      label: "Revert Commit",
      action: () => vscode.postMessage({ type: "revert-commit", hash }),
    },
    { label: "─", action: () => {} },
    {
      label: "Reset Current Branch → Soft",
      action: () =>
        vscode.postMessage({ type: "reset-to-commit", hash, mode: "soft" }),
    },
    {
      label: "Reset Current Branch → Mixed",
      action: () =>
        vscode.postMessage({ type: "reset-to-commit", hash, mode: "mixed" }),
    },
    {
      label: "Reset Current Branch → Hard",
      action: () =>
        vscode.postMessage({ type: "reset-to-commit", hash, mode: "hard" }),
    },
    { label: "─", action: () => {} },
    {
      label: "Create Tag...",
      action: () => vscode.postMessage({ type: "new-tag-at-commit", hash }),
    },
  ];

  showContextMenu(e.clientX, e.clientY, items);
}

function showBranchContextMenu(e: MouseEvent, branchName: string): void {
  removeContextMenu();
  const items = [
    {
      label: "Checkout",
      action: () =>
        vscode.postMessage({ type: "checkout-branch", name: branchName }),
    },
    {
      label: `New Branch from '${branchName}'...`,
      action: () =>
        vscode.postMessage({
          type: "new-branch-from-branch",
          from: branchName,
        }),
    },
    { label: "─", action: () => {} },
    {
      label: "Rename Branch...",
      action: () =>
        vscode.postMessage({ type: "rename-branch-dialog", name: branchName }),
    },
    {
      label: "Merge into Current",
      action: () => {
        if (confirm(`Merge '${branchName}' into current branch?`)) {
          vscode.postMessage({ type: "merge-branch", name: branchName });
        }
      },
    },
    {
      label: "Rebase Current onto This",
      action: () => {
        if (confirm(`Rebase current branch onto '${branchName}'?`)) {
          vscode.postMessage({ type: "rebase-onto", name: branchName });
        }
      },
    },
    { label: "─", action: () => {} },
    {
      label: "Compare with Current",
      action: () =>
        vscode.postMessage({ type: "compare-with-current", name: branchName }),
    },
    {
      label: "Push Branch",
      action: () =>
        vscode.postMessage({
          type: "push-branch",
          name: branchName,
          remote: "origin",
          force: false,
          setUpstream: false,
        }),
    },
    {
      label: "Set as Upstream",
      action: () =>
        vscode.postMessage({
          type: "set-upstream",
          branch: branchName,
          upstream: "origin/" + branchName,
        }),
    },
    { label: "─", action: () => {} },
    {
      label: "Delete Branch",
      action: () =>
        vscode.postMessage({
          type: "delete-branch",
          name: branchName,
          force: false,
        }),
    },
  ];
  showContextMenu(e.clientX, e.clientY, items);
}

function showContextMenu(
  x: number,
  y: number,
  items: { label: string; action: () => void }[],
): void {
  const menu = document.createElement("div");
  menu.className = "context-menu";
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;

  for (const item of items) {
    if (item.label === "─") {
      const sep = document.createElement("div");
      sep.className = "context-menu-separator";
      menu.appendChild(sep);
    } else {
      const el = document.createElement("div");
      el.className = "context-menu-item";
      el.textContent = item.label;
      el.addEventListener("click", () => {
        removeContextMenu();
        item.action();
      });
      menu.appendChild(el);
    }
  }

  document.body.appendChild(menu);
  document.addEventListener("click", removeContextMenu, { once: true });
}

function removeContextMenu(): void {
  document.querySelector(".context-menu")?.remove();
}

// ── Filter Handlers ──

function setupFilterHandlers(): void {
  document.getElementById("text-filter")?.addEventListener(
    "input",
    debounce((e: Event) => {
      state.filter.text = (e.target as HTMLInputElement).value || undefined;
      vscode.postMessage({ type: "fetch-log", filter: state.filter });
    }, 500),
  );

  document.getElementById("btn-regex")?.addEventListener("click", () => {
    state.filter.textRegex = !state.filter.textRegex;
    vscode.postMessage({ type: "fetch-log", filter: state.filter });
    render();
  });

  document.getElementById("btn-case")?.addEventListener("click", () => {
    state.filter.textCaseSensitive = !state.filter.textCaseSensitive;
    vscode.postMessage({ type: "fetch-log", filter: state.filter });
    render();
  });

  document.getElementById("branch-filter")?.addEventListener("change", (e) => {
    state.filter.branch = (e.target as HTMLSelectElement).value || undefined;
    vscode.postMessage({ type: "fetch-log", filter: state.filter });
  });

  document.getElementById("user-filter")?.addEventListener("change", (e) => {
    state.filter.author = (e.target as HTMLSelectElement).value || undefined;
    vscode.postMessage({ type: "fetch-log", filter: state.filter });
  });

  document.getElementById("paths-filter")?.addEventListener(
    "input",
    debounce((e: Event) => {
      const value = (e.target as HTMLInputElement).value;
      state.filter.paths = value ? [value] : undefined;
      vscode.postMessage({ type: "fetch-log", filter: state.filter });
    }, 500),
  );

  document.getElementById("date-filter")?.addEventListener("change", (e) => {
    const val = (e.target as HTMLSelectElement).value;
    const now = new Date();
    switch (val) {
      case "today":
        state.filter.dateFrom = new Date(
          now.getFullYear(),
          now.getMonth(),
          now.getDate(),
        ).toISOString();
        break;
      case "week": {
        const d = new Date(now);
        d.setDate(d.getDate() - 7);
        state.filter.dateFrom = d.toISOString();
        break;
      }
      case "month": {
        const d = new Date(now);
        d.setMonth(d.getMonth() - 1);
        state.filter.dateFrom = d.toISOString();
        break;
      }
      default:
        state.filter.dateFrom = undefined;
    }
    vscode.postMessage({ type: "fetch-log", filter: state.filter });
  });

  document.getElementById("btn-refresh")?.addEventListener("click", () => {
    vscode.postMessage({ type: "refresh" });
  });

  document.getElementById("btn-sort")?.addEventListener("click", () => {
    state.filter.sortOrder =
      state.filter.sortOrder === "date" ? "topo" : "date";
    vscode.postMessage({ type: "fetch-log", filter: state.filter });
    render();
  });

  document.getElementById("btn-go-to-hash")?.addEventListener("click", () => {
    const hashInput = prompt("Enter commit hash:");
    if (hashInput && hashInput.trim()) {
      vscode.postMessage({ type: "go-to-hash", hash: hashInput.trim() });
    }
  });

  // File history exit button
  document
    .getElementById("btn-exit-file-history")
    ?.addEventListener("click", () => {
      state.fileHistoryMode = false;
      state.fileHistoryFilePath = "";
      vscode.postMessage({ type: "fetch-log", filter: state.filter });
    });
}

function setupBranchSearch(): void {
  document.getElementById("branch-search")?.addEventListener("input", (e) => {
    state.branchSearchText = (e.target as HTMLInputElement).value;
    renderBranchTree();
  });
}

// ── Resize Handles ──

function setupResizeHandles(): void {
  const leftHandle = document.getElementById("resize-left");
  const rightHandle = document.getElementById("resize-right");
  const branchPanel = document.getElementById("branch-panel");
  const detailPanel = document.getElementById("detail-panel");

  if (leftHandle && branchPanel) {
    setupResize(leftHandle, branchPanel, "width", 100, 400);
  }
  if (rightHandle && detailPanel) {
    setupResize(rightHandle, detailPanel, "width", 200, 600, true);
  }
}

function setupResize(
  handle: HTMLElement,
  panel: HTMLElement,
  prop: string,
  min: number,
  max: number,
  reverse = false,
): void {
  let startX: number;
  let startWidth: number;

  handle.addEventListener("mousedown", (e: MouseEvent) => {
    startX = e.clientX;
    startWidth = panel.getBoundingClientRect().width;
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    document.body.style.cursor = "col-resize";
    e.preventDefault();
  });

  function onMouseMove(e: MouseEvent) {
    const delta = reverse ? startX - e.clientX : e.clientX - startX;
    const newWidth = Math.max(min, Math.min(max, startWidth + delta));
    panel.style.width = `${newWidth}px`;
    panel.style.minWidth = `${newWidth}px`;
    panel.style.maxWidth = `${newWidth}px`;
  }

  function onMouseUp() {
    document.removeEventListener("mousemove", onMouseMove);
    document.removeEventListener("mouseup", onMouseUp);
    document.body.style.cursor = "";
  }
}

// ── Helpers ──

function selectCommit(hash: string): void {
  const commit = state.commits.find((c) => c.hash === hash);
  if (commit) {
    state.selectedCommit = commit;
    state.selectedIndex = state.commits.indexOf(commit);
    vscode.postMessage({ type: "fetch-commit-detail", hash });
    vscode.postMessage({ type: "fetch-branches-containing", hash });
    // Re-render visible rows to update selection without rebuilding entire list
    renderVisible();
  }
}

function formatDate(timestamp: number): string {
  const date = new Date(timestamp * 1000);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
  const time = `${date.getHours().toString().padStart(2, "0")}:${date.getMinutes().toString().padStart(2, "0")}`;

  if (diffDays === 0) return `Today ${time}`;
  if (diffDays === 1) return `Yesterday ${time}`;
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} ${time}`;
}

function formatDateFull(timestamp: number): string {
  const date = new Date(timestamp * 1000);
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} at ${date.getHours().toString().padStart(2, "0")}:${date.getMinutes().toString().padStart(2, "0")}`;
}

function getFileIcon(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "ts":
    case "tsx":
      return "📘";
    case "js":
    case "jsx":
      return "📒";
    case "dart":
      return "🔵";
    case "json":
      return "📋";
    case "md":
      return "📝";
    case "css":
    case "scss":
      return "🎨";
    case "html":
      return "🌐";
    case "svg":
      return "🖼️";
    case "yaml":
    case "yml":
      return "⚙️";
    default:
      return "📄";
  }
}

function escapeHtml(text: string): string {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML.replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function showError(message: string): void {
  const root = document.getElementById("root");
  if (root) {
    const errEl = document.createElement("div");
    errEl.className = "error-toast";
    errEl.textContent = message;
    root.appendChild(errEl);
    setTimeout(() => errEl.remove(), 5000);
  }
}

function renderLoading(): void {
  const existing = document.querySelector(".loading-bar");
  if (state.loading && !existing) {
    const bar = document.createElement("div");
    bar.className = "loading-bar";
    document.getElementById("root")?.prepend(bar);
  } else if (!state.loading && existing) {
    existing.remove();
  }
}

function debounce<T extends (...args: any[]) => void>(fn: T, ms: number): T {
  let timer: ReturnType<typeof setTimeout>;
  return ((...args: any[]) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  }) as unknown as T;
}

// ── New Helper Functions ──

function updateAuthorDropdown(): void {
  const select = document.getElementById("user-filter") as HTMLSelectElement;
  if (!select) return;
  const current = state.filter.author || "";
  select.innerHTML =
    `<option value="">All Users</option>` +
    state.authors
      .map(
        (a) =>
          `<option value="${escapeHtml(a)}" ${current === a ? "selected" : ""}>${escapeHtml(a)}</option>`,
      )
      .join("");
}

function renderBranchesContaining(): void {
  const el = document.getElementById("branches-containing");
  if (!el || !state.selectedCommit) return;
  const branches = state.branchesContaining[state.selectedCommit.hash];
  if (!branches || branches.length === 0) {
    el.innerHTML = "";
    return;
  }
  el.innerHTML = `<div class="detail-branches-containing">In ${branches.length} branch${branches.length > 1 ? "es" : ""}: ${branches.map((b) => `<span class="ref-tag ref-local">${escapeHtml(b)}</span>`).join(" ")}</div>`;
}

function renderFlatFileList(files: FileChange[]): string {
  return files
    .map((file) => {
      const statusClass = `file-status-${file.status || "modified"}`;
      const fileName = file.path.split("/").pop() || file.path;
      const dirPath = file.path.substring(
        0,
        file.path.length - fileName.length,
      );
      return `
      <div class="file-node ${statusClass}" data-path="${escapeHtml(file.path)}">
        <span class="file-icon">${getFileIcon(fileName)}</span>
        <span class="file-name">${escapeHtml(fileName)}</span>
        ${dirPath ? `<span class="file-dir-hint">${escapeHtml(dirPath)}</span>` : ""}
      </div>
    `;
    })
    .join("");
}

function showFileContextMenu(
  e: MouseEvent,
  hash: string,
  filePath: string,
): void {
  removeContextMenu();
  const items = [
    {
      label: "Show Diff",
      action: () => vscode.postMessage({ type: "open-diff", hash, filePath }),
    },
    {
      label: "Show Diff with Local",
      action: () =>
        vscode.postMessage({ type: "diff-with-local", hash, filePath }),
    },
    {
      label: "Open in Editor (Read-only)",
      action: () =>
        vscode.postMessage({ type: "open-file-readonly", hash, filePath }),
    },
    {
      label: "Show History for File",
      action: () => vscode.postMessage({ type: "show-file-history", filePath }),
    },
    { label: "─", action: () => {} },
    {
      label: "Copy Path",
      action: () =>
        vscode.postMessage({
          type: "copy-file-path",
          path: filePath,
          relative: false,
        }),
    },
    {
      label: "Copy Relative Path",
      action: () =>
        vscode.postMessage({
          type: "copy-file-path",
          path: filePath,
          relative: true,
        }),
    },
  ];
  showContextMenu(e.clientX, e.clientY, items);
}
