import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({}));

// C12 / G-03: GitStageLineStatusTracker draws staged ranges as outlines, a staged deletion as a
// hollow triangle; the ranges are in the document's lines (index → document).

describe("stagedMarkers (GitStageLineStatusTracker.paintStageLines)", () => {
  const lines = (...values: string[]) => values.join("\n") + "\n";

  it("a staged change without later edits is outlined on its own lines", async () => {
    const { stagedMarkers } = await import("../providers/StagedLineMarkers");
    const head = lines("1", "2", "3", "4");
    const index = lines("1", "two", "3", "4");
    expect(stagedMarkers(head, index, index)).toEqual([{ kind: "modified", line1: 1, line2: 2 }]);
  });

  it("follows unstaged lines inserted above it, and marks staged additions and deletions", async () => {
    const { stagedMarkers } = await import("../providers/StagedLineMarkers");
    const head = lines("a", "b", "c", "d", "e");
    const index = lines("a", "b", "new", "c", "e"); // + "new" after b, - "d"
    const text = lines("top", "top2", "a", "b", "new", "c", "e");
    expect(stagedMarkers(head, index, text)).toEqual([
      { kind: "added", line1: 4, line2: 5 },
      { kind: "deleted", line1: 6, line2: 6 },
    ]);
  });

  it("nothing staged: no markers", async () => {
    const { stagedMarkers } = await import("../providers/StagedLineMarkers");
    expect(stagedMarkers(lines("x"), lines("x"), lines("y"))).toEqual([]);
  });

  it("a staged range edited again keeps its outline over the edited lines", async () => {
    const { stagedMarkers } = await import("../providers/StagedLineMarkers");
    const head = lines("1", "2", "3");
    const index = lines("1", "staged", "3");
    const text = lines("1", "staged then edited", "3");
    expect(stagedMarkers(head, index, text)).toEqual([{ kind: "modified", line1: 1, line2: 2 }]);
  });
});

describe("E-12: Show Details in the merge window titles (getTitleWithShowDetailsAction)", () => {
  it("the sides with details get the link after the title", async () => {
    const { paneTitlesHtml } = await import("../webview/merge/titles");
    const html = paneTitlesHtml({ titles: ["Changes from main", "Result", "Changes from feature"], path: "a.ts", details: [true, false] } as any, true);
    expect(html).toContain('Changes from <b>main</b></span><a href="#" class="mv-title-details" data-details="0">Show Details</a>');
    expect(html.match(/Show Details/g)).toHaveLength(1);
  });
});
