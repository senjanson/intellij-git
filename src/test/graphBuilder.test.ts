import { describe, it, expect } from "vitest";
import { GraphBuilder, graphColor, javaHashCode } from "../git/GraphBuilder";
import { CommitInfo, GraphLine, RefTag } from "../types";

function makeCommit(hash: string, parents: string[], refs: RefTag[] = []): CommitInfo {
  return {
    hash,
    shortHash: hash.substring(0, 8),
    subject: `Commit ${hash}`,
    body: "",
    authorName: "test",
    authorEmail: "test@test.com",
    authorTimestamp: 1704067200,
    parents,
    authorDate: "2024-01-01",
    commitDate: "2024-01-01",
    commitTimestamp: 1704067200,
    refs,
  };
}

/** A linear first-parent chain `${prefix}0` … `${prefix}{count-1}` ending in `last`. */
function chain(prefix: string, count: number, last: string): CommitInfo[] {
  return Array.from({ length: count }, (_, i) =>
    makeCommit(`${prefix}${i}`, [i === count - 1 ? last : `${prefix}${i + 1}`]),
  );
}

const line = (row: CommitInfo, predicate: (line: GraphLine) => boolean) => row.graphRow!.lines.filter(predicate);

describe("GraphBuilder (IntelliJ PrintElementGenerator layout)", () => {
  it("returns an empty list unchanged", () => {
    expect(GraphBuilder.buildGraph([])).toEqual([]);
  });

  it("a root commit is a lone node without edges", () => {
    const [root] = GraphBuilder.buildGraph([makeCommit("aaa", [])]);
    expect(root.graphRow).toEqual({ node: 0, color: javaHashCode("aaa"), width: 1, lines: [] });
    expect(root.graphLane).toBe(0);
  });

  it("a linear chain stays in position 0 with vertical half-lines to both neighbours", () => {
    const commits = GraphBuilder.buildGraph([
      makeCommit("c3", ["c2"]),
      makeCommit("c2", ["c1"]),
      makeCommit("c1", []),
    ]);
    commits.forEach((commit) => expect(commit.graphRow!.node).toBe(0));
    expect(commits[1].graphRow!.lines).toEqual([
      { from: 0, to: 0, dir: 1, color: commits[1].graphRow!.color },
      { from: 0, to: 0, dir: -1, color: commits[1].graphRow!.color },
    ]);
    expect(commits[0].graphRow!.width).toBe(1);
  });

  it("siblings open a lane to the right and their edges converge diagonally into the parent", () => {
    const [b, c, a] = GraphBuilder.buildGraph([
      makeCommit("B", ["A"]),
      makeCommit("C", ["A"]),
      makeCommit("A", []),
    ]);
    expect(b.graphRow!.node).toBe(0);
    expect(c.graphRow!.node).toBe(1);
    // B's edge passes C's row at position 0.
    expect(line(c, (l) => l.from === 0 && l.dir === 1)).toHaveLength(1);
    expect(a.graphRow!.node).toBe(0);
    expect(line(a, (l) => l.dir === -1).map((l) => l.to).sort()).toEqual([0, 1]);
  });

  it("a merge draws a straight diagonal to the second parent", () => {
    const [merge, side] = GraphBuilder.buildGraph([
      makeCommit("M", ["A", "B"]),
      makeCommit("B", ["root"]),
      makeCommit("A", ["root"]),
      makeCommit("root", []),
    ]);
    expect(merge.graphRow!.lines.filter((l) => l.dir === 1).map((l) => l.to).sort()).toEqual([0, 1]);
    expect(side.graphRow!.node).toBe(1);
    // width counts the diagonal midpoint (GraphCommitCellUtil.getGraphWidth)
    expect(merge.graphRow!.width).toBeGreaterThanOrEqual(1.5);
  });

  it("lanes close up when an edge ends (positions are per row, not fixed lanes)", () => {
    const commits = GraphBuilder.buildGraph([
      makeCommit("M", ["A", "F"]),
      makeCommit("F", ["A"]),
      makeCommit("A", ["R"]),
      makeCommit("R", []),
    ]);
    expect(commits[1].graphRow!.node).toBe(1);
    expect(commits[2].graphRow!.node).toBe(0);
    expect(commits[3].graphRow!.lines.every((l) => l.from === 0 && l.to === 0)).toBe(true);
  });

  it("colors a chain by the best ref at its tip (GitBranchLayoutComparator), so colors survive reloads", () => {
    const refs: RefTag[] = [
      { name: "HEAD", type: "head" },
      { name: "main", type: "local" },
      { name: "origin/main", type: "remote", remote: "origin" },
      { name: "v1", type: "tag" },
    ];
    const [tip, parent] = GraphBuilder.buildGraph([makeCommit("T", ["P"], refs), makeCommit("P", [])]);
    expect(tip.graphRow!.color).toBe(javaHashCode("origin/main"));
    expect(parent.graphRow!.color).toBe(javaHashCode("origin/main"));
    const [onlyLocal] = GraphBuilder.buildGraph([makeCommit("T", [], [{ name: "feature/x", type: "local" }, { name: "main", type: "local" }])]);
    expect(onlyLocal.graphRow!.color).toBe(javaHashCode("main"));
  });

  it("the merged branch keeps its own color on the merge edge, the main line keeps the main color", () => {
    const [merge, feature, base] = GraphBuilder.buildGraph([
      makeCommit("M", ["A", "F"], [{ name: "main", type: "local" }]),
      makeCommit("F", ["A"]),
      makeCommit("A", []),
    ]);
    const main = javaHashCode("main");
    expect(merge.graphRow!.color).toBe(main);
    expect(base.graphRow!.color).toBe(main);
    expect(feature.graphRow!.color).toBe(javaHashCode("F"));
    const down = merge.graphRow!.lines.filter((l) => l.dir === 1);
    expect(down.find((l) => l.to === 0)!.color).toBe(main);
    expect(down.find((l) => l.to === 1)!.color).toBe(javaHashCode("F"));
  });

  it("collapses edges of 30+ rows to one row at each end with arrows (Long Edges off)", () => {
    const commits = GraphBuilder.buildGraph([
      makeCommit("M", ["m0", "F"]),
      ...chain("m", 40, "F"),
      makeCommit("F", []),
    ]);
    // M → F spans 41 rows: visible below M and above F only.
    const first = commits[1];
    expect(first.graphRow!.lines).toContainEqual(expect.objectContaining({ from: 1, dir: 1, terminal: true, arrow: true }));
    const middle = commits[20];
    expect(middle.graphRow!.lines.every((l) => l.from === 0 && l.to === 0)).toBe(true);
    const beforeF = commits[40];
    expect(beforeF.graphRow!.lines).toContainEqual(expect.objectContaining({ from: 1, dir: -1, terminal: true, arrow: true }));
    // Narrow graph in the middle (width = recommended minimum).
    expect(middle.graphRow!.width).toBeLessThanOrEqual(2);
  });

  it("keeps long edges with arrows near both ends when Long Edges is on", () => {
    const commits = GraphBuilder.buildGraph([
      makeCommit("M", ["m0", "F"]),
      ...chain("m", 40, "F"),
      makeCommit("F", []),
    ], { showLongEdges: true });
    const middle = commits[20];
    expect(line(middle, (l) => l.from === 1 && !l.terminal)).toHaveLength(2);
    expect(commits[1].graphRow!.lines).toContainEqual(expect.objectContaining({ from: 1, dir: 1, arrow: true }));
    expect(commits[1].graphRow!.lines.some((l) => l.terminal)).toBe(false);
    expect(commits[40].graphRow!.lines).toContainEqual(expect.objectContaining({ from: 1, dir: -1, arrow: true }));
  });

  it("an edge to a parent that is not loaded yet ends in a down arrow below the child", () => {
    const commits = GraphBuilder.buildGraph([
      makeCommit("M", ["a0", "missing"]),
      ...chain("a", 5, "root"),
      makeCommit("root", []),
    ]);
    expect(commits[1].graphRow!.lines).toContainEqual(expect.objectContaining({ from: 1, dir: 1, terminal: true, arrow: true }));
    expect(commits[3].graphRow!.lines.every((l) => l.from === 0)).toBe(true);
  });

  it("recommended width is the weighted mean plus deviation of the row widths", () => {
    expect(GraphBuilder.recommendedWidth([])).toBe(0);
    expect(GraphBuilder.recommendedWidth([3])).toBe(1);
    expect(GraphBuilder.recommendedWidth([2, 2, 2, 2])).toBe(2);
  });

  it("graph colors match DefaultColorGenerator for the Islands saturation/brightness", () => {
    expect(javaHashCode("main")).toBe(3343801);
    expect(graphColor(javaHashCode("main"), 0.6, 0.6)).toBe("#3d8a99");
    expect(graphColor(javaHashCode("origin/main"), 0.6, 0.6)).toBe("#4d3d99");
    expect(graphColor(javaHashCode("feature/graph"), 0.6, 0.7)).toBe("#b34784");
  });

  it("writes graphRow, graphLane and graphColor on every commit", () => {
    const result = GraphBuilder.buildGraph([makeCommit("x1", ["x0"]), makeCommit("x0", [])]);
    result.forEach((c) => {
      expect(c.graphRow).toBeDefined();
      expect(c.graphLane).toBe(c.graphRow!.node);
      expect(c.graphColor).toBe(c.graphRow!.color);
    });
  });
});
