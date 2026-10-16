// Port of WordMergeComparisonUtilTest.kt (intellij/platform/diff-impl/tests/testSrc/com/intellij/diff/comparison/).
import { describe, it } from "vitest";
import { useDiffIterableVerification, words } from "./mergeDiffTestBase";

describe("WordMergeComparisonUtilTest", () => {
  useDiffIterableVerification();

  it("testSimple", () => {
    words((b) => {
      b.t("", "", "");
      b.t("", "", "").default();
      b.testAll();
    });

    words((b) => {
      b.t("", "X", "");
      b.t("", "-", "").default();
      b.testAll();
    });

    words((b) => {
      b.t("X", "", "");
      b.t("-", "", "").default();
      b.testAll();
    });

    words((b) => {
      b.t("a b", "a b", "a b");
      b.t("   ", "   ", "   ").default();
      b.testAll();
    });

    words((b) => {
      b.t("A b c", "a b c", "a b C");
      b.t("-   -", "-   -", "-   -").default();
      b.testAll();
    });

    words((b) => {
      b.t("a c", "a c", "a X c");
      b.t("   ", "   ", " --  ").default();
      b.t("   ", "   ", "  -  ").ignore();
      b.testAll();
    });

    words((b) => {
      b.t("a X c", "a X c", "a c");
      b.t(" --  ", " --  ", "   ").default();
      b.t("  -  ", "  -  ", "   ").ignore();
      b.testAll();
    });

    words((b) => {
      b.t("a X c", "a c", "a Y c");
      b.t(" --  ", "   ", " --  ").default();
      b.t("  -  ", "   ", "  -  ").ignore();
      b.testAll();
    });

    words((b) => {
      b.t("a c", "a X c", "a Y c");
      b.t("   ", " --  ", " --  ").default();
      b.t("   ", "  -  ", "  -  ").ignore();
      b.testAll();
    });
  });

  it("testNewlines", () => {
    words((b) => {
      b.t("i", "i_", "_i");
      b.t("-", "--", "--").default(); // TODO
      b.t(" ", "  ", "  ").trim();
      b.testAll();
    });

    words((b) => {
      b.t("_i", "i_", "i");
      b.t("--", "--", "-").default();
      b.t("  ", "  ", " ").trim();
      b.testAll();
    });

    words((b) => {
      b.t("i", "_i", "i_");
      b.t(" ", "- ", " -").default();
      b.t(" ", "  ", "  ").trim();
      b.testAll();
    });

    words((b) => {
      b.t("_i", "i", "i_");
      b.t("- ", " ", " -").default();
      b.t("  ", " ", "  ").trim();
      b.testAll();
    });
  });
});
