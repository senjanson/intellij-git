import { CommitInfo, GraphLine, GraphRow, RefTag } from "../types";

/** PrintElementGeneratorImpl constants. */
const LONG_EDGE_SIZE = 30;
const VERY_LONG_EDGE_SIZE = 1000;
const LONG_EDGE_PART_SIZE = 1;
const VERY_LONG_EDGE_PART_SIZE = 250;
const SAMPLE_SIZE = 20000;
const K = 0.1;
/** GraphCommitCellUtil.MAX_GRAPH_WIDTH */
const MAX_GRAPH_WIDTH = 6;

export interface GraphOptions {
  /** Vcs.Log.ShowLongEdges (MainVcsLogUiProperties.SHOW_LONG_EDGES, default off). */
  showLongEdges?: boolean;
  /** Vcs.Log.CollapseAll: rows hidden in collapsed fragments and the dotted edges replacing them. */
  collapsed?: CollapsedGraph;
}

/**
 * CollapsedGraph: hidden commits and the dotted edges (child → parents) over them, by
 * graphCommitKey (the hash with one repository).
 */
export interface CollapsedGraph {
  hidden: Set<string>;
  dotted: Map<string, string[]>;
  /** The hidden commits of each dotted edge ("upHash>downHash"). */
  fragments?: Map<string, string[]>;
}

type Edge = {
  id: number;
  /** Row of the child commit. */
  up: number;
  /** Row of the parent commit; Infinity while the parent is not loaded. */
  down: number;
  color: number;
  dotted?: boolean;
  upHash?: string;
  downHash?: string;
};

type RowElement = { node: true } | { node: false; edge: Edge };

/** java.lang.String#hashCode, the color id IntelliJ derives from a ref name. */
export function javaHashCode(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i++) {
    hash = (Math.imul(hash, 31) + value.charCodeAt(i)) | 0;
  }
  return hash;
}

/** GitRefManager.GitBranchLayoutComparator order: the ref that names a head's color. */
function layoutRank(ref: RefTag): number {
  if (ref.type === "remote") return ref.name === "origin/master" || ref.name === "origin/main" ? 0 : 1;
  if (ref.type === "local") return ref.name === "master" || ref.name === "main" ? 2 : 3;
  if (ref.type === "tag") return 4;
  return 6; // HEAD
}

function bestHeadRef(refs: RefTag[]): RefTag | undefined {
  return [...refs].sort((a, b) => layoutRank(a) - layoutRank(b) || a.name.localeCompare(b.name))[0];
}

/**
 * A node of the graph: CommitId(hash, root). In a log of several roots one hash can be a commit
 * of several of them (clones, shared history); each root's graph is its own, so a commit's
 * parents are looked up in its root. With one repository (no root) the key is the hash. The root
 * is URI-encoded: a key appears in the webview's data attributes and in "up>down" fragment ids.
 */
export function graphCommitKey(commit: { hash: string; root?: string }): string {
  return commit.root ? `${commit.hash}@${encodeURIComponent(commit.root)}` : commit.hash;
}

/** The key of a parent of `child`: the parent commit in the child's repository. */
function parentKey(child: { root?: string }, parent: string): string {
  return graphCommitKey({ hash: parent, root: child.root });
}

/** The hash and repository of a graphCommitKey (jump targets of arrows). */
export function parseGraphCommitKey(key: string): { hash: string; root?: string } {
  const at = key.indexOf("@");
  return at < 0 ? { hash: key } : { hash: key.slice(0, at), root: decodeURIComponent(key.slice(at + 1)) };
}

/** Loaded parents (down nodes) of every row; parents are always below their children. */
function downNodes(commits: CommitInfo[]): number[][] {
  const rowOf = new Map<string, number>();
  commits.forEach((commit, row) => rowOf.set(graphCommitKey(commit), row));
  return commits.map((commit, row) => commit.parents
    .map((parent) => rowOf.get(parentKey(commit, parent)))
    .filter((parentRow): parentRow is number => parentRow !== undefined && parentRow > row));
}

/**
 * GraphLayoutBuilder + GraphColorGetterByHead + GraphColorManagerImpl: heads
 * (rows without loaded children and branch heads) are walked depth-first in
 * GitBranchLayoutComparator order; each walk path gets a layout index. A
 * head's own path is colored by its best ref name, other paths by their
 * layout index. An edge takes the color of its end with the larger index.
 */
function layoutColors(commits: CommitInfo[], down: number[][]): { layout: number[]; node: number[]; edge: (up: number, down: number | undefined) => number } {
  const n = commits.length;
  const hasChild = new Array<boolean>(n).fill(false);
  down.forEach((parents) => parents.forEach((parent) => (hasChild[parent] = true)));
  const bestRefs = commits.map((commit) => bestHeadRef(commit.refs));
  const heads: number[] = [];
  for (let row = 0; row < n; row++) {
    if (!hasChild[row] || commits[row].refs.some((ref) => ref.type !== "tag")) heads.push(row);
  }
  // HeadCommitsComparator: heads with refs by their best ref, the others by row.
  heads.sort((a, b) => {
    const refA = bestRefs[a];
    const refB = bestRefs[b];
    if (!refA || !refB) return refA ? -1 : refB ? 1 : a - b;
    return layoutRank(refA) - layoutRank(refB) || refA.name.localeCompare(refB.name) || a - b;
  });

  const layout = new Array<number>(n).fill(0);
  const importantHeads: number[] = [];
  let current = 1;
  for (const head of heads) {
    if (layout[head] !== 0) continue;
    importantHeads.push(head);
    const stack = [head];
    while (stack.length > 0) {
      const node = stack[stack.length - 1];
      const firstVisit = layout[node] === 0;
      if (firstVisit) layout[node] = current;
      const next = down[node].find((parent) => layout[parent] === 0);
      if (next === undefined) {
        if (firstVisit) current++;
        stack.pop();
      } else {
        stack.push(next);
      }
    }
  }

  // GraphLayoutImpl.getOneOfHeadNodeIndex: the head whose walk reached the row first.
  const headLayouts = importantHeads.map((head) => layout[head]);
  const headOf = (row: number): number => {
    let low = 0;
    let high = headLayouts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (headLayouts[middle] <= layout[row]) low = middle;
      else high = middle - 1;
    }
    return importantHeads[low];
  };
  const node = commits.map((_, row) => {
    const head = headOf(row);
    if (layout[row] !== layout[head]) return layout[row];
    const ref = bestRefs[head];
    return ref ? javaHashCode(ref.name) : 0; // GraphColorManagerImpl.DEFAULT_COLOR
  });
  const edge = (up: number, downRow: number | undefined) =>
    downRow === undefined || layout[up] >= layout[downRow] ? node[up] : node[downRow];
  return { layout, node, edge };
}

/**
 * GraphElementComparatorByLayoutIndex: the order of a row's elements (its node
 * and the edges passing through it), by the layout index of the nodes they
 * touch. Edges whose parent is not loaded compare by their child only.
 */
function compareRowElements(a: RowElement, b: RowElement, row: number, li: (row: number) => number): number {
  const isNormal = (edge: Edge) => Number.isFinite(edge.down);
  const edgeVsNode = (edge: Edge, nodeRow: number): number => {
    if (!isNormal(edge)) return li(edge.up) - li(nodeRow);
    const edgeLi = Math.max(li(edge.up), li(edge.down));
    const nodeLi = li(nodeRow);
    return edgeLi !== nodeLi ? edgeLi - nodeLi : edge.up - nodeRow;
  };
  if (a.node && b.node) return 0;
  if (a.node) return -edgeVsNode((b as { edge: Edge }).edge, row);
  if (b.node) return edgeVsNode(a.edge, row);
  const e1 = a.edge;
  const e2 = (b as { edge: Edge }).edge;
  if (!isNormal(e1)) return -edgeVsNode(e2, e1.up);
  if (!isNormal(e2)) return edgeVsNode(e1, e2.up);
  if (e1.up === e2.up) return e1.down < e2.down ? -edgeVsNode(e2, e1.down) : edgeVsNode(e1, e2.down);
  return e1.up < e2.up ? edgeVsNode(e1, e2.up) : -edgeVsNode(e2, e1.up);
}

/** LinearFragmentGenerator.SHORT_FRAGMENT_MAX_SIZE */
const SHORT_FRAGMENT_MAX_SIZE = 10;

/**
 * CollapsedActionManager.COLLAPSE_ALL ("Collapse Linear Branches"): every long
 * fragment (LinearFragmentGenerator.getLongDownFragment) is hidden behind a
 * dotted edge from its top to its bottom commit. Branch heads stay visible.
 */
export function collapseLinearBranches(commits: CommitInfo[]): CollapsedGraph {
  const n = commits.length;
  const down = downNodes(commits);
  const up: number[][] = commits.map(() => []);
  down.forEach((parents, row) => parents.forEach((parent) => up[parent].push(row)));
  const pinned = new Set<number>();
  commits.forEach((commit, row) => {
    if (commit.refs.some((ref) => ref.type !== "tag")) pinned.add(row);
  });

  type Fragment = { up: number; down: number };
  const getFragment = (start: number, next: number[][], prev: number[][], isDown: boolean): Fragment | null => {
    const black = new Set([start]);
    const gray = new Set(next[start]);
    let end = -1;
    while (black.size < SHORT_FRAGMENT_MAX_SIZE) {
      let nextBlack = -1;
      for (const node of gray) {
        if (prev[node].every((other) => black.has(other))) {
          nextBlack = node;
          break;
        }
      }
      if (nextBlack === -1) return null;
      if (gray.size === 1) {
        end = nextBlack;
        break;
      }
      const nextGray = next[nextBlack];
      if (nextGray.length === 0 || pinned.has(nextBlack)) return null;
      black.add(nextBlack);
      gray.delete(nextBlack);
      nextGray.forEach((node) => gray.add(node));
    }
    if (end === -1) return null;
    return isDown ? { up: start, down: end } : { up: end, down: start };
  };
  const getDownFragment = (row: number) => getFragment(row, down, up, true);
  const getUpFragment = (row: number) => getFragment(row, up, down, false);
  const getLongDownFragment = (row: number): Fragment | null => {
    const start = getDownFragment(row);
    if (!start) return null;
    let maxDown = start.down;
    for (let fragment = getDownFragment(maxDown); fragment && !pinned.has(maxDown); fragment = getDownFragment(maxDown)) {
      maxDown = fragment.down;
    }
    let maxUp = start.up;
    for (let fragment = getUpFragment(maxUp); fragment && !pinned.has(maxUp); fragment = getUpFragment(maxUp)) {
      maxUp = fragment.up;
    }
    if (maxUp !== start.up || maxDown !== start.down) return { up: maxUp, down: maxDown };
    return down[start.up].length !== 1 ? start : null;
  };
  // FragmentGenerator.getMiddleNodes(up, down, strict = true)
  const walk = (start: number, next: number[][], stop: (row: number) => boolean): Set<number> => {
    const result = new Set<number>();
    const stack = [start];
    while (stack.length > 0) {
      const row = stack.pop()!;
      if (result.has(row) || stop(row)) continue;
      result.add(row);
      stack.push(...next[row]);
    }
    return result;
  };
  const middleNodes = (fragment: Fragment): number[] => {
    const upWalk = walk(fragment.down, up, (row) => row < fragment.up);
    return [...walk(fragment.up, down, (row) => row > fragment.down)]
      .filter((row) => upWalk.has(row) && row !== fragment.up && row !== fragment.down);
  };

  const hidden = new Set<string>();
  const dotted = new Map<string, string[]>();
  const fragments = new Map<string, string[]>();
  for (let row = 0; row < n; row++) {
    if (hidden.has(graphCommitKey(commits[row]))) continue;
    const fragment = getLongDownFragment(row);
    if (!fragment) continue;
    const middles = middleNodes(fragment).map((middle) => graphCommitKey(commits[middle]));
    for (const middle of middles) hidden.add(middle);
    const from = graphCommitKey(commits[fragment.up]);
    const to = graphCommitKey(commits[fragment.down]);
    dotted.set(from, [...(dotted.get(from) ?? []), to]);
    fragments.set(`${from}>${to}`, middles);
  }
  return { hidden, dotted, fragments };
}

/**
 * CollapsedActionManager.LINEAR_EXPAND_CASE: a click on a dotted edge shows
 * the commits of that one fragment and removes the edge.
 */
export function expandCollapsedFragment(collapsed: CollapsedGraph, fragment: string): CollapsedGraph {
  const middles = collapsed.fragments?.get(fragment);
  const [from, to] = fragment.split(">");
  if (!middles || !from || !to) return collapsed;
  const hidden = new Set(collapsed.hidden);
  for (const middle of middles) hidden.delete(middle);
  const dotted = new Map(collapsed.dotted);
  const targets = (dotted.get(from) ?? []).filter((target) => target !== to);
  if (targets.length > 0) dotted.set(from, targets);
  else dotted.delete(from);
  const fragments = new Map(collapsed.fragments);
  fragments.delete(fragment);
  return { hidden, dotted, fragments };
}

/**
 * Builds IntelliJ-style commit graph rows (PrintElementGeneratorImpl):
 * every row lists its visible elements (the commit node and the edges that
 * pass through it) in a stable order, so lanes close up when edges end.
 * Edges are straight lines between element positions of adjacent rows.
 * Long edges (30+ rows) are cut down to one row at each end with an arrow
 * unless `showLongEdges` is set.
 */
export class GraphBuilder {
  /** Lays out `allCommits` and returns the rows that are shown (all of them unless `collapsed`). */
  static buildGraph(allCommits: CommitInfo[], options: GraphOptions = {}): CommitInfo[] {
    if (allCommits.length === 0) {
      return allCommits;
    }
    const longEdgeSize = options.showLongEdges ? VERY_LONG_EDGE_SIZE : LONG_EDGE_SIZE;
    const visiblePartSize = options.showLongEdges ? VERY_LONG_EDGE_PART_SIZE : LONG_EDGE_PART_SIZE;
    const edgeWithArrowSize = options.showLongEdges ? LONG_EDGE_SIZE : Number.POSITIVE_INFINITY;

    // ── Colors come from the permanent (uncollapsed) graph.
    const allRowOf = new Map<string, number>();
    // Rows are CommitIds (graphCommitKey): the roots of a log of several roots are separate graphs.
    allCommits.forEach((commit, row) => allRowOf.set(graphCommitKey(commit), row));
    const colors = layoutColors(allCommits, downNodes(allCommits));
    const colorOfRow = (commit: CommitInfo) => colors.node[allRowOf.get(graphCommitKey(commit))!];
    const colorOfEdge = (child: CommitInfo, parent: string) => {
      const parentRow = allRowOf.get(parent);
      return colors.edge(allRowOf.get(graphCommitKey(child))!, parentRow);
    };

    const collapsed = options.collapsed;
    const commits = collapsed ? allCommits.filter((commit) => !collapsed.hidden.has(graphCommitKey(commit))) : allCommits;
    const n = commits.length;
    const rowOf = collapsed ? new Map<string, number>() : allRowOf;
    if (collapsed) commits.forEach((commit, row) => rowOf.set(graphCommitKey(commit), row));
    // Layout indices come from the permanent graph too.
    const layoutOf = (row: number) => colors.layout[allRowOf.get(graphCommitKey(commits[row]))!];

    // ── Visible elements per row.
    const isVisible = (edge: Edge, row: number) => {
      if (row <= edge.up || row >= edge.down) return false;
      if (edge.down - edge.up < longEdgeSize) return true;
      return Math.min(row - edge.up, edge.down - row) <= visiblePartSize;
    };
    const arrowType = (edge: Edge, row: number): 1 | -1 | null => {
      const size = edge.down - edge.up;
      const upOffset = row - edge.up;
      const downOffset = edge.down - row;
      if (size >= longEdgeSize) {
        if (upOffset === visiblePartSize) return 1;
        if (downOffset === visiblePartSize) return -1;
      }
      if (size >= edgeWithArrowSize) {
        if (upOffset === 1) return 1;
        if (downOffset === 1) return -1;
      }
      return null;
    };

    let nextEdgeId = 0;
    let active: Edge[] = [];
    const rowEdges: Edge[][] = [];
    const visibleRows: RowElement[][] = [];
    const nodePositions: number[] = [];
    const edgePositions: Map<number, number>[] = [];
    const incomingByRow: Edge[][] = [];
    const outgoingByRow: Edge[][] = [];

    for (let row = 0; row < n; row++) {
      const commit = commits[row];
      const incoming = active.filter((edge) => edge.down === row);
      const firstIncoming = active.findIndex((edge) => edge.down === row);
      const passing = active.filter((edge) => edge.down !== row);
      // A head (no loaded child) opens a new lane on the right.
      const nodeIndex = firstIncoming < 0
        ? passing.length
        : active.slice(0, firstIncoming).filter((edge) => edge.down !== row).length;

      const all: RowElement[] = [
        ...passing.slice(0, nodeIndex).map((edge): RowElement => ({ node: false, edge })),
        { node: true },
        ...passing.slice(nodeIndex).map((edge): RowElement => ({ node: false, edge })),
      ];
      // PrintElementGeneratorImpl.getSortedVisibleElementsInRow
      const visible = all.filter((element) => element.node || isVisible(element.edge, row))
        .sort((a, b) => compareRowElements(a, b, row, layoutOf));
      const positions = new Map<number, number>();
      visible.forEach((element, position) => {
        if (element.node) nodePositions[row] = position;
        else positions.set(element.edge.id, position);
      });
      visibleRows[row] = visible;
      edgePositions[row] = positions;
      incomingByRow[row] = incoming;
      rowEdges[row] = passing;

      // Edge ends are graphCommitKeys: the parent in the child's own repository.
      const targets = [
        ...commit.parents.map((parent) => parentKey(commit, parent)).filter((parent) => !collapsed?.hidden.has(parent))
          .map((parent) => ({ parent, dotted: false })),
        ...(collapsed?.dotted.get(graphCommitKey(commit)) ?? []).map((parent) => ({ parent, dotted: true })),
      ];
      const outgoing = targets.map(({ parent, dotted }): Edge => {
        const parentRow = rowOf.get(parent);
        const down = parentRow !== undefined && parentRow > row ? parentRow : Number.POSITIVE_INFINITY;
        return {
          id: nextEdgeId++, up: row, down, color: colorOfEdge(commit, parent), upHash: graphCommitKey(commit), downHash: parent,
          ...(dotted ? { dotted } : {}),
        };
      });
      outgoingByRow[row] = outgoing;
      active = [...passing.slice(0, nodeIndex), ...outgoing, ...passing.slice(nodeIndex)];
    }

    // ── Print elements: half-lines towards the adjacent rows.
    const positionIn = (row: number, edge: Edge): number | undefined => {
      if (row < 0 || row >= n) return undefined;
      if (edge.down === row || edge.up === row) return nodePositions[row];
      return isVisible(edge, row) ? edgePositions[row].get(edge.id) : undefined;
    };

    // PrintElementGeneratorImpl.calculateRecommendedWidth: a row's width is the edges between it and
    // its neighbours (a merge's two parent edges both count), not the elements of the row.
    const rowWidths: number[] = [];
    const open = new Set<Edge>();
    let edgesCount = 0;
    for (let row = 0; row < n; row++) {
      let upArrows = 0;
      let downArrows = 0;
      for (const edge of incomingByRow[row]) open.delete(edge);
      for (const edge of outgoingByRow[row]) {
        // A parent that is not loaded is a NOT_LOAD_COMMIT edge: a special edge, one down arrow of its row.
        if (edge.down === Number.POSITIVE_INFINITY) downArrows++;
        else open.add(edge);
      }
      let newEdgesCount = 0;
      for (const edge of open) {
        if (edge.down - edge.up < longEdgeSize || Math.min(row - edge.up, edge.down - row) <= visiblePartSize) {
          newEdgesCount++;
        } else {
          const arrow = arrowType(edge, row);
          if (arrow === 1) downArrows++;
          else if (arrow === -1) upArrows++;
        }
      }
      rowWidths.push(Math.max(edgesCount + upArrows, newEdgesCount + downArrows));
      edgesCount = newEdgesCount;
    }
    const recommendedWidth = Math.min(MAX_GRAPH_WIDTH, GraphBuilder.recommendedWidth(rowWidths));
    for (let row = 0; row < n; row++) {
      const lines: GraphLine[] = [];
      const node = nodePositions[row];
      // GraphCommitCellUtil.getGraphWidth: half-lines count up to their midpoint.
      let maxPosition = Math.max(0, visibleRows[row].length - 1);
      const add = (line: GraphLine) => {
        lines.push(line);
        maxPosition = Math.max(maxPosition, line.from, (line.from + line.to) / 2);
      };

      const style = (edge: Edge) => (edge.dotted
        ? { color: edge.color, dotted: true, fragment: `${edge.upHash}>${edge.downHash}` }
        : { color: edge.color });
      for (const edge of outgoingByRow[row]) {
        const to = positionIn(row + 1, edge);
        if (to !== undefined) add({ from: node, to, dir: 1, ...style(edge) });
        else if (row === n - 1) add({ from: node, to: node, dir: 1, ...style(edge), terminal: true });
      }
      for (const edge of incomingByRow[row]) {
        const to = positionIn(row - 1, edge);
        if (to !== undefined) add({ from: node, to, dir: -1, ...style(edge) });
      }
      for (const edge of rowEdges[row]) {
        if (!isVisible(edge, row)) continue;
        const from = edgePositions[row].get(edge.id)!;
        const arrow = arrowType(edge, row);
        const down = positionIn(row + 1, edge);
        // An arrow jumps to the other end of its edge (GraphAnswer.getCommitToJump).
        const jumpDown = arrow === 1 ? { jump: edge.downHash } : {};
        const jumpUp = arrow === -1 ? { jump: edge.upHash } : {};
        if (down !== undefined) add({ from, to: down, dir: 1, ...style(edge), arrow: arrow === 1 || undefined, ...jumpDown });
        else if (arrow === 1) add({ from, to: from, dir: 1, ...style(edge), terminal: true, arrow: true, ...jumpDown });
        else if (row === n - 1) add({ from, to: from, dir: 1, ...style(edge), terminal: true });
        const up = positionIn(row - 1, edge);
        if (up !== undefined) add({ from, to: up, dir: -1, ...style(edge), arrow: arrow === -1 || undefined, ...jumpUp });
        else if (arrow === -1) add({ from, to: from, dir: -1, ...style(edge), terminal: true, arrow: true, ...jumpUp });
      }

      const color = colorOfRow(commits[row]);
      const graphRow: GraphRow = {
        node,
        color,
        width: Math.max(maxPosition + 1, recommendedWidth),
        lines,
      };
      commits[row].graphRow = graphRow;
      commits[row].graphLane = node;
      commits[row].graphColor = color;
    }

    return commits;
  }

  /**
   * PrintElementGeneratorImpl.calculateRecommendedWidth: weighted mean plus
   * deviation of the row widths, earlier rows weighing more (K = 0.1).
   */
  static recommendedWidth(widths: number[]): number {
    const n = Math.min(SAMPLE_SIZE, widths.length);
    if (n === 0) return 0;
    if (n === 1) return 1;
    let sum = 0;
    let sumSquares = 0;
    for (let i = 0; i < n; i++) {
      const weight = (2 / (n * (K + 1))) * (1 + ((K - 1) * i) / (n - 1));
      sum += widths[i] * weight;
      sumSquares += widths[i] * widths[i] * weight;
    }
    const deviation = Math.sqrt(Math.max(0, sumSquares - sum * sum));
    return Math.round(sum + deviation);
  }
}

const graphColorCache = new Map<string, string>();

/**
 * DefaultColorGenerator.calcColor: hue from the color id, saturation and
 * brightness from the theme keys VersionControl.Log.Graph.saturation/brightness.
 */
export function graphColor(colorId: number, saturation: number, brightness: number): string {
  const key = `${colorId}:${saturation}:${brightness}`;
  const cached = graphColorCache.get(key);
  if (cached) return cached;
  const rangeFix = (value: number) => Math.abs(value % 100) + 70;
  const r = rangeFix((Math.imul(colorId, 200) + 30) | 0);
  const g = rangeFix((Math.imul(colorId, 130) + 50) | 0);
  const b = rangeFix((Math.imul(colorId, 90) + 100) | 0);
  // java.awt.Color.RGBtoHSB (hue only)
  const cmax = Math.max(r, g, b);
  const cmin = Math.min(r, g, b);
  let hue = 0;
  if (cmax !== cmin) {
    const redc = (cmax - r) / (cmax - cmin);
    const greenc = (cmax - g) / (cmax - cmin);
    const bluec = (cmax - b) / (cmax - cmin);
    if (r === cmax) hue = bluec - greenc;
    else if (g === cmax) hue = 2 + redc - bluec;
    else hue = 4 + greenc - redc;
    hue /= 6;
    if (hue < 0) hue += 1;
  }
  // java.awt.Color.HSBtoRGB
  const h = (hue - Math.floor(hue)) * 6;
  const f = h - Math.floor(h);
  const p = brightness * (1 - saturation);
  const q = brightness * (1 - saturation * f);
  const t = brightness * (1 - saturation * (1 - f));
  const channel = (value: number) => Math.floor(value * 255 + 0.5);
  let rgb: [number, number, number];
  switch (Math.floor(h)) {
    case 0: rgb = [brightness, t, p]; break;
    case 1: rgb = [q, brightness, p]; break;
    case 2: rgb = [p, brightness, t]; break;
    case 3: rgb = [p, q, brightness]; break;
    case 4: rgb = [t, p, brightness]; break;
    default: rgb = [brightness, p, q]; break;
  }
  const css = `#${rgb.map((value) => channel(value).toString(16).padStart(2, "0")).join("")}`;
  graphColorCache.set(key, css);
  return css;
}
