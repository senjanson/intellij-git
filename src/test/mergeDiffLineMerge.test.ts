// Port of LineComparisonMergeUtilTest.kt (intellij/platform/diff-impl/tests/testSrc/com/intellij/diff/comparison/).
import { describe, it } from "vitest";
import { linesDiff, linesMerge, useDiffIterableVerification } from "./mergeDiffTestBase";

describe("LineComparisonMergeUtilTest", () => {
  useDiffIterableVerification();

  it("testSimpleCases", () => {
    linesMerge((b) => {
      b.t("", "", "");
      b.t("", "", "").matching();
      b.changes();
      b.test();
    });

    linesMerge((b) => {
      b.t("x_y_z", "x_y_z", "x_y_z");
      b.t(" _ _ ", " _ _ ", " _ _ ").matching();
      b.changes();
      b.test();
    });

    linesMerge((b) => {
      b.t("", "", "x");
      b.changes(b.mod(0, 0, 0, 1, 1, 1));
      b.test();
    });

    linesMerge((b) => {
      b.t("", "", "_x");
      b.t("", "", "_-").matching();
      b.changes(b.mod(1, 1, 1, 0, 0, 1));
      b.test();
    });

    linesMerge((b) => {
      b.t("x", "y", "x");
      b.t("-", "-", "-").matching();
      b.test();
    });

    linesMerge((b) => {
      b.t("x", "x_y", "x");
      b.t(" ", " _-", " ").matching();
      b.test();
    });

    linesMerge((b) => {
      b.t("x", "y_x", "x");
      b.t(" ", "-_ ", " ").matching();
      b.test();
    });

    linesMerge((b) => {
      b.t("x_y_z", "x_Y_z", "x_y_z");
      b.t(" _-_ ", " _-_ ", " _-_ ").matching();
      b.test();
    });

    linesMerge((b) => {
      b.t("x_y_z", "X_y_Z", "x_y_z");
      b.t("-_ _-", "-_ _-", "-_ _-").matching();
      b.test();
    });
  });

  it("testIgnoreWhitespaces", () => {
    linesDiff((b) => {
      b.t("x_ y _z", "x_y_z", "x_  y_  z");
      b.changes();
      b.test("IGNORE_WHITESPACES");
    });

    linesMerge((b) => {
      b.t("x_ y _z", "x_y_z", "x_  y_  z");
      b.changes(b.mod(1, 1, 1, 2, 2, 2));
      b.test("IGNORE_WHITESPACES");
    });

    linesDiff((b) => {
      b.t("x_ y _z", "x_Y_z", "x_  y_  z");
      b.changes(b.mod(1, 1, 1, 1, 1, 1));
      b.test("IGNORE_WHITESPACES");
    });

    linesMerge((b) => {
      b.t("x_ y _z", "x_Y_z", "x_  y_  z");
      b.changes(b.mod(1, 1, 1, 1, 1, 1),
                b.mod(2, 2, 2, 1, 1, 1));
      b.test("IGNORE_WHITESPACES");
    });

    linesMerge((b) => {
      b.t("x_ y _z", "x_Y_z", "x_  y_z");
      b.changes(b.mod(1, 1, 1, 1, 1, 1));
      b.test("IGNORE_WHITESPACES");
    });

    linesMerge((b) => {
      b.t("x_ y _z", "x_y_z", "x_  y_z");
      b.changes(b.mod(1, 1, 1, 1, 1, 1));
      b.test("IGNORE_WHITESPACES");
    });

    linesMerge((b) => {
      b.t(" x _y_z", "x_y_z", "x_y_  z");
      b.changes(b.mod(0, 0, 0, 1, 1, 1),
                b.mod(2, 2, 2, 1, 1, 1));
      b.test("IGNORE_WHITESPACES");
    });

    linesDiff((b) => {
      b.t(" x_new_y_z", "x_ y _z", "x_y_new_ z");
      b.changes(b.mod(1, 1, 1, 1, 0, 0),
                b.mod(3, 2, 2, 0, 0, 1));
      b.test("IGNORE_WHITESPACES");
    });

    linesMerge((b) => {
      b.t(" x_new_y_z", "x_ y _z", "x_y_new_ z");
      b.changes(b.mod(0, 0, 0, 1, 1, 1),
                b.mod(1, 1, 1, 1, 0, 0),
                b.mod(2, 1, 1, 1, 1, 1),
                b.mod(3, 2, 2, 0, 0, 1),
                b.mod(3, 2, 3, 1, 1, 1));
      b.test("IGNORE_WHITESPACES");
    });

    linesDiff((b) => {
      b.t(" x_new_y1_z", "x_ y _z", "x_y2_new_ z");
      b.changes(b.mod(1, 1, 1, 2, 1, 2));
      b.test("IGNORE_WHITESPACES");
    });

    linesMerge((b) => {
      b.t(" x_new_y1_z", "x_ y _z", "x_y2_new_ z");
      b.changes(b.mod(0, 0, 0, 1, 1, 1),
                b.mod(1, 1, 1, 2, 1, 2),
                b.mod(3, 2, 3, 1, 1, 1));
      b.test("IGNORE_WHITESPACES");
    });
  });
});
