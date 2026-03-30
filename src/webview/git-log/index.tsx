import {
  CommitInfo,
  BranchInfo,
  TagInfo,
  FileChange,
  LogFilter,
  GitLogWebviewMessage,
  GitLogExtensionMessage,
  GRAPH_COLORS,
  RefInfo,
  FileTreeNode,
} from "../../types";

// ============ VS Code API ============

interface VsCodeApi {
  postMessage(message: GitLogWebviewMessage): void;
  getState(): any;
  setState(state: any): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

const vscode = acquireVsCodeApi();

// ============ State ============

interface AppState {
  commits: CommitInfo[];
  selectedCommit: CommitInfo | null;
  selectedFiles: FileChange[];
  localBranches: BranchInfo[];
  remoteBranches: BranchInfo[];
  tags: TagInfo[];
  currentBranch: string;
  filter: LogFilter;
  hasMore: boolean;
  loading: boolean;
  branchTreeCollapsed: Record<string, boolean>;
  detailFileView: "tree" | "flat";
  authors: string[];
}

let state: AppState = {
  commits: [],
  selectedCommit: null,
  selectedFiles: [],
  localBranches: [],
  remoteBranches: [],
  tags: [],
  currentBranch: "",
  filter: {},
  hasMore: false,
  loading: true,
  branchTreeCollapsed: { Remote: true },
  detailFileView: "tree",
  authors: [],
};

// ============ Initialization ============

document.addEventListener("DOMContentLoaded", () => {
  render();
  vscode.postMessage({ type: "ready" });
});

window.addEventListener(
  "message",
  (event: MessageEvent<GitLogExtensionMessage>) => {
    const msg = event.data;
    switch (msg.type) {
      case "log-loaded":
        state.commits = msg.commits;
        state.hasMore = msg.hasMore;
        state.loading = false;
        if (msg.commits.length > 0 && !state.selectedCommit) {
          selectCommit(msg.commits[0]!);
        }
        render();
        break;
      case "more-log-loaded":
        state.commits = [...state.commits, ...msg.commits];
        state.hasMore = msg.hasMore;
        state.loading = false;
        render();
        break;
      case "commit-detail":
        state.selectedCommit = msg.commit;
        state.selectedFiles = msg.files;
        render();
        break;
      case "branches-loaded":
        state.localBranches = msg.local;
        state.remoteBranches = msg.remote;
        state.tags = msg.tags;
        state.currentBranch = msg.current;
        render();
        break;
      case "error":
        showNotification(msg.message, "error");
        break;
      case "info":
        showNotification(msg.message, "info");
        break;
      case "authors-loaded":
        state.authors = msg.authors;
        render();
        break;
      case "filter-by-file":
        state.filter = { ...state.filter, path: msg.filePath };
        state.commits = [];
        vscode.postMessage({ type: "fetch-log", filter: state.filter });
        render();
        break;
      case "refresh-complete":
        vscode.postMessage({ type: "fetch-log", filter: state.filter });
        vscode.postMessage({ type: "fetch-branches" });
        break;
    }
  },
);

// ============ Actions ============

function selectCommit(commit: CommitInfo): void {
  state.selectedCommit = commit;
  vscode.postMessage({ type: "select-commit", hash: commit.hash });
}

function loadMore(): void {
  if (state.loading || !state.hasMore) {
    return;
  }
  state.loading = true;
  vscode.postMessage({
    type: "fetch-more-log",
    skip: state.commits.length,
    filter: state.filter,
  });
}

function applyFilter(filter: Partial<LogFilter>): void {
  state.filter = { ...state.filter, ...filter };
  state.commits = [];
  state.loading = true;
  vscode.postMessage({ type: "fetch-log", filter: state.filter });
  render();
}

function showNotification(message: string, type: "info" | "error"): void {
  const el = document.createElement("div");
  el.className = `notification notification-${type}`;
  el.textContent = message;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 3000);
}

// ============ Rendering ============

function render(): void {
  const root = document.getElementById("root")!;

  // Save scroll positions before re-render
  const commitListEl = document.getElementById("commit-list");
  const detailPanelEl = document.getElementById("detail-panel");
  const branchPanelEl = document.getElementById("branch-panel");
  const savedCommitScroll = commitListEl?.scrollTop ?? 0;
  const savedDetailScroll = detailPanelEl?.scrollTop ?? 0;
  const savedBranchScroll = branchPanelEl?.scrollTop ?? 0;

  // Save resize widths
  const savedBranchWidth = branchPanelEl?.style.width;
  const savedDetailWidth = detailPanelEl?.style.width;

  root.innerHTML = `
    <div class="git-log-container">
      <div class="branch-panel" id="branch-panel">
        ${renderBranchTree()}
      </div>
      <div class="resize-handle" id="resize-handle-left"></div>
      <div class="commit-list-panel">
        ${renderFilterToolbar()}
        <div class="commit-list" id="commit-list">
          ${renderCommitList()}
        </div>
      </div>
      <div class="resize-handle" id="resize-handle-right"></div>
      <div class="detail-panel" id="detail-panel">
        ${renderDetailPanel()}
      </div>
    </div>
  `;
  attachEventListeners();

  // Restore scroll positions
  const newCommitList = document.getElementById("commit-list");
  const newDetailPanel = document.getElementById("detail-panel");
  const newBranchPanel = document.getElementById("branch-panel");
  if (newCommitList) newCommitList.scrollTop = savedCommitScroll;
  if (newDetailPanel) newDetailPanel.scrollTop = savedDetailScroll;
  if (newBranchPanel) newBranchPanel.scrollTop = savedBranchScroll;

  // Restore resize widths
  if (savedBranchWidth && newBranchPanel) newBranchPanel.style.width = savedBranchWidth;
  if (savedDetailWidth && newDetailPanel) newDetailPanel.style.width = savedDetailWidth;
}

// ============ Branch Tree ============

function renderBranchTree(): string {
  const headItem = `
    <div class="branch-item branch-head ${!state.filter.branch || state.filter.branch === "all" ? "active" : ""}"
         data-action="filter-branch" data-branch="all">
      <span class="branch-icon head-icon">⊙</span>
      <span class="branch-name">HEAD (${state.currentBranch})</span>
    </div>
  `;

  // Group local branches by prefix
  const groups = groupBranchesByPrefix(state.localBranches);
  const localHtml = renderBranchGroup("Local", groups, false);
  const remoteHtml = renderBranchGroupSimple("Remote", state.remoteBranches);
  const tagsHtml = renderTagGroup();

  return `
    <div class="branch-search">
      <input type="text" placeholder="Search branches..." id="branch-search-input" class="search-input" />
    </div>
    ${headItem}
    ${localHtml}
    ${remoteHtml}
    ${tagsHtml}
  `;
}

interface BranchGroup {
  name: string;
  branches: BranchInfo[];
  subgroups: Map<string, BranchGroup>;
}

function groupBranchesByPrefix(branches: BranchInfo[]): BranchGroup {
  const root: BranchGroup = {
    name: "Local",
    branches: [],
    subgroups: new Map(),
  };

  for (const branch of branches) {
    const parts = branch.name.split("/");
    if (parts.length === 1) {
      root.branches.push(branch);
    } else {
      let current = root;
      for (let i = 0; i < parts.length - 1; i++) {
        const key = parts[i]!;
        if (!current.subgroups.has(key)) {
          current.subgroups.set(key, {
            name: key,
            branches: [],
            subgroups: new Map(),
          });
        }
        current = current.subgroups.get(key)!;
      }
      current.branches.push(branch);
    }
  }
  return root;
}

function renderBranchGroup(
  title: string,
  group: BranchGroup,
  isSubgroup: boolean,
): string {
  const collapsed = state.branchTreeCollapsed[title] ?? false;
  const arrow = collapsed ? "▶" : "▼";

  let items = "";
  if (!collapsed) {
    for (const branch of group.branches) {
      const isCurrent = branch.current;
      const isActive = state.filter.branch === branch.name;
      const aheadBadge =
        branch.ahead > 0
          ? `<span class="ahead-badge">↑${branch.ahead}</span>`
          : "";
      items += `
        <div class="branch-item ${isActive ? "active" : ""} ${isCurrent ? "current" : ""}"
             data-action="filter-branch" data-branch="${escapeHtml(branch.name)}"
             data-context="branch" data-branch-name="${escapeHtml(branch.name)}">
          <span class="branch-icon">${isCurrent ? "★" : "⑂"}</span>
          <span class="branch-name">${escapeHtml(branch.name.split("/").pop()!)}</span>
          ${aheadBadge}
        </div>
      `;
    }

    for (const [subName, subGroup] of group.subgroups) {
      items += renderBranchGroup(subName, subGroup, true);
    }
  }

  return `
    <div class="branch-group ${isSubgroup ? "subgroup" : ""}">
      <div class="branch-group-header" data-action="toggle-group" data-group="${escapeHtml(title)}">
        <span class="arrow">${arrow}</span>
        <span class="group-name">${escapeHtml(title)}</span>
      </div>
      <div class="branch-group-items" ${collapsed ? 'style="display:none"' : ""}>
        ${items}
      </div>
    </div>
  `;
}

function renderBranchGroupSimple(
  title: string,
  branches: BranchInfo[],
): string {
  const collapsed = state.branchTreeCollapsed[title] ?? true;
  const arrow = collapsed ? "▶" : "▼";

  let items = "";
  if (!collapsed) {
    for (const branch of branches) {
      items += `
        <div class="branch-item" data-action="filter-branch" data-branch="${escapeHtml(branch.name)}"
             data-context="remote-branch" data-branch-name="${escapeHtml(branch.name)}">
          <span class="branch-icon remote-icon">🌐</span>
          <span class="branch-name">${escapeHtml(branch.name)}</span>
        </div>
      `;
    }
  }

  return `
    <div class="branch-group">
      <div class="branch-group-header" data-action="toggle-group" data-group="${escapeHtml(title)}">
        <span class="arrow">${arrow}</span>
        <span class="group-name">${escapeHtml(title)}</span>
      </div>
      <div class="branch-group-items" ${collapsed ? 'style="display:none"' : ""}>
        ${items}
      </div>
    </div>
  `;
}

function renderTagGroup(): string {
  const collapsed = state.branchTreeCollapsed["Tags"] ?? false;
  const arrow = collapsed ? "▶" : "▼";

  let items = "";
  if (!collapsed) {
    for (const tag of state.tags) {
      items += `
        <div class="branch-item" data-action="filter-branch" data-branch="${escapeHtml(tag.name)}">
          <span class="branch-icon tag-icon">◇</span>
          <span class="branch-name">${escapeHtml(tag.name)}</span>
        </div>
      `;
    }
  }

  return `
    <div class="branch-group">
      <div class="branch-group-header" data-action="toggle-group" data-group="Tags">
        <span class="arrow">${arrow}</span>
        <span class="group-name">Tags</span>
      </div>
      <div class="branch-group-items" ${collapsed ? 'style="display:none"' : ""}>
        ${items}
      </div>
    </div>
  `;
}

// ============ Filter Toolbar ============

function renderFilterToolbar(): string {
  return `
    <div class="filter-toolbar">
      <div class="filter-left">
        <div class="search-group">
          <input type="text" placeholder="Text or hash" id="search-input" class="filter-input"
                 value="${escapeHtml(state.filter.searchText || "")}" />
          <button class="filter-btn ${state.filter.searchRegex ? "active" : ""}" id="btn-regex"
                  title="Use Regex">*</button>
          <button class="filter-btn ${state.filter.searchCaseSensitive ? "active" : ""}" id="btn-case"
                  title="Case Sensitive">Cc</button>
        </div>
        <div class="filter-dropdowns">
          <select id="filter-branch" class="filter-select" title="Branch">
            <option value="all" ${!state.filter.branch || state.filter.branch === "all" ? "selected" : ""}>Branch ▾</option>
            <option value="" disabled>───────────</option>
            ${state.localBranches.map((b) => `<option value="${escapeHtml(b.name)}" ${state.filter.branch === b.name ? "selected" : ""}>${escapeHtml(b.name)}</option>`).join("")}
          </select>
          <select id="filter-user" class="filter-select" title="User">
            <option value="">User ▾</option>
            ${state.authors.map((a) => `<option value="${escapeHtml(a)}" ${state.filter.author === a ? "selected" : ""}>${escapeHtml(a)}</option>`).join("")}
          </select>
          <select id="filter-date" class="filter-select" title="Date">
            <option value="">Date ▾</option>
            <option value="today">Today</option>
            <option value="week">This Week</option>
            <option value="month">This Month</option>
          </select>
          <input type="text" placeholder="Paths" id="filter-path" class="filter-input filter-path"
                 value="${escapeHtml(state.filter.path || "")}" />
        </div>
      </div>
      <div class="filter-right">
        <button class="toolbar-btn" id="btn-refresh" title="Refresh">↻</button>
      </div>
    </div>
  `;
}

// ============ Commit List ============

function renderCommitList(): string {
  if (state.loading && state.commits.length === 0) {
    return '<div class="loading">Loading commits...</div>';
  }

  if (state.commits.length === 0) {
    return '<div class="empty">No commits found</div>';
  }

  const header = `
    <div class="commit-row commit-header">
      <div class="col-graph">Graph</div>
      <div class="col-message">Message</div>
      <div class="col-author">Author</div>
      <div class="col-date">Date</div>
    </div>
  `;

  const rows = state.commits
    .map((commit, index) => {
      const selected = state.selectedCommit?.hash === commit.hash;
      const graphSvg = renderGraph(commit);
      const refs = renderInlineRefs(commit.refs);
      const dateStr = formatCommitDate(commit.authorDateTimestamp);

      return `
      <div class="commit-row ${selected ? "selected" : ""}"
           data-action="select-commit" data-index="${index}"
           data-hash="${commit.hash}">
        <div class="col-graph">${graphSvg}</div>
        <div class="col-message">
          <span class="commit-subject">${escapeHtml(commit.subject)}</span>
          ${refs}
        </div>
        <div class="col-author">${escapeHtml(commit.authorName)}</div>
        <div class="col-date">${dateStr}</div>
      </div>
    `;
    })
    .join("");

  const loadMoreBtn = state.hasMore
    ? `<div class="load-more" data-action="load-more">Load more commits...</div>`
    : "";

  return header + rows + loadMoreBtn;
}

function renderGraph(commit: CommitInfo): string {
  const cols = commit.graphColumns;
  if (!cols || cols.length === 0) {
    return '<span class="graph-dot" style="color:#4ec9b0">●</span>';
  }

  const width = cols.length * 16;
  let svg = `<svg width="${width}" height="24" class="graph-svg">`;

  for (let i = 0; i < cols.length; i++) {
    const col = cols[i]!;
    const x = i * 16 + 8;
    const color = GRAPH_COLORS[col.color % GRAPH_COLORS.length]!;

    if (col.type === "commit") {
      svg += `<circle cx="${x}" cy="12" r="4" fill="${color}" />`;
      svg += `<line x1="${x}" y1="0" x2="${x}" y2="8" stroke="${color}" stroke-width="2" />`;
      svg += `<line x1="${x}" y1="16" x2="${x}" y2="24" stroke="${color}" stroke-width="2" />`;
    } else if (col.type === "pass-through") {
      svg += `<line x1="${x}" y1="0" x2="${x}" y2="24" stroke="${color}" stroke-width="2" />`;
    } else if (col.type === "merge-right" || col.type === "merge-left") {
      const commitX = cols.findIndex((c) => c.type === "commit") * 16 + 8;
      svg += `<line x1="${x}" y1="0" x2="${x}" y2="12" stroke="${color}" stroke-width="2" />`;
      svg += `<line x1="${x}" y1="12" x2="${commitX}" y2="12" stroke="${color}" stroke-width="2" />`;
    } else if (col.type === "fork-right" || col.type === "fork-left") {
      const commitX = cols.findIndex((c) => c.type === "commit") * 16 + 8;
      svg += `<line x1="${commitX}" y1="12" x2="${x}" y2="24" stroke="${color}" stroke-width="2" />`;
    }
  }

  svg += "</svg>";
  return svg;
}

function renderInlineRefs(refs: RefInfo[]): string {
  if (!refs || refs.length === 0) {
    return "";
  }

  // Merge local and remote branches with same name
  const merged: { label: string; type: string }[] = [];
  const localNames = new Set(
    refs.filter((r) => r.type === "local-branch").map((r) => r.name),
  );

  for (const ref of refs) {
    if (ref.type === "head") {
      merged.push({ label: "HEAD", type: "head" });
    } else if (ref.type === "local-branch") {
      // Check if there's a matching remote branch
      const matchingRemote = refs.find(
        (r) => r.type === "remote-branch" && r.name.endsWith("/" + ref.name),
      );
      if (matchingRemote) {
        const remote = matchingRemote.remote || "origin";
        merged.push({
          label: `${remote} & ${ref.name}`,
          type: "merged-branch",
        });
      } else {
        merged.push({ label: ref.name, type: "local-branch" });
      }
    } else if (ref.type === "remote-branch") {
      // Skip if already merged with a local branch
      const branchName = ref.name.split("/").slice(1).join("/");
      if (!localNames.has(branchName)) {
        merged.push({ label: ref.name, type: "remote-branch" });
      }
    } else if (ref.type === "tag") {
      merged.push({ label: ref.name, type: "tag" });
    }
  }

  return merged
    .map(({ label, type }) => {
      const icon =
        type === "head"
          ? ""
          : type === "tag"
            ? "▷ "
            : type === "remote-branch"
              ? "🌐 "
              : "⑂ ";
      return `<span class="ref-badge ref-${type}">${icon}${escapeHtml(label)}</span>`;
    })
    .join("");
}

// ============ Detail Panel ============

function renderDetailPanel(): string {
  if (!state.selectedCommit) {
    return '<div class="empty">Select a commit to view details</div>';
  }

  const commit = state.selectedCommit;
  const authorDateStr = formatFullDate(commit.authorDateTimestamp);
  const commitDateStr = formatFullDate(commit.commitDateTimestamp);

  const refsHtml = commit.refs
    .map((ref) => {
      const icon =
        ref.type === "head"
          ? ""
          : ref.type === "tag"
            ? "▷ "
            : ref.type === "remote-branch"
              ? "🌐 "
              : "⑂ ";
      return `<span class="ref-badge ref-${ref.type}">${icon}${escapeHtml(ref.name)}</span>`;
    })
    .join(" ");

  const branchNames = commit.refs.map((r) => r.name).join(", ");
  const parentLinks = commit.parents
    .map(
      (p) =>
        `<a class="parent-link" data-action="goto-commit" data-hash="${p}">${p.substring(0, 8)}</a>`,
    )
    .join(" ");

  // File tree
  const filesHtml =
    state.detailFileView === "tree"
      ? renderFileTree(buildFileTree(state.selectedFiles))
      : renderFileList(state.selectedFiles);

  return `
    <div class="detail-content">
      <div class="detail-meta">
        <div class="detail-subject">${escapeHtml(commit.subject)}</div>
        ${commit.body ? `<div class="detail-body">${escapeHtml(commit.body)}</div>` : ""}
        <div class="detail-info">
          <span class="detail-hash" data-action="copy" data-text="${commit.hash}"
                title="Click to copy">${commit.shortHash}</span>
          <span class="detail-author">${escapeHtml(commit.authorName)} &lt;${escapeHtml(commit.authorEmail)}&gt;</span>
          <span class="detail-date">on ${authorDateStr}</span>
        </div>
        ${
          commit.authorDateTimestamp !== commit.commitDateTimestamp
            ? `<div class="detail-info"><span class="detail-date-secondary">committed on ${commitDateStr}</span></div>`
            : ""
        }
        ${commit.refs.length > 0 ? `<div class="detail-refs">${refsHtml}</div>` : ""}
        ${branchNames ? `<div class="detail-branches">In ${commit.refs.length} branches: ${escapeHtml(branchNames)}</div>` : ""}
        ${commit.parents.length > 0 ? `<div class="detail-parents">Parent: ${parentLinks}</div>` : ""}
      </div>
      <div class="detail-files">
        <div class="detail-files-header">
          <span class="file-count">${state.selectedFiles.length} files</span>
          <div class="file-view-toggle">
            <button class="toggle-btn ${state.detailFileView === "tree" ? "active" : ""}"
                    data-action="set-file-view" data-view="tree" title="Tree View">🗂</button>
            <button class="toggle-btn ${state.detailFileView === "flat" ? "active" : ""}"
                    data-action="set-file-view" data-view="flat" title="Flat List">☰</button>
          </div>
        </div>
        <div class="file-tree">
          ${filesHtml}
        </div>
      </div>
    </div>
  `;
}

function buildFileTree(files: FileChange[]): FileTreeNode[] {
  const root: FileTreeNode = {
    name: "",
    path: "",
    type: "directory",
    children: [],
  };

  for (const file of files) {
    const parts = file.path.split("/");
    let current = root;

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      const isFile = i === parts.length - 1;
      const partPath = parts.slice(0, i + 1).join("/");

      if (isFile) {
        current.children!.push({
          name: part,
          path: file.path,
          type: "file",
          status: file.status,
          additions: file.additions,
          deletions: file.deletions,
        });
      } else {
        let child = current.children!.find(
          (c) => c.type === "directory" && c.name === part,
        );
        if (!child) {
          child = {
            name: part,
            path: partPath,
            type: "directory",
            children: [],
            fileCount: 0,
          };
          current.children!.push(child);
        }
        current = child;
      }
    }
  }

  // Calculate file counts
  function countFiles(node: FileTreeNode): number {
    if (node.type === "file") {
      return 1;
    }
    let count = 0;
    for (const child of node.children || []) {
      count += countFiles(child);
    }
    node.fileCount = count;
    return count;
  }
  countFiles(root);

  // Collapse single-child directory chains
  function collapse(node: FileTreeNode): FileTreeNode {
    if (node.type === "file") {
      return node;
    }
    node.children = node.children!.map(collapse);

    // If a directory has exactly one child that is also a directory, merge them
    if (
      node.children!.length === 1 &&
      node.children![0]!.type === "directory" &&
      node.name !== ""
    ) {
      const child = node.children![0]!;
      return {
        ...child,
        name: `${node.name}/${child.name}`,
        path: child.path,
      };
    }
    return node;
  }

  root.children = root.children!.map(collapse);
  return root.children!;
}

function renderFileTree(nodes: FileTreeNode[], depth: number = 0): string {
  return nodes
    .map((node) => {
      const indent = depth * 16;
      if (node.type === "directory") {
        const fileCountStr =
          node.fileCount === 1 ? "1 file" : `${node.fileCount} files`;
        return `
        <div class="file-tree-dir" style="padding-left: ${indent}px">
          <span class="tree-arrow">▼</span>
          <span class="dir-icon">📁</span>
          <span class="dir-name">${escapeHtml(node.name)}</span>
          <span class="dir-count">${fileCountStr}</span>
        </div>
        ${renderFileTree(node.children || [], depth + 1)}
      `;
      } else {
        const statusClass = `file-status-${node.status || "modified"}`;
        const ext = node.name.split(".").pop() || "";
        const stats = formatFileStats(node.additions, node.deletions);
        return `
        <div class="file-tree-file ${statusClass}" style="padding-left: ${indent + 20}px"
             data-action="open-diff" data-file="${escapeHtml(node.path)}"
             data-hash="${state.selectedCommit?.hash || ""}">
          <span class="file-icon" data-ext="${ext}">📄</span>
          <span class="file-name">${escapeHtml(node.name)}</span>
          ${stats}
        </div>
      `;
      }
    })
    .join("");
}

function renderFileList(files: FileChange[]): string {
  return files
    .map((file) => {
      const statusClass = `file-status-${file.status}`;
      const statusIcon =
        file.status === "added"
          ? "A"
          : file.status === "deleted"
            ? "D"
            : file.status === "renamed"
              ? "R"
              : file.status === "copied"
                ? "C"
                : "M";
      const stats = formatFileStats(file.additions, file.deletions);
      return `
      <div class="file-list-item ${statusClass}"
           data-action="open-diff" data-file="${escapeHtml(file.path)}"
           data-hash="${state.selectedCommit?.hash || ""}">
        <span class="file-status-badge">${statusIcon}</span>
        <span class="file-path">${escapeHtml(file.path)}</span>
        ${stats}
      </div>
    `;
    })
    .join("");
}

// ============ Event Listeners ============

function attachEventListeners(): void {
  const root = document.getElementById("root")!;

  // Delegated click handler
  root.addEventListener("click", (e) => {
    const target = (e.target as HTMLElement).closest(
      "[data-action]",
    ) as HTMLElement | null;
    if (!target) {
      return;
    }

    const action = target.dataset.action;

    switch (action) {
      case "select-commit": {
        const index = parseInt(target.dataset.index || "0", 10);
        const commit = state.commits[index];
        if (commit) {
          selectCommit(commit);
        }
        break;
      }
      case "filter-branch": {
        const branch = target.dataset.branch || "all";
        applyFilter({ branch: branch === "all" ? undefined : branch });
        break;
      }
      case "toggle-group": {
        const group = target.dataset.group || "";
        state.branchTreeCollapsed[group] = !state.branchTreeCollapsed[group];
        render();
        break;
      }
      case "load-more":
        loadMore();
        break;
      case "open-diff": {
        const file = target.dataset.file;
        const hash = target.dataset.hash;
        if (file && hash) {
          vscode.postMessage({ type: "open-diff", hash, filePath: file });
        }
        break;
      }
      case "goto-commit": {
        const hash = target.dataset.hash || "";
        const commit = state.commits.find((c) => c.hash.startsWith(hash));
        if (commit) {
          selectCommit(commit);
        }
        break;
      }
      case "set-file-view": {
        state.detailFileView =
          (target.dataset.view as "tree" | "flat") || "tree";
        render();
        break;
      }
      case "copy": {
        vscode.postMessage({
          type: "copy-text",
          text: target.dataset.text || "",
        });
        break;
      }
    }
  });

  // Right click context menu
  root.addEventListener("contextmenu", (e) => {
    // Branch context menu
    const branchItem = (e.target as HTMLElement).closest(
      ".branch-item[data-context]",
    ) as HTMLElement | null;
    if (branchItem) {
      e.preventDefault();
      const branchName = branchItem.dataset.branchName || "";
      const context = branchItem.dataset.context || "";
      showBranchContextMenu(e as MouseEvent, branchName, context);
      return;
    }

    // Commit context menu
    const commitRow = (e.target as HTMLElement).closest(
      ".commit-row[data-hash]",
    ) as HTMLElement | null;
    if (!commitRow) {
      return;
    }
    e.preventDefault();
    const hash = commitRow.dataset.hash || "";
    showContextMenu(e as MouseEvent, hash);
  });

  // Search input
  const searchInput = document.getElementById(
    "search-input",
  ) as HTMLInputElement | null;
  if (searchInput) {
    let searchTimeout: ReturnType<typeof setTimeout>;
    searchInput.addEventListener("input", () => {
      clearTimeout(searchTimeout);
      searchTimeout = setTimeout(() => {
        applyFilter({ searchText: searchInput.value || undefined });
      }, 300);
    });
  }

  // Filter dropdowns
  const filterBranch = document.getElementById(
    "filter-branch",
  ) as HTMLSelectElement | null;
  if (filterBranch) {
    filterBranch.addEventListener("change", () => {
      const val = filterBranch.value;
      applyFilter({ branch: val === "all" ? undefined : val });
    });
  }

  const filterUser = document.getElementById(
    "filter-user",
  ) as HTMLSelectElement | null;
  if (filterUser) {
    filterUser.addEventListener("change", () => {
      applyFilter({ author: filterUser.value || undefined });
    });
  }

  const filterDate = document.getElementById(
    "filter-date",
  ) as HTMLSelectElement | null;
  if (filterDate) {
    filterDate.addEventListener("change", () => {
      const val = filterDate.value;
      if (!val) {
        applyFilter({ dateFrom: undefined, dateTo: undefined });
        return;
      }
      const now = new Date();
      let from: Date;
      if (val === "today") {
        from = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      } else if (val === "week") {
        from = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      } else {
        from = new Date(now.getFullYear(), now.getMonth(), 1);
      }
      applyFilter({ dateFrom: from.toISOString() });
    });
  }

  const filterPath = document.getElementById(
    "filter-path",
  ) as HTMLInputElement | null;
  if (filterPath) {
    let pathTimeout: ReturnType<typeof setTimeout>;
    filterPath.addEventListener("input", () => {
      clearTimeout(pathTimeout);
      pathTimeout = setTimeout(() => {
        applyFilter({ path: filterPath.value || undefined });
      }, 500);
    });
  }

  // Toggle buttons
  const btnRegex = document.getElementById("btn-regex");
  if (btnRegex) {
    btnRegex.addEventListener("click", () => {
      applyFilter({ searchRegex: !state.filter.searchRegex });
    });
  }

  const btnCase = document.getElementById("btn-case");
  if (btnCase) {
    btnCase.addEventListener("click", () => {
      applyFilter({ searchCaseSensitive: !state.filter.searchCaseSensitive });
    });
  }

  const btnRefresh = document.getElementById("btn-refresh");
  if (btnRefresh) {
    btnRefresh.addEventListener("click", () => {
      vscode.postMessage({ type: "refresh" });
    });
  }

  // Branch search
  const branchSearch = document.getElementById(
    "branch-search-input",
  ) as HTMLInputElement | null;
  if (branchSearch) {
    branchSearch.addEventListener("input", () => {
      const query = branchSearch.value.toLowerCase();
      const items = document.querySelectorAll(".branch-item");
      items.forEach((item) => {
        const name =
          item.querySelector(".branch-name")?.textContent?.toLowerCase() || "";
        (item as HTMLElement).style.display = name.includes(query)
          ? ""
          : "none";
      });
    });
  }

  // Keyboard navigation in commit list
  const commitList = document.getElementById("commit-list");
  if (commitList) {
    commitList.setAttribute("tabindex", "0");
    commitList.addEventListener("keydown", (e) => {
      if (!state.selectedCommit) {
        return;
      }
      const currentIdx = state.commits.findIndex(
        (c) => c.hash === state.selectedCommit!.hash,
      );
      if (e.key === "ArrowDown" && currentIdx < state.commits.length - 1) {
        e.preventDefault();
        selectCommit(state.commits[currentIdx + 1]!);
      } else if (e.key === "ArrowUp" && currentIdx > 0) {
        e.preventDefault();
        selectCommit(state.commits[currentIdx - 1]!);
      }
    });
  }

  // Resizable panels
  setupResize("resize-handle-left", "branch-panel", "left");
  setupResize("resize-handle-right", "detail-panel", "right");

  // Scroll-based load more
  if (commitList) {
    commitList.addEventListener("scroll", () => {
      const el = commitList;
      if (el.scrollTop + el.clientHeight >= el.scrollHeight - 100) {
        loadMore();
      }
    });
  }
}

function setupResize(
  handleId: string,
  panelId: string,
  side: "left" | "right",
): void {
  const handle = document.getElementById(handleId);
  const panel = document.getElementById(panelId);
  if (!handle || !panel) {
    return;
  }

  let startX = 0;
  let startWidth = 0;

  handle.addEventListener("mousedown", (e: MouseEvent) => {
    startX = e.clientX;
    startWidth = panel.offsetWidth;
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  });

  function onMouseMove(e: MouseEvent) {
    const diff = e.clientX - startX;
    const newWidth = side === "left" ? startWidth + diff : startWidth - diff;
    panel.style.width = `${Math.max(150, Math.min(600, newWidth))}px`;
    panel.style.flexBasis = `${Math.max(150, Math.min(600, newWidth))}px`;
  }

  function onMouseUp() {
    document.removeEventListener("mousemove", onMouseMove);
    document.removeEventListener("mouseup", onMouseUp);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  }
}

// ============ Input Modal (replaces prompt() which is blocked in webview) ============

function showInputModal(title: string, placeholder: string, defaultValue: string = ""): Promise<string | null> {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.innerHTML = `
      <div class="modal-dialog">
        <div class="modal-title">${escapeHtml(title)}</div>
        <input type="text" class="modal-input" placeholder="${escapeHtml(placeholder)}" value="${escapeHtml(defaultValue)}" />
        <div class="modal-actions">
          <button class="modal-btn modal-cancel">Cancel</button>
          <button class="modal-btn primary modal-ok">OK</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    const input = overlay.querySelector(".modal-input") as HTMLInputElement;
    const okBtn = overlay.querySelector(".modal-ok") as HTMLButtonElement;
    const cancelBtn = overlay.querySelector(".modal-cancel") as HTMLButtonElement;

    input.focus();
    input.select();

    const submit = () => {
      const val = input.value.trim();
      overlay.remove();
      resolve(val || null);
    };

    const cancel = () => {
      overlay.remove();
      resolve(null);
    };

    okBtn.addEventListener("click", submit);
    cancelBtn.addEventListener("click", cancel);
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") { submit(); }
      if (ev.key === "Escape") { cancel(); }
    });
    overlay.addEventListener("click", (ev) => {
      if (ev.target === overlay) { cancel(); }
    });
  });
}

// ============ Context Menu ============

function showBranchContextMenu(e: MouseEvent, branchName: string, context: string): void {
  document.querySelector(".context-menu")?.remove();

  const menu = document.createElement("div");
  menu.className = "context-menu";

  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  menu.style.left = `${Math.min(e.clientX, vw - 220)}px`;
  menu.style.top = `${Math.min(e.clientY, vh - 300)}px`;

  const isRemote = context === "remote-branch";
  const isCurrent = branchName === state.currentBranch;

  type MenuItem =
    | { label: "─"; action: null }
    | { label: string; action: (() => void | Promise<void>) | null; disabled?: boolean };

  const items: MenuItem[] = [];

  if (!isCurrent) {
    items.push({
      label: `Checkout '${branchName}'`,
      action: () => vscode.postMessage({ type: "checkout-branch", name: branchName }),
    });
  }

  items.push({ label: "─", action: null });

  if (!isCurrent) {
    items.push({
      label: `Merge '${branchName}' into Current`,
      action: () => vscode.postMessage({ type: "merge-branch", name: branchName }),
    });
    items.push({
      label: `Rebase Current onto '${branchName}'`,
      action: () => vscode.postMessage({ type: "rebase-onto", name: branchName }),
    });
    items.push({ label: "─", action: null });
  }

  items.push({
    label: `Compare with Current`,
    action: () => vscode.postMessage({ type: "compare-with-current", name: branchName }),
  });

  items.push({ label: "─", action: null });

  if (!isRemote && !isCurrent) {
    items.push({
      label: "Rename...",
      action: async () => {
        const newName = await showInputModal("Rename Branch", "New branch name", branchName);
        if (newName && newName !== branchName) {
          vscode.postMessage({ type: "rename-branch", oldName: branchName, newName });
        }
      },
    });
  }

  if (!isCurrent) {
    items.push({
      label: `Delete '${branchName}'`,
      action: () => {
        if (isRemote) {
          const parts = branchName.split("/");
          const remote = parts[0];
          const remoteBranch = parts.slice(1).join("/");
          vscode.postMessage({ type: "delete-branch", name: remoteBranch, remote });
        } else {
          vscode.postMessage({ type: "delete-branch", name: branchName });
        }
      },
    });
  }

  if (!isRemote) {
    items.push({ label: "─", action: null });
    items.push({
      label: `Push '${branchName}'`,
      action: () => vscode.postMessage({ type: "push-branch", name: branchName }),
    });
  }

  const closeMenu = (ev: MouseEvent) => {
    if (!menu.contains(ev.target as Node)) {
      menu.remove();
      document.removeEventListener("click", closeMenu);
    }
  };

  for (const item of items) {
    if (item.label === "─") {
      const sep = document.createElement("div");
      sep.className = "context-menu-separator";
      menu.appendChild(sep);
    } else {
      const el = document.createElement("div");
      el.className = "context-menu-item" + (item.disabled ? " disabled" : "");
      el.textContent = item.label;
      if (!item.disabled) {
        el.addEventListener("click", () => {
          menu.remove();
          document.removeEventListener("click", closeMenu);
          item.action?.();
        });
      }
      menu.appendChild(el);
    }
  }

  document.body.appendChild(menu);
  setTimeout(() => document.addEventListener("click", closeMenu), 0);
}

function showContextMenu(e: MouseEvent, hash: string): void {
  // Remove existing menu
  document.querySelector(".context-menu")?.remove();

  const menu = document.createElement("div");
  menu.className = "context-menu";

  // Ensure menu stays within viewport
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  const menuLeft = Math.min(e.clientX, vw - 220);
  const menuTop = Math.min(e.clientY, vh - 300);
  menu.style.left = `${menuLeft}px`;
  menu.style.top = `${menuTop}px`;

  type MenuItem =
    | { label: "─"; action: null; submenu?: never }
    | { label: string; action: (() => void | Promise<void>) | null; submenu?: { label: string; action: () => void }[] };

  const items: MenuItem[] = [
    {
      label: "Copy Commit Hash",
      action: () => vscode.postMessage({ type: "copy-text", text: hash }),
    },
    {
      label: "Copy Short Hash",
      action: () => vscode.postMessage({ type: "copy-text", text: hash.substring(0, 8) }),
    },
    {
      label: "Copy Commit Message",
      action: () => {
        const commit = state.commits.find((c) => c.hash === hash);
        if (commit) {
          vscode.postMessage({ type: "copy-text", text: commit.subject });
        }
      },
    },
    { label: "─", action: null },
    {
      label: "Create Branch from Here...",
      action: async () => {
        const name = await showInputModal("Create Branch", "Branch name");
        if (name) {
          vscode.postMessage({ type: "create-branch", fromHash: hash, name });
        }
      },
    },
    {
      label: "Checkout This Commit",
      action: () => vscode.postMessage({ type: "checkout-commit", hash }),
    },
    {
      label: "Cherry-Pick",
      action: () => vscode.postMessage({ type: "cherry-pick", hashes: [hash] }),
    },
    {
      label: "Revert This Commit",
      action: () => vscode.postMessage({ type: "revert-commit", hash }),
    },
    { label: "─", action: null },
    {
      label: "Reset Branch to Here ▸",
      action: null,
      submenu: [
        {
          label: "Soft (keep staged)",
          action: () => vscode.postMessage({ type: "reset-to-commit", hash, mode: "soft" }),
        },
        {
          label: "Mixed (keep working tree)",
          action: () => vscode.postMessage({ type: "reset-to-commit", hash, mode: "mixed" }),
        },
        {
          label: "Hard (discard all changes)",
          action: () => vscode.postMessage({ type: "reset-to-commit", hash, mode: "hard" }),
        },
      ],
    },
    { label: "─", action: null },
    {
      label: "Create Tag...",
      action: async () => {
        const name = await showInputModal("Create Tag", "Tag name (e.g. v1.0.0)");
        if (name) {
          vscode.postMessage({ type: "create-tag", hash, name });
        }
      },
    },
  ];

  const closeMenu = (ev: MouseEvent) => {
    if (!menu.contains(ev.target as Node)) {
      menu.remove();
      document.removeEventListener("click", closeMenu);
    }
  };

  for (const item of items) {
    if (item.label === "─") {
      const sep = document.createElement("div");
      sep.className = "context-menu-separator";
      menu.appendChild(sep);
    } else if (item.submenu) {
      const el = document.createElement("div");
      el.className = "context-menu-item has-submenu";
      el.textContent = item.label;
      const sub = document.createElement("div");
      sub.className = "context-submenu";
      for (const subItem of item.submenu) {
        const subEl = document.createElement("div");
        subEl.className = "context-menu-item";
        subEl.textContent = subItem.label;
        subEl.addEventListener("click", () => {
          subItem.action();
          menu.remove();
          document.removeEventListener("click", closeMenu);
        });
        sub.appendChild(subEl);
      }
      el.appendChild(sub);
      menu.appendChild(el);
    } else {
      const el = document.createElement("div");
      el.className = "context-menu-item";
      el.textContent = item.label;
      el.addEventListener("click", () => {
        menu.remove();
        document.removeEventListener("click", closeMenu);
        item.action?.();
      });
      menu.appendChild(el);
    }
  }

  document.body.appendChild(menu);

  // Close on outside click (deferred to avoid immediate close)
  setTimeout(() => document.addEventListener("click", closeMenu), 0);
}

// ============ Utilities ============

function formatFileStats(additions?: number, deletions?: number): string {
  if (additions == null && deletions == null) return "";
  const parts: string[] = [];
  if (additions != null && additions > 0) parts.push(`<span class="file-stat-add">+${additions}</span>`);
  if (deletions != null && deletions > 0) parts.push(`<span class="file-stat-del">-${deletions}</span>`);
  return parts.length ? `<span class="file-stats">${parts.join(" ")}</span>` : "";
}

function escapeHtml(text: string): string {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML.replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function formatCommitDate(timestamp: number): string {
  const date = new Date(timestamp * 1000);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  const time = `${date.getHours().toString().padStart(2, "0")}:${date.getMinutes().toString().padStart(2, "0")}`;

  if (diffDays === 0) {
    return `Today ${time}`;
  }
  if (diffDays === 1) {
    return `Yesterday ${time}`;
  }
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} ${time}`;
}

function formatFullDate(timestamp: number): string {
  const date = new Date(timestamp * 1000);
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} at ${date.getHours().toString().padStart(2, "0")}:${date.getMinutes().toString().padStart(2, "0")}`;
}
