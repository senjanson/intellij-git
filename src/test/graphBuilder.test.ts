import { describe, it, expect } from "vitest";
import { GraphBuilder } from "../git/GraphBuilder";
import { CommitInfo } from "../types";

function makeCommit(hash: string, parents: string[]): CommitInfo {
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
    refs: [],
  };
}

describe("GraphBuilder", () => {
  it("空提交列表直接返回", () => {
    expect(GraphBuilder.buildGraph([])).toEqual([]);
  });

  it("单个提交 — lane 0, commit 类型", () => {
    const commits = [makeCommit("aaa", [])];
    const result = GraphBuilder.buildGraph(commits);
    expect(result[0].graphLane).toBe(0);
    expect(result[0].graphColumns![0].type).toBe("commit");
  });

  it("线性链 — 每个提交都在 lane 0", () => {
    const commits = [
      makeCommit("c3", ["c2"]),
      makeCommit("c2", ["c1"]),
      makeCommit("c1", []),
    ];
    const result = GraphBuilder.buildGraph(commits);
    result.forEach((c) => expect(c.graphLane).toBe(0));
  });

  it("线性链 — pass-through 只在有其他 lane 时出现", () => {
    const commits = [
      makeCommit("c3", ["c2"]),
      makeCommit("c2", ["c1"]),
      makeCommit("c1", []),
    ];
    const result = GraphBuilder.buildGraph(commits);
    // 只有一条线，每行只有一列
    result.forEach((c) => expect(c.graphColumns!.length).toBe(1));
  });

  it("简单分支 — 两个独立提交收到同一父", () => {
    // B 和 C 都从 A 分出，提交顺序：B、C（分别在不同 lane）
    const commits = [
      makeCommit("B", ["A"]),
      makeCommit("C", ["A"]),
      makeCommit("A", []),
    ];
    const result = GraphBuilder.buildGraph(commits);
    // B 在 lane 0, C 在 lane 1
    expect(result[0].graphLane).toBe(0);
    expect(result[1].graphLane).toBe(1);
    // C 行有两列
    expect(result[1].graphColumns!.length).toBeGreaterThanOrEqual(2);
    // A 是汇合点
    expect(result[2].graphLane).toBe(0);
  });

  it("merge commit — 父节点 fork-right 列被添加", () => {
    // M 是 merge commit，父为 A 和 B
    const commits = [
      makeCommit("M", ["A", "B"]),
      makeCommit("B", ["root"]),
      makeCommit("A", ["root"]),
      makeCommit("root", []),
    ];
    const result = GraphBuilder.buildGraph(commits);
    const mergeCommit = result[0];
    // merge commit 列应该包含 fork-right 或 fork-left
    const forkTypes = mergeCommit.graphColumns!.map((c) => c.type);
    expect(forkTypes.some((t) => t === "fork-right" || t === "fork-left")).toBe(true);
  });

  it("merge 汇合点保持主线颜色，侧线保留自己的颜色", () => {
    const commits = [
      makeCommit("M", ["A", "B"]),
      makeCommit("B", ["R"]),
      makeCommit("A", ["R"]),
      makeCommit("R", []),
    ];
    const result = GraphBuilder.buildGraph(commits);

    expect(result[0].graphColor).toBe(0);
    expect(result[1].graphColor).toBe(1);
    expect(result[2].graphColor).toBe(0);
    expect(result[3].graphColor).toBe(0);
    expect(result[3].graphColumns).toEqual([
      { type: "commit", color: 0 },
      { type: "merge-left", color: 1 },
    ]);
  });

  it("octopus merge 汇合点不会被最后一个分支串色", () => {
    const commits = [
      makeCommit("M", ["A", "B", "C"]),
      makeCommit("C", ["R"]),
      makeCommit("B", ["R"]),
      makeCommit("A", ["R"]),
      makeCommit("R", []),
    ];
    const result = GraphBuilder.buildGraph(commits);

    expect(result[4].graphColor).toBe(0);
    expect(result[4].graphColumns).toEqual([
      { type: "commit", color: 0 },
      { type: "merge-left", color: 1 },
      { type: "merge-left", color: 2 },
    ]);
  });

  it("颜色循环不超出 MAX_COLORS(8)", () => {
    // 生成 9 条独立分支
    const commits = Array.from({ length: 9 }, (_, i) =>
      makeCommit(`branch${i}`, []),
    );
    const result = GraphBuilder.buildGraph(commits);
    result.forEach((c) => {
      expect(c.graphColor).toBeGreaterThanOrEqual(0);
      expect(c.graphColor).toBeLessThan(8);
    });
  });

  it("graphColumns 和 graphLane 被正确写入 commit 对象", () => {
    const commits = [makeCommit("x1", ["x0"]), makeCommit("x0", [])];
    const result = GraphBuilder.buildGraph(commits);
    result.forEach((c) => {
      expect(c.graphColumns).toBeDefined();
      expect(c.graphLane).toBeDefined();
      expect(c.graphColor).toBeDefined();
    });
  });
});
