import { describe, it, expect } from "vitest";
import { GraphBuilder, collapseLinearBranches, graphColor, javaHashCode } from "../git/GraphBuilder";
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
    // GraphColorManagerImpl.DEFAULT_COLOR for a head without references.
    expect(root.graphRow).toEqual({ node: 0, color: 0, width: 1, lines: [] });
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

  it("the merged branch is colored by its layout index on the merge edge, the main line keeps the main color", () => {
    const [merge, feature, base] = GraphBuilder.buildGraph([
      makeCommit("M", ["A", "F"], [{ name: "main", type: "local" }]),
      makeCommit("F", ["A"]),
      makeCommit("A", []),
    ]);
    const main = javaHashCode("main");
    expect(merge.graphRow!.color).toBe(main);
    expect(base.graphRow!.color).toBe(main);
    // GraphLayoutBuilder: M → A is walk path 1, F is path 2 of the same head.
    expect(feature.graphRow!.color).toBe(2);
    const down = merge.graphRow!.lines.filter((l) => l.dir === 1);
    expect(down.find((l) => l.to === 0)!.color).toBe(main);
    expect(down.find((l) => l.to === 1)!.color).toBe(2);
  });

  it("the trunk takes origin/main's color even below a branch with an earlier tip (GitBranchLayoutComparator)", () => {
    // fix (bugfix) and top (main) are above origin/main's tip; all share the trunk.
    const commits = GraphBuilder.buildGraph([
      makeCommit("fix", ["t1"], [{ name: "bugfix/crash", type: "local" }]),
      makeCommit("top", ["om"], [{ name: "HEAD", type: "head" }, { name: "main", type: "local" }]),
      makeCommit("om", ["t1"], [{ name: "origin/main", type: "remote", remote: "origin" }]),
      makeCommit("t1", ["t0"]),
      makeCommit("t0", []),
    ]);
    const [fix, top, om, t1, t0] = commits;
    const originMain = javaHashCode("origin/main");
    expect([om, t1, t0].map((c) => c.graphRow!.color)).toEqual([originMain, originMain, originMain]);
    expect(top.graphRow!.color).toBe(javaHashCode("main"));
    expect(fix.graphRow!.color).toBe(javaHashCode("bugfix/crash"));
    // An edge takes the color of its end with the larger layout index.
    expect(top.graphRow!.lines.find((l) => l.dir === 1)!.color).toBe(javaHashCode("main"));
  });

  it("Collapse Linear Branches hides linear runs behind one dotted edge and keeps branch heads", () => {
    const commits = [
      makeCommit("M", ["a1", "b1"], [{ name: "main", type: "local" }]),
      makeCommit("b1", ["b2"]),
      makeCommit("a1", ["a2"]),
      makeCommit("b2", ["base"]),
      makeCommit("a2", ["base"]),
      makeCommit("base", ["r1"]),
      makeCommit("r1", ["r2"]),
      makeCommit("r2", ["r3"], [{ name: "feature", type: "local" }]),
      makeCommit("r3", []),
    ];
    const collapsed = collapseLinearBranches(commits);
    // The merge fragment M…base extends down the linear run until the branch head r2.
    expect([...collapsed.hidden].sort()).toEqual(["a1", "a2", "b1", "b2", "base", "r1"]);
    expect(collapsed.dotted.get("M")).toEqual(["r2"]);
    const rows = GraphBuilder.buildGraph(commits, { collapsed });
    expect(rows.map((c) => c.hash)).toEqual(["M", "r2", "r3"]);
    expect(rows[0].graphRow!.lines).toEqual([expect.objectContaining({ dir: 1, from: 0, to: 0, dotted: true })]);
    // r2 → r3 is a single edge: not collapsed.
    expect(rows[1].graphRow!.lines.find((l) => l.dir === 1)!.dotted).toBeUndefined();
    // Colors stay those of the uncollapsed graph.
    expect(rows[2].graphRow!.color).toBe(javaHashCode("main"));
  });

  it("collapses edges of 30+ rows to one row at each end with arrows (Long Edges off)", () => {
    const commits = GraphBuilder.buildGraph([
      makeCommit("M", ["m0", "F"]),
      ...chain("m", 40, "R"),
      makeCommit("F", ["R"]),
      makeCommit("R", []),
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
      ...chain("m", 40, "R"),
      makeCommit("F", ["R"]),
      makeCommit("R", []),
    ], { showLongEdges: true });
    const middle = commits[20];
    expect(line(middle, (l) => l.from === 1 && !l.terminal)).toHaveLength(2);
    expect(commits[1].graphRow!.lines).toContainEqual(expect.objectContaining({ from: 1, dir: 1, arrow: true }));
    expect(commits[1].graphRow!.lines.some((l) => l.terminal)).toBe(false);
    expect(commits[40].graphRow!.lines).toContainEqual(expect.objectContaining({ from: 1, dir: -1, arrow: true }));
  });

  it("orders a row's elements by layout index (GraphElementComparatorByLayoutIndex), not by lanes", () => {
    // origin/main is laid out first, so main's edge to the merge passes to the right of 'Fix b'.
    const commits = GraphBuilder.buildGraph([
      makeCommit("L", ["M"], [{ name: "main", type: "local" }]),
      makeCommit("P", ["M"], [{ name: "origin/main", type: "remote" }]),
      makeCommit("B", ["M"], [{ name: "origin/bugfix", type: "remote" }]),
      makeCommit("M", ["A", "F"]),
      makeCommit("F", ["A"], [{ name: "feature", type: "local" }]),
      makeCommit("A", []),
    ]);
    expect(commits.map((c) => c.graphRow!.node)).toEqual([0, 0, 1, 0, 1, 0]);
    // L → M runs at position 1 beside P and at position 2 beside B.
    expect(commits[1].graphRow!.lines).toContainEqual(expect.objectContaining({ from: 1, dir: 1, to: 2 }));
    expect(commits[2].graphRow!.lines).toContainEqual(expect.objectContaining({ from: 2, dir: 1, to: 0 }));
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

  it("recommended width counts the edges between rows, so the text of every row starts at the same x", () => {
    // Edges between rows (calculateRecommendedWidth): 1, 2, 3, 3 → 3; the rows' own elements (1, 2, 3, 1) give 2.
    const rows = GraphBuilder.buildGraph([
      makeCommit("c0", ["c3"]),
      makeCommit("c1", ["c3"]),
      makeCommit("c2", ["c3"]),
      makeCommit("c3", []),
    ]);
    expect(rows.map((row) => row.graphRow!.width)).toEqual([3, 3, 3, 3]);
  });

  it("a parent that is not loaded counts as one down arrow of its row (NOT_LOAD_COMMIT), not as an open edge", () => {
    // Widths 2, 2, 1, 1 → 2; counted as open edges they would be 2, 3, 3, 2 → 3.
    const rows = GraphBuilder.buildGraph([
      makeCommit("c0", ["c1", "missing0"]),
      makeCommit("c1", ["c2", "missing1"]),
      makeCommit("c2", ["c3"]),
      makeCommit("c3", []),
    ]);
    expect(rows.map((row) => row.graphRow!.width)).toEqual([2, 2, 2, 2]);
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

describe("a log of several roots sharing history (CommitId = hash + root)", () => {
  const inRoot = (root: string, commit: CommitInfo): CommitInfo => ({ ...commit, root });
  // Two clones with base → second → third, each with its own newer commit; joined newest first.
  const joined = () => [
    inRoot("/w/b", makeCommit("bnew", ["third"])),
    inRoot("/w/a", makeCommit("anew", ["third"])),
    inRoot("/w/a", makeCommit("third", ["second"])),
    inRoot("/w/b", makeCommit("third", ["second"])),
    inRoot("/w/a", makeCommit("second", ["base"])),
    inRoot("/w/b", makeCommit("second", ["base"])),
    inRoot("/w/a", makeCommit("base", [])),
    inRoot("/w/b", makeCommit("base", [])),
  ];
  const rootOf = (rows: CommitInfo[], index: number) => rows[index].root;

  it("each root's commits connect only to their own parents: no edge crosses to the other clone", () => {
    const rows = GraphBuilder.buildGraph(joined());
    // Two linear histories side by side: never more than two lanes.
    expect(Math.max(...rows.map((row) => row.graphRow!.width))).toBe(2);
    expect(Math.max(...rows.map((row) => row.graphRow!.node))).toBeLessThanOrEqual(1);
    // a's third (row 2) is reached from anew right above it; b's third from bnew.
    const incoming = (index: number) => line(rows[index], (l) => l.dir === -1 && l.from === rows[index].graphRow!.node);
    for (const index of [2, 3, 4, 5, 6, 7]) expect(incoming(index), `row ${index} (${rootOf(rows, index)})`).toHaveLength(1);
    // Same lanes as each root alone: every root's rows keep one lane.
    const lanes = (root: string) => new Set(rows.filter((row) => row.root === root).map((row) => row.graphRow!.node));
    const alone = (root: string) => new Set(GraphBuilder.buildGraph(joined().filter((row) => row.root === root)).map((row) => row.graphRow!.node));
    expect(lanes("/w/a").size).toBe(alone("/w/a").size);
    expect(lanes("/w/b").size).toBe(alone("/w/b").size);
  });

  it("a single repository (no root) keeps hash keys", () => {
    const rows = GraphBuilder.buildGraph([makeCommit("c2", ["c1"]), makeCommit("c1", [])]);
    expect(line(rows[1], (l) => l.dir === -1)).toHaveLength(1);
  });

  it("collapsed linear branches hide each root's own commits, with fragment and jump keys naming the root", () => {
    const commits = [
      ...Array.from({ length: 14 }, (_, i) => inRoot("/w/a b>c", makeCommit(`h${i}`, i === 13 ? [] : [`h${i + 1}`], i === 0 ? [{ name: "main", type: "local" } as RefTag] : []))),
    ];
    const collapsed = collapseLinearBranches(commits);
    for (const key of collapsed.hidden) expect(key).toMatch(/^h\d+@%2Fw%2Fa%20b%3Ec$/);
    const shown = GraphBuilder.buildGraph(commits, { collapsed });
    const fragments = shown.flatMap((row) => row.graphRow!.lines).map((l) => l.fragment).filter(Boolean);
    expect(fragments.length).toBeGreaterThan(0);
    expect(fragments[0]!.split(">")).toHaveLength(2);
  });
});
