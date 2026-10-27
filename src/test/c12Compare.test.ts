import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { filterComparePaneCommits, sortByCommitDate, type ComparePaneFilter } from "../webview/git-log/compareFilter";

// C12 / LV-08: the Compare panes are full logs (GitCompareBranchesUi's MainVcsLogUi):
// text with Regex / Match Case, User / Date / Paths chips, Graph Options, Refresh,
// Cherry-Pick, View Options, Go To, and each pane's own changes and details.

const commit = (hash: string, parents: string[], time: number, extra: Record<string, unknown> = {}) => ({
  hash,
  shortHash: hash.slice(0, 7),
  subject: `Commit ${hash}`,
  body: "",
  authorName: "Alice",
  authorEmail: "alice@example.com",
  authorDate: "",
  authorTimestamp: time,
  commitDate: "",
  commitTimestamp: time,
  parents,
  refs: [],
  ...extra,
}) as any;

const none: ComparePaneFilter = { text: "", regex: false, matchCase: false, users: [], topological: false, noMerges: false };

describe("Compare pane filters (VcsLogClassicFilterUi)", () => {
  const commits = [
    commit("c3", ["c2", "x1"], 300, { subject: "Merge feature", authorName: "Bob", authorEmail: "bob@example.com" }),
    commit("x1", ["c1"], 250, { subject: "Fix Parser" }),
    commit("c2", ["c1"], 200, { subject: "add parser" }),
    commit("c1", [], 100, { subject: "Init" }),
  ];

  it("text: plain (case-insensitive), Match Case, Regex and hash prefixes", () => {
    const subjects = (filter: Partial<ComparePaneFilter>) => filterComparePaneCommits(commits, { ...none, ...filter }, () => false).map((c) => c.subject);
    expect(subjects({ text: "parser" })).toEqual(["Fix Parser", "add parser"]);
    expect(subjects({ text: "parser", matchCase: true })).toEqual(["add parser"]);
    expect(subjects({ text: "^(Fix|Init)", regex: true })).toEqual(["Fix Parser", "Init"]);
    expect(subjects({ text: "([", regex: true })).toEqual([]);
    expect(subjects({ text: "^fix", regex: true })).toEqual(["Fix Parser"]);
    expect(subjects({ text: "^fix", regex: true, matchCase: true })).toEqual([]);
    expect(subjects({ text: "c2" })).toEqual(["add parser"]);
  });

  it("User (names, emails and me), Date bounds and No Merges", () => {
    const hashes = (filter: Partial<ComparePaneFilter>, isMe = (c: any) => c.authorName === "Bob") =>
      filterComparePaneCommits(commits, { ...none, ...filter }, isMe).map((c) => c.hash);
    expect(hashes({ users: ["bob"] })).toEqual(["c3"]);
    expect(hashes({ users: ["alice@example"] })).toEqual(["x1", "c2", "c1"]);
    expect(hashes({ users: ["me"] })).toEqual(["c3"]);
    expect(hashes({ dateFrom: 200, dateTo: 260 })).toEqual(["x1", "c2"]);
    expect(hashes({ noMerges: true })).toEqual(["x1", "c2", "c1"]);
  });

  it("Graph Options ▸ Sort: By Commit Date keeps children above parents; Topologically keeps the host's order", () => {
    const topo = [
      commit("m", ["a2", "b1"], 50),
      commit("b1", ["base"], 40),
      commit("a2", ["a1"], 30),
      commit("a1", ["base"], 45),
      commit("base", [], 10),
    ];
    expect(sortByCommitDate(topo).map((c) => c.hash)).toEqual(["m", "b1", "a2", "a1", "base"]);
    expect(filterComparePaneCommits(topo, { ...none, topological: true }, () => false).map((c) => c.hash)).toEqual(["m", "b1", "a2", "a1", "base"]);
    const byDate = [commit("old", [], 10), commit("new", [], 90)];
    expect(sortByCommitDate(byDate).map((c) => c.hash)).toEqual(["new", "old"]);
  });
});

describe("Compare panes: full toolbar and own details (ij/c12-ij-compare.png)", () => {
  const source = fs.readFileSync(path.resolve(__dirname, "../webview/git-log/index.tsx"), "utf-8");
  const pane = source.slice(source.indexOf("function renderComparePane("), source.indexOf("/** A pane row was selected"));

  it("each pane's toolbar has the Log's controls without the Branch filter", () => {
    for (const marker of ['title="Regex"', 'title="Match Case"', '"user", "User"', '"date", "Date"', '"paths", "Paths"', 'title="Graph Options"', 'title="Refresh"', 'title="Cherry-Pick"', 'title="View Options"', 'title="Go To Hash/Branch/Tag"']) {
      expect(pane).toContain(marker);
    }
    expect(pane).not.toContain('"branch", "Branch"');
  });

  it("each pane row has its own detail panel and keeps its own selection", () => {
    const row = source.slice(source.indexOf("function renderComparePaneRow("), source.indexOf("/** Topological order") >= 0 ? source.indexOf("/** VcsLogClassicFilterUi on the pane's commits (compareFilter.ts)") : undefined);
    expect(row).toContain('data-cmp-detail="${pane}"');
    const select = source.slice(source.indexOf("function selectCompareCommit("), source.indexOf("function showCompareFilterPopup("));
    expect(select).toContain("activateComparePane(paneId)");
    expect(select).toContain('.cmp-pane-body[data-pane-body="${paneId}"]');
    // The empty details say what IntelliJ's panes say.
    expect(source).toContain("Select commit to view changes</div></section>");
    expect(source).toContain('<div class="detail-empty-status">Commit details</div>');
  });
});
