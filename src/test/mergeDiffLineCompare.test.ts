// Port of LineComparisonUtilTest.kt (intellij/platform/diff-impl/tests/testSrc/com/intellij/diff/comparison/).
import { describe, it } from "vitest";
import { del, ins, lines, mod, useDiffIterableVerification } from "./mergeDiffTestBase";

describe("LineComparisonUtilTest", () => {
  useDiffIterableVerification();

  it("testEqualStrings", () => {
    lines((b) => {
      b.t("", "");
      b.default();
      b.testAll();
    });

    lines((b) => {
      b.t("x", "x");
      b.default();
      b.testAll();
    });

    lines((b) => {
      b.t("x_y_z_", "x_y_z_");
      b.default();
      b.testAll();
    });

    lines((b) => {
      b.t("_", "_");
      b.default();
      b.testAll();
    });

    lines((b) => {
      b.t(" x_y ", " x_y ");
      b.default();
      b.testAll();
    });
  });

  it("testTrivialCases", () => {
    lines((b) => {
      b.t("x_", "y_");
      b.default(mod(0, 0, 1, 1));
      b.testAll();
    });

    lines((b) => {
      b.t("x", "");
      b.default(mod(0, 0, 1, 1));
      b.testAll();
    });

    lines((b) => {
      b.t("", "x");
      b.default(mod(0, 0, 1, 1));
      b.testAll();
    });

    lines((b) => {
      b.t("x", "y");
      b.default(mod(0, 0, 1, 1));
      b.testAll();
    });

    lines((b) => {
      b.t("x_z", "y_z");
      b.default(mod(0, 0, 1, 1));
      b.testAll();
    });

    lines((b) => {
      b.t("z_x", "z_y");
      b.default(mod(1, 1, 1, 1));
      b.testAll();
    });

    lines((b) => {
      b.t("x", "x_");
      b.default(ins(1, 1, 1));
      b.testAll();
    });

    lines((b) => {
      b.t("x_", "x");
      b.default(del(1, 1, 1));
      b.testAll();
    });
  });

  it("testSimpleCases", () => {
    lines((b) => {
      b.t("x_z", "y_z");
      b.default(mod(0, 0, 1, 1));
      b.testAll();
    });

    lines((b) => {
      b.t("x_", "x_z");
      b.default(mod(1, 1, 1, 1));
      b.testAll();
    });

    lines((b) => {
      b.t("x_y", "n_m");
      b.default(mod(0, 0, 2, 2));
      b.testAll();
    });

    lines((b) => {
      b.t("x_y_z", "n_y_m");
      b.default(mod(0, 0, 1, 1), mod(2, 2, 1, 1));
      b.testAll();
    });

    lines((b) => {
      b.t("x_y_z", "n_k_y");
      b.default(mod(0, 0, 1, 2), del(2, 3, 1));
      b.testAll();
    });

    lines((b) => {
      b.t("x_y_z", "y");
      b.default(del(0, 0, 1), del(2, 1, 1));
      b.testAll();
    });

    lines((b) => {
      b.t("a_b_x", "x_m_n");
      b.default(del(0, 0, 2), ins(3, 1, 2));
      b.testAll();
    });
  });

  it("testEmptyLastLine", () => {
    lines((b) => {
      b.t("x_", "");
      b.default(del(0, 0, 1));
      b.testAll();
    });

    lines((b) => {
      b.t("", "x_");
      b.default(ins(0, 0, 1));
      b.testAll();
    });

    lines((b) => {
      b.t("x_", "x");
      b.default(del(1, 1, 1));
      b.testAll();
    });

    lines((b) => {
      b.t("x_", "x_z ");
      b.default(mod(1, 1, 1, 1));
      b.testAll();
    });
  });

  it("testWhitespaceOnlyChanges", () => {
    lines((b) => {
      b.t("x ", " x");
      b.default(mod(0, 0, 1, 1));
      b.trim();
      b.testAll();
    });

    lines((b) => {
      b.t("x \t", "\t x");
      b.default(mod(0, 0, 1, 1));
      b.trim();
      b.testAll();
    });

    lines((b) => {
      b.t("x_", "x ");
      b.default(mod(0, 0, 2, 1));
      b.trim(del(1, 1, 1));
      b.testAll();
    });

    lines((b) => {
      b.t(" x_y ", "x _ y");
      b.default(mod(0, 0, 2, 2));
      b.trim();
      b.testAll();
    });

    lines((b) => {
      b.t("x y ", "x  y");
      b.default(mod(0, 0, 1, 1));
      b.ignore();
      b.testAll();
    });

    lines((b) => {
      b.t("x y_x y_x y", "  x y  _x y  _x   y");
      b.default(mod(0, 0, 3, 3));
      b.trim(mod(2, 2, 1, 1));
      b.ignore();
      b.testAll();
    });
  });

  it("testAlgorithmSpecific", () => {
    lines((b) => {
      b.t("x_y_z_AAAAA", "AAAAA_x_y_z");
      b.default(del(0, 0, 3), ins(4, 1, 3));
      b.testAll();
    });

    lines((b) => {
      b.t("x_y_z", " y_ m_ n");
      b.default(mod(0, 0, 3, 3));
      b.trim(del(0, 0, 1), mod(2, 1, 1, 2));
      b.testAll();
    });

    lines((b) => {
      b.t("}_ }", " }");
      b.default(del(0, 0, 1));
      b.testDefault();
    });

    lines((b) => {
      b.t("{_}", "{_ {_ }_}_x");
      b.default(ins(1, 1, 2), ins(2, 4, 1));
      b.testDefault();
    });
  });

  it("testNonDeterministicCases", () => {
    lines((b) => {
      b.t("", "__");
      b.default(ins(1, 1, 2));
      b.testAll();
    });

    lines((b) => {
      b.t("__", "");
      b.default(del(1, 1, 2));
      b.testAll();
    });
  });

  it("test regression - shifted similar lines should be matched as a single change, not insertion-deletion", () => {
    lines((b) => {
      b.t(" X_  X", "  X_   X");
      b.t("--_---", "---_----").default();
      b.testDefault();
    });
  });

  it("test prefer chunks bounded by empty line", () => {
    lines((b) => {
      b.t("A_B_o_o_Y_Z_ _A_B_z_z_Y_Z", "A_B_o_o_Y_Z_ _A_B_u_u_Y_Z_ _A_B_z_z_Y_Z");
      b.t(" _ _ _ _ _ _ _ _ _ _ _ _ ", " _ _ _ _ _ _ _-_-_-_-_-_-_-_ _ _ _ _ _ ").default();
      b.testAll();
    });

    lines((b) => {
      b.t("A_B_o_o_Y_Z_ _A_B_ _ _Y_Z", "A_B_o_o_Y_Z_ _A_B_u_u_Y_Z_ _A_B_ _ _Y_Z");
      b.t(" _ _ _ _ _ _ _ _ _ _ _ _ ", " _ _ _ _ _ _ _ _ _-_-_-_-_-_-_-_ _ _ _ ").default();
      b.testAll();
    });

    lines((b) => {
      b.t("A_B_o_o_ _A_B_z_z", "A_B_o_o_ _A_B_u_u_ _A_B_z_z");
      b.t(" _ _ _ _ _ _ _ _ ", " _ _ _ _ _-_-_-_-_-_ _ _ _ ").default();
      b.testAll();
    });

    lines((b) => {
      b.t("o_o_Y_Z_ _z_z_Y_Z", "o_o_Y_Z_ _u_u_Y_Z_ _z_z_Y_Z");
      b.t(" _ _ _ _ _ _ _ _ ", " _ _ _ _ _-_-_-_-_-_ _ _ _ ").default();
      b.testAll();
    });
  });

  it("test prefer chunks bounded by short line", () => {
    lines((b) => {
      b.t("A====_B====_o====_o====_Y====_Z====_!_A====_B====_z====_z====_Y====_Z====", "A====_B====_o====_o====_Y====_Z====_!_A====_B====_u====_u====_Y====_Z====_!_A====_B====_z====_z====_Y====_Z====");
      b.t("     _     _     _     _     _     _ _     _     _     _     _     _     ", "     _     _     _     _     _     _ _-----_-----_-----_-----_-----_-----_-_     _     _     _     _     _     ").default();
      b.testAll();
    });

    lines((b) => {
      b.t("A====_B====_o====_o====_Y====_Z====_ _A====_B====_!_!_Y====_Z====", "A====_B====_o====_o====_Y====_Z====_ _A====_B====_u====_u====_Y====_Z====_ _A====_B====_!_!_Y====_Z====");
      b.t("     _     _     _     _     _     _ _     _     _ _ _     _     ", "     _     _     _     _     _     _ _-----_-----_-----_-----_-----_-----_-_     _     _ _ _     _     ").default();
      b.testAll();
    });

    lines((b) => {
      b.t("A====_B====_o====_o====_Y====_Z====_!_A====_B====_ _ _Y====_Z====", "A====_B====_o====_o====_Y====_Z====_!_A====_B====_u====_u====_Y====_Z====_!_A====_B====_ _ _Y====_Z====");
      b.t("     _     _     _     _     _     _ _     _     _ _ _     _     ", "     _     _     _     _     _     _ _     _     _-----_-----_-----_-----_-_-----_-----_ _ _     _     ").default();
      b.testAll();
    });
  });

  it("test prefer chunks bounded by empty line - using inserted content", () => {
    lines((b) => {
      b.t("e_x_A_B_z", "x_A_B_ _q_A_B_z");
      b.t("-_ _ _ _ ", " _ _ _-_-_-_-_ ").default();
      b.testAll();
    });
  });

  it("test prefer smaller amount of chunks", () => {
    lines((b) => {
      b.t("X_A_X_Y_", "X_Y_");
      b.t("-_-_ _ _", " _ _").default();
      b.testAll();
    });

    lines((b) => {
      b.t(" __x___y", "__y");
      b.t("-**-*__ ", "__ ").default();
      b.default(del(0, 0, 3));
      b.testAll();
    });

    lines((b) => {
      b.t("U======_X======_Y======_z======_X======_Y======_X======_U======_X======_z======", "U======_Y======_X======_U======_X======");
      b.t("       _-------_-------_-------_-------_       _       _       _       _-------", "       _       _       _       _       ").default();
      b.testAll();
    });
  });

  it("test regression - can trim chunks after 'compareTwoSteps'", () => {
    lines((b) => {
      b.t("q__7_ 6_ 7", "_7");
      b.t("-*_ _--*--", "_ ").default();
      b.testDefault();
    });
  });

  it("test regression - can trim chunks after 'optimizeLineChunks'", () => {
    lines((b) => {
      b.t("A=====_ B=====_ }_}_B=====_", "A=====_ }_}_B=====_");
      b.t("      _-------_  _ _      _", "      _  _ _      _").default();
      b.testAll();
    });
  });

  it("test bad cases caused by 'compareTwoStep' logic", () => {
    lines((b) => {
      b.t("x_!", "!_x_y");
      b.t("-_ ", " _-_-").default();
      b.testAll();
    });

    lines((b) => {
      b.t("!_x_y", "x_!");
      b.t("-_ _-", " _-").default();
      b.testAll();
    });

    lines((b) => {
      b.t("x_! ", "!_x_y");
      b.t("-_--", "-_-_-").default();
      b.t("-_  ", " _-_-").trim();
      b.testAll();
    });

    lines((b) => {
      b.t("!_x_y", "x_! ");
      b.t("-_ _-", " _--").default();
      b.testAll();
    });
  });

  // Skipped: the last block of the IntelliJ test above uses `splitter { ... }`, i.e. compareLinesInner +
  // ByWordRt.compareAndSplit (LineFragmentSplitter) + processBlocks, the 2-way inner-diff pipeline of the side-by-side
  // diff viewer, which is not reachable from the merge entry points and is not ported.
  //   splitter {
  //     ("M===_X===_Y===" - " Y===_X===_N")
  //     // TODO: default(mod(0, 0, 1, 1), mod(2, 2, 1, 1))
  //     default(mod(0, 0, 1, 1), mod(1, 1, 1, 1), mod(2, 2, 1, 1))
  //     testDefault()
  //   }
  it.skip("test bad cases caused by 'compareTwoStep' logic (splitter)", () => {});

  it("test bad cases caused by 'compareSmart' logic", () => {
    lines((b) => {
      b.t("A=====_ B=====_ }_}_B=====", "A=====_ }_}_B=====");
      // TODO b.t("      _-------_  _ _      ", "      _  _ _      ").trim();
      b.t("      _-------_  _ _      ", "      _  _ _      ").default();
      b.t("      _       _--_-_------", "      _--_-_      ").trim();
      b.testAll();
    });

    lines((b) => {
      b.t("A=====_ B=====_X_ }_}_Z_B=====_", "A=====_ }_}_B=====_");
      // TODO b.t("      _-------_-_  _ _-_      _", "      _  _ _      _").default();
      b.t("      _-------_-_--_-_-_      _", "      _--_-_      _").default();
      b.testAll();
    });
  });

  it("test trim changed blocks after second step correction", () => {
    lines((b) => {
      b.t("====}_==== }_Y_====}", "====}_Y_====}");
      b.t("     _------_ _     ", "     _ _     ").default(); // result after second step correction
      b.t("     _      _-_-----", "     _-_     ").ignore();  // result looks strange because of 'diff.unimportant.line.char.count'
      b.testAll();
    });
  });

  it("test second step correction processes all confusing lines", () => {
    lines((b) => {
      b.t("====}_==== }_Y_==== }_====}", "==== }_Y_==== }");
      b.t("-----_      _ _      _-----", "      _ _      ").default();
      b.testDefault();
    });
  });

  it("test ignore whitespace policy does not applies two-step correction", () => {
    lines((b) => {
      b.t("1_ _  1", "  1");
      b.t("-_-_   ", "   ").default();
      b.t(" _-_---", "   ").trim();
      b.testAll();
    });

    lines((b) => {
      b.t("  1_ _1", "  1");
      b.t("   _-_-", "   ").default();
      b.testAll();
    });

    lines((b) => {
      b.t("X_ Y_X", "Y ");
      b.t("-_--_-", "--").default();
      b.t("-_  _-", "  ").trim();
      b.testAll();
    });
  });

  it("test regression - second step correction should be performed if there are no ambiguous matchings", () => {
    lines((b) => {
      b.t("}_ }", " }_}");
      b.t("-_--", "--_-").default();
      b.t(" _  ", "  _ ").trim();
      b.testAll();
    });

    lines((b) => {
      b.t(" }_}_ }", "}_}_}");
      b.t("--_ _--", "-_ _-").default();
      b.t("  _ _  ", " _ _ ").trim();
      b.testAll();
    });

    lines((b) => {
      b.t("X_X __Y", "X__Z");
      b.t(" _--__-", " __-").default();
      b.t("-_  __-", " __-").trim();
      b.testAll();
    });
  });

  it("test regression - second step with too many possible matchings", () => {
    lines((b) => {
      b.t(" X_X_X_X_X_X_X_X_X_X_X_X_X_X_X_X_X_X_X_X_X_X_X_ X", "X_X_X_X_X_X_X_X_X_X_X_X_X_X_X_X_X_X_X ");
      b.t("--_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _-_-_-_-_-_--", "-_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _--").default();
      b.t("  _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _-_-_-_-_--", " _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _  ").trim();
      b.testAll();
    });
  });

  it("test regression - second step correction should search for matchings in its prefix", () => {
    lines((b) => {
      b.t("Z_X_Z_X __Y", "X__Y");
      b.t("-_ _-_--__ ", " __ ").default();
      b.t("-_-_-_  __ ", " __ ").trim();
      b.testAll();
    });

    // do not break other IW-matchings during second step
    lines((b) => {
      b.t("Z_X_K_Z_X __Y", "K _X__Y");
      b.t("-_-_-_-_--__ ", "--_-__ ").default();
      b.t("-_-_ _-_  __ ", "  _ __ ").trim();
      b.testAll();
    });
  });

  it("test regression - multiple similar braces nearby", () => {
    // IDEA-111712
    lines((b) => {
      b.t("function fn() {_  return {_    a: 1_  }_}_", "function fn() {_  return {_    a: 1_  };_}_");
      b.t("               _          _        _---_ _", "               _          _        _----_ _").default();
      b.testAll();
    });

    lines((b) => {
      b.t("function fn() {_  return {_    a: 1_  }_}_", "function fn() {_  return {_    a: 1_  }_};_");
      b.t("               _          _        _   _-_", "               _          _        _   _--_").default();
      b.testAll();
    });
  });
});
