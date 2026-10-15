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
}

type Edge = {
  id: number;
  /** Row of the child commit. */
  up: number;
  /** Row of the parent commit; Infinity while the parent is not loaded. */
  down: number;
  color: number;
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
 * Builds IntelliJ-style commit graph rows (PrintElementGeneratorImpl):
 * every row lists its visible elements (the commit node and the edges that
 * pass through it) in a stable order, so lanes close up when edges end.
 * Edges are straight lines between element positions of adjacent rows.
 * Long edges (30+ rows) are cut down to one row at each end with an arrow
 * unless `showLongEdges` is set.
 */
export class GraphBuilder {
  static buildGraph(commits: CommitInfo[], options: GraphOptions = {}): CommitInfo[] {
    const n = commits.length;
    if (n === 0) {
      return commits;
    }
    const longEdgeSize = options.showLongEdges ? VERY_LONG_EDGE_SIZE : LONG_EDGE_SIZE;
    const visiblePartSize = options.showLongEdges ? VERY_LONG_EDGE_PART_SIZE : LONG_EDGE_PART_SIZE;
    const edgeWithArrowSize = options.showLongEdges ? LONG_EDGE_SIZE : Number.POSITIVE_INFINITY;

    const rowOf = new Map<string, number>();
    commits.forEach((commit, row) => rowOf.set(commit.hash, row));

    // ── Colors: first-parent chains, named after the best ref at their tip
    // (GraphColorManagerImpl: ref name hash; other fragments by their tip).
    const firstParentChildren: number[][] = commits.map(() => []);
    commits.forEach((commit, row) => {
      const parentRow = commit.parents.length > 0 ? rowOf.get(commit.parents[0]) : undefined;
      if (parentRow !== undefined && parentRow > row) firstParentChildren[parentRow].push(row);
    });
    const chainColor: number[] = new Array(n);
    const chainRank: number[] = new Array(n);
    for (let row = 0; row < n; row++) {
      const children = firstParentChildren[row];
      if (children.length > 0) {
        let best = children[0];
        for (const child of children) {
          if (chainRank[child] < chainRank[best]) best = child;
        }
        chainColor[row] = chainColor[best];
        chainRank[row] = chainRank[best];
        continue;
      }
      const ref = bestHeadRef(commits[row].refs);
      chainColor[row] = javaHashCode(ref ? ref.name : commits[row].hash);
      chainRank[row] = ref ? layoutRank(ref) : 7;
    }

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
      const visible = all.filter((element) => element.node || isVisible(element.edge, row));
      const positions = new Map<number, number>();
      visible.forEach((element, position) => {
        if (element.node) nodePositions[row] = position;
        else positions.set(element.edge.id, position);
      });
      visibleRows[row] = visible;
      edgePositions[row] = positions;
      incomingByRow[row] = incoming;
      rowEdges[row] = passing;

      const outgoing = commit.parents.map((parent, index): Edge => {
        const parentRow = rowOf.get(parent);
        const down = parentRow !== undefined && parentRow > row ? parentRow : Number.POSITIVE_INFINITY;
        const color = index === 0
          ? chainColor[row]
          : parentRow !== undefined ? chainColor[parentRow] : javaHashCode(parent);
        return { id: nextEdgeId++, up: row, down, color };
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

    const recommendedWidth = Math.min(MAX_GRAPH_WIDTH, GraphBuilder.recommendedWidth(visibleRows.map((elements) => elements.length)));
    for (let row = 0; row < n; row++) {
      const lines: GraphLine[] = [];
      const node = nodePositions[row];
      // GraphCommitCellUtil.getGraphWidth: half-lines count up to their midpoint.
      let maxPosition = Math.max(0, visibleRows[row].length - 1);
      const add = (line: GraphLine) => {
        lines.push(line);
        maxPosition = Math.max(maxPosition, line.from, (line.from + line.to) / 2);
      };

      for (const edge of outgoingByRow[row]) {
        const to = positionIn(row + 1, edge);
        if (to !== undefined) add({ from: node, to, dir: 1, color: edge.color });
        else if (row === n - 1) add({ from: node, to: node, dir: 1, color: edge.color, terminal: true });
      }
      for (const edge of incomingByRow[row]) {
        const to = positionIn(row - 1, edge);
        if (to !== undefined) add({ from: node, to, dir: -1, color: edge.color });
      }
      for (const edge of rowEdges[row]) {
        if (!isVisible(edge, row)) continue;
        const from = edgePositions[row].get(edge.id)!;
        const arrow = arrowType(edge, row);
        const down = positionIn(row + 1, edge);
        if (down !== undefined) add({ from, to: down, dir: 1, color: edge.color, arrow: arrow === 1 || undefined });
        else if (arrow === 1) add({ from, to: from, dir: 1, color: edge.color, terminal: true, arrow: true });
        else if (row === n - 1) add({ from, to: from, dir: 1, color: edge.color, terminal: true });
        const up = positionIn(row - 1, edge);
        if (up !== undefined) add({ from, to: up, dir: -1, color: edge.color, arrow: arrow === -1 || undefined });
        else if (arrow === -1) add({ from, to: from, dir: -1, color: edge.color, terminal: true, arrow: true });
      }

      const graphRow: GraphRow = {
        node,
        color: chainColor[row],
        width: Math.max(maxPosition + 1, recommendedWidth),
        lines,
      };
      commits[row].graphRow = graphRow;
      commits[row].graphLane = node;
      commits[row].graphColor = chainColor[row];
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
