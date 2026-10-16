// Port of MergeResolveUtilTest.kt (intellij/platform/diff-impl/tests/testSrc/com/intellij/diff/comparison/).
import { describe, expect, it } from "vitest";
import { MergeResolveUtil } from "@/merge/diff/MergeResolveUtil";
import { tryResolveConflict } from "@/merge/diff";
import { useDiffIterableVerification } from "./mergeDiffTestBase";

function testSimple(base: string, left: string, right: string, expected: string | null): void {
  const simpleResult = MergeResolveUtil.tryResolve(left, base, right);
  expect(simpleResult).toBe(expected);
}

function testGreedy(base: string, left: string, right: string, expected: string | null): void {
  const greedyResult = MergeResolveUtil.tryGreedyResolve(left, base, right);
  expect(greedyResult).toBe(expected);
}

function test(base: string, left: string, right: string, expectedSimple: string | null,
              expectedGreedy: string | null = expectedSimple): void {
  testSimple(base, left, right, expectedSimple);
  testGreedy(base, left, right, expectedGreedy);
}

describe("MergeResolveUtilTest", () => {
  useDiffIterableVerification();

  it("testSimple", () => {
    test(
      "",
      "",
      "",
      "",
    );

    test(
      "x x x",
      "x x x",
      "x x x",
      "x x x",
    );

    test(
      "x x x",
      "x Y x",
      "x x x",
      "x Y x",
    );

    test(
      "x x",
      "x x",
      "x Y x",
      "x Y x",
    );

    test(
      "x X x",
      "x x",
      "x X x",
      "x x",
    );
  });

  it("testSameModification", () => {
    test(
      "x x x",
      "x Y x",
      "x Y x",
      "x Y x",
    );

    test(
      "x x",
      "x Y x",
      "x Y x",
      "x Y x",
    );

    test(
      "x X x",
      "x x",
      "x x",
      "x x",
    );
  });

  it("testNonConflictingChanges", () => {
    test(
      "x x x",
      "x Y x x",
      "x x Z x",
      "x Y x Z x",
    );

    test(
      "x",
      "x Y",
      "Z x",
      "Z x Y",
    );

    test(
      "x x",
      "x",
      "Z x x",
      "Z x",
    );
  });

  it("testFailure", () => {
    test(
      "x x x",
      "x Y x",
      "x Z x",
      null,
    );

    test(
      "x x",
      "x Y x",
      "x Z x",
      null,
    );
  });

  it("testNonFailureConflicts", () => {
    testGreedy(
      "x X x",
      "x x",
      "x X Y x",
      "x Y x",
    );

    testGreedy(
      "x X x",
      "x x",
      "x Y X x",
      "x Y x",
    );

    testGreedy(
      "x X Y x",
      "x X x",
      "x Y x",
      "x x",
    );

    testGreedy(
      "x X Y Z x",
      "x X x",
      "x Z x",
      "x x",
    );

    testGreedy(
      "x A B C D E F G H K x",
      "x C F K x",
      "x A D H x",
      "x x",
    );
  });

  it("testConfusingConflicts", () => {
    // these cases might be a failure as well

    testGreedy(
      "x X x",
      "x x",
      "x Z x",
      "xZ x",
    );

    testGreedy(
      "x X X x",
      "x X Y X x",
      "x x",
      "x Y x",
    );

    testGreedy(
      "x X x",
      "x x",
      "x Y x",
      "xY x",
    );

    testGreedy(
      "x X X x",
      "x Y x",
      "x X Y x",
      "x Y x",
    );

    // IDEA-200696
    test(
      "version: 1.0.0",
      "version: 2.0.0",
      "version: 1.0.4",
      "version: 2.0.4",
    );
  });

  it("testRegressions", () => {
    test(
      "i\n",
      "i",
      "\ni",
      "i",
      "i",
    );

    testSimple(
      "Y X Y",
      "Y C\nX\nC Y",
      "Y \nX\n Y",
      "Y \nC\nX\nC Y",
    );

    test(
      `
  public static class ChangeData {
    @NotNull public final ChangeKind kind;
    public final int otherPath;

    public ChangeData(@NotNull ChangeKind kind, int otherPath) {
      this.kind = kind;
      this.otherPath = otherPath;
    }

    public boolean isRename() {
      return kind.equals(ChangeKind.RENAMED_FROM) || kind.equals(ChangeKind.RENAMED_TO);
    }

    @Override
    public int hashCode() {
      return Objects.hash(kind, otherPath);
    }
  }

  private enum ChangeKind {
    MODIFIED((byte)0),
    RENAMED_FROM((byte)1),
    RENAMED_TO((byte)2);`,
      `
  public enum ChangeKind {
    NOT_CHANGED((byte)-1),
    MODIFIED((byte)0),
    ADDED((byte)1),
    REMOVED((byte)2);`,
      `
  public static class ChangeData {
  @NotNull public final ChangeKind kind;
  public final int otherPath;

  public ChangeData(@NotNull ChangeKind kind, int otherPath) {
    this.kind = kind;
    this.otherPath = otherPath;
  }

  public boolean isRename() {
    return kind.equals(ChangeKind.RENAMED_FROM) || kind.equals(ChangeKind.RENAMED_TO);
  }

  @Override
  public int hashCode() {
    return Objects.hash(kind, otherPath);
  }
}

private enum ChangeKind {
  MODIFIED((byte)0),
  RENAMED_FROM((byte)1),
  RENAMED_TO((byte)2);`,
      `
  public enum ChangeKind {
    NOT_CHANGED((byte)-1),
  MODIFIED((byte)0),
  ADDED((byte)1),
  REMOVED((byte)2);`,
    );
  });

  // Not in IntelliJ's test: the public entry honors DiffConfig.USE_GREEDY_MERGE_MAGIC_RESOLVE (false -> tryResolve).
  it("tryResolveConflict uses the simple resolve", () => {
    expect(tryResolveConflict("x Y x x", "x x x", "x x Z x")).toBe("x Y x Z x");
    expect(tryResolveConflict("x Y x", "x x x", "x Z x")).toBeNull();
  });
});
